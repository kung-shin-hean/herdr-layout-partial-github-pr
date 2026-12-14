import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  agents,
  checking,
  closeOverlay,
  layout,
  layoutOptions,
  nextCommand,
  openOverlay,
  props,
  run,
  settings,
  theme,
  window,
} from "herdr";
import {
  clamp01,
  fetchAntigravityQuota,
  fetchClaudeQuota,
  formatCountdown,
  formatLocalReset,
  formatTimeAgo,
} from "./providers.js";
import {
  WEEKDAY_ORDER,
  WEEKLY_PRESETS,
  buildTimeFormatPatch,
  combinedLevel,
  computeBucketPacing,
  defaultPacingConfig,
  effectiveDailyBudgetPct,
  formatBucketPaceDetail,
  formatHour,
  formatPaceBadge,
  formatPaceDeltaCompact,
  formatRate,
  formatScheduleSummary,
  formatTooltipPace,
  resolveTimeFormat,
} from "./pacing.js";
import {
  loadCachedState,
  loadPacingConfig,
  publishSharedState,
  readSharedPacingConfig,
  readSharedState,
  saveCachedState,
  savePacingConfig,
} from "./state.js";

const POLL_MS = 120_000;
const TICK_MS = 30_000;
const AGENT_DEBOUNCE_MS = 3_000;
const AGENT_MIN_GAP_MS = 20_000;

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

function isLightHex(color) {
  const hex = hex6(color, "#1b1b1e");
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 140;
}

function findNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findNode(child, id);
      if (hit) return hit;
    }
  }
  return null;
}

function levelColor(remaining, pacing, pacingOn, t) {
  const lvl = combinedLevel(remaining, pacing, pacingOn);
  if (lvl === "crit") return t.ansi1;
  if (lvl === "warn") return t.working;
  return t.ansi2;
}

function paceStatusColor(status, t) {
  if (status === "exhausted" || status === "crit") return t.ansi1;
  if (status === "warn") return t.working;
  return t.ansi2;
}

function claudeBrandColor(t) {
  return isLightHex(t.background) ? "#c25e3e" : "#d97757";
}

function metricMode() {
  return layoutOptions()?.usage_metric === "used" ? "used" : "remaining";
}

function isPacingActive(pacingCfg) {
  return layoutOptions()?.usage_pacing !== "off" && pacingCfg?.enabled !== false;
}

function layoutTimeFormat() {
  return layoutOptions()?.usage_time_format === "12h" ? "12h" : "24h";
}

function activeTimeFormat(pacingCfg) {
  return resolveTimeFormat(pacingCfg, layoutTimeFormat());
}

function displayFraction(bucket, mode) {
  if (!bucket) return 0;
  return mode === "used" ? clamp01(bucket.used) : clamp01(bucket.remaining);
}

function expectedFraction(pacing, mode) {
  if (!pacing?.available) return null;
  return mode === "used" ? clamp01(pacing.expectedUsed) : clamp01(pacing.expectedRemaining);
}

function displayPercent(bucket, mode) {
  return Math.round(displayFraction(bucket, mode) * 100);
}

function sameDaySet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((d) => setA.has(d));
}

function buildSocketTooltip(provider, mode, pacingCfg, pacingOn, nowMs, timeFormat = "24h") {
  if (!provider) return "Click for details";
  if (provider.status === "loading" && !provider.fiveH) {
    return `${provider.label}: fetching 5h & weekly quota…`;
  }
  if (provider.status === "error" && !provider.fiveH) {
    return `${provider.label}: ${provider.error || "unavailable"} (click to retry)`;
  }
  const word = mode === "used" ? "used" : "left";
  const parts = [];
  if (provider.fiveH) {
    const cd = formatCountdown(provider.fiveH.resetsAt, nowMs);
    const fivePace = pacingOn
      ? formatTooltipPace(computeBucketPacing("fiveH", provider.fiveH, pacingCfg, nowMs))
      : "";
    const meta = [cd, fivePace].filter(Boolean).join(", ");
    parts.push(`5h ${displayPercent(provider.fiveH, mode)}% ${word}${meta ? ` (${meta})` : ""}`);
  }
  if (provider.weekly) {
    const cd = formatCountdown(provider.weekly.resetsAt, nowMs);
    const weekPace = pacingOn
      ? formatTooltipPace(computeBucketPacing("weekly", provider.weekly, pacingCfg, nowMs))
      : "";
    const meta = [cd, weekPace].filter(Boolean).join(", ");
    parts.push(`Wk ${displayPercent(provider.weekly, mode)}% ${word}${meta ? ` (${meta})` : ""}`);
  }
  const sched = pacingOn ? ` · ${formatScheduleSummary(pacingCfg, timeFormat)}` : "";
  return `${provider.label} · ${parts.join(" · ")}${sched} — click for details`;
}

export default class QuotaStatusLine extends View {
  init(_props, cx) {
    const p = props();
    if (p?.popoverSocket) {
      this.popoverSocket = p.popoverSocket;
      this.showPacingSettings = p.popoverSocket === "pacing";
      this.focus = cx.focus_handle();
      if (!checking()) this.focus.focus();
      return;
    }

    this.popoverSocket = null;
    this.showPacingSettings = false;
    this.barWidthPx = null;
    this.pollTimer = null;
    this.tickTimer = null;
    this.agentRefreshTimer = null;
    this.inFlight = false;
    this.prevWorking = new Set();
    this.lastLayoutTimeFormat = layoutTimeFormat();
    this.state = loadCachedState();

    if (checking()) return;

    publishSharedState(this.state);
    const initialPacing = loadPacingConfig();
    if (
      initialPacing.timeFormatLayoutBase &&
      initialPacing.timeFormatLayoutBase !== this.lastLayoutTimeFormat
    ) {
      savePacingConfig({ ...initialPacing, timeFormat: null, timeFormatLayoutBase: null });
    } else {
      savePacingConfig(initialPacing);
    }
    this.startTimers(cx);
    this.listenCommands(cx);
    this.refreshAll(cx);
  }

