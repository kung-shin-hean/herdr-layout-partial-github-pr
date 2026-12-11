// Lightweight syntax tokenizer for diff lines (first-class C#, plus JS/TS, YAML/Unity, JSON, Rust, Go, Python, C/C++/HLSL, Shell).

const CS_KEYWORDS = new Set([
  "abstract", "as", "async", "await", "base", "break", "case", "catch", "checked",
  "class", "const", "continue", "default", "delegate", "do", "else", "enum", "event",
  "explicit", "extern", "false", "finally", "fixed", "for", "foreach", "get", "global",
  "goto", "if", "implicit", "in", "init", "interface", "internal", "is", "lock",
  "namespace", "new", "not", "null", "operator", "or", "out", "override", "params",
  "partial", "private", "protected", "public", "readonly", "record", "ref", "required",
  "return", "scoped", "sealed", "set", "sizeof", "stackalloc", "static", "struct",
  "switch", "this", "throw", "true", "try", "typeof", "unchecked", "unsafe", "using",
  "value", "var", "virtual", "void", "volatile", "when", "where", "while", "with", "yield",
]);

const CS_PRIMITIVES = new Set([
  "bool", "byte", "char", "decimal", "double", "dynamic", "float", "int", "long",
  "nint", "nuint", "object", "sbyte", "short", "string", "uint", "ulong", "ushort",
]);

const JS_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "from", "function", "get", "if", "implements", "import", "in",
  "instanceof", "interface", "let", "new", "null", "of", "package", "private",
  "protected", "public", "readonly", "return", "set", "static", "super", "switch",
  "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void",
  "while", "with", "yield",
]);

const JS_TYPES = new Set([
  "any", "bigint", "boolean", "never", "number", "object", "string", "symbol", "unknown",
  "Promise", "Array", "Map", "Set", "Record", "Partial", "Required", "Readonly", "Date",
  "Error", "RegExp", "HTMLElement",
]);

const RUST_KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
  "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
  "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super",
  "trait", "true", "type", "unsafe", "use", "where", "while",
]);

const RUST_TYPES = new Set([
  "bool", "char", "f32", "f64", "i8", "i16", "i32", "i64", "i128", "isize",
  "str", "u8", "u16", "u32", "u64", "u128", "usize", "Option", "Result", "String", "Vec",
]);

const PY_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
  "elif", "else", "except", "False", "finally", "for", "from", "global", "if", "import",
  "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return",
  "True", "try", "while", "with", "yield",
]);

const GO_KEYWORDS = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
  "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
  "return", "select", "struct", "switch", "type", "var", "true", "false", "nil",
]);

const GO_TYPES = new Set([
  "any", "bool", "byte", "complex64", "complex128", "error", "float32", "float64",
  "int", "int8", "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16",
  "uint32", "uint64", "uintptr",
]);

const C_KEYWORDS = new Set([
  "auto", "break", "case", "catch", "class", "const", "constexpr", "continue", "default",
  "delete", "do", "else", "enum", "extern", "false", "for", "goto", "if", "inline",
  "namespace", "new", "nullptr", "operator", "private", "protected", "public", "return",
  "sizeof", "static", "struct", "switch", "template", "this", "throw", "true", "try",
  "typedef", "typename", "union", "using", "virtual", "volatile", "while",
  // Unity ShaderLab / HLSL extras
  "Shader", "Properties", "SubShader", "Pass", "Tags", "CGPROGRAM", "ENDCG",
  "HLSLPROGRAM", "ENDHLSL", "CBUFFER_START", "CBUFFER_END", "uniform", "varying",
]);

const C_TYPES = new Set([
  "bool", "char", "double", "float", "float2", "float3", "float4", "half", "half2",
  "half3", "half4", "int", "int2", "int3", "int4", "long", "short", "signed", "size_t",
  "uint", "unsigned", "void", "fixed", "fixed2", "fixed3", "fixed4", "sampler2D",
]);

const SH_KEYWORDS = new Set([
  "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function",
  "if", "in", "local", "return", "then", "until", "while", "true", "false",
]);

