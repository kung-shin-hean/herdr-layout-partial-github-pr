import { exec, readTextFile } from "herdr";
import { detectLanguage, tokenizeLine } from "./highlight.js";

// Never write under .git during reads so watchFolder doesn't self-trigger.
const READ = [
  "--no-optional-locks",
  "-c", "core.fsmonitor=false",
  "-c", "diff.autoRefreshIndex=false",
];

const untab = (text) =>
  text.replace(/[^\t]*\t/g, (s) =>
    s.slice(0, -1).padEnd((s.length - 1) - ((s.length - 1) % 4) + 4)
  );

const countLines = (text) =>
  text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;

function git(root, on, args) {
  return exec("git", [...READ, ...args], { cwd: root, on });
}

function normalizePath(p) {
  if (!p) return null;
  const isAbs = p.startsWith("/");
  const parts = p.split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!isAbs) out.push("..");
    } else {
      out.push(part);
    }
  }
  return (isAbs ? "/" : "") + out.join("/");
}

function resolveGitPath(root, raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed.startsWith("/") ? normalizePath(trimmed) : trimmed;
  }
  return normalizePath(`${root}/${trimmed}`);
}

function isUnmergedXY(xy) {
  return (
    xy === "DD" ||
    xy === "AU" ||
    xy === "UD" ||
    xy === "UA" ||
    xy === "DU" ||
    xy === "AA" ||
    xy === "UU"
  );
}

