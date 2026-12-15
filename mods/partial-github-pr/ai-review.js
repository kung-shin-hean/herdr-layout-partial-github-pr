import { exec, readTextFile, window as herdrWindow } from "herdr";
import { loadFileDiff } from "./git.js";
import { DEFAULT_AI_TIMEOUT_MINUTES, sanitizeAiTimeoutMinutes } from "./state.js";

const MAX_DIFF_CHARS = 48000;
const MAX_INSTRUCTION_CHARS = 12000;
const MAX_INLINE_FILES = 60;
const HERDR_EXEC_MAX_TIMEOUT_MS = 600_000; // 10 minutes (Herdr exec hard cap)
const DETACHED_POLL_INTERVAL_MS = 1500;
const DETACHED_LIVENESS_EVERY_TICKS = 7; // ~10.5s

const DETACHED_LAUNCH_SCRIPT = `
base="\${TMPDIR:-/tmp}"
base="\${base%/}"
dir=$(mktemp -d "\${base}/herdr-agy-review.XXXXXX") || exit 1
(
  trap '' HUP
  "$@" </dev/null >"$dir/stdout" 2>"$dir/stderr" &
  child=$!
  printf '%s\\n' "$child" >"$dir/pid.tmp" && mv "$dir/pid.tmp" "$dir/pid"
  wait "$child"
  rc=$?
  printf '%s\\n' "$rc" >"$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"
) </dev/null >/dev/null 2>&1 &
wrapper=$!
printf '%s\\n%s\\n' "$wrapper" "$dir"
`;

const DETACHED_KILL_SCRIPT = `
dir="$1"
wrapper="$2"
child=""
if [ -f "$dir/pid" ]; then
  child=$(cat "$dir/pid" 2>/dev/null || true)
fi
if [ -n "$child" ]; then
  pkill -TERM -P "$child" 2>/dev/null || true
  kill -TERM "$child" 2>/dev/null || true
fi
if [ -n "$wrapper" ]; then
  kill -TERM "$wrapper" 2>/dev/null || true
fi
sleep 0.15 2>/dev/null || true
if [ -n "$child" ]; then
  pkill -KILL -P "$child" 2>/dev/null || true
  kill -KILL "$child" 2>/dev/null || true
fi
if [ -n "$wrapper" ]; then
  kill -KILL "$wrapper" 2>/dev/null || true
fi
rm -rf "$dir" 2>/dev/null || true
`;

const DETACHED_READ_AND_CLEANUP_SCRIPT = `
dir="$1"
cat "$dir/stdout" 2>/dev/null || true
cat "$dir/stderr" >&2 2>/dev/null || true
rm -rf "$dir" 2>/dev/null || true
`;

const DETACHED_LIVENESS_SCRIPT = `
dir="$1"
wrapper="$2"
if [ -f "$dir/exit" ]; then
  echo done
elif kill -0 "$wrapper" 2>/dev/null; then
  echo alive
elif [ -f "$dir/pid" ] && kill -0 "$(cat "$dir/pid" 2>/dev/null)" 2>/dev/null; then
  echo alive
elif [ -f "$dir/exit" ]; then
  echo done
else
  echo dead
fi
`;

function makeCancelledError() {
  const err = new Error("AI review cancelled.");
  err.cancelled = true;
  return err;
}

export function createAiReviewController() {
  const listeners = [];
  const controller = {
    cancelled: false,
    onCancel(fn) {
      if (typeof fn !== "function") return;
      if (controller.cancelled) {
        try {
          fn();
        } catch {}
        return;
      }
      listeners.push(fn);
    },
    async cancel() {
      if (controller.cancelled) return;
      controller.cancelled = true;
      const pending = [];
      while (listeners.length > 0) {
        const fn = listeners.pop();
        try {
          const res = fn();
          if (res && typeof res.then === "function") pending.push(res);
        } catch {}
      }
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }
    },
  };
  return controller;
}

// ---- Detached runs ----
// The review CLI runs detached from Herdr's exec (which caps at 10 minutes and dies with
// the view). Its folder holds pid, exit, stdout and stderr, so whichever copy of the panel
// is alive later can poll it, read it, or kill it by folder and pid alone.

