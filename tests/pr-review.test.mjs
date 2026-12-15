import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// ---- In-memory localStorage mock ----
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
  clear: () => storage.clear(),
};

// ---- Shared mock control plane for herdr / gpui-kit / gpui-base ----
const env = {
  cwd: "/repo/worktree-a",
  branchByRoot: {
    "/repo/worktree-a": "worktree-fix-enemy-walk-to-bed",
    "/repo/repo-b": "feat/other",
  },
  filesByRoot: {
    "/repo/worktree-a": [
      { path: "Assets/Data/config_enemy.asset", status: "M", add: 5, del: 2 },
      { path: "Assets/Scripts/DoSleep.cs", status: "M", add: 12, del: 4 },
      { path: "TestResults/full.log", status: "A", add: 20, del: 0 },
    ],
    "/repo/repo-b": [{ path: "src/index.js", status: "M", add: 3, del: 1 }],
  },
  agentTarget: {
    address: "t2d",
    space: "sp1",
    focused: true,
    status: "done",
    app: "claude-code",
    pane_name: "Claude Code",
    program: { name: "Claude Code", icon: null, tint: false, agent: true },
  },
  sharedStore: new Map(),
  notifications: [],
  clipboard: "",
  hcCalls: [],
  hcHandler: async () => ({ code: 0, stdout: JSON.stringify({ started: true, status: "idle", turn: 1 }), stderr: "" }),
  // Controlled deferred execution for detached agy review runs
  detachedRuns: new Map(), // runDir -> { exit: string|null, stdout: string, stderr: string }
  nextRunId: 1,
};

globalThis.__HERDR_TEST_ENV__ = env;