function unquoteGitPath(line) {
  if (line.length >= 2 && line.startsWith('"') && line.endsWith('"')) {
    return line.slice(1, -1).replace(/\\(["\\tnr])/g, (_, ch) => {
      if (ch === "t") return "\t";
      if (ch === "n") return "\n";
      if (ch === "r") return "\r";
      return ch;
    });
  }
  return line;
}

const CHECK_IGNORE_CHUNK = 200;
const MAX_CHECK_IGNORE_PATHS = 2000;

async function findIgnoredPaths(root, on, paths) {
  const ignored = new Set();
  if (!paths.length) return ignored;
  const target = paths.slice(0, MAX_CHECK_IGNORE_PATHS);
  const chunks = [];
  for (let i = 0; i < target.length; i += CHECK_IGNORE_CHUNK) {
    chunks.push(target.slice(i, i + CHECK_IGNORE_CHUNK));
  }
  const results = await Promise.all(
    chunks.map((chunk) =>
      git(root, on, ["-c", "core.quotePath=false", "check-ignore", "--no-index", "--", ...chunk]).catch(
        () => null
      )
    )
  );
  for (const res of results) {
    if (!res || res.code !== 0 || !res.stdout) continue;
    for (const raw of res.stdout.split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (!line) continue;
      ignored.add(unquoteGitPath(line));
    }
  }
  return ignored;
}

export function humanizeTitle(branch, repoName, commits, isWorktreeOnly) {
  if (commits.length > 0 && commits[0].subject) {
    return commits[0].subject;
  }
  if (branch && !isWorktreeOnly && branch !== "main" && branch !== "master" && branch !== "HEAD") {
    const cleaned = branch
      .replace(/^(feat|feature|fix|bugfix|chore|refactor|docs|test|perf|ci)\//i, (_, p) => `${p.toLowerCase()}: `)
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }
  return `${repoName || "Repository"} — local changes`;
}

async function pickFresherRef(root, on, localRef, remoteRef) {
  const res = await git(root, on, ["rev-list", "--left-right", "--count", `${localRef}...${remoteRef}`]).catch(
    () => null
  );
  if (res?.code === 0 && res.stdout.trim()) {
    const [localOnly, remoteOnly] = res.stdout
      .trim()
      .split(/\s+/)
      .map((n) => Number.parseInt(n, 10) || 0);
    // In linked worktrees, local main often lags behind origin/main because main is checked out elsewhere.
    if (remoteOnly > 0 && localOnly === 0) return remoteRef;
  }
  return localRef;
}

async function detectBaseBranch(root, on, branch, branches, remoteBranches = []) {
  // 1. Check origin/HEAD symbolic ref
  const sym = await git(root, on, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => null);
  if (sym?.code === 0) {
    const ref = sym.stdout.trim();
    const short = ref.replace(/^origin\//, "");
    if (branches.includes(short)) {
      if (branch !== short && ref && ref !== short && remoteBranches.includes(ref)) {
        return pickFresherRef(root, on, short, ref);
      }
      return short;
    }
    if (ref) return ref;
  }
  // 2. Check common default branches (preferring fresher origin/<base> when on a feature/worktree branch)
  for (const candidate of ["main", "master", "develop", "trunk"]) {
    const hasLocal = branches.includes(candidate);
    const remoteRef = `origin/${candidate}`;
    const hasRemote = remoteBranches.includes(remoteRef);
    if (hasLocal && hasRemote) {
      if (branch !== candidate) return pickFresherRef(root, on, candidate, remoteRef);
      return candidate;
    }
    if (hasLocal) return candidate;
    if (hasRemote) return remoteRef;
  }
  for (const candidate of ["origin/main", "origin/master"]) {
    const ok = await git(root, on, ["rev-parse", "--verify", "--quiet", candidate]).catch(() => null);
    if (ok?.code === 0) return candidate;
  }
  return branch || "HEAD";
}

function buildBaseOptions(base, branch, branches, remoteBranches) {
  const options = [];
  const seen = new Set();
  const add = (ref) => {
    if (!ref || ref === "HEAD" || seen.has(ref)) return;
    seen.add(ref);
    options.push(ref);
  };

  add(base);
  for (const name of ["main", "master", "develop", "trunk"]) {
    if (branches.includes(name)) add(name);
    const remote = `origin/${name}`;
    if (remoteBranches.includes(remote)) add(remote);
  }
  for (const b of branches) {
    if (b === branch) continue;
    add(b);
    if (options.length >= 16) break;
  }
  return options;
}

export async function loadRepoPR(cwd, on, { baseOverride, modeOverride } = {}) {
  const top = await exec("git", [...READ, "rev-parse", "--show-toplevel"], { cwd, on });
  if (top.code !== 0) {
    return { error: "Not a git repository" };
  }
  const root = top.stdout.trim();
  const repoName = root.split("/").filter(Boolean).pop() || root;

  const [
    branchRes,
    headRes,
    branchesRes,
    remoteBranchesRes,
    statusRes,
    gitDirsRes,
    mergeHeadRes,
    originRes,
  ] = await Promise.all([
    git(root, on, ["branch", "--show-current"]),
    git(root, on, ["rev-parse", "--verify", "--quiet", "HEAD"]),
    git(root, on, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]),
    git(root, on, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]),
    git(root, on, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]),
    git(root, on, ["rev-parse", "--git-dir", "--git-common-dir"]),
    git(root, on, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]),
    git(root, on, ["remote", "get-url", "origin"]),
  ]);

  const gitDirLines = gitDirsRes.code === 0 ? gitDirsRes.stdout.trim().split("\n") : [];
  const gitDir = resolveGitPath(root, gitDirLines[0]);
  const gitCommonDir = resolveGitPath(root, gitDirLines[1]) || gitDir;
  const isLinkedWorktree = Boolean(gitDir && gitCommonDir && gitDir !== gitCommonDir);
  const mergeInProgress = mergeHeadRes.code === 0;
  const hasOriginRemote = originRes.code === 0;

  const hasHead = headRes.code === 0;
  const rawBranch = branchRes.stdout.trim();
  const isDetached = hasHead && !rawBranch;
  const branch = rawBranch || (hasHead ? headRes.stdout.trim().slice(0, 7) : "unborn");
  const branches = branchesRes.code === 0
    ? branchesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean)
    : [];
  const remoteBranches = remoteBranchesRes.code === 0
    ? remoteBranchesRes.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s && s !== "origin" && s !== "origin/HEAD")
    : [];

  let base =
    baseOverride && baseOverride !== "__auto__"
      ? baseOverride
      : await detectBaseBranch(root, on, branch, branches, remoteBranches);
  if (base && base !== "HEAD") {
    const valid = await git(root, on, ["rev-parse", "--verify", "--quiet", base]).catch(() => null);
    if (valid?.code !== 0) base = await detectBaseBranch(root, on, branch, branches, remoteBranches);
  }

  const baseOptions = buildBaseOptions(base, branch, branches, remoteBranches);
  const sameBranch = !hasHead || !base || base === branch || base === "HEAD";
  let effectiveMode = modeOverride === "worktree" || sameBranch ? "worktree" : "branch";

  let diffRef = "HEAD";
  let mergeBase = null;
  let commits = [];
  let aheadCount = 0;
  let behindCount = 0;

  if (hasHead && base && !sameBranch) {
    const [mbRes, countsRes] = await Promise.all([
      effectiveMode === "branch"
        ? git(root, on, ["merge-base", base, "HEAD"]).catch(() => null)
        : Promise.resolve(null),
      git(root, on, ["rev-list", "--left-right", "--count", `${base}...HEAD`]).catch(() => null),
    ]);

    if (countsRes?.code === 0 && countsRes.stdout.trim()) {
      const [behind, ahead] = countsRes.stdout
        .trim()
        .split(/\s+/)
        .map((n) => Number.parseInt(n, 10) || 0);
      behindCount = behind;
      aheadCount = ahead;
    }

    if (effectiveMode === "branch") {
      if (mbRes?.code === 0 && mbRes.stdout.trim()) {
        mergeBase = mbRes.stdout.trim();
        diffRef = mergeBase;
        const logRes = await git(root, on, [
          "log",
          "--max-count=30",
          "--format=%h%x09%s%x09%cr",
          `${mergeBase}..HEAD`,
        ]);
        if (logRes.code === 0 && logRes.stdout.trim()) {
          commits = logRes.stdout.trim().split("\n").map((line) => {
            const [sha, subject, when] = line.split("\t");
            return { sha, subject: subject || "", when: when || "" };
          });
        }
      } else {
        effectiveMode = "worktree";
      }
    }
  }

  // Gather untracked, dirty tracked, and conflicted files
  const statusEntries = statusRes.code === 0 ? statusRes.stdout.split("\0").filter(Boolean) : [];
  const untracked = new Set();
  const dirtyMap = new Map();
  const conflictedSet = new Set();
  for (const entry of statusEntries) {
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (!filePath) continue;
    if (xy === "??") {
      // Skip nested git repos / unignored worktree directories reported with trailing "/"
      if (!filePath.endsWith("/")) untracked.add(filePath);
    } else {
      dirtyMap.set(filePath, xy);
      if (isUnmergedXY(xy)) conflictedSet.add(filePath);
    }
  }
  const conflictedFiles = Array.from(conflictedSet).sort((a, b) => a.localeCompare(b));
  const dirtyTrackedCount = dirtyMap.size;

  // Gather diff stats & status against diffRef (includes both branch commits + working tree!)
  const filesMap = new Map();
  if (hasHead) {
    const [numRes, nameStatusRes] = await Promise.all([
      git(root, on, ["diff", diffRef, "--numstat", "-z", "--no-renames"]),
      git(root, on, ["diff", diffRef, "--name-status", "-z", "--no-renames"]),
    ]);

    const numstatMap = new Map();
    if (numRes.code === 0) {
      for (const entry of numRes.stdout.split("\0").filter(Boolean)) {
        const [a, d, ...rest] = entry.split("\t");
        if (!rest.length) continue;
        const filePath = rest.join("\t");
        numstatMap.set(filePath, {
          add: Number(a) || 0,
          del: Number(d) || 0,
          binary: a === "-",
        });
      }
    }

    if (nameStatusRes.code === 0) {
      const parts = nameStatusRes.stdout.split("\0");
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const st = parts[i];
        const filePath = parts[i + 1];
        if (!st || !filePath) continue;
        const code = st[0];
        const isConflicted = conflictedSet.has(filePath);
        // With diff.autoRefreshIndex=false, stat-only (mtime) changes show as M in --name-status
        // while --numstat omits them because content/mode are identical. Filter those ghosts out.
        if (numRes.code === 0 && code === "M" && !numstatMap.has(filePath) && !isConflicted) {
          continue;
        }
        const stat = numstatMap.get(filePath);
        filesMap.set(filePath, {
          path: filePath,
          status: isConflicted
            ? "U"
            : code === "A" || code === "D" || code === "M" || code === "U"
            ? code
            : "M",
          add: stat?.add ?? 0,
          del: stat?.del ?? 0,
          binary: stat?.binary ?? false,
          fresh: false,
          dirty: dirtyMap.has(filePath),
        });
      }
    }

    for (const [filePath, stat] of numstatMap.entries()) {
      if (filesMap.has(filePath)) continue;
      filesMap.set(filePath, {
        path: filePath,
        status: conflictedSet.has(filePath) ? "U" : "M",
        add: stat.add,
        del: stat.del,
        binary: stat.binary,
        fresh: false,
        dirty: dirtyMap.has(filePath),
      });
    }

    for (const filePath of conflictedSet) {
      if (!filesMap.has(filePath)) {
        filesMap.set(filePath, {
          path: filePath,
          status: "U",
          add: 0,
          del: 0,
          binary: false,
          fresh: false,
          dirty: true,
        });
      }
    }
  } else {
    // Repo with no HEAD commit yet: use staged + unstaged
    for (const [filePath, xy] of dirtyMap.entries()) {
      filesMap.set(filePath, {
        path: filePath,
        status: xy.includes("D") ? "D" : xy.includes("A") ? "A" : "M",
        add: 0,
        del: 0,
        binary: false,
        fresh: xy.includes("A"),
        dirty: true,
      });
    }
  }

  // Add untracked files
  for (const filePath of untracked) {
    if (!filesMap.has(filePath)) {
      filesMap.set(filePath, {
        path: filePath,
        status: "A",
        add: 0,
        del: 0,
        binary: false,
        fresh: true,
        dirty: true,
      });
    }
  }

  const allFiles = Array.from(filesMap.values()).sort((a, b) => a.path.localeCompare(b.path));
  const ignoredSet = await findIgnoredPaths(
    root,
    on,
    allFiles.map((f) => f.path)
  );
  for (const f of allFiles) {
    f.ignored = ignoredSet.has(f.path);
  }
  const limited = allFiles.length > 500;
  let files;
  if (limited) {
    const nonIgnored = allFiles.filter((f) => !f.ignored);
    const ignored = allFiles.filter((f) => f.ignored);
    files = [...nonIgnored.slice(0, 500), ...ignored.slice(0, Math.max(0, 500 - nonIgnored.length))].sort(
      (a, b) => a.path.localeCompare(b.path)
    );
  } else {
    files = allFiles;
  }

  return {
    root,
    gitDir,
    gitCommonDir,
    isLinkedWorktree,
    repoName,
    branch,
    isDetached,
    base,
    branches,
    baseOptions,
    hasOriginRemote,
    hasHead,
    diffRef: hasHead ? diffRef : null,
    mergeBase,
    effectiveMode,
    sameBranch,
    aheadCount,
    behindCount,
    dirtyTrackedCount,
    mergeInProgress,
    conflictedFiles,
    commits,
    files,
    limited,
    title: humanizeTitle(branch, repoName, commits, effectiveMode === "worktree"),
    error: null,
  };
}