export async function startDetachedRun({ command, args, cwd, on }) {
  const launch = await exec("/bin/sh", ["-c", DETACHED_LAUNCH_SCRIPT, "_", command, ...args], {
    cwd,
    on,
    timeout: 15_000,
  });
  if (launch.code !== 0) {
    const detail = (launch.stderr || launch.stdout || `Failed to start ${command} (exit ${launch.code})`).trim();
    throw new Error(detail.slice(0, 260));
  }
  const lines = (launch.stdout || "").trim().split("\n").map((s) => s.trim()).filter(Boolean);
  const wrapperPid = lines[0] || "";
  const runDir = lines[1] || "";
  if (!/^\d+$/.test(wrapperPid) || !runDir) {
    throw new Error(`Could not start the background ${command} review.`);
  }
  return { runDir, wrapperPid };
}

/** "running" | "done" (exit file written) | "dead" (process gone without an exit file). */
export async function pollDetachedRun({ runDir, wrapperPid, on, checkLiveness = false }) {
  const exitText = await readTextFile(`${runDir}/exit`, { on }).catch(() => null);
  if (exitText !== null && exitText.trim() !== "") {
    const exitCode = Number.parseInt(exitText.trim(), 10);
    return { state: "done", code: Number.isFinite(exitCode) ? exitCode : 1 };
  }
  if (!checkLiveness) return { state: "running" };
  const liveRes = await exec("/bin/sh", ["-c", DETACHED_LIVENESS_SCRIPT, "_", runDir, String(wrapperPid)], {
    on,
    timeout: 10_000,
  }).catch(() => null);
  const state = (liveRes?.stdout || "").trim();
  if (state === "dead") return { state: "dead" };
  return { state: "running" };
}

/** Reads stdout/stderr and removes the run folder. */
export async function readDetachedRunOutput({ runDir, on }) {
  const outRes = await exec("/bin/sh", ["-c", DETACHED_READ_AND_CLEANUP_SCRIPT, "_", runDir], {
    on,
    timeout: 15_000,
  }).catch(() => null);
  return { stdout: outRes?.stdout || "", stderr: outRes?.stderr || "" };
}

export async function killDetachedRun({ runDir, wrapperPid, on }) {
  if (!runDir) return;
  await exec("/bin/sh", ["-c", DETACHED_KILL_SCRIPT, "_", runDir, String(wrapperPid || "")], {
    on,
    timeout: 10_000,
  }).catch(() => null);
}

async function runDetachedToCompletion({ command, args, cwd, on, timeoutMinutes, sleep, controller }) {
  if (controller?.cancelled) throw makeCancelledError();
  const { runDir, wrapperPid } = await startDetachedRun({ command, args, cwd, on });

  let cleanedUp = false;
  let cleanupPromise = null;
  const killAndCleanup = () => {
    if (cleanedUp) return cleanupPromise || Promise.resolve();
    cleanedUp = true;
    cleanupPromise = killDetachedRun({ runDir, wrapperPid, on });
    return cleanupPromise;
  };
  controller?.onCancel(killAndCleanup);
  if (controller?.cancelled) {
    await killAndCleanup();
    throw makeCancelledError();
  }

  const timeoutMs = timeoutMinutes > 0 ? timeoutMinutes * 60_000 : 0;
  const startedAt = Date.now();
  for (let tick = 0; ; tick++) {
    if (controller?.cancelled) {
      await killAndCleanup();
      throw makeCancelledError();
    }
    const poll = await pollDetachedRun({
      runDir,
      wrapperPid,
      on,
      checkLiveness: tick > 0 && tick % DETACHED_LIVENESS_EVERY_TICKS === 0,
    });
    if (poll.state === "done") {
      cleanedUp = true;
      const out = await readDetachedRunOutput({ runDir, on });
      return { code: poll.code, ...out };
    }
    if (poll.state === "dead") {
      cleanedUp = true;
      const out = await readDetachedRunOutput({ runDir, on });
      throw new Error(deadRunMessage(command, out.stderr));
    }
    if (timeoutMs > 0 && Date.now() - startedAt >= timeoutMs) {
      await killAndCleanup();
      throw new Error(timeoutMessage(command, timeoutMinutes));
    }
    await sleep(DETACHED_POLL_INTERVAL_MS);
  }
}

export function deadRunMessage(command, stderr) {
  const tail = String(stderr || "").trim();
  return tail
    ? `${command} review stopped unexpectedly: ${tail.split("\n").slice(-2).join(" · ").slice(0, 220)}`
    : `${command} review process exited unexpectedly before producing output.`;
}

export function timeoutMessage(command, timeoutMinutes) {
  return `${command} review timed out after ${timeoutMinutes}m. Increase Timeout in the AI Review settings (or set No limit) if needed.`;
}

