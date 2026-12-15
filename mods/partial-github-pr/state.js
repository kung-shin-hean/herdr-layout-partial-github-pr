import { checking, shared, setShared } from "herdr";

const STORE_KEY = "partial-github-pr.reviews.v1";
const AI_CONFIG_KEY = "partial-github-pr.ai-config.v1";
const AI_MODELS_KEY = "partial-github-pr.ai-models.v1";
const HIDE_IGNORED_KEY = "partial-github-pr.hide-ignored.v1";
const MD_VIEW_KEY = "partial-github-pr.md-view.v1";
const AI_RUNS_KEY = "partial-github-pr.ai-runs.v1";
const AI_LOOKUPS_KEY = "partial-github-pr.ai-lookups.v1";
const AI_ERRORS_KEY = "partial-github-pr.ai-errors.v1";
export const AI_PROVIDERS = ["agy", "claude"];
const MAX_AI_INSTRUCTION_CHARS = 12000;
const MAX_AI_MODEL_CHARS = 120;
export const DEFAULT_AI_TIMEOUT_MINUTES = 30;
export const MAX_AI_TIMEOUT_MINUTES = 240;
export const AI_TIMEOUT_PRESETS = [5, 15, 30, 60, 0];

export function loadHideIgnored() {
  try {
    const raw = localStorage.getItem(HIDE_IGNORED_KEY);
    if (raw === null) return true;
    return raw !== "false";
  } catch {
    return true;
  }
}

export function saveHideIgnored(hide) {
  if (checking()) return;
  try {
    localStorage.setItem(HIDE_IGNORED_KEY, hide ? "true" : "false");
  } catch {}
}

export function loadMdPreviewMode() {
  try {
    const raw = localStorage.getItem(MD_VIEW_KEY);
    if (raw === "diff") return "diff";
    return "preview";
  } catch {
    return "preview";
  }
}

export function saveMdPreviewMode(mode) {
  if (checking()) return;
  try {
    localStorage.setItem(MD_VIEW_KEY, mode === "diff" ? "diff" : "preview");
  } catch {}
}

export function sanitizeAiModel(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, MAX_AI_MODEL_CHARS);
  if (!trimmed || trimmed.startsWith("-") || /\s/.test(trimmed)) return "";
  return trimmed;
}

export function sanitizeAiInstruction(raw, fallback = DEFAULT_AI_INSTRUCTION) {
  if (typeof raw !== "string") return fallback;
  return raw.slice(0, MAX_AI_INSTRUCTION_CHARS);
}

export function sanitizeAiTimeoutMinutes(raw, fallback = DEFAULT_AI_TIMEOUT_MINUTES) {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    raw = trimmed;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return fallback;
  if (num === 0) return 0;
  return Math.min(MAX_AI_TIMEOUT_MINUTES, Math.max(1, Math.round(num)));
}

export function formatAiTimeout(minutes) {
  const clean = sanitizeAiTimeoutMinutes(minutes, DEFAULT_AI_TIMEOUT_MINUTES);
  return clean === 0 ? "No limit" : `${clean}m`;
}

function normalizeCachedModels(list) {
  if (!Array.isArray(list)) return null;
  const cleaned = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : id;
    cleaned.push({ id, label });
  }
  return cleaned.length > 0 ? cleaned : null;
}

export function loadCachedAgyModels() {
  try {
    const raw = localStorage.getItem(AI_MODELS_KEY);
    if (!raw) return null;
    return normalizeCachedModels(JSON.parse(raw));
  } catch {}
  return null;
}

export function saveCachedAgyModels(models) {
  if (checking()) return;
  const normalized = normalizeCachedModels(models);
  if (!normalized) return;
  try {
    localStorage.setItem(AI_MODELS_KEY, JSON.stringify(normalized));
  } catch {}
}

export const DEFAULT_AI_INSTRUCTION =
  "Focus on bugs, logic errors, edge cases, regressions, security issues, and maintainability. Be concise and high-signal; skip trivial formatting or style nitpicks.";