export async function fetchOriginBase(root, on, base) {
  if (!root) return { ok: false, error: "No repository loaded." };
  const branchName = base && base !== "HEAD" ? base.replace(/^origin\//, "") : "";
  const args = ["-c", "credential.interactive=never", "fetch", "--no-tags", "origin"];
  if (branchName && !branchName.startsWith("-")) args.push(branchName);
  const res = await exec("git", args, { cwd: root, on, timeout: 30_000 });
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || `git fetch failed (exit ${res.code})`).trim();
    return { ok: false, error: detail.split("\n").slice(-2).join(" · ").slice(0, 220) };
  }
  return { ok: true, ref: branchName ? `origin/${branchName}` : "origin" };
}

export async function mergeBaseIntoBranch(root, on, base) {
  if (!root || !base || base === "HEAD" || base.startsWith("-")) {
    return { status: "error", error: "Invalid base branch to merge." };
  }

  const mergeHead = await git(root, on, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).catch(() => null);
  if (mergeHead?.code === 0) {
    return {
      status: "merge_in_progress",
      error: "A merge is already in progress. Resolve conflicts or abort the merge first.",
    };
  }

  const dirtyRes = await git(root, on, [
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
    "--untracked-files=no",
  ]).catch(() => null);
  if (dirtyRes?.code === 0 && dirtyRes.stdout.split("\0").some(Boolean)) {
    return {
      status: "dirty",
      error: "Commit or stash uncommitted changes before updating this branch.",
    };
  }

  const valid = await git(root, on, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).catch(() => null);
  if (valid?.code !== 0) {
    return { status: "error", error: `Base ref '${base}' could not be resolved.` };
  }

  const res = await exec("git", ["merge", "--no-edit", base], { cwd: root, on, timeout: 60_000 });
  if (res.code === 0) {
    const out = (res.stdout || "").trim();
    if (/already up[- ]to[- ]date/i.test(out)) {
      return { status: "up_to_date", message: `Branch is already up to date with ${base}.` };
    }
    return { status: "merged", message: `Merged ${base} into current branch.` };
  }

  const afterMergeHead = await git(root, on, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).catch(
    () => null
  );
  if (afterMergeHead?.code === 0) {
    const conflictRes = await git(root, on, ["diff", "--name-only", "--diff-filter=U", "-z"]).catch(() => null);
    const conflicts =
      conflictRes?.code === 0
        ? conflictRes.stdout.split("\0").filter(Boolean).sort((a, b) => a.localeCompare(b))
        : [];
    return {
      status: "conflict",
      conflicts,
      error:
        conflicts.length > 0
          ? `Merge conflicts in ${conflicts.length} file${conflicts.length === 1 ? "" : "s"}.`
          : "Merge paused due to conflicts.",
    };
  }

  const detail = (res.stderr || res.stdout || `git merge failed (exit ${res.code})`).trim();
  return {
    status: "error",
    error: detail.split("\n").slice(-3).join(" · ").slice(0, 240),
  };
}

