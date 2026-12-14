const HOUR_MS = 3_600_000;
const FIVE_H_MS = 5 * HOUR_MS;
const WEEK_MS = 7 * 24 * HOUR_MS;

export const WEEKDAY_ORDER = [
  { day: 1, short: "M", label: "Mon" },
  { day: 2, short: "T", label: "Tue" },
  { day: 3, short: "W", label: "Wed" },
  { day: 4, short: "T", label: "Thu" },
  { day: 5, short: "F", label: "Fri" },
  { day: 6, short: "S", label: "Sat" },
  { day: 0, short: "S", label: "Sun" },
];

export const WEEKLY_PRESETS = [
  { id: "4d", label: "4d (25%/d)", workdays: [1, 2, 3, 4], dailyBudgetPct: null },
  { id: "5d", label: "5d (20%/d)", workdays: [1, 2, 3, 4, 5], dailyBudgetPct: null },
  { id: "6d", label: "6d (17%/d)", workdays: [1, 2, 3, 4, 5, 6], dailyBudgetPct: null },
  { id: "7d", label: "7d (14%/d)", workdays: [1, 2, 3, 4, 5, 6, 0], dailyBudgetPct: null },
];

export function defaultPacingConfig() {
  return {
    enabled: true,
    workdays: [1, 2, 3, 4, 5],
    useWorkHours: false,
    workStartHour: 9,
    workEndHour: 18,
    dailyBudgetPct: null,
    fiveHTargetPct: 100,
    warnOverPct: 5,
    critOverPct: 15,
    timeFormat: null,
    timeFormatLayoutBase: null,
  };
}

export function normalizeTimeFormat(value, fallback = "24h") {
  if (value === "12h" || value === "24h") return value;
  return fallback;
}

export function resolveTimeFormat(config, layoutPref = "24h") {
  const layoutFmt = normalizeTimeFormat(layoutPref, "24h");
  if (!config || typeof config !== "object") return layoutFmt;
  if (config.timeFormat === "12h" || config.timeFormat === "24h") {
    if (
      (config.timeFormatLayoutBase === "12h" || config.timeFormatLayoutBase === "24h") &&
      config.timeFormatLayoutBase !== layoutFmt
    ) {
      return layoutFmt;
    }
    return config.timeFormat;
  }
  return layoutFmt;
}

export function buildTimeFormatPatch(nextFormat, layoutPref = "24h") {
  const layoutFmt = normalizeTimeFormat(layoutPref, "24h");
  const targetFmt = normalizeTimeFormat(nextFormat, layoutFmt);
  if (targetFmt === layoutFmt) {
    return { timeFormat: null, timeFormatLayoutBase: null };
  }
  return { timeFormat: targetFmt, timeFormatLayoutBase: layoutFmt };
}

function clamp(n, min, max) {
  const num = Number(n);
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, num));
}

function clamp01(n) {
  return clamp(n, 0, 1);
}