export function sanitizeAiProvider(raw) {
  return raw === "claude" ? "claude" : "agy";
}

export function defaultAiConfig() {
  return {
    provider: "agy", // "agy" | "claude"
    effort: "high", // "high" | "xhigh"
    model: "", // agy model (family key or variant id)
    claudeModel: "", // claude CLI model alias or full id

    instruction: DEFAULT_AI_INSTRUCTION,
    timeoutMinutes: DEFAULT_AI_TIMEOUT_MINUTES, // 0 = no limit, 1..240 minutes
  };
}

export function loadAiConfig() {
  const defaults = defaultAiConfig();
  try {
    const raw = localStorage.getItem(AI_CONFIG_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
    const effort = parsed.effort === "xhigh" ? "xhigh" : "high";
    const model = sanitizeAiModel(parsed.model);
    const claudeModel = sanitizeAiModel(parsed.claudeModel);
    const provider = sanitizeAiProvider(parsed.provider);
    const instruction = sanitizeAiInstruction(parsed.instruction, defaults.instruction);
    const timeoutMinutes = sanitizeAiTimeoutMinutes(parsed.timeoutMinutes, defaults.timeoutMinutes);
    return { provider, effort, model, claudeModel, instruction, timeoutMinutes };
  } catch {
    return defaults;
  }
}

export function saveAiConfig(config) {
  if (checking() || !config || typeof config !== "object" || Array.isArray(config)) return;
  try {
    const clean = {
      provider: sanitizeAiProvider(config.provider),
      effort: config.effort === "xhigh" ? "xhigh" : "high",
      model: sanitizeAiModel(config.model),
      claudeModel: sanitizeAiModel(config.claudeModel),
      instruction: sanitizeAiInstruction(config.instruction, DEFAULT_AI_INSTRUCTION),
      timeoutMinutes: sanitizeAiTimeoutMinutes(config.timeoutMinutes, DEFAULT_AI_TIMEOUT_MINUTES),
    };
    localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(clean));
  } catch {}
}

function readStore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}

function writeStore(store) {
  if (checking()) return;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {}
}

export function reviewKey(root, branch, isDetached = false) {
  return `${root || ""}::${isDetached ? "HEAD" : branch || ""}`;
}

export function emptyReview() {
  return {
    status: "open", // "open" | "approved" | "changes_requested"
    comments: [],   // { id, file, line, oldLine, kind, code, body, status: "pending"|"sent"|"resolved", createdAt }
    reviews: [],    // { id, verdict: "approve"|"request_changes"|"comment"|"ai_review"|"submit"|"create_pr", summary, commentCount, agentAddress, agentName, createdAt }
    viewedFiles: {},
    baseOverride: "__auto__",
    modeOverride: "auto", // "auto" | "worktree"
    dismissedAiReviewId: null,
  };
}

export function loadReview(key) {
  const store = readStore();
  const saved = store[key];
  if (!saved || typeof saved !== "object") return emptyReview();
  return {
    ...emptyReview(),
    ...saved,
    comments: Array.isArray(saved.comments) ? saved.comments : [],
    reviews: Array.isArray(saved.reviews) ? saved.reviews : [],
    viewedFiles: saved.viewedFiles && typeof saved.viewedFiles === "object" ? saved.viewedFiles : {},
  };
}

export function saveReview(key, data) {
  if (!key || checking()) return;
  const store = readStore();
  // Keep at most 40 repos/branches so localStorage stays lean.
  const keys = Object.keys(store);
  if (keys.length >= 40 && !store[key]) {
    delete store[keys[0]];
  }
  store[key] = data;
  writeStore(store);
}