export const DETACHED_POLL_MS = DETACHED_POLL_INTERVAL_MS;
export const DETACHED_LIVENESS_TICKS = DETACHED_LIVENESS_EVERY_TICKS;

export const FALLBACK_AGY_MODELS = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
  { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
  { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
];

function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

export function parseAgyModelsOutput(stdout) {
  const cleaned = stripAnsi(stdout);
  const models = [];
  const seen = new Set();
  for (const rawLine of cleaned.split("\n")) {
    // Spinner lines use \r before printing the real first model line
    const line = rawLine.split("\r").pop()?.trim() || "";
    if (!line) continue;
    const match = /^([a-z0-9][a-z0-9._-]*)\s{2,}(.+)$/i.exec(line);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

function shortModelLabel(displayName, key) {
  const clean = (displayName || key || "").trim();
  const geminiMatch = /^Gemini\s+[\d.]+\s+(.+)$/i.exec(clean);
  if (geminiMatch) return geminiMatch[1].trim();
  const claudeMatch = /^Claude\s+(.+)$/i.exec(clean);
  if (claudeMatch) return claudeMatch[1].trim();
  const orchMatch = /^Orchestrator\s*\((.+)\)$/i.exec(clean);
  if (orchMatch) return `Orch (${orchMatch[1].trim()})`;
  return clean;
}

export function groupAgyModels(models) {
  const list = Array.isArray(models) && models.length ? models : FALLBACK_AGY_MODELS;
  const families = [];
  const byKey = new Map();

  for (const m of list) {
    if (!m?.id) continue;
    const effortMatch = /^(.+)-(none|low|medium|high|xhigh|max)$/i.exec(m.id);
    const key = effortMatch ? effortMatch[1] : m.id;
    const effortKey = effortMatch ? effortMatch[2].toLowerCase() : null;
    const baseDisplay = (m.label || m.id)
      .replace(/\s*\((None|Low|Medium|High|XHigh|Max)\)\s*$/i, "")
      .trim();

    let family = byKey.get(key);
    if (!family) {
      family = {
        key,
        displayName: baseDisplay || key,
        shortLabel: shortModelLabel(baseDisplay, key),
        efforts: effortKey ? {} : null,
        fixedId: effortKey ? null : m.id,
      };
      byKey.set(key, family);
      families.push(family);
    }

    if (effortKey) {
      if (!family.efforts) family.efforts = {};
      family.efforts[effortKey] = m.id;
    }
  }

  return families;
}

export function resolveAgySelection(modelValue, requestedEffort, models = FALLBACK_AGY_MODELS) {
  const families = groupAgyModels(models);
  const wantEffort = requestedEffort === "xhigh" ? "xhigh" : "high";
  const rawModel = typeof modelValue === "string" ? modelValue.trim() : "";

  if (!rawModel || rawModel.startsWith("-") || /\s/.test(rawModel)) {
    return {
      familyKey: "",
      modelArg: null,
      effortArg: wantEffort,
      supportsXHigh: true,
      shortLabel: "Default",
      displayName: "Default agy model",
      buttonLabel: `Review · ${wantEffort === "xhigh" ? "XHigh" : "High"}`,
      isCustom: false,
    };
  }

  // Exact family match (e.g. "gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator-neon")
  let family = families.find((f) => f.key === rawModel);

  // Or exact variant ID match (e.g. user typed/saved "gemini-4-neon-xhigh")
  if (!family) {
    family = families.find(
      (f) => f.fixedId === rawModel || (f.efforts && Object.values(f.efforts).includes(rawModel))
    );
    if (family && family.efforts) {
      const explicitSuffix = /^.+-(none|low|medium|high|xhigh|max)$/i.exec(rawModel)?.[1]?.toLowerCase();
      if (explicitSuffix && explicitSuffix !== "high" && explicitSuffix !== "xhigh") {
        // Respect explicit non-high/xhigh variant ID typed by user
        return {
          familyKey: family.key,
          modelArg: rawModel,
          effortArg: explicitSuffix,
          supportsXHigh: Boolean(family.efforts.xhigh),
          shortLabel: family.shortLabel,
          displayName: family.displayName,
          buttonLabel: `${family.shortLabel} · ${explicitSuffix}`,
          isCustom: true,
        };
      }
    }
  }

  if (family) {
    if (family.efforts) {
      const supportsXHigh = Boolean(family.efforts.xhigh);
      const effectiveEffort =
        wantEffort === "xhigh" && supportsXHigh
          ? "xhigh"
          : family.efforts.high
          ? "high"
          : Object.keys(family.efforts)[0] || wantEffort;
      const modelArg =
        family.efforts[effectiveEffort] ||
        family.efforts.high ||
        Object.values(family.efforts)[0];
      const effortText =
        effectiveEffort === "xhigh"
          ? "XHigh"
          : effectiveEffort.charAt(0).toUpperCase() + effectiveEffort.slice(1);
      return {
        familyKey: family.key,
        modelArg,
        effortArg: effectiveEffort,
        supportsXHigh,
        shortLabel: family.shortLabel,
        displayName: family.displayName,
        buttonLabel: `${family.shortLabel} · ${effortText}`,
        isCustom: false,
      };
    }

    return {
      familyKey: family.key,
      modelArg: family.fixedId || family.key,
      effortArg: wantEffort,
      supportsXHigh: true,
      shortLabel: family.shortLabel,
      displayName: family.displayName,
      buttonLabel: `${family.shortLabel} · ${wantEffort === "xhigh" ? "XHigh" : "High"}`,
      isCustom: false,
    };
  }

  // Arbitrary custom model string
  const compact = rawModel.length > 14 ? `${rawModel.slice(0, 13)}…` : rawModel;
  return {
    familyKey: "__custom__",
    modelArg: rawModel,
    effortArg: wantEffort,
    supportsXHigh: true,
    shortLabel: compact,
    displayName: rawModel,
    buttonLabel: `${compact} · ${wantEffort === "xhigh" ? "XHigh" : "High"}`,
    isCustom: true,
  };
}

// ---- Claude CLI reviewer ----
// Aliases always point at the latest model of each family; any full model id also works.
export const CLAUDE_MODELS = [
  { key: "fable", label: "Fable" },
  { key: "opus", label: "Opus" },
  { key: "sonnet", label: "Sonnet" },
  { key: "haiku", label: "Haiku" },
];

export function resolveClaudeSelection(modelValue, requestedEffort) {
  const effortArg = requestedEffort === "xhigh" ? "xhigh" : "high";
  const effortText = effortArg === "xhigh" ? "XHigh" : "High";
  const rawModel = typeof modelValue === "string" ? modelValue.trim() : "";
  const base = { provider: "claude", effortArg, supportsXHigh: true, isCustom: false };
  if (!rawModel || rawModel.startsWith("-") || /\s/.test(rawModel)) {
    return {
      ...base,
      familyKey: "",
      modelArg: null,
      shortLabel: "Claude",
      displayName: "Claude CLI default model",
      buttonLabel: `Claude · ${effortText}`,
    };
  }
  const known = CLAUDE_MODELS.find((m) => m.key === rawModel.toLowerCase());
  if (known) {
    return {
      ...base,
      familyKey: known.key,
      modelArg: known.key,
      shortLabel: known.label,
      displayName: `Claude ${known.label} (latest)`,
      buttonLabel: `${known.label} · ${effortText}`,
    };
  }
  const compact = rawModel.length > 14 ? `${rawModel.slice(0, 13)}…` : rawModel;
  return {
    ...base,
    familyKey: "__custom__",
    modelArg: rawModel,
    shortLabel: compact,
    displayName: rawModel,
    buttonLabel: `${compact} · ${effortText}`,
    isCustom: true,
  };
}

export function reviewerName(provider) {
  return provider === "claude" ? "Claude" : "agy";
}

/** The selection for the configured reviewer: { provider, modelArg, effortArg, buttonLabel, ... }. */
export function resolveReviewerSelection(config, agyModels = FALLBACK_AGY_MODELS) {
  const provider = config?.provider === "claude" ? "claude" : "agy";
  if (provider === "claude") return resolveClaudeSelection(config?.claudeModel || "", config?.effort);
  return { provider, ...resolveAgySelection(config?.model || "", config?.effort, agyModels) };
}

/** The headless CLI call for one review; the prompt goes in as an argument, never a shell string. */
export function buildReviewerCommand(provider, { prompt, effort, model }) {
  if (provider === "claude") {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      `--json-schema=${REVIEW_JSON_SCHEMA}`,
      "--permission-mode",
      "plan",
      "--no-session-persistence",
      "--effort",
      effort,
      // Read-only review: deny every tool that runs commands or changes files.
      "--disallowedTools=Bash,Edit,Write,MultiEdit,NotebookEdit",
    ];
    if (model) args.push("--model", model);
    return { command: "claude", args };
  }
  const args = [
    "-p",
    prompt,
    "--mode",
    "plan",
    "--effort",
    effort,
    "--output-format",
    "json",
    "--json-schema",
    REVIEW_JSON_SCHEMA,
  ];
  if (model) args.push("--model", model);
  return { command: "agy", args };
}

export async function fetchAgyModels(on) {
  const res = await exec("agy", ["models"], { on });
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "agy models failed").trim());
  }
  const parsed = parseAgyModelsOutput(res.stdout);
  return parsed.length ? parsed : FALLBACK_AGY_MODELS;
}

