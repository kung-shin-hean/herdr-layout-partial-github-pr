# Partial GitHub PR

Herdr's default workspace layout with a docked, GitHub-style pull request review panel along the right edge of the terminal sheet. While coding agents work in the center terminals, the developer reads the live branch-plus-working-tree diff on the right, filters files, clicks diff lines to queue inline comments, marks files viewed, and uses **Submit** or **Create PR** to dispatch reviews directly to the active agent terminal and track its live reaction.

![Partial GitHub PR](preview.png)

## What you see

The layout inherits the user's Herdr theme, fonts, and dark/light appearance (`background: chrome` on the root, `terminal_padding: [6, 18]`, `titlebar: none`, macOS `traffic_lights: [12, 16]`). Left to right, the window has two top-level columns:

- **Left sidebar** (268px default, 44–480px range, folds to a 76px macOS / 44px Linux-Windows rail or hides via the `sidebar_button` layout option):
  - **Top bar** (46px, window drag handle): search/command trigger and sidebar collapse button.
  - **Spaces & Agents lists** (equal weight split, min 90px each, 1px `border` divider turning `accent` on hover/drag): grouped spaces and live agent list with helpers.
  - **Footer** (36px): machine indicator and settings button, aligned flush with the right-hand quota status line.
- **Work area** (remaining width, stacked top to bottom):
  - **Tab bar** (46px, window drag handle, 35px active tab height with 9px rounded top corners and curved 9×9px feet joining the sheet): open tabs with program icons, agent status indicators, `+` new-tab menu button, and right-aligned panel toggles (`Files`, `Changes`, and `PR`). The `PR` button highlights with `selected` while the right panel is open and displays either a numeric `accent` badge for queued pending inline comments or a 6px status dot (`ansi2` when PR requested, `blocked` when Feedback sent).
  - **Sheet** (11px outer corners cut against `chrome`, 8px right and bottom margins, 1px `border` dividers turning `accent` on hover/drag; switches to rounded 11px cards with 4/8/12px gaps when `pane_gaps` is enabled):
    - **Terminal area** (flexible width): active tab's split panes with 32px headers (`program_background: true`), 1px `accent` focus border (suppressed on a lone pane), and 0.15 `veil` over unfocused panes.
    - **Optional Files / Changes drawer** (hidden by default, 368px default, 280–900px): Herdr's built-in Files and Changes stack, toggled from the tab bar and remembered per space.
    - **Partial GitHub PR panel** (visible by default, 480px default, 340–960px, `background` fill, 12.5px UI text):
      1. **PR Header** (12px horizontal padding, 10px top / 8px bottom, 1px bottom `border`): auto-derived PR title (13.5px semibold, truncated), a split **AI Review** button (`Review · High`/`XHigh` or `<Model> · High`/`XHigh` with `sparkle.svg` + `▾` config toggle), optional `Reset` button (shown when review state exists), and 24×24px `Refresh` button (spins while loading). Clicking `▾` opens an inline `agy Review` config popover (`surface` fill, 8px radius) with live-refreshed model chips (`Default`, `Neon`, `Carbon`, `Hydrogen`, `Opus 5.5`, `Sonnet 5.5`, `Orch (Neon)`, `Orch (Carbon)`, `Orch (Argon)`, etc. fetched from `agy models`) plus a custom model ID input, `High`/`XHigh` reasoning effort pills (automatically adapting when a model caps at `High`), configurable review `Timeout` presets (`5m`, `15m`, `30m`, `60m`, `No limit`, plus custom minutes `1–240`; defaults to `30m`), scope indicator (`N files` or `Filtered: N/M files`), `+ REVIEW.md` indicator when present in the repo root, global editable custom instruction textarea (`Reset default` button), and `Run` (or `Cancel` while running, which terminates the background `agy` process). Second row shows a 20px rounded status pill (`Open` in `ansi2` tint, `PR requested` in `ansi2` tint with check icon, or `Feedback sent` in `blocked` tint with comment icon), a clickable 20px branch-comparison pill (`base ← head ▾`), and right-aligned `+add` (`ansi2`) / `−del` (`ansi1`) totals. Clicking the branch pill opens an inline selector box (`surface` fill, 8px radius) to switch between `Branch + working tree` and `Working tree only`, fetch latest `origin`, or pick any local or `origin/*` base branch (showing a `Linked worktree` badge and ahead/behind counts). When the current branch is behind the detected base (preferring a fresher `origin/<base>` over a stale local base in worktrees), a compact GitHub-style `↓N behind <base>` banner offers **Update branch** (`git merge --no-edit <base>`, guarded against uncommitted tracked changes); if conflicts occur, a red conflict banner offers **Resolve with agent** (`hc send`) and **Abort** (`git merge --abort`).
      2. **Agent Target Strip** (32px, `surface` background, tinted with `working` or `blocked` at ~7% opacity when active): clickable target agent chip (13px program icon, agent name, `raised` address pill such as `t1f`), live status indicator + text, and a `Switch ▾` button when more than one terminal/agent exists. Clicking `Switch` expands a list of up to 8 candidate terminals.
      3. **PR Navigation Tabs** (34px, 1px bottom `border`): `Conversation` (count of reviews + inline comments) and `Files changed` (file count + `N new` `accent` badge when pending comments exist), underlined with a 2px `accent` bar when active. On `Files changed`, a right-aligned `Hide files` / `Show files` toggle collapses the file list.
      4. **Main Body** (fills remaining height):
         - **Conversation tab**: scrollable stack with a `Pull Request Summary` card (viewed file progress, branch/commit summary, and up to 8 commits with mono SHA badges), an `Inline comments` section (cards showing clickable `file:line`, `Pending`/`Sent`/`Resolved` badge, quoted tinted diff line, body, `Resolve`/`Reopen`, and remove `×`), and a `Review activity` timeline (cards with verdict pill, target agent, relative timestamp, summary, and inline comment count).
         - **Files changed tab**: collapsible file filter bar + scrollable file list (up to 148px height), a 30px `raised` sticky file bar (mono path, language pill such as `C#`, `JS/TS`, `YAML`, `MD`, a `Diff | Preview` segmented toggle for Markdown files or `"Click line to comment"` hint for code files, and `Viewed` toggle button), and a scrollable interactive syntax-highlighted unified diff view (or rendered Markdown preview for `.md`/`.markdown`/`.mdx` files):
           - **File filter bar** (`surface` background, 1px bottom `border`): a 26px search input (`Filter files (.cs, name, !meta)…`) with a clear `×` button, a `Hide ignored` toggle pill (on by default and persisted globally; displays a badge count when tracked/changed files match `.gitignore` rules and hides them from the file list, totals, extension chips, and AI review until toggled off), a filtered counter (`N/total`), and a wrap-row of 20px extension filter chips (`All`, `.cs`, `.ts`, `.md`, `.asset`, `.meta`, etc., up to 7 chips with `.cs` and code/doc extensions prioritized first). Terms starting with `.` match by exact file extension suffix (so typing `.cs` excludes `.cs.meta`), terms starting with `!` exclude matching paths, and `*` wildcards are stripped.
           - **File list**: 26px rows with 10.5px status letter `A`/`M`/`D`/`U`, dim directory prefix, filename, optional `ignored` badge (when `Hide ignored` is off), comment count pill, `+add`/`−del`, and 16×16px `Viewed` checkbox.
           - **Syntax-highlighted unified diff**: mono font at terminal `font_size - 1` (clamped 11–13px); `accent`-tinted hunk headers, 30px old and 30px new right-aligned line-number gutters, 10px `+`/`-` column, subtle `ansi2`/`ansi1` line tints, and theme-aware syntax token colors (`ansi5` keywords, `ansi6` types/PascalCase C# types, `ansi2` strings, `ansi3` numbers/attributes/preprocessors, `ansi4` functions/properties, `dim` comments). Clicking any code line embeds an inline comment card (`surface` fill, `accent` top/bottom border, 2–5 row auto-growing textarea, `Cancel` and `Add comment` buttons) directly beneath that line; saved comments render inline right beneath their target line.
           - **Markdown preview** (`.md`, `.markdown`, `.mdx`, `.mkd`, `.mdown`): toggled via the `Diff | Preview` segmented control in the sticky file bar (persisted globally, defaults to `Preview`). Renders YAML frontmatter, headings, paragraphs, inline formatting (`**bold**`, `*italic*`, `` `code` ``, `~~strike~~`, clickable links that copy URLs), syntax-highlighted fenced code blocks with one-click `Copy`, blockquotes & GitHub-style alerts (`NOTE`/`TIP`/`IMPORTANT`/`WARNING`/`CAUTION`), nested ordered/unordered/task lists, GFM pipe tables, horizontal rules, and image placeholders. Blocks overlapping added/modified diff lines display a 2px `ansi2` left accent bar, deleted `.md` files preview the base git version with a banner, and each section includes a comment icon to queue/view inline comments anchored to its source line directly inside the preview.
      5. **Review Footer** (`surface` background, 1px top `border`, 10px padding): optional dismissible notice banner, collapsible `Review` header with queued inline comment count or target agent hint, 2–5 row auto-growing summary textarea, and two right-aligned 30px action buttons: `Submit` (`raised` with `input` border, showing `Submit (N)` when inline comments are queued) and `Create PR` (solid `ansi2` fill with PR icon and WCAG-contrasting text).
  - **Quota Status Line** (36px, `chrome` background under the sheet, aligned flush with `sidebar-footer`): Rule-of-3 equal-width provider sockets plus right-aligned 24×24px `Pacing` config and `Refresh` buttons:
    1. **Antigravity socket** (`surface` framed capsule, `border` 1px, 7px radius): `agy` icon, inline `5h` and `Wk` progress bars (`40px`, color-coded `ansi2` / `working` / `ansi1` with vertical expected-pace marker ticks and wide-screen overuse deltas), tabular monospace percentage, and reset countdown (`2h 1m`, `6d 21h`). Fetches `agy usage --json`; clicking opens a contextual popup showing both `Gemini Models` and `Claude and GPT models` buckets with pace status pills (`Over +14%`, `On pace`, `12% under`), target vs safe remaining pace guidance, and exact local reset times.
    2. **Claude socket** (`surface` framed capsule): Claude starburst icon and inline `5h` / `Wk` progress bars with pacing markers + countdowns fetched from standalone Claude Code OAuth (`https://api.anthropic.com/api/oauth/usage` via macOS Keychain `Claude Code-credentials` or `~/.claude/.credentials.json`, falling back gracefully to `~/.claude/.statusline-usage-cache`). Clicking opens a contextual popup with full window details, pacing guidance, and breakdown.
    3. **Slot 3 · Empty** (minimal dashed capsule, `border_dashed()`): reserved 3rd socket maintaining Rule-of-3 visual balance for a future provider. Clicking opens a reserved-slot popover.
    4. **Usage Pacing Configuration** (sliders button, provider popover footer link, or command palette `"Configure quota pacing"`): interactive popover to toggle pacing, switch time display between `24h` and `12h AM/PM` (also toggleable via the `24h`/`12h` pill in provider detail popovers, `Quota time format` in Settings > Look, or command palette `"Toggle quota time format (24h / 12h)"`), pick quick weekly presets (`4d`–`7d`), toggle active workdays (`Mon`–`Sun`, defaulting to `Mon–Fri` = `20%/day`), override a custom daily budget %, optionally enable daily work hours (`09:00–18:00` / `9:00 AM–6:00 PM`, pausing weekly pace outside work hours), set the 5-hour target cap (`20%–100%`), and tune overuse warning/critical thresholds.

## How it behaves

- **Agent statuses:**
  - `working`: 11px spinning ring in `working` color inside the agent strip, `"Working on changes…"` label, and subtle `working` row tint. Tab bar shows a 12px `working` spinner.
  - `blocked`: 6px `blocked` dot inside the agent strip, `"Needs your input"` label, and subtle `blocked` row tint. Clicking the agent chip focuses that agent terminal immediately. Tab bar shows a 6px `blocked` dot.
  - `done`: 6px `done` dot and `"Finished — ready to review"`. When the target agent transitions from `working` to `done` or `idle`, the panel automatically triggers a git refresh and notes `"<Agent> finished — refreshing diff"`. Tab bar shows a 6px `done` dot.
  - `idle`: 6px `dim` dot and `"Ready for review"` (or the last refresh note).
- **Clicks and hovers:**
  - Clicking `PR` in the top tab bar toggles the docked `pr-panel` column; clicking `Files` or `Changes` opens or hides the adjacent `panel` stack and remembers the choice per space.
  - Dragging the vertical divider between `main`, `panel`, and `pr-panel` resizes the columns (hover highlights the 1px divider in `accent`).
  - Clicking an extension chip (e.g. `.cs`) filters the file list to that extension (clicking again resets to `All`); typing in the filter input narrows files live (supporting `.ext` suffix match, `!exclude`, and space/comma-separated terms) and automatically selects the first matching file if the current one is filtered out.
  - Clicking a file row loads its diff; clicking its `Viewed` checkbox marks it reviewed (dimming the filename and updating the `viewed/total` counter).
  - Clicking any `+`, `-`, or context diff line opens an inline comment composer below that line; clicking the same line again closes it. Hovering a code line highlights it in `accent` tint and shows a full-line tooltip for lines longer than 64 characters.
  - Clicking `Review · High` / `Review · XHigh` runs headless `agy -p --mode plan --effort <high|xhigh> --output-format json --json-schema ...` (plus optional `--model`) on the active diff scope (respecting the current file filter when set) using the saved global custom instruction and any repo-root `REVIEW.md`. Returned findings are queued as `Pending` inline comments tagged with `agy` and severity (`bug`/`warning`/`suggestion`/`nit`), replacing only previous pending AI comments while preserving human comments and sent/resolved history; the summary is logged as an `AI Review` card in `Conversation` and pre-filled into the footer textarea if empty. Clicking `▾` opens the config popover to toggle `High`/`XHigh`, edit custom instructions, or set a model override.
  - Clicking `Add comment` queues the inline comment as `Pending` and updates the `PR` tab badge.
  - Clicking `Submit` requires a summary or at least one pending inline comment; otherwise it shows a warning banner. When valid, it formats a structured Markdown review prompt (`[PR Review: FEEDBACK]`, branch/base, summary, numbered `file:line` inline comments with code snippets) and sends it with Enter to the target terminal via `hc send`. Sent comments switch to `Sent`, a review entry is added to the timeline, PR status updates to `Feedback sent`, and a Herdr toast fires.
  - Clicking `Create PR` works with or without text, sets PR status to `PR requested`, and follows the `create_pr_action` layout option in Settings > Look: `create_pr` (default, asks the agent to commit, push, and create a PR), `commit_push` (asks the agent to commit and push), or `local_only` (records the state locally without sending to any terminal).
  - If no terminal target exists or `hc send` fails, the formatted review prompt is copied to the system clipboard and a warning/error notice and toast appear.
  - Clicking a `file:line` link in `Conversation` switches to `Files changed` and opens that file. Clicking `Resolve`/`Reopen` toggles a sent comment's resolved state; clicking `×` removes a comment; clicking `Reset` clears stored review status, comments, and timeline for the current repo+branch.
- **Keys:**
  - `Escape` inside the PR panel cancels an open inline comment composer, blurs the filter input or summary textarea, or closes the base/target picker.
  - `Cmd+Enter` / `Ctrl+Enter` inside the inline comment textarea submits the inline comment.
  - `pane.go` can navigate focus into the PR panel (`focusable: true`); command palette includes `"Toggle Partial GitHub PR panel"`.
- **Live updates and motion:**
  - Local repositories are watched with `watchFolder` (250ms debounce) and polled every 10s while the window is active; polling pauses automatically when `window()?.visible === false` and restarts on render.
  - Spinners use native `.spin(900)` motion (no animation timers).

## Built from

### Layout tree (`layouts/partial-github-pr.json`)

```
root (row, title: "Partial GitHub PR", titlebar: "none", traffic_lights: [12, 16], background: "chrome", terminal_padding: [6, 18])
├── sidebar (column, px: 268, min: 44, max: 480, resizable: false)
│   ├── sidebar-top (block, px: 46, window_drag: true)         → mod: "sheet-side" { part: "top" }
│   ├── sidebar-lists (column, divider: 1px border/accent)
│   │   ├── spaces (block, weight: 1, min: 90)                 → mod: "sheet-side" { part: "spaces" }
│   │   └── agents (block, weight: 1, min: 90)                 → mod: "sheet-side" { part: "agents" }
│   └── sidebar-footer (block, px: 36)                         → mod: "sheet-side" { part: "foot" }
└── work (column, resizable: false)
    ├── tabs (block, px: 46, window_drag: true)                → mod: "partial-github-pr-tabs"
    ├── work-body (row, resizable: false)
    │   ├── sheet-left-margin (row, px: 8, hidden: true)
    │   ├── sheet (row, background: "background", corners: [11,11,11,11] outside "chrome", divider: 1px border/accent)
    │   │   ├── main (block, background: "border")             → tab: "active", pane header mod: "sheet-pane" (32px, program_background: true)
    │   │   ├── panel (column, hidden: true, px: 368, min: 280, max: 900, padding: [1, 0])
    │   │   │   └── panel-body (stack, active: "files")
    │   │   │       ├── files (block)                          → mod: "files" { bare: true }
    │   │   │       └── changes (block)                        → mod: "changes" { bare: true }
    │   │   └── pr-panel (column, px: 480, min: 340, max: 960, padding: [1, 0])
    │   │       └── pr-review (block)                          → mod: "partial-github-pr" { bare: true }
    │   └── sheet-right-margin (row, px: 8)
    └── status-line (block, px: 36)                            → mod: "partial-github-pr-status"
```

Layout options in `layouts/partial-github-pr.json`:
- `create_pr_action`: choice (`create_pr`, `commit_push`, `local_only`; default `create_pr`).
- `pane_gaps`: choice (`off`, `4`, `8`, `12`; default `off`) with `set` patches updating `sheet`, `main`, `panel`, and `pr-panel`.
- `sidebar_button`: choice (`rail`, `hide`; default `rail`).
- `space_marks`: choice (`color`, `letter`; default `color`).
- `helpers`: choice (`show`, `folded`; default `show`).
- `usage_metric`: choice (`remaining`, `used`; default `remaining`) for the 5h & weekly quota status line.
- `usage_pacing`: choice (`on`, `off`; default `on`) to show or hide 5h & weekly pacing markers and overuse indicators.
- `usage_time_format`: choice (`24h`, `12h`; default `24h`) to display 5h & weekly reset times and work hours in 24-hour or 12-hour (AM/PM) format.

### Mods and props

- **Shipped mods used:** `sheet-side` (`{ part: "top" | "spaces" | "agents" | "foot" }`), `sheet-pane`, `files` (`{ bare: true }`), `changes` (`{ bare: true }`), plus popup overlays `menu` and `new-menu`, and icons from `mods/workspace-chrome/`, `mods/pane/`, `mods/files/`, `mods/changes/`, `mods/tabs/`.
- **`mods/partial-github-pr/`** (`{ bare: true }`, `focusable: true`, palette entry for `layout.toggle { id: "pr-panel" }`):
  - `main.js`: PR header (including the split `agy` AI Review button and inline config popover), base/mode picker, agent reaction strip, Conversation and Files changed tabs, file search input & extension filter chips, syntax-highlighted inline diff comment composer, rendered Markdown preview with `Diff | Preview` toggle, and Submit review footer.
  - `markdown.js`: pure-JS GitHub-Flavored Markdown block & inline parser (frontmatter, headings, fenced code with syntax highlighting, blockquotes & alerts, nested/task lists, pipe tables, horizontal rules, images, inline spans) with exact source line ranges and diff-change tagging.
  - `ai-review.js`: headless `agy -p --mode plan --effort high|xhigh --output-format json --json-schema ...` detached Unix runner (with configurable timeout up to 240m or no limit, bypassing Herdr `exec`'s 10m cap, continuing across space switches per repo, and cleanly terminating on `Cancel` or window close), live `agy models` parser & model-family/effort resolver (`Neon`, `Carbon`, `Hydrogen`, `Opus 5.5`, `Sonnet 5.5`, `Orchestrator`), `REVIEW.md` loader, line-numbered diff collector, and structured JSON output parser with line-lookup enrichment.
  - `highlight.js`: lightweight syntax tokenizer with first-class C# support (keywords, primitives, PascalCase/interface types, `[Attribute]`, `#region`/`#if` preprocessors, verbatim/interpolated strings, XML/line/block comments, method calls, numeric suffixes) plus JS/TS, YAML/Unity (`.asset`, `.prefab`, `.meta`, `.unity`), JSON, Markdown, Rust, Go, Python, C/C++/HLSL/ShaderLab, and Shell.
  - `git.js`: non-locking `git` queries (`rev-parse`, `branch`, `for-each-ref`, `status`, `merge-base`, `rev-list`, `log`, `diff --numstat`, `diff --name-status`, `diff`, `show`, `check-ignore --no-index`) with linked-worktree metadata detection, fresher `origin/<base>` auto-selection, ghost stat-only `M` filtering, explicit `fetchOriginBase` / `mergeBaseIntoBranch` / `abortMerge` helpers, working-tree file reading via `readTextFile`, and one-time diff line tokenization via `highlight.js`.
  - `agent.js`: target terminal discovery (`agents()`, `panes()`, `spaces()`, `focused()`), review prompt formatting (including optional severity tags), and `hc(["send", address, prompt])` dispatch.
  - `state.js`: per-`root::branch` persistence in `localStorage` (`partial-github-pr.reviews.v1`, capped at 40 entries), global AI review config persistence (`partial-github-pr.ai-config.v1`), global `Hide ignored` toggle persistence (`partial-github-pr.hide-ignored.v1`, defaults to `true`), global Markdown view mode persistence (`partial-github-pr.md-view.v1`, defaults to `"preview"`), and badge sync to `shared("partial-github-pr.badge")`.
- **`mods/partial-github-pr-tabs/`** (no props; opens itself as a popup with `{ hidden }` for overflow tabs):
  - `main.js` and `sidebar.js`: tab strip cloned from `sheet-tabs`, adding the `PR` toggle button with live badge from `shared("partial-github-pr.badge")`.
- **`mods/partial-github-pr-status/`** (no props; opens itself as a popup with `{ popoverSocket }` for socket details or pacing settings; palette entries for `layout.toggle { id: "status-line" }`, `partial-github-pr-status.refresh`, `partial-github-pr-status.pacing`, and `partial-github-pr-status.toggle-time-format`):
  - `main.js`: Rule-of-3 bottom status bar (Antigravity framed capsule, standalone Claude Code framed capsule, minimal dashed empty Slot 3, plus pacing config and refresh buttons), expected-pace tick markers & urgency-aware coloring, responsive countdown/delta display, agent-completion debounced refresh, detail popup overlay, and interactive pacing configuration popover.
  - `pacing.js`: Pure 5h and weekly pacing engine supporting configurable active weekdays (e.g. Mon–Fri = 5d → 20%/day), optional daily work-hour windows, custom daily budget % override, 5h target budget cap, safe remaining pace & depletion projections, and overuse status classification.
  - `providers.js`: `agy usage --json` parser, standalone Claude Code OAuth (`https://api.anthropic.com/api/oauth/usage`) + Keychain/credentials/cache fallback loader, and reset countdown/local-time formatters.
  - `state.js`: `localStorage` cache (`partial-github-pr-status.cache.v1`), pacing config persistence (`partial-github-pr-status.pacing.v1`), and `shared("partial-github-pr-status.state")` / `shared("partial-github-pr-status.pacing")` sync between bar and popup overlay.

### Herdr APIs, commands, external programs, and art

- **`herdr` functions:** `spaces`, `panes`, `agents`, `focused`, `checking`, `run`, `notify`, `exec`, `hc`, `readTextFile`, `watchFolder`, `theme`, `settings`, `window`, `props`, `layout`, `layoutOptions`, `shared`, `setShared`, `openOverlay`, `closeOverlay`, `nextCommand`.
- **App commands called:** `layout.toggle`, `layout.show`, `layout.hide`, `layout.select`, `layout.resize`, `agent.focus`, `pane.focus`, `tab.select`, `tab.move`, `tab.rename`, `tab.close`, `tab.next`, `tab.prev`, `window.minimize`, `window.maximize`, `window.close`.
- **Mod commands handled (`nextCommand`):** `partial-github-pr.focus`, `partial-github-pr.refresh`, `partial-github-pr.ai-review`, `partial-github-pr-status.refresh`, `partial-github-pr-status.pacing`, `partial-github-pr-status.toggle-time-format`.
- **Programs run:** `git` (on the active space's machine via `exec(..., { cwd, on })`), `agy` (headless `--mode plan --effort high|xhigh --output-format json --json-schema ...` launched detached via `/bin/sh` on Unix so configurable review timeouts can exceed Herdr `exec`'s 10-minute cap and `Cancel` cleanly terminates the process; falls back to `exec` on Windows), and `hc send <terminal> <text>` (via `hc(...)`).
- **Art:**
  - `mods/partial-github-pr/`: `preview.svg` (144×92 layout thumbnail), `pr.svg`, `sparkle.svg`, `check.svg`, `changes.svg`, `comment.svg`, `file.svg`, `eye.svg`, `copy.svg`, `refresh.svg`, `chevron-down.svg`, `chevron-right.svg`, `x.svg`.
  - `mods/partial-github-pr-tabs/`: `foot-left.svg`, `foot-right.svg`, `pr.svg`.
  - `mods/partial-github-pr-status/`: `agy.svg`, `claude.svg`, `plus.svg`, `refresh.svg`, `sliders.svg`, `x.svg`.

## Watch out

- **Never call `cx.notify()` synchronously inside `render()`:** `refresh(cx)` is invoked from both `render(cx)` (when the focused folder changes) and event handlers. Calling `cx.notify()` synchronously in `refresh()` causes GPUI to abort rendering with `cx.notify() is not allowed during the 'render' phase`. Keep `cx.notify()` strictly inside `cx.spawn` callbacks and explicit event handlers.
- **Never pass `undefined` to `.tooltip(...)`:** GPUI's `.tooltip(text)` rejects non-string values at render time. Gate conditional tooltips with `.when(cond, el => el.tooltip(text))`.
- **Wrap `pr-panel` in a `column` node, not a bare `block`:** Layout `corners` only apply to `row`, `column`, and `stack` nodes; wrapping `pr-review` in `pr-panel` (`type: "column"`) lets `pane_gaps` apply 11px rounded corners cleanly.
- **Plain scroll list instead of `v_virtual_list` for the interactive diff:** `v_virtual_list` forbids `on_click` inside its row renderer. The diff view uses `v_flex().overflow_y_scroll()` paired with `Scrollbar.vertical("pr-diff-scroll")`, rendering the first 350 rows initially with a `"Show more lines"` button (+400 per click).
- **Prevent `watchFolder` feedback loops:** Every read-only `git` invocation passes `--no-optional-locks -c core.fsmonitor=false -c diff.autoRefreshIndex=false` so reading git state never mutates `.git/` and re-triggers `watchFolder`.
- **Retained text inputs and `checking()` guards:** Create `filterInput` (`InputState`) and both `TextareaState` handles (`reviewInput`, `inlineInput`) once in `init()`, never in `render()`. Pre-tokenize diff lines once in `loadFileDiff` rather than during `render()`. Guard `if (checking()) return;` before timers, `watchFolder`, `refresh()`, `nextCommand()`, `localStorage` writes, and `setShared()` so `herdr-app check` passes with zero side effects.
- **Limits:** At most 500 changed files listed per PR, 30 commits fetched in the summary card, 1,500 diff lines / 400 KB per file, 2,000 characters per diff line, and 40 stored `root::branch` review records in `localStorage`.
- **Assumptions:** Expects `git` on the active space's machine (`PATH`) and `hc` running for terminal dispatch. When no git repo is open, the panel shows `"Not a git repository"`. When on the default branch itself (`main`/`master`), it automatically switches to `Working tree only` (`HEAD`) mode. When no terminal is open or `hc send` fails (e.g., blocked prompt), the review falls back to copying the formatted prompt to the clipboard.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/partial-github-pr` exits 0 with no warnings.
- `herdr-app check ~/.config/herdr-app/mods/partial-github-pr-tabs` exits 0 with no warnings.
- `herdr-app check ~/.config/herdr-app/mods/partial-github-pr-status` exits 0 with no warnings.
- `herdr-app do layout.switch --name partial-github-pr` switches cleanly and `herdr-app status` reports `"layout": "partial-github-pr"` and `"errors": []`.
- Opening a space in a git repository on a feature branch displays the PR title, `Open` pill, `base ← head` branch comparison, commit summary in `Conversation`, and file list + unified diff in `Files changed`.
- Typing `.cs` in the file filter input or clicking the `.cs` extension chip filters out non-C# files (including `.cs.meta`) and renders C# diffs with theme-aware syntax highlighting and a `C#` language badge.
- Clicking any diff line opens an inline comment box beneath that line; adding a comment queues it as `Pending` and updates the `PR` badge in the top tab bar.
- Clicking `Submit` or `Create PR` (with `create_pr_action` set to `create_pr` or `commit_push`) dispatches the formatted review to the selected terminal via `hc send`, records the review in `Conversation`, updates the PR status pill, and refreshes the diff automatically when a working agent finishes.
- Clicking the `PR` button in the top tab bar hides and restores the right-hand PR panel without disturbing the center terminals.
- Switching `Pane gaps` (`off`, `4`, `8`, `12`) and `Create PR action` in Settings > Look updates the layout and Create PR behavior live with no `layout.error`.
