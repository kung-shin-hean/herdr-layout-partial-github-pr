import { agents, panes, spaces, focused, hc, layoutOptions } from "herdr";

export function listTargets() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const allAgents = agents();
  const allPanes = panes();

  const seen = new Set();
  const targets = [];

  const pushAgent = (a, inSpace) => {
    if (!a?.address || seen.has(a.address)) return;
    seen.add(a.address);
    targets.push({
      address: a.address,
      name: a.program?.name || a.app || "Agent",
      title: a.pane_name || a.tab_name || a.title || a.address,
      status: a.status,
      isAgent: true,
      inSpace,
      focused: a.focused || f?.terminal === a.address,
      icon: a.program?.icon ?? null,
      tint: Boolean(a.program?.tint),
    });
  };

  // 1. Agents in active space (focused first)
  if (space) {
    const spaceAgents = allAgents.filter((a) => a.space === space.id);
    spaceAgents.sort((a, b) => Number(b.focused) - Number(a.focused));
    for (const a of spaceAgents) pushAgent(a, true);
  }

  // 2. Fallback: terminal panes in active space (non-agent or undetected agent)
  if (space) {
    const tabIds = new Set((space.tabs ?? []).map((t) => t.id));
    const spacePanes = allPanes.filter((p) => p.terminal && tabIds.has(p.tab));
    spacePanes.sort((a, b) => Number(b.focused) - Number(a.focused));
    for (const p of spacePanes) {
      if (seen.has(p.terminal)) continue;
      seen.add(p.terminal);
      targets.push({
        address: p.terminal,
        name: p.program?.name || "Terminal",
        title: p.name || p.title || p.terminal,
        status: p.status || "idle",
        isAgent: Boolean(p.program?.agent || p.status),
        inSpace: true,
        focused: p.focused || f?.terminal === p.terminal,
        icon: p.program?.icon ?? null,
        tint: Boolean(p.program?.tint),
      });
    }
  }

  // 3. Agents in other spaces (if user wants to route review there)
  for (const a of allAgents) {
    if (!space || a.space !== space.id) pushAgent(a, false);
  }

  return targets;
}

export function resolveTarget(selectedAddress) {
  const targets = listTargets();
  if (!targets.length) return { target: null, targets };
  if (selectedAddress) {
    const match = targets.find((t) => t.address === selectedAddress);
    if (match) return { target: match, targets };
  }
  return { target: targets[0], targets };
}

export function buildReviewPrompt({ verdict, repo, summary, comments }) {
  const branch = repo?.branch || "current branch";
  const base = repo?.effectiveMode === "worktree" ? "HEAD (working tree)" : repo?.base || "main";
  const createPrMode = layoutOptions().create_pr_action || "create_pr";

  const lines = [];
  if (verdict === "create_pr") {
    lines.push(`[PR Review: CREATE PR] Branch \`${branch}\` (against \`${base}\`)`);
  } else {
    lines.push(`[PR Review: FEEDBACK] Branch \`${branch}\` (against \`${base}\`)`);
  }

  if (summary && summary.trim()) {
    lines.push("");
    lines.push("Summary:");
    lines.push(summary.trim());
  }

  if (comments.length > 0) {
    lines.push("");
    lines.push("Inline comments:");
    const VALID_SEVERITIES = new Set(["bug", "warning", "suggestion", "nit"]);
    comments.forEach((c, i) => {
      const lineRef = c.line ? `L${c.line}` : c.oldLine ? `old L${c.oldLine}` : "diff";
      const snippet = String(c.code ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 90);
      const quote = snippet ? ` (\`${snippet.replace(/`/g, "'")}\`)` : "";
      const rawSev = typeof c.severity === "string" ? c.severity.trim().toLowerCase() : "";
      const sev = VALID_SEVERITIES.has(rawSev) ? `[${rawSev}] ` : "";
      const safeFile = String(c.file ?? "unknown").replace(/[`\r\n]+/g, "").trim() || "unknown";
      const safeBody = String(c.body ?? "").trim();
      lines.push(`${i + 1}. ${sev}\`${safeFile}:${lineRef}\`${quote}: ${safeBody}`);
    });
  }

  lines.push("");
  if (verdict === "create_pr") {
    if (createPrMode === "commit_push") {
      lines.push("Looks good! Please commit any remaining changes and push this branch.");
    } else {
      lines.push("Looks good! Please commit any remaining changes, push this branch, and create a pull request.");
    }
  } else if (comments.length > 0) {
    lines.push("Please address these review comments and let me know once the diff is ready for re-review.");
  } else {
    lines.push("Please address this review feedback and let me know once the diff is ready for re-review.");
  }

  return lines.join("\n");
}

export function buildConflictResolvePrompt({ repo, conflicts }) {
  const branch = repo?.branch || "current branch";
  const base = repo?.base || "main";
  const files = Array.isArray(conflicts) ? conflicts.filter(Boolean) : [];
  const lines = [
    `[PR Update Branch: MERGE CONFLICTS] Merging \`${base}\` into \`${branch}\``,
    "",
    `A git merge of \`${base}\` into \`${branch}\` is currently in progress in \`${repo?.root || "this repository"}\` with conflicts.`,
  ];

  if (files.length > 0) {
    lines.push("");
    lines.push("Conflicted files:");
    files.forEach((f, i) => {
      const safeFile = String(f).replace(/[`\r\n]+/g, "").trim();
      if (safeFile) lines.push(`${i + 1}. \`${safeFile}\``);
    });
  }

  lines.push("");
  lines.push(
    "Please resolve the merge conflicts preserving the intended behavior of both branches, stage the resolved files, and finish the merge commit."
  );
  return lines.join("\n");
}

function parseHcJson(stdout) {
  if (typeof stdout !== "string") return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Pastes the prompt into the terminal and presses Enter via `hc send`.
 *
 * `hc send` waits while a person has an unsent draft in that terminal (up to 60 s after
 * their last key) and delivers right after they send or clear it, so the call can take a
 * while; callers should say so. It never presses an extra Enter on its own: `hc keys`
 * does not wait for a draft, so a blind Enter could submit whatever the developer is
 * typing. When the agent did not start (`started === false`), callers tell the
 * developer to check the terminal instead.
 */
export async function dispatchReviewToAgent(targetAddress, promptText) {
  const res = await hc(["send", "--json", targetAddress, promptText]);
  if (res.code !== 0) {
    const err = (res.stderr || res.stdout || "hc send failed").trim();
    throw new Error(err);
  }
  const parsed = parseHcJson(res.stdout);
  const started = parsed?.started ?? null;
  const status = parsed?.status ?? null;
  return {
    ...res,
    started,
    status,
    turn: parsed?.turn ?? null,
    // Agent reports status but did not pick the text up: it may still sit in its input.
    notStarted: started === false && status !== "working",
  };
}
