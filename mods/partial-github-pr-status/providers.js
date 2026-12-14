import { exec, home, readTextFile, window } from "herdr";

export const SLOTS = [
  { id: "antigravity", label: "Antigravity" },
  { id: "claude", label: "Claude" },
  { id: null, label: "Slot 3" },
];

export function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

export function levelFor(remaining) {
  const r = clamp01(remaining);
  if (r <= 0.15) return "crit";
  if (r <= 0.35) return "warn";
  return "ok";
}

export function formatCountdown(isoStr, nowMs = Date.now()) {
  if (!isoStr) return "";
  const target = Date.parse(isoStr);
  if (!Number.isFinite(target)) return "";
  const diffMs = target - nowMs;
  if (diffMs <= 0) return "";
  const totalMins = Math.ceil(diffMs / 60000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${Math.max(1, mins)}m`;
}

export function formatClockTime(date, timeFormat = "24h") {
  const hours = date.getHours();
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (timeFormat === "12h") {
    const period = hours >= 12 ? "PM" : "AM";
    const h12 = hours % 12 === 0 ? 12 : hours % 12;
    return `${h12}:${mm} ${period}`;
  }
  const hh = String(hours).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatLocalReset(isoStr, nowMs = Date.now(), timeFormat = "24h") {
  if (!isoStr) return "Full (no active reset)";
  const target = Date.parse(isoStr);
  if (!Number.isFinite(target)) return "Unknown reset";
  const d = new Date(target);
  const now = new Date(nowMs);
  const timeStr = formatClockTime(d, timeFormat);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const tomorrow = new Date(nowMs + 86400000);
  const isTomorrow =
    d.getFullYear() === tomorrow.getFullYear() &&
    d.getMonth() === tomorrow.getMonth() &&
    d.getDate() === tomorrow.getDate();
  if (sameDay) return `Today ${timeStr}`;
  if (isTomorrow) return `Tomorrow ${timeStr}`;
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${days[d.getDay()]} ${months[d.getMonth()]} ${d.getDate()}, ${timeStr}`;
}

export function formatTimeAgo(ts, nowMs = Date.now()) {
  if (!ts) return "never";
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

function parseJsonLoose(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {}
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) {
    try {
      return JSON.parse(trimmed.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function parseKeychainJson(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  const direct = parseJsonLoose(trimmed);
  if (direct) return direct;
  // macOS `security find-generic-password -w` hex-encodes blobs containing non-ASCII bytes
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    try {
      const bytes = new Uint8Array(trimmed.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
      }
      const decoded = new TextDecoder("utf-8").decode(bytes);
      return parseJsonLoose(decoded);
    } catch {}
  }
  return null;
}

function pickAgyBucket(buckets, kind) {
  if (!Array.isArray(buckets)) return null;
  const byWindow = buckets.find((b) => String(b?.window || "").toLowerCase() === kind);
  if (byWindow) return byWindow;
  return buckets.find((b) => String(b?.id || "").toLowerCase().includes(kind)) || null;
}

function normalizeAgyBucket(bucket) {
  if (!bucket) return null;
  const remaining = clamp01(bucket.remaining_fraction ?? 1);
  return {
    remaining,
    used: clamp01(1 - remaining),
    resetsAt: typeof bucket.reset_time === "string" && bucket.reset_time ? bucket.reset_time : null,
  };
}

export async function fetchAntigravityQuota() {
  const res = await exec("agy", ["usage", "--json"], { timeout: 15000 });
  if (res.code !== 0) {
    const msg = (res.stderr || res.stdout || "agy usage failed").trim().split("\n")[0];
    throw new Error(msg || "agy usage failed");
  }

  const parsed = parseJsonLoose(res.stdout);
  const rawGroups = parsed?.command?.data?.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    throw new Error("No quota groups in agy usage output");
  }

  const groups = rawGroups.map((g) => {
    const modelsText = String(g?.description || "")
      .replace(/^Models within this group:\s*/i, "")
      .trim();
    return {
      name: String(g?.name || "Models"),
      models: modelsText,
      fiveH: normalizeAgyBucket(pickAgyBucket(g?.buckets, "5h")),
      weekly: normalizeAgyBucket(pickAgyBucket(g?.buckets, "weekly")),
    };
  });

  const primary = groups.find((g) => /gemini/i.test(g.name)) || groups[0];
  if (!primary?.fiveH && !primary?.weekly) {
    throw new Error("Missing 5h/weekly buckets");
  }

  return {
    id: "antigravity",
    label: "Antigravity",
    status: "ok",
    error: null,
    updatedAt: Date.now(),
    source: "agy usage --json",
    meta: primary.name,
    fiveH: primary.fiveH || { remaining: 1, used: 0, resetsAt: null },
    weekly: primary.weekly || { remaining: 1, used: 0, resetsAt: null },
    groups,
  };
}

function extractClaudeToken(creds) {
  if (!creds || typeof creds !== "object") return null;
  const oauth = creds.claudeAiOauth || creds;
  const token = oauth?.accessToken || oauth?.access_token;
  if (typeof token !== "string" || !token.trim()) return null;
  return {
    accessToken: token.trim(),
    subscriptionType: oauth?.subscriptionType || oauth?.rateLimitTier || null,
  };
}

async function loadClaudeCredentials() {
  const platform = window()?.platform;

  if (platform !== "linux" && platform !== "windows") {
    try {
      const kc = await exec(
        "security",
        ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        { timeout: 5000 }
      );
      if (kc.code === 0 && kc.stdout) {
        const extracted = extractClaudeToken(parseKeychainJson(kc.stdout));
        if (extracted) return extracted;
      }
    } catch {}
  }

  try {
    const userHome = home();
    if (userHome) {
      const fileText = await readTextFile(`${userHome}/.claude/.credentials.json`);
      if (fileText) {
        const extracted = extractClaudeToken(parseJsonLoose(fileText));
        if (extracted) return extracted;
      }
    }
  } catch {}

  return null;
}

async function readClaudeStatuslineCache() {
  try {
    const userHome = home();
    if (!userHome) return null;
    const text = await readTextFile(`${userHome}/.claude/.statusline-usage-cache`);
    if (!text) return null;

    const map = {};
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      map[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }

    const fiveUsedPct = Number(map.UTILIZATION);
    const weekUsedPct = Number(map.WEEKLY_UTILIZATION);
    if (!Number.isFinite(fiveUsedPct) && !Number.isFinite(weekUsedPct)) return null;

    const fiveUsed = clamp01((Number.isFinite(fiveUsedPct) ? fiveUsedPct : 0) / 100);
    const weekUsed = clamp01((Number.isFinite(weekUsedPct) ? weekUsedPct : 0) / 100);
    const tsSec = Number(map.TIMESTAMP);
    const updatedAt = Number.isFinite(tsSec) && tsSec > 1e9 ? tsSec * 1000 : Date.now();
    const profile = map.PROFILE_NAME || null;

    return {
      id: "claude",
      label: "Claude",
      status: "ok",
      error: null,
      updatedAt,
      source: "~/.claude/.statusline-usage-cache",
      meta: profile ? `${profile} · cached` : "Claude Code cache",
      fiveH: {
        remaining: clamp01(1 - fiveUsed),
        used: fiveUsed,
        resetsAt: map.RESETS_AT || null,
      },
      weekly: {
        remaining: clamp01(1 - weekUsed),
        used: weekUsed,
        resetsAt: map.WEEKLY_RESETS_AT || null,
      },
      groups: [
        {
          name: profile ? `Claude Code (${profile})` : "Claude Code",
          models: "Standalone Claude Code subscription (cached)",
          fiveH: {
            remaining: clamp01(1 - fiveUsed),
            used: fiveUsed,
            resetsAt: map.RESETS_AT || null,
          },
          weekly: {
            remaining: clamp01(1 - weekUsed),
            used: weekUsed,
            resetsAt: map.WEEKLY_RESETS_AT || null,
          },
        },
      ],
    };
  } catch {
    return null;
  }
}

function normalizeClaudeWindow(obj) {
  if (!obj || typeof obj !== "object") return null;
  const raw = obj.utilization_precise ?? obj.utilization;
  if (!Number.isFinite(Number(raw))) return null;
  const used = clamp01(Number(raw) / 100);
  return {
    remaining: clamp01(1 - used),
    used,
    resetsAt: typeof obj.resets_at === "string" && obj.resets_at ? obj.resets_at : null,
  };
}

export async function fetchClaudeQuota() {
  let apiError = null;
  const creds = await loadClaudeCredentials();

  if (creds?.accessToken) {
    try {
      const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
        },
      });

      if (res.ok) {
        const data = await res.json();
        const fiveH = normalizeClaudeWindow(data?.five_hour);
        const weekly = normalizeClaudeWindow(data?.seven_day);
        if (fiveH || weekly) {
          const breakdownRows = Array.isArray(data?.seven_day_breakdown?.rows)
            ? data.seven_day_breakdown.rows
                .filter((r) => Number(r?.percent) > 0)
                .map((r) => `${r.display_name || r.key} ${Math.round(Number(r.percent))}%`)
            : [];
          const planLabel = creds.subscriptionType
            ? `Claude Code (${creds.subscriptionType})`
            : "Claude Code OAuth";

          const groups = [
            {
              name: planLabel,
              models: breakdownRows.length
                ? `7d share: ${breakdownRows.join(" · ")}`
                : "Standalone Claude Code 5h session & 7d weekly limits",
              fiveH: fiveH || { remaining: 1, used: 0, resetsAt: null },
              weekly: weekly || { remaining: 1, used: 0, resetsAt: null },
            },
          ];

          // Include optional model-scoped weekly buckets if active
          const opus = normalizeClaudeWindow(data?.seven_day_opus);
          const sonnet = normalizeClaudeWindow(data?.seven_day_sonnet);
          if (opus || sonnet) {
            groups.push({
              name: "Model-Specific Weekly",
              models: [opus ? "Opus" : null, sonnet ? "Sonnet" : null].filter(Boolean).join(" · "),
              fiveH: opus,
              weekly: sonnet,
              customLabels: { fiveH: "Opus (7d)", weekly: "Sonnet (7d)" },
              windowKinds: { fiveH: "weekly", weekly: "weekly" },
            });
          }

          return {
            id: "claude",
            label: "Claude",
            status: "ok",
            error: null,
            updatedAt: Date.now(),
            source: "api.anthropic.com/api/oauth/usage",
            meta: planLabel,
            fiveH: fiveH || { remaining: 1, used: 0, resetsAt: null },
            weekly: weekly || { remaining: 1, used: 0, resetsAt: null },
            groups,
          };
        }
        apiError = "Unexpected Claude usage format";
      } else if (res.status === 401 || res.status === 403) {
        apiError = "Sign in with `claude` to refresh";
      } else if (res.status === 429) {
        apiError = "Rate limited (429)";
      } else {
        apiError = `HTTP ${res.status}`;
      }
    } catch (err) {
      apiError = err?.message || "Network error";
    }
  } else {
    apiError = "Not signed in to Claude Code";
  }

  // Graceful fallback to Claude Code's local statusline cache if available
  const cached = await readClaudeStatuslineCache();
  if (cached) {
    return cached;
  }

  throw new Error(apiError || "Claude usage unavailable");
}
