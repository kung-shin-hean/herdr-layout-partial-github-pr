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
import {
  loadRepoPR,
  loadFileDiff,
  loadFileContent,
  fetchOriginBase,
  mergeBaseIntoBranch,
  abortMerge,
} from "./git.js";
import { detectLanguage, tokenColor } from "./highlight.js";
import { isMarkdownFile, parseMarkdown, computeChangedLines } from "./markdown.js";
import {
  reviewKey,
  emptyReview,
  loadReview,
  saveReview,
  syncBadge,
  formatTimeAgo,
  DEFAULT_AI_INSTRUCTION,
  DEFAULT_AI_TIMEOUT_MINUTES,
  AI_TIMEOUT_PRESETS,
  sanitizeAiTimeoutMinutes,
  formatAiTimeout,
  loadAiConfig,
  saveAiConfig,
  loadCachedAgyModels,
  saveCachedAgyModels,
  loadHideIgnored,
  saveHideIgnored,
  loadMdPreviewMode,
  saveMdPreviewMode,
  loadAiRun,
  loadAiRuns,
  saveAiRun,
  updateAiRun,
  takeAiRun,
  saveAiLookup,
  loadAiLookup,
  loadAiError,
  saveAiError,
  clearAiError,
} from "./state.js";
import {
  resolveTarget,
  buildReviewPrompt,
  buildConflictResolvePrompt,
  dispatchReviewToAgent,
} from "./agent.js";
import {
  FALLBACK_AGY_MODELS,
  CLAUDE_MODELS,
  groupAgyModels,
  resolveReviewerSelection,
  reviewerName,
  fetchAgyModels,
  loadRepoReviewInstruction,
  createAiReviewController,
  runAgyReview,
  prepareAiReview,
  finishAiReview,
  startDetachedRun,
  pollDetachedRun,
  readDetachedRunOutput,
  killDetachedRun,
  deadRunMessage,
  timeoutMessage,
  DETACHED_POLL_MS,
  DETACHED_LIVENESS_TICKS,
} from "./ai-review.js";

// A copy of the panel that has not touched a run for this long has stopped
// (reloaded, closed), and another copy may take the run over.
const AI_RUN_LEASE_MS = 6000;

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
const INITIAL_MD_BLOCK_LIMIT = 120;

const CODE_EXT_PRIORITY = [".cs", ".ts", ".tsx", ".js", ".jsx", ".md", ".rs", ".go", ".py", ".shader", ".hlsl", ".cpp", ".h"];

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