export const REVIEW_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    summary: {
      type: "string",
      description: "Concise overall PR review summary in plain text.",
    },
    comments: {
      type: "array",
      description: "High-signal inline review comments anchored to changed files and lines.",
      items: {
        type: "object",
        properties: {
          file: {
            type: "string",
            description: "Repo-relative file path matching one of the reviewed files.",
          },
          line: {
            type: "integer",
            description: "Line number in the new/current file (use for added '+' or context lines).",
          },
          oldLine: {
            type: "integer",
            description: "Line number in the old file (use only for deleted '-' lines).",
          },
          side: {
            type: "string",
            enum: ["new", "old"],
            description: "Which side of the diff this line belongs to ('new' or 'old').",
          },
          severity: {
            type: "string",
            enum: ["bug", "warning", "suggestion", "nit"],
            description: "Severity of the finding.",
          },
          body: {
            type: "string",
            description: "Clear, specific, actionable review comment.",
          },
        },
        required: ["file", "severity", "body"],
      },
    },
  },
  required: ["summary", "comments"],
});

export async function loadRepoReviewInstruction(root, on) {
  if (!root) return null;
  const text = await readTextFile(`${root}/REVIEW.md`, { on }).catch(() => null);
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > MAX_INSTRUCTION_CHARS
    ? `${trimmed.slice(0, MAX_INSTRUCTION_CHARS)}\n…(truncated)`
    : trimmed;
}