export function sanitizePacingConfig(raw) {
  const base = defaultPacingConfig();
  if (!raw || typeof raw !== "object") return base;

  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : base.enabled;

  let workdays = base.workdays;
  if (Array.isArray(raw.workdays)) {
    const uniq = [];
    for (const d of raw.workdays) {
      const n = Number(d);
      if (Number.isInteger(n) && n >= 0 && n <= 6 && !uniq.includes(n)) {
        uniq.push(n);
      }
    }
    if (uniq.length > 0) {
      workdays = uniq;
    }
  }

  const useWorkHours =
    typeof raw.useWorkHours === "boolean" ? raw.useWorkHours : base.useWorkHours;
  const workStartHour = Math.round(clamp(raw.workStartHour ?? base.workStartHour, 0, 23));
  let workEndHour = Math.round(clamp(raw.workEndHour ?? base.workEndHour, 1, 24));
  if (workEndHour <= workStartHour) {
    workEndHour = Math.min(24, workStartHour + 1);
  }

  let dailyBudgetPct = null;
  if (raw.dailyBudgetPct !== null && raw.dailyBudgetPct !== undefined && raw.dailyBudgetPct !== "") {
    const parsed = Number(raw.dailyBudgetPct);
    if (Number.isFinite(parsed)) {
      dailyBudgetPct = Math.round(clamp(parsed, 1, 100));
    }
  }

  const fiveHTargetPct = Math.round(clamp(raw.fiveHTargetPct ?? base.fiveHTargetPct, 10, 100));
  const warnOverPct = Math.round(clamp(raw.warnOverPct ?? base.warnOverPct, 1, 50));
  const critOverPct = Math.max(
    warnOverPct + 1,
    Math.round(clamp(raw.critOverPct ?? base.critOverPct, 2, 80))
  );

  const timeFormat =
    raw.timeFormat === "12h" || raw.timeFormat === "24h" ? raw.timeFormat : null;
  const timeFormatLayoutBase =
    timeFormat !== null &&
    (raw.timeFormatLayoutBase === "12h" || raw.timeFormatLayoutBase === "24h")
      ? raw.timeFormatLayoutBase
      : null;

  return {
    enabled,
    workdays,
    useWorkHours,
    workStartHour,
    workEndHour,
    dailyBudgetPct,
    fiveHTargetPct,
    warnOverPct,
    critOverPct,
    timeFormat,
    timeFormatLayoutBase,
  };
}

export function effectiveDailyBudgetPct(config) {
  const cfg = sanitizePacingConfig(config);
  if (cfg.dailyBudgetPct !== null) return cfg.dailyBudgetPct;
  return 100 / Math.max(1, cfg.workdays.length);
}

export function computeActiveWorkDays(
  startMs,
  endMs,
  workdays,
  useWorkHours = false,
  workStartHour = 9,
  workEndHour = 18
) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return 0;
  }
  const activeSet = new Set(
    Array.isArray(workdays) && workdays.length > 0 ? workdays : [0, 1, 2, 3, 4, 5, 6]
  );

  const startDate = new Date(startMs);
  let y = startDate.getFullYear();
  let m = startDate.getMonth();
  let d = startDate.getDate();

  let totalDays = 0;
  for (let i = 0; i < 16; i++) {
    const dayStart = new Date(y, m, d, 0, 0, 0, 0);
    const dayStartMs = dayStart.getTime();
    if (dayStartMs >= endMs) break;

    const nextDayStart = new Date(y, m, d + 1, 0, 0, 0, 0);
    const nextDayStartMs = nextDayStart.getTime();

    if (activeSet.has(dayStart.getDay())) {
      let spanStartMs = dayStartMs;
      let spanEndMs = nextDayStartMs;
      if (useWorkHours) {
        spanStartMs = new Date(y, m, d, workStartHour, 0, 0, 0).getTime();
        spanEndMs =
          workEndHour >= 24
            ? nextDayStartMs
            : new Date(y, m, d, workEndHour, 0, 0, 0).getTime();
      }
      const spanLen = spanEndMs - spanStartMs;
      if (spanLen > 0) {
        const overlap = Math.max(0, Math.min(endMs, spanEndMs) - Math.max(startMs, spanStartMs));
        totalDays += overlap / spanLen;
      }
    }

    y = nextDayStart.getFullYear();
    m = nextDayStart.getMonth();
    d = nextDayStart.getDate();
  }

  return totalDays;
}

function classifyPaceStatus(actualUsed, deltaPctRaw, cfg) {
  if (actualUsed >= 0.999) return "exhausted";
  if (deltaPctRaw >= cfg.critOverPct) return "crit";
  if (deltaPctRaw >= cfg.warnOverPct) return "warn";
  if (deltaPctRaw <= -cfg.warnOverPct) return "under";
  return "ok";
}