  startTimers(cx) {
    if (!this.pollTimer) {
      this.pollTimer = cx.timer.every(POLL_MS, (cx) => {
        if (window()?.visible === false) {
          this.stopTimers();
          return;
        }
        this.refreshAll(cx);
      });
    }
    if (!this.tickTimer) {
      this.tickTimer = cx.timer.every(TICK_MS, (cx) => {
        if (window()?.visible === false) {
          this.stopTimers();
          return;
        }
        cx.notify();
      });
    }
  }

  stopTimers() {
    this.pollTimer?.cancel();
    this.pollTimer = null;
    this.tickTimer?.cancel();
    this.tickTimer = null;
  }

  setTimeFormat(nextFormat, cx) {
    const current = readSharedPacingConfig();
    savePacingConfig({
      ...current,
      ...buildTimeFormatPatch(nextFormat, layoutTimeFormat()),
    });
    cx?.notify();
  }

  toggleTimeFormat(cx) {
    const current = readSharedPacingConfig();
    const next = activeTimeFormat(current) === "12h" ? "24h" : "12h";
    this.setTimeFormat(next, cx);
  }

  syncLayoutTimeFormat(cx) {
    const layoutFmt = layoutTimeFormat();
    if (this.lastLayoutTimeFormat === layoutFmt) return;
    this.lastLayoutTimeFormat = layoutFmt;
    const cur = readSharedPacingConfig();
    if (cur.timeFormat !== null) {
      cx.spawn(async () => {
        const latest = readSharedPacingConfig();
        if (latest.timeFormat !== null) {
          savePacingConfig({ ...latest, timeFormat: null, timeFormatLayoutBase: null });
        }
      });
    }
  }

  listenCommands(cx) {
    cx.spawn(async (cx) => {
      while (true) {
        const cmd = await nextCommand();
        if (!cmd) break;
        if (cmd === "refresh" || cmd === "partial-github-pr-status.refresh") {
          this.refreshAll(cx);
        } else if (cmd === "pacing" || cmd === "partial-github-pr-status.pacing") {
          this.openSocketPopover("pacing");
        } else if (
          cmd === "toggle-time-format" ||
          cmd === "partial-github-pr-status.toggle-time-format"
        ) {
          this.toggleTimeFormat(cx);
        }
      }
    });
  }

  scheduleAgentRefresh(cx) {
    if (checking() || this.agentRefreshTimer) return;
    const now = Date.now();
    if (this.state.lastRefreshAt && now - this.state.lastRefreshAt < AGENT_MIN_GAP_MS) {
      return;
    }
    this.agentRefreshTimer = cx.timer.after(AGENT_DEBOUNCE_MS, (cx) => {
      this.agentRefreshTimer = null;
      this.refreshAll(cx);
    });
  }

  trackAgents(cx) {
    if (checking()) return;
    const list = agents() || [];
    const workingNow = new Set();
    for (const a of list) {
      if (a?.address && a.status === "working") {
        workingNow.add(a.address);
      }
    }
    let finished = false;
    for (const addr of this.prevWorking) {
      if (!workingNow.has(addr)) {
        finished = true;
        break;
      }
    }
    this.prevWorking = workingNow;
    if (finished) {
      this.scheduleAgentRefresh(cx);
    }
  }

