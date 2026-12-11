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
  levelFor,
} from "./providers.js";
import {
  loadCachedState,
  publishSharedState,
  readSharedState,
  saveCachedState,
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

function levelColor(remaining, t) {
  const lvl = levelFor(remaining);
  if (lvl === "crit") return t.ansi1;
  if (lvl === "warn") return t.working;
  return t.ansi2;
}

function claudeBrandColor(t) {
  return isLightHex(t.background) ? "#c25e3e" : "#d97757";
}

function metricMode() {
  return layoutOptions()?.usage_metric === "used" ? "used" : "remaining";
}

function displayFraction(bucket, mode) {
  if (!bucket) return 0;
  return mode === "used" ? clamp01(bucket.used) : clamp01(bucket.remaining);
}

function displayPercent(bucket, mode) {
  return Math.round(displayFraction(bucket, mode) * 100);
}

function buildSocketTooltip(provider, mode, nowMs) {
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
    parts.push(`5h ${displayPercent(provider.fiveH, mode)}% ${word}${cd ? ` (${cd})` : ""}`);
  }
  if (provider.weekly) {
    const cd = formatCountdown(provider.weekly.resetsAt, nowMs);
    parts.push(`Wk ${displayPercent(provider.weekly, mode)}% ${word}${cd ? ` (${cd})` : ""}`);
  }
  return `${provider.label} · ${parts.join(" · ")} — click for details`;
}

export default class QuotaStatusLine extends View {
  init(_props, cx) {
    const p = props();
    if (p?.popoverSocket) {
      this.popoverSocket = p.popoverSocket;
      this.focus = cx.focus_handle();
      if (!checking()) this.focus.focus();
      return;
    }

    this.popoverSocket = null;
    this.barWidthPx = null;
    this.pollTimer = null;
    this.tickTimer = null;
    this.agentRefreshTimer = null;
    this.inFlight = false;
    this.prevWorking = new Set();
    this.state = loadCachedState();

    if (checking()) return;

    publishSharedState(this.state);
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

  listenCommands(cx) {
    cx.spawn(async (cx) => {
      while (true) {
        const cmd = await nextCommand();
        if (!cmd) break;
        if (cmd === "refresh" || cmd === "partial-github-pr-status.refresh") {
          this.refreshAll(cx);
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
    let height = 210;
    if (socketKey === "antigravity") {
      const groupCount = Math.max(1, this.state.antigravity?.groups?.length || 2);
      height = Math.min(420, 108 + groupCount * 124);
    } else if (socketKey === "claude") {
      const groupCount = Math.max(1, this.state.claude?.groups?.length || 1);
      height = Math.min(380, 108 + groupCount * 124);
    } else {
      height = 176;
    }

    openOverlay({
      mod: "partial-github-pr-status",
      kind: "popup",
      width: 356,
      height,
      at: "pointer",
      props: { popoverSocket: socketKey },
    });
  }

  renderProgressWindow(label, bucket, barW, showReset, mode, t, monoFont, nowMs) {
    const frac = displayFraction(bucket, mode);
    const pct = Math.round(frac * 100);
    const fillPx = Math.max(0, Math.min(barW, Math.round(frac * barW)));
    const col = levelColor(bucket.remaining, t);
    const countdown = showReset ? formatCountdown(bucket.resetsAt, nowMs) : "";

    return h_flex()
      .items_center()
      .gap(5)
      .flex_none()
      .child(div().text_size(10).font_medium().text_color(t.dim).child(label))
      .child(
        div()
          .w(barW)
          .h(5)
          .rounded(3)
          .bg(t.raised)
          .overflow_hidden()
          .flex_none()
          .when(fillPx > 0, (el) => el.child(div().w(fillPx).h_full().rounded(3).bg(col)))
      )
      .child(
        div()
          .text_size(11)
          .font_semibold()
          .text_color(col)
          .when(Boolean(monoFont), (el) => el.font_family(monoFont))
          .child(`${pct}%`)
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

  renderActiveSocket(id, iconPath, iconColor, label, provider, opts, t, monoFont, nowMs, cx) {
    const { mode, barW, showReset, compactLabel } = opts;
    const tip = buildSocketTooltip(provider, mode, nowMs);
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
          el.child(this.renderProgressWindow("5h", provider.fiveH, barW, showReset, mode, t, monoFont, nowMs))
        )
        .when(Boolean(provider.weekly), (el) =>
          el.child(this.renderProgressWindow("Wk", provider.weekly, barW, showReset, mode, t, monoFont, nowMs))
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

  renderPopoverBucket(title, bucket, mode, t, monoFont, nowMs) {
    if (!bucket) return null;
    const trackW = 306;
    const frac = displayFraction(bucket, mode);
    const pct = Math.round(frac * 100);
    const fillPx = Math.max(0, Math.min(trackW, Math.round(frac * trackW)));
    const col = levelColor(bucket.remaining, t);
    const metricWord = mode === "used" ? "used" : "remaining";
    const cd = formatCountdown(bucket.resetsAt, nowMs);
    const localReset = formatLocalReset(bucket.resetsAt, nowMs);
    const resetLine = cd ? `Resets in ${cd} · ${localReset}` : localReset;

    return v_flex()
      .w_full()
      .gap(4)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .child(div().text_size(11.5).text_color(t.muted).child(title))
          .child(
            div()
              .text_size(11.5)
              .font_semibold()
              .text_color(col)
              .when(Boolean(monoFont), (el) => el.font_family(monoFont))
              .child(`${pct}% ${metricWord}`)
          )
      )
      .child(
        div()
          .w(trackW)
          .h(6)
          .rounded(3)
          .bg(t.raised)
          .overflow_hidden()
          .when(fillPx > 0, (el) => el.child(div().w(fillPx).h_full().rounded(3).bg(col)))
      )
      .child(div().text_size(10.5).text_color(t.dim).child(resetLine));
  }

  renderPopover(t) {
    const close = () => closeOverlay(props()?.overlay);
    const mode = metricMode();
    const monoFont = settings()?.font_family;
    const nowMs = Date.now();
    const sharedState = readSharedState();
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
          const fiveEl = this.renderPopoverBucket(fiveLabel, g.fiveH, mode, t, monoFont, nowMs);
          const weekEl = this.renderPopoverBucket(weekLabel, g.weekly, mode, t, monoFont, nowMs);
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
      .child(
        div()
          .text_size(10.5)
          .text_color(t.dim)
          .child(`Updated ${formatTimeAgo(provider?.updatedAt || sharedState.lastRefreshAt, nowMs)}`)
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
      );

    return wrap([
      header(iconPath, iconColor, title, subtitle),
      ...cards,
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
      this.trackAgents(cx);
    }

    const mode = metricMode();
    const monoFont = settings()?.font_family;
    const zoom = settings()?.zoom || 1;
    const logicalWidth = this.barWidthPx !== null ? this.barWidthPx / zoom : 1080;
    const opts = {
      mode,
      barW: logicalWidth >= 820 ? 40 : 28,
      showReset: logicalWidth >= 960,
      compactLabel: logicalWidth < 760,
    };

    const sidebarHidden = Boolean(findNode(layout(), "sidebar")?.hidden);
    const nowMs = Date.now();
    const updatedLabel = formatTimeAgo(this.state.lastRefreshAt, nowMs);
    const metricWord = mode === "used" ? "used" : "remaining";
    const refreshTip = `Showing % ${metricWord} · Updated ${updatedLabel} · Click to refresh`;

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
              nowMs,
              cx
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
              nowMs,
              cx
            )
          )
          .child(this.renderEmptySocket(t))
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