export function computeWeeklyPacing(bucket, config, nowMs = Date.now()) {
  const cfg = sanitizePacingConfig(config);
  if (!bucket || !bucket.resetsAt) {
    return {
      available: false,
      kind: "weekly",
      reason: bucket && clamp01(bucket.used) <= 0.001 ? "idle" : "no_reset",
      dailyBudgetPct: effectiveDailyBudgetPct(cfg),
      workdayCount: cfg.workdays.length,
    };
  }

  const endMs = Date.parse(bucket.resetsAt);
  if (!Number.isFinite(endMs)) {
    return {
      available: false,
      kind: "weekly",
      reason: "no_reset",
      dailyBudgetPct: effectiveDailyBudgetPct(cfg),
      workdayCount: cfg.workdays.length,
    };
  }

  if (nowMs >= endMs) {
    return {
      available: false,
      kind: "weekly",
      reason: "expired",
      dailyBudgetPct: effectiveDailyBudgetPct(cfg),
      workdayCount: cfg.workdays.length,
    };
  }

  const startMs = endMs - WEEK_MS;
  const clampedNow = Math.max(startMs, Math.min(endMs, nowMs));

  let totalWorkDays = computeActiveWorkDays(
    startMs,
    endMs,
    cfg.workdays,
    cfg.useWorkHours,
    cfg.workStartHour,
    cfg.workEndHour
  );
  let elapsedWorkDays = computeActiveWorkDays(
    startMs,
    clampedNow,
    cfg.workdays,
    cfg.useWorkHours,
    cfg.workStartHour,
    cfg.workEndHour
  );

  if (totalWorkDays <= 0.001) {
    totalWorkDays = 7;
    elapsedWorkDays = ((clampedNow - startMs) / WEEK_MS) * 7;
  }

  const remainingWorkDays = Math.max(0, totalWorkDays - elapsedWorkDays);
  const autoDailyPct = 100 / totalWorkDays;
  const dailyBudgetPct = cfg.dailyBudgetPct !== null ? cfg.dailyBudgetPct : autoDailyPct;

  const expectedUsed = clamp01((elapsedWorkDays * dailyBudgetPct) / 100);
  const expectedRemaining = clamp01(1 - expectedUsed);
  const actualUsed = clamp01(bucket.used);
  const actualRemaining = clamp01(bucket.remaining);
  const deltaUsed = actualUsed - expectedUsed;
  const deltaPct = Math.round(deltaUsed * 100);

  const safeDailyPct = remainingWorkDays >= 0.05 ? (actualRemaining * 100) / remainingWorkDays : null;
  const burnDailyPct = elapsedWorkDays >= 0.08 && actualUsed > 0.005
    ? (actualUsed * 100) / elapsedWorkDays
    : null;
  const projectedEndUsedPct = burnDailyPct !== null ? burnDailyPct * totalWorkDays : null;
  const projectedDaysToFull =
    burnDailyPct !== null && burnDailyPct > 0.1 && actualRemaining > 0.001
      ? (actualRemaining * 100) / burnDailyPct
      : null;
  const willExhaustEarly =
    projectedEndUsedPct !== null && projectedEndUsedPct > 102 && actualRemaining > 0.001;

  const status = classifyPaceStatus(actualUsed, deltaUsed * 100, cfg);

  return {
    available: true,
    kind: "weekly",
    status,
    actualUsed,
    actualRemaining,
    expectedUsed,
    expectedRemaining,
    deltaUsed,
    deltaPct,
    totalWorkDays,
    elapsedWorkDays,
    remainingWorkDays,
    workdayCount: cfg.workdays.length,
    dailyBudgetPct,
    isCustomDaily: cfg.dailyBudgetPct !== null,
    weeklyCapPct: Math.min(100, Math.round(totalWorkDays * dailyBudgetPct)),
    safeDailyPct,
    burnDailyPct,
    projectedEndUsedPct,
    projectedDaysToFull,
    willExhaustEarly,
  };
}