async function collectDiffContext(repo, targetFiles, on) {
  const lineLookup = new Map();
  const sections = [];
  let usedChars = 0;
  let truncated = false;

  const filesToInline = targetFiles.slice(0, MAX_INLINE_FILES);
  if (targetFiles.length > MAX_INLINE_FILES) truncated = true;

  for (const file of filesToInline) {
    let diff;
    try {
      diff = await loadFileDiff(repo, file, on);
    } catch {
      continue;
    }

    const rows = diff?.rows ?? [];
    const lines = [`=== FILE: ${file.path} (${file.status}, +${file.add || 0}/-${file.del || 0}) ===`];

    for (const row of rows) {
      if (row.kind === "@") {
        lines.push(row.text);
        continue;
      }
      if (row.kind === "+") {
        if (row.newLine != null) {
          lineLookup.set(`${file.path}::new::${row.newLine}`, {
            kind: "+",
            code: row.text,
            line: row.newLine,
            oldLine: null,
          });
        }
        lines.push(`+L${row.newLine ?? "?"}: ${row.text}`);
      } else if (row.kind === "-") {
        if (row.oldLine != null) {
          lineLookup.set(`${file.path}::old::${row.oldLine}`, {
            kind: "-",
            code: row.text,
            line: null,
            oldLine: row.oldLine,
          });
        }
        lines.push(`-oldL${row.oldLine ?? "?"}: ${row.text}`);
      } else if (row.kind === " ") {
        if (row.newLine != null) {
          lineLookup.set(`${file.path}::new::${row.newLine}`, {
            kind: " ",
            code: row.text,
            line: row.newLine,
            oldLine: row.oldLine,
          });
        }
        if (row.oldLine != null) {
          lineLookup.set(`${file.path}::old::${row.oldLine}`, {
            kind: " ",
            code: row.text,
            line: row.newLine,
            oldLine: row.oldLine,
          });
        }
        lines.push(` L${row.newLine ?? "?"}: ${row.text}`);
      }
    }

    const block = lines.join("\n");
    if (usedChars + block.length > MAX_DIFF_CHARS && sections.length > 0) {
      truncated = true;
      break;
    }
    sections.push(block);
    usedChars += block.length + 2;
  }

  return {
    diffText: sections.join("\n\n"),
    truncated,
    lineLookup,
  };
}