export function detectLanguage(filePath) {
  if (!filePath) return "plain";
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot + 1) : "";
  if (ext === "cs" || ext === "csx") return "csharp";
  if (ext === "ts" || ext === "tsx" || ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") return "js";
  if (ext === "rs") return "rust";
  if (ext === "py") return "python";
  if (ext === "go") return "go";
  if (["c", "h", "cc", "cpp", "cxx", "hpp", "shader", "hlsl", "cginc", "compute"].includes(ext)) return "c";
  if (ext === "json" || ext === "jsonc") return "json";
  if (["yml", "yaml", "asset", "prefab", "unity", "meta", "mat", "anim", "controller", "overridecontroller"].includes(ext)) return "yaml";
  if (["sh", "bash", "zsh"].includes(ext)) return "shell";
  if (["md", "markdown", "mdx", "mkd", "mdown"].includes(ext)) return "markdown";
  return "plain";
}

function pushMerged(tokens, kind, text) {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    tokens.push({ kind, text });
  }
}

function tokenizeJson(line) {
  const tokens = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (ch === "/" && line[i + 1] === "/") {
      pushMerged(tokens, "comment", line.slice(i));
      break;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (line[j] === "\\") j += 2;
        else if (line[j] === '"') { j++; break; }
        else j++;
      }
      // Look ahead for ':' to distinguish object keys from string values
      let k = j;
      while (k < n && (line[k] === " " || line[k] === "\t")) k++;
      pushMerged(tokens, line[k] === ":" ? "property" : "string", line.slice(i, j));
      i = j;
      continue;
    }
    if (/[0-9-]/.test(ch) && (ch !== "-" || /[0-9]/.test(line[i + 1] ?? ""))) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(line.slice(i));
      if (m) {
        pushMerged(tokens, "number", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (/[a-z]/.test(ch)) {
      const m = /^(?:true|false|null)\b/.exec(line.slice(i));
      if (m) {
        pushMerged(tokens, "keyword", m[0]);
        i += m[0].length;
        continue;
      }
    }
    pushMerged(tokens, "plain", ch);
    i++;
  }
  return tokens;
}

function tokenizeYaml(line) {
  const tokens = [];
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#") || trimmed.startsWith("%YAML") || trimmed.startsWith("%TAG") || trimmed.startsWith("---")) {
    return [{ kind: trimmed.startsWith("#") ? "comment" : "preprocessor", text: line }];
  }
  const keyMatch = /^(\s*(?:-\s+)?)([A-Za-z0-9_.\-/ ]+?)(:)(\s*)(.*)$/.exec(line);
  if (keyMatch) {
    const [, indent, key, colon, space, rest] = keyMatch;
    pushMerged(tokens, "plain", indent);
    pushMerged(tokens, "property", key);
    pushMerged(tokens, "plain", colon + space);
    if (rest) {
      if (rest.startsWith("#")) {
        pushMerged(tokens, "comment", rest);
      } else if (/^(?:true|false|null|~)$/i.test(rest.trim())) {
        pushMerged(tokens, "keyword", rest);
      } else if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(rest.trim())) {
        pushMerged(tokens, "number", rest);
      } else if (rest.startsWith('"') || rest.startsWith("'")) {
        pushMerged(tokens, "string", rest);
      } else {
        pushMerged(tokens, "plain", rest);
      }
    }
    return tokens;
  }
  return [{ kind: "plain", text: line }];
}

