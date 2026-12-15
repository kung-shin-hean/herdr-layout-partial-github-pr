#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const LOCAL_MOD_NAMES = new Set(
  fs
    .readdirSync(path.join(REPO_ROOT, "mods"), { withFileTypes: true })
    // Hidden folders (e.g. tool state like .claude/) are not mods; Herdr ignores them too.
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
);

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Extract the body of a class method or function starting at a regex match index
 * by tracking balanced braces while ignoring strings, comments, and template literals.
 */
export function extractBalancedBlock(source, openBraceIndex) {
  let depth = 0;
  let i = openBraceIndex;
  const len = source.length;
  let state = "code"; // code | sq | dq | tpl | line | block
  const tplDepthStack = [];

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === "line") {
      if (ch === "\n") state = "code";
      i++;
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (state === "sq") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "'") state = "code";
      i++;
      continue;
    }
    if (state === "dq") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') state = "code";
      i++;
      continue;
    }
    if (state === "tpl") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        tplDepthStack.push(depth);
        depth++;
        state = "code";
        i += 2;
        continue;
      }
      if (ch === "`") state = "code";
      i++;
      continue;
    }

    // state === "code"
    if (ch === "/" && next === "/") {
      state = "line";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "block";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "sq";
      i++;
      continue;
    }
    if (ch === '"') {
      state = "dq";
      i++;
      continue;
    }
    if (ch === "`") {
      state = "tpl";
      i++;
      continue;
    }
    if (ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}") {
      depth--;
      if (tplDepthStack.length > 0 && depth === tplDepthStack[tplDepthStack.length - 1]) {
        tplDepthStack.pop();
        state = "tpl";
        i++;
        continue;
      }
      if (depth === 0) {
        return { start: openBraceIndex, end: i + 1, body: source.slice(openBraceIndex, i + 1) };
      }
      i++;
      continue;
    }
    i++;
  }
  return null;
}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) {
    if (source[i] === "\n") line++;
  }
  return line;
}

