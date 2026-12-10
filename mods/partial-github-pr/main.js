import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Scrollbar } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  checking,
  run,
  notify,
  watchFolder,
  theme,
  settings,
  window,
  props,
  layoutOptions,
  nextCommand,
} from "herdr";
import { loadRepoPR, loadFileDiff } from "./git.js";
import { detectLanguage, tokenColor } from "./highlight.js";
import {
  reviewKey,
  emptyReview,
  loadReview,
  saveReview,
  syncBadge,
  formatTimeAgo,
  DEFAULT_AI_INSTRUCTION,
  loadAiConfig,
  saveAiConfig,
  loadCachedAgyModels,
  saveCachedAgyModels,
  loadHideIgnored,
  saveHideIgnored,
} from "./state.js";
import { resolveTarget, buildReviewPrompt, dispatchReviewToAgent } from "./agent.js";
import {
  FALLBACK_AGY_MODELS,
  groupAgyModels,
  resolveAgySelection,
  fetchAgyModels,
  loadRepoReviewInstruction,
  runAgyReview,
} from "./ai-review.js";

function hex6(color, fallback = "#888888") {
  if (typeof color !== "string" || !color.startsWith("#")) return fallback;
  if (color.length === 4) {
    return `#${color[1]}${color[1]}${color[2]}${color[2]}${color[3]}${color[3]}`;
  }
  return color.length >= 7 ? color.slice(0, 7) : fallback;
}

function alpha(color, aa) {
  return `${hex6(color)}${aa}`;
}

function inkOn(color) {
  const hex = hex6(color);
  const lin = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function activeLocation() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? f.terminal?.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || null, on };
}

const locationKey = () => JSON.stringify(activeLocation());

const INITIAL_DIFF_LIMIT = 350;

const CODE_EXT_PRIORITY = [".cs", ".ts", ".tsx", ".js", ".jsx", ".rs", ".go", ".py", ".shader", ".hlsl", ".cpp", ".h"];

