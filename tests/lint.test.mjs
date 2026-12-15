import test from "node:test";
import assert from "node:assert/strict";
import { lintSourceFile, runRepoLint } from "../scripts/lint.mjs";

test("repo passes all static lint rules and JSON/JS syntax checks", () => {
  const { checkedJsFiles, checkedJsonFiles, errors } = runRepoLint({ runHerdrCheck: false });
  assert.ok(checkedJsFiles >= 10, `expected to check >= 10 JS files, got ${checkedJsFiles}`);
  assert.ok(checkedJsonFiles >= 4, `expected to check >= 4 JSON files, got ${checkedJsonFiles}`);
  assert.deepEqual(
    errors,
    [],
    `Lint errors found:\n${errors.map((e) => `  ${e.file}:${e.line} [${e.rule}] ${e.message}`).join("\n")}`
  );
});

test("lint rule: ai-review-no-context-identity-gate catches isCurrent(context) in runAiReview", () => {
  const bad = `
    class X {
      runAiReview(cx) {
        const isViewingSameRepo = this.repoKey === repoKeySnapshot && this.isCurrent(context);
      }
      submitReview(verdict, cx) {
        const commentsToSend = verdict === "create_pr" ? [] : pending;
      }
      refresh(cx) {
        if (switchedRepo || visiting) { this.review = loadReview(nextRepoKey); }
      }
      render(cx) {
        return div().child(this.renderAiReviewBanner(t, target, stop));
      }
    }
  `;
  const errs = lintSourceFile("mods/partial-github-pr/main.js", bad);
  assert.ok(errs.some((e) => e.rule === "ai-review-no-context-identity-gate"));
});

test("lint rule: create-pr-no-pending-comments catches Create PR attaching pending comments", () => {
  const bad = `
    class X {
      runAiReview(cx) {}
      submitReview(verdict, cx) {
        const pending = this.review.comments.filter((c) => c.status === "pending");
        const prompt = buildReviewPrompt({ verdict, repo: this.repo, summary, comments: pending });
      }
      refresh(cx) {
        if (switchedRepo || visiting) { this.review = loadReview(nextRepoKey); }
      }
      render(cx) {
        return div().child(this.renderAiReviewBanner(t, target, stop));
      }
    }
  `;
  const errs = lintSourceFile("mods/partial-github-pr/main.js", bad);
  assert.ok(errs.some((e) => e.rule === "create-pr-no-pending-comments"));
});

test("lint rule: refresh-reload-review-on-visit catches missing visiting reload", () => {
  const bad = `
    class X {
      runAiReview(cx) {}
      submitReview(verdict, cx) {
        const commentsToSend = verdict === "create_pr" ? [] : pending;
      }
      refresh(cx) {
        if (nextRepoKey !== this.repoKey) {
          this.review = loadReview(nextRepoKey);
        }
      }
      render(cx) {
        return div().child(this.renderAiReviewBanner(t, target, stop));
      }
    }
  `;
  const errs = lintSourceFile("mods/partial-github-pr/main.js", bad);
  assert.ok(errs.some((e) => e.rule === "refresh-reload-review-on-visit"));
});

test("lint rule: hc-send-must-use-json catches raw hc send", () => {
  const bad = `
    export async function dispatchReviewToAgent(targetAddress, promptText) {
      const res = await hc(["send", targetAddress, promptText]);
      return res;
    }
  `;
  const errs = lintSourceFile("mods/partial-github-pr/agent.js", bad);
  assert.ok(errs.some((e) => e.rule === "hc-send-must-use-json"));
  assert.ok(!errs.some((e) => e.rule === "hc-send-no-blind-enter"));
});

test("lint rule: hc-send-no-blind-enter catches an Enter pressed after hc send", () => {
  const bad = `
    export async function dispatchReviewToAgent(targetAddress, promptText) {
      const res = await hc(["send", "--json", targetAddress, promptText]);
      if (JSON.parse(res.stdout).started === false) await hc(["keys", targetAddress, "enter"]);
      return res;
    }
  `;
  const errs = lintSourceFile("mods/partial-github-pr/agent.js", bad);
  assert.ok(errs.some((e) => e.rule === "hc-send-no-blind-enter"));
});

test("lint rule: gpui-no-nullable-tooltip catches nullable tooltip arguments", () => {
  const bad = `const el = div().tooltip(cond ? "ok" : null);`;
  const errs = lintSourceFile("mods/partial-github-pr/example.js", bad);
  assert.ok(errs.some((e) => e.rule === "gpui-no-nullable-tooltip"));
});

test("lint rule: gpui-no-sync-notify-in-render catches synchronous cx.notify() in render()", () => {
  const bad = `
    class V {
      render(cx) {
        cx.notify();
        return div();
      }
    }
  `;
  const errs = lintSourceFile("mods/partial-github-pr/example.js", bad);
  assert.ok(errs.some((e) => e.rule === "gpui-no-sync-notify-in-render"));
});

test("lint rule: gpui-duplicate-element-id catches duplicate static ids in a render method", () => {
  const bad = `
    class V {
      renderHeader() {
        return div().child(div().id("dup-btn")).child(div().id("dup-btn"));
      }
    }
  `;
  const errs = lintSourceFile("mods/partial-github-pr/example.js", bad);
  assert.ok(errs.some((e) => e.rule === "gpui-duplicate-element-id"));
});

test("lint rule: herdr-checking-guard catches unguarded localStorage.setItem in state.js", () => {
  const bad = `
    export function saveFoo(v) {
      localStorage.setItem("foo", v);
    }
  `;
  const errs = lintSourceFile("mods/partial-github-pr/state.js", bad);
  assert.ok(errs.some((e) => e.rule === "herdr-checking-guard"));
});