function findMethodBlock(source, methodName) {
  const re = new RegExp(
    `(^|\\n)[ \\t]*(?:export\\s+)?(?:async\\s+)?(?:function\\s+)?${methodName}\\s*\\([^)]*\\)\\s*\\{`,
    "g"
  );
  const matches = [];
  let m;
  while ((m = re.exec(source)) !== null) {
    const braceIdx = source.indexOf("{", m.index);
    const block = extractBalancedBlock(source, braceIdx);
    if (block) {
      matches.push({
        ...block,
        line: lineNumberAt(source, m.index + (m[1] ? m[1].length : 0)),
      });
    }
  }
  return matches;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

/**
 * Run all static Herdr/GPUI and PR-panel safety rules on a single file's contents.
 * Exported so unit tests can assert that every rule catches bad code.
 */
export function lintSourceFile(relPath, source, { repoRoot = REPO_ROOT, localMods = LOCAL_MOD_NAMES } = {}) {
  const errors = [];
  const clean = stripComments(source);

  const push = (rule, message, index = 0) => {
    errors.push({
      file: relPath,
      line: lineNumberAt(source, index),
      rule,
      message,
    });
  };

  // Rule 1: Never pass null/undefined literals to GPUI .tooltip(...)
  const badTooltipRe = /\.tooltip\(\s*(?:undefined|null)\b|\.tooltip\([^)]*(?:\?\?|\|\||:)\s*(?:undefined|null)\s*\)/g;
  let m;
  while ((m = badTooltipRe.exec(clean)) !== null) {
    push(
      "gpui-no-nullable-tooltip",
      "GPUI .tooltip() rejects null/undefined at runtime; gate with .when(cond, el => el.tooltip(text)).",
      m.index
    );
  }

  // Rule 2: No synchronous cx.notify() directly inside render(cx) (only inside nested callbacks)
  for (const block of findMethodBlock(clean, "render")) {
    // Strip arrow/function callbacks inside render to inspect only synchronous top-level render statements
    // Walk top-level of render body and track whether we are inside a nested callback `{...}` or arrow `=>`.
    const body = block.body;
    const notifyRe = /\bcx\.notify\s*\(/g;
    let nm;
    while ((nm = notifyRe.exec(body)) !== null) {
      const before = body.slice(0, nm.index);
      // Count braces since start of render body (depth 1 = directly inside render)
      let depth = 0;
      let inSq = false;
      let inDq = false;
      let inTpl = false;
      for (let i = 0; i < before.length; i++) {
        const ch = before[i];
        if (inSq) {
          if (ch === "\\") i++;
          else if (ch === "'") inSq = false;
        } else if (inDq) {
          if (ch === "\\") i++;
          else if (ch === '"') inDq = false;
        } else if (inTpl) {
          if (ch === "\\") i++;
          else if (ch === "`") inTpl = false;
        } else if (ch === "'") inSq = true;
        else if (ch === '"') inDq = true;
        else if (ch === "`") inTpl = true;
        else if (ch === "{") depth++;
        else if (ch === "}") depth--;
      }
      // Also allow single-expression arrow callbacks like `.on_click((_e, cx) => cx.notify())`
      const lineBefore = before.slice(before.lastIndexOf("\n") + 1);
      const isInlineArrow = /=>\s*$/.test(lineBefore);
      if (depth <= 1 && !isInlineArrow) {
        push(
          "gpui-no-sync-notify-in-render",
          "Do not call cx.notify() synchronously inside render(); GPUI aborts render phase.",
          block.start + nm.index
        );
      }
    }
  }

  // Rule 3: Referenced local mod SVG assets must exist on disk
  const svgRe = /svg\(\s*["'](mods\/([^/"']+)\/[^"']+)["']\s*\)/g;
  while ((m = svgRe.exec(clean)) !== null) {
    const assetRel = m[1];
    const modName = m[2];
    if (localMods.has(modName)) {
      const fullAsset = path.join(repoRoot, assetRel);
      if (!fs.existsSync(fullAsset)) {
        push("missing-local-svg", `Referenced local SVG asset does not exist: ${assetRel}`, m.index);
      }
    }
  }

  // Rule 4: Duplicate static element .id("...") literals in the same render* method
  const renderMethodRe = /(^|\n)[ \t]*(render[A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/g;
  while ((m = renderMethodRe.exec(clean)) !== null) {
    const methodName = m[2];
    const braceIdx = clean.indexOf("{", m.index);
    const block = extractBalancedBlock(clean, braceIdx);
    if (!block) continue;
    const seenIds = new Map();
    const idRe = /\.id\(\s*["']([^"']+)["']\s*\)/g;
    let im;
    while ((im = idRe.exec(block.body)) !== null) {
      const id = im[1];
      if (seenIds.has(id)) {
        push(
          "gpui-duplicate-element-id",
          `Duplicate static element id "${id}" in ${methodName}() (first seen on line ${seenIds.get(id)}).`,
          block.start + im.index
        );
      } else {
        seenIds.set(id, lineNumberAt(source, block.start + im.index));
      }
    }
  }

  // Rule 5: PR panel AI review must NOT gate live UI updates on this.isCurrent(context)
  if (relPath.endsWith("mods/partial-github-pr/main.js")) {
    for (const block of findMethodBlock(clean, "runAiReview")) {
      const ctxCheck = /\bisCurrent\s*\(\s*context\s*\)/.exec(block.body);
      if (ctxCheck) {
        push(
          "ai-review-no-context-identity-gate",
          "runAiReview() must not gate live UI updates on this.isCurrent(context); switching panes/spaces replaces this.context and silently drops visual feedback. Match by this.repoKey === repoKeySnapshot instead.",
          block.start + ctxCheck.index
        );
      }
    }

    // Rule 6: submitReview() must not attach pending inline comments on create_pr
    for (const block of findMethodBlock(clean, "submitReview")) {
      const hasCreatePrGuard = /verdict\s*===\s*["']create_pr["']\s*\?\s*\[\]/.test(block.body);
      const passesPendingDirectly = /buildReviewPrompt\s*\(\s*\{[^}]*comments\s*:\s*pending\b/.test(block.body);
      if (passesPendingDirectly || !hasCreatePrGuard) {
        push(
          "create-pr-no-pending-comments",
          "submitReview() must not attach queued pending inline comments when verdict === 'create_pr'.",
          block.start
        );
      }
    }

    // Rule 7: refresh() must reload stored review on visiting so background AI reviews are never stale
    for (const block of findMethodBlock(clean, "refresh")) {
      const reloadsOnVisit = /if\s*\([^)]*\bvisiting\b[^)]*\)\s*\{[\s\S]{0,200}loadReview\s*\(/.test(block.body);
      if (!reloadsOnVisit) {
        push(
          "refresh-reload-review-on-visit",
          "refresh() must call loadReview(nextRepoKey) when visiting so background AI reviews saved to localStorage are never hidden behind stale in-memory state.",
          block.start
        );
      }
    }

    // Rule 8: AI review visual feedback banner must be rendered in render()
    for (const block of findMethodBlock(clean, "render")) {
      if (!block.body.includes("renderAiReviewBanner(")) {
        push(
          "ai-review-banner-rendered",
          "render() must mount renderAiReviewBanner() so completed/running/failed AI reviews always give visible feedback in the right panel.",
          block.start
        );
      }
    }
  }

  // Rule 9: dispatchReviewToAgent must use `hc send --json` and never press a blind Enter after it
  if (relPath.endsWith("mods/partial-github-pr/agent.js")) {
    for (const block of findMethodBlock(clean, "dispatchReviewToAgent")) {
      if (!/hc\s*\(\s*\[\s*["']send["']\s*,\s*["']--json["']/.test(block.body)) {
        push(
          "hc-send-must-use-json",
          "dispatchReviewToAgent() must pass '--json' to `hc send` so it can detect unsubmitted pastes via SendResult.started.",
          block.start
        );
      }
      // `hc keys` does not wait for a person's unsent draft, so an extra Enter can submit
      // whatever the developer is typing in that terminal. `hc send` already submits.
      if (/hc\s*\(\s*\[\s*["']keys["']/.test(block.body)) {
        push(
          "hc-send-no-blind-enter",
          "dispatchReviewToAgent() must not press keys (`hc keys … enter`) after `hc send`: it does not wait for the developer's unsent draft and can submit it. Report `started === false` to the developer instead.",
          block.start
        );
      }
    }
  }

  // Rule 10: localStorage.setItem and setShared in state.js must be guarded by checking()
  if (relPath.endsWith("/state.js")) {
    const writeFnRe = /export\s+function\s+(save[A-Za-z0-9_]*|syncBadge|writeStore)\s*\([^)]*\)\s*\{/g;
    while ((m = writeFnRe.exec(clean)) !== null) {
      const fnName = m[1];
      const braceIdx = clean.indexOf("{", m.index);
      const block = extractBalancedBlock(clean, braceIdx);
      if (!block) continue;
      if (
        (block.body.includes("localStorage.setItem") || block.body.includes("setShared(")) &&
        !block.body.includes("checking()")
      ) {
        push(
          "herdr-checking-guard",
          `${fnName}() writes persistent/shared state without guarding \`if (checking()) return;\`.`,
          block.start
        );
      }
    }
  }

  return errors;
}

export function runRepoLint({ repoRoot = REPO_ROOT, runHerdrCheck = false } = {}) {
  const errors = [];

  // 1. Validate all JSON files in layouts/ and mods/
  const jsonFiles = [
    ...walkFiles(path.join(repoRoot, "layouts"), (_full, name) => name.endsWith(".json")),
    ...walkFiles(
      path.join(repoRoot, "mods"),
      (_full, name) => name.endsWith(".json") && name !== "jsconfig.json"
    ),
  ];
  for (const full of jsonFiles) {
    const rel = path.relative(repoRoot, full);
    try {
      JSON.parse(fs.readFileSync(full, "utf8"));
    } catch (err) {
      errors.push({ file: rel, line: 1, rule: "valid-json", message: `Invalid JSON: ${err.message}` });
    }
  }

  // 2. Syntax check (`node --check`) + static lint rules on every mod JS file
  const jsFiles = walkFiles(path.join(repoRoot, "mods"), (_full, name) => name.endsWith(".js"));
  for (const full of jsFiles) {
    const rel = path.relative(repoRoot, full);
    const check = spawnSync(process.execPath, ["--check", full], { encoding: "utf8" });
    if (check.status !== 0) {
      errors.push({
        file: rel,
        line: 1,
        rule: "js-syntax",
        message: (check.stderr || check.stdout || "Syntax error").trim(),
      });
      continue;
    }
    const source = fs.readFileSync(full, "utf8");
    errors.push(...lintSourceFile(rel, source, { repoRoot }));
  }

  // 3. Optional `herdr-app check` on every mod directory
  if (runHerdrCheck) {
    for (const modName of LOCAL_MOD_NAMES) {
      const modDir = path.join(repoRoot, "mods", modName);
      const res = spawnSync("herdr-app", ["check", modDir], { encoding: "utf8" });
      if (res.error) {
        errors.push({
          file: `mods/${modName}`,
          line: 1,
          rule: "herdr-app-check",
          message: `Failed to execute herdr-app: ${res.error.message}`,
        });
      } else if (res.status !== 0) {
        errors.push({
          file: `mods/${modName}`,
          line: 1,
          rule: "herdr-app-check",
          message: (res.stderr || res.stdout || `herdr-app check exited ${res.status}`).trim(),
        });
      }
    }
  }

  return {
    checkedJsFiles: jsFiles.length,
    checkedJsonFiles: jsonFiles.length,
    errors,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runHerdrCheck = process.argv.includes("--herdr");
  const { checkedJsFiles, checkedJsonFiles, errors } = runRepoLint({ runHerdrCheck });
  if (errors.length > 0) {
    console.error(`Lint failed with ${errors.length} error(s):`);
    for (const err of errors) {
      console.error(`  ${err.file}:${err.line} [${err.rule}] ${err.message}`);
    }
    process.exit(1);
  }
  console.log(
    `Lint passed (${checkedJsFiles} JS files, ${checkedJsonFiles} JSON files${
      runHerdrCheck ? ", herdr-app check" : ""
    }).`
  );
}