export async function abortMerge(root, on) {
  if (!root) return { ok: false, error: "No repository loaded." };
  const res = await exec("git", ["merge", "--abort"], { cwd: root, on, timeout: 30_000 });
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || `git merge --abort failed (exit ${res.code})`).trim();
    return { ok: false, error: detail.split("\n").slice(-2).join(" · ").slice(0, 220) };
  }
  return { ok: true, error: null };
}

export function parseDiffRows(lines, lang = "plain") {
  let oldLine = 0;
  let newLine = 0;
  return lines.map((line, index) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      return { id: `h-${index}`, kind: "@", oldLine: null, newLine: null, text: line, tokens: null };
    }
    const kind = line[0];
    if (kind === "-") {
      const text = untab(line.slice(1));
      const row = { id: `d-${oldLine}-${index}`, kind: "-", oldLine, newLine: null, text, tokens: tokenizeLine(text, lang) };
      oldLine++;
      return row;
    }
    if (kind === "+") {
      const text = untab(line.slice(1));
      const row = { id: `a-${newLine}-${index}`, kind: "+", oldLine: null, newLine, text, tokens: tokenizeLine(text, lang) };
      newLine++;
      return row;
    }
    if (kind === " ") {
      const text = untab(line.slice(1));
      const row = { id: `c-${newLine}-${index}`, kind: " ", oldLine, newLine, text, tokens: tokenizeLine(text, lang) };
      oldLine++;
      newLine++;
      return row;
    }
    return { id: `m-${index}`, kind: "", oldLine: null, newLine: null, text: line, tokens: [{ kind: "comment", text: line }] };
  });
}