export function buildAgyReviewPrompt({
  repo,
  targetFiles,
  isFiltered,
  globalInstruction,
  repoInstruction,
  diffText,
  truncated,
}) {
  const branch = repo?.branch || "HEAD";
  const base =
    repo?.effectiveMode === "worktree" ? "HEAD (working tree only)" : repo?.base || "main";
  const manifest = targetFiles
    .map((f) => `- [${f.status}] ${f.path} (+${f.add || 0}/-${f.del || 0})`)
    .join("\n");

  const sections = [
    `You are performing a thorough, high-signal code review for branch \`${branch}\` against \`${base}\`.`,
    `Review scope: ${targetFiles.length} file${targetFiles.length === 1 ? "" : "s"}${
      isFiltered ? " (filtered by the user — review only these listed files)" : ""
    }.`,
    `CRITICAL EXECUTION RULES: You are running in a headless read-only session. Do NOT run any shell, terminal, or Bash commands (such as git, rg, grep, ls, node, or tests) — shell commands are blocked in this environment and attempting to run one will immediately abort the review. Use ONLY the annotated diff below and read-only file tools (such as read_file, Read, Grep or Glob) when you need surrounding context or callers. Do not modify any files.`,
  ];

  const userInstr = (globalInstruction || "").trim().slice(0, MAX_INSTRUCTION_CHARS);
  if (userInstr) {
    sections.push(`## Custom Review Instructions\n${userInstr}`);
  }

  const repoInstr = (repoInstruction || "").trim();
  if (repoInstr) {
    sections.push(
      `## Repository Review Guidelines (REVIEW.md)\nFollow these repository-specific rules (taking precedence on repo conventions):\n${repoInstr}`
    );
  }

  sections.push(
    [
      "## Output Rules",
      "- Return valid JSON matching the provided schema (`summary` and `comments`).",
      "- Every inline comment MUST use a `file` path exactly matching one of the files listed below.",
      "- For added (`+L<num>`) or context (` L<num>`) lines, set `side: \"new\"` and `line: <num>`.",
      "- For deleted (`-oldL<num>`) lines, set `side: \"old\"` and `oldLine: <num>`.",
      "- Keep `summary` concise (1-4 sentences) and only include genuinely useful inline comments; if there are no meaningful issues, return an empty `comments` array.",
    ].join("\n")
  );

  sections.push(`## Files to Review\n${manifest}`);

  if (diffText) {
    sections.push(
      `## Annotated Diff${
        truncated
          ? " (truncated for size — inspect remaining listed files directly if needed)"
          : ""
      }\n${diffText}`
    );
  }

  return sections.join("\n\n");
}

function tryParseJson(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {}

  // Try fenced ```json ... ``` block
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {}
  }

  // Try last JSON object substring
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {}
  }

  // Try NDJSON lines from bottom up
  const lines = trimmed.split("\n").reverse();
  for (const line of lines) {
    const l = line.trim();
    if (!l.startsWith("{") || !l.endsWith("}")) continue;
    try {
      return JSON.parse(l);
    } catch {}
  }
  return null;
}

function isReviewPayload(obj) {
  return (
    obj &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    (typeof obj.summary === "string" || Array.isArray(obj.comments))
  );
}

function unwrapReviewPayload(raw) {
  let node = typeof raw === "string" ? tryParseJson(raw) : raw;
  for (let depth = 0; depth < 5 && node && typeof node === "object"; depth++) {
    if (isReviewPayload(node)) return node;

    const candidates = [
      node.structured_output,
      node.structuredOutput,
      node.data,
      node.result,
      node.response,
      node.output,
      node.text,
      node.content,
    ];
    let next = null;
    for (const c of candidates) {
      if (!c) continue;
      if (typeof c === "string") {
        const parsed = tryParseJson(c);
        if (parsed) {
          next = parsed;
          break;
        }
      } else if (typeof c === "object") {
        next = c;
        break;
      }
    }
    if (!next) break;
    node = next;
  }
  return isReviewPayload(node) ? node : null;
}