// ---- Register ESM hooks to supply virtual "herdr", "gpui-kit", and "gpui-base" modules ----
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr" || specifier === "gpui-kit" || specifier === "gpui-base") {
      return { url: `virtual://${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual://gpui-kit") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export class View {}
          function makeEl(kind, value) {
            const node = { _kind: kind, _value: value, _id: null, _text: [], _children: [], _tooltip: null };
            const proxy = new Proxy(node, {
              get(target, prop) {
                if (prop in target) return target[prop];
                if (prop === "id") return (v) => { target._id = v; return proxy; };
                if (prop === "tooltip") return (v) => {
                  if (typeof v !== "string") throw new Error("GPUI tooltip requires string, got " + typeof v);
                  target._tooltip = v;
                  return proxy;
                };
                if (prop === "child") return (c) => {
                  if (typeof c === "string" || typeof c === "number") target._text.push(String(c));
                  else if (c) target._children.push(c);
                  return proxy;
                };
                if (prop === "children") return (arr) => {
                  for (const c of arr || []) {
                    if (typeof c === "string" || typeof c === "number") target._text.push(String(c));
                    else if (c) target._children.push(c);
                  }
                  return proxy;
                };
                if (prop === "when") return (cond, fn) => (cond ? fn(proxy) : proxy);
                if (prop === "map") return (fn) => fn(proxy);
                return () => proxy;
              }
            });
            return proxy;
          }
          export const div = () => makeEl("div");
          export const svg = (p) => makeEl("svg", p);
          export const image = (p) => makeEl("image", p);
        `,
      };
    }
    if (url === "virtual://gpui-base") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import { div } from "gpui-kit";
          export const v_flex = () => div();
          export const h_flex = () => div();
          function makeInputState() {
            let val = "";
            const listeners = {};
            return {
              value: () => val,
              set_value: (v) => { val = String(v ?? ""); },
              on: (ev, fn) => { listeners[ev] = fn; },
              emit: (ev, payload, cx) => listeners[ev]?.(payload, cx),
              focus: () => {},
              blur: () => {},
              set_auto_grow: () => {},
            };
          }
          export const InputState = { new: makeInputState };
          export const TextareaState = { new: makeInputState };
          export const Input = { new: () => div() };
          export const Textarea = { new: () => div() };
          export const Scrollbar = { vertical: () => div() };
        `,
      };
    }
    if (url === "virtual://herdr") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const env = globalThis.__HERDR_TEST_ENV__;
          export const spaces = () => [{ id: "sp1", active: true, folder: env.cwd, machine: null, tabs: [{ id: "tb1" }] }];
          export const panes = () => [{ pane: "p1", tab: "tb1", terminal: env.agentTarget?.address ?? null, cwd: env.cwd, focused: true, status: env.agentTarget?.status ?? "idle", program: env.agentTarget?.program ?? { name: "Terminal" } }];
          export const agents = () => (env.agentTarget ? [env.agentTarget] : []);
          export const focused = () => ({ space: "sp1", tab: "tb1", pane: "p1", terminal: env.agentTarget?.address ?? null, cwd: env.cwd });
          export const checking = () => false;
          export const run = () => null;
          export const notify = (n) => { env.notifications.push(n); };
          export const watchFolder = () => new Promise(() => {});
          export const theme = () => ({
            background: "#111111", foreground: "#eeeeee", surface: "#181818", raised: "#202020",
            border: "#333333", input: "#444444", hover: "#2a2a2a", selected: "#303030",
            accent: "#5599ff", accent_foreground: "#ffffff", solid: "#5599ff", solid_foreground: "#ffffff",
            muted: "#aaaaaa", dim: "#777777", working: "#ffaa00", blocked: "#ffaa00", done: "#44cc66",
            ansi1: "#ff5555", ansi2: "#44cc66", ansi3: "#ffaa00", ansi4: "#5599ff", ansi5: "#cc66ff", ansi6: "#44cccc",
          });
          export const settings = () => ({ font_family: "JetBrains Mono", font_size: 13 });
          export const window = () => ({ platform: "macos", active: true, visible: true });
          export const props = () => ({ bare: true });
          export const layoutOptions = () => ({ create_pr_action: "create_pr" });
          export const nextCommand = () => new Promise(() => {});
          export const shared = (k) => env.sharedStore.get(k);
          export const setShared = (k, v) => { env.sharedStore.set(k, v); };
          export const hc = async (args) => {
            env.hcCalls.push(args);
            return env.hcHandler(args);
          };
          export const readTextFile = async (p) => {
            if (p.endsWith("/exit")) {
              const dir = p.slice(0, -"/exit".length);
              const run = env.detachedRuns.get(dir);
              return run?.exit ?? null;
            }
            return null;
          };
          export const exec = async (cmd, args = [], opts = {}) => {
            if (cmd === "/bin/sh" && args[0] === "-c") {
              const script = args[1] || "";
              if (script.includes("mktemp -d")) {
                const dir = "/tmp/herdr-agy-review.test-" + (env.nextRunId++);
                env.detachedRuns.set(dir, { exit: null, stdout: "", stderr: "", command: args[3], args: args.slice(4), cwd: opts.cwd, killed: false });
                return { code: 0, stdout: "99999\\n" + dir + "\\n", stderr: "" };
              }
              if (script.includes('cat "$dir/stdout"')) {
                const dir = args[3];
                const run = env.detachedRuns.get(dir);
                return { code: 0, stdout: run?.stdout ?? "", stderr: run?.stderr ?? "" };
              }
              if (script.includes("kill -TERM")) {
                const run = env.detachedRuns.get(args[3]);
                if (run) run.killed = true;
                return { code: 0, stdout: "", stderr: "" };
              }
              if (script.includes("echo alive")) {
                const dir = args[3];
                const run = env.detachedRuns.get(dir);
                return { code: 0, stdout: run?.exit != null ? "done\\n" : "alive\\n", stderr: "" };
              }
              return { code: 0, stdout: "", stderr: "" };
            }
            if (cmd === "git") {
              const root = Object.keys(env.branchByRoot).find((r) => (opts.cwd || "").startsWith(r)) || opts.cwd;
              const branch = env.branchByRoot[root] || "main";
              const files = env.filesByRoot[root] || [];
              if (args.includes("--show-toplevel")) return { code: 0, stdout: root + "\\n", stderr: "" };
              if (args.includes("--show-current")) return { code: 0, stdout: branch + "\\n", stderr: "" };
              if (args.includes("--verify") && args.includes("HEAD")) return { code: 0, stdout: "abcdef1234567\\n", stderr: "" };
              if (args.includes("refs/heads")) return { code: 0, stdout: "main\\n" + branch + "\\n", stderr: "" };
              if (args.includes("refs/remotes/origin")) return { code: 0, stdout: "origin/main\\n", stderr: "" };
              if (args.includes("--porcelain=v1")) return { code: 0, stdout: "", stderr: "" };
              if (args.includes("--git-dir")) return { code: 0, stdout: root + "/.git\\n" + root + "/.git\\n", stderr: "" };
              if (args.includes("MERGE_HEAD")) return { code: 1, stdout: "", stderr: "" };
              if (args.includes("get-url")) return { code: 0, stdout: "https://example.com/repo.git\\n", stderr: "" };
              if (args.includes("symbolic-ref")) return { code: 0, stdout: "origin/main\\n", stderr: "" };
              if (args.includes("merge-base")) return { code: 0, stdout: "1111111\\n", stderr: "" };
              if (args.includes("--left-right")) return { code: 0, stdout: "0\\t2\\n", stderr: "" };
              if (args.includes("log")) return { code: 0, stdout: "abc1234\\tFix walk to bed\\t2m ago\\n", stderr: "" };
              if (args.includes("--numstat")) {
                return { code: 0, stdout: files.map((f) => f.add + "\\t" + f.del + "\\t" + f.path).join("\\0") + "\\0", stderr: "" };
              }
              if (args.includes("--name-status")) {
                return { code: 0, stdout: files.map((f) => f.status + "\\0" + f.path).join("\\0") + "\\0", stderr: "" };
              }
              if (args.includes("check-ignore")) return { code: 1, stdout: "", stderr: "" };
              if (args.includes("diff")) {
                return { code: 0, stdout: "@@ -1,2 +1,3 @@\\n line1\\n+added line\\n line2\\n", stderr: "" };
              }
              return { code: 0, stdout: "", stderr: "" };
            }
            return { code: 0, stdout: "", stderr: "" };
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { default: PartialGithubPR } = await import("../mods/partial-github-pr/main.js");
const { dispatchReviewToAgent, buildReviewPrompt } = await import("../mods/partial-github-pr/agent.js");

function makeCx() {
  let notifyCount = 0;
  const cx = {
    focus_handle: () => ({ focus: () => {} }),
    notify: () => {
      notifyCount++;
    },
    stop_propagation: () => {},
    write_to_clipboard: (t) => {
      env.clipboard = t;
    },
    sleep: () => new Promise((r) => setTimeout(r, 5)),
    timer: {
      every: () => ({ is_done: () => false, cancel: () => {} }),
      after: () => ({ cancel: () => {} }),
    },
    spawn: (fn) => {
      Promise.resolve().then(() => fn(cx));
      return { cancel: () => {} };
    },
    getNotifyCount: () => notifyCount,
  };
  return cx;
}

async function flush(ms = 40) {
  await new Promise((r) => setTimeout(r, ms));
}

function collectText(node, out = []) {
  if (!node) return out;
  if (Array.isArray(node._text)) out.push(...node._text);
  if (Array.isArray(node._children)) {
    for (const c of node._children) collectText(c, out);
  }
  return out;
}

function resetTestEnv() {
  storage.clear();
  env.cwd = "/repo/worktree-a";
  env.sharedStore.clear();
  env.notifications.length = 0;
  env.clipboard = "";
  env.hcCalls.length = 0;
  env.detachedRuns.clear();
  env.hcHandler = async () => ({
    code: 0,
    stdout: JSON.stringify({ started: true, status: "idle", turn: 1 }),
    stderr: "",
  });
}

test("AI review updates live panel visually even after switching panes/spaces and returning while running", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();

  assert.equal(view.repoKey, "/repo/worktree-a::worktree-fix-enemy-walk-to-bed");

  // Start AI review
  view.runAiReview(cx);
  await flush();
  assert.equal(env.detachedRuns.size, 1);
  assert.equal(env.sharedStore.get("partial-github-pr.badge")?.aiReviewing, true);

  // While AI review is running, user switches to Repo B and then comes back to Worktree A.
  // This replaces view.context with a new object (the exact bug that broke isCurrent(context)).
  env.cwd = "/repo/repo-b";
  view.refresh(cx, true);
  await flush();
  assert.equal(view.repoKey, "/repo/repo-b::feat/other");

  env.cwd = "/repo/worktree-a";
  view.refresh(cx, true);
  await flush();
  assert.equal(view.repoKey, "/repo/worktree-a::worktree-fix-enemy-walk-to-bed");

  // Now detached agy finishes with summary + 2 findings
  const [runDir, runState] = Array.from(env.detachedRuns.entries())[0];
  runState.stdout = JSON.stringify({
    status: "SUCCESS",
    structured_output: {
      summary: "Core walk-to-bed fix is solid, but remove TestResults logs.",
      comments: [
        {
          file: "TestResults/full.log",
          line: 13,
          side: "new",
          severity: "warning",
          body: "Remove generated TestResults logs before committing.",
        },
        {
          file: "Assets/Scripts/DoSleep.cs",
          line: 2,
          side: "new",
          severity: "suggestion",
          body: "Extract a Stop() helper.",
        },
      ],
    },
  });
  runState.exit = "0\n";
  await flush(60);

  // Live view state MUST be updated (not stuck only in localStorage!)
  assert.equal(view.activeAiRun(), null);
  assert.equal(view.review.reviews[0]?.verdict, "ai_review");
  assert.equal(view.review.comments.length, 2);
  assert.ok(view.review.comments.every((c) => c.aiReviewId === view.review.reviews[0].id));
  assert.equal(view.hasUnseenAiReview(), true);
  assert.equal(view.noticeLevel, "success");
  assert.match(view.notice, /AI Review complete/);

  // Footer textarea must NOT be silently polluted with AI summary
  assert.equal(view.reviewInput.value(), "");

  // Top tab badge must reflect completion
  const badge = env.sharedStore.get("partial-github-pr.badge");
  assert.equal(badge.aiReviewing, false);
  assert.equal(badge.aiDone, true);
  assert.equal(badge.pending, 2);

  // Visual AI review feedback banner must render summary, findings, and Send to Claude Code button
  const banner = view.renderAiReviewBanner(
    {
      background: "#111111", foreground: "#eeeeee", surface: "#181818", raised: "#202020",
      border: "#333333", hover: "#2a2a2a", accent: "#5599ff", muted: "#aaaaaa", dim: "#777777",
      blocked: "#ffaa00", ansi1: "#ff5555", ansi2: "#44cc66",
    },
    { address: "t2d", name: "Claude Code" },
    () => {}
  );
  assert.ok(banner, "AI review banner should render after completion");
  const texts = collectText(banner).join(" | ");
  assert.match(texts, /AI Review done/);
  assert.match(texts, /Core walk-to-bed fix is solid/);
  assert.match(texts, /Send to Claude Code \(2\)/);
  assert.match(texts, /full\.log:L13/);
  assert.match(texts, /DoSleep\.cs:L2/);
});

test("Background AI review finishing while viewing another repo appears upon returning and isolates textarea drafts", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();

  view.runAiReview(cx);
  await flush();

  // Switch to Repo B and type a draft there
  env.cwd = "/repo/repo-b";
  view.refresh(cx, true);
  await flush();
  view.reviewInput.set_value("Repo B draft note");
  view.reviewInput.emit("change", {}, cx);

  // Worktree A's AI review finishes while we are still viewing Repo B
  const [, runState] = Array.from(env.detachedRuns.entries())[0];
  runState.stdout = JSON.stringify({
    status: "SUCCESS",
    structured_output: {
      summary: "Background review finished cleanly.",
      comments: [],
    },
  });
  runState.exit = "0\n";
  await flush(60);

  // Repo B's live state and draft must remain untouched
  assert.equal(view.repoKey, "/repo/repo-b::feat/other");
  assert.equal(view.review.reviews.length, 0);
  assert.equal(view.reviewInput.value(), "Repo B draft note");

  // Switch back to Worktree A -> must load background AI review and NOT leak Repo B's draft
  env.cwd = "/repo/worktree-a";
  view.refresh(cx, true);
  await flush();

  assert.equal(view.repoKey, "/repo/worktree-a::worktree-fix-enemy-walk-to-bed");
  assert.equal(view.reviewInput.value(), "");
  assert.equal(view.hasUnseenAiReview(), true);
  assert.equal(view.review.reviews[0]?.summary, "Background review finished cleanly.");
});

test("Create PR never silently attaches queued pending AI review comments when textarea is empty", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();

  // Seed pending AI review comments in state
  view.review = {
    ...view.review,
    comments: [
      {
        id: "ai-1",
        file: "TestResults/full.log",
        line: 13,
        oldLine: null,
        kind: "+",
        code: "",
        body: "Do not commit TestResults.",
        severity: "warning",
        source: "ai",
        status: "pending",
        createdAt: Date.now(),
      },
    ],
  };
  view.reviewInput.set_value("");

  // Trigger Create PR
  view.submitReview("create_pr", cx);
  assert.equal(view.sending, true);
  assert.equal(view.sendingAction, "create_pr");
  assert.match(view.notice, /Sending Create PR request/);
  await flush();

  assert.equal(env.hcCalls.length, 1);
  const [cmd, flag, addr, sentPrompt] = env.hcCalls[0];
  assert.equal(cmd, "send");
  assert.equal(flag, "--json");
  assert.equal(addr, "t2d");
  assert.match(sentPrompt, /\[PR Review: CREATE PR\]/);
  assert.doesNotMatch(sentPrompt, /Inline comments:/);
  assert.doesNotMatch(sentPrompt, /Do not commit TestResults/);

  // Pending AI comment must remain pending (not secretly consumed by Create PR)
  assert.equal(view.review.comments[0].status, "pending");
  assert.equal(view.sending, false);
  assert.equal(view.sendingAction, null);
});

test("Send to Agent works on both fresh AI reviews and legacy localStorage AI reviews", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();

  // Simulate legacy localStorage review (exact shape from fix-enemy-walk-to-bed: no aiReviewId, status already 'sent')
  const ts = Date.now() - 10_000;
  const legacyRev = {
    id: "ai-rev-legacy",
    verdict: "ai_review",
    summary: "Legacy Neon review summary.",
    commentCount: 1,
    effort: "high",
    model: "gemini-4-neon-high",
    fileCount: 40,
    createdAt: ts + 1,
  };
  view.review = {
    ...view.review,
    comments: [
      {
        id: "ai-legacy-0",
        file: "Assets/Scripts/DoSleep.cs",
        line: 19,
        oldLine: null,
        kind: "+",
        code: "",
        body: "Extract Stop() helper.",
        severity: "suggestion",
        source: "ai",
        status: "sent",
        createdAt: ts,
      },
    ],
    reviews: [legacyRev],
  };

  view.sendAiReviewToAgent(legacyRev, cx);
  assert.equal(view.sending, true);
  assert.equal(view.sendingAction, "ai_send");
  await flush();

  assert.equal(env.hcCalls.length, 1);
  const sentPrompt = env.hcCalls[0][3];
  assert.match(sentPrompt, /\[PR Review: FEEDBACK\]/);
  assert.match(sentPrompt, /Legacy Neon review summary\./);
  assert.match(sentPrompt, /DoSleep\.cs:L19/);
  assert.match(sentPrompt, /Extract Stop\(\) helper\./);
  assert.equal(view.review.dismissedAiReviewId, legacyRev.id);
});

test("dispatchReviewToAgent never presses a blind Enter and reports when the agent did not start", async () => {
  resetTestEnv();

  // Agent did not start (text may still be in its input): no `hc keys`, report notStarted.
  env.hcHandler = async () => ({
    code: 0,
    stdout: JSON.stringify({ started: false, status: "done", turn: 8 }),
    stderr: "",
  });
  const r1 = await dispatchReviewToAgent("t2d", "multi\nline\nprompt");
  assert.equal(r1.notStarted, true);
  assert.deepEqual(env.hcCalls, [["send", "--json", "t2d", "multi\nline\nprompt"]]);

  // Started: nothing to report.
  env.hcCalls.length = 0;
  env.hcHandler = async () => ({ code: 0, stdout: JSON.stringify({ started: true, status: "idle", turn: 9 }), stderr: "" });
  const r2 = await dispatchReviewToAgent("t2d", "prompt");
  assert.equal(r2.notStarted, false);
  assert.equal(env.hcCalls.length, 1);

  // Already working (queued) or a plain shell: nothing to report.
  env.hcHandler = async () => ({ code: 0, stdout: JSON.stringify({ started: false, status: "working", turn: 9 }), stderr: "" });
  assert.equal((await dispatchReviewToAgent("t2d", "prompt")).notStarted, false);
  env.hcHandler = async () => ({ code: 0, stdout: JSON.stringify({ started: null, status: null, turn: 1 }), stderr: "" });
  assert.equal((await dispatchReviewToAgent("t1", "prompt")).notStarted, false);
  assert.ok(env.hcCalls.every((c) => c[0] === "send"));
});

test("Submit tells the developer to check the terminal when the agent did not start", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();
  env.hcHandler = async () => ({ code: 0, stdout: JSON.stringify({ started: false, status: "done", turn: 2 }), stderr: "" });
  view.reviewInput.set_value("please tidy the logs");
  view.submitReview("submit", cx);
  await flush();
  assert.ok(env.hcCalls.every((c) => c[0] === "send"), "no blind Enter after hc send");
  assert.equal(view.noticeLevel, "warning");
  assert.match(view.notice, /press Enter in t2d/);
});

test("Submit held by hc send while the developer switches repos lands on the original repo", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();
  const keyA = view.repoKey;

  let release;
  env.hcHandler = () =>
    new Promise((r) => {
      release = () => r({ code: 0, stdout: JSON.stringify({ started: true, status: "idle", turn: 3 }), stderr: "" });
    });
  view.reviewInput.set_value("fix the logs");
  view.submitReview("submit", cx);
  await flush();

  // hc send is waiting on the developer's draft; they switch to repo B meanwhile.
  env.cwd = "/repo/repo-b";
  view.refresh(cx, true);
  await flush();
  view.reviewInput.set_value("draft for B");
  release();
  await flush();

  assert.equal(view.repoKey, "/repo/repo-b::feat/other");
  assert.equal(view.review.status, "open", "repo B untouched");
  assert.equal(view.review.reviews.length, 0);
  assert.equal(view.reviewInput.value(), "draft for B", "repo B's draft kept");
  const stored = JSON.parse(storage.get("partial-github-pr.reviews.v1"))[keyA];
  assert.equal(stored.status, "submitted");
  assert.equal(stored.reviews[0].summary, "fix the logs");
});

const AGY_DONE = JSON.stringify({
  status: "SUCCESS",
  structured_output: {
    summary: "Survived the reload.",
    comments: [{ file: "Assets/Scripts/DoSleep.cs", line: 2, side: "new", severity: "bug", body: "Null check missing." }],
  },
});

test("AI review keeps running through a panel reload and the new panel shows the result", async () => {
  resetTestEnv();
  const cxA = makeCx();
  const viewA = new PartialGithubPR();
  viewA.init({}, cxA);
  await flush();
  viewA.runAiReview(cxA);
  await flush();
  assert.equal(env.detachedRuns.size, 1);

  // Herdr reloads the mod (file saved) or closes the panel: the old view closes.
  await viewA.close();
  const [, runState] = Array.from(env.detachedRuns.entries())[0];
  assert.equal(runState.killed, false, "closing the view must not kill the background review");

  // The rebuilt panel starts; the old copy's tasks are gone (simulate by a stale lease).
  const runs = JSON.parse(storage.get("partial-github-pr.ai-runs.v1"));
  for (const k of Object.keys(runs)) runs[k].heartbeatAt = 0;
  storage.set("partial-github-pr.ai-runs.v1", JSON.stringify(runs));

  const cxB = makeCx();
  const viewB = new PartialGithubPR();
  viewB.init({}, cxB);
  await flush();
  assert.ok(viewB.activeAiRun(), "rebuilt panel shows the review as still running");

  runState.stdout = AGY_DONE;
  runState.exit = "0\n";
  await flush(80);

  assert.equal(viewB.activeAiRun(), null);
  assert.equal(viewB.review.reviews[0]?.verdict, "ai_review");
  assert.equal(viewB.review.reviews[0]?.summary, "Survived the reload.");
  assert.equal(viewB.review.comments.length, 1);
  assert.equal(viewB.review.comments[0].code, "added line", "line lookup survives the reload");
  assert.match(viewB.notice, /AI Review complete/);
  assert.equal(viewB.hasUnseenAiReview(), true);
});

test("Cancel kills the background review even after a reload", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();
  view.runAiReview(cx);
  await flush();
  const [, runState] = Array.from(env.detachedRuns.entries())[0];
  view.cancelAiReview(cx);
  await flush();
  assert.equal(runState.killed, true);
  assert.equal(view.activeAiRun(), null);
  assert.equal(storage.get("partial-github-pr.ai-runs.v1"), "{}");
});

test("Claude reviewer runs claude -p with the schema and its result shows in the panel", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();
  view.setAiProvider("claude", cx);
  view.setAiModel("opus", cx);
  view.runAiReview(cx);
  await flush();

  const [, runState] = Array.from(env.detachedRuns.entries())[0];
  assert.equal(runState.command, "claude");
  assert.equal(runState.args[0], "-p");
  assert.ok(runState.args.some((a) => a.startsWith("--json-schema=")));
  assert.ok(runState.args.includes("plan"));
  assert.deepEqual(runState.args.slice(-2), ["--model", "opus"]);
  assert.ok(runState.args.some((a) => a.startsWith("--disallowedTools=") && a.includes("Bash")));
  assert.match(view.activeAiRun().targetLabel, /Opus · High/);

  runState.stdout = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "{}",
    structured_output: {
      summary: "Claude looked at it.",
      comments: [{ file: "Assets/Scripts/DoSleep.cs", line: 2, side: "new", severity: "warning", body: "Check this." }],
    },
  });
  runState.exit = "0\n";
  await flush(80);

  const rev = view.review.reviews[0];
  assert.equal(rev?.verdict, "ai_review");
  assert.equal(rev.provider, "claude");
  assert.equal(rev.agentName, "Claude");
  assert.equal(view.review.comments[0].provider, "claude");
  assert.match(view.notice, /Claude \(opus/i);
});

test("Claude reviewer error shows the error banner instead of nothing", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();
  view.setAiProvider("claude", cx);
  view.runAiReview(cx);
  await flush();
  const [, runState] = Array.from(env.detachedRuns.entries())[0];
  runState.stdout = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, result: "" });
  runState.exit = "1\n";
  await flush(80);
  assert.equal(view.activeAiRun(), null);
  assert.ok(view.activeAiError(), "error is stored so a rebuilt panel still shows it");
  assert.match(view.notice, /AI review failed/);
});

test("AI review failure after context switch still renders error banner with Retry", async () => {
  resetTestEnv();
  const cx = makeCx();
  const view = new PartialGithubPR();
  view.init({}, cx);
  await flush();

  view.runAiReview(cx);
  await flush();

  // Switch away and back (new this.context)
  env.cwd = "/repo/repo-b";
  view.refresh(cx, true);
  await flush();
  env.cwd = "/repo/worktree-a";
  view.refresh(cx, true);
  await flush();

  // Fail detached agy
  const [, runState] = Array.from(env.detachedRuns.entries())[0];
  runState.stderr = "Model quota exceeded";
  runState.exit = "1\n";
  await flush(60);

  assert.equal(view.activeAiRun(), null);
  assert.ok(view.activeAiError());
  assert.match(view.activeAiError().message, /Model quota exceeded/);
  assert.equal(view.noticeLevel, "error");

  const banner = view.renderAiReviewBanner(
    {
      background: "#111111", foreground: "#eeeeee", surface: "#181818", raised: "#202020",
      border: "#333333", hover: "#2a2a2a", accent: "#5599ff", muted: "#aaaaaa", dim: "#777777",
      blocked: "#ffaa00", ansi1: "#ff5555", ansi2: "#44cc66",
    },
    { address: "t2d", name: "Claude Code" },
    () => {}
  );
  const texts = collectText(banner).join(" | ");
  assert.match(texts, /AI Review failed/);
  assert.match(texts, /Retry/);
});

test("buildReviewPrompt formats summary-only feedback without Inline comments section", () => {
  const prompt = buildReviewPrompt({
    verdict: "submit",
    repo: { branch: "feat", base: "main", effectiveMode: "branch" },
    summary: "Please clean up stray Unity meta files.",
    comments: [],
  });
  assert.match(prompt, /\[PR Review: FEEDBACK\]/);
  assert.match(prompt, /Please clean up stray Unity meta files\./);
  assert.doesNotMatch(prompt, /Inline comments:/);
  assert.match(prompt, /Please address this review feedback/);
});