export async function loadFileDiff(repo, file, on) {
  if (!repo?.root || !file) return { rows: [], add: 0, del: 0, lang: "plain" };
  const lang = detectLanguage(file.path);
  if (file.fresh || (!repo.hasHead && file.status === "A")) {
    const text = await readTextFile(`${repo.root}/${file.path}`, { on }).catch(() => null);
    if (text === null) {
      return { rows: parseDiffRows(["Cannot preview this file (binary, too large, or unreadable)"]), add: 0, del: 0, lang };
    }
    if (text.includes("\0")) {
      return { rows: parseDiffRows(["Binary file · no text diff"]), add: 0, del: 0, lang };
    }
    const total = countLines(text);
    const rawLines = text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500);
    const lines = [`@@ -0,0 +1,${total} @@`, ...rawLines.map((l) => `+${l}`)];
    return {
      rows: parseDiffRows(lines.map((l) => (l.length > 2000 ? l.slice(0, 2000) + "…" : l)), lang),
      add: total,
      del: 0,
      lang,
    };
  }

  const diffArgs = repo.diffRef
    ? ["diff", repo.diffRef, "--no-ext-diff", "--no-textconv", "--no-color", "--", file.path]
    : ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--", file.path];
  const r = await git(repo.root, on, diffArgs);
  if (r.code !== 0) {
    throw new Error(r.stderr || "git diff failed");
  }
  const all = r.stdout.replace(/\n$/, "").split("\n");
  const firstHunk = all.findIndex((l) => l.startsWith("@@"));
  const lines = firstHunk < 0
    ? [file.binary ? "Binary file changed" : "No text diff available"]
    : all.slice(firstHunk, firstHunk + 1500);
  return {
    rows: parseDiffRows(lines.map((l) => (l.length > 2000 ? l.slice(0, 2000) + "…" : l)), lang),
    add: file.add,
    del: file.del,
    lang,
  };
}

