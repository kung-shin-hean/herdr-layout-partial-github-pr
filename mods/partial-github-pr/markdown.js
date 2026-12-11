// Pure-JS GitHub-Flavored Markdown parser for Partial GitHub PR preview.
// Pre-parses blocks, inline segments, and syntax-highlighted fenced code once on load.

import { detectLanguage, tokenizeLine } from "./highlight.js";

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx", "mkd", "mdown"]);
const MAX_MD_LINES = 2500;
const MAX_CODE_LINES = 600;
const MAX_INLINE_SEGMENTS = 260;

export function isMarkdownFile(filePath) {
  if (typeof filePath !== "string" || !filePath) return false;
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return false;
  return MARKDOWN_EXTS.has(lower.slice(dot + 1));
}

export function computeChangedLines(diffRows) {
  const set = new Set();
  if (!Array.isArray(diffRows)) return set;
  for (const row of diffRows) {
    if (row?.kind === "+" && row.newLine != null) {
      set.add(row.newLine);
    }
  }
  return set;
}

const FENCE_LANG_ALIASES = {
  cs: { lang: "csharp", label: "C#" },
  csharp: { lang: "csharp", label: "C#" },
  "c#": { lang: "csharp", label: "C#" },
  ts: { lang: "js", label: "TypeScript" },
  typescript: { lang: "js", label: "TypeScript" },
  tsx: { lang: "js", label: "TSX" },
  js: { lang: "js", label: "JavaScript" },
  javascript: { lang: "js", label: "JavaScript" },
  jsx: { lang: "js", label: "JSX" },
  mjs: { lang: "js", label: "JavaScript" },
  cjs: { lang: "js", label: "JavaScript" },
  rs: { lang: "rust", label: "Rust" },
  rust: { lang: "rust", label: "Rust" },
  py: { lang: "python", label: "Python" },
  python: { lang: "python", label: "Python" },
  go: { lang: "go", label: "Go" },
  golang: { lang: "go", label: "Go" },
  c: { lang: "c", label: "C" },
  h: { lang: "c", label: "C/C++" },
  cpp: { lang: "c", label: "C++" },
  "c++": { lang: "c", label: "C++" },
  hlsl: { lang: "c", label: "HLSL" },
  shader: { lang: "c", label: "Shader" },
  json: { lang: "json", label: "JSON" },
  jsonc: { lang: "json", label: "JSONC" },
  yaml: { lang: "yaml", label: "YAML" },
  yml: { lang: "yaml", label: "YAML" },
  sh: { lang: "shell", label: "Shell" },
  bash: { lang: "shell", label: "Bash" },
  zsh: { lang: "shell", label: "Zsh" },
  shell: { lang: "shell", label: "Shell" },
  md: { lang: "markdown", label: "Markdown" },
  markdown: { lang: "markdown", label: "Markdown" },
  mermaid: { lang: "plain", label: "Mermaid" },
  diff: { lang: "plain", label: "Diff" },
  sql: { lang: "plain", label: "SQL" },
  html: { lang: "plain", label: "HTML" },
  css: { lang: "plain", label: "CSS" },
  xml: { lang: "plain", label: "XML" },
  toml: { lang: "yaml", label: "TOML" },
};

function resolveFenceLang(info) {
  const raw = (info || "").trim().split(/\s+/)[0] || "";
  if (!raw) return { lang: "plain", label: "" };
  const lower = raw.toLowerCase();
  if (FENCE_LANG_ALIASES[lower]) return FENCE_LANG_ALIASES[lower];
  const detected = detectLanguage(`file.${lower}`);
  return { lang: detected, label: raw };
}

function pushTextRun(runs, text) {
  if (!text) return;
  const last = runs[runs.length - 1];
  if (last && last.kind === "text") {
    last.text += text;
  } else {
    runs.push({ kind: "text", text });
  }
}