function tokenizeCode(line, lang) {
  const tokens = [];
  const n = line.length;
  const isCSharp = lang === "csharp";
  const isPython = lang === "python";
  const isShell = lang === "shell";
  const isC = lang === "c";
  const isRust = lang === "rust";

  const keywords =
    lang === "csharp" ? CS_KEYWORDS
    : lang === "js" ? JS_KEYWORDS
    : lang === "rust" ? RUST_KEYWORDS
    : lang === "python" ? PY_KEYWORDS
    : lang === "go" ? GO_KEYWORDS
    : lang === "c" ? C_KEYWORDS
    : lang === "shell" ? SH_KEYWORDS
    : null;

  const types =
    lang === "csharp" ? CS_PRIMITIVES
    : lang === "js" ? JS_TYPES
    : lang === "rust" ? RUST_TYPES
    : lang === "go" ? GO_TYPES
    : lang === "c" ? C_TYPES
    : null;

  // Preprocessor line (#region, #if, #include, #define, etc.)
  const trimmed = line.trimStart();
  if ((isCSharp || isC) && trimmed.startsWith("#")) {
    const leadLen = line.length - trimmed.length;
    if (leadLen) pushMerged(tokens, "plain", line.slice(0, leadLen));
    const m = /^#\s*[A-Za-z_]\w*/.exec(trimmed);
    if (m) {
      pushMerged(tokens, "preprocessor", m[0]);
      pushMerged(tokens, "plain", trimmed.slice(m[0].length));
      return tokens;
    }
  }

  let i = 0;
  let inAttribute = false;

  while (i < n) {
    const ch = line[i];
    const next = line[i + 1] ?? "";

    // Line comments
    if (!isPython && !isShell && ch === "/" && next === "/") {
      pushMerged(tokens, "comment", line.slice(i));
      break;
    }
    if ((isPython || isShell) && ch === "#") {
      pushMerged(tokens, "comment", line.slice(i));
      break;
    }

    // Block comments (single-line or open-ended on this diff line)
    if (!isPython && !isShell && ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end >= 0) {
        pushMerged(tokens, "comment", line.slice(i, end + 2));
        i = end + 2;
      } else {
        pushMerged(tokens, "comment", line.slice(i));
        break;
      }
      continue;
    }

    // Continuation of a multi-line block comment (e.g. " * Foo")
    if (!isPython && !isShell && i === 0 && /^\s*\*(?:\/|\s|$)/.test(line)) {
      pushMerged(tokens, "comment", line);
      break;
    }

    // C# attributes: [SerializeField], [Header("Audio")]
    if (isCSharp && ch === "[" && (i === 0 || /^\s*$/.test(line.slice(0, i)))) {
      inAttribute = true;
      pushMerged(tokens, "plain", ch);
      i++;
      continue;
    }
    if (inAttribute && ch === "]") {
      inAttribute = false;
      pushMerged(tokens, "plain", ch);
      i++;
      continue;
    }

    // C# verbatim / interpolated strings ($"...", @"...", $@"...", @$"...")
    if (
      isCSharp &&
      ((ch === "$" && next === '"') ||
        (ch === "@" && next === '"') ||
        ((ch === "$" && next === "@" && line[i + 2] === '"') ||
          (ch === "@" && next === "$" && line[i + 2] === '"')))
    ) {
      const quoteStart = line.indexOf('"', i);
      const isVerbatim = line.slice(i, quoteStart).includes("@");
      let j = quoteStart + 1;
      while (j < n) {
        if (isVerbatim) {
          if (line[j] === '"' && line[j + 1] === '"') j += 2;
          else if (line[j] === '"') { j++; break; }
          else j++;
        } else {
          if (line[j] === "\\") j += 2;
          else if (line[j] === '"') { j++; break; }
          else j++;
        }
      }
      pushMerged(tokens, "string", line.slice(i, j));
      i = j;
      continue;
    }

    // Standard strings & char literals
    if (ch === '"' || ch === "'" || (lang === "js" && ch === "`")) {
      // Rust lifetimes like 'a shouldn't be treated as strings
      if (isRust && ch === "'" && /[A-Za-z_]/.test(next) && line[i + 2] !== "'") {
        const m = /^'[A-Za-z_]\w*/.exec(line.slice(i));
        if (m) {
          pushMerged(tokens, "type", m[0]);
          i += m[0].length;
          continue;
        }
      }
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (line[j] === "\\") j += 2;
        else if (line[j] === quote) { j++; break; }
        else j++;
      }
      pushMerged(tokens, "string", line.slice(i, j));
      i = j;
      continue;
    }

    // Numbers (hex, binary, decimals, C# suffixes f/d/m/u/l)
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)[fFdDmMuUlL]*/.exec(
        line.slice(i)
      );
      if (m) {
        pushMerged(tokens, "number", m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Identifiers, keywords, types, functions, C# attributes
    if (/[A-Za-z_@$]/.test(ch)) {
      const m = /^[@$]?[A-Za-z_]\w*/.exec(line.slice(i));
      if (m) {
        const word = m[0];
        const bare = word.startsWith("@") ? word.slice(1) : word;
        const after = i + word.length;
        let k = after;
        while (k < n && line[k] === " ") k++;
        const nextChar = line[k] ?? "";

        let kind = "plain";
        if (isShell && word.startsWith("$")) {
          kind = "property";
        } else if (inAttribute && /^[A-Z]/.test(bare)) {
          kind = "attribute";
        } else if (keywords?.has(bare)) {
          kind = "keyword";
        } else if (types?.has(bare)) {
          kind = "type";
        } else if (nextChar === "(") {
          kind = "function";
        } else if (
          (isCSharp || lang === "js" || lang === "rust" || lang === "go") &&
          /^[A-Z][A-Za-z0-9_]*$/.test(bare) &&
          /[a-z]/.test(bare)
        ) {
          // PascalCase type names like MonoBehaviour, AudioSource, List, Task, Vector3
          kind = "type";
        } else if (isCSharp && /^I[A-Z][A-Za-z0-9_]*$/.test(bare)) {
          kind = "type";
        } else if (isPython && word.startsWith("@")) {
          kind = "attribute";
        }

        pushMerged(tokens, kind, word);
        i = after;
        continue;
      }
    }

    pushMerged(tokens, "plain", ch);
    i++;
  }

  return tokens;
}

