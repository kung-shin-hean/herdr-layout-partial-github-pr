import { checking, shared, setShared } from "herdr";
import { defaultPacingConfig, sanitizePacingConfig } from "./pacing.js";

const CACHE_KEY = "partial-github-pr-status.cache.v1";
const PACING_CONFIG_KEY = "partial-github-pr-status.pacing.v1";
export const SHARED_STATE_KEY = "partial-github-pr-status.state";
export const SHARED_PACING_KEY = "partial-github-pr-status.pacing";

export function defaultState() {
  return {
    antigravity: {
      id: "antigravity",
      label: "Antigravity",
      status: "loading",
      error: null,
      updatedAt: null,
      source: "agy usage --json",
      meta: null,
      fiveH: null,
      weekly: null,
      groups: [],
    },
    claude: {
      id: "claude",
      label: "Claude",
      status: "loading",
      error: null,
      updatedAt: null,
      source: "api.anthropic.com/api/oauth/usage",
      meta: null,
      fiveH: null,
      weekly: null,
      groups: [],
    },
    refreshing: false,
    lastRefreshAt: null,
  };
}

export function loadCachedState() {
  const base = defaultState();
  if (checking()) return base;
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return base;
    if (parsed.antigravity?.status === "ok" && parsed.antigravity?.fiveH) {
      base.antigravity = { ...base.antigravity, ...parsed.antigravity };
    }
    if (parsed.claude?.status === "ok" && parsed.claude?.fiveH) {
      base.claude = { ...base.claude, ...parsed.claude };
    }
    if (typeof parsed.lastRefreshAt === "number") {
      base.lastRefreshAt = parsed.lastRefreshAt;
    }
  } catch {}
  return base;
}

export function saveCachedState(state) {
  if (checking()) return;
  try {
    const snapshot = {
      antigravity: state.antigravity?.status === "ok" ? state.antigravity : null,
      claude: state.claude?.status === "ok" ? state.claude : null,
      lastRefreshAt: state.lastRefreshAt ?? null,
    };
    localStorage.setItem(CACHE_KEY, JSON.stringify(snapshot));
  } catch {}
}

export function publishSharedState(state) {
  if (checking()) return;
  setShared(SHARED_STATE_KEY, {
    antigravity: state.antigravity,
    claude: state.claude,
    refreshing: Boolean(state.refreshing),
    lastRefreshAt: state.lastRefreshAt ?? null,
  });
}

export function readSharedState() {
  return shared(SHARED_STATE_KEY) || defaultState();
}

export function loadPacingConfig() {
  if (checking()) return defaultPacingConfig();
  try {
    const fromShared = shared(SHARED_PACING_KEY);
    if (fromShared && typeof fromShared === "object") {
      return sanitizePacingConfig(fromShared);
    }
    const raw = localStorage.getItem(PACING_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return sanitizePacingConfig(parsed);
    }
  } catch {}
  return defaultPacingConfig();
}

export function savePacingConfig(config) {
  const clean = sanitizePacingConfig(config);
  if (checking()) return clean;
  try {
    localStorage.setItem(PACING_CONFIG_KEY, JSON.stringify(clean));
  } catch {}
  setShared(SHARED_PACING_KEY, clean);
  return clean;
}

export function readSharedPacingConfig() {
  if (checking()) return defaultPacingConfig();
  const fromShared = shared(SHARED_PACING_KEY);
  if (fromShared && typeof fromShared === "object") {
    return sanitizePacingConfig(fromShared);
  }
  return loadPacingConfig();
}