function resolveFilePath(rawPath, targetFiles) {
  if (typeof rawPath !== "string") return null;
  const cleaned = rawPath.trim().replace(/^\.\//, "");
  if (!cleaned) return null;
  const exact = targetFiles.find((f) => f.path === cleaned);
  if (exact) return exact.path;
  const suffixMatches = targetFiles.filter(
    (f) => f.path.endsWith(`/${cleaned}`) || cleaned.endsWith(`/${f.path}`)
  );
  if (suffixMatches.length === 1) return suffixMatches[0].path;
  return cleaned;
}

function normalizeSeverity(sev) {
  const s = typeof sev === "string" ? sev.trim().toLowerCase() : "";
  if (s === "bug" || s === "error" || s === "critical" || s === "high") return "bug";
  if (s === "warning" || s === "warn" || s === "medium") return "warning";
  if (s === "nit" || s === "minor" || s === "low") return "nit";
  return "suggestion";
}

export function parseAgyReviewOutput(stdout, targetFiles, lineLookup, effort) {
  const outer = tryParseJson(stdout);
  if (outer && typeof outer === "object" && !Array.isArray(outer)) {
    const hasStructured =
      outer.structured_output &&
      typeof outer.structured_output === "object" &&
      isReviewPayload(outer.structured_output);
    const hasResponseText =
      (typeof outer.response === "string" && outer.response.trim().length > 0) ||
      (typeof outer.result === "string" && outer.result.trim().length > 0 && outer.is_error !== true);
    // Claude CLI: { type: "result", subtype: "success" | "error_*", is_error, result, structured_output }
    if (!hasStructured && (outer.is_error === true || /^error/.test(String(outer.subtype || "")))) {
      const reason =
        (typeof outer.result === "string" && outer.result.trim()) || outer.subtype || "unknown error";
      throw new Error(`Claude review failed (${String(reason).slice(0, 200)}).`);
    }
    if (outer.status && outer.status !== "SUCCESS" && !hasStructured) {
      const reason = outer.error || outer.message || outer.status;
      throw new Error(`agy review failed (${reason}).`);
    }
    if (!hasStructured && !hasResponseText && !isReviewPayload(outer)) {
      const denied = Array.isArray(outer.denied_actions)
        ? outer.denied_actions.map((a) => a.display_name || a.action).filter(Boolean).join(", ")
        : "";
      throw new Error(
        denied
          ? `agy aborted before returning a review (blocked tool: ${denied}).`
          : "agy returned an empty response without structured review output."
      );
    }
  }

  const payload = unwrapReviewPayload(outer ?? stdout);
  if (!payload) {
    // Fallback: if stdout has plain text or a JSON wrapper with a non-empty text message, surface it cleanly
    const fallbackText =
      outer && typeof outer === "object"
        ? outer.result || outer.response || outer.text || outer.message || ""
        : typeof stdout === "string"
        ? stdout.trim()
        : "";
    if (typeof fallbackText === "string" && fallbackText.trim()) {
      return {
        summary: fallbackText.trim().slice(0, 2000),
        comments: [],
      };
    }
    throw new Error("Could not parse structured review output from agy.");
  }

  const summary = typeof payload.summary === "string" ? payload.summary.trim() : "";
  const rawComments = Array.isArray(payload.comments) ? payload.comments : [];
  const seen = new Set();
  const comments = [];
  const now = Date.now();

  rawComments.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const body = typeof item.body === "string" ? item.body.trim() : "";
    const file = resolveFilePath(item.file, targetFiles);
    if (!body || !file) return;

    const side = item.side === "old" ? "old" : "new";
    let line = Number.isInteger(item.line) && item.line > 0 ? item.line : null;
    let oldLine = Number.isInteger(item.oldLine) && item.oldLine > 0 ? item.oldLine : null;

    let hit = null;
    if (side === "old") {
      const targetOld = oldLine ?? line;
      if (targetOld != null) {
        hit = lineLookup.get(`${file}::old::${targetOld}`) ?? null;
        oldLine = targetOld;
        line = hit?.line ?? null;
      }
    } else {
      const targetNew = line ?? oldLine;
      if (targetNew != null) {
        hit = lineLookup.get(`${file}::new::${targetNew}`) ?? null;
        if (!hit && oldLine != null) {
          hit = lineLookup.get(`${file}::old::${oldLine}`) ?? null;
        }
        line = hit ? hit.line : targetNew;
        oldLine = hit ? hit.oldLine : oldLine;
      }
    }

    const kind = hit?.kind ?? (side === "old" ? "-" : "+");
    const code = hit?.code ?? "";
    const severity = normalizeSeverity(item.severity);

    const dedupeKey = `${file}::${kind}::${line ?? ""}::${oldLine ?? ""}::${body}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    comments.push({
      id: `ai-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      file,
      line,
      oldLine,
      kind,
      code,
      body,
      severity,
      source: "ai",
      effort,
      status: "pending",
      createdAt: now,
    });
  });

  return { summary, comments };
}

function serializeLookup(lineLookup) {
  const out = [];
  for (const [key, v] of lineLookup) {
    out.push([key, v.kind, String(v.code ?? "").slice(0, 240), v.line ?? null, v.oldLine ?? null]);
  }
  return out;
}

export function deserializeLookup(entries) {
  const map = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!Array.isArray(e) || typeof e[0] !== "string") continue;
    map.set(e[0], { kind: e[1], code: e[2], line: e[3], oldLine: e[4] });
  }
  return map;
}