export function computeFiveHPacing(bucket, config, nowMs = Date.now()) {
  const cfg = sanitizePacingConfig(config);
  const targetPct = cfg.fiveHTargetPct;
  const targetHourlyPct = targetPct / 5;

  if (!bucket || !bucket.resetsAt) {
    return {
      available: false,
      kind: "fiveH",
      reason: bucket && clamp01(bucket.used) <= 0.001 ? "idle" : "no_reset",
      targetPct,
      targetHourlyPct,
    };
  }

  const endMs = Date.parse(bucket.resetsAt);
  if (!Number.isFinite(endMs)) {
    return {
      available: false,
      kind: "fiveH",
      reason: "no_reset",
      targetPct,
      targetHourlyPct,
    };
  }

  if (nowMs >= endMs) {
    return {
      available: false,
      kind: "fiveH",
      reason: "expired",
      targetPct,
      targetHourlyPct,
    };
  }

  const startMs = endMs - FIVE_H_MS;
  const elapsedMs = Math.max(0, Math.min(FIVE_H_MS, nowMs - startMs));
  const remainingMs = Math.max(0, endMs - nowMs);
  const elapsedHours = elapsedMs / HOUR_MS;
  const remainingHours = remainingMs / HOUR_MS;

  const expectedUsed = clamp01((elapsedMs / FIVE_H_MS) * (targetPct / 100));
  const expectedRemaining = clamp01(1 - expectedUsed);
  const actualUsed = clamp01(bucket.used);
  const actualRemaining = clamp01(bucket.remaining);
  const deltaUsed = actualUsed - expectedUsed;
  const deltaPct = Math.round(deltaUsed * 100);

  const safeHourlyPct = remainingHours >= 0.05 ? (actualRemaining * 100) / remainingHours : null;
  const burnHourlyPct =
    elapsedHours >= 5 / 60 && actualUsed > 0.005 ? (actualUsed * 100) / elapsedHours : null;
  const projectedDepletionMs =
    burnHourlyPct !== null && burnHourlyPct > 0.1 && actualRemaining > 0.001
      ? ((actualRemaining * 100) / burnHourlyPct) * HOUR_MS
      : null;
  const willExhaustEarly =
    projectedDepletionMs !== null && projectedDepletionMs < remainingMs - 60_000;

  const status = classifyPaceStatus(actualUsed, deltaUsed * 100, cfg);

  return {
    available: true,
    kind: "fiveH",
    status,
    actualUsed,
    actualRemaining,
    expectedUsed,
    expectedRemaining,
    deltaUsed,
    deltaPct,
    elapsedHours,
    remainingHours,
    targetPct,
    targetHourlyPct,
    safeHourlyPct,
    burnHourlyPct,
    projectedDepletionMs,
    willExhaustEarly,
  };
}

export function computeBucketPacing(kind, bucket, config, nowMs = Date.now()) {
  if (kind === "weekly") return computeWeeklyPacing(bucket, config, nowMs);
  return computeFiveHPacing(bucket, config, nowMs);
}

export function paceStatusRank(status) {
  if (status === "exhausted" || status === "crit") return 2;
  if (status === "warn") return 1;
  return 0;
}

export function combinedLevel(remaining, pacing, pacingEnabled = true) {
  const r = clamp01(remaining);
  const baseRank = r <= 0.15 ? 2 : r <= 0.35 ? 1 : 0;
  const paceRank = pacingEnabled && pacing?.available ? paceStatusRank(pacing.status) : 0;
  const rank = Math.max(baseRank, paceRank);
  if (rank >= 2) return "crit";
  if (rank === 1) return "warn";
  return "ok";
}

export function formatRate(num) {
  if (!Number.isFinite(num)) return "0";
  const capped = Math.min(999, Math.max(0, num));
  if (capped >= 10 || Math.abs(capped - Math.round(capped)) < 0.05) {
    return `${Math.round(capped)}`;
  }
  return capped.toFixed(1);
}

export function formatHour(h, timeFormat = "24h") {
  const clamped = Math.round(clamp(h, 0, 24));
  if (timeFormat === "12h") {
    const normalized = clamped % 24;
    const period = normalized >= 12 ? "PM" : "AM";
    const h12 = normalized % 12 === 0 ? 12 : normalized % 12;
    return `${h12}:00 ${period}`;
  }
  return `${String(clamped).padStart(2, "0")}:00`;
}