function formatElapsed(startedAt) {
  if (!startedAt) return "";
  const totalSecs = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (totalSecs < 60) return `${totalSecs}s`;
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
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
    case "markdown": return "MD";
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
    this.aiRuns = new Map(); // repoKey -> run still starting in this view (not yet stored)
    this.aiWatchers = new Set(); // repoKeys whose stored run this view is polling
    this.instanceId = Math.random().toString(36).slice(2, 10);
    this.aiRunSeq = 0;
    this.aiBannerExpanded = true;
    this.aiBannerCopiedId = null;
    this.reviewDrafts = new Map();
    this.repoReviewInstruction = null;
    this.repoReviewInstructionRoot = null;
    this.aiInstructionTyping = false;
    this.aiModelTyping = false;
    this.aiTimeoutTyping = false;
    this.selectedFile = null;
    this.diffRows = [];
    this.diffLimit = INITIAL_DIFF_LIMIT;
    this.diffLoading = false;
    this.mdViewMode = loadMdPreviewMode(); // "preview" | "diff"
    this.mdDoc = null;
    this.mdBlockLimit = INITIAL_MD_BLOCK_LIMIT;
    this.copiedBlockId = null;
    this.loading = false;
    this.sending = false;
    this.sendingAction = null;
    this.updatingBranch = false;
    this.fetchingBase = false;
    this.abortingMerge = false;
    this.refreshSeq = 0;
    this.notice = null;
    this.noticeLevel = "info";
    this.draftLine = null; // { file, rowId, line, oldLine, kind, code }
    this.reviewTyping = false;
    this.inlineTyping = false;
    this.filterTyping = false;
    this.filterQuery = "";
    this.extFilter = null;
    this.commentedOnly = false;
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
      if (this.repoKey) {
        if (this.reviewText) this.reviewDrafts.set(this.repoKey, this.reviewText);
        else this.reviewDrafts.delete(this.repoKey);
      }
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
      placeholder: "Custom review instructions for the AI reviewer…",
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
    this.aiModelInput.set_value(
      (this.aiConfig.provider === "claude" ? this.aiConfig.claudeModel : this.aiConfig.model) || ""
    );
    this.aiModelInput.on("change", (_e, cx) => {
      const field = this.aiConfig.provider === "claude" ? "claudeModel" : "model";
      this.aiConfig = {
        ...this.aiConfig,
        [field]: this.aiModelInput.value(),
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

    this.aiTimeoutInput = InputState.new({
      placeholder: "min",
    });
    this.aiTimeoutInput.set_value(
      this.aiConfig.timeoutMinutes > 0 ? String(this.aiConfig.timeoutMinutes) : ""
    );
    this.aiTimeoutInput.on("change", (_e, cx) => {
      const raw = this.aiTimeoutInput.value().trim();
      if (raw !== "" && /^\d+$/.test(raw)) {
        const next = sanitizeAiTimeoutMinutes(raw, this.aiConfig.timeoutMinutes);
        this.aiConfig = { ...this.aiConfig, timeoutMinutes: next };
        saveAiConfig(this.aiConfig);
      }
      cx.notify();
    });
    this.aiTimeoutInput.on("focus", (_e, cx) => {
      this.aiTimeoutTyping = true;
      cx.notify();
    });
    this.aiTimeoutInput.on("blur", (_e, cx) => {
      this.aiTimeoutTyping = false;
      const raw = this.aiTimeoutInput.value().trim();
      if (/^\d+$/.test(raw)) {
        const next = sanitizeAiTimeoutMinutes(raw, this.aiConfig.timeoutMinutes);
        this.aiConfig = { ...this.aiConfig, timeoutMinutes: next };
        saveAiConfig(this.aiConfig);
      }
      this.aiTimeoutInput.set_value(
        this.aiConfig.timeoutMinutes > 0 ? String(this.aiConfig.timeoutMinutes) : ""
      );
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
    // Reviews started before a reload (or by another copy of this panel) keep running.
    this.resumeAiRuns(cx);
  }

  activeAiRun() {
    if (!this.repoKey) return null;
    return loadAiRun(this.repoKey) ?? this.aiRuns.get(this.repoKey) ?? null;
  }

  activeAiError() {
    return loadAiError(this.repoKey);
  }

  latestAiReview() {
    const reviews = this.review?.reviews;
    if (!Array.isArray(reviews) || !reviews.length) return null;
    return reviews.find((r) => r?.verdict === "ai_review") ?? null;
  }

  hasUnseenAiReview() {
    const latest = this.latestAiReview();
    return Boolean(latest && this.review?.dismissedAiReviewId !== latest.id);
  }

  syncCurrentBadge(fileCount = this.visibleBaseFiles().length) {
    syncBadge(this.review, fileCount, {
      aiReviewing: Boolean(this.activeAiRun()),
      aiDone: this.hasUnseenAiReview(),
    });
  }

  commentsForAiReview(rev, { preferPending = true } = {}) {
    if (!rev) return [];
    const all = this.review?.comments ?? [];
    let matched = all.filter((c) => c.aiReviewId === rev.id);
    if (!matched.length) {
      const latest = this.latestAiReview();
      const aiComments = all.filter((c) => c.source === "ai");
      const nearTs = rev.createdAt
        ? aiComments.filter((c) => Math.abs((c.createdAt || 0) - rev.createdAt) <= 60_000)
        : [];
      if (nearTs.length) matched = nearTs;
      else if (latest && latest.id === rev.id) matched = aiComments;
    }
    const unresolved = matched.filter((c) => c.status !== "resolved");
    if (preferPending) {
      const pending = unresolved.filter((c) => c.status === "pending");
      if (pending.length) return pending;
    }
    return unresolved;
  }

  dismissAiReviewBanner(cx) {
    clearAiError(this.repoKey);
    const latest = this.latestAiReview();
    if (latest && this.review.dismissedAiReviewId !== latest.id) {
      this.review = { ...this.review, dismissedAiReviewId: latest.id };
      this.persistReview();
    } else {
      this.syncCurrentBadge();
    }
    cx.notify();
  }

  cancelWatches(context) {
    if (!context) return;
    if (Array.isArray(context.watches)) {
      for (const w of context.watches) w.pending?.cancel?.();
      context.watches = null;
      context.watchKey = null;
    }
    context.watch?.pending?.cancel?.();
    context.watch = null;
  }

  async close() {
    this.cancelWatches(this.context);
    this.pollTask?.cancel?.();
    // Stored (detached) reviews keep running: the next copy of this panel picks them up.
    // Only reviews still starting here, or running in-process on Windows, end with the view.
    const pending = Array.from(this.aiRuns.values());
    this.aiRuns.clear();
    if (pending.length > 0) {
      await Promise.allSettled(pending.map((r) => r.controller?.cancel?.()));
    }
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
      this.resumeAiRuns(cx);
      if (this.activeAiRun()) cx.notify();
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

  watch(repo, context, cx) {
    if (context.on || !repo?.root) return;
    const paths = [repo.root];
    if (repo.isLinkedWorktree) {
      if (repo.gitDir && !paths.includes(repo.gitDir)) paths.push(repo.gitDir);
      if (repo.gitCommonDir) {
        const refsDir = `${repo.gitCommonDir}/refs`;
        if (!paths.includes(refsDir)) paths.push(refsDir);
      }
    }
    const watchKey = paths.join("\0");
    if (context.watchKey === watchKey && Array.isArray(context.watches)) return;
    this.cancelWatches(context);
    const watches = paths.map((path) => ({ path, pending: null }));
    context.watches = watches;
    context.watchKey = watchKey;
    for (const entry of watches) {
      cx.spawn(async (cx) => {
        try {
          while (this.context === context && context.watches === watches) {
            entry.pending = watchFolder(entry.path);
            const changed = await entry.pending;
            if (changed.length && context.watches === watches && this.isCurrent(context)) {
              context.dirtyAt = Date.now() + 250;
              this.refreshIfDue(cx);
            }
          }
        } catch {
          entry.pending = null;
        }
      });
    }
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
      if (this.repoKey) {
        const draft = this.reviewInput.value();
        if (draft) this.reviewDrafts.set(this.repoKey, draft);
        else this.reviewDrafts.delete(this.repoKey);
      }
      this.cancelWatches(this.context);
      this.context = { key: nextKey, on: loc.on, dirtyAt: 0, pollAt: 0, seq: 0 };
      this.repo = null;
      this.selectedFile = null;
      this.diffRows = [];
      this.mdDoc = null;
      this.mdBlockLimit = INITIAL_MD_BLOCK_LIMIT;
      this.copiedBlockId = null;
      this.draftLine = null;
      this.basePickerOpen = false;
      this.targetPickerOpen = false;
      this.aiPopoverOpen = false;
      this.commentedOnly = false;
      this.repoReviewInstruction = null;
      this.repoReviewInstructionRoot = null;
      this.notice = null;
      this.reactionNote = null;
      this.loading = false;
      this.updatingBranch = false;
      this.fetchingBase = false;
      this.abortingMerge = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!loc.cwd) {
      context.dirtyAt = 0;
      context.pollAt = now + 8000;
      return;
    }
    if (this.loading && !force) return;
    const seq = ++this.refreshSeq;
    context.seq = seq;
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
        if (!this.isCurrent(context) || context.seq !== seq) return;

        if (result.error) {
          this.repo = result;
          this.repoKey = null;
          this.diffRows = [];
          this.mdDoc = null;
          syncBadge(emptyReview(), 0);
          return;
        }

        const nextRepoKey = reviewKey(result.root, result.branch, result.isDetached);
        const switchedRepo = nextRepoKey !== this.repoKey;
        if (switchedRepo || visiting) {
          this.repoKey = nextRepoKey;
          this.review = loadReview(nextRepoKey);
          if (switchedRepo) {
            const savedDraft = this.reviewDrafts.get(nextRepoKey) || "";
            this.reviewInput.set_value(savedDraft);
            this.reviewText = savedDraft;
            this.aiBannerExpanded = true;
          }
          // Re-run once if stored base/mode override differs from what we just loaded
          if (
            this.review.baseOverride !== overrides.baseOverride ||
            this.review.modeOverride !== overrides.modeOverride
          ) {
            const reloaded = await loadRepoPR(loc.cwd, loc.on, {
              baseOverride: this.review.baseOverride,
              modeOverride: this.review.modeOverride,
            });
            if (!this.isCurrent(context) || context.seq !== seq) return;
            this.repo = reloaded;
          } else {
            this.repo = result;
          }
        } else {
          this.repo = result;
        }

        this.watch(this.repo, context, cx);
        if (this.repo.root && this.repo.root !== this.repoReviewInstructionRoot) {
          this.repoReviewInstructionRoot = this.repo.root;
          const repoInstr = await loadRepoReviewInstruction(this.repo.root, context.on);
          if (!this.isCurrent(context) || context.seq !== seq) return;
          this.repoReviewInstruction = repoInstr;
        }
        const files = this.visibleBaseFiles();
        this.syncCurrentBadge(files.length);

        if (this.extFilter && !files.some((f) => fileExt(f.path) === this.extFilter)) {
          this.extFilter = null;
        }
        const commentedPaths = new Set((this.review?.comments ?? []).map((c) => c.file));
        if (this.commentedOnly && !files.some((f) => commentedPaths.has(f.path))) {
          this.commentedOnly = false;
        }
        const visibleFiles = this.filteredFilesForView(files);
        if (this.selectedFile && !visibleFiles.some((f) => f.path === this.selectedFile)) {
          this.selectedFile = null;
          this.diffRows = [];
          this.mdDoc = null;
          this.draftLine = null;
        }
        if (!this.selectedFile && visibleFiles.length > 0) {
          this.selectedFile = visibleFiles[0].path;
        }
        if (this.selectedFile) {
          await this.loadSelectedDiff(context, cx);
        } else {
          this.diffRows = [];
          this.mdDoc = null;
        }
      } catch (err) {
        if (this.isCurrent(context) && context.seq === seq) {
          this.repo = { error: String(err) };
          this.diffRows = [];
          this.mdDoc = null;
        }
      } finally {
        if (this.context === context && context.seq === seq) {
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
      this.mdDoc = null;
      return;
    }
    const wantMarkdown = isMarkdownFile(file.path);
    this.diffLoading = true;
    cx.notify();
    try {
      const [diff, mdContent] = await Promise.all([
        loadFileDiff(this.repo, file, context.on),
        wantMarkdown ? loadFileContent(this.repo, file, context.on) : Promise.resolve(null),
      ]);
      if (!this.isCurrent(context) || this.selectedFile !== file.path) return;
      if (file.fresh && diff.add > 0) file.add = diff.add;
      this.diffRows = diff.rows;
      if (wantMarkdown && mdContent) {
        if (mdContent.error) {
          this.mdDoc = {
            file: file.path,
            blocks: [],
            deleted: mdContent.deleted,
            truncated: false,
            changedCount: 0,
            error: mdContent.error,
          };
        } else {
          const changedLines = mdContent.deleted ? new Set() : computeChangedLines(diff.rows);
          const parsed = parseMarkdown(mdContent.text, changedLines);
          this.mdDoc = {
            file: file.path,
            blocks: parsed.blocks,
            lineCount: parsed.lineCount,
            deleted: mdContent.deleted,
            truncated: mdContent.truncated || parsed.truncated,
            changedCount: parsed.changedCount,
            error: null,
          };
        }
      } else {
        this.mdDoc = null;
      }
    } catch (err) {
      if (this.isCurrent(context) && this.selectedFile === file.path) {
        this.diffRows = [{ id: "err", kind: "", oldLine: null, newLine: null, text: `Cannot load diff: ${err}` }];
        this.mdDoc = wantMarkdown
          ? { file: file.path, blocks: [], deleted: false, truncated: false, changedCount: 0, error: `Cannot load preview: ${err}` }
          : null;
      }
    } finally {
      if (this.context === context) this.diffLoading = false;
    }
  }

  setMdViewMode(mode, cx) {
    const next = mode === "diff" ? "diff" : "preview";
    if (this.mdViewMode === next) return;
    this.mdViewMode = next;
    saveMdPreviewMode(next);
    this.draftLine = null;
    this.mdBlockLimit = INITIAL_MD_BLOCK_LIMIT;
    cx.notify();
  }

  copyCodeBlock(blockId, code, cx) {
    if (typeof code !== "string") return;
    cx.write_to_clipboard(code);
    this.copiedBlockId = blockId;
    cx.notify();
    if (!checking()) {
      cx.timer.after(1500, (cx) => {
        if (this.copiedBlockId === blockId) {
          this.copiedBlockId = null;
          cx.notify();
        }
      });
    }
  }

  visibleBaseFiles() {
    const raw = this.repo?.files ?? [];
    return this.hideIgnored ? raw.filter((f) => !f.ignored) : raw;
  }

  filteredFilesForView(baseFiles = this.visibleBaseFiles()) {
    let list = filterFiles(baseFiles, this.extFilter, this.filterQuery);
    if (this.commentedOnly) {
      const commentedPaths = new Set((this.review?.comments ?? []).map((c) => c.file));
      list = list.filter((f) => commentedPaths.has(f.path));
    }
    return list;
  }

  selectFile(filePath, cx) {
    const target = this.repo?.files?.find((f) => f.path === filePath);
    if (target?.ignored && this.hideIgnored) {
      this.hideIgnored = false;
      saveHideIgnored(false);
      this.syncCurrentBadge(this.visibleBaseFiles().length);
    }
    if (target) {
      if (this.extFilter && fileExt(target.path) !== this.extFilter) {
        this.extFilter = null;
      }
      if (this.filterQuery.trim() && !filterFiles([target], null, this.filterQuery).length) {
        this.filterQuery = "";
        this.filterInput.set_value("");
      }
      if (
        this.commentedOnly &&
        !(this.review?.comments ?? []).some((c) => c.file === target.path)
      ) {
        this.commentedOnly = false;
      }
    }
    if (this.selectedFile === filePath && this.tab === "files") return;
    this.selectedFile = filePath;
    this.tab = "files";
    this.diffLimit = INITIAL_DIFF_LIMIT;
    this.mdBlockLimit = INITIAL_MD_BLOCK_LIMIT;
    this.copiedBlockId = null;
    this.draftLine = null;
    this.diffRows = [];
    this.mdDoc = null;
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
    const filtered = this.filteredFilesForView(files);
    if (!filtered.length) {
      this.selectedFile = null;
      this.diffRows = [];
      this.mdDoc = null;
      this.draftLine = null;
      return;
    }
    if (!this.selectedFile || !filtered.some((f) => f.path === this.selectedFile)) {
      this.selectedFile = filtered[0].path;
      this.diffLimit = INITIAL_DIFF_LIMIT;
      this.mdBlockLimit = INITIAL_MD_BLOCK_LIMIT;
      this.copiedBlockId = null;
      this.draftLine = null;
      this.diffRows = [];
      this.mdDoc = null;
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

  toggleCommentedOnly(cx) {
    this.commentedOnly = !this.commentedOnly;
    this.ensureSelectedInFiltered(cx);
    cx.notify();
  }

  clearFileFilters(cx) {
    this.extFilter = null;
    this.commentedOnly = false;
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
    this.syncCurrentBadge(baseFiles.length);
    this.ensureSelectedInFiltered(cx);
    cx.notify();
  }

  /**
   * Applies fn(review) to one repo's review: the live one while it is still shown,
   * otherwise the stored one (the developer may switch repos while hc send waits).
   * Returns whether that repo is still shown.
   */
  updateReviewFor(key, fn) {
    const viewing = Boolean(key) && this.repoKey === key;
    if (viewing) {
      this.review = fn(this.review);
      this.persistReview();
    } else if (key) {
      saveReview(key, fn(loadReview(key)));
    }
    return viewing;
  }

  persistReview() {
    if (!this.repoKey) return;
    saveReview(this.repoKey, this.review);
    this.syncCurrentBadge(this.visibleBaseFiles().length);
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

  updateBranch(cx) {
    if (checking() || this.updatingBranch || this.abortingMerge || !this.repo || this.repo.error) return;
    if (this.repo.sameBranch || !this.repo.base || this.repo.base === "HEAD") return;
    const context = this.context;
    const root = this.repo.root;
    const base = this.repo.base;
    const branch = this.repo.branch;

    this.updatingBranch = true;
    this.basePickerOpen = false;
    this.notice = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await mergeBaseIntoBranch(root, context?.on, base);
        if (!this.isCurrent(context)) return;

        if (res.status === "merged") {
          this.notice = res.message;
          this.noticeLevel = "success";
          notify({
            title: "Branch updated",
            body: `Merged ${base} into ${branch}.`,
            level: "success",
          });
          this.refresh(cx, true);
        } else if (res.status === "up_to_date") {
          this.notice = res.message;
          this.noticeLevel = "info";
          this.refresh(cx, true);
        } else if (res.status === "dirty" || res.status === "merge_in_progress") {
          this.notice = res.error;
          this.noticeLevel = "warning";
          this.refresh(cx, true);
        } else if (res.status === "conflict") {
          this.notice = `${res.error} Resolve with agent or abort merge.`;
          this.noticeLevel = "warning";
          notify({
            title: "Merge conflicts",
            body: res.error,
            level: "warning",
          });
          this.refresh(cx, true);
        } else {
          this.notice = `Update branch failed: ${res.error}`;
          this.noticeLevel = "error";
          notify({
            title: "Update branch failed",
            body: res.error,
            level: "error",
          });
        }
      } catch (err) {
        if (this.isCurrent(context)) {
          const msg = err instanceof Error ? err.message : String(err);
          this.notice = `Update branch failed: ${msg}`;
          this.noticeLevel = "error";
        }
      } finally {
        this.updatingBranch = false;
        cx.notify();
      }
    });
  }

  abortBranchMerge(cx) {
    if (checking() || this.abortingMerge || this.updatingBranch || !this.repo?.root) return;
    const context = this.context;
    const root = this.repo.root;

    this.abortingMerge = true;
    this.notice = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await abortMerge(root, context?.on);
        if (!this.isCurrent(context)) return;
        if (res.ok) {
          this.notice = "Merge aborted — branch restored.";
          this.noticeLevel = "info";
          this.refresh(cx, true);
        } else {
          this.notice = `Abort merge failed: ${res.error}`;
          this.noticeLevel = "error";
        }
      } catch (err) {
        if (this.isCurrent(context)) {
          this.notice = `Abort merge failed: ${err}`;
          this.noticeLevel = "error";
        }
      } finally {
        this.abortingMerge = false;
        cx.notify();
      }
    });
  }

  /**
   * Sends through hc and keeps the developer informed: hc holds the text while they
   * have an unsent draft in that terminal and delivers it right after their Enter.
   */
  async sendToAgent(target, prompt, cx) {
    const sendId = (this.sendSeq = (this.sendSeq || 0) + 1);
    cx.timer.after(5000, (cx) => {
      if (this.sending && this.sendSeq === sendId) {
        this.notice = `Waiting for your unsent text in ${target.name} (${target.address}) — the review goes in right after you send or clear it.`;
        this.noticeLevel = "warning";
        cx.notify();
      }
    });
    return dispatchReviewToAgent(target.address, prompt);
  }

  /** Adds a hint when the agent did not start on what was sent. */
  noteIfNotStarted(res, target) {
    if (!res?.notStarted) return;
    this.notice = `${this.notice ? `${this.notice} ` : ""}${target.name} did not start on it — if the text is still in its input, press Enter in ${target.address}.`;
    this.noticeLevel = "warning";
  }

  resolveConflictsWithAgent(cx) {
    if (checking() || this.sending || !this.repo || this.repo.error) return;
    const { target } = resolveTarget(this.selectedTarget);
    const conflicts = this.repo.conflictedFiles ?? [];
    const prompt = buildConflictResolvePrompt({ repo: this.repo, conflicts });

    if (!target) {
      cx.write_to_clipboard(prompt);
      this.notice = "No terminal target found — conflict prompt copied to clipboard.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    this.sending = true;
    this.sendingAction = "conflicts";
    this.notice = `Sending conflict resolution request to ${target.name} (${target.address})…`;
    this.noticeLevel = "info";
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const sendRes = await this.sendToAgent(target, prompt, cx);
        this.notice = `Sent merge conflict resolution request to ${target.name} (${target.address}).`;
        this.noticeLevel = "info";
        this.noteIfNotStarted(sendRes, target);
        notify({
          title: "Conflict resolution sent",
          body: `Asked ${target.name} to resolve ${conflicts.length || "merge"} conflict${conflicts.length === 1 ? "" : "s"}.`,
          level: "info",
        });
      } catch (err) {
        cx.write_to_clipboard(prompt);
        this.notice = `Could not send to ${target.address} (${err}). Conflict prompt copied to clipboard.`;
        this.noticeLevel = "error";
      } finally {
        this.sending = false;
        this.sendingAction = null;
        cx.notify();
      }
    });
  }

  fetchBase(cx) {
    if (checking() || this.fetchingBase || !this.repo?.root) return;
    const context = this.context;
    const root = this.repo.root;
    const base = this.repo.base;

    this.fetchingBase = true;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await fetchOriginBase(root, context?.on, base);
        if (!this.isCurrent(context)) return;
        if (res.ok) {
          this.notice = `Fetched latest ${res.ref}.`;
          this.noticeLevel = "info";
          this.refresh(cx, true);
        } else {
          this.notice = `Fetch failed: ${res.error}`;
          this.noticeLevel = "warning";
        }
      } catch (err) {
        if (this.isCurrent(context)) {
          this.notice = `Fetch failed: ${err}`;
          this.noticeLevel = "warning";
        }
      } finally {
        this.fetchingBase = false;
        cx.notify();
      }
    });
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
    if (this.repoKey) {
      clearAiError(this.repoKey);
      this.reviewDrafts.delete(this.repoKey);
    }
    this.commentedOnly = false;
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

  setAiProvider(provider, cx) {
    const next = provider === "claude" ? "claude" : "agy";
    if (this.aiConfig.provider === next) return;
    this.aiConfig = { ...this.aiConfig, provider: next };
    this.aiModelInput.set_value((next === "claude" ? this.aiConfig.claudeModel : this.aiConfig.model) || "");
    saveAiConfig(this.aiConfig);
    if (next === "agy" && !this.aiModelsFetched) this.refreshAiModels(cx, false);
    cx.notify();
  }

  setAiModel(modelKey, cx) {
    const next = typeof modelKey === "string" ? modelKey.trim() : "";
    const field = this.aiConfig.provider === "claude" ? "claudeModel" : "model";
    this.aiConfig = { ...this.aiConfig, [field]: next };
    this.aiModelInput.set_value(next);
    saveAiConfig(this.aiConfig);
    cx.notify();
  }

  setAiTimeout(minutes, cx) {
    const next = sanitizeAiTimeoutMinutes(minutes, DEFAULT_AI_TIMEOUT_MINUTES);
    this.aiConfig = { ...this.aiConfig, timeoutMinutes: next };
    this.aiTimeoutInput.set_value(next > 0 ? String(next) : "");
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
    const key = this.repoKey;
    if (!key) return;
    const starting = this.aiRuns.get(key);
    const stored = loadAiRun(key);
    if (!starting && !stored) return;
    this.aiRuns.delete(key);
    if (stored) takeAiRun(key, stored.runId);
    this.syncCurrentBadge();
    this.notice = "AI review cancelled.";
    this.noticeLevel = "info";
    cx.notify();
    cx.spawn(async () => {
      if (starting?.controller) await starting.controller.cancel();
      if (stored) await killDetachedRun(stored);
    });
  }


  runAiReview(cx) {
    if (this.activeAiRun() || checking()) return;
    if (!this.repo || this.repo.error) {
      this.notice = this.repo?.error || "Open a git repository before running AI review.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    const rawFiles = this.repo.files ?? [];
    const allFiles = this.visibleBaseFiles();
    const targetFiles = this.filteredFilesForView(allFiles);
    const isFiltered = Boolean(this.extFilter || this.filterQuery.trim() || this.commentedOnly);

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
    const key =
      this.repoKey || reviewKey(repoSnapshot.root, repoSnapshot.branch, repoSnapshot.isDetached);
    const typedTimeout = (this.aiTimeoutInput.value() || "").trim();
    const timeoutMinutes = /^\d+$/.test(typedTimeout)
      ? sanitizeAiTimeoutMinutes(typedTimeout, this.aiConfig.timeoutMinutes)
      : sanitizeAiTimeoutMinutes(this.aiConfig.timeoutMinutes, DEFAULT_AI_TIMEOUT_MINUTES);
    if (timeoutMinutes !== this.aiConfig.timeoutMinutes) {
      this.aiConfig = { ...this.aiConfig, timeoutMinutes };
      saveAiConfig(this.aiConfig);
    }
    const configSnapshot = {
      provider: this.aiConfig.provider === "claude" ? "claude" : "agy",
      effort: this.aiConfig.effort === "xhigh" ? "xhigh" : "high",
      model: this.aiConfig.model || "",
      claudeModel: this.aiConfig.claudeModel || "",
      instruction: this.aiInstructionInput.value(),
      timeoutMinutes,
    };
    if (configSnapshot.provider === "claude") {
      configSnapshot.claudeModel = (this.aiModelInput.value() || "").trim();
    } else {
      configSnapshot.model = (this.aiModelInput.value() || "").trim();
    }
    const resolved = resolveReviewerSelection(configSnapshot, this.aiModels);
    const name = reviewerName(resolved.provider);
    const runId = `${Date.now().toString(36)}-${++this.aiRunSeq}-${this.instanceId}`;
    const controller = createAiReviewController();
    const startedAt = Date.now();

    clearAiError(key);
    // Until the process has started, the run lives only in this view.
    this.aiRuns.set(key, {
      runId,
      controller,
      startedAt,
      provider: resolved.provider,
      targetLabel: resolved.buttonLabel,
      fileCount: targetFiles.length,
      isFiltered,
    });
    this.aiPopoverOpen = false;
    this.basePickerOpen = false;
    this.targetPickerOpen = false;
    const timeoutHint = timeoutMinutes > 0 ? `${timeoutMinutes}m timeout` : "no timeout";
    this.notice = `Running ${name} review (${resolved.buttonLabel} · ${timeoutHint}) on ${targetFiles.length} file${
      targetFiles.length === 1 ? "" : "s"
    }${isFiltered ? " (filtered)" : ""}…`;
    this.noticeLevel = "info";
    this.syncCurrentBadge();
    cx.notify();

    const stillStarting = () => !controller.cancelled && this.aiRuns.get(key)?.runId === runId;

    cx.spawn(async (cx) => {
      try {
        const repoInstruction = await loadRepoReviewInstruction(repoSnapshot.root, context?.on);
        if (!stillStarting()) return;

        if (window()?.platform === "windows") {
          // No detached runs on Windows: the review lives and dies with this view.
          const result = await runAgyReview({
            repo: repoSnapshot,
            targetFiles,
            isFiltered,
            config: configSnapshot,
            repoInstruction,
            models: this.aiModels,
            on: context?.on,
            controller,
          });
          if (!stillStarting()) return;
          this.aiRuns.delete(key);
          this.applyAiResult(key, { repoName: repoSnapshot.repoName }, result);
          return;
        }

        const meta = await prepareAiReview({
          repo: repoSnapshot,
          targetFiles,
          isFiltered,
          config: configSnapshot,
          repoInstruction,
          models: this.aiModels,
          on: context?.on,
        });
        if (!stillStarting()) return;
        const on = context?.on ?? null;
        const { runDir, wrapperPid } = await startDetachedRun({
          command: meta.command,
          args: meta.args,
          cwd: meta.cwd,
          on,
        });
        if (!stillStarting()) {
          await killDetachedRun({ runDir, wrapperPid, on });
          return;
        }
        const { lookup, args: _args, ...stored } = meta;
        // The line lookup only enriches comments with code snippets; losing it is harmless.
        saveAiLookup(runId, lookup);
        const saved = saveAiRun(key, {
          ...stored,
          runId,
          runDir,
          wrapperPid,
          on,
          startedAt,
          isFiltered,
          repoName: repoSnapshot.repoName || null,
          ownerId: this.instanceId,
          heartbeatAt: Date.now(),
        });
        if (!saved) {
          // Untracked, nobody could ever read its result: stop it and say why.
          await killDetachedRun({ runDir, wrapperPid, on });
          throw new Error("Could not record the review in Herdr's storage (is it full?). Nothing is running.");
        }
        this.aiRuns.delete(key);
        this.watchAiRun(key, cx);
      } catch (err) {
        if (err?.cancelled || this.aiRuns.get(key)?.runId !== runId) return;
        this.aiRuns.delete(key);
        this.failAiRun(key, { provider: resolved.provider, repoName: repoSnapshot.repoName }, err);
      } finally {
        if (this.repoKey === key) this.syncCurrentBadge();
        cx.notify();
      }
    });
  }

  /** Picks up every stored run that no loop in this view is watching yet. */
  resumeAiRuns(cx) {
    if (checking()) return;
    for (const key of Object.keys(loadAiRuns())) this.watchAiRun(key, cx);
  }

  /**
   * Polls a stored run until it ends, then applies its result. Several copies of the
   * panel may watch the same run; the one holding the lease polls, the others wait
   * and take over when the lease goes stale (that copy was reloaded or closed).
   */
  watchAiRun(key, cx) {
    if (checking() || this.aiWatchers.has(key) || !loadAiRun(key)) return;
    this.aiWatchers.add(key);
    cx.spawn(async (cx) => {
      let watchedRunId = null;
      try {
        for (let tick = 0; ; tick++) {
          const run = loadAiRun(key);
          if (!run || (watchedRunId && run.runId !== watchedRunId)) {
            // Finished, failed or cancelled by another copy: show what it stored.
            if (this.repoKey === key) {
              this.review = loadReview(key);
              this.syncCurrentBadge();
            }
            cx.notify();
            if (!run) return;
          }
          watchedRunId = run.runId;
          const now = Date.now();
          const leasedElsewhere =
            run.ownerId &&
            run.ownerId !== this.instanceId &&
            now - (run.heartbeatAt || 0) < AI_RUN_LEASE_MS;

          if (!leasedElsewhere) {
            updateAiRun(key, run.runId, { ownerId: this.instanceId, heartbeatAt: now });
            const poll = await pollDetachedRun({
              runDir: run.runDir,
              wrapperPid: run.wrapperPid,
              on: run.on,
              checkLiveness: tick % DETACHED_LIVENESS_TICKS === DETACHED_LIVENESS_TICKS - 1,
            });
            const timedOut =
              poll.state === "running" &&
              run.timeoutMinutes > 0 &&
              Date.now() - run.startedAt >= run.timeoutMinutes * 60_000;

            if (poll.state !== "running" || timedOut) {
              const lookup = loadAiLookup(run.runId);
              let outcome;
              if (timedOut) {
                await killDetachedRun(run);
                outcome = { error: new Error(timeoutMessage(run.command, run.timeoutMinutes)) };
              } else {
                const out = await readDetachedRunOutput(run);
                if (poll.state === "dead") {
                  outcome = { error: new Error(deadRunMessage(run.command, out.stderr)) };
                } else {
                  try {
                    outcome = { result: finishAiReview({ code: poll.code, ...out }, { ...run, lookup }) };
                  } catch (err) {
                    outcome = { error: err };
                  }
                }
              }
              // Synchronous from here: store the outcome, then drop the run, so a copy that
              // sees the run gone always finds the result (or error) already stored.
              if (loadAiRun(key)?.runId !== run.runId) continue; // cancelled meanwhile
              if (outcome.result) this.applyAiResult(key, run, outcome.result);
              else this.failAiRun(key, run, outcome.error);
              takeAiRun(key, run.runId);
              if (this.repoKey === key) this.syncCurrentBadge();
              cx.notify();
              return;
            }
          }
          await cx.sleep(DETACHED_POLL_MS);
          cx.notify();
        }
      } finally {
        this.aiWatchers.delete(key);
      }
    });
  }

  applyAiResult(key, run, result) {
    const isViewing = this.repoKey === key && Boolean(this.repo && !this.repo.error);
    const baseReview = loadReview(key);
    const aiReviewId = `ai-rev-${Date.now()}`;
    const taggedComments = result.comments.map((c) => ({ ...c, aiReviewId, provider: result.provider || "agy" }));
    // Replace previous pending AI comments while keeping human comments and sent/resolved history
    const keptComments = baseReview.comments.filter((c) => !(c.source === "ai" && c.status === "pending"));
    const name = reviewerName(result.provider);
    const aiReviewEntry = {
      id: aiReviewId,
      verdict: "ai_review",
      summary: result.summary,
      commentCount: taggedComments.length,
      provider: result.provider || "agy",
      effort: result.effort,
      model: result.model,
      modelLabel: result.modelLabel,
      usedRepoInstruction: result.usedRepoInstruction,
      fileCount: result.fileCount,
      agentAddress: null,
      agentName: name,
      createdAt: Date.now(),
    };
    const nextReview = {
      ...baseReview,
      comments: [...keptComments, ...taggedComments],
      reviews: [aiReviewEntry, ...baseReview.reviews],
      dismissedAiReviewId: null,
    };
    saveReview(key, nextReview);

    const countText =
      taggedComments.length > 0
        ? `${taggedComments.length} inline comment${taggedComments.length === 1 ? "" : "s"} queued`
        : "no inline issues found";
    const modelInfo = result.model ? `${result.modelLabel || result.model} · ` : "";
    const body = `${name} (${modelInfo}${result.effort}${
      result.usedRepoInstruction ? " + REVIEW.md" : ""
    }): ${countText}.`;

    if (isViewing) {
      this.review = nextReview;
      this.aiBannerExpanded = true;
      this.notice = `AI Review complete · ${body}`;
      this.noticeLevel = "success";
      this.syncCurrentBadge();
    }
    notify({
      title: isViewing ? "AI Review complete" : `AI Review complete (${run?.repoName || "PR"})`,
      body,
      level: "success",
    });
  }

  failAiRun(key, run, err) {
    const msg = err instanceof Error ? err.message : String(err);
    saveAiError(key, { message: msg, failedAt: Date.now() });
    const isViewing = this.repoKey === key && Boolean(this.repo && !this.repo.error);
    if (isViewing) {
      this.notice = `AI review failed: ${msg}`;
      this.noticeLevel = "error";
      this.syncCurrentBadge();
    }
    notify({
      title: isViewing ? "AI Review failed" : `AI Review failed (${run?.repoName || "PR"})`,
      body: msg,
      level: "error",
    });
  }

  copyAiReview(rev, cx) {
    if (!rev) return;
    const comments = this.commentsForAiReview(rev, { preferPending: true });
    const prompt = buildReviewPrompt({
      verdict: "submit",
      repo: this.repo,
      summary: (rev.summary || "").trim(),
      comments,
    });
    cx.write_to_clipboard(prompt);
    this.aiBannerCopiedId = rev.id;
    this.notice = `Copied AI review${comments.length ? ` (${comments.length} finding${comments.length === 1 ? "" : "s"})` : ""} to clipboard.`;
    this.noticeLevel = "info";
    cx.notify();
    if (!checking()) {
      cx.timer.after(1500, (cx) => {
        if (this.aiBannerCopiedId === rev.id) {
          this.aiBannerCopiedId = null;
          cx.notify();
        }
      });
    }
  }

  sendAiReviewToAgent(rev, cx) {
    if (!rev || this.sending) return;
    const comments = this.commentsForAiReview(rev, { preferPending: true });
    const userNote = this.reviewInput.value().trim();
    const aiSummary = (rev.summary || "").trim();
    const summary =
      userNote && aiSummary && userNote !== aiSummary
        ? `${userNote}\n\nAI review summary:\n${aiSummary}`
        : userNote || aiSummary;

    if (!summary && comments.length === 0) {
      this.notice = "This AI review has no summary or findings to send.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    const prompt = buildReviewPrompt({
      verdict: "submit",
      repo: this.repo,
      summary,
      comments,
    });
    const { target } = resolveTarget(this.selectedTarget);
    const key = this.repoKey;

    if (!target) {
      cx.write_to_clipboard(prompt);
      this.notice = "No terminal target found — AI review copied to clipboard.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    this.sending = true;
    this.sendingAction = "ai_send";
    this.notice = `Sending AI review to ${target.name} (${target.address})…`;
    this.noticeLevel = "info";
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const sendRes = await this.sendToAgent(target, prompt, cx);
        const sentIds = new Set(comments.filter((c) => c.status === "pending").map((c) => c.id));
        const reviewEntry = {
          id: `r-${Date.now()}`,
          verdict: "submit",
          summary,
          commentCount: comments.length,
          agentAddress: target.address,
          agentName: target.name,
          createdAt: Date.now(),
        };
        const stillShown = this.updateReviewFor(key, (base) => ({
          ...base,
          status: "submitted",
          comments: base.comments.map((c) => (sentIds.has(c.id) ? { ...c, status: "sent" } : c)),
          reviews: [reviewEntry, ...base.reviews],
          dismissedAiReviewId: rev.id,
        }));
        if (userNote) {
          if (stillShown) {
            this.reviewText = "";
            this.reviewInput.set_value("");
            this.reviewInput.blur();
          }
          if (key) this.reviewDrafts.delete(key);
        }
        this.reactionNote = null;

        const body = `Sent AI review to ${target.name} (${target.address})${
          comments.length ? ` with ${comments.length} finding${comments.length === 1 ? "" : "s"}` : ""
        }.`;
        this.notice = `AI review sent · ${body}`;
        this.noticeLevel = "success";
        this.noteIfNotStarted(sendRes, target);
        notify({
          title: "AI review sent",
          body,
          level: "success",
        });
      } catch (err) {
        cx.write_to_clipboard(prompt);
        this.notice = `Could not send to ${target.address} (${err}). AI review copied to clipboard.`;
        this.noticeLevel = "error";
        notify({
          title: "AI review send failed",
          body: `${err} — copied AI review to clipboard`,
          level: "error",
        });
      } finally {
        this.sending = false;
        this.sendingAction = null;
        cx.notify();
      }
    });
  }

  submitReview(verdict, cx) {
    if (this.sending) return;
    const summary = this.reviewInput.value().trim();
    const pending = this.review.comments.filter((c) => c.status === "pending");
    // Create PR should never silently append unreviewed/queued inline comments when the user
    // expects a clean PR request; only Submit sends queued inline comments.
    const commentsToSend = verdict === "create_pr" ? [] : pending;

    if (verdict === "submit" && !summary && commentsToSend.length === 0) {
      this.notice = "Add a review note or click any diff line to comment before submitting.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    const createPrAction = layoutOptions().create_pr_action || "create_pr";
    const shouldSendToAgent = !(verdict === "create_pr" && createPrAction === "local_only");
    const { target } = resolveTarget(this.selectedTarget);

    if (shouldSendToAgent && !target) {
      const prompt = buildReviewPrompt({ verdict, repo: this.repo, summary, comments: commentsToSend });
      cx.write_to_clipboard(prompt);
      this.notice = "No terminal target found — review copied to clipboard.";
      this.noticeLevel = "warning";
      cx.notify();
      return;
    }

    const prompt = buildReviewPrompt({ verdict, repo: this.repo, summary, comments: commentsToSend });
    const key = this.repoKey;

    const finalize = (sentTo) => {
      const nextStatus = verdict === "create_pr" ? "pr_created" : "submitted";
      const sentIds = new Set(commentsToSend.map((c) => c.id));
      const reviewEntry = {
        id: `r-${Date.now()}`,
        verdict,
        summary,
        commentCount: commentsToSend.length,
        agentAddress: sentTo?.address ?? null,
        agentName: sentTo?.name ?? null,
        createdAt: Date.now(),
      };
      const stillShown = this.updateReviewFor(key, (base) => {
        const latestAi = (base.reviews ?? []).find((r) => r?.verdict === "ai_review") ?? null;
        const dismissAi =
          verdict === "submit" && latestAi && commentsToSend.some((c) => c.source === "ai")
            ? latestAi.id
            : base.dismissedAiReviewId;
        return {
          ...base,
          status: nextStatus,
          comments: sentIds.size
            ? base.comments.map((c) => (sentIds.has(c.id) ? { ...c, status: "sent" } : c))
            : base.comments,
          reviews: [reviewEntry, ...base.reviews],
          dismissedAiReviewId: dismissAi,
        };
      });
      if (stillShown) {
        this.reviewText = "";
        this.reviewInput.set_value("");
        this.reviewInput.blur();
      }
      if (key) this.reviewDrafts.delete(key);
      this.reactionNote = null;

      const label = verdict === "create_pr" ? "Create PR requested" : "Review submitted";
      const body = sentTo
        ? `Sent to ${sentTo.name} (${sentTo.address})${
            commentsToSend.length
              ? ` with ${commentsToSend.length} inline comment${commentsToSend.length === 1 ? "" : "s"}`
              : ""
          }.`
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
    this.sendingAction = verdict === "create_pr" ? "create_pr" : "submit";
    this.notice =
      verdict === "create_pr"
        ? `Sending Create PR request to ${target.name} (${target.address})…`
        : `Sending review to ${target.name} (${target.address})…`;
    this.noticeLevel = "info";
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const sendRes = await this.sendToAgent(target, prompt, cx);
        finalize(target);
        this.noteIfNotStarted(sendRes, target);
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
        this.sendingAction = null;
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

  renderHeader(t, target, stop) {
    const repo = this.repo;
    const files = this.visibleBaseFiles();
    const filteredFiles = this.filteredFilesForView(files);
    const isFiltered = Boolean(this.extFilter || this.filterQuery.trim() || this.commentedOnly);
    const totalAdd = files.reduce((n, f) => n + (f.add || 0), 0);
    const totalDel = files.reduce((n, f) => n + (f.del || 0), 0);
    const branchLabel = repo?.effectiveMode === "worktree"
      ? `HEAD ← ${repo?.branch || "working"}`
      : `${repo?.base || "main"} ← ${repo?.branch || "HEAD"}`;
    const hasState =
      this.review.status !== "open" ||
      this.review.comments.length > 0 ||
      this.review.reviews.length > 0;
    const resolvedAi = resolveReviewerSelection(this.aiConfig, this.aiModels);
    const provider = resolvedAi.provider;
    const reviewer = reviewerName(provider);
    const modelFamilies =
      provider === "claude"
        ? CLAUDE_MODELS.map((m) => ({ key: m.key, shortLabel: m.label, displayName: `Claude ${m.label} (latest)` }))
        : groupAgyModels(this.aiModels);
    const effort = resolvedAi.effortArg;
    const effortLabel = effort === "xhigh" ? "XHigh" : "High";
    const instructionChanged = (this.aiConfig.instruction || "") !== DEFAULT_AI_INSTRUCTION;
    const timeoutMinutes = sanitizeAiTimeoutMinutes(
      this.aiConfig.timeoutMinutes,
      DEFAULT_AI_TIMEOUT_MINUTES
    );
    const timeoutLabel = formatAiTimeout(timeoutMinutes);
    const activeRun = this.activeAiRun();
    const aiReviewing = Boolean(activeRun);
    const elapsedText = activeRun ? formatElapsed(activeRun.startedAt) : "";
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
          // Split AI Review button (agy or Claude + model + high/xhigh + custom instruction)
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
                  .border_color(alpha(t.accent, aiReviewing ? "77" : "55"))
                  .bg(alpha(t.accent, aiReviewing ? "2a" : "1c"))
                  .text_size(11)
                  .font_semibold()
                  .text_color(t.accent)
                  .when(!aiReviewing, (btn) =>
                    btn.hover((s) => s.bg(alpha(t.accent, "2e"))).cursor_pointer()
                  )
                  .tooltip(
                    aiReviewing
                      ? `${reviewer} review (${activeRun.targetLabel || resolvedAi.buttonLabel} · timeout ${timeoutLabel}) in progress — click to view or cancel`
                      : `Run ${reviewer} review (${runTooltipModel}--effort ${effort} · timeout ${timeoutLabel}) on ${
                          isFiltered ? `${filteredFiles.length} filtered` : `${files.length}`
                        } file${(isFiltered ? filteredFiles.length : files.length) === 1 ? "" : "s"}`
                  )
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    if (aiReviewing) {
                      this.aiPopoverOpen = !this.aiPopoverOpen;
                      cx.notify();
                    } else {
                      this.runAiReview(cx);
                    }
                  })
                  .child(
                    aiReviewing
                      ? svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.accent).spin(900)
                      : svg("mods/partial-github-pr/sparkle.svg").size(11).text_color(t.accent)
                  )
                  .child(
                    aiReviewing
                      ? elapsedText
                        ? `Reviewing… ${elapsedText}`
                        : "Reviewing…"
                      : resolvedAi.buttonLabel
                  )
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
                  .tooltip("Configure AI review (agy or Claude, model, High/XHigh, custom instruction)")
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    this.aiPopoverOpen = !this.aiPopoverOpen;
                    this.basePickerOpen = false;
                    this.targetPickerOpen = false;
                    if (this.aiPopoverOpen && provider === "agy" && !this.aiModelsFetched) {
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
      // Merge conflict banner (when a merge is in progress)
      .when(Boolean(repo && !repo.error && repo.mergeInProgress), (el) => {
        const conflictCount = repo.conflictedFiles?.length ?? 0;
        const conflictLabel =
          conflictCount > 0
            ? `Merge conflicts in ${conflictCount} file${conflictCount === 1 ? "" : "s"}`
            : "Merge in progress";
        return el.child(
          h_flex()
            .mt(2)
            .px(8)
            .py(5)
            .gap(6)
            .items_center()
            .rounded(7)
            .bg(alpha(t.ansi1, "18"))
            .border_1()
            .border_color(alpha(t.ansi1, "55"))
            .on_mouse_down("left", stop)
            .child(div().size(6).flex_none().rounded(3).bg(t.ansi1))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(11)
                .font_medium()
                .text_color(t.foreground)
                .child(conflictLabel)
            )
            .child(
              h_flex()
                .id("pr-conflict-resolve")
                .h(22)
                .px(7)
                .flex_none()
                .items_center()
                .rounded(5)
                .border_1()
                .border_color(alpha(t.accent, "66"))
                .bg(alpha(t.accent, "20"))
                .text_size(10.5)
                .font_semibold()
                .text_color(t.accent)
                .hover((s) => s.bg(alpha(t.accent, "30")))
                .cursor_pointer()
                .tooltip(
                  target
                    ? `Send conflicted files to ${target.name} to resolve and finish the merge`
                    : "Copy conflict resolution prompt to clipboard"
                )
                .on_click((_e, cx) => this.resolveConflictsWithAgent(cx))
                .child(target ? "Resolve with agent" : "Copy prompt")
            )
            .child(
              h_flex()
                .id("pr-conflict-abort")
                .h(22)
                .px(7)
                .flex_none()
                .items_center()
                .rounded(5)
                .border_1()
                .border_color(alpha(t.ansi1, "55"))
                .bg(t.raised)
                .text_size(10.5)
                .text_color(t.ansi1)
                .hover((s) => s.bg(alpha(t.ansi1, "24")))
                .cursor_pointer()
                .tooltip("Run git merge --abort and restore branch state")
                .on_click((_e, cx) => this.abortBranchMerge(cx))
                .child(this.abortingMerge ? "Aborting…" : "Abort")
            )
        );
      })
      // Out-of-date branch bar (GitHub-style Update branch)
      .when(
        Boolean(
          repo &&
            !repo.error &&
            !repo.mergeInProgress &&
            repo.effectiveMode === "branch" &&
            !repo.sameBranch &&
            (repo.behindCount ?? 0) > 0
        ),
        (el) => {
          const dirty = (repo.dirtyTrackedCount ?? 0) > 0;
          const behind = repo.behindCount;
          const updateTooltip = dirty
            ? `Commit or stash ${repo.dirtyTrackedCount} uncommitted change${
                repo.dirtyTrackedCount === 1 ? "" : "s"
              } before merging ${repo.base}`
            : `Merge ${repo.base} into ${repo.branch} (git merge --no-edit ${repo.base})`;
          return el.child(
            h_flex()
              .mt(2)
              .px(8)
              .py(5)
              .gap(6)
              .items_center()
              .rounded(7)
              .bg(alpha(t.blocked, "14"))
              .border_1()
              .border_color(alpha(t.blocked, "44"))
              .on_mouse_down("left", stop)
              .child(div().size(6).flex_none().rounded(3).bg(t.blocked))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11)
                  .text_color(t.foreground)
                  .child(`↓${behind} commit${behind === 1 ? "" : "s"} behind ${repo.base}`)
              )
              .child(
                h_flex()
                  .id("pr-update-branch")
                  .h(22)
                  .px(8)
                  .gap(4)
                  .flex_none()
                  .items_center()
                  .rounded(5)
                  .border_1()
                  .border_color(dirty ? t.border : alpha(t.blocked, "66"))
                  .bg(dirty ? t.raised : alpha(t.blocked, "24"))
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(dirty ? t.dim : t.foreground)
                  .when(!this.updatingBranch, (btn) =>
                    btn.hover((s) => s.bg(dirty ? t.hover : alpha(t.blocked, "36"))).cursor_pointer()
                  )
                  .tooltip(updateTooltip)
                  .on_click((_e, cx) => this.updateBranch(cx))
                  .when(this.updatingBranch, (btn) =>
                    btn.child(svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(900))
                  )
                  .child(this.updatingBranch ? "Updating…" : "Update branch")
              )
          );
        }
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
                .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("AI Review"))
                .child(
                  h_flex()
                    .h(20)
                    .p(1)
                    .gap(1)
                    .items_center()
                    .rounded(5)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .children(
                      ["agy", "claude"].map((p) => {
                        const on = provider === p;
                        return div()
                          .id(`pr-ai-provider-${p}`)
                          .h_full()
                          .px(7)
                          .flex()
                          .items_center()
                          .rounded(4)
                          .text_size(10.5)
                          .when(on, (c) => c.bg(alpha(t.accent, "2a")).font_semibold().text_color(t.foreground))
                          .when(!on, (c) =>
                            c.text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                          )
                          .tooltip(p === "claude" ? "Review with the Claude CLI (claude -p)" : "Review with agy (agy -p)")
                          .on_click((_e, cx) => this.setAiProvider(p, cx))
                          .child(reviewerName(p));
                      })
                    )
                )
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
                        .child(resolvedAi.modelArg || `${reviewer} default`)
                    )
                    .when(provider === "agy", (row) => row.child(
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
                    ))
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
                        .tooltip(`Use the ${reviewer} default model`)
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
            // Timeout selector row
            .child(
              h_flex()
                .gap(5)
                .flex_wrap()
                .items_center()
                .child(div().text_size(11).text_color(t.dim).child("Timeout:"))
                .children(
                  AI_TIMEOUT_PRESETS.map((mins) => {
                    const active = timeoutMinutes === mins;
                    const label = mins === 0 ? "No limit" : `${mins}m`;
                    return h_flex()
                      .id(`pr-ai-timeout-${mins}`)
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
                      .tooltip(
                        mins === 0
                          ? `Wait until ${reviewer} finishes or you cancel`
                          : `Allow the ${reviewer} review to run up to ${mins} minutes`
                      )
                      .on_click((_e, cx) => this.setAiTimeout(mins, cx))
                      .child(label);
                  })
                )
                .child(
                  h_flex()
                    .h(21)
                    .px(6)
                    .gap(3)
                    .items_center()
                    .rounded(5)
                    .border_1()
                    .border_color(this.aiTimeoutTyping ? t.accent : t.input)
                    .bg(t.background)
                    .tooltip("Custom timeout in minutes (1–240, or 0 for no limit)")
                    .child(
                      Input.new(this.aiTimeoutInput)
                        .w(34)
                        .h_full()
                        .text_size(10.5)
                        .text_color(t.foreground)
                    )
                    .child(div().text_size(10).text_color(t.dim).child("min"))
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
                    .child(`--mode plan · timeout: ${timeoutLabel} · queues Pending comments`)
                )
                .when(aiReviewing, (row) =>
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
                .when(!aiReviewing, (row) =>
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
      .when(this.basePickerOpen && Boolean(repo && !repo.error), (el) => {
        const branchModeActive = repo.effectiveMode === "branch";
        const baseChoices = repo.baseOptions?.length ? repo.baseOptions : repo.branches ?? [];
        return el.child(
          v_flex()
            .mt(2)
            .p(8)
            .gap(6)
            .rounded(8)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .on_mouse_down("left", stop)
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
                    .bg(branchModeActive ? t.selected : t.raised)
                    .text_color(branchModeActive ? t.foreground : t.muted)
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
                    .bg(!branchModeActive ? t.selected : t.raised)
                    .text_color(!branchModeActive ? t.foreground : t.muted)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.setBaseOrMode({ modeOverride: "worktree" }, cx))
                    .child("Working tree only")
                )
                .child(div().flex_1())
                .when(Boolean(repo.hasOriginRemote), (row) =>
                  row.child(
                    h_flex()
                      .id("pr-fetch-origin")
                      .h(22)
                      .px(7)
                      .gap(4)
                      .flex_none()
                      .items_center()
                      .rounded(5)
                      .border_1()
                      .border_color(t.border)
                      .bg(t.raised)
                      .text_size(10.5)
                      .text_color(t.muted)
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .cursor_pointer()
                      .tooltip(`Fetch latest ${repo.base ? repo.base.replace(/^origin\//, "") : "origin"} from origin`)
                      .on_click((_e, cx) => this.fetchBase(cx))
                      .child(
                        this.fetchingBase
                          ? svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(900)
                          : svg("mods/partial-github-pr/refresh.svg").size(10)
                      )
                      .child(this.fetchingBase ? "Fetching…" : "Fetch")
                  )
                )
            )
            .when(baseChoices.length > 0, (box) =>
              box.child(
                h_flex()
                  .gap(4)
                  .flex_wrap()
                  .items_center()
                  .child(div().text_size(11).text_color(t.dim).mr(2).child("Base:"))
                  .children(
                    baseChoices.map((b) => {
                      const active = repo.base === b && branchModeActive;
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
            .when(Boolean(repo.isLinkedWorktree || (!repo.sameBranch && (repo.aheadCount > 0 || repo.behindCount > 0))), (box) =>
              box.child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .when(Boolean(repo.isLinkedWorktree), (row) =>
                    row.child(
                      div()
                        .px(5)
                        .py(1)
                        .rounded(4)
                        .bg(alpha(t.accent, "1c"))
                        .border_1()
                        .border_color(alpha(t.accent, "44"))
                        .text_size(10)
                        .text_color(t.accent)
                        .child("Linked worktree")
                    )
                  )
                  .when(!repo.sameBranch, (row) =>
                    row.child(
                      div()
                        .text_size(10.5)
                        .text_color(t.dim)
                        .child(`↑${repo.aheadCount ?? 0} ahead · ↓${repo.behindCount ?? 0} behind ${repo.base}`)
                    )
                  )
              )
            )
        );
      });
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
                .child(reviewerName(c.provider))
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

  renderAiReviewBanner(t, target, stop) {
    if (!this.repo || this.repo.error) return null;
    const activeRun = this.activeAiRun();
    if (activeRun) {
      const elapsed = formatElapsed(activeRun.startedAt);
      const scopeText = `${activeRun.fileCount || 0} file${activeRun.fileCount === 1 ? "" : "s"}${
        activeRun.isFiltered ? " (filtered)" : ""
      }`;
      return h_flex()
        .flex_none()
        .px(12)
        .py(7)
        .gap(7)
        .items_center()
        .bg(alpha(t.accent, "16"))
        .border_b(1)
        .border_color(alpha(t.accent, "44"))
        .on_mouse_down("left", stop)
        .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.accent).spin(900))
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .font_medium()
            .text_color(t.foreground)
            .child(
              `AI Review running (${activeRun.targetLabel || reviewerName(activeRun.provider)}) on ${scopeText}${
                elapsed ? ` · ${elapsed}` : ""
              }…`
            )
        )
        .child(
          h_flex()
            .id("pr-ai-banner-cancel")
            .h(22)
            .px(8)
            .flex_none()
            .items_center()
            .rounded(5)
            .border_1()
            .border_color(alpha(t.ansi1, "55"))
            .bg(alpha(t.ansi1, "18"))
            .text_size(10.5)
            .font_semibold()
            .text_color(t.ansi1)
            .hover((s) => s.bg(alpha(t.ansi1, "2a")))
            .cursor_pointer()
            .on_click((_e, cx) => this.cancelAiReview(cx))
            .child("Cancel")
        );
    }

    const activeError = this.activeAiError();
    if (activeError) {
      return h_flex()
        .flex_none()
        .px(12)
        .py(7)
        .gap(7)
        .items_center()
        .bg(alpha(t.ansi1, "18"))
        .border_b(1)
        .border_color(alpha(t.ansi1, "44"))
        .on_mouse_down("left", stop)
        .child(div().size(6).flex_none().rounded(3).bg(t.ansi1))
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .text_color(t.ansi1)
            .tooltip(String(activeError.message || "AI review failed"))
            .child(`AI Review failed: ${activeError.message || "Unknown error"}`)
        )
        .child(
          h_flex()
            .id("pr-ai-banner-retry")
            .h(22)
            .px(8)
            .flex_none()
            .items_center()
            .rounded(5)
            .border_1()
            .border_color(alpha(t.accent, "55"))
            .bg(alpha(t.accent, "1c"))
            .text_size(10.5)
            .font_semibold()
            .text_color(t.accent)
            .hover((s) => s.bg(alpha(t.accent, "2c")))
            .cursor_pointer()
            .on_click((_e, cx) => this.runAiReview(cx))
            .child("Retry")
        )
        .child(
          div()
            .id("pr-ai-banner-err-dismiss")
            .size(18)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(4)
            .text_color(t.ansi1)
            .hover((s) => s.bg(alpha(t.ansi1, "24")))
            .cursor_pointer()
            .tooltip("Dismiss")
            .on_click((_e, cx) => {
              clearAiError(this.repoKey);
              cx.notify();
            })
            .child(svg("mods/partial-github-pr/x.svg").size(10))
        );
    }

    if (!this.hasUnseenAiReview()) return null;
    const rev = this.latestAiReview();
    if (!rev) return null;

    const findings = this.commentsForAiReview(rev, { preferPending: true });
    const sevCounts = { bug: 0, warning: 0, suggestion: 0, nit: 0 };
    for (const c of findings) {
      if (c.severity && Object.prototype.hasOwnProperty.call(sevCounts, c.severity)) {
        sevCounts[c.severity]++;
      } else {
        sevCounts.suggestion++;
      }
    }
    const sevChips = [
      { key: "bug", label: "bug", color: t.ansi1, count: sevCounts.bug },
      { key: "warning", label: "warn", color: t.blocked, count: sevCounts.warning },
      { key: "suggestion", label: "suggestion", color: t.accent, count: sevCounts.suggestion },
      { key: "nit", label: "nit", color: t.dim, count: sevCounts.nit },
    ].filter((s) => s.count > 0);

    const modelShort = rev.modelLabel || rev.model || null;
    const meta = [
      modelShort
        ? `${reviewerName(rev.provider)} ${modelShort} · ${rev.effort || "high"}`
        : `${reviewerName(rev.provider)} · ${rev.effort || "high"}`,
      rev.usedRepoInstruction ? "REVIEW.md" : null,
      formatTimeAgo(rev.createdAt) || null,
    ]
      .filter(Boolean)
      .join(" · ");

    const copied = this.aiBannerCopiedId === rev.id;
    const sendingAi = this.sending && this.sendingAction === "ai_send";
    const sendLabel = sendingAi
      ? "Sending…"
      : target
      ? findings.length > 0
        ? `Send to ${target.name} (${findings.length})`
        : `Send to ${target.name}`
      : "Copy for agent";
    const sendTooltip = target
      ? `Send AI review summary${
          findings.length ? ` and ${findings.length} finding${findings.length === 1 ? "" : "s"}` : ""
        } to ${target.name} (${target.address})`
      : "Copy formatted AI review prompt to clipboard";

    return v_flex()
      .flex_none()
      .bg(alpha(t.ansi2, "10"))
      .border_b(1)
      .border_color(alpha(t.ansi2, "55"))
      .px(10)
      .py(7)
      .gap(6)
      .on_mouse_down("left", stop)
      // Banner header row
      .child(
        h_flex()
          .gap(5)
          .items_center()
          .child(
            h_flex()
              .id("pr-ai-banner-toggle")
              .gap(5)
              .min_w(0)
              .items_center()
              .cursor_pointer()
              .on_click((_e, cx) => {
                this.aiBannerExpanded = !this.aiBannerExpanded;
                cx.notify();
              })
              .child(
                svg(
                  this.aiBannerExpanded
                    ? "mods/partial-github-pr/chevron-down.svg"
                    : "mods/partial-github-pr/chevron-right.svg"
                )
                  .size(10)
                  .flex_none()
                  .text_color(t.ansi2)
              )
              .child(svg("mods/partial-github-pr/sparkle.svg").size(11).flex_none().text_color(t.ansi2))
              .child(
                div()
                  .flex_none()
                  .text_size(11.5)
                  .font_semibold()
                  .text_color(t.ansi2)
                  .child("AI Review done")
              )
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(10.5)
              .text_color(t.dim)
              .child(meta)
          )
          .when(sevChips.length === 0, (row) =>
            row.child(
              div()
                .px(5)
                .py(1)
                .flex_none()
                .rounded(4)
                .bg(alpha(t.ansi2, "22"))
                .text_size(10)
                .font_semibold()
                .text_color(t.ansi2)
                .child("No issues")
            )
          )
          .children(
            sevChips.map((chip) =>
              div()
                .px(5)
                .py(1)
                .flex_none()
                .rounded(4)
                .bg(alpha(chip.color, "22"))
                .text_size(10)
                .font_semibold()
                .text_color(chip.color)
                .child(`${chip.count} ${chip.label}`)
            )
          )
          .child(
            div()
              .id("pr-ai-banner-dismiss")
              .size(18)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(4)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .cursor_pointer()
              .tooltip("Dismiss banner (review remains in Conversation)")
              .on_click((_e, cx) => this.dismissAiReviewBanner(cx))
              .child(svg("mods/partial-github-pr/x.svg").size(10))
          )
      )
      // Expanded summary + clickable findings list
      .when(this.aiBannerExpanded && (Boolean(rev.summary) || findings.length > 0), (el) =>
        el.child(
          v_flex()
            .id("pr-ai-banner-body")
            .max_h(175)
            .overflow_y_scroll()
            .gap(5)
            .rounded(6)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .p(8)
            .when(Boolean(rev.summary), (box) =>
              box.child(div().text_size(11.5).text_color(t.foreground).child(rev.summary))
            )
            .when(findings.length > 0, (box) =>
              box.child(
                v_flex()
                  .gap(3)
                  .when(Boolean(rev.summary), (list) => list.pt(5).border_t(1).border_color(t.border))
                  .children(
                    findings.map((c) => {
                      const lineRef = c.line ? `L${c.line}` : c.oldLine ? `old L${c.oldLine}` : "diff";
                      const sevColor =
                        c.severity === "bug"
                          ? t.ansi1
                          : c.severity === "warning"
                          ? t.blocked
                          : c.severity === "nit"
                          ? t.dim
                          : t.accent;
                      const fileName = (c.file || "").split("/").pop() || c.file;
                      return h_flex()
                        .id(`pr-ai-banner-finding-${c.id}`)
                        .px(6)
                        .py(4)
                        .gap(6)
                        .items_center()
                        .rounded(5)
                        .bg(t.background)
                        .hover((s) => s.bg(t.hover))
                        .cursor_pointer()
                        .tooltip(`${c.file}:${lineRef} — click to open in Files changed`)
                        .on_click((_e, cx) => this.selectFile(c.file, cx))
                        .child(div().size(6).flex_none().rounded(3).bg(sevColor))
                        .child(
                          div()
                            .flex_none()
                            .max_w(165)
                            .truncate()
                            .text_size(10.5)
                            .font_medium()
                            .text_color(t.accent)
                            .child(`${fileName}:${lineRef}`)
                        )
                        .child(
                          div()
                            .flex_1()
                            .min_w(0)
                            .truncate()
                            .text_size(10.5)
                            .text_color(t.muted)
                            .child(c.body)
                        );
                    })
                  )
              )
            )
        )
      )
      // Action row: Send to main agent | Copy | Conversation
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .child(
            h_flex()
              .id("pr-ai-banner-send")
              .h(24)
              .px(9)
              .gap(5)
              .flex_none()
              .items_center()
              .rounded(5)
              .bg(t.accent)
              .text_size(11)
              .font_semibold()
              .text_color(inkOn(t.accent))
              .when(!this.sending, (btn) => btn.hover((s) => s.opacity(0.9)).cursor_pointer())
              .when(this.sending && !sendingAi, (btn) => btn.opacity(0.5))
              .tooltip(sendTooltip)
              .on_click((_e, cx) => this.sendAiReviewToAgent(rev, cx))
              .child(
                sendingAi
                  ? svg("mods/workspace-chrome/spinner.svg").size(10).spin(900)
                  : svg("mods/partial-github-pr/comment.svg").size(10)
              )
              .child(sendLabel)
          )
          .child(
            h_flex()
              .id("pr-ai-banner-copy")
              .h(24)
              .px(8)
              .gap(4)
              .flex_none()
              .items_center()
              .rounded(5)
              .border_1()
              .border_color(t.border)
              .bg(t.raised)
              .text_size(10.5)
              .text_color(copied ? t.ansi2 : t.muted)
              .hover((s) => s.bg(t.hover).text_color(copied ? t.ansi2 : t.foreground))
              .cursor_pointer()
              .tooltip("Copy formatted AI review prompt to clipboard")
              .on_click((_e, cx) => this.copyAiReview(rev, cx))
              .child(
                svg(copied ? "mods/partial-github-pr/check.svg" : "mods/partial-github-pr/copy.svg").size(10)
              )
              .child(copied ? "Copied" : "Copy")
          )
          .when(this.tab !== "conversation", (row) =>
            row.child(
              h_flex()
                .id("pr-ai-banner-view-conv")
                .h(24)
                .px(8)
                .flex_none()
                .items_center()
                .rounded(5)
                .text_size(10.5)
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .cursor_pointer()
                .tooltip("Open Conversation tab to see all review findings")
                .on_click((_e, cx) => {
                  this.tab = "conversation";
                  cx.notify();
                })
                .child("Open Conversation")
            )
          )
      );
  }

  renderConversationTab(t, target, stop) {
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
                      : `Merging ${commits.length} commit${commits.length === 1 ? "" : "s"} + working tree from ${repo?.branch || "HEAD"} into ${repo?.base || "main"}${
                          (repo?.behindCount ?? 0) > 0 ? ` (${repo.behindCount} behind ${repo.base})` : ""
                        }.`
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
                        `${reviewerName(rev.provider)} · ${rev.effort || "high"}`,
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
                    .when(isAiReview, (r) => {
                      const revFindings = this.commentsForAiReview(rev, { preferPending: true });
                      const revCopied = this.aiBannerCopiedId === rev.id;
                      const sendingAi = this.sending && this.sendingAction === "ai_send";
                      const hasPending = revFindings.some((c) => c.status === "pending");
                      return r
                        .child(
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
                        .child(
                          h_flex()
                            .pt(3)
                            .gap(6)
                            .items_center()
                            .on_mouse_down("left", stop)
                            .child(
                              h_flex()
                                .id(`pr-rev-send-${rev.id}`)
                                .h(22)
                                .px(8)
                                .gap(4)
                                .flex_none()
                                .items_center()
                                .rounded(5)
                                .border_1()
                                .border_color(alpha(t.accent, "66"))
                                .bg(alpha(t.accent, "20"))
                                .text_size(10.5)
                                .font_semibold()
                                .text_color(t.accent)
                                .when(!this.sending, (btn) =>
                                  btn.hover((s) => s.bg(alpha(t.accent, "32"))).cursor_pointer()
                                )
                                .when(this.sending && !sendingAi, (btn) => btn.opacity(0.5))
                                .tooltip(
                                  target
                                    ? `Send this AI review to ${target.name} (${target.address})`
                                    : "Copy formatted AI review prompt to clipboard"
                                )
                                .on_click((_e, cx) => this.sendAiReviewToAgent(rev, cx))
                                .child(
                                  sendingAi
                                    ? svg("mods/workspace-chrome/spinner.svg").size(10).spin(900)
                                    : svg("mods/partial-github-pr/comment.svg").size(10)
                                )
                                .child(
                                  sendingAi
                                    ? "Sending…"
                                    : target
                                    ? hasPending
                                      ? `Send to ${target.name}`
                                      : `Send to ${target.name} again`
                                    : "Copy for agent"
                                )
                            )
                            .child(
                              h_flex()
                                .id(`pr-rev-copy-${rev.id}`)
                                .h(22)
                                .px(7)
                                .gap(4)
                                .flex_none()
                                .items_center()
                                .rounded(5)
                                .border_1()
                                .border_color(t.border)
                                .bg(t.raised)
                                .text_size(10.5)
                                .text_color(revCopied ? t.ansi2 : t.muted)
                                .hover((s) => s.bg(t.hover).text_color(revCopied ? t.ansi2 : t.foreground))
                                .cursor_pointer()
                                .tooltip("Copy formatted AI review prompt")
                                .on_click((_e, cx) => this.copyAiReview(rev, cx))
                                .child(
                                  svg(
                                    revCopied
                                      ? "mods/partial-github-pr/check.svg"
                                      : "mods/partial-github-pr/copy.svg"
                                  ).size(10)
                                )
                                .child(revCopied ? "Copied" : "Copy")
                            )
                        );
                    })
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
    const commentedPaths = new Set((this.review?.comments ?? []).map((c) => c.file));
    const commentedFilesCount = allFiles.filter((f) => commentedPaths.has(f.path)).length;
    const files = this.filteredFilesForView(allFiles);
    const isFiltered = Boolean(this.extFilter || this.filterQuery.trim() || this.commentedOnly);
    const allHiddenByIgnore = rawFiles.length > 0 && allFiles.length === 0 && this.hideIgnored;
    const hideIgnoredTooltip = this.hideIgnored
      ? ignoredCount > 0
        ? `Hiding ${ignoredCount} gitignored file${ignoredCount === 1 ? "" : "s"} — click to show`
        : "Hiding files matched by .gitignore (none in this diff) — click to show"
      : ignoredCount > 0
      ? `Showing ${ignoredCount} gitignored file${ignoredCount === 1 ? "" : "s"} — click to hide`
      : "Showing files matched by .gitignore — click to hide";
    const currentFile = files.find((f) => f.path === this.selectedFile) ?? null;
    const isMdFile = Boolean(currentFile && isMarkdownFile(currentFile.path));
    const showMdPreview = isMdFile && this.mdViewMode === "preview";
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
            .when(chips.length > 1 || commentedFilesCount > 0, (bar) =>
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
                      .border_color(!this.extFilter && !this.commentedOnly ? t.accent : t.border)
                      .bg(!this.extFilter && !this.commentedOnly ? alpha(t.accent, "20") : t.raised)
                      .text_size(10.5)
                      .when(!this.extFilter && !this.commentedOnly, (c) => c.font_semibold().text_color(t.foreground))
                      .when(Boolean(this.extFilter || this.commentedOnly), (c) =>
                        c.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                      )
                      .cursor_pointer()
                      .on_mouse_down("left", stop)
                      .on_click((_e, cx) => {
                        this.extFilter = null;
                        this.commentedOnly = false;
                        this.ensureSelectedInFiltered(cx);
                        cx.notify();
                      })
                      .child("All")
                      .child(div().text_size(9.5).text_color(t.dim).child(String(allFiles.length)))
                  )
                  .when(commentedFilesCount > 0, (row) =>
                    row.child(
                      h_flex()
                        .id("pr-filter-commented")
                        .h(20)
                        .px(7)
                        .gap(4)
                        .items_center()
                        .rounded(10)
                        .border_1()
                        .border_color(this.commentedOnly ? t.accent : alpha(t.accent, "55"))
                        .bg(this.commentedOnly ? alpha(t.accent, "28") : alpha(t.accent, "12"))
                        .text_size(10.5)
                        .when(this.commentedOnly, (c) => c.font_semibold().text_color(t.foreground))
                        .when(!this.commentedOnly, (c) =>
                          c.text_color(t.accent).hover((s) => s.bg(alpha(t.accent, "22")))
                        )
                        .cursor_pointer()
                        .tooltip("Show only files with review comments")
                        .on_mouse_down("left", stop)
                        .on_click((_e, cx) => this.toggleCommentedOnly(cx))
                        .child("Commented")
                        .child(
                          div()
                            .text_size(9.5)
                            .font_semibold()
                            .text_color(t.accent)
                            .child(String(commentedFilesCount))
                        )
                    )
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
            .when(isMdFile, (bar) =>
              bar.child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .child(
                    h_flex()
                      .id("pr-md-mode-diff")
                      .h(20)
                      .px(6)
                      .items_center()
                      .rounded_l(5)
                      .border_1()
                      .border_color(!showMdPreview ? t.accent : t.border)
                      .bg(!showMdPreview ? alpha(t.accent, "22") : t.background)
                      .text_size(10.5)
                      .when(!showMdPreview, (btn) => btn.font_semibold().text_color(t.foreground))
                      .when(showMdPreview, (btn) =>
                        btn.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                      )
                      .cursor_pointer()
                      .tooltip("View raw unified diff (click any line to comment)")
                      .on_mouse_down("left", stop)
                      .on_click((_e, cx) => this.setMdViewMode("diff", cx))
                      .child("Diff")
                  )
                  .child(
                    h_flex()
                      .id("pr-md-mode-preview")
                      .h(20)
                      .px(6)
                      .gap(3)
                      .items_center()
                      .rounded_r(5)
                      .border_y(1)
                      .border_r(1)
                      .border_color(showMdPreview ? t.accent : t.border)
                      .bg(showMdPreview ? alpha(t.accent, "22") : t.background)
                      .text_size(10.5)
                      .when(showMdPreview, (btn) => btn.font_semibold().text_color(t.foreground))
                      .when(!showMdPreview, (btn) =>
                        btn.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                      )
                      .cursor_pointer()
                      .tooltip("Preview rendered Markdown")
                      .on_mouse_down("left", stop)
                      .on_click((_e, cx) => this.setMdViewMode("preview", cx))
                      .child(
                        svg("mods/partial-github-pr/eye.svg")
                          .size(10.5)
                          .text_color(showMdPreview ? t.accent : t.muted)
                      )
                      .child("Preview")
                  )
              )
            )
            .when(!isMdFile, (bar) =>
              bar.child(div().flex_none().text_size(10.5).text_color(t.dim).child("Click line to comment"))
            )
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
      // Interactive Diff View or Rendered Markdown Preview
      .child(
        showMdPreview && currentFile
          ? this.renderMarkdownPreview(t, currentFile, activeFileComments, monoFont, codeSize, stop)
          : div()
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
                        this.renderInlineComposer(
                          t,
                          row.newLine != null ? `L${row.newLine}` : `old L${row.oldLine}`,
                          stop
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

  renderInlineComposer(t, lineLabel, stop, framed = false) {
    return v_flex()
      .px(10)
      .py(8)
      .gap(6)
      .bg(t.surface)
      .when(framed, (el) => el.rounded(7).border_1())
      .when(!framed, (el) => el.border_y(1))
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
              .child(`Comment on ${lineLabel}`)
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
      );
  }

  renderMarkdownInline(inline, t, monoFont, stop, { size = 12.5, color = null, bold = false, keyPrefix = "in" } = {}) {
    const baseColor = color ?? t.foreground;
    if (!inline) {
      return div().w_full().min_w(0).text_size(size).text_color(baseColor).child("");
    }
    if (inline.plainOnly) {
      return div()
        .w_full()
        .min_w(0)
        .text_size(size)
        .text_color(baseColor)
        .when(bold, (el) => el.font_semibold())
        .child(inline.plainText);
    }

    return h_flex()
      .w_full()
      .min_w(0)
      .flex_wrap()
      .items_center()
      .children(
        inline.segments.map((seg, idx) => {
          const isLong = typeof seg.text === "string" && seg.text.length > 38;

          if (seg.kind === "code") {
            const label = seg.text || " ";
            return div()
              .px(4)
              .rounded(4)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .font_family(monoFont)
              .text_size(Math.max(10.5, size - 1))
              .text_color(t.ansi6)
              .when(!isLong, (el) => el.flex_none())
              .when(isLong, (el) => el.min_w(0).max_w(300).truncate().tooltip(label))
              .child(label);
          }

          if (seg.kind === "link") {
            const href = seg.href || "";
            return div()
              .id(`md-link-${keyPrefix}-${idx}`)
              .text_size(size)
              .text_color(t.accent)
              .when(bold, (el) => el.font_semibold())
              .cursor_pointer()
              .hover((s) => s.underline())
              .when(Boolean(href), (el) => el.tooltip(href))
              .when(!isLong, (el) => el.flex_none())
              .when(isLong, (el) => el.min_w(0).max_w(300).truncate())
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                cx.stop_propagation();
                if (!href) return;
                cx.write_to_clipboard(href);
                this.notice = `Copied link: ${href}`;
                this.noticeLevel = "info";
                cx.notify();
              })
              .child(seg.text);
          }

          if (seg.kind === "image") {
            const altText = seg.alt || seg.src || "image";
            return h_flex()
              .px(5)
              .py(1)
              .gap(4)
              .flex_none()
              .items_center()
              .rounded(4)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(Math.max(10.5, size - 1))
              .text_color(t.muted)
              .when(Boolean(seg.src), (el) => el.tooltip(seg.src))
              .child(svg("mods/partial-github-pr/eye.svg").size(10).text_color(t.accent))
              .child(altText.length > 36 ? `${altText.slice(0, 35)}…` : altText);
          }

          if (seg.kind === "bold") {
            return div()
              .text_size(size)
              .font_semibold()
              .text_color(t.foreground)
              .when(!isLong, (el) => el.flex_none())
              .when(isLong, (el) => el.min_w(0).max_w(300).truncate().tooltip(seg.text))
              .child(seg.text);
          }

          if (seg.kind === "bold_italic") {
            return div()
              .text_size(size)
              .font_semibold()
              .text_color(t.accent)
              .when(!isLong, (el) => el.flex_none())
              .when(isLong, (el) => el.min_w(0).max_w(300).truncate().tooltip(seg.text))
              .child(seg.text);
          }

          if (seg.kind === "italic") {
            return div()
              .text_size(size)
              .text_color(t.muted)
              .when(bold, (el) => el.font_semibold())
              .when(!isLong, (el) => el.flex_none())
              .when(isLong, (el) => el.min_w(0).max_w(300).truncate().tooltip(seg.text))
              .child(seg.text);
          }

          if (seg.kind === "strike") {
            return div()
              .text_size(size)
              .text_color(t.dim)
              .opacity(0.6)
              .when(!isLong, (el) => el.flex_none())
              .when(isLong, (el) => el.min_w(0).max_w(300).truncate().tooltip(seg.text))
              .child(seg.text);
          }

          return div()
            .text_size(size)
            .text_color(baseColor)
            .when(bold, (el) => el.font_semibold())
            .when(!isLong, (el) => el.flex_none())
            .when(isLong, (el) => el.min_w(0).max_w(300).truncate().tooltip(seg.text))
            .child(seg.text);
        })
      );
  }

  renderMarkdownBlockBody(block, t, monoFont, codeSize, stop) {
    if (block.type === "frontmatter") {
      return v_flex()
        .w_full()
        .rounded(7)
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .px(10)
        .py(7)
        .gap(4)
        .children(
          block.entries.map((entry) =>
            h_flex()
              .w_full()
              .gap(8)
              .items_start()
              .child(
                div()
                  .min_w(72)
                  .flex_none()
                  .text_size(11)
                  .font_medium()
                  .text_color(t.dim)
                  .child(entry.key)
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .text_size(11.5)
                  .text_color(t.foreground)
                  .child(entry.value)
              )
          )
        );
    }

    if (block.type === "heading") {
      const headingSize =
        block.level === 1
          ? 17.5
          : block.level === 2
          ? 15
          : block.level === 3
          ? 13.5
          : block.level === 4
          ? 12.5
          : 12;
      const headingColor =
        block.level <= 4 ? t.foreground : block.level === 5 ? t.muted : t.dim;
      return div()
        .w_full()
        .when(block.level <= 2, (el) =>
          el.mt(4).pb(4).border_b(1).border_color(block.level === 1 ? t.border : alpha(t.border, "99"))
        )
        .when(block.level === 3, (el) => el.mt(3))
        .when(block.level >= 4, (el) => el.mt(2))
        .child(
          this.renderMarkdownInline(block.inline, t, monoFont, stop, {
            size: headingSize,
            color: headingColor,
            bold: true,
            keyPrefix: block.id,
          })
        );
    }

    if (block.type === "hr") {
      return div()
        .w_full()
        .py(4)
        .child(div().w_full().h(1).bg(t.border));
    }

    if (block.type === "image") {
      return h_flex()
        .w_full()
        .px(10)
        .py(8)
        .gap(8)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .when(Boolean(block.src), (el) => el.tooltip(block.src))
        .child(svg("mods/partial-github-pr/eye.svg").size(13).flex_none().text_color(t.accent))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(2)
            .child(div().truncate().text_size(11.5).font_medium().text_color(t.foreground).child(block.alt))
            .child(
              div()
                .truncate()
                .font_family(monoFont)
                .text_size(10.5)
                .text_color(t.dim)
                .child(block.src)
            )
        );
    }

    if (block.type === "code") {
      const copied = this.copiedBlockId === block.id;
      return v_flex()
        .w_full()
        .rounded(7)
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .overflow_hidden()
        .child(
          h_flex()
            .h(26)
            .px(9)
            .gap(6)
            .items_center()
            .bg(t.raised)
            .border_b(1)
            .border_color(t.border)
            .child(
              div()
                .text_size(10.5)
                .font_medium()
                .text_color(t.muted)
                .child(block.langLabel || "Code")
            )
            .child(
              div()
                .text_size(10)
                .text_color(t.dim)
                .child(`${block.lines.length}${block.truncated ? "+" : ""} line${block.lines.length === 1 ? "" : "s"}`)
            )
            .child(div().flex_1())
            .child(
              h_flex()
                .id(`pr-md-copy-${block.id}`)
                .h(19)
                .px(6)
                .gap(4)
                .items_center()
                .rounded(4)
                .text_size(10)
                .text_color(copied ? t.ansi2 : t.muted)
                .hover((s) => s.bg(t.hover).text_color(copied ? t.ansi2 : t.foreground))
                .cursor_pointer()
                .tooltip("Copy code block")
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.copyCodeBlock(block.id, block.code, cx);
                })
                .child(
                  svg(copied ? "mods/partial-github-pr/check.svg" : "mods/partial-github-pr/copy.svg")
                    .size(10)
                )
                .child(copied ? "Copied" : "Copy")
            )
        )
        .child(
          div()
            .w_full()
            .overflow_x_scroll()
            .child(
              v_flex()
                .py(7)
                .px(9)
                .gap(1)
                .children(
                  block.lines.map((cl) => {
                    const tokens = cl.tokens?.length ? cl.tokens : [{ kind: "plain", text: cl.text || " " }];
                    return h_flex()
                      .min_h(17)
                      .items_center()
                      .font_family(monoFont)
                      .text_size(codeSize)
                      .when(cl.changed, (row) => row.bg(alpha(t.ansi2, "16")).rounded(3).px(3))
                      .children(
                        tokens.map((tok) =>
                          div()
                            .flex_none()
                            .text_color(tokenColor(tok.kind, t))
                            .child(tok.text)
                        )
                      );
                  })
                )
                .when(block.truncated, (el) =>
                  el.child(
                    div()
                      .pt(4)
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child("… code block truncated (switch to Diff to inspect full source)")
                  )
                )
            )
        );
    }

    if (block.type === "blockquote") {
      const alertColors = {
        NOTE: t.ansi4,
        TIP: t.ansi2,
        IMPORTANT: t.ansi5,
        WARNING: t.blocked,
        CAUTION: t.ansi1,
      };
      const barColor = block.alert ? alertColors[block.alert] ?? t.accent : t.muted;
      return div()
        .relative()
        .w_full()
        .pl(12)
        .pr(9)
        .py(7)
        .rounded(6)
        .bg(block.alert ? alpha(barColor, "14") : t.surface)
        .child(div().absolute().top(0).bottom(0).left(0).w(3).rounded(2).bg(barColor))
        .child(
          v_flex()
            .w_full()
            .gap(5)
            .when(Boolean(block.alert), (el) =>
              el.child(
                div()
                  .text_size(11)
                  .font_semibold()
                  .text_color(barColor)
                  .child(block.alert)
              )
            )
            .children(
              block.blocks.map((child) =>
                this.renderMarkdownBlockBody(child, t, monoFont, codeSize, stop)
              )
            )
        );
    }

    if (block.type === "list") {
      return v_flex()
        .w_full()
        .gap(4)
        .children(
          block.items.map((item, idx) =>
            h_flex()
              .w_full()
              .items_start()
              .gap(6)
              .pl(item.indent * 16)
              .when(item.changed, (row) => row.bg(alpha(t.ansi2, "10")).rounded(4).px(4).py(1))
              .when(item.checked !== null, (row) =>
                row.child(
                  div()
                    .mt(2)
                    .size(14)
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(3)
                    .border_1()
                    .border_color(item.checked ? t.ansi2 : t.border)
                    .when(item.checked, (box) => box.bg(alpha(t.ansi2, "24")).text_color(t.ansi2))
                    .when(item.checked, (box) => box.child(svg("mods/partial-github-pr/check.svg").size(9)))
                )
              )
              .when(item.checked === null && item.ordered, (row) =>
                row.child(
                  div()
                    .min_w(18)
                    .flex_none()
                    .text_right()
                    .text_size(12)
                    .text_color(t.dim)
                    .child(item.marker)
                )
              )
              .when(item.checked === null && !item.ordered, (row) =>
                row.child(
                  div()
                    .w(12)
                    .flex_none()
                    .pt(6)
                    .flex()
                    .justify_center()
                    .child(
                      div()
                        .size(item.indent === 0 ? 5 : 4)
                        .rounded(3)
                        .bg(item.indent === 0 ? t.muted : t.dim)
                    )
                )
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .child(
                    this.renderMarkdownInline(item.inline, t, monoFont, stop, {
                      size: 12.5,
                      color: item.checked ? t.muted : t.foreground,
                      keyPrefix: `${block.id}-li-${idx}`,
                    })
                  )
              )
          )
        );
    }

    if (block.type === "table") {
      return div()
        .w_full()
        .rounded(7)
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .overflow_x_scroll()
        .child(
          v_flex()
            .w_full()
            .child(
              h_flex()
                .w_full()
                .bg(t.raised)
                .border_b(1)
                .border_color(t.border)
                .children(
                  block.headers.map((hdr, cIdx) => {
                    const align = block.alignments[cIdx] || "left";
                    return div()
                      .flex_1()
                      .min_w(72)
                      .px(8)
                      .py(5)
                      .when(cIdx < block.headers.length - 1, (el) => el.border_r(1).border_color(alpha(t.border, "77")))
                      .when(align === "center", (el) => el.text_center())
                      .when(align === "right", (el) => el.text_right())
                      .child(
                        this.renderMarkdownInline(hdr.inline, t, monoFont, stop, {
                          size: 11.5,
                          color: t.foreground,
                          bold: true,
                          keyPrefix: `${block.id}-th-${cIdx}`,
                        })
                      );
                  })
                )
            )
            .children(
              block.rows.map((row, rIdx) =>
                h_flex()
                  .w_full()
                  .when(rIdx < block.rows.length - 1, (el) => el.border_b(1).border_color(alpha(t.border, "66")))
                  .when(row.changed, (el) => el.bg(alpha(t.ansi2, "14")))
                  .when(!row.changed && rIdx % 2 === 1, (el) => el.bg(t.background))
                  .children(
                    row.cells.map((cell, cIdx) => {
                      const align = block.alignments[cIdx] || "left";
                      return div()
                        .flex_1()
                        .min_w(72)
                        .px(8)
                        .py(5)
                        .when(cIdx < row.cells.length - 1, (el) => el.border_r(1).border_color(alpha(t.border, "55")))
                        .when(align === "center", (el) => el.text_center())
                        .when(align === "right", (el) => el.text_right())
                        .child(
                          this.renderMarkdownInline(cell.inline, t, monoFont, stop, {
                            size: 11.5,
                            color: t.foreground,
                            keyPrefix: `${block.id}-td-${rIdx}-${cIdx}`,
                          })
                        );
                    })
                  )
              )
            )
        );
    }

    // Paragraph (default)
    return this.renderMarkdownInline(block.inline, t, monoFont, stop, {
      size: 12.5,
      color: t.foreground,
      keyPrefix: block.id,
    });
  }

  renderMarkdownPreview(t, currentFile, activeFileComments, monoFont, codeSize, stop) {
    const doc = this.mdDoc && this.mdDoc.file === currentFile.path ? this.mdDoc : null;
    const allBlocks = doc?.blocks ?? [];
    const visibleBlocks = allBlocks.slice(0, this.mdBlockLimit);
    const hasMoreBlocks = allBlocks.length > this.mdBlockLimit;
    const deleted = Boolean(doc?.deleted);

    // Match each comment to the first visible Markdown block whose source line range contains it
    const blockCommentsMap = new Map();
    const matchedIds = new Set();
    if (!deleted && activeFileComments.length > 0) {
      for (const c of activeFileComments) {
        if (c.kind === "-" || c.line == null) continue;
        const targetBlock = visibleBlocks.find((b) => c.line >= b.startLine && c.line <= b.endLine);
        if (targetBlock) {
          matchedIds.add(c.id);
          const list = blockCommentsMap.get(targetBlock.id) ?? [];
          list.push(c);
          blockCommentsMap.set(targetBlock.id, list);
        }
      }
    }
    const unmatchedComments = activeFileComments.filter((c) => !matchedIds.has(c.id));

    return div()
      .flex_1()
      .min_h(0)
      .relative()
      .child(
        v_flex()
          .id("pr-md-scroll")
          .absolute()
          .inset_0()
          .overflow_y_scroll()
          .px(14)
          .py(12)
          .gap(10)
          .when(this.diffLoading && !doc, (el) =>
            el.child(div().text_size(11.5).text_color(t.dim).child("Loading Markdown preview…"))
          )
          .when(Boolean(doc?.error), (el) =>
            el.child(
              div()
                .rounded(7)
                .border_1()
                .border_color(t.border)
                .bg(t.surface)
                .p(10)
                .text_size(11.5)
                .text_color(t.dim)
                .child(doc.error)
            )
          )
          .when(Boolean(doc && !doc.error && deleted), (el) =>
            el.child(
              h_flex()
                .px(9)
                .py(6)
                .gap(6)
                .items_center()
                .rounded(6)
                .bg(alpha(t.ansi1, "18"))
                .border_1()
                .border_color(alpha(t.ansi1, "44"))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .text_size(11)
                    .text_color(t.ansi1)
                    .child("Deleted in this branch — previewing base version")
                )
            )
          )
          .when(Boolean(doc && !doc.error && doc.truncated), (el) =>
            el.child(
              h_flex()
                .px(9)
                .py(6)
                .gap(6)
                .items_center()
                .rounded(6)
                .bg(alpha(t.blocked, "16"))
                .border_1()
                .border_color(alpha(t.blocked, "44"))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .text_size(11)
                    .text_color(t.blocked)
                    .child("Large Markdown file — preview truncated. Switch to Diff for raw hunks.")
                )
            )
          )
          .when(Boolean(doc && !doc.error && !deleted && doc.changedCount > 0), (el) =>
            el.child(
              h_flex()
                .px(8)
                .py(5)
                .gap(7)
                .items_center()
                .rounded(6)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .child(div().w(3).h(12).rounded(2).flex_none().bg(t.ansi2))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(10.5)
                    .text_color(t.muted)
                    .child(
                      `${doc.changedCount} changed section${doc.changedCount === 1 ? "" : "s"} highlighted`
                    )
                )
                .child(
                  div()
                    .id("pr-md-banner-diff")
                    .px(6)
                    .py(1)
                    .rounded(4)
                    .text_size(10.5)
                    .font_medium()
                    .text_color(t.accent)
                    .hover((s) => s.bg(t.hover))
                    .cursor_pointer()
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => this.setMdViewMode("diff", cx))
                    .child("View diff")
                )
            )
          )
          .when(!this.diffLoading && unmatchedComments.length > 0, (el) =>
            el.child(
              v_flex()
                .p(8)
                .gap(6)
                .rounded(7)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .child(
                  div()
                    .text_size(10.5)
                    .font_semibold()
                    .text_color(t.muted)
                    .child(`File comments (${unmatchedComments.length})`)
                )
                .children(unmatchedComments.map((c) => this.renderCommentCard(c, t, true)))
            )
          )
          .when(Boolean(doc && !doc.error && allBlocks.length === 0), (el) =>
            el.child(div().text_size(11.5).text_color(t.dim).child("Empty Markdown file."))
          )
          .children(
            visibleBlocks.map((block) => {
              const rowId = `md-${block.id}`;
              const isDraftOpen =
                Boolean(this.draftLine) &&
                this.draftLine.file === currentFile.path &&
                this.draftLine.rowId === rowId;
              const blockComments = blockCommentsMap.get(block.id) ?? [];
              const showChangedBar = block.changed && !deleted;
              const canComment = !deleted && block.type !== "hr";

              const blockContent = h_flex()
                .w_full()
                .items_start()
                .gap(6)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .child(this.renderMarkdownBlockBody(block, t, monoFont, codeSize, stop))
                )
                .when(canComment, (row) =>
                  row.child(
                    div()
                      .id(`pr-md-comment-${block.id}`)
                      .size(20)
                      .flex_none()
                      .flex()
                      .items_center()
                      .justify_center()
                      .rounded(4)
                      .text_color(isDraftOpen || blockComments.length > 0 ? t.accent : t.dim)
                      .opacity(isDraftOpen || blockComments.length > 0 ? 1 : showChangedBar ? 0.65 : 0.35)
                      .hover((s) => s.opacity(1).bg(t.hover).text_color(t.accent))
                      .cursor_pointer()
                      .tooltip(`Comment on L${block.startLine}`)
                      .on_mouse_down("left", stop)
                      .on_click((_e, cx) =>
                        this.openDraftForRow(
                          currentFile.path,
                          {
                            id: rowId,
                            newLine: block.startLine,
                            oldLine: null,
                            kind: block.changed ? "+" : " ",
                            text: block.snippet || "",
                          },
                          cx
                        )
                      )
                      .child(svg("mods/partial-github-pr/comment.svg").size(11))
                  )
                );

              return v_flex()
                .w_full()
                .flex_none()
                .gap(6)
                .child(
                  div()
                    .relative()
                    .w_full()
                    .when(showChangedBar, (el) => el.pl(9))
                    .when(showChangedBar, (el) =>
                      el.child(
                        div()
                          .absolute()
                          .top(2)
                          .bottom(2)
                          .left(0)
                          .w(2)
                          .rounded(1)
                          .bg(t.ansi2)
                      )
                    )
                    .child(blockContent)
                )
                .when(blockComments.length > 0, (wrap) =>
                  wrap.child(
                    v_flex()
                      .p(6)
                      .gap(6)
                      .rounded(7)
                      .bg(t.background)
                      .border_1()
                      .border_color(t.border)
                      .children(blockComments.map((c) => this.renderCommentCard(c, t, true)))
                  )
                )
                .when(isDraftOpen, (wrap) =>
                  wrap.child(this.renderInlineComposer(t, `L${block.startLine}`, stop, true))
                );
            })
          )
          .when(hasMoreBlocks, (el) =>
            el.child(
              h_flex()
                .py(6)
                .justify_center()
                .child(
                  h_flex()
                    .id("pr-load-more-md")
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
                      this.mdBlockLimit += 120;
                      cx.notify();
                    })
                    .child(`Show more content (${allBlocks.length - this.mdBlockLimit} sections remaining)`)
                )
            )
          )
      )
      .child(Scrollbar.vertical("pr-md-scroll").absolute().inset_0());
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
              .when(!this.sending, (btn) => btn.hover((s) => s.bg(t.hover)).cursor_pointer())
              .when(this.sending && this.sendingAction !== "submit", (btn) => btn.opacity(0.5))
              .tooltip("Send review note and queued inline comments to the agent")
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.submitReview("submit", cx))
              .child(
                this.sending && this.sendingAction === "submit"
                  ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.accent).spin(900)
                  : svg("mods/partial-github-pr/comment.svg").size(12).text_color(t.muted)
              )
              .child(
                this.sending && this.sendingAction === "submit"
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
              .when(!this.sending, (btn) => btn.hover((s) => s.opacity(0.9)).cursor_pointer())
              .when(this.sending && this.sendingAction !== "create_pr", (btn) => btn.opacity(0.5))
              .tooltip(
                pendingCount > 0
                  ? `${createPrHint} (queued review comments are only sent via Submit)`
                  : createPrHint
              )
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.submitReview("create_pr", cx))
              .child(
                this.sending && this.sendingAction === "create_pr"
                  ? svg("mods/workspace-chrome/spinner.svg").size(12).spin(900)
                  : svg("mods/partial-github-pr/pr.svg").size(12)
              )
              .child(this.sending && this.sendingAction === "create_pr" ? "Sending…" : "Create PR")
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
          } else if (this.aiTimeoutTyping) {
            this.aiTimeoutInput.blur();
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
      .child(this.renderHeader(t, target, stop))
      .child(this.renderAgentStrip(t, target, targets, stop))
      .child(this.renderTabs(t, stop))
      .map((el) => {
        const banner = this.renderAiReviewBanner(t, target, stop);
        return banner ? el.child(banner) : el;
      })
      .child(
        this.tab === "conversation"
          ? this.renderConversationTab(t, target, stop)
          : this.renderFilesTab(t, stop)
      )
      .child(this.renderFooter(t, target, stop));
  }
}