function tokenizeMarkdown(line) {
  const tokens = [];
  const trimmed = line.trimStart();
  const indent = line.slice(0, line.length - trimmed.length);

  // Fenced code delimiter
  if (/^(?:`{3,}|~{3,})/.test(trimmed)) {
    return [{ kind: "preprocessor", text: line }];
  }
  // ATX Headings
  if (/^#{1,6}(?:\s|$)/.test(trimmed)) {
    const m = /^(#{1,6}\s*)(.*)$/.exec(trimmed);
    if (indent) pushMerged(tokens, "plain", indent);
    pushMerged(tokens, "keyword", m[1]);
    pushMerged(tokens, "function", m[2]);
    return tokens;
  }
  // Horizontal rule
  if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
    return [{ kind: "comment", text: line }];
  }
  // Blockquote
  if (trimmed.startsWith(">")) {
    if (indent) pushMerged(tokens, "plain", indent);
    pushMerged(tokens, "comment", trimmed);
    return tokens;
  }

  let rest = trimmed;
  if (indent) pushMerged(tokens, "plain", indent);

  // List / task marker prefix
  const listMatch = /^((?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?)/.exec(rest);
  if (listMatch) {
    pushMerged(tokens, "keyword", listMatch[1]);
    rest = rest.slice(listMatch[1].length);
  }

  // Inline scan: `code`, **bold**, [link](url)
  let i = 0;
  const n = rest.length;
  while (i < n) {
    const ch = rest[i];
    if (ch === "`") {
      const end = rest.indexOf("`", i + 1);
      if (end > i) {
        pushMerged(tokens, "string", rest.slice(i, end + 1));
        i = end + 1;
        continue;
      }
    }
    if ((ch === "*" && rest[i + 1] === "*") || (ch === "_" && rest[i + 1] === "_")) {
      const delim = rest.slice(i, i + 2);
      const end = rest.indexOf(delim, i + 2);
      if (end > i + 1) {
        pushMerged(tokens, "attribute", rest.slice(i, end + 2));
        i = end + 2;
        continue;
      }
    }
    if (ch === "[" || (ch === "!" && rest[i + 1] === "[")) {
      const m = /^!?\[[^\]]*\]\([^)]*\)/.exec(rest.slice(i));
      if (m) {
        pushMerged(tokens, "type", m[0]);
        i += m[0].length;
        continue;
      }
    }
    pushMerged(tokens, "plain", ch);
    i++;
  }

  return tokens.length ? tokens : [{ kind: "plain", text: line || " " }];
}

export function tokenizeLine(line, lang) {
  if (!line || lang === "plain") {
    return [{ kind: "plain", text: line || " " }];
  }
  if (lang === "json") return tokenizeJson(line);
  if (lang === "yaml") return tokenizeYaml(line);
  if (lang === "markdown") return tokenizeMarkdown(line);
  return tokenizeCode(line, lang);
}

export function tokenColor(kind, t) {
  switch (kind) {
    case "keyword":
      return t.ansi5;
    case "type":
      return t.ansi6;
    case "string":
      return t.ansi2;
    case "number":
      return t.ansi3;
    case "function":
      return t.ansi4;
    case "comment":
      return t.dim;
    case "preprocessor":
    case "attribute":
      return t.ansi3;
    case "property":
      return t.ansi4;
    default:
      return t.foreground;
  }
}
