import {
  applyEdits,
  findNodeAtLocation,
  getLocation,
  modify,
  parse,
  parseTree,
  printParseErrorCode,
  type ParseError,
} from "jsonc-parser";

import type { Issue, JsonValue, PathEdit } from "./types.js";

const BOM = "\uFEFF";

/** The one tolerance setting; `parseJsonc` and `applyPathEdits` must never diverge. */
const TOLERANT_PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false } as const;

const EDIT_OPTIONS = {
  formattingOptions: { insertSpaces: true, tabSize: 2 },
} as const;

function splitBom(text: string): { bom: string; body: string } {
  return text.startsWith(BOM) ? { bom: BOM, body: text.slice(BOM.length) } : { bom: "", body: text };
}

function formatPath(path: (string | number)[]): string {
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      out += `[${segment}]`;
    } else {
      out += out === "" ? segment : `.${segment}`;
    }
  }
  return out;
}

interface LocatedIssue {
  path: string;
  line: number;
  col: number;
  code: string;
}

/**
 * Single parse path shared by `parseJsonc` and `applyPathEdits`: hides the
 * BOM from jsonc-parser (its scanner rejects it) and reports every error as a
 * located issue with positions shifted back onto the original text.
 */
function tolerantParse(text: string): {
  bom: string;
  body: string;
  value: JsonValue | undefined;
  issues: LocatedIssue[];
} {
  const { bom, body } = splitBom(text);
  const parseErrors: ParseError[] = [];
  const value = parse(body, parseErrors, TOLERANT_PARSE_OPTIONS) as JsonValue | undefined;

  const issues = parseErrors.map((error) => {
    const offset = error.offset + bom.length;
    const before = text.slice(0, offset);
    const line = before.split(/\r\n|\r|\n/).length;
    const lineStart = Math.max(before.lastIndexOf("\n"), before.lastIndexOf("\r")) + 1;
    return {
      path: formatPath(getLocation(body, error.offset).path),
      line,
      col: offset - lineStart + 1,
      code: printParseErrorCode(error.error),
    };
  });

  return { bom, body, value, issues };
}

/**
 * Parse JSONC text, collecting problems as `Issue`s. Trailing commas are
 * accepted (they are legal in opencode configs) and produce no issues.
 */
export function parseJsonc(text: string): { value: JsonValue | undefined; errors: Issue[] } {
  const { value, issues } = tolerantParse(text);
  return {
    value,
    errors: issues.map(({ path, line, col, code }) => ({
      path,
      message: `Line ${line}, col ${col}: ${code}`,
    })),
  };
}

/**
 * Canonical field order of a model entry, exactly as documented in the
 * opencode providers guide (Models table). opencode reads a model's fields
 * in FILE order, so a `capabilities` block appended below `variants` is not
 * recognized. `jsonc-parser`'s `modify()` always appends new keys, so after
 * every edit under a model we surgically move documented keys back into
 * this order. Keys unknown to the docs table are never moved and never
 * act as move targets — user extensions keep their position.
 */
const MODEL_FIELD_ORDER: readonly string[] = [
  "modelID",
  "name",
  "family",
  "type",
  "releaseDate",
  "package",
  "settings",
  "headers",
  "body",
  "capabilities",
  "compatibility",
  "variants",
  "cost",
  "limit",
  "disabled",
];

function rankOf(key: string): number {
  return MODEL_FIELD_ORDER.indexOf(key); // -1 marks a key unknown to the docs
}

/**
 * If `path` points into a model entry (`... .models.<modelId>.<field>`),
 * return the path of the model entry object itself; else null.
 */
function modelEntryPathOf(path: (string | number)[]): (string | number)[] | null {
  for (let i = 0; i + 1 < path.length; i += 1) {
    if (path[i] === "models" && typeof path[i + 1] === "string") {
      return path.slice(0, i + 2);
    }
  }
  return null;
}

interface ModelKey {
  name: string;
  rank: number;
  start: number;
  end: number;
}

function modelKeysAt(text: string, modelPath: (string | number)[]): ModelKey[] | null {
  const root = parseTree(text, [], TOLERANT_PARSE_OPTIONS);
  const entry = root === undefined ? undefined : findNodeAtLocation(root, modelPath);
  if (entry === undefined || entry.type !== "object" || entry.children === undefined) {
    return null;
  }
  const keys: ModelKey[] = [];
  for (const property of entry.children) {
    const keyNode = property.children?.[0];
    if (property.type !== "property" || typeof keyNode?.value !== "string") {
      return null;
    }
    keys.push({
      name: keyNode.value,
      rank: rankOf(keyNode.value),
      start: property.offset,
      end: property.offset + property.length,
    });
  }
  return keys;
}

/** First documented key that is preceded by a documented key ranking after it. */
function findMisplacedKey(keys: ModelKey[]): { moving: ModelKey; before: ModelKey } | null {
  for (let i = 1; i < keys.length; i += 1) {
    const key = keys[i];
    if (key.rank < 0) continue;
    const inverted = keys.slice(0, i).some((earlier) => earlier.rank > key.rank);
    if (!inverted) continue;
    const before = keys.find((other) => other.rank > key.rank); // exists: `inverted`
    if (before === undefined || before.start >= key.start) return null;
    return { moving: key, before };
  }
  return null;
}