function fileExt(filePath) {
  const base = (filePath || "").split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function extensionChips(files) {
  const counts = new Map();
  for (const f of files) {
    const ext = fileExt(f.path);
    if (!ext) continue;
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => {
      const pa = CODE_EXT_PRIORITY.indexOf(a.ext);
      const pb = CODE_EXT_PRIORITY.indexOf(b.ext);
      if (pa !== -1 && pb !== -1) return pa - pb;
      if (pa !== -1) return -1;
      if (pb !== -1) return 1;
      if (b.count !== a.count) return b.count - a.count;
      return a.ext.localeCompare(b.ext);
    })
    .slice(0, 7);
}

function filterFiles(files, extFilter, query) {
  const q = (query || "").trim().toLowerCase();
  const terms = q
    ? q
        .split(/[\s,]+/)
        .map((t) => t.replace(/\*/g, "").trim())
        .filter(Boolean)
    : [];
  const matchesTerm = (lower, term) =>
    term.startsWith(".") ? lower.endsWith(term) : lower.includes(term);
  return files.filter((f) => {
    const lower = f.path.toLowerCase();
    if (extFilter && fileExt(f.path) !== extFilter) return false;
    for (const term of terms) {
      if (term.startsWith("!")) {
        const needle = term.slice(1);
        if (needle && matchesTerm(lower, needle)) return false;
      } else if (!matchesTerm(lower, term)) {
        return false;
      }
    }
    return true;
  });
}

function langLabel(lang) {
  switch (lang) {
    case "csharp": return "C#";
    case "js": return "JS/TS";
    case "rust": return "Rust";
    case "python": return "Python";
    case "go": return "Go";
    case "c": return "C/HLSL";
    case "json": return "JSON";
    case "yaml": return "YAML";
    case "shell": return "Shell";
    default: return null;
  }
}

export default class PartialGithubPR extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.tab = "files"; // "conversation" | "files"
    this.filesCollapsed = false;
    this.reviewExpanded = true;
    this.basePickerOpen = false;
    this.targetPickerOpen = false;
    this.aiPopoverOpen = false;
    this.selectedTarget = null;

    this.context = null;
    this.repo = null;
    this.repoKey = null;
    this.review = emptyReview();
    this.aiConfig = loadAiConfig();
    this.aiModels = loadCachedAgyModels() || FALLBACK_AGY_MODELS;
    this.aiModelsLoading = false;
    this.aiModelsFetched = false;
    this.aiReviewing = false;
    this.aiRunId = 0;
    this.repoReviewInstruction = null;
    this.repoReviewInstructionRoot = null;
    this.aiInstructionTyping = false;
    this.aiModelTyping = false;
    this.selectedFile = null;
    this.diffRows = [];
    this.diffLimit = INITIAL_DIFF_LIMIT;
    this.diffLoading = false;
    this.loading = false;
    this.sending = false;
    this.notice = null;
    this.noticeLevel = "info";
    this.draftLine = null; // { file, rowId, line, oldLine, kind, code }
    this.reviewTyping = false;
    this.inlineTyping = false;
    this.filterTyping = false;
    this.filterQuery = "";
    this.extFilter = null;
    this.hideIgnored = loadHideIgnored();
    this.lastTargetAddress = null;
    this.lastTargetStatus = null;
    this.reactionNote = null;

    this.filterInput = InputState.new({
      placeholder: "Filter files (.cs, name, !meta)…",
    });
    this.filterInput.on("change", (_e, cx) => {
      this.filterQuery = this.filterInput.value();
      this.ensureSelectedInFiltered(cx);
      cx.notify();
    });
    this.filterInput.on("focus", (_e, cx) => {
      this.filterTyping = true;
      cx.notify();
    });
    this.filterInput.on("blur", (_e, cx) => {
      this.filterTyping = false;
      cx.notify();
    });

    this.reviewInput = TextareaState.new({
      placeholder: "Leave a review comment for the agent…",
      rows: 2,
    });
    this.reviewInput.set_auto_grow(2, 5);
    this.reviewInput.on("change", (_e, cx) => {
      this.reviewText = this.reviewInput.value();
      cx.notify();
    });
    this.reviewInput.on("focus", (_e, cx) => {
      this.reviewTyping = true;
      cx.notify();
    });
    this.reviewInput.on("blur", (_e, cx) => {
      this.reviewTyping = false;
      cx.notify();
    });
    this.reviewText = "";

    this.inlineInput = TextareaState.new({
      placeholder: "Add an inline comment on this line…",
      rows: 2,
    });
    this.inlineInput.set_auto_grow(2, 5);
    this.inlineInput.on("change", (_e, cx) => {
      this.inlineText = this.inlineInput.value();
      cx.notify();
    });
    this.inlineInput.on("submit", (e, cx) => {
      if (e?.secondary) this.saveInlineComment(cx);
    });
    this.inlineInput.on("focus", (_e, cx) => {
      this.inlineTyping = true;
      cx.notify();
    });
    this.inlineInput.on("blur", (_e, cx) => {
      this.inlineTyping = false;
      cx.notify();
    });
    this.inlineText = "";

    this.aiInstructionInput = TextareaState.new({
      placeholder: "Custom review instructions for agy…",
      rows: 3,
    });
    this.aiInstructionInput.set_auto_grow(3, 6);
    this.aiInstructionInput.set_value(this.aiConfig.instruction || "");
    this.aiInstructionInput.on("change", (_e, cx) => {
      this.aiConfig = {
        ...this.aiConfig,
        instruction: this.aiInstructionInput.value(),
      };
      saveAiConfig(this.aiConfig);
      cx.notify();
    });
    this.aiInstructionInput.on("focus", (_e, cx) => {
      this.aiInstructionTyping = true;
      cx.notify();
    });
    this.aiInstructionInput.on("blur", (_e, cx) => {
      this.aiInstructionTyping = false;
      cx.notify();
    });

    this.aiModelInput = InputState.new({
      placeholder: "Or type custom model ID…",
    });
    this.aiModelInput.set_value(this.aiConfig.model || "");
    this.aiModelInput.on("change", (_e, cx) => {
      this.aiConfig = {
        ...this.aiConfig,
        model: this.aiModelInput.value(),
      };
      saveAiConfig(this.aiConfig);
      cx.notify();
    });
    this.aiModelInput.on("focus", (_e, cx) => {
      this.aiModelTyping = true;
      cx.notify();
    });
    this.aiModelInput.on("blur", (_e, cx) => {
      this.aiModelTyping = false;
      cx.notify();
    });

    if (checking()) return;

    // Keyboard focus command when navigated via pane.go
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.handle.focus();
          cx.notify();
        } else if (cmd === "refresh") {
          this.refresh(cx, true);
        } else if (cmd === "ai-review") {
          this.runAiReview(cx);
        }
      }
    });

    this.startTimer(cx);
    this.refresh(cx, true);
  }

  async close() {
    this.context?.watch?.pending?.cancel?.();
    this.pollTask?.cancel?.();
  }

  startTimer(cx) {
    if (this.pollTask && !this.pollTask.is_done()) return;
    this.pollTask = cx.timer.every(1000, (cx) => {
      if (window()?.visible === false) {
        this.pollTask?.cancel?.();
        this.pollTask = null;
        return;
      }
      this.tickAgentReaction(cx);
      this.refreshIfDue(cx);
    });
  }

  tickAgentReaction(cx) {
    const { target } = resolveTarget(this.selectedTarget);
    const addr = target?.address ?? null;
    const status = target?.status ?? null;
    if (addr && addr === this.lastTargetAddress) {
      if (this.lastTargetStatus === "working" && (status === "done" || status === "idle")) {
        this.reactionNote = `${target.name} finished — refreshing diff`;
        this.refresh(cx, true);
      } else if (status === "working" && this.lastTargetStatus !== "working") {
        this.reactionNote = null;
        cx.notify();
      }
    }
    this.lastTargetAddress = addr;
    this.lastTargetStatus = status;
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel?.();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const changed = await watch.pending;
          if (changed.length && context.watch === watch && this.isCurrent(context)) {
            context.dirtyAt = Date.now() + 250;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  isCurrent(context) {
    return this.context === context && locationKey() === context.key;
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!this.context || !active || this.loading) return;
    const now = Date.now();
    if (refocused || (this.context.dirtyAt && now >= this.context.dirtyAt) || now >= this.context.pollAt) {
      this.refresh(cx, false);
    }
  }

  refresh(cx, force = false) {
    if (checking()) return;
    const loc = activeLocation();
    const nextKey = locationKey();
    const visiting = nextKey !== this.context?.key;
    if (visiting) {
      this.context?.watch?.pending?.cancel?.();
      this.context = { key: nextKey, on: loc.on, dirtyAt: 0, pollAt: 0 };
      this.repo = null;
      this.selectedFile = null;
      this.diffRows = [];
      this.draftLine = null;
      this.basePickerOpen = false;
      this.targetPickerOpen = false;
      this.aiPopoverOpen = false;
      this.aiRunId++;
      this.aiReviewing = false;
      this.repoReviewInstruction = null;
      this.repoReviewInstructionRoot = null;
      this.notice = null;
      this.reactionNote = null;
      this.loading = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!loc.cwd) {
      context.dirtyAt = 0;
      context.pollAt = now + 8000;
      return;
    }
    if (this.loading && !force) return;
    context.dirtyAt = 0;
    context.pollAt = now + 10000;
    this.loading = true;

    cx.spawn(async (cx) => {
      try {
        const overrides = {
          baseOverride: this.review?.baseOverride,
          modeOverride: this.review?.modeOverride,
        };
        const result = await loadRepoPR(loc.cwd, loc.on, overrides);
        if (!this.isCurrent(context)) return;

        if (result.error) {
          this.repo = result;
          this.repoKey = null;
          this.diffRows = [];
          syncBadge(emptyReview(), 0);
          return;
        }

        const nextRepoKey = reviewKey(result.root, result.branch);
        if (nextRepoKey !== this.repoKey) {
          this.repoKey = nextRepoKey;
          this.review = loadReview(nextRepoKey);
          // Re-run once if stored base/mode override differs from what we just loaded
          if (
            this.review.baseOverride !== overrides.baseOverride ||
            this.review.modeOverride !== overrides.modeOverride
          ) {
            const reloaded = await loadRepoPR(loc.cwd, loc.on, {
              baseOverride: this.review.baseOverride,
              modeOverride: this.review.modeOverride,
            });
            if (!this.isCurrent(context)) return;
            this.repo = reloaded;
          } else {
            this.repo = result;
          }
        } else {
          this.repo = result;
        }

        this.watch(this.repo.root, context, cx);
        if (this.repo.root && this.repo.root !== this.repoReviewInstructionRoot) {
          this.repoReviewInstructionRoot = this.repo.root;
          const repoInstr = await loadRepoReviewInstruction(this.repo.root, context.on);
          if (!this.isCurrent(context)) return;
          this.repoReviewInstruction = repoInstr;
        }
        const files = this.visibleBaseFiles();
        syncBadge(this.review, files.length);

        if (this.extFilter && !files.some((f) => fileExt(f.path) === this.extFilter)) {
          this.extFilter = null;
        }
        const visibleFiles = filterFiles(files, this.extFilter, this.filterQuery);
        if (this.selectedFile && !visibleFiles.some((f) => f.path === this.selectedFile)) {
          this.selectedFile = null;
          this.diffRows = [];
          this.draftLine = null;
        }
        if (!this.selectedFile && visibleFiles.length > 0) {
          this.selectedFile = visibleFiles[0].path;
        }
        if (this.selectedFile) {
          await this.loadSelectedDiff(context, cx);
        } else {
          this.diffRows = [];
        }
      } catch (err) {
        if (this.isCurrent(context)) {
          this.repo = { error: String(err) };
          this.diffRows = [];
        }
      } finally {
        if (this.context === context) {
          this.loading = false;
          context.pollAt = Date.now() + 10000;
        }
        cx.notify();
      }
    });
  }

  async loadSelectedDiff(context, cx) {
    const file = this.repo?.files?.find((f) => f.path === this.selectedFile);
    if (!file) {
      this.diffRows = [];
      return;
    }
    this.diffLoading = true;
    cx.notify();
    try {
      const diff = await loadFileDiff(this.repo, file, context.on);
      if (!this.isCurrent(context) || this.selectedFile !== file.path) return;
      if (file.fresh && diff.add > 0) file.add = diff.add;
      this.diffRows = diff.rows;
    } catch (err) {
      if (this.isCurrent(context) && this.selectedFile === file.path) {
        this.diffRows = [{ id: "err", kind: "", oldLine: null, newLine: null, text: `Cannot load diff: ${err}` }];
      }
    } finally {
      if (this.context === context) this.diffLoading = false;
    }
  }

  visibleBaseFiles() {
    const raw = this.repo?.files ?? [];
    return this.hideIgnored ? raw.filter((f) => !f.ignored) : raw;
  }

  selectFile(filePath, cx) {
    const target = this.repo?.files?.find((f) => f.path === filePath);
    if (target?.ignored && this.hideIgnored) {
      this.hideIgnored = false;
      saveHideIgnored(false);
      syncBadge(this.review, this.visibleBaseFiles().length);
    }
    if (this.selectedFile === filePath && this.tab === "files") return;
    this.selectedFile = filePath;
    this.tab = "files";
    this.diffLimit = INITIAL_DIFF_LIMIT;
    this.draftLine = null;
    this.diffRows = [];
    const context = this.context;
    if (context) {
      cx.spawn(async (cx) => {
        await this.loadSelectedDiff(context, cx);
        cx.notify();
      });
    }
    cx.notify();
  }

  ensureSelectedInFiltered(cx) {
    const files = this.visibleBaseFiles();
    const filtered = filterFiles(files, this.extFilter, this.filterQuery);
    if (!filtered.length) {
      this.selectedFile = null;
      this.diffRows = [];
      this.draftLine = null;
      return;
    }
    if (!this.selectedFile || !filtered.some((f) => f.path === this.selectedFile)) {
      this.selectedFile = filtered[0].path;
      this.diffLimit = INITIAL_DIFF_LIMIT;
      this.draftLine = null;
      this.diffRows = [];
      const context = this.context;
      if (context) {
        cx.spawn(async (cx) => {
          await this.loadSelectedDiff(context, cx);
          cx.notify();
        });
      }
    }
  }

  setExtFilter(ext, cx) {
    this.extFilter = this.extFilter === ext ? null : ext;
    this.ensureSelectedInFiltered(cx);
    cx.notify();
  }

  clearFileFilters(cx) {
    this.extFilter = null;
    this.filterQuery = "";
    this.filterInput.set_value("");
    this.ensureSelectedInFiltered(cx);
    cx.notify();
  }

  toggleHideIgnored(cx) {
    this.hideIgnored = !this.hideIgnored;
    saveHideIgnored(this.hideIgnored);
    const baseFiles = this.visibleBaseFiles();
    if (this.extFilter && !baseFiles.some((f) => fileExt(f.path) === this.extFilter)) {
      this.extFilter = null;
    }
    syncBadge(this.review, baseFiles.length);
    this.ensureSelectedInFiltered(cx);
    cx.notify();
  }

  persistReview() {
    if (!this.repoKey) return;
    saveReview(this.repoKey, this.review);
    syncBadge(this.review, this.visibleBaseFiles().length);
  }

  toggleViewed(filePath, cx) {
    const next = { ...(this.review.viewedFiles ?? {}) };
    if (next[filePath]) delete next[filePath];
    else next[filePath] = true;
    this.review = { ...this.review, viewedFiles: next };
    this.persistReview();
    cx.notify();
  }

  setBaseOrMode({ baseOverride, modeOverride }, cx) {
    this.review = {
      ...this.review,
      baseOverride: baseOverride !== undefined ? baseOverride : this.review.baseOverride,
      modeOverride: modeOverride !== undefined ? modeOverride : this.review.modeOverride,
    };
    this.basePickerOpen = false;
    this.persistReview();
    this.refresh(cx, true);
    cx.notify();
  }

  openDraftForRow(filePath, row, cx) {
    if (this.draftLine && this.draftLine.file === filePath && this.draftLine.rowId === row.id) {
      this.draftLine = null;
      this.inlineInput.blur();
      this.handle.focus();
      cx.notify();
      return;
    }
    this.draftLine = {
      file: filePath,
      rowId: row.id,
      line: row.newLine,
      oldLine: row.oldLine,
      kind: row.kind,
      code: row.text,
    };
    this.inlineText = "";
    this.inlineInput.set_value("");
    this.inlineInput.focus();
    cx.notify();
  }

  cancelDraft(cx) {
    this.draftLine = null;
    this.inlineText = "";
    this.inlineInput.set_value("");
    this.inlineInput.blur();
    this.handle.focus();
    cx.notify();
  }

  saveInlineComment(cx) {
    const body = this.inlineInput.value().trim();
    if (!body || !this.draftLine) return;
    const entry = {
      id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      file: this.draftLine.file,
      line: this.draftLine.line,
      oldLine: this.draftLine.oldLine,
      kind: this.draftLine.kind,
      code: this.draftLine.code,
      body,
      status: "pending",
      createdAt: Date.now(),
    };
    this.review = {
      ...this.review,
      comments: [...this.review.comments, entry],
    };
    this.draftLine = null;
    this.inlineText = "";
    this.inlineInput.set_value("");
    this.inlineInput.blur();
    this.notice = null;
    this.persistReview();
    cx.notify();
  }

  toggleResolveComment(id, cx) {
    const comments = this.review.comments.map((c) => {
      if (c.id !== id) return c;
      return { ...c, status: c.status === "resolved" ? "sent" : "resolved" };
    });
    this.review = { ...this.review, comments };
    this.persistReview();
    cx.notify();
  }

  deleteComment(id, cx) {
    const comments = this.review.comments.filter((c) => c.id !== id);
    this.review = { ...this.review, comments };
    this.persistReview();
    cx.notify();
  }

  resetReview(cx) {
    this.review = {
      ...emptyReview(),
      baseOverride: this.review.baseOverride,
      modeOverride: this.review.modeOverride,
    };
    this.reviewText = "";
    this.reviewInput.set_value("");
    this.draftLine = null;
    this.notice = "Review state cleared";
    this.noticeLevel = "info";
    this.reactionNote = null;
    this.persistReview();
    cx.notify();
  }

  setAiEffort(effort, cx) {
    const next = effort === "xhigh" ? "xhigh" : "high";
    this.aiConfig = { ...this.aiConfig, effort: next };
    saveAiConfig(this.aiConfig);
    cx.notify();
  }

  setAiModel(modelKey, cx) {
    const next = typeof modelKey === "string" ? modelKey.trim() : "";
    this.aiConfig = { ...this.aiConfig, model: next };
    this.aiModelInput.set_value(next);
    saveAiConfig(this.aiConfig);
    cx.notify();
  }

  refreshAiModels(cx, force = false) {
    if (checking() || this.aiModelsLoading || (this.aiModelsFetched && !force)) return;
    this.aiModelsLoading = true;
    const on = this.context?.on ?? null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const list = await fetchAgyModels(on);
        if (list?.length) {
          this.aiModels = list;
          this.aiModelsFetched = true;
          saveCachedAgyModels(list);
        }
      } catch {
        // Keep existing / fallback models silently
      } finally {
        this.aiModelsLoading = false;
        cx.notify();
      }
    });
  }

  resetAiInstruction(cx) {
    this.aiConfig = { ...this.aiConfig, instruction: DEFAULT_AI_INSTRUCTION };
    this.aiInstructionInput.set_value(DEFAULT_AI_INSTRUCTION);
    saveAiConfig(this.aiConfig);
    cx.notify();
  }

  cancelAiReview(cx) {
    if (!this.aiReviewing) return;
    this.aiRunId++;
    this.aiReviewing = false;
    this.notice = "AI review cancelled.";
    this.noticeLevel = "info";
    cx.notify();
  }

  runAiReview(cx) {
    if (this.aiReviewing || checking()) return;
    if (!this.repo || this.repo.error) {
      this.notice = this.repo?.error || "Open a git repository before running AI review.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    const rawFiles = this.repo.files ?? [];
    const allFiles = this.visibleBaseFiles();
    const targetFiles = filterFiles(allFiles, this.extFilter, this.filterQuery);
    const isFiltered = Boolean(this.extFilter || this.filterQuery.trim());

    if (!targetFiles.length) {
      this.notice = isFiltered
        ? "No files match the active filter to review."
        : this.hideIgnored && rawFiles.some((f) => f.ignored)
        ? "All changed files are hidden by .gitignore. Turn off 'Hide ignored' to review them."
        : "No changed files to review on this branch.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    const context = this.context;
    const repoSnapshot = this.repo;
    const repoKeySnapshot = this.repoKey;
    const configSnapshot = {
      effort: this.aiConfig.effort === "xhigh" ? "xhigh" : "high",
      model: (this.aiModelInput.value() || "").trim(),
      instruction: this.aiInstructionInput.value(),
    };
    const resolved = resolveAgySelection(configSnapshot.model, configSnapshot.effort, this.aiModels);
    const runId = ++this.aiRunId;

    this.aiReviewing = true;
    this.aiPopoverOpen = false;
    this.basePickerOpen = false;
    this.targetPickerOpen = false;
    const runTargetLabel = resolved.modelArg
      ? `${resolved.shortLabel} · ${resolved.effortArg}`
      : resolved.effortArg;
    this.notice = `Running agy review (${runTargetLabel}) on ${targetFiles.length} file${
      targetFiles.length === 1 ? "" : "s"
    }${isFiltered ? " (filtered)" : ""}…`;
    this.noticeLevel = "info";
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const repoInstruction = await loadRepoReviewInstruction(repoSnapshot.root, context?.on);
        const result = await runAgyReview({
          repo: repoSnapshot,
          targetFiles,
          isFiltered,
          config: configSnapshot,
          repoInstruction,
          models: this.aiModels,
          on: context?.on,
        });

        if (this.aiRunId !== runId || !this.isCurrent(context) || this.repoKey !== repoKeySnapshot) {
          return;
        }

        this.repoReviewInstruction = repoInstruction;

        // Replace previous pending AI comments while keeping human comments and sent/resolved history
        const keptComments = this.review.comments.filter(
          (c) => !(c.source === "ai" && c.status === "pending")
        );
        const nextComments = [...keptComments, ...result.comments];

        const aiReviewEntry = {
          id: `ai-rev-${Date.now()}`,
          verdict: "ai_review",
          summary: result.summary,
          commentCount: result.comments.length,
          effort: result.effort,
          model: result.model,
          usedRepoInstruction: result.usedRepoInstruction,
          fileCount: result.fileCount,
          agentAddress: null,
          agentName: "agy",
          createdAt: Date.now(),
        };

        this.review = {
          ...this.review,
          comments: nextComments,
          reviews: [aiReviewEntry, ...this.review.reviews],
        };

        if (!this.reviewInput.value().trim() && result.summary) {
          this.reviewInput.set_value(result.summary);
          this.reviewText = result.summary;
        }

        this.persistReview();

        const countText =
          result.comments.length > 0
            ? `${result.comments.length} inline comment${result.comments.length === 1 ? "" : "s"} queued`
            : "no inline issues found";
        const modelInfo = result.model ? `${result.modelLabel || result.model} · ` : "";
        const body = `agy (${modelInfo}${result.effort}${
          result.usedRepoInstruction ? " + REVIEW.md" : ""
        }): ${countText}.`;
        this.notice = `AI Review complete · ${body}`;
        this.noticeLevel = "success";
        notify({
          title: "AI Review complete",
          body,
          level: "success",
        });
      } catch (err) {
        if (this.aiRunId !== runId || !this.isCurrent(context)) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.notice = `AI review failed: ${msg}`;
        this.noticeLevel = "error";
        notify({
          title: "AI Review failed",
          body: msg,
          level: "error",
        });
      } finally {
        if (this.aiRunId === runId) {
          this.aiReviewing = false;
        }
        cx.notify();
      }
    });
  }

  submitReview(verdict, cx) {
    if (this.sending) return;
    const summary = this.reviewInput.value().trim();
    const pending = this.review.comments.filter((c) => c.status === "pending");

    if (verdict === "submit" && !summary && pending.length === 0) {
      this.notice = "Add a review note or click any diff line to comment before submitting.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    const createPrAction = layoutOptions().create_pr_action || "create_pr";
    const shouldSendToAgent = !(verdict === "create_pr" && createPrAction === "local_only");
    const { target } = resolveTarget(this.selectedTarget);

    if (shouldSendToAgent && !target) {
      const prompt = buildReviewPrompt({ verdict, repo: this.repo, summary, comments: pending });
      cx.write_to_clipboard(prompt);
      this.notice = "No terminal target found — review copied to clipboard.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    const prompt = buildReviewPrompt({ verdict, repo: this.repo, summary, comments: pending });

    const finalize = (sentTo) => {
      const nextStatus = verdict === "create_pr" ? "pr_created" : "submitted";
      const pendingIds = new Set(pending.map((c) => c.id));
      const updatedComments = this.review.comments.map((c) =>
        pendingIds.has(c.id) ? { ...c, status: "sent" } : c
      );
      const reviewEntry = {
        id: `r-${Date.now()}`,
        verdict,
        summary,
        commentCount: pending.length,
        agentAddress: sentTo?.address ?? null,
        agentName: sentTo?.name ?? null,
        createdAt: Date.now(),
      };
      this.review = {
        ...this.review,
        status: nextStatus,
        comments: updatedComments,
        reviews: [reviewEntry, ...this.review.reviews],
      };
      this.reviewText = "";
      this.reviewInput.set_value("");
      this.reviewInput.blur();
      this.reactionNote = null;
      this.persistReview();

      const label = verdict === "create_pr" ? "Create PR requested" : "Review submitted";
      const body = sentTo
        ? `Sent to ${sentTo.name} (${sentTo.address})${pending.length ? ` with ${pending.length} inline comment${pending.length === 1 ? "" : "s"}` : ""}.`
        : "Recorded locally.";
      this.notice = `${label} · ${body}`;
      this.noticeLevel = verdict === "create_pr" ? "success" : "info";
      notify({
        title: label,
        body,
        level: verdict === "create_pr" ? "success" : "info",
      });
    };

    if (!shouldSendToAgent) {
      finalize(null);
      cx.notify();
      return;
    }

    this.sending = true;
    this.notice = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        await dispatchReviewToAgent(target.address, prompt);
        finalize(target);
      } catch (err) {
        cx.write_to_clipboard(prompt);
        this.notice = `Could not send to ${target.address} (${err}). Review copied to clipboard.`;
        this.noticeLevel = "error";
        notify({
          title: "PR review send failed",
          body: `${err} — copied review to clipboard`,
          level: "error",
        });
      } finally {
        this.sending = false;
        cx.notify();
      }
    });
  }

  renderStatusPill(t) {
    const status = this.review?.status || "open";
    if (status === "pr_created" || status === "approved") {
      return h_flex()
        .h(20)
        .px(7)
        .gap(4)
        .flex_none()
        .items_center()
        .rounded(10)
        .bg(alpha(t.ansi2, "24"))
        .border_1()
        .border_color(alpha(t.ansi2, "55"))
        .text_size(11)
        .font_semibold()
        .text_color(t.ansi2)
        .child(svg("mods/partial-github-pr/check.svg").size(11))
        .child("PR requested");
    }
    if (status === "submitted" || status === "changes_requested") {
      return h_flex()
        .h(20)
        .px(7)
        .gap(4)
        .flex_none()
        .items_center()
        .rounded(10)
        .bg(alpha(t.blocked, "22"))
        .border_1()
        .border_color(alpha(t.blocked, "55"))
        .text_size(11)
        .font_semibold()
        .text_color(t.blocked)
        .child(svg("mods/partial-github-pr/comment.svg").size(11))
        .child("Feedback sent");
    }
    return h_flex()
      .h(20)
      .px(7)
      .gap(4)
      .flex_none()
      .items_center()
      .rounded(10)
      .bg(alpha(t.ansi2, "1d"))
      .border_1()
      .border_color(alpha(t.ansi2, "44"))
      .text_size(11)
      .font_semibold()
      .text_color(t.ansi2)
      .child(svg("mods/partial-github-pr/pr.svg").size(11))
      .child("Open");
  }

  renderHeader(t, stop) {
    const repo = this.repo;
    const files = this.visibleBaseFiles();
    const filteredFiles = filterFiles(files, this.extFilter, this.filterQuery);
    const isFiltered = Boolean(this.extFilter || this.filterQuery.trim());
    const totalAdd = files.reduce((n, f) => n + (f.add || 0), 0);
    const totalDel = files.reduce((n, f) => n + (f.del || 0), 0);
    const branchLabel = repo?.effectiveMode === "worktree"
      ? `HEAD ← ${repo?.branch || "working"}`
      : `${repo?.base || "main"} ← ${repo?.branch || "HEAD"}`;
    const hasState =
      this.review.status !== "open" ||
      this.review.comments.length > 0 ||
      this.review.reviews.length > 0;
    const modelFamilies = groupAgyModels(this.aiModels);
    const resolvedAi = resolveAgySelection(this.aiConfig.model, this.aiConfig.effort, this.aiModels);
    const effort = resolvedAi.effortArg;
    const effortLabel = effort === "xhigh" ? "XHigh" : "High";
    const instructionChanged = (this.aiConfig.instruction || "") !== DEFAULT_AI_INSTRUCTION;
    const runTooltipModel = resolvedAi.modelArg ? `--model ${resolvedAi.modelArg} ` : "";

    return v_flex()
      .flex_none()
      .px(12)
      .pt(10)
      .pb(8)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      // Title row
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(13.5)
              .font_semibold()
              .text_color(t.foreground)
              .child(repo?.title || (this.loading ? "Loading pull request…" : "Partial GitHub PR"))
          )
          // Split AI Review button (agy + model + high/xhigh + custom instruction)
          .child(
            h_flex()
              .flex_none()
              .items_center()
              .child(
                h_flex()
                  .id("pr-ai-review-run")
                  .h(22)
                  .px(7)
                  .gap(4)
                  .items_center()
                  .rounded_l(5)
                  .border_1()
                  .border_color(alpha(t.accent, this.aiReviewing ? "77" : "55"))
                  .bg(alpha(t.accent, this.aiReviewing ? "2a" : "1c"))
                  .text_size(11)
                  .font_semibold()
                  .text_color(t.accent)
                  .when(!this.aiReviewing, (btn) =>
                    btn.hover((s) => s.bg(alpha(t.accent, "2e"))).cursor_pointer()
                  )
                  .tooltip(
                    this.aiReviewing
                      ? `agy review (${resolvedAi.buttonLabel}) in progress…`
                      : `Run agy review (${runTooltipModel}--effort ${effort}) on ${
                          isFiltered ? `${filteredFiles.length} filtered` : `${files.length}`
                        } file${(isFiltered ? filteredFiles.length : files.length) === 1 ? "" : "s"}`
                  )
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    if (this.aiReviewing) {
                      this.aiPopoverOpen = !this.aiPopoverOpen;
                      cx.notify();
                    } else {
                      this.runAiReview(cx);
                    }
                  })
                  .child(
                    this.aiReviewing
                      ? svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.accent).spin(900)
                      : svg("mods/partial-github-pr/sparkle.svg").size(11).text_color(t.accent)
                  )
                  .child(this.aiReviewing ? "Reviewing…" : resolvedAi.buttonLabel)
              )
              .child(
                h_flex()
                  .id("pr-ai-review-config")
                  .h(22)
                  .w(20)
                  .items_center()
                  .justify_center()
                  .rounded_r(5)
                  .border_y(1)
                  .border_r(1)
                  .border_color(alpha(t.accent, "55"))
                  .bg(this.aiPopoverOpen ? alpha(t.accent, "34") : alpha(t.accent, "14"))
                  .text_color(t.accent)
                  .hover((s) => s.bg(alpha(t.accent, "2c")))
                  .cursor_pointer()
                  .tooltip("Configure agy review (model, High/XHigh, custom instruction)")
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    this.aiPopoverOpen = !this.aiPopoverOpen;
                    this.basePickerOpen = false;
                    this.targetPickerOpen = false;
                    if (this.aiPopoverOpen && !this.aiModelsFetched) {
                      this.refreshAiModels(cx, false);
                    } else {
                      cx.notify();
                    }
                  })
                  .child(svg("mods/partial-github-pr/chevron-down.svg").size(10))
              )
          )
          .when(hasState, (el) =>
            el.child(
              h_flex()
                .id("pr-reset")
                .h(22)
                .px(6)
                .items_center()
                .rounded(5)
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .cursor_pointer()
                .tooltip("Clear review state & comments for this branch")
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => this.resetReview(cx))
                .child("Reset")
            )
          )
          .child(
            div()
              .id("pr-refresh")
              .size(24)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .cursor_pointer()
              .tooltip("Refresh git diff")
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                this.refresh(cx, true);
                cx.notify();
              })
              .child(
                this.loading
                  ? svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900)
                  : svg("mods/partial-github-pr/refresh.svg").size(13)
              )
          )
      )
      // Status pill + branch badge + stats row
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(this.renderStatusPill(t))
          .when(Boolean(repo && !repo.error), (el) =>
            el.child(
              h_flex()
                .id("pr-base-toggle")
                .h(20)
                .px(7)
                .gap(4)
                .min_w(0)
                .items_center()
                .rounded(6)
                .bg(this.basePickerOpen ? t.selected : t.raised)
                .border_1()
                .border_color(t.border)
                .text_size(11)
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .cursor_pointer()
                .tooltip("Switch base branch or diff mode")
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  this.basePickerOpen = !this.basePickerOpen;
                  this.targetPickerOpen = false;
                  this.aiPopoverOpen = false;
                  cx.notify();
                })
                .child(div().min_w(0).truncate().child(branchLabel))
                .child(svg("mods/partial-github-pr/chevron-down.svg").size(10).flex_none())
            )
          )
          .child(div().flex_1())
          .when(Boolean(repo && !repo.error), (el) =>
            el
              .child(div().flex_none().text_size(11).font_medium().text_color(t.ansi2).child(`+${totalAdd}`))
              .child(div().flex_none().text_size(11).font_medium().text_color(t.ansi1).child(`−${totalDel}`))
          )
      )
      // Optional inline AI Review config popover
      .when(this.aiPopoverOpen, (el) =>
        el.child(
          v_flex()
            .mt(2)
            .p(9)
            .gap(7)
            .rounded(8)
            .bg(t.surface)
            .border_1()
            .border_color(alpha(t.accent, "55"))
            .on_mouse_down("left", stop)
            // Popover header row
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(svg("mods/partial-github-pr/sparkle.svg").size(12).text_color(t.accent))
                .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("agy Review"))
                .child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(isFiltered ? alpha(t.accent, "20") : t.raised)
                    .text_size(10)
                    .text_color(isFiltered ? t.accent : t.muted)
                    .child(
                      isFiltered
                        ? `Filtered: ${filteredFiles.length}/${files.length} files`
                        : `${files.length} file${files.length === 1 ? "" : "s"}`
                    )
                )
                .child(div().flex_1())
                .child(
                  div()
                    .id("pr-ai-popover-close")
                    .size(18)
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(4)
                    .text_color(t.dim)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .cursor_pointer()
                    .on_click((_e, cx) => {
                      this.aiPopoverOpen = false;
                      cx.notify();
                    })
                    .child(svg("mods/partial-github-pr/x.svg").size(10))
                )
            )
            // Model selector chips (Default + live agy models: Neon, Carbon, Hydrogen, Opus, Sonnet, Orchestrator…)
            .child(
              v_flex()
                .gap(5)
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(div().text_size(11).text_color(t.dim).child("Model:"))
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .font_family(settings().font_family ?? "JetBrains Mono")
                        .text_size(10)
                        .text_color(t.muted)
                        .child(resolvedAi.modelArg || "agy default")
                    )
                    .child(
                      div()
                        .id("pr-ai-models-refresh")
                        .size(18)
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(4)
                        .text_color(t.dim)
                        .hover((s) => s.bg(t.hover).text_color(t.foreground))
                        .cursor_pointer()
                        .tooltip("Refresh available models from agy")
                        .on_click((_e, cx) => this.refreshAiModels(cx, true))
                        .child(
                          this.aiModelsLoading
                            ? svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(900)
                            : svg("mods/partial-github-pr/refresh.svg").size(10)
                        )
                    )
                )
                .child(
                  h_flex()
                    .gap(4)
                    .flex_wrap()
                    .items_center()
                    .child(
                      h_flex()
                        .id("pr-ai-model-default")
                        .h(21)
                        .px(7)
                        .items_center()
                        .rounded(5)
                        .border_1()
                        .border_color(resolvedAi.familyKey === "" ? t.accent : t.border)
                        .bg(resolvedAi.familyKey === "" ? alpha(t.accent, "22") : t.raised)
                        .text_size(10.5)
                        .when(resolvedAi.familyKey === "", (c) => c.font_semibold().text_color(t.foreground))
                        .when(resolvedAi.familyKey !== "", (c) =>
                          c.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                        )
                        .cursor_pointer()
                        .tooltip("Use agy default model")
                        .on_click((_e, cx) => this.setAiModel("", cx))
                        .child("Default")
                    )
                    .children(
                      modelFamilies.map((fam) => {
                        const active = resolvedAi.familyKey === fam.key;
                        return h_flex()
                          .id(`pr-ai-model-${fam.key}`)
                          .h(21)
                          .px(7)
                          .items_center()
                          .rounded(5)
                          .border_1()
                          .border_color(active ? t.accent : t.border)
                          .bg(active ? alpha(t.accent, "22") : t.raised)
                          .text_size(10.5)
                          .when(active, (c) => c.font_semibold().text_color(t.foreground))
                          .when(!active, (c) =>
                            c.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                          )
                          .cursor_pointer()
                          .tooltip(fam.displayName)
                          .on_click((_e, cx) => this.setAiModel(fam.key, cx))
                          .child(fam.shortLabel);
                      })
                    )
                )
                .child(
                  h_flex()
                    .h(24)
                    .px(7)
                    .items_center()
                    .rounded(6)
                    .border_1()
                    .border_color(this.aiModelTyping ? t.accent : t.input)
                    .bg(t.background)
                    .child(
                      Input.new(this.aiModelInput)
                        .flex_1()
                        .min_w(0)
                        .h_full()
                        .text_size(11)
                        .text_color(t.foreground)
                    )
                )
            )
            // Effort toggle row
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().text_size(11).text_color(t.dim).child("Effort:"))
                .child(
                  h_flex()
                    .id("pr-ai-effort-high")
                    .h(22)
                    .px(8)
                    .items_center()
                    .rounded(5)
                    .border_1()
                    .border_color(effort === "high" ? t.accent : t.border)
                    .bg(effort === "high" ? alpha(t.accent, "22") : t.raised)
                    .text_size(11)
                    .when(effort === "high", (c) => c.font_semibold().text_color(t.foreground))
                    .when(effort !== "high", (c) => c.text_color(t.muted).hover((s) => s.bg(t.hover)))
                    .cursor_pointer()
                    .on_click((_e, cx) => this.setAiEffort("high", cx))
                    .child("High")
                )
                .child(
                  h_flex()
                    .id("pr-ai-effort-xhigh")
                    .h(22)
                    .px(8)
                    .items_center()
                    .rounded(5)
                    .border_1()
                    .border_color(
                      resolvedAi.supportsXHigh && effort === "xhigh" ? t.accent : t.border
                    )
                    .bg(
                      resolvedAi.supportsXHigh && effort === "xhigh"
                        ? alpha(t.accent, "22")
                        : t.raised
                    )
                    .text_size(11)
                    .when(resolvedAi.supportsXHigh && effort === "xhigh", (c) =>
                      c.font_semibold().text_color(t.foreground)
                    )
                    .when(resolvedAi.supportsXHigh && effort !== "xhigh", (c) =>
                      c.text_color(t.muted).hover((s) => s.bg(t.hover)).cursor_pointer()
                    )
                    .when(!resolvedAi.supportsXHigh, (c) =>
                      c
                        .opacity(0.45)
                        .text_color(t.dim)
                        .tooltip(`${resolvedAi.displayName} supports up to High`)
                    )
                    .when(resolvedAi.supportsXHigh, (c) =>
                      c.on_click((_e, cx) => this.setAiEffort("xhigh", cx))
                    )
                    .child("XHigh")
                )
                .child(div().flex_1())
                .when(Boolean(this.repoReviewInstruction), (row) =>
                  row.child(
                    div()
                      .px(5)
                      .py(1)
                      .rounded(4)
                      .bg(alpha(t.ansi2, "20"))
                      .border_1()
                      .border_color(alpha(t.ansi2, "44"))
                      .text_size(10)
                      .font_medium()
                      .text_color(t.ansi2)
                      .tooltip("Repository REVIEW.md detected and will be included with your custom instructions")
                      .child("+ REVIEW.md")
                  )
                )
            )
            // Custom instruction textarea
            .child(
              v_flex()
                .gap(4)
                .child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .child(div().text_size(11).text_color(t.dim).child("Custom instruction (saved globally)"))
                    .child(div().flex_1())
                    .when(instructionChanged, (row) =>
                      row.child(
                        div()
                          .id("pr-ai-instruction-reset")
                          .px(5)
                          .py(1)
                          .rounded(4)
                          .text_size(10)
                          .text_color(t.muted)
                          .hover((s) => s.bg(t.hover).text_color(t.foreground))
                          .cursor_pointer()
                          .on_click((_e, cx) => this.resetAiInstruction(cx))
                          .child("Reset default")
                      )
                    )
                )
                .child(
                  div()
                    .rounded(7)
                    .border_1()
                    .border_color(this.aiInstructionTyping ? t.accent : t.input)
                    .bg(t.background)
                    .p(6)
                    .child(
                      Textarea.new(this.aiInstructionInput)
                        .w_full()
                        .text_size(11.5)
                        .text_color(t.foreground)
                    )
                )
            )
            // Footer actions
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(10)
                    .text_color(t.dim)
                    .child("--mode plan · read-only · queues Pending comments")
                )
                .when(this.aiReviewing, (row) =>
                  row.child(
                    h_flex()
                      .id("pr-ai-review-cancel")
                      .h(26)
                      .px(10)
                      .items_center()
                      .rounded(6)
                      .border_1()
                      .border_color(alpha(t.ansi1, "55"))
                      .bg(alpha(t.ansi1, "18"))
                      .text_size(11)
                      .font_semibold()
                      .text_color(t.ansi1)
                      .hover((s) => s.bg(alpha(t.ansi1, "28")))
                      .cursor_pointer()
                      .on_click((_e, cx) => this.cancelAiReview(cx))
                      .child("Cancel")
                  )
                )
                .when(!this.aiReviewing, (row) =>
                  row.child(
                    h_flex()
                      .id("pr-ai-review-popover-run")
                      .h(26)
                      .px(10)
                      .gap(5)
                      .items_center()
                      .rounded(6)
                      .bg(t.accent)
                      .text_size(11)
                      .font_semibold()
                      .text_color(inkOn(t.accent))
                      .hover((s) => s.opacity(0.9))
                      .cursor_pointer()
                      .on_click((_e, cx) => this.runAiReview(cx))
                      .child(svg("mods/partial-github-pr/sparkle.svg").size(11))
                      .child(`Run ${resolvedAi.shortLabel === "Default" ? effortLabel : resolvedAi.buttonLabel}`)
                  )
                )
            )
        )
      )
      // Optional inline base/mode picker
      .when(this.basePickerOpen && Boolean(repo && !repo.error), (el) =>
        el.child(
          v_flex()
            .mt(2)
            .p(8)
            .gap(6)
            .rounded(8)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().text_size(11).text_color(t.dim).child("Diff mode:"))
                .child(
                  h_flex()
                    .id("mode-branch")
                    .h(22)
                    .px(8)
                    .items_center()
                    .rounded(5)
                    .text_size(11)
                    .cursor_pointer()
                    .bg(this.review.modeOverride !== "worktree" ? t.selected : t.raised)
                    .text_color(this.review.modeOverride !== "worktree" ? t.foreground : t.muted)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.setBaseOrMode({ modeOverride: "auto" }, cx))
                    .child("Branch + working tree")
                )
                .child(
                  h_flex()
                    .id("mode-worktree")
                    .h(22)
                    .px(8)
                    .items_center()
                    .rounded(5)
                    .text_size(11)
                    .cursor_pointer()
                    .bg(this.review.modeOverride === "worktree" ? t.selected : t.raised)
                    .text_color(this.review.modeOverride === "worktree" ? t.foreground : t.muted)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.setBaseOrMode({ modeOverride: "worktree" }, cx))
                    .child("Working tree only")
                )
            )
            .when((repo?.branches?.length ?? 0) > 0, (box) =>
              box.child(
                h_flex()
                  .gap(4)
                  .flex_wrap()
                  .items_center()
                  .child(div().text_size(11).text_color(t.dim).mr(2).child("Base:"))
                  .children(
                    repo.branches.slice(0, 8).map((b) => {
                      const active = repo.base === b && this.review.modeOverride !== "worktree";
                      return h_flex()
                        .id(`base-${b}`)
                        .h(20)
                        .px(6)
                        .items_center()
                        .rounded(5)
                        .text_size(11)
                        .cursor_pointer()
                        .bg(active ? t.selected : t.raised)
                        .text_color(active ? t.foreground : t.muted)
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) =>
                          this.setBaseOrMode({ baseOverride: b, modeOverride: "auto" }, cx)
                        )
                        .child(b);
                    })
                  )
              )
            )
        )
      );
  }

  renderAgentStrip(t, target, targets, stop) {
    const status = target?.status || "idle";
    const statusText =
      status === "working"
        ? "Working on changes…"
        : status === "blocked"
        ? "Needs your input"
        : status === "done"
        ? "Finished — ready to review"
        : this.reactionNote || "Ready for review";
    const statusColor =
      status === "working"
        ? t.working
        : status === "blocked"
        ? t.blocked
        : status === "done"
        ? t.done
        : t.dim;

    return v_flex()
      .flex_none()
      .border_b(1)
      .border_color(t.border)
      .bg(status === "working" ? alpha(t.working, "10") : status === "blocked" ? alpha(t.blocked, "12") : t.surface)
      .child(
        h_flex()
          .h(32)
          .px(12)
          .gap(7)
          .items_center()
          .when(Boolean(target), (row) =>
            row
              .child(
                h_flex()
                  .id("pr-agent-focus")
                  .gap(6)
                  .min_w(0)
                  .items_center()
                  .cursor_pointer()
                  .tooltip(`Focus ${target.name} (${target.address})`)
                  .on_mouse_down("left", stop)
                  .on_click(() => {
                    if (target.isAgent) run("agent.focus", { terminal: target.address });
                    else run("pane.focus", { terminal: target.address });
                  })
                  .when(Boolean(target.icon), (el) =>
                    el.child(
                      target.tint
                        ? svg(target.icon).size(13).flex_none().text_color(t.muted)
                        : image(target.icon).size(13).flex_none()
                    )
                  )
                  .child(
                    div()
                      .text_size(11.5)
                      .font_medium()
                      .text_color(t.foreground)
                      .truncate()
                      .child(target.name)
                  )
                  .child(
                    div()
                      .px(4)
                      .py(1)
                      .rounded(4)
                      .bg(t.raised)
                      .text_size(10)
                      .text_color(t.dim)
                      .child(target.address)
                  )
              )
              .child(
                status === "working"
                  ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
                  : div().size(6).rounded(3).flex_none().bg(statusColor)
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11)
                  .text_color(status === "idle" ? t.dim : statusColor)
                  .child(statusText)
              )
              .when(targets.length > 1, (el) =>
                el.child(
                  h_flex()
                    .id("pr-agent-switch")
                    .h(20)
                    .px(6)
                    .gap(3)
                    .flex_none()
                    .items_center()
                    .rounded(5)
                    .text_size(10.5)
                    .text_color(t.muted)
                    .bg(this.targetPickerOpen ? t.selected : t.raised)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .cursor_pointer()
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => {
                      this.targetPickerOpen = !this.targetPickerOpen;
                      this.basePickerOpen = false;
                      this.aiPopoverOpen = false;
                      cx.notify();
                    })
                    .child("Switch")
                    .child(svg("mods/partial-github-pr/chevron-down.svg").size(9))
                )
              )
          )
          .when(!target, (row) =>
            row
              .child(div().size(6).rounded(3).flex_none().bg(t.dim))
              .child(
                div()
                  .text_size(11)
                  .text_color(t.dim)
                  .child("No active terminal target — reviews will copy to clipboard")
              )
          )
      )
      .when(this.targetPickerOpen && targets.length > 1, (el) =>
        el.child(
          v_flex()
            .px(10)
            .pb(8)
            .gap(3)
            .children(
              targets.slice(0, 8).map((item) => {
                const chosen = item.address === target?.address;
                return h_flex()
                  .id(`target-${item.address}`)
                  .h(26)
                  .px(8)
                  .gap(6)
                  .items_center()
                  .rounded(6)
                  .cursor_pointer()
                  .bg(chosen ? t.selected : t.background)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.selectedTarget = item.address;
                    this.targetPickerOpen = false;
                    cx.notify();
                  })
                  .when(Boolean(item.icon), (r) =>
                    r.child(
                      item.tint
                        ? svg(item.icon).size(12).flex_none().text_color(t.muted)
                        : image(item.icon).size(12).flex_none()
                    )
                  )
                  .child(div().text_size(11.5).font_medium().text_color(t.foreground).child(item.name))
                  .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(item.title))
                  .child(div().text_size(10).text_color(t.dim).child(item.address));
              })
            )
        )
      );
  }

  renderTabs(t, stop) {
    const rawFilesCount = this.repo?.files?.length ?? 0;
    const filesCount = this.visibleBaseFiles().length;
    const timelineCount = this.review.reviews.length + this.review.comments.length;
    const pendingCount = this.review.comments.filter((c) => c.status === "pending").length;

    const tabItem = (id, labelText, iconPath, count, badgeCount = 0) => {
      const active = this.tab === id;
      return h_flex()
        .id(`pr-tab-${id}`)
        .h_full()
        .px(10)
        .gap(6)
        .items_center()
        .cursor_pointer()
        .border_b(2)
        .border_color(active ? t.accent : "#00000000")
        .text_size(12)
        .when(active, (el) => el.font_semibold().text_color(t.foreground))
        .when(!active, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          this.tab = id;
          cx.notify();
        })
        .child(svg(iconPath).size(13))
        .child(labelText)
        .child(
          div()
            .h(16)
            .px(5)
            .rounded(8)
            .flex()
            .items_center()
            .justify_center()
            .bg(t.raised)
            .text_size(10)
            .text_color(t.muted)
            .child(String(count))
        )
        .when(badgeCount > 0, (el) =>
          el.child(
            div()
              .h(16)
              .px(5)
              .rounded(8)
              .flex()
              .items_center()
              .justify_center()
              .bg(t.accent)
              .text_color(t.accent_foreground)
              .text_size(10)
              .font_semibold()
              .child(`${badgeCount} new`)
          )
        );
    };

    return h_flex()
      .h(34)
      .flex_none()
      .px(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(tabItem("conversation", "Conversation", "mods/partial-github-pr/comment.svg", timelineCount))
      .child(tabItem("files", "Files changed", "mods/partial-github-pr/file.svg", filesCount, pendingCount))
      .child(div().flex_1())
      .when(this.tab === "files" && rawFilesCount > 0, (el) =>
        el.child(
          h_flex()
            .id("pr-toggle-files")
            .h(22)
            .px(6)
            .gap(4)
            .items_center()
            .rounded(5)
            .text_size(11)
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .cursor_pointer()
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => {
              this.filesCollapsed = !this.filesCollapsed;
              cx.notify();
            })
            .child(
              svg(
                this.filesCollapsed
                  ? "mods/partial-github-pr/chevron-right.svg"
                  : "mods/partial-github-pr/chevron-down.svg"
              ).size(11)
            )
            .child(this.filesCollapsed ? "Show files" : "Hide files")
        )
      );
  }

  renderCommentCard(c, t, compact = false) {
    const lineLabel = c.line ? `L${c.line}` : c.oldLine ? `old L${c.oldLine}` : "diff";
    const statusColor =
      c.status === "resolved" ? t.ansi2 : c.status === "sent" ? t.accent : t.blocked;
    const statusLabel =
      c.status === "resolved" ? "Resolved" : c.status === "sent" ? "Sent" : "Pending";
    const isAi = c.source === "ai";
    const severityColor =
      c.severity === "bug"
        ? t.ansi1
        : c.severity === "warning"
        ? t.blocked
        : c.severity === "nit"
        ? t.dim
        : t.accent;

    return v_flex()
      .id(`comment-card-${c.id}`)
      .rounded(8)
      .border_1()
      .border_color(c.status === "pending" ? alpha(t.accent, "66") : t.border)
      .bg(t.surface)
      .p(8)
      .gap(5)
      .when(c.status === "resolved", (el) => el.opacity(0.68))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .when(!compact, (el) =>
            el.child(
              div()
                .id(`jump-${c.id}`)
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(11)
                .font_medium()
                .text_color(t.accent)
                .cursor_pointer()
                .hover((s) => s.underline())
                .on_click((_e, cx) => this.selectFile(c.file, cx))
                .child(`${c.file}:${lineLabel}`)
            )
          )
          .when(compact, (el) =>
            el.child(
              div()
                .flex_1()
                .text_size(11)
                .font_medium()
                .text_color(t.muted)
                .child(`Line ${lineLabel}`)
            )
          )
          .when(isAi, (el) =>
            el.child(
              h_flex()
                .px(5)
                .py(1)
                .gap(3)
                .items_center()
                .rounded(4)
                .bg(alpha(t.accent, "1e"))
                .text_size(10)
                .font_semibold()
                .text_color(t.accent)
                .child(svg("mods/partial-github-pr/sparkle.svg").size(9))
                .child("agy")
            )
          )
          .when(Boolean(c.severity), (el) =>
            el.child(
              div()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(alpha(severityColor, "20"))
                .text_size(10)
                .font_medium()
                .text_color(severityColor)
                .child(c.severity)
            )
          )
          .child(
            div()
              .px(5)
              .py(1)
              .rounded(4)
              .bg(alpha(statusColor, "20"))
              .text_size(10)
              .font_medium()
              .text_color(statusColor)
              .child(statusLabel)
          )
          .when(c.status !== "pending", (el) =>
            el.child(
              div()
                .id(`resolve-${c.id}`)
                .px(5)
                .py(1)
                .rounded(4)
                .text_size(10.5)
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .cursor_pointer()
                .on_click((_e, cx) => this.toggleResolveComment(c.id, cx))
                .child(c.status === "resolved" ? "Reopen" : "Resolve")
            )
          )
          .child(
            div()
              .id(`del-comment-${c.id}`)
              .size(18)
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.ansi1))
              .cursor_pointer()
              .tooltip("Remove comment")
              .on_click((_e, cx) => this.deleteComment(c.id, cx))
              .child(svg("mods/partial-github-pr/x.svg").size(10))
          )
      )
      .when(!compact && Boolean(c.code?.trim()), (el) =>
        el.child(
          div()
            .px(6)
            .py(3)
            .rounded(5)
            .bg(c.kind === "+" ? alpha(t.ansi2, "18") : c.kind === "-" ? alpha(t.ansi1, "18") : t.raised)
            .font_family(settings().font_family ?? "JetBrains Mono")
            .text_size(10.5)
            .text_color(t.muted)
            .truncate()
            .child(`${c.kind === "+" || c.kind === "-" ? c.kind : " "} ${c.code}`)
        )
      )
      .child(div().text_size(12).text_color(t.foreground).child(c.body));
  }

  renderConversationTab(t) {
    const repo = this.repo;
    const files = this.visibleBaseFiles();
    const commits = repo?.commits ?? [];
    const comments = this.review.comments;
    const reviews = this.review.reviews;
    const viewedCount = files.filter((f) => this.review.viewedFiles?.[f.path]).length;

    return div()
      .flex_1()
      .min_h(0)
      .relative()
      .child(
        v_flex()
          .id("pr-conversation-scroll")
          .absolute()
          .inset_0()
          .overflow_y_scroll()
          .p(12)
          .gap(12)
          // Overview card
          .child(
            v_flex()
              .rounded(8)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .p(10)
              .gap(8)
              .child(
                h_flex()
                  .items_center()
                  .gap(6)
                  .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Pull Request Summary"))
                  .child(div().flex_1())
                  .child(
                    div()
                      .text_size(11)
                      .text_color(t.dim)
                      .child(`${viewedCount}/${files.length} viewed`)
                  )
              )
              .child(
                div()
                  .text_size(11.5)
                  .text_color(t.muted)
                  .child(
                    repo?.effectiveMode === "worktree"
                      ? `Reviewing uncommitted changes on ${repo.branch} (${files.length} file${files.length === 1 ? "" : "s"}).`
                      : `Merging ${commits.length} commit${commits.length === 1 ? "" : "s"} + working tree from ${repo?.branch || "HEAD"} into ${repo?.base || "main"}.`
                  )
              )
              .when(commits.length > 0, (card) =>
                card.child(
                  v_flex()
                    .gap(4)
                    .pt(4)
                    .border_t(1)
                    .border_color(t.border)
                    .children(
                      commits.slice(0, 8).map((cm) =>
                        h_flex()
                          .gap(6)
                          .items_center()
                          .child(
                            div()
                              .px(4)
                              .py(1)
                              .rounded(4)
                              .bg(t.raised)
                              .font_family(settings().font_family ?? "JetBrains Mono")
                              .text_size(10)
                              .text_color(t.accent)
                              .child(cm.sha)
                          )
                          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(cm.subject))
                          .child(div().flex_none().text_size(10.5).text_color(t.dim).child(cm.when))
                      )
                    )
                )
              )
          )
          // Inline comments section
          .when(comments.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(6)
                .child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(`Inline comments (${comments.length})`))
                )
                .children(comments.map((c) => this.renderCommentCard(c, t, false)))
            )
          )
          // Review timeline
          .child(
            v_flex()
              .gap(6)
              .child(
                div()
                  .text_size(11.5)
                  .font_semibold()
                  .text_color(t.muted)
                  .child(`Review activity (${reviews.length})`)
              )
              .when(reviews.length === 0, (box) =>
                box.child(
                  div()
                    .rounded(8)
                    .border_1()
                    .border_color(t.border)
                    .p(12)
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child("No reviews submitted yet. Open Files changed, click any diff line to comment, then Submit feedback or Create PR below.")
                )
              )
              .children(
                reviews.map((rev) => {
                  const isAiReview = rev.verdict === "ai_review";
                  const isCreatePr = rev.verdict === "create_pr" || rev.verdict === "approve";
                  const badgeColor = isAiReview ? t.ansi5 : isCreatePr ? t.ansi2 : t.accent;
                  const badgeLabel = isAiReview
                    ? "AI Review"
                    : isCreatePr
                    ? "Create PR"
                    : "Submitted";
                  const aiMeta = isAiReview
                    ? [
                        `agy · ${rev.effort || "high"}`,
                        rev.model ? rev.model : null,
                        rev.usedRepoInstruction ? "REVIEW.md" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : null;
                  return v_flex()
                    .rounded(8)
                    .border_1()
                    .border_color(alpha(badgeColor, "44"))
                    .bg(t.surface)
                    .p(9)
                    .gap(5)
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(
                          h_flex()
                            .px(6)
                            .py(1)
                            .gap(4)
                            .items_center()
                            .rounded(5)
                            .bg(alpha(badgeColor, "22"))
                            .text_size(10.5)
                            .font_semibold()
                            .text_color(badgeColor)
                            .when(isAiReview, (el) =>
                              el.child(svg("mods/partial-github-pr/sparkle.svg").size(10))
                            )
                            .child(badgeLabel)
                        )
                        .when(Boolean(aiMeta), (r) =>
                          r.child(
                            div()
                              .min_w(0)
                              .truncate()
                              .text_size(10.5)
                              .text_color(t.dim)
                              .child(aiMeta)
                          )
                        )
                        .when(!isAiReview && Boolean(rev.agentAddress), (r) =>
                          r.child(
                            div()
                              .text_size(10.5)
                              .text_color(t.dim)
                              .child(`→ ${rev.agentName || "Agent"} (${rev.agentAddress})`)
                          )
                        )
                        .child(div().flex_1())
                        .child(div().text_size(10.5).text_color(t.dim).child(formatTimeAgo(rev.createdAt)))
                    )
                    .when(Boolean(rev.summary), (r) =>
                      r.child(div().text_size(12).text_color(t.foreground).child(rev.summary))
                    )
                    .when(isAiReview, (r) =>
                      r.child(
                        div()
                          .text_size(11)
                          .text_color(t.muted)
                          .child(
                            rev.commentCount > 0
                              ? `Queued ${rev.commentCount} inline comment${
                                  rev.commentCount === 1 ? "" : "s"
                                } across ${rev.fileCount || 1} reviewed file${
                                  (rev.fileCount || 1) === 1 ? "" : "s"
                                }.`
                              : `Reviewed ${rev.fileCount || 1} file${
                                  (rev.fileCount || 1) === 1 ? "" : "s"
                                } — no inline issues found.`
                          )
                      )
                    )
                    .when(!isAiReview && rev.commentCount > 0, (r) =>
                      r.child(
                        div()
                          .text_size(11)
                          .text_color(t.muted)
                          .child(`Included ${rev.commentCount} inline comment${rev.commentCount === 1 ? "" : "s"}.`)
                      )
                    );
                })
              )
          )
      )
      .child(Scrollbar.vertical("pr-conversation-scroll").absolute().inset_0());
  }

  renderFilesTab(t, stop) {
    const repo = this.repo;
    const rawFiles = repo?.files ?? [];
    const ignoredCount = rawFiles.filter((f) => f.ignored).length;
    const allFiles = this.visibleBaseFiles();
    const monoFont = settings().font_family ?? "JetBrains Mono";
    const codeSize = Math.max(11, Math.min(13, (settings().font_size ?? 13) - 1));

    if (!rawFiles.length) {
      return div()
        .flex_1()
        .p(16)
        .text_size(12)
        .text_color(t.dim)
        .child(
          repo?.error
            ? repo.error
            : this.loading
            ? "Loading diff…"
            : "No changes to review on this branch."
        );
    }

    const chips = extensionChips(allFiles);
    const files = filterFiles(allFiles, this.extFilter, this.filterQuery);
    const isFiltered = Boolean(this.extFilter || this.filterQuery.trim());
    const allHiddenByIgnore = rawFiles.length > 0 && allFiles.length === 0 && this.hideIgnored;
    const hideIgnoredTooltip = this.hideIgnored
      ? ignoredCount > 0
        ? `Hiding ${ignoredCount} gitignored file${ignoredCount === 1 ? "" : "s"} — click to show`
        : "Hiding files matched by .gitignore (none in this diff) — click to show"
      : ignoredCount > 0
      ? `Showing ${ignoredCount} gitignored file${ignoredCount === 1 ? "" : "s"} — click to hide`
      : "Showing files matched by .gitignore — click to hide";
    const currentFile = files.find((f) => f.path === this.selectedFile) ?? null;
    const fileComments = (path) => this.review.comments.filter((c) => c.file === path);
    const activeFileComments = currentFile ? fileComments(currentFile.path) : [];
    const visibleRows = this.diffRows.slice(0, this.diffLimit);
    const hasMore = this.diffRows.length > this.diffLimit;
    const isViewed = Boolean(currentFile && this.review.viewedFiles?.[currentFile.path]);
    const currentLang = currentFile ? langLabel(detectLanguage(currentFile.path)) : null;

    // Surface any comments for this file whose line is outside the currently displayed diff rows
    const matchedCommentIds = new Set();
    if (currentFile && activeFileComments.length > 0) {
      for (const row of visibleRows) {
        for (const c of activeFileComments) {
          if (row.kind === "-" && c.kind === "-" && c.oldLine === row.oldLine) {
            matchedCommentIds.add(c.id);
          } else if (row.kind !== "-" && row.newLine != null && c.line === row.newLine && c.kind !== "-") {
            matchedCommentIds.add(c.id);
          }
        }
      }
    }
    const unmatchedFileComments = activeFileComments.filter((c) => !matchedCommentIds.has(c.id));

    return v_flex()
      .flex_1()
      .min_h(0)
      // File filter bar (search input + quick extension chips)
      .when(!this.filesCollapsed, (el) =>
        el.child(
          v_flex()
            .flex_none()
            .px(8)
            .py(6)
            .gap(5)
            .bg(t.surface)
            .border_b(1)
            .border_color(t.border)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(
                  h_flex()
                    .id("pr-file-filter-box")
                    .flex_1()
                    .min_w(0)
                    .h(26)
                    .px(8)
                    .gap(4)
                    .items_center()
                    .rounded(6)
                    .border_1()
                    .border_color(this.filterTyping ? t.accent : t.input)
                    .bg(t.background)
                    .on_mouse_down("left", stop)
                    .child(
                      Input.new(this.filterInput)
                        .flex_1()
                        .min_w(0)
                        .h_full()
                        .text_size(11.5)
                        .text_color(t.foreground)
                    )
                    .when(Boolean(this.filterQuery), (box) =>
                      box.child(
                        div()
                          .id("pr-filter-clear-query")
                          .size(16)
                          .flex_none()
                          .flex()
                          .items_center()
                          .justify_center()
                          .rounded(4)
                          .text_color(t.dim)
                          .hover((s) => s.bg(t.hover).text_color(t.foreground))
                          .cursor_pointer()
                          .tooltip("Clear search")
                          .on_click((_e, cx) => {
                            this.filterQuery = "";
                            this.filterInput.set_value("");
                            this.ensureSelectedInFiltered(cx);
                            cx.notify();
                          })
                          .child(svg("mods/partial-github-pr/x.svg").size(10))
                      )
                    )
                )
                .child(
                  h_flex()
                    .id("pr-toggle-hide-ignored")
                    .h(26)
                    .px(7)
                    .gap(4)
                    .flex_none()
                    .items_center()
                    .rounded(6)
                    .border_1()
                    .border_color(this.hideIgnored ? alpha(t.accent, "66") : t.border)
                    .bg(this.hideIgnored ? alpha(t.accent, "1c") : t.raised)
                    .text_size(10.5)
                    .when(this.hideIgnored, (btn) =>
                      btn
                        .font_semibold()
                        .text_color(t.foreground)
                        .hover((s) => s.bg(alpha(t.accent, "2a")))
                    )
                    .when(!this.hideIgnored, (btn) =>
                      btn.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                    )
                    .cursor_pointer()
                    .tooltip(hideIgnoredTooltip)
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => this.toggleHideIgnored(cx))
                    .when(this.hideIgnored, (btn) =>
                      btn.child(svg("mods/partial-github-pr/check.svg").size(10).text_color(t.accent))
                    )
                    .child("Hide ignored")
                    .when(ignoredCount > 0, (btn) =>
                      btn.child(
                        div()
                          .h(15)
                          .px(4)
                          .rounded(7)
                          .flex()
                          .items_center()
                          .bg(this.hideIgnored ? alpha(t.accent, "28") : t.background)
                          .text_size(9.5)
                          .font_semibold()
                          .text_color(this.hideIgnored ? t.accent : t.dim)
                          .child(String(ignoredCount))
                      )
                    )
                )
                .when(isFiltered, (row) =>
                  row.child(
                    div()
                      .flex_none()
                      .text_size(10.5)
                      .text_color(t.accent)
                      .font_medium()
                      .child(`${files.length}/${allFiles.length}`)
                  )
                )
            )
            .when(chips.length > 1, (bar) =>
              bar.child(
                h_flex()
                  .gap(4)
                  .flex_wrap()
                  .items_center()
                  .child(
                    h_flex()
                      .id("pr-ext-all")
                      .h(20)
                      .px(7)
                      .gap(4)
                      .items_center()
                      .rounded(10)
                      .border_1()
                      .border_color(!this.extFilter ? t.accent : t.border)
                      .bg(!this.extFilter ? alpha(t.accent, "20") : t.raised)
                      .text_size(10.5)
                      .when(!this.extFilter, (c) => c.font_semibold().text_color(t.foreground))
                      .when(Boolean(this.extFilter), (c) => c.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                      .cursor_pointer()
                      .on_mouse_down("left", stop)
                      .on_click((_e, cx) => {
                        this.extFilter = null;
                        this.ensureSelectedInFiltered(cx);
                        cx.notify();
                      })
                      .child("All")
                      .child(div().text_size(9.5).text_color(t.dim).child(String(allFiles.length)))
                  )
                  .children(
                    chips.map(({ ext, count }) => {
                      const active = this.extFilter === ext;
                      return h_flex()
                        .id(`pr-ext-${ext}`)
                        .h(20)
                        .px(7)
                        .gap(4)
                        .items_center()
                        .rounded(10)
                        .border_1()
                        .border_color(active ? t.accent : t.border)
                        .bg(active ? alpha(t.accent, "22") : t.raised)
                        .text_size(10.5)
                        .when(active, (c) => c.font_semibold().text_color(t.foreground))
                        .when(!active, (c) => c.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                        .cursor_pointer()
                        .on_mouse_down("left", stop)
                        .on_click((_e, cx) => this.setExtFilter(ext, cx))
                        .child(ext)
                        .child(div().text_size(9.5).text_color(active ? t.accent : t.dim).child(String(count)));
                    })
                  )
              )
            )
        )
      )
      // File list (collapsible)
      .when(!this.filesCollapsed, (el) =>
        el.child(
          div()
            .flex_none()
            .h(files.length ? Math.min(148, files.length * 27 + 12) : 44)
            .relative()
            .border_b(1)
            .border_color(t.border)
            .child(
              v_flex()
                .id("pr-file-list")
                .absolute()
                .inset_0()
                .overflow_y_scroll()
                .p(5)
                .gap(1)
                .when(!files.length, (list) =>
                  list.child(
                    h_flex()
                      .h(32)
                      .px(8)
                      .gap(8)
                      .items_center()
                      .child(
                        div()
                          .text_size(11.5)
                          .text_color(t.dim)
                          .child(
                            allHiddenByIgnore
                              ? `All ${ignoredCount} changed file${ignoredCount === 1 ? "" : "s"} match .gitignore.`
                              : "No files match the current filter."
                          )
                      )
                      .child(div().flex_1())
                      .child(
                        h_flex()
                          .id(allHiddenByIgnore ? "pr-show-ignored-btn" : "pr-clear-filters-btn")
                          .h(22)
                          .px(8)
                          .items_center()
                          .rounded(5)
                          .bg(t.raised)
                          .border_1()
                          .border_color(t.border)
                          .text_size(11)
                          .text_color(t.foreground)
                          .hover((s) => s.bg(t.hover))
                          .cursor_pointer()
                          .on_click((_e, cx) =>
                            allHiddenByIgnore ? this.toggleHideIgnored(cx) : this.clearFileFilters(cx)
                          )
                          .child(allHiddenByIgnore ? "Show ignored" : "Clear filter")
                      )
                  )
                )
                .children(
                  files.map((f) => {
                    const parts = f.path.split("/");
                    const name = parts.pop();
                    const dir = parts.length ? `${parts.join("/")}/` : "";
                    const selected = this.selectedFile === f.path;
                    const viewed = Boolean(this.review.viewedFiles?.[f.path]);
                    const count = fileComments(f.path).length;
                    const stColor =
                      f.status === "A"
                        ? t.ansi2
                        : f.status === "D"
                        ? t.ansi1
                        : f.status === "U"
                        ? t.ansi1
                        : t.blocked;

                    return h_flex()
                      .id(`pr-file-${f.path}`)
                      .h(26)
                      .px(7)
                      .gap(6)
                      .flex_none()
                      .items_center()
                      .rounded(6)
                      .cursor_pointer()
                      .when(selected, (row) => row.bg(t.selected))
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => this.selectFile(f.path, cx))
                      .child(div().w(12).flex_none().text_size(10.5).font_semibold().text_color(stColor).child(f.status))
                      .child(
                        h_flex()
                          .flex_1()
                          .min_w(0)
                          .child(div().text_size(11.5).text_color(t.dim).truncate().child(dir))
                          .child(
                            div()
                              .min_w(0)
                              .truncate()
                              .text_size(11.5)
                              .when(selected, (n) => n.font_medium())
                              .text_color(viewed ? t.dim : t.foreground)
                              .child(name)
                          )
                      )
                      .when(Boolean(f.ignored), (row) =>
                        row.child(
                          div()
                            .h(15)
                            .px(4)
                            .flex_none()
                            .rounded(4)
                            .flex()
                            .items_center()
                            .bg(t.raised)
                            .border_1()
                            .border_color(t.border)
                            .text_size(9)
                            .text_color(t.dim)
                            .tooltip("Matches .gitignore rules")
                            .child("ignored")
                        )
                      )
                      .when(count > 0, (row) =>
                        row.child(
                          div()
                            .h(15)
                            .px(4)
                            .rounded(7)
                            .flex()
                            .items_center()
                            .bg(alpha(t.accent, "28"))
                            .text_size(9.5)
                            .font_semibold()
                            .text_color(t.accent)
                            .child(String(count))
                        )
                      )
                      .when(f.add > 0, (row) =>
                        row.child(div().flex_none().text_size(10.5).text_color(t.ansi2).child(`+${f.add}`))
                      )
                      .when(f.del > 0, (row) =>
                        row.child(div().flex_none().text_size(10.5).text_color(t.ansi1).child(`−${f.del}`))
                      )
                      .child(
                        div()
                          .id(`pr-viewed-${f.path}`)
                          .size(16)
                          .flex_none()
                          .flex()
                          .items_center()
                          .justify_center()
                          .rounded(4)
                          .border_1()
                          .border_color(viewed ? t.ansi2 : t.border)
                          .when(viewed, (v) => v.bg(alpha(t.ansi2, "25")).text_color(t.ansi2))
                          .tooltip(viewed ? "Viewed" : "Mark as viewed")
                          .on_mouse_down("left", stop)
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            this.toggleViewed(f.path, cx);
                          })
                          .when(viewed, (v) => v.child(svg("mods/partial-github-pr/check.svg").size(10)))
                      );
                  })
                )
            )
            .child(Scrollbar.vertical("pr-file-list").absolute().inset_0())
        )
      )
      // Active file header bar
      .when(Boolean(currentFile), (el) =>
        el.child(
          h_flex()
            .h(30)
            .flex_none()
            .px(10)
            .gap(6)
            .items_center()
            .bg(t.raised)
            .border_b(1)
            .border_color(t.border)
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .font_family(monoFont)
                .text_size(11)
                .text_color(t.foreground)
                .child(currentFile.path)
            )
            .when(Boolean(currentLang), (bar) =>
              bar.child(
                div()
                  .h(17)
                  .px(5)
                  .flex_none()
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg(t.background)
                  .border_1()
                  .border_color(t.border)
                  .text_size(9.5)
                  .font_medium()
                  .text_color(t.muted)
                  .child(currentLang)
              )
            )
            .child(div().flex_none().text_size(10.5).text_color(t.dim).child("Click line to comment"))
            .child(
              h_flex()
                .id("pr-file-viewed-btn")
                .h(20)
                .px(6)
                .gap(4)
                .flex_none()
                .items_center()
                .rounded(5)
                .border_1()
                .border_color(isViewed ? t.ansi2 : t.border)
                .bg(isViewed ? alpha(t.ansi2, "22") : t.background)
                .text_size(10.5)
                .text_color(isViewed ? t.ansi2 : t.muted)
                .cursor_pointer()
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => this.toggleViewed(currentFile.path, cx))
                .when(isViewed, (v) => v.child(svg("mods/partial-github-pr/check.svg").size(10)))
                .child("Viewed")
            )
        )
      )
      // Interactive Diff View
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .child(
            v_flex()
              .id("pr-diff-scroll")
              .absolute()
              .inset_0()
              .overflow_y_scroll()
              .pb(12)
              .when(this.diffLoading, (el) =>
                el.child(div().p(12).text_size(11.5).text_color(t.dim).child("Loading file diff…"))
              )
              .when(!this.diffLoading && unmatchedFileComments.length > 0, (el) =>
                el.child(
                  v_flex()
                    .px(10)
                    .py(8)
                    .gap(6)
                    .bg(t.background)
                    .border_b(1)
                    .border_color(t.border)
                    .child(
                      div()
                        .text_size(10.5)
                        .font_semibold()
                        .text_color(t.muted)
                        .child(
                          `File comments (${unmatchedFileComments.length})`
                        )
                    )
                    .children(unmatchedFileComments.map((c) => this.renderCommentCard(c, t, true)))
                )
              )
              .children(
                visibleRows.map((row) => {
                  if (row.kind === "@") {
                    return div()
                      .w_full()
                      .px(10)
                      .py(3)
                      .flex_none()
                      .bg(alpha(t.accent, "16"))
                      .border_y(1)
                      .border_color(alpha(t.border, "aa"))
                      .font_family(monoFont)
                      .text_size(codeSize - 0.5)
                      .text_color(t.muted)
                      .truncate()
                      .child(row.text);
                  }

                  const commentable = row.kind === "+" || row.kind === "-" || row.kind === " ";
                  const isDraftOpen =
                    Boolean(this.draftLine) &&
                    this.draftLine.file === currentFile?.path &&
                    this.draftLine.rowId === row.id;

                  const lineComments = currentFile
                    ? activeFileComments.filter((c) => {
                        if (row.kind === "-") return c.kind === "-" && c.oldLine === row.oldLine;
                        if (row.newLine != null) return c.line === row.newLine && c.kind !== "-";
                        return false;
                      })
                    : [];

                  const rowBg =
                    row.kind === "+"
                      ? alpha(t.ansi2, "18")
                      : row.kind === "-"
                      ? alpha(t.ansi1, "18")
                      : null;
                  const signColor =
                    row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim;
                  const tokens = row.tokens && row.tokens.length ? row.tokens : [{ kind: "plain", text: row.text || " " }];

                  const codeLine = h_flex()
                    .id(`diff-row-${row.id}`)
                    .w_full()
                    .min_h(20)
                    .px(6)
                    .gap(6)
                    .items_center()
                    .flex_none()
                    .font_family(monoFont)
                    .text_size(codeSize)
                    .when(Boolean(rowBg), (el) => el.bg(rowBg))
                    .when(isDraftOpen, (el) => el.bg(alpha(t.accent, "22")))
                    .when(commentable, (el) =>
                      el
                        .cursor_pointer()
                        .hover((s) => s.bg(alpha(t.accent, "1a")))
                        .on_click((_e, cx) => this.openDraftForRow(currentFile.path, row, cx))
                    )
                    // Old line number
                    .child(
                      div()
                        .w(30)
                        .flex_none()
                        .text_right()
                        .text_size(codeSize - 1)
                        .text_color(t.dim)
                        .child(row.oldLine != null ? String(row.oldLine) : "")
                    )
                    // New line number
                    .child(
                      div()
                        .w(30)
                        .flex_none()
                        .text_right()
                        .text_size(codeSize - 1)
                        .text_color(t.dim)
                        .child(row.newLine != null ? String(row.newLine) : "")
                    )
                    // +/- sign
                    .child(
                      div()
                        .w(10)
                        .flex_none()
                        .text_center()
                        .text_color(signColor)
                        .child(row.kind === "+" || row.kind === "-" ? row.kind : " ")
                    )
                    // Syntax-highlighted code content
                    .child(
                      h_flex()
                        .flex_1()
                        .min_w(0)
                        .overflow_hidden()
                        .items_center()
                        .when(row.text.length > 64, (el) => el.tooltip(row.text))
                        .children(
                          tokens.map((tok) =>
                            div()
                              .flex_none()
                              .text_color(tokenColor(tok.kind, t))
                              .child(tok.text)
                          )
                        )
                    );

                  if (!isDraftOpen && lineComments.length === 0) return codeLine;

                  return v_flex()
                    .w_full()
                    .flex_none()
                    .child(codeLine)
                    // Embedded existing comments for this line
                    .when(lineComments.length > 0, (wrap) =>
                      wrap.child(
                        v_flex()
                          .px(10)
                          .py(6)
                          .gap(6)
                          .bg(t.background)
                          .border_y(1)
                          .border_color(t.border)
                          .children(lineComments.map((c) => this.renderCommentCard(c, t, true)))
                      )
                    )
                    // Embedded inline comment composer
                    .when(isDraftOpen, (wrap) =>
                      wrap.child(
                        v_flex()
                          .px(10)
                          .py(8)
                          .gap(6)
                          .bg(t.surface)
                          .border_y(1)
                          .border_color(t.accent)
                          .on_mouse_down("left", stop)
                          .child(
                            h_flex()
                              .items_center()
                              .child(
                                div()
                                  .text_size(11)
                                  .font_medium()
                                  .text_color(t.accent)
                                  .child(
                                    `Comment on ${
                                      row.newLine != null ? `L${row.newLine}` : `old L${row.oldLine}`
                                    }`
                                  )
                              )
                              .child(div().flex_1())
                              .child(div().text_size(10).text_color(t.dim).child("⌘Enter to add · Esc to cancel"))
                          )
                          .child(
                            div()
                              .rounded(7)
                              .border_1()
                              .border_color(this.inlineTyping ? t.accent : t.input)
                              .bg(t.background)
                              .p(6)
                              .child(
                                Textarea.new(this.inlineInput)
                                  .w_full()
                                  .text_size(12)
                                  .text_color(t.foreground)
                              )
                          )
                          .child(
                            h_flex()
                              .gap(6)
                              .justify_end()
                              .child(
                                h_flex()
                                  .id("inline-cancel")
                                  .h(26)
                                  .px(10)
                                  .items_center()
                                  .rounded(6)
                                  .border_1()
                                  .border_color(t.border)
                                  .bg(t.raised)
                                  .text_size(11.5)
                                  .text_color(t.muted)
                                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                                  .cursor_pointer()
                                  .on_click((_e, cx) => this.cancelDraft(cx))
                                  .child("Cancel")
                              )
                              .child(
                                h_flex()
                                  .id("inline-add")
                                  .h(26)
                                  .px(10)
                                  .items_center()
                                  .rounded(6)
                                  .bg(this.inlineText.trim() ? t.solid : t.raised)
                                  .text_size(11.5)
                                  .font_medium()
                                  .text_color(this.inlineText.trim() ? t.solid_foreground : t.dim)
                                  .when(Boolean(this.inlineText.trim()), (btn) => btn.cursor_pointer())
                                  .on_click((_e, cx) => this.saveInlineComment(cx))
                                  .child("Add comment")
                              )
                          )
                      )
                    );
                })
              )
              .when(hasMore, (el) =>
                el.child(
                  h_flex()
                    .p(10)
                    .justify_center()
                    .child(
                      h_flex()
                        .id("pr-load-more-diff")
                        .h(26)
                        .px(12)
                        .items_center()
                        .rounded(6)
                        .border_1()
                        .border_color(t.border)
                        .bg(t.raised)
                        .text_size(11.5)
                        .text_color(t.foreground)
                        .hover((s) => s.bg(t.hover))
                        .cursor_pointer()
                        .on_click((_e, cx) => {
                          this.diffLimit += 400;
                          cx.notify();
                        })
                        .child(`Show more lines (${this.diffRows.length - this.diffLimit} remaining)`)
                    )
                )
              )
          )
          .child(Scrollbar.vertical("pr-diff-scroll").absolute().inset_0())
      );
  }

  renderFooter(t, target, stop) {
    const pendingCount = this.review.comments.filter((c) => c.status === "pending").length;
    const createPrAction = layoutOptions().create_pr_action || "create_pr";
    const createPrHint =
      createPrAction === "create_pr"
        ? "Asks agent to commit, push, and create a PR"
        : createPrAction === "commit_push"
        ? "Asks agent to commit and push"
        : "Marks ready for PR locally";
    const noticeColor =
      this.noticeLevel === "error"
        ? t.ansi1
        : this.noticeLevel === "warning"
        ? t.blocked
        : this.noticeLevel === "success"
        ? t.ansi2
        : t.muted;

    return v_flex()
      .flex_none()
      .border_t(1)
      .border_color(t.border)
      .bg(t.surface)
      .p(10)
      .gap(8)
      // Optional notice banner
      .when(Boolean(this.notice), (el) =>
        el.child(
          h_flex()
            .px(8)
            .py(5)
            .gap(6)
            .items_center()
            .rounded(6)
            .bg(alpha(noticeColor, "18"))
            .border_1()
            .border_color(alpha(noticeColor, "44"))
            .child(div().flex_1().min_w(0).text_size(11).text_color(noticeColor).child(this.notice))
            .child(
              div()
                .id("pr-notice-dismiss")
                .size(16)
                .flex()
                .items_center()
                .justify_center()
                .text_color(noticeColor)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  this.notice = null;
                  cx.notify();
                })
                .child(svg("mods/partial-github-pr/x.svg").size(10))
            )
        )
      )
      // Review summary header + collapse toggle
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(
            h_flex()
              .id("pr-toggle-review-box")
              .gap(4)
              .items_center()
              .cursor_pointer()
              .text_size(11.5)
              .font_semibold()
              .text_color(t.foreground)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                this.reviewExpanded = !this.reviewExpanded;
                cx.notify();
              })
              .child(
                svg(
                  this.reviewExpanded
                    ? "mods/partial-github-pr/chevron-down.svg"
                    : "mods/partial-github-pr/chevron-right.svg"
                )
                  .size(11)
                  .text_color(t.muted)
              )
              .child("Review")
          )
          .child(div().flex_1())
          .child(
            div()
              .text_size(11)
              .text_color(pendingCount > 0 ? t.accent : t.dim)
              .child(
                pendingCount > 0
                  ? `${pendingCount} inline comment${pendingCount === 1 ? "" : "s"} queued`
                  : target
                  ? `Will send to ${target.name}`
                  : "Clipboard mode"
              )
          )
      )
      // Summary textarea
      .when(this.reviewExpanded, (el) =>
        el.child(
          div()
            .rounded(8)
            .border_1()
            .border_color(this.reviewTyping ? t.accent : t.input)
            .bg(t.background)
            .p(7)
            .on_mouse_down("left", stop)
            .child(
              Textarea.new(this.reviewInput)
                .w_full()
                .text_size(12)
                .text_color(t.foreground)
            )
        )
      )
      // Action buttons: Submit | Create PR
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .justify_end()
          .child(
            h_flex()
              .id("pr-btn-submit")
              .h(30)
              .px(12)
              .gap(5)
              .items_center()
              .justify_center()
              .rounded(7)
              .border_1()
              .border_color(t.input)
              .bg(t.raised)
              .text_size(11.5)
              .font_semibold()
              .text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .cursor_pointer()
              .tooltip("Send review summary and inline comments to the agent")
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.submitReview("submit", cx))
              .child(svg("mods/partial-github-pr/comment.svg").size(12).text_color(t.muted))
              .child(
                this.sending
                  ? "Sending…"
                  : pendingCount > 0
                  ? `Submit (${pendingCount})`
                  : "Submit"
              )
          )
          .child(
            h_flex()
              .id("pr-btn-create-pr")
              .h(30)
              .px(12)
              .gap(5)
              .items_center()
              .justify_center()
              .rounded(7)
              .bg(t.ansi2)
              .text_size(11.5)
              .font_semibold()
              .text_color(inkOn(t.ansi2))
              .hover((s) => s.opacity(0.9))
              .cursor_pointer()
              .tooltip(createPrHint)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.submitReview("create_pr", cx))
              .child(svg("mods/partial-github-pr/pr.svg").size(12))
              .child("Create PR")
          )
      );
  }

  render(cx) {
    if (!checking()) {
      if (window()?.visible !== false) this.startTimer(cx);
      if (locationKey() !== this.context?.key) this.refresh(cx, false);
      else this.refreshIfDue(cx);
    }

    const t = theme();
    const bare = props()?.bare === true;
    const stop = (_e, cx) => cx.stop_propagation();
    const { target, targets } = resolveTarget(this.selectedTarget);

    return v_flex()
      .id("partial-github-pr")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12.5)
      .when(!bare, (el) => el.rounded(10).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.draftLine) {
            this.cancelDraft(cx);
            cx.stop_propagation();
          } else if (this.filterTyping) {
            this.filterInput.blur();
            this.handle.focus();
            cx.stop_propagation();
          } else if (this.aiInstructionTyping) {
            this.aiInstructionInput.blur();
            this.handle.focus();
            cx.stop_propagation();
          } else if (this.aiModelTyping) {
            this.aiModelInput.blur();
            this.handle.focus();
            cx.stop_propagation();
          } else if (this.reviewTyping) {
            this.reviewInput.blur();
            this.handle.focus();
            cx.stop_propagation();
          } else if (this.basePickerOpen || this.targetPickerOpen || this.aiPopoverOpen) {
            this.basePickerOpen = false;
            this.targetPickerOpen = false;
            this.aiPopoverOpen = false;
            cx.stop_propagation();
            cx.notify();
          }
        }
      })
      .child(this.renderHeader(t, stop))
      .child(this.renderAgentStrip(t, target, targets, stop))
      .child(this.renderTabs(t, stop))
      .child(this.tab === "conversation" ? this.renderConversationTab(t) : this.renderFilesTab(t, stop))
      .child(this.renderFooter(t, target, stop));
  }
}