export function syncBadge(review, fileCount = 0, { aiReviewing = false, aiDone = false } = {}) {
  if (checking()) return;
  const pending = (review?.comments ?? []).filter((c) => c.status === "pending").length;
  const next = {
    pending,
    status: review?.status ?? "open",
    files: fileCount,
    aiReviewing: Boolean(aiReviewing),
    aiDone: Boolean(aiDone),
  };
  const prev = shared("partial-github-pr.badge");
  if (
    prev &&
    prev.pending === next.pending &&
    prev.status === next.status &&
    prev.files === next.files &&
    Boolean(prev.aiReviewing) === next.aiReviewing &&
    Boolean(prev.aiDone) === next.aiDone
  ) {
    return;
  }
  setShared("partial-github-pr.badge", next);
}

export function formatTimeAgo(ts) {
  if (!ts) return "";
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (secs < 10) return "just now";
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

// ---- Background AI review runs ----
// A review runs as a detached process that outlives this view: Herdr rebuilds the
// panel whenever one of its files is saved, the layout changes or the panel closes,
// and the old view's tasks stop. The run is recorded here so any copy of the panel
// (the rebuilt one, or another window's) can pick it up, poll it, and apply the result.

function readJsonKey(key) {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}

/** Returns false when the write failed (e.g. storage full), so callers can react. */
function writeJsonKey(key, value) {
  if (checking()) return false;
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function loadAiRuns() {
  return readJsonKey(AI_RUNS_KEY);
}

export function loadAiRun(repoKey) {
  if (!repoKey) return null;
  const run = loadAiRuns()[repoKey];
  return run && typeof run === "object" ? run : null;
}

/** Returns whether the run was stored; an unstored run could never be picked up again. */
export function saveAiRun(repoKey, run) {
  if (!repoKey) return false;
  const runs = loadAiRuns();
  runs[repoKey] = run;
  return writeJsonKey(AI_RUNS_KEY, runs);
}

/** Merges fields into the run only while it is still the same run (same runId). */
export function updateAiRun(repoKey, runId, patch) {
  const runs = loadAiRuns();
  const cur = runs[repoKey];
  if (!cur || cur.runId !== runId) return null;
  runs[repoKey] = { ...cur, ...patch };
  writeJsonKey(AI_RUNS_KEY, runs);
  return runs[repoKey];
}

/** Removes the run only if it is still the given run; returns whether it did. */
export function takeAiRun(repoKey, runId) {
  const runs = loadAiRuns();
  const cur = runs[repoKey];
  if (!cur || (runId != null && cur.runId !== runId)) return false;
  delete runs[repoKey];
  writeJsonKey(AI_RUNS_KEY, runs);
  if (cur.runId) removeAiLookup(cur.runId);
  return true;
}

export function saveAiLookup(runId, entries) {
  if (!runId) return false;
  const all = readJsonKey(AI_LOOKUPS_KEY);
  all[runId] = entries;
  // Lookups belong to live runs only; keep the newest few in case of leaks.
  const ids = Object.keys(all);
  while (ids.length > 6) delete all[ids.shift()];
  return writeJsonKey(AI_LOOKUPS_KEY, all);
}

export function loadAiLookup(runId) {
  const entries = readJsonKey(AI_LOOKUPS_KEY)[runId];
  return Array.isArray(entries) ? entries : [];
}

export function removeAiLookup(runId) {
  const all = readJsonKey(AI_LOOKUPS_KEY);
  if (!(runId in all)) return;
  delete all[runId];
  writeJsonKey(AI_LOOKUPS_KEY, all);
}

export function loadAiError(repoKey) {
  if (!repoKey) return null;
  const err = readJsonKey(AI_ERRORS_KEY)[repoKey];
  return err && typeof err === "object" ? err : null;
}

export function saveAiError(repoKey, error) {
  if (!repoKey) return;
  const all = readJsonKey(AI_ERRORS_KEY);
  all[repoKey] = error;
  const keys = Object.keys(all);
  while (keys.length > 20) delete all[keys.shift()];
  writeJsonKey(AI_ERRORS_KEY, all);
}

export function clearAiError(repoKey) {
  if (!repoKey) return;
  const all = readJsonKey(AI_ERRORS_KEY);
  if (!(repoKey in all)) return;
  delete all[repoKey];
  writeJsonKey(AI_ERRORS_KEY, all);
}
