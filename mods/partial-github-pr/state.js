import { checking, shared, setShared } from "herdr";

const STORE_KEY = "partial-github-pr.reviews.v1";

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

export function reviewKey(root, branch) {
  return `${root || ""}::${branch || ""}`;
}

export function emptyReview() {
  return {
    status: "open", // "open" | "approved" | "changes_requested"
    comments: [],   // { id, file, line, oldLine, kind, code, body, status: "pending"|"sent"|"resolved", createdAt }
    reviews: [],    // { id, verdict: "approve"|"request_changes"|"comment", summary, commentCount, agentAddress, agentName, createdAt }
    viewedFiles: {},
    baseOverride: "__auto__",
    modeOverride: "auto", // "auto" | "worktree"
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

export function syncBadge(review, fileCount = 0) {
  if (checking()) return;
  const pending = (review?.comments ?? []).filter((c) => c.status === "pending").length;
  const next = {
    pending,
    status: review?.status ?? "open",
    files: fileCount,
  };
  const prev = shared("partial-github-pr.badge");
  if (
    prev &&
    prev.pending === next.pending &&
    prev.status === next.status &&
    prev.files === next.files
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