export function formatHourShort(h, timeFormat = "24h") {
  const clamped = Math.round(clamp(h, 0, 24));
  if (timeFormat === "12h") {
    const normalized = clamped % 24;
    const period = normalized >= 12 ? "PM" : "AM";
    const h12 = normalized % 12 === 0 ? 12 : normalized % 12;
    return `${h12} ${period}`;
  }
  return `${clamped}h`;
}

export function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalMins = Math.max(1, Math.round(ms / 60_000));
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hrs > 0) return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  return `${mins}m`;
}

export function formatPaceBadge(pacing) {
  if (!pacing?.available) return "";
  if (pacing.status === "exhausted") return "Limit hit";
  if (pacing.status === "crit") return `Over +${pacing.deltaPct}%`;
  if (pacing.status === "warn") return `Over +${pacing.deltaPct}%`;
  if (pacing.status === "under") return `${Math.abs(pacing.deltaPct)}% under`;
  return "On pace";
}

export function formatPaceDeltaCompact(pacing) {
  if (!pacing?.available) return "";
  if (pacing.status === "exhausted") return "100%";
  if (pacing.deltaPct > 0) return `+${pacing.deltaPct}`;
  if (pacing.deltaPct < 0) return `${pacing.deltaPct}`;
  return "0";
}

export function formatScheduleSummary(config, timeFormat = "24h") {
  const cfg = sanitizePacingConfig(config);
  const daily = formatRate(effectiveDailyBudgetPct(cfg));
  const hrs = cfg.useWorkHours
    ? timeFormat === "12h"
      ? ` · ${formatHourShort(cfg.workStartHour, "12h")}–${formatHourShort(cfg.workEndHour, "12h")}`
      : ` · ${cfg.workStartHour}–${cfg.workEndHour}h`
    : "";
  return `${cfg.workdays.length}d/wk · ${daily}%/d${hrs}`;
}

export function formatBucketPaceDetail(pacing, mode = "remaining") {
  if (!pacing) return "";
  if (!pacing.available) {
    if (pacing.kind === "weekly") {
      return `Budget: ${formatRate(pacing.dailyBudgetPct)}%/day (${pacing.workdayCount}d/wk) · Waiting for activity`;
    }
    return `Target: ${formatRate(pacing.targetHourlyPct)}%/hr (${pacing.targetPct}% over 5h) · Waiting for activity`;
  }

  const targetVal = Math.round(
    (mode === "used" ? pacing.expectedUsed : pacing.expectedRemaining) * 100
  );
  const metricWord = mode === "used" ? "used" : "left";

  if (pacing.kind === "weekly") {
    const parts = [`Target ${targetVal}% ${metricWord}`];
    if (pacing.safeDailyPct !== null && pacing.remainingWorkDays >= 0.05) {
      const daysLeft = formatRate(pacing.remainingWorkDays);
      parts.push(`Safe ${formatRate(pacing.safeDailyPct)}%/d (${daysLeft}d left)`);
    } else if (pacing.remainingWorkDays < 0.05) {
      parts.push("Workweek complete");
    }
    if (pacing.willExhaustEarly && pacing.projectedDaysToFull !== null) {
      parts.push(`Full in ~${formatRate(pacing.projectedDaysToFull)}d`);
    }
    return parts.join(" · ");
  }

  const parts = [`Target ${targetVal}% ${metricWord}`];
  if (pacing.safeHourlyPct !== null) {
    parts.push(`Safe ${formatRate(pacing.safeHourlyPct)}%/hr`);
  }
  if (pacing.willExhaustEarly && pacing.projectedDepletionMs !== null) {
    parts.push(`Full in ~${formatDurationShort(pacing.projectedDepletionMs)}`);
  }
  return parts.join(" · ");
}

export function formatTooltipPace(pacing) {
  if (!pacing?.available) return "";
  if (pacing.status === "exhausted") return "limit hit";
  if (pacing.status === "crit" || pacing.status === "warn") {
    return `+${pacing.deltaPct}% over pace`;
  }
  if (pacing.status === "under") {
    return `${Math.abs(pacing.deltaPct)}% under pace`;
  }
  return "on pace";
}