function isBlank(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/** Index of the first non-blank char scanning left from `from` (returns -1 at BOF). */
function skipBlanksLeft(text: string, from: number): number {
  let i = from - 1;
  while (i >= 0 && isBlank(text[i])) i -= 1;
  return i;
}

/** Index just past the last non-blank char scanning right from `from`. */
function skipBlanksRight(text: string, from: number): number {
  let i = from;
  while (i < text.length && isBlank(text[i])) i += 1;
  return i;
}

const WHOLE_LINE_COMMENT = /^[ \t]*(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)[ \t]*$/;

/**
 * Start of `key`'s block: its first non-blank char, extended upward over
 * any whole-line comments so they travel with the property instead of
 * being stranded on whatever key they end up above.
 */
function blockStartOf(text: string, keyStart: number): number {
  let start = keyStart;
  for (;;) {
    const prevEnd = skipBlanksLeft(text, start) + 1; // end of previous line/token
    if (prevEnd < 2) return start;
    const lineStart = text.lastIndexOf("\n", prevEnd - 1) + 1;
    const line = text.slice(lineStart, prevEnd);
    if (!WHOLE_LINE_COMMENT.test(line)) return start;
    start = lineStart + (line.length - line.trimStart().length);
  }
}

/**
 * Cut `moving`'s property block (whole-line comments, separator comma and
 * the indent whitespace belonging to its lines) out of `text` and re-insert
 * it immediately before `before`, preserving the document's newline style.
 * Comments are relocated, never deleted; if the byte layout around the cut
 * is too exotic to reason about, bail out and leave the text untouched.
 */
function moveKeyUp(text: string, moving: ModelKey, before: ModelKey): string | null {
  const blockStart = blockStartOf(text, moving.start);
  const prevPos = skipBlanksLeft(text, blockStart);
  if (text[prevPos] !== ",") return null; // unexpected byte before the block

  let cutStart: number;
  let cutEnd: number;
  const after = skipBlanksRight(text, moving.end);
  if (text[after] === ",") {
    cutStart = prevPos + 1; // this block's lines: comma(kept) up to comma(cut)
    cutEnd = after + 1;
  } else {
    // Last property: the predecessor's comma goes with the block.
    cutStart = prevPos;
    cutEnd = moving.end;
  }

  const indentMatch = /[ \t]*$/.exec(text.slice(0, before.start));
  const indent = indentMatch ? indentMatch[0] : "";
  const newlineIdx = before.start - indent.length - 1;
  const eol = text[newlineIdx] === "\n" && text[newlineIdx - 1] === "\r" ? "\r\n" : "\n";
  // `modify()` may have inserted bare-LF lines; the relocated block adopts
  // the newline style of the line it lands on. Raw CR/LF can never appear
  // inside JSON string literals, so this substitution is content-safe.
  let blockText = text.slice(blockStart, moving.end).replace(/\r\n/g, "\n");
  if (eol === "\r\n") blockText = blockText.replace(/\n/g, "\r\n");
  const inserted = blockText + "," + eol + indent;

  return (
    text.slice(0, before.start) +
    inserted +
    text.slice(before.start, cutStart) +
    text.slice(cutEnd)
  );
}


/**
 * Re-sort the documented fields of the model entry at `modelPath` into
 * {@link MODEL_FIELD_ORDER} with surgical single-property moves, leaving
 * every other byte (and every undocumented key) alone. Iterates like an
 * insertion sort; the cap is pure paranoia against a pathological document.
 */
function orderModelFields(text: string, modelPath: (string | number)[]): string {
  for (let pass = 0; pass <= MODEL_FIELD_ORDER.length; pass += 1) {
    const keys = modelKeysAt(text, modelPath);
    if (keys === null) return text;
    const misplaced = findMisplacedKey(keys);
    if (misplaced === null) return text;
    const moved = moveKeyUp(text, misplaced.moving, misplaced.before);
    if (moved === null) return text;
    text = moved;
  }
  return text;
}

/**
 * Apply surgical path edits, leaving every byte outside the edited paths
 * untouched: comments, BOM, CRLF line endings and trailing commas survive.
 * Each edit is resolved against the running text, so earlier edits never
 * invalidate later offsets.
 *
 * Contract: refuses to touch documents it cannot fully parse. Throws an
 * `Error` listing up to three parse issues as `line:col code` if the input
 * has hard errors under the same tolerance settings as `parseJsonc`
 * (trailing commas are tolerated, so this only fires on genuinely malformed
 * JSONC) — a mangled rewrite is never returned silently.
 *
 * Post-rule: after any edit under a model entry, that entry's documented
 * fields are kept in opencode's documented order (`capabilities` above
 * `variants`; see {@link MODEL_FIELD_ORDER}) so appended keys never land
 * where opencode would ignore them.
 */
export function applyPathEdits(text: string, edits: PathEdit[]): string {
  const { bom, body, issues } = tolerantParse(text);
  if (issues.length > 0) {
    const listed = issues.slice(0, 3).map((issue) => `${issue.line}:${issue.col} ${issue.code}`);
    const more = issues.length > listed.length ? ` (+${issues.length - listed.length} more)` : "";
    throw new Error(
      `applyPathEdits (core/jsonc): refusing to edit malformed JSONC — ` +
        `${issues.length} parse error(s): ${listed.join("; ")}${more}`,
    );
  }

  let result = body;
  for (const edit of edits) {
    result = applyEdits(result, modify(result, edit.path, edit.value, EDIT_OPTIONS));
    const modelPath = modelEntryPathOf(edit.path);
    if (modelPath !== null) {
      result = orderModelFields(result, modelPath);
    }
  }
  return bom + result;
}