  refreshAll(cx) {
    if (checking() || this.inFlight) return;
    this.inFlight = true;
    this.state.refreshing = true;
    publishSharedState(this.state);
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const [agyRes, claudeRes] = await Promise.allSettled([
          fetchAntigravityQuota(),
          fetchClaudeQuota(),
        ]);

        if (agyRes.status === "fulfilled") {
          this.state.antigravity = agyRes.value;
        } else {
          const prev = this.state.antigravity;
          this.state.antigravity = {
            ...prev,
            status: prev?.fiveH ? "ok" : "error",
            error: agyRes.reason?.message || "agy usage unavailable",
          };
        }

        if (claudeRes.status === "fulfilled") {
          this.state.claude = claudeRes.value;
        } else {
          const prev = this.state.claude;
          this.state.claude = {
            ...prev,
            status: prev?.fiveH ? "ok" : "error",
            error: claudeRes.reason?.message || "Claude usage unavailable",
          };
        }

        this.state.lastRefreshAt = Date.now();
        saveCachedState(this.state);
      } finally {
        this.inFlight = false;
        this.state.refreshing = false;
        publishSharedState(this.state);
        cx.notify();
      }
    });
  }

  openSocketPopover(socketKey) {
    if (checking()) return;
    let width = 384;
    let height = 220;
    if (socketKey === "pacing") {
      height = 548;
    } else if (socketKey === "antigravity") {
      const groupCount = Math.max(1, this.state.antigravity?.groups?.length || 2);
      height = Math.min(520, Math.max(330, 114 + groupCount * 172));
    } else if (socketKey === "claude") {
      const groupCount = Math.max(1, this.state.claude?.groups?.length || 1);
      height = Math.min(500, Math.max(330, 114 + groupCount * 172));
    } else {
      width = 356;
      height = 176;
    }

    openOverlay({
      mod: "partial-github-pr-status",
      kind: "popup",
      width,
      height,
      at: "pointer",
      props: { popoverSocket: socketKey },
    });
  }

  renderProgressWindow(label, windowKind, bucket, opts, t, monoFont, nowMs) {
    const { mode, barW, showReset, showPaceDelta, pacingCfg, pacingOn } = opts;
    const pacing = pacingOn ? computeBucketPacing(windowKind, bucket, pacingCfg, nowMs) : null;
    const frac = displayFraction(bucket, mode);
    const pct = Math.round(frac * 100);
    const fillPx = Math.max(0, Math.min(barW, Math.round(frac * barW)));
    const col = levelColor(bucket.remaining, pacing, pacingOn, t);
    const countdown = showReset ? formatCountdown(bucket.resetsAt, nowMs) : "";

    const expFrac = pacingOn ? expectedFraction(pacing, mode) : null;
    const markerPx =
      expFrac !== null ? Math.max(0, Math.min(barW - 2, Math.round(expFrac * barW) - 1)) : null;

    const showDelta =
      showPaceDelta &&
      pacingOn &&
      pacing?.available &&
      (pacing.status === "warn" || pacing.status === "crit");
    const deltaLabel = showDelta ? formatPaceDeltaCompact(pacing) : "";
    const deltaCol = showDelta ? paceStatusColor(pacing.status, t) : t.dim;

    return h_flex()
      .items_center()
      .gap(5)
      .flex_none()
      .child(div().text_size(10).font_medium().text_color(t.dim).child(label))
      .child(
        div()
          .relative()
          .w(barW)
          .h(11)
          .flex_none()
          .child(
            div()
              .absolute()
              .left(0)
              .top(3)
              .w(barW)
              .h(5)
              .rounded(3)
              .bg(t.raised)
              .overflow_hidden()
              .when(fillPx > 0, (el) => el.child(div().w(fillPx).h_full().rounded(3).bg(col)))
          )
          .when(markerPx !== null, (el) =>
            el.child(
              div()
                .absolute()
                .left(markerPx)
                .top(1)
                .w(2)
                .h(9)
                .rounded(1)
                .bg(t.foreground)
            )
          )
      )
      .child(
        div()
          .text_size(11)
          .font_semibold()
          .text_color(col)
          .when(Boolean(monoFont), (el) => el.font_family(monoFont))
          .child(`${pct}%`)
      )
      .when(Boolean(deltaLabel), (el) =>
        el.child(
          div()
            .text_size(9.5)
            .font_semibold()
            .text_color(deltaCol)
            .when(Boolean(monoFont), (el) => el.font_family(monoFont))
            .child(deltaLabel)
        )
      )
      .when(Boolean(countdown), (el) =>
        el.child(
          div()
            .text_size(10)
            .text_color(t.dim)
            .when(Boolean(monoFont), (el) => el.font_family(monoFont))
            .child(countdown)
        )
      );
  }

  renderActiveSocket(id, iconPath, iconColor, label, provider, opts, t, monoFont, nowMs) {
    const { mode, showReset, compactLabel, pacingCfg, pacingOn, timeFormat } = opts;
    const tip = buildSocketTooltip(provider, mode, pacingCfg, pacingOn, nowMs, timeFormat);
    const shownLabel = compactLabel && id === "antigravity" ? "Agy" : label;
    const hasData = Boolean(provider?.fiveH || provider?.weekly);

    const onClick = (_e, cx) => {
      if (!hasData && provider?.status === "error") {
        this.refreshAll(cx);
        return;
      }
      this.openSocketPopover(id);
    };

    let rightContent;
    if (hasData) {
      rightContent = h_flex()
        .items_center()
        .gap(showReset ? 10 : 8)
        .flex_none()
        .when(Boolean(provider.fiveH), (el) =>
          el.child(this.renderProgressWindow("5h", "fiveH", provider.fiveH, opts, t, monoFont, nowMs))
        )
        .when(Boolean(provider.weekly), (el) =>
          el.child(this.renderProgressWindow("Wk", "weekly", provider.weekly, opts, t, monoFont, nowMs))
        );
    } else if (provider?.status === "error") {
      const shortErr = (provider.error || "Unavailable").slice(0, 32);
      rightContent = h_flex()
        .items_center()
        .gap(5)
        .min_w(0)
        .child(div().size(6).rounded(3).flex_none().bg(t.ansi1))
        .child(div().text_size(10.5).text_color(t.ansi1).truncate().child(shortErr));
    } else {
      rightContent = h_flex()
        .items_center()
        .gap(5)
        .flex_none()
        .child(svg("mods/partial-github-pr-status/refresh.svg").size(11).text_color(t.dim).spin(900))
        .child(div().text_size(10.5).text_color(t.dim).child("Loading…"));
    }

    return h_flex()
      .id(`quota-socket-${id}`)
      .flex_1()
      .min_w(0)
      .h(24)
      .px(9)
      .gap(8)
      .items_center()
      .justify_between()
      .rounded(7)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).border_color(t.dim))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .flex_none()
          .child(svg(iconPath).size(13).flex_none().text_color(iconColor))
          .child(div().text_size(11).font_semibold().text_color(t.foreground).child(shownLabel))
      )
      .child(rightContent);
  }

  renderEmptySocket(t) {
    return h_flex()
      .id("quota-socket-empty")
      .flex_1()
      .min_w(0)
      .h(24)
      .px(9)
      .gap(6)
      .items_center()
      .justify_center()
      .rounded(7)
      .border_1()
      .border_dashed()
      .border_color(alpha(t.border, "cc"))
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.border_color(t.dim).text_color(t.muted))
      .tooltip("Reserved 3rd provider socket (Rule of 3)")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => this.openSocketPopover("empty"))
      .child(svg("mods/partial-github-pr-status/plus.svg").size(11).flex_none())
      .child(div().text_size(11).font_medium().truncate().child("Slot 3 · Empty"));
  }

  renderPopoverBucket(title, windowKind, bucket, mode, pacingCfg, pacingOn, timeFormat, t, monoFont, nowMs) {
    if (!bucket) return null;
    const trackW = 326;
    const pacing = pacingOn ? computeBucketPacing(windowKind, bucket, pacingCfg, nowMs) : null;
    const frac = displayFraction(bucket, mode);
    const pct = Math.round(frac * 100);
    const fillPx = Math.max(0, Math.min(trackW, Math.round(frac * trackW)));
    const col = levelColor(bucket.remaining, pacing, pacingOn, t);
    const metricWord = mode === "used" ? "used" : "remaining";
    const cd = formatCountdown(bucket.resetsAt, nowMs);
    const localReset = formatLocalReset(bucket.resetsAt, nowMs, timeFormat);
    const resetLine = cd ? `Resets in ${cd} · ${localReset}` : localReset;

    const expFrac = pacingOn ? expectedFraction(pacing, mode) : null;
    const markerPx =
      expFrac !== null ? Math.max(0, Math.min(trackW - 2, Math.round(expFrac * trackW) - 1)) : null;

    const badgeText = pacingOn && pacing?.available ? formatPaceBadge(pacing) : "";
    const badgeColor = pacing?.available ? paceStatusColor(pacing.status, t) : t.dim;
    const paceDetail = pacingOn ? formatBucketPaceDetail(pacing, mode) : "";
    const paceDetailColor =
      pacing?.available && (pacing.status === "crit" || pacing.status === "exhausted")
        ? t.ansi1
        : pacing?.available && pacing.status === "warn"
        ? t.working
        : t.muted;

    return v_flex()
      .w_full()
      .gap(4)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap(6)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .min_w(0)
              .child(div().text_size(11.5).text_color(t.muted).child(title))
              .when(Boolean(badgeText), (el) =>
                el.child(
                  div()
                    .px(6)
                    .py(1)
                    .rounded(9)
                    .bg(alpha(badgeColor, "22"))
                    .border_1()
                    .border_color(alpha(badgeColor, "66"))
                    .text_size(9.5)
                    .font_semibold()
                    .text_color(badgeColor)
                    .child(badgeText)
                )
              )
          )
          .child(
            div()
              .text_size(11.5)
              .font_semibold()
              .text_color(col)
              .flex_none()
              .when(Boolean(monoFont), (el) => el.font_family(monoFont))
              .child(`${pct}% ${metricWord}`)
          )
      )
      .child(
        div()
          .relative()
          .w(trackW)
          .h(14)
          .child(
            div()
              .absolute()
              .left(0)
              .top(4)
              .w(trackW)
              .h(6)
              .rounded(3)
              .bg(t.raised)
              .overflow_hidden()
              .when(fillPx > 0, (el) => el.child(div().w(fillPx).h_full().rounded(3).bg(col)))
          )
          .when(markerPx !== null, (el) =>
            el.child(
              div()
                .absolute()
                .left(markerPx)
                .top(1)
                .w(2)
                .h(12)
                .rounded(1)
                .bg(t.foreground)
            )
          )
      )
      .when(Boolean(paceDetail), (el) =>
        el.child(div().text_size(10.5).text_color(paceDetailColor).child(paceDetail))
      )
      .child(div().text_size(10).text_color(t.dim).child(resetLine));
  }

  renderStepButton(id, label, disabled, onClick, t) {
    return div()
      .id(id)
      .h(22)
      .min_w(24)
      .px(6)
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .text_size(10.5)
      .font_medium()
      .text_color(disabled ? t.dim : t.foreground)
      .when(disabled, (el) => el.opacity(0.45))
      .when(!disabled, (el) =>
        el.cursor_pointer().hover((s) => s.bg(t.hover).border_color(t.dim)).on_click(onClick)
      )
      .child(label);
  }

  renderSegmentPill(id, label, active, onClick, t) {
    return div()
      .id(id)
      .h(22)
      .px(8)
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .bg(active ? alpha(t.accent, "26") : t.raised)
      .border_1()
      .border_color(active ? t.accent : t.border)
      .text_size(10.5)
      .font_medium()
      .text_color(active ? t.accent : t.muted)
      .cursor_pointer()
      .hover((s) => s.border_color(active ? t.accent : t.dim).text_color(active ? t.accent : t.foreground))
      .on_click(onClick)
      .child(label);
  }

  renderPacingSettingsPopover(t, close, header, wrap, monoFont) {
    const cfg = readSharedPacingConfig();
    const timeFmt = activeTimeFormat(cfg);
    const layoutOff = layoutOptions()?.usage_pacing === "off";
    const autoDaily = 100 / Math.max(1, cfg.workdays.length);
    const activeDaily = effectiveDailyBudgetPct(cfg);
    const weeklyTotal = Math.round(cfg.workdays.length * activeDaily);
    const isCustomDaily = cfg.dailyBudgetPct !== null;
    const fiveHRate = cfg.fiveHTargetPct / 5;
    const fiveHBuffer = Math.max(0, 100 - cfg.fiveHTargetPct);
    const workSpanHours = Math.max(1, cfg.workEndHour - cfg.workStartHour);

    const update = (patch, cx) => {
      savePacingConfig({ ...readSharedPacingConfig(), ...patch });
      cx.notify();
    };

    const toggleDay = (day, cx) => {
      const current = readSharedPacingConfig();
      const exists = current.workdays.includes(day);
      if (exists && current.workdays.length <= 1) return;
      const nextDays = exists
        ? current.workdays.filter((d) => d !== day)
        : [...current.workdays, day];
      savePacingConfig({ ...current, workdays: nextDays });
      cx.notify();
    };

    const canGoBack = this.popoverSocket && this.popoverSocket !== "pacing";
    const subtitle = layoutOff
      ? "Disabled in Layout Options (Quota pacing: Off)"
      : formatScheduleSummary(cfg, timeFmt);

    const masterRow = h_flex()
      .w_full()
      .px(10)
      .py(8)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .items_center()
      .justify_between()
      .gap(8)
      .child(
        v_flex()
          .gap(1)
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("Pacing indicators"))
          .child(
            div()
              .text_size(10)
              .text_color(layoutOff ? t.working : t.dim)
              .child(
                layoutOff
                  ? "Enable 'Quota pacing' in Layout Options to display"
                  : "Show target ticks & overuse alerts on 5h and weekly bars"
              )
          )
      )
      .child(
        h_flex()
          .gap(4)
          .flex_none()
          .child(
            this.renderSegmentPill("pace-toggle-on", "On", cfg.enabled, (_e, cx) =>
              update({ enabled: true }, cx), t
            )
          )
          .child(
            this.renderSegmentPill("pace-toggle-off", "Off", !cfg.enabled, (_e, cx) =>
              update({ enabled: false }, cx), t
            )
          )
      );

    const timeFormatRow = h_flex()
      .w_full()
      .px(10)
      .py(8)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .items_center()
      .justify_between()
      .gap(8)
      .child(
        v_flex()
          .gap(1)
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("Time format"))
          .child(
            div()
              .text_size(10)
              .text_color(t.dim)
              .child("Reset times & work hours (e.g. 14:30 vs 2:30 PM)")
          )
      )
      .child(
        h_flex()
          .gap(4)
          .flex_none()
          .child(
            this.renderSegmentPill("pace-time-24h", "24h", timeFmt === "24h", (_e, cx) =>
              this.setTimeFormat("24h", cx), t
            )
          )
          .child(
            this.renderSegmentPill("pace-time-12h", "12h AM/PM", timeFmt === "12h", (_e, cx) =>
              this.setTimeFormat("12h", cx), t
            )
          )
      );

    const weeklyCard = v_flex()
      .w_full()
      .p(10)
      .gap(8)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("Weekly Schedule"))
          .child(
            div()
              .text_size(10.5)
              .font_medium()
              .text_color(t.accent)
              .when(Boolean(monoFont), (el) => el.font_family(monoFont))
              .child(
                `${cfg.workdays.length}d × ${formatRate(activeDaily)}%/d = ${Math.min(100, weeklyTotal)}%`
              )
          )
      )
      .child(
        h_flex()
          .w_full()
          .gap(4)
          .children(
            WEEKLY_PRESETS.map((preset) => {
              const active = !isCustomDaily && sameDaySet(cfg.workdays, preset.workdays);
              return div()
                .id(`pace-preset-${preset.id}`)
                .flex_1()
                .h(22)
                .flex()
                .items_center()
                .justify_center()
                .rounded(5)
                .bg(active ? alpha(t.accent, "26") : t.raised)
                .border_1()
                .border_color(active ? t.accent : t.border)
                .text_size(10)
                .font_medium()
                .text_color(active ? t.accent : t.muted)
                .cursor_pointer()
                .hover((s) =>
                  s
                    .border_color(active ? t.accent : t.dim)
                    .text_color(active ? t.accent : t.foreground)
                )
                .on_click((_e, cx) =>
                  update({ workdays: [...preset.workdays], dailyBudgetPct: null }, cx)
                )
                .child(preset.label);
            })
          )
      )
      .child(
        v_flex()
          .w_full()
          .gap(4)
          .child(div().text_size(10).text_color(t.dim).child("Workdays (pace pauses on off-days)"))
          .child(
            h_flex()
              .w_full()
              .gap(4)
              .children(
                WEEKDAY_ORDER.map(({ day, label }) => {
                  const active = cfg.workdays.includes(day);
                  return div()
                    .id(`pace-day-${day}`)
                    .flex_1()
                    .h(24)
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(5)
                    .bg(active ? alpha(t.accent, "26") : t.raised)
                    .border_1()
                    .border_color(active ? t.accent : t.border)
                    .text_size(10.5)
                    .font_semibold()
                    .text_color(active ? t.accent : t.dim)
                    .cursor_pointer()
                    .hover((s) =>
                      s
                        .border_color(active ? t.accent : t.dim)
                        .text_color(active ? t.accent : t.foreground)
                    )
                    .on_click((_e, cx) => toggleDay(day, cx))
                    .child(label);
                })
              )
          )
      )
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap(6)
          .child(div().text_size(10.5).text_color(t.muted).child("Daily budget"))
          .child(
            h_flex()
              .gap(4)
              .child(
                this.renderSegmentPill(
                  "pace-daily-auto",
                  `Auto (${formatRate(autoDaily)}%)`,
                  !isCustomDaily,
                  (_e, cx) => update({ dailyBudgetPct: null }, cx),
                  t
                )
              )
              .child(
                this.renderSegmentPill(
                  "pace-daily-custom",
                  "Custom",
                  isCustomDaily,
                  (_e, cx) => update({ dailyBudgetPct: Math.round(activeDaily) }, cx),
                  t
                )
              )
          )
      )
      .when(isCustomDaily, (el) =>
        el.child(
          h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .pt(2)
            .child(
              div()
                .text_size(10)
                .text_color(weeklyTotal > 100 ? t.working : t.dim)
                .child(
                  weeklyTotal > 100
                    ? `Caps at 100% after ${(100 / activeDaily).toFixed(1)} workdays`
                    : `${weeklyTotal}% weekly target (${100 - weeklyTotal}% reserve)`
                )
            )
            .child(
              h_flex()
                .items_center()
                .gap(4)
                .child(
                  this.renderStepButton(
                    "pace-daily-m5",
                    "-5",
                    cfg.dailyBudgetPct <= 1,
                    (_e, cx) => update({ dailyBudgetPct: Math.max(1, cfg.dailyBudgetPct - 5) }, cx),
                    t
                  )
                )
                .child(
                  this.renderStepButton(
                    "pace-daily-m1",
                    "-1",
                    cfg.dailyBudgetPct <= 1,
                    (_e, cx) => update({ dailyBudgetPct: Math.max(1, cfg.dailyBudgetPct - 1) }, cx),
                    t
                  )
                )
                .child(
                  div()
                    .min_w(38)
                    .flex()
                    .justify_center()
                    .text_size(11)
                    .font_semibold()
                    .text_color(t.foreground)
                    .when(Boolean(monoFont), (e) => e.font_family(monoFont))
                    .child(`${cfg.dailyBudgetPct}%`)
                )
                .child(
                  this.renderStepButton(
                    "pace-daily-p1",
                    "+1",
                    cfg.dailyBudgetPct >= 100,
                    (_e, cx) => update({ dailyBudgetPct: Math.min(100, cfg.dailyBudgetPct + 1) }, cx),
                    t
                  )
                )
                .child(
                  this.renderStepButton(
                    "pace-daily-p5",
                    "+5",
                    cfg.dailyBudgetPct >= 100,
                    (_e, cx) => update({ dailyBudgetPct: Math.min(100, cfg.dailyBudgetPct + 5) }, cx),
                    t
                  )
                )
            )
        )
      )
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap(6)
          .child(div().text_size(10.5).text_color(t.muted).child("Active hours"))
          .child(
            h_flex()
              .gap(4)
              .child(
                this.renderSegmentPill(
                  "pace-hrs-full",
                  "Full day (24h)",
                  !cfg.useWorkHours,
                  (_e, cx) => update({ useWorkHours: false }, cx),
                  t
                )
              )
              .child(
                this.renderSegmentPill(
                  "pace-hrs-custom",
                  "Work hours",
                  cfg.useWorkHours,
                  (_e, cx) => update({ useWorkHours: true }, cx),
                  t
                )
              )
          )
      )
      .when(cfg.useWorkHours, (el) =>
        el.child(
          v_flex()
            .w_full()
            .gap(4)
            .pt(2)
            .child(
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .child(
                  h_flex()
                    .items_center()
                    .gap(4)
                    .child(div().text_size(10).text_color(t.dim).child("Start"))
                    .child(
                      this.renderStepButton(
                        "pace-start-m",
                        "-",
                        cfg.workStartHour <= 0,
                        (_e, cx) => update({ workStartHour: Math.max(0, cfg.workStartHour - 1) }, cx),
                        t
                      )
                    )
                    .child(
                      div()
                        .min_w(timeFmt === "12h" ? 56 : 36)
                        .flex()
                        .justify_center()
                        .text_size(10.5)
                        .font_semibold()
                        .text_color(t.foreground)
                        .when(Boolean(monoFont), (e) => e.font_family(monoFont))
                        .child(formatHour(cfg.workStartHour, timeFmt))
                    )
                    .child(
                      this.renderStepButton(
                        "pace-start-p",
                        "+",
                        cfg.workStartHour >= cfg.workEndHour - 1,
                        (_e, cx) =>
                          update(
                            { workStartHour: Math.min(cfg.workEndHour - 1, cfg.workStartHour + 1) },
                            cx
                          ),
                        t
                      )
                    )
                )
                .child(
                  h_flex()
                    .items_center()
                    .gap(4)
                    .child(div().text_size(10).text_color(t.dim).child("End"))
                    .child(
                      this.renderStepButton(
                        "pace-end-m",
                        "-",
                        cfg.workEndHour <= cfg.workStartHour + 1,
                        (_e, cx) =>
                          update(
                            { workEndHour: Math.max(cfg.workStartHour + 1, cfg.workEndHour - 1) },
                            cx
                          ),
                        t
                      )
                    )
                    .child(
                      div()
                        .min_w(timeFmt === "12h" ? 56 : 36)
                        .flex()
                        .justify_center()
                        .text_size(10.5)
                        .font_semibold()
                        .text_color(t.foreground)
                        .when(Boolean(monoFont), (e) => e.font_family(monoFont))
                        .child(formatHour(cfg.workEndHour, timeFmt))
                    )
                    .child(
                      this.renderStepButton(
                        "pace-end-p",
                        "+",
                        cfg.workEndHour >= 24,
                        (_e, cx) => update({ workEndHour: Math.min(24, cfg.workEndHour + 1) }, cx),
                        t
                      )
                    )
                )
            )
            .child(
              div()
                .text_size(10)
                .text_color(t.dim)
                .child(`${workSpanHours}h/workday · weekly pace pauses outside these hours`)
            )
        )
      );

    const fiveHCard = v_flex()
      .w_full()
      .p(10)
      .gap(6)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("5-Hour Window"))
          .child(
            div()
              .text_size(10.5)
              .font_medium()
              .text_color(t.accent)
              .when(Boolean(monoFont), (el) => el.font_family(monoFont))
              .child(
                fiveHBuffer > 0
                  ? `${formatRate(fiveHRate)}%/hr · ${fiveHBuffer}% buffer`
                  : `${formatRate(fiveHRate)}%/hr · linear`
              )
          )
      )
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .child(div().text_size(10.5).text_color(t.muted).child("Target budget over 5h"))
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .child(
                this.renderStepButton(
                  "pace-5h-m",
                  "-5",
                  cfg.fiveHTargetPct <= 20,
                  (_e, cx) => update({ fiveHTargetPct: Math.max(20, cfg.fiveHTargetPct - 5) }, cx),
                  t
                )
              )
              .child(
                div()
                  .min_w(38)
                  .flex()
                  .justify_center()
                  .text_size(11)
                  .font_semibold()
                  .text_color(t.foreground)
                  .when(Boolean(monoFont), (e) => e.font_family(monoFont))
                  .child(`${cfg.fiveHTargetPct}%`)
              )
              .child(
                this.renderStepButton(
                  "pace-5h-p",
                  "+5",
                  cfg.fiveHTargetPct >= 100,
                  (_e, cx) => update({ fiveHTargetPct: Math.min(100, cfg.fiveHTargetPct + 5) }, cx),
                  t
                )
              )
          )
      );

    const thresholdsCard = v_flex()
      .w_full()
      .p(10)
      .gap(6)
      .rounded(8)
      .bg(t.surface)
      .border_1()
      .border_color(t.border)
      .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("Overuse Alerts"))
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .child(div().text_size(10.5).text_color(t.working).child("Warn"))
              .child(
                this.renderStepButton(
                  "pace-warn-m",
                  "-",
                  cfg.warnOverPct <= 2,
                  (_e, cx) => update({ warnOverPct: Math.max(2, cfg.warnOverPct - 1) }, cx),
                  t
                )
              )
              .child(
                div()
                  .min_w(32)
                  .flex()
                  .justify_center()
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .when(Boolean(monoFont), (e) => e.font_family(monoFont))
                  .child(`+${cfg.warnOverPct}%`)
              )
              .child(
                this.renderStepButton(
                  "pace-warn-p",
                  "+",
                  cfg.warnOverPct >= cfg.critOverPct - 1,
                  (_e, cx) =>
                    update(
                      { warnOverPct: Math.min(cfg.critOverPct - 1, cfg.warnOverPct + 1) },
                      cx
                    ),
                  t
                )
              )
          )
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .child(div().text_size(10.5).text_color(t.ansi1).child("Crit"))
              .child(
                this.renderStepButton(
                  "pace-crit-m",
                  "-",
                  cfg.critOverPct <= cfg.warnOverPct + 1,
                  (_e, cx) =>
                    update(
                      { critOverPct: Math.max(cfg.warnOverPct + 1, cfg.critOverPct - 5) },
                      cx
                    ),
                  t
                )
              )
              .child(
                div()
                  .min_w(36)
                  .flex()
                  .justify_center()
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .when(Boolean(monoFont), (e) => e.font_family(monoFont))
                  .child(`+${cfg.critOverPct}%`)
              )
              .child(
                this.renderStepButton(
                  "pace-crit-p",
                  "+",
                  cfg.critOverPct >= 50,
                  (_e, cx) => update({ critOverPct: Math.min(50, cfg.critOverPct + 5) }, cx),
                  t
                )
              )
          )
      );

    const footer = h_flex()
      .w_full()
      .pt(8)
      .border_t_1()
      .border_color(t.border)
      .items_center()
      .justify_between()
      .child(
        div()
          .id("pace-reset-defaults")
          .text_size(10.5)
          .text_color(t.dim)
          .cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => {
            savePacingConfig(defaultPacingConfig());
            cx.notify();
          })
          .child("Reset defaults")
      )
      .child(
        div()
          .id("pace-done-btn")
          .text_size(10.5)
          .font_medium()
          .text_color(t.accent)
          .cursor_pointer()
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => {
            if (canGoBack) {
              this.showPacingSettings = false;
              cx.notify();
            } else {
              close();
            }
          })
          .child(canGoBack ? "← Back to quota" : "Done")
      );

    return wrap([
      header("mods/partial-github-pr-status/sliders.svg", t.accent, "Usage Pacing", subtitle),
      v_flex()
        .id("pace-settings-scroll")
        .flex_1()
        .min_h(0)
        .w_full()
        .overflow_y_scroll()
        .gap(8)
        .child(masterRow)
        .child(timeFormatRow)
        .child(weeklyCard)
        .child(fiveHCard)
        .child(thresholdsCard),
      footer,
    ]);
  }

  renderPopover(t) {
    const close = () => closeOverlay(props()?.overlay);
    const mode = metricMode();
    const monoFont = settings()?.font_family;
    const nowMs = Date.now();
    const sharedState = readSharedState();
    const pacingCfg = readSharedPacingConfig();
    const pacingOn = isPacingActive(pacingCfg);
    const timeFmt = activeTimeFormat(pacingCfg);
    const socket = this.popoverSocket;

    const header = (iconPath, iconColor, title, subtitle) =>
      h_flex()
        .w_full()
        .items_center()
        .justify_between()
        .gap(8)
        .child(
          h_flex()
            .items_center()
            .gap(8)
            .min_w(0)
            .child(svg(iconPath).size(14).flex_none().text_color(iconColor))
            .child(
              v_flex()
                .min_w(0)
                .gap(1)
                .child(div().text_size(12.5).font_semibold().text_color(t.foreground).truncate().child(title))
                .child(div().text_size(10.5).text_color(t.dim).truncate().child(subtitle))
            )
        )
        .child(
          div()
            .id("quota-pop-close")
            .size(22)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(5)
            .text_color(t.muted)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click(close)
            .child(svg("mods/partial-github-pr-status/x.svg").size(12))
        );

    const wrap = (children) =>
      v_flex()
        .id("quota-popover-root")
        .track_focus(this.focus)
        .size_full()
        .p(12)
        .gap(10)
        .bg(t.popover)
        .text_color(t.foreground)
        .on_key_down((e, cx) => {
          if (e.key === "escape") {
            close();
            cx.stop_propagation();
          }
        })
        .children(children);

    if (this.showPacingSettings) {
      return this.renderPacingSettingsPopover(t, close, header, wrap, monoFont);
    }

    if (socket === "empty") {
      const chips = ["Codex", "Cursor", "OpenAI", "Custom CLI"];
      return wrap([
        header("mods/partial-github-pr-status/plus.svg", t.dim, "Socket 3 · Reserved", "Rule-of-3 expansion slot"),
        v_flex()
          .w_full()
          .p(12)
          .gap(8)
          .items_center()
          .rounded(8)
          .border_1()
          .border_dashed()
          .border_color(alpha(t.border, "cc"))
          .child(div().text_size(11.5).text_color(t.muted).child("No 3rd provider configured yet."))
          .child(
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child("Held open for symmetry and plug-in support later:")
          )
          .child(
            h_flex()
              .gap(6)
              .justify_center()
              .children(
                chips.map((name) =>
                  div()
                    .px(8)
                    .py(2)
                    .rounded(10)
                    .bg(t.raised)
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(name)
                )
              )
          ),
      ]);
    }

    const isClaude = socket === "claude";
    const provider = isClaude ? sharedState.claude : sharedState.antigravity;
    const iconPath = isClaude
      ? "mods/partial-github-pr-status/claude.svg"
      : "mods/partial-github-pr-status/agy.svg";
    const iconColor = isClaude ? claudeBrandColor(t) : t.accent;
    const title = isClaude ? "Claude Code Quota" : "Antigravity Quota";
    const subtitle = provider?.source || (isClaude ? "Claude Code OAuth" : "agy usage --json");

    const groups = Array.isArray(provider?.groups) && provider.groups.length
      ? provider.groups
      : provider?.fiveH || provider?.weekly
      ? [{ name: provider.label, models: "", fiveH: provider.fiveH, weekly: provider.weekly }]
      : [];

    const cards = groups.length
      ? groups.map((g, idx) => {
          const fiveLabel = g.customLabels?.fiveH || "5-Hour Window";
          const weekLabel = g.customLabels?.weekly || "Weekly Window";
          const fiveKind = g.windowKinds?.fiveH || (/7d|week/i.test(fiveLabel) ? "weekly" : "fiveH");
          const weekKind = g.windowKinds?.weekly || "weekly";
          const fiveEl = this.renderPopoverBucket(
            fiveLabel,
            fiveKind,
            g.fiveH,
            mode,
            pacingCfg,
            pacingOn,
            timeFmt,
            t,
            monoFont,
            nowMs
          );
          const weekEl = this.renderPopoverBucket(
            weekLabel,
            weekKind,
            g.weekly,
            mode,
            pacingCfg,
            pacingOn,
            timeFmt,
            t,
            monoFont,
            nowMs
          );
          return v_flex()
            .id(`quota-group-${idx}`)
            .w_full()
            .p(10)
            .gap(8)
            .rounded(8)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(
              v_flex()
                .gap(2)
                .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(g.name))
                .when(Boolean(g.models), (el) =>
                  el.child(div().text_size(10.5).text_color(t.dim).child(g.models))
                )
            )
            .when(Boolean(fiveEl), (el) => el.child(fiveEl))
            .when(Boolean(weekEl), (el) => el.child(weekEl));
        })
      : [
          v_flex()
            .w_full()
            .p(12)
            .gap(4)
            .rounded(8)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(
              div()
                .text_size(11.5)
                .text_color(provider?.status === "error" ? t.ansi1 : t.muted)
                .child(provider?.error || "Fetching quota…")
            ),
        ];

    const footer = h_flex()
      .w_full()
      .pt(8)
      .border_t_1()
      .border_color(t.border)
      .items_center()
      .justify_between()
      .gap(8)
      .child(
        div()
          .text_size(10.5)
          .text_color(t.dim)
          .child(`Updated ${formatTimeAgo(provider?.updatedAt || sharedState.lastRefreshAt, nowMs)}`)
      )
      .child(
        h_flex()
          .items_center()
          .gap(10)
          .child(
            div()
              .id("quota-pop-time-format")
              .px(5)
              .py(1)
              .rounded(4)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(10)
              .font_medium()
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.border_color(t.dim).text_color(t.foreground))
              .tooltip(
                timeFmt === "12h"
                  ? "12-hour (AM/PM) time — click to switch to 24-hour"
                  : "24-hour time — click to switch to 12-hour (AM/PM)"
              )
              .on_click((_e, cx) => this.toggleTimeFormat(cx))
              .child(timeFmt === "12h" ? "12h" : "24h")
          )
          .child(
            div()
              .id("quota-pop-pacing")
              .text_size(10.5)
              .font_medium()
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => {
                this.showPacingSettings = true;
                cx.notify();
              })
              .child(pacingOn ? `Pacing (${pacingCfg.workdays.length}d)` : "Pacing (off)")
          )
          .child(
            div()
              .id("quota-pop-refresh")
              .text_size(10.5)
              .font_medium()
              .text_color(t.accent)
              .cursor_pointer()
              .hover((s) => s.text_color(t.foreground))
              .on_click(() => run("partial-github-pr-status.refresh"))
              .child(sharedState.refreshing ? "Refreshing…" : "Refresh now")
          )
      );

    return wrap([
      header(iconPath, iconColor, title, subtitle),
      v_flex()
        .id("quota-pop-cards")
        .flex_1()
        .min_h(0)
        .w_full()
        .overflow_y_scroll()
        .gap(8)
        .children(cards),
      footer,
    ]);
  }

  render(cx) {
    const t = theme();
    if (this.popoverSocket) return this.renderPopover(t);

    if (!checking()) {
      if (window()?.visible !== false && !this.pollTimer) {
        this.startTimers(cx);
      }
      this.syncLayoutTimeFormat(cx);
      this.trackAgents(cx);
    }

    const mode = metricMode();
    const pacingCfg = readSharedPacingConfig();
    const pacingOn = isPacingActive(pacingCfg);
    const timeFmt = activeTimeFormat(pacingCfg);
    const monoFont = settings()?.font_family;
    const zoom = settings()?.zoom || 1;
    const logicalWidth = this.barWidthPx !== null ? this.barWidthPx / zoom : 1080;
    const opts = {
      mode,
      pacingCfg,
      pacingOn,
      timeFormat: timeFmt,
      barW: logicalWidth >= 840 ? 40 : 28,
      showReset: logicalWidth >= 980,
      showPaceDelta: logicalWidth >= 1260,
      compactLabel: logicalWidth < 780,
    };

    const sidebarHidden = Boolean(findNode(layout(), "sidebar")?.hidden);
    const nowMs = Date.now();
    const updatedLabel = formatTimeAgo(this.state.lastRefreshAt, nowMs);
    const metricWord = mode === "used" ? "used" : "remaining";
    const refreshTip = `Showing % ${metricWord} · Updated ${updatedLabel} · Click to refresh`;
    const pacingTip = pacingOn
      ? `Pacing: ${formatScheduleSummary(pacingCfg, timeFmt)} · 5h cap ${pacingCfg.fiveHTargetPct}% — click to configure`
      : "Quota pacing is off — click to configure";

    return h_flex()
      .id("status-line-root")
      .size_full()
      .items_center()
      .py(6)
      .pl(sidebarHidden ? 8 : 0)
      .pr(8)
      .gap(6)
      .bg(t.chrome)
      .on_size_change(({ width }, cx) => {
        if (Math.abs((this.barWidthPx ?? -1) - width) < 4) return;
        this.barWidthPx = width;
        cx.notify();
      })
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(6)
          .items_center()
          .child(
            this.renderActiveSocket(
              "antigravity",
              "mods/partial-github-pr-status/agy.svg",
              t.accent,
              "Antigravity",
              this.state.antigravity,
              opts,
              t,
              monoFont,
              nowMs
            )
          )
          .child(
            this.renderActiveSocket(
              "claude",
              "mods/partial-github-pr-status/claude.svg",
              claudeBrandColor(t),
              "Claude",
              this.state.claude,
              opts,
              t,
              monoFont,
              nowMs
            )
          )
          .child(this.renderEmptySocket(t))
      )
      .child(
        div()
          .id("status-line-pacing")
          .size(24)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .text_color(pacingOn ? t.muted : t.dim)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .accessibility_label("Configure 5h and weekly usage pacing")
          .tooltip(pacingTip)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => this.openSocketPopover("pacing"))
          .child(svg("mods/partial-github-pr-status/sliders.svg").size(13))
      )
      .child(
        div()
          .id("status-line-refresh")
          .size(24)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .text_color(t.muted)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .accessibility_label("Refresh 5h and weekly quota")
          .tooltip(refreshTip)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.refreshAll(cx))
          .child(
            svg("mods/partial-github-pr-status/refresh.svg")
              .size(13)
              .when(Boolean(this.state.refreshing), (el) => el.spin(900))
          )
      );
  }
}