/**
 * Builds everything one review needs before it starts: the CLI call, plus what
 * finishing it needs later (file paths, line lookup) in a form that can be stored.
 */
export async function prepareAiReview({ repo, targetFiles, isFiltered, config, repoInstruction, models, on }) {
  if (!repo?.root) throw new Error("No git repository loaded.");
  if (!targetFiles?.length) throw new Error("No files to review.");

  const resolved = resolveReviewerSelection(config, models);
  const provider = resolved.provider;
  const effort = resolved.effortArg;
  const model = resolved.modelArg || "";
  const timeoutMinutes = sanitizeAiTimeoutMinutes(config?.timeoutMinutes, DEFAULT_AI_TIMEOUT_MINUTES);
  const effectiveRepoInstruction =
    repoInstruction !== undefined ? repoInstruction : await loadRepoReviewInstruction(repo.root, on);

  const { diffText, truncated, lineLookup } = await collectDiffContext(repo, targetFiles, on);
  const prompt = buildAgyReviewPrompt({
    repo,
    targetFiles,
    isFiltered,
    globalInstruction: config?.instruction || "",
    repoInstruction: effectiveRepoInstruction,
    diffText,
    truncated,
  });
  const { command, args } = buildReviewerCommand(provider, { prompt, effort, model });

  return {
    provider,
    command,
    args,
    cwd: repo.root,
    effort,
    model: model || null,
    modelLabel: resolved.shortLabel,
    targetLabel: resolved.buttonLabel,
    timeoutMinutes,
    usedRepoInstruction: Boolean(effectiveRepoInstruction),
    fileCount: targetFiles.length,
    targetPaths: targetFiles.map((f) => f.path),
    lookup: serializeLookup(lineLookup),
  };
}

/** Turns a finished CLI run into { summary, comments, ... } or throws a readable error. */
export function finishAiReview(res, meta) {
  const name = reviewerName(meta.provider);
  if (res.code !== 0) {
    // Claude prints its error as JSON on stdout with a nonzero exit.
    const parsedErr = tryParseJson(res.stdout);
    if (parsedErr && typeof parsedErr === "object" && typeof parsedErr.result === "string" && parsedErr.result.trim()) {
      throw new Error(`${name} review failed: ${parsedErr.result.trim().slice(0, 240)}`);
    }
    const detail = (res.stderr || res.stdout || `${meta.command || name} exited with code ${res.code}`).trim();
    throw new Error(detail.split("\n").slice(-3).join(" · ").slice(0, 260));
  }
  const targetFiles = (meta.targetPaths || []).map((path) => ({ path }));
  const lineLookup = deserializeLookup(meta.lookup);
  const parsed = parseAgyReviewOutput(res.stdout, targetFiles, lineLookup, meta.effort);
  return {
    ...parsed,
    provider: meta.provider,
    effort: meta.effort,
    model: meta.model || null,
    modelLabel: meta.modelLabel,
    timeoutMinutes: meta.timeoutMinutes,
    usedRepoInstruction: Boolean(meta.usedRepoInstruction),
    fileCount: meta.fileCount,
  };
}

/** Runs a whole review in one call (used on Windows, where detached runs aren't available, and by tools). */
export async function runAgyReview({ repo, targetFiles, isFiltered, config, repoInstruction, models, on, sleep, controller }) {
  if (controller?.cancelled) throw makeCancelledError();
  const meta = await prepareAiReview({ repo, targetFiles, isFiltered, config, repoInstruction, models, on });
  if (controller?.cancelled) throw makeCancelledError();

  const isWindows = herdrWindow()?.platform === "windows";
  let res;
  if (!isWindows && typeof sleep === "function") {
    res = await runDetachedToCompletion({
      command: meta.command,
      args: meta.args,
      cwd: meta.cwd,
      on,
      timeoutMinutes: meta.timeoutMinutes,
      sleep,
      controller,
    });
  } else {
    const fallbackTimeoutMs =
      meta.timeoutMinutes > 0
        ? Math.min(meta.timeoutMinutes * 60_000, HERDR_EXEC_MAX_TIMEOUT_MS)
        : HERDR_EXEC_MAX_TIMEOUT_MS;
    res = await exec(meta.command, meta.args, { cwd: meta.cwd, on, timeout: fallbackTimeoutMs });
  }
  if (controller?.cancelled) throw makeCancelledError();
  return finishAiReview(res, meta);
}