function findMatchingParen(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingBracket(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripSimpleInlineMarkers(s) {
  return String(s || "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!~])/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*\*([^*]+)\*\*\*/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1");
}

function findClosingDelimiter(str, from, delim) {
  const dLen = delim.length;
  for (let i = from; i <= str.length - dLen; i++) {
    if (str[i] === "\\") {
      i++;
      continue;
    }
    if (str.slice(i, i + dLen) === delim) {
      // Ensure non-empty content and not preceded by whitespace for emphasis
      if (i > from && str[i - 1] !== " " && str[i - 1] !== "\t") {
        // For single _ ensure not followed by word char
        if (delim === "_" && /[A-Za-z0-9]/.test(str[i + 1] ?? "")) continue;
        return i;
      }
    }
  }
  return -1;
}

export function parseInline(raw) {
  const input = String(raw || "");
  if (!input) {
    return { runs: [], plainOnly: true, plainText: "", segments: [] };
  }

  const runs = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i];

    // Backslash escape
    if (ch === "\\" && i + 1 < n && /[\\`*_{}[\]()#+\-.!~|<>]/.test(input[i + 1])) {
      pushTextRun(runs, input[i + 1]);
      i += 2;
      continue;
    }

    // Inline code (`...` or ``...``)
    if (ch === "`") {
      let tickCount = 1;
      while (input[i + tickCount] === "`") tickCount++;
      const delim = "`".repeat(tickCount);
      const end = input.indexOf(delim, i + tickCount);
      if (end !== -1) {
        let content = input.slice(i + tickCount, end);
        if (content.length >= 2 && content.startsWith(" ") && content.endsWith(" ") && content.trim()) {
          content = content.slice(1, -1);
        }
        runs.push({ kind: "code", text: content });
        i = end + tickCount;
        continue;
      }
      pushTextRun(runs, delim);
      i += tickCount;
      continue;
    }

    // Image ![alt](src)
    if (ch === "!" && input[i + 1] === "[") {
      const closeBracket = findMatchingBracket(input, i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = findMatchingParen(input, closeBracket + 1);
        if (closeParen !== -1) {
          const alt = input.slice(i + 2, closeBracket).trim();
          const rawSrc = input.slice(closeBracket + 2, closeParen).trim();
          const src = rawSrc.split(/\s+/)[0].replace(/^<|>$/g, "");
          runs.push({ kind: "image", alt: alt || src, src });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Link [label](href)
    if (ch === "[") {
      const closeBracket = findMatchingBracket(input, i);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = findMatchingParen(input, closeBracket + 1);
        if (closeParen !== -1) {
          const label = stripSimpleInlineMarkers(input.slice(i + 1, closeBracket));
          const rawHref = input.slice(closeBracket + 2, closeParen).trim();
          const href = rawHref.split(/\s+/)[0].replace(/^<|>$/g, "");
          runs.push({ kind: "link", text: label || href, href });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Autolink <https://...>
    if (ch === "<") {
      const m = /^<(https?:\/\/[^\s<>]+)>/.exec(input.slice(i));
      if (m) {
        runs.push({ kind: "link", text: m[1], href: m[1] });
        i += m[0].length;
        continue;
      }
    }

    // Bare URL https://...
    if (
      ch === "h" &&
      (i === 0 || /[\s(]/.test(input[i - 1])) &&
      (input.startsWith("https://", i) || input.startsWith("http://", i))
    ) {
      const m = /^https?:\/\/[^\s<>)\]]+/.exec(input.slice(i));
      if (m) {
        let url = m[0];
        while (url.length > 8 && /[.,;:!?]$/.test(url)) {
          url = url.slice(0, -1);
        }
        runs.push({ kind: "link", text: url, href: url });
        i += url.length;
        continue;
      }
    }

    // Strikethrough ~~text~~
    if (ch === "~" && input[i + 1] === "~" && input[i + 2] && input[i + 2] !== " ") {
      const end = findClosingDelimiter(input, i + 2, "~~");
      if (end !== -1) {
        runs.push({ kind: "strike", text: stripSimpleInlineMarkers(input.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    // Bold + Italic ***text*** or ___text___
    if (
      (ch === "*" && input[i + 1] === "*" && input[i + 2] === "*") ||
      (ch === "_" && input[i + 1] === "_" && input[i + 2] === "_" && (i === 0 || !/[A-Za-z0-9]/.test(input[i - 1])))
    ) {
      const delim = ch.repeat(3);
      if (input[i + 3] && input[i + 3] !== " ") {
        const end = findClosingDelimiter(input, i + 3, delim);
        if (end !== -1) {
          runs.push({ kind: "bold_italic", text: stripSimpleInlineMarkers(input.slice(i + 3, end)) });
          i = end + 3;
          continue;
        }
      }
    }

    // Bold **text** or __text__
    if (
      (ch === "*" && input[i + 1] === "*") ||
      (ch === "_" && input[i + 1] === "_" && (i === 0 || !/[A-Za-z0-9]/.test(input[i - 1])))
    ) {
      const delim = ch.repeat(2);
      if (input[i + 2] && input[i + 2] !== " ") {
        const end = findClosingDelimiter(input, i + 2, delim);
        if (end !== -1) {
          runs.push({ kind: "bold", text: stripSimpleInlineMarkers(input.slice(i + 2, end)) });
          i = end + 2;
          continue;
        }
      }
    }

    // Italic *text* or _text_
    if (
      ch === "*" ||
      (ch === "_" && (i === 0 || !/[A-Za-z0-9]/.test(input[i - 1])))
    ) {
      if (input[i + 1] && input[i + 1] !== " " && input[i + 1] !== ch) {
        const end = findClosingDelimiter(input, i + 1, ch);
        if (end !== -1) {
          runs.push({ kind: "italic", text: stripSimpleInlineMarkers(input.slice(i + 1, end)) });
          i = end + 1;
          continue;
        }
      }
    }

    pushTextRun(runs, ch);
    i++;
  }

  const plainText = runs
    .map((r) => (r.kind === "image" ? `[${r.alt}]` : r.text))
    .join("");
  const plainOnly = runs.every((r) => r.kind === "text");

  if (plainOnly) {
    return { runs, plainOnly: true, plainText, segments: [] };
  }

  // Pre-split formatted inline runs into word-level segments so GPUI h_flex().flex_wrap()
  // wraps inline mixed prose cleanly without block-level breaks.
  const segments = [];
  let overflowed = false;
  for (const run of runs) {
    if (run.kind === "code" || run.kind === "image") {
      segments.push(run);
      if (segments.length > MAX_INLINE_SEGMENTS) {
        overflowed = true;
        break;
      }
      continue;
    }
    const parts = run.text.match(/\S+\s*|\s+/g) ?? [run.text];
    for (const part of parts) {
      segments.push(
        run.kind === "link"
          ? { kind: "link", text: part, href: run.href }
          : { kind: run.kind, text: part }
      );
      if (segments.length > MAX_INLINE_SEGMENTS) {
        overflowed = true;
        break;
      }
    }
    if (overflowed) break;
  }

  if (overflowed) {
    return { runs, plainOnly: true, plainText, segments: [] };
  }

  return { runs, plainOnly: false, plainText, segments };
}

function isHorizontalRule(trimmed) {
  return /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(trimmed);
}

function parseFenceStart(line) {
  const m = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const info = m[2].trim();
  // Backtick fence info strings cannot contain backticks per CommonMark
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0], len: marker.length, info };
}

function isFenceEnd(line, char, minLen) {
  const trimmed = line.trim();
  if (trimmed.length < minLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

function parseListLine(line) {
  const m = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/.exec(line);
  if (!m) return null;
  const leading = m[1].replace(/\t/g, "  ").length;
  const rawMarker = m[2];
  const ordered = Boolean(m[3]);
  let content = m[4];
  let checked = null;
  const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(content);
  if (!ordered && taskMatch) {
    checked = taskMatch[1].toLowerCase() === "x";
    content = taskMatch[2];
  }
  return {
    indent: Math.min(4, Math.floor(leading / 2)),
    ordered,
    marker: ordered ? `${m[3]}.` : "•",
    checked,
    content,
  };
}

function splitTableCells(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !trimmed.includes("|")) return null;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) return null;
  const alignments = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) alignments.push("center");
    else if (cell.endsWith(":")) alignments.push("right");
    else alignments.push("left");
  }
  return alignments;
}

function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return null;
  const headerLine = lines[idx];
  const sepLine = lines[idx + 1];
  if (!headerLine.includes("|")) return null;
  const alignments = parseTableSeparator(sepLine);
  if (!alignments) return null;
  const headerCells = splitTableCells(headerLine);
  if (headerCells.length === 0) return null;
  return { headerCells, alignments };
}

function isBlockStart(lines, idx) {
  const line = lines[idx];
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^\s{0,3}#{1,6}(?:\s|$)/.test(line)) return true;
  if (parseFenceStart(line)) return true;
  if (isHorizontalRule(trimmed)) return true;
  if (/^\s{0,3}>/.test(line)) return true;
  if (parseListLine(line)) return true;
  if (isTableStart(lines, idx)) return true;
  return false;
}

function parseFrontmatter(lines) {
  if (lines.length < 3 || lines[0].trim() !== "---") return null;
  let end = -1;
  for (let i = 1; i < Math.min(lines.length, 60); i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") {
      end = i;
      break;
    }
  }
  if (end <= 1) return null;
  const entries = [];
  for (let i = 1; i < end; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return null; // Doesn't look like YAML key: value frontmatter
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) return null;
    entries.push({ key, value });
  }
  if (!entries.length) return null;
  return { entries, endIdx: end };
}

function rangeHasChanges(changedLines, startLine, endLine) {
  if (!changedLines || changedLines.size === 0) return false;
  for (let ln = startLine; ln <= endLine; ln++) {
    if (changedLines.has(ln)) return true;
  }
  return false;
}

function makeSnippet(text) {
  const cleaned = String(text || "").replace(/\s+/g, " ").trim();
  return cleaned.length > 90 ? `${cleaned.slice(0, 89)}…` : cleaned;
}

function parseBlocks(lines, lineOffset, changedLines, depth = 0) {
  const blocks = [];
  let i = 0;
  const n = lines.length;

  const pushBlock = (block) => {
    const startLine = block.startLine;
    const endLine = block.endLine;
    block.id = `md-${depth}-${blocks.length}-${startLine}`;
    block.changed = rangeHasChanges(changedLines, startLine, endLine);
    blocks.push(block);
  };

  // Optional YAML frontmatter at very top of document
  if (depth === 0 && lineOffset === 0) {
    const fm = parseFrontmatter(lines);
    if (fm) {
      pushBlock({
        type: "frontmatter",
        entries: fm.entries,
        startLine: 1,
        endLine: fm.endIdx + 1,
        snippet: fm.entries.map((e) => `${e.key}: ${e.value}`).join(", ").slice(0, 90),
      });
      i = fm.endIdx + 1;
    }
  }

  while (i < n) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const startLine = lineOffset + i + 1;

    // 1. Fenced code block
    const fence = parseFenceStart(line);
    if (fence) {
      const codeLines = [];
      let j = i + 1;
      while (j < n && !isFenceEnd(lines[j], fence.char, fence.len)) {
        codeLines.push({
          raw: lines[j],
          lineNum: lineOffset + j + 1,
        });
        j++;
      }
      const endLine = lineOffset + Math.min(j, n - 1) + 1;
      const { lang, label } = resolveFenceLang(fence.info);
      const truncatedCode = codeLines.length > MAX_CODE_LINES;
      const sliced = codeLines.slice(0, MAX_CODE_LINES);
      const renderedLines = sliced.map((cl, idx) => ({
        num: idx + 1,
        sourceLine: cl.lineNum,
        text: cl.raw,
        tokens: tokenizeLine(cl.raw, lang),
        changed: Boolean(changedLines?.has(cl.lineNum)),
      }));
      pushBlock({
        type: "code",
        lang,
        langLabel: label,
        code: codeLines.map((c) => c.raw).join("\n"),
        lines: renderedLines,
        truncated: truncatedCode,
        startLine,
        endLine,
        snippet: makeSnippet(label ? `\`\`\`${label} (${codeLines.length} lines)` : codeLines[0]?.raw || "code block"),
      });
      i = j < n ? j + 1 : n;
      continue;
    }

    // 2. ATX Heading (# .. ######)
    const atx = /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/.exec(line);
    if (atx) {
      const level = atx[1].length;
      const headingText = (atx[2] || "").trim();
      const inline = parseInline(headingText);
      pushBlock({
        type: "heading",
        level,
        text: inline.plainText || headingText,
        inline,
        startLine,
        endLine: startLine,
        snippet: makeSnippet(`${atx[1]} ${inline.plainText || headingText}`),
      });
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (isHorizontalRule(trimmed)) {
      pushBlock({
        type: "hr",
        startLine,
        endLine: startLine,
        snippet: "---",
      });
      i++;
      continue;
    }

    // 4. Blockquote (including GitHub alerts > [!NOTE], etc.)
    if (/^\s{0,3}>/.test(line)) {
      const quoteLines = [];
      let j = i;
      while (j < n && /^\s{0,3}>/.test(lines[j])) {
        quoteLines.push(lines[j].replace(/^\s{0,3}>\s?/, ""));
        j++;
      }
      const endLine = lineOffset + j;
      let alert = null;
      let innerLines = quoteLines;
      let innerOffset = lineOffset + i;
      const alertMatch = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(quoteLines[0] || "");
      if (alertMatch) {
        alert = alertMatch[1].toUpperCase();
        const restFirst = alertMatch[2].trim();
        if (restFirst) {
          innerLines = [restFirst, ...quoteLines.slice(1)];
        } else {
          innerLines = quoteLines.slice(1);
          innerOffset = lineOffset + i + 1;
        }
      }
      const innerBlocks =
        depth < 3
          ? parseBlocks(innerLines, innerOffset, changedLines, depth + 1)
          : innerLines
              .filter((l) => l.trim())
              .map((l, idx) => ({
                id: `md-q-${startLine}-${idx}`,
                type: "paragraph",
                text: l,
                inline: parseInline(l),
                startLine: innerOffset + idx + 1,
                endLine: innerOffset + idx + 1,
                changed: Boolean(changedLines?.has(innerOffset + idx + 1)),
              }));
      pushBlock({
        type: "blockquote",
        alert,
        blocks: innerBlocks,
        startLine,
        endLine,
        snippet: makeSnippet(quoteLines.find((l) => l.trim()) || "> quote"),
      });
      i = j;
      continue;
    }

    // 5. GFM Table
    const tableInfo = isTableStart(lines, i);
    if (tableInfo) {
      const colCount = Math.max(tableInfo.headerCells.length, tableInfo.alignments.length);
      const alignments = [];
      for (let c = 0; c < colCount; c++) {
        alignments.push(tableInfo.alignments[c] || "left");
      }
      const headers = [];
      for (let c = 0; c < colCount; c++) {
        const cellText = tableInfo.headerCells[c] || "";
        headers.push({ text: cellText, inline: parseInline(cellText) });
      }
      const rows = [];
      let j = i + 2;
      while (j < n) {
        const rowLine = lines[j];
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        const cells = splitTableCells(rowLine);
        const rowCells = [];
        for (let c = 0; c < colCount; c++) {
          const cellText = cells[c] || "";
          rowCells.push({ text: cellText, inline: parseInline(cellText) });
        }
        rows.push({
          line: lineOffset + j + 1,
          changed: Boolean(changedLines?.has(lineOffset + j + 1)),
          cells: rowCells,
        });
        j++;
      }
      const endLine = lineOffset + j;
      pushBlock({
        type: "table",
        headers,
        alignments,
        rows,
        startLine,
        endLine,
        snippet: makeSnippet(tableInfo.headerCells.join(" | ")),
      });
      i = j;
      continue;
    }

    // 6. Lists (unordered, ordered, task lists)
    const firstList = parseListLine(line);
    if (firstList) {
      const items = [];
      let j = i;
      while (j < n) {
        const curLine = lines[j];
        const parsed = parseListLine(curLine);
        if (parsed) {
          const itemStart = lineOffset + j + 1;
          const parts = [parsed.content];
          let k = j + 1;
          // Gather soft-wrapped continuation lines for this list item
          while (k < n) {
            const nextLine = lines[k];
            if (!nextLine.trim()) break;
            if (parseListLine(nextLine)) break;
            if (parseFenceStart(nextLine)) break;
            if (/^\s{0,3}(?:#{1,6}\s|>)/.test(nextLine)) break;
            if (isHorizontalRule(nextLine.trim())) break;
            // Must be indented or plain continuation
            if (/^\s+/.test(nextLine)) {
              parts.push(nextLine.trim());
              k++;
            } else {
              break;
            }
          }
          const fullText = parts.join(" ");
          const itemEnd = lineOffset + k;
          items.push({
            indent: parsed.indent,
            ordered: parsed.ordered,
            marker: parsed.marker,
            checked: parsed.checked,
            text: fullText,
            inline: parseInline(fullText),
            line: itemStart,
            endLine: itemEnd,
            changed: rangeHasChanges(changedLines, itemStart, itemEnd),
          });
          j = k;
          continue;
        }
        // Loose list: allow a single blank line if followed by another list item
        if (!curLine.trim() && j + 1 < n && parseListLine(lines[j + 1])) {
          j++;
          continue;
        }
        break;
      }
      const endLine = items.length ? items[items.length - 1].endLine : startLine;
      pushBlock({
        type: "list",
        items,
        startLine,
        endLine,
        snippet: makeSnippet(items[0]?.inline?.plainText || items[0]?.text || "list"),
      });
      i = j;
      continue;
    }

    // 7. Standalone image line: ![alt](src)
    const standaloneImg = /^\s*!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(line);
    if (standaloneImg) {
      const alt = standaloneImg[1].trim();
      const src = standaloneImg[2].trim().split(/\s+/)[0].replace(/^<|>$/g, "");
      pushBlock({
        type: "image",
        alt: alt || src,
        src,
        startLine,
        endLine: startLine,
        snippet: makeSnippet(`![${alt}](${src})`),
      });
      i++;
      continue;
    }

    // 8. Setext Heading (line followed by === or ---)
    if (i + 1 < n && /^\s{0,3}(?:={2,}|-{2,})\s*$/.test(lines[i + 1])) {
      const level = lines[i + 1].trim().startsWith("=") ? 1 : 2;
      const inline = parseInline(trimmed);
      pushBlock({
        type: "heading",
        level,
        text: inline.plainText || trimmed,
        inline,
        startLine,
        endLine: startLine + 1,
        snippet: makeSnippet(inline.plainText || trimmed),
      });
      i += 2;
      continue;
    }

    // 9. Paragraph
    const paraLines = [trimmed];
    let j = i + 1;
    while (j < n && !isBlockStart(lines, j)) {
      // Stop before a Setext underline so the previous line isn't swallowed
      if (j + 1 < n && /^\s{0,3}(?:={2,}|-{2,})\s*$/.test(lines[j + 1])) {
        break;
      }
      paraLines.push(lines[j].trim());
      j++;
    }
    const text = paraLines.join(" ");
    const inline = parseInline(text);
    const endLine = lineOffset + j;
    pushBlock({
      type: "paragraph",
      text: inline.plainText || text,
      inline,
      startLine,
      endLine,
      snippet: makeSnippet(inline.plainText || text),
    });
    i = j;
  }

  return blocks;
}

export function parseMarkdown(source, changedLines = null) {
  if (typeof source !== "string" || !source.trim()) {
    return { blocks: [], lineCount: 0, truncated: false, changedCount: 0 };
  }
  const rawLines = source.replace(/\r\n?/g, "\n").split("\n");
  const truncated = rawLines.length > MAX_MD_LINES;
  const lines = truncated ? rawLines.slice(0, MAX_MD_LINES) : rawLines;
  const blocks = parseBlocks(lines, 0, changedLines, 0);
  const changedCount = blocks.filter((b) => b.changed).length;
  return {
    blocks,
    lineCount: rawLines.length,
    truncated,
    changedCount,
  };
}