const MAX_PREVIEW_BYTES = 400000;

export async function loadFileContent(repo, file, on) {
  if (!repo?.root || !file) {
    return { text: "", deleted: false, truncated: false, error: "No file selected" };
  }
  if (file.status === "D") {
    const ref = repo.diffRef || "HEAD";
    const res = await git(repo.root, on, ["show", `${ref}:${file.path}`]).catch(() => null);
    if (!res || res.code !== 0) {
      return { text: "", deleted: true, truncated: false, error: "Cannot load deleted file from git history" };
    }
    if (res.stdout.includes("\0")) {
      return { text: "", deleted: true, truncated: false, error: "Binary file · no preview available" };
    }
    const truncated = res.stdout.length > MAX_PREVIEW_BYTES;
    return {
      text: truncated ? res.stdout.slice(0, MAX_PREVIEW_BYTES) : res.stdout,
      deleted: true,
      truncated,
      error: null,
    };
  }

  const text = await readTextFile(`${repo.root}/${file.path}`, { on }).catch(() => null);
  if (text === null) {
    return { text: "", deleted: false, truncated: false, error: "Cannot read file for preview" };
  }
  if (text.includes("\0")) {
    return { text: "", deleted: false, truncated: false, error: "Binary file · no preview available" };
  }
  const truncated = text.length > MAX_PREVIEW_BYTES;
  return {
    text: truncated ? text.slice(0, MAX_PREVIEW_BYTES) : text,
    deleted: false,
    truncated,
    error: null,
  };
}
