export type BlockKind =
  | "event"
  | "sub"
  | "for"
  | "if"
  | "docase"
  | "dowhile"
  | "new";

export interface BlockPattern {
  readonly kind: BlockKind;
  readonly regex: RegExp;
}

export const OPEN_PATTERNS: ReadonlyArray<BlockPattern> = [
  { kind: "event", regex: /^event\b/i },
  { kind: "sub", regex: /^sub\b/i },
  { kind: "for", regex: /^for\s+each\b/i },
  { kind: "for", regex: /^for\b(?!\s*\()/i },
  { kind: "if", regex: /^if\b/i },
  { kind: "docase", regex: /^do\s+case\b/i },
  { kind: "dowhile", regex: /^do\s+while\b/i },
  { kind: "new", regex: /^new\b(?!\s*\()/i },
];

export const CLOSE_PATTERNS: ReadonlyArray<BlockPattern> = [
  { kind: "event", regex: /^endevent\b/i },
  { kind: "sub", regex: /^endsub\b/i },
  { kind: "for", regex: /^endfor\b/i },
  { kind: "if", regex: /^endif\b/i },
  { kind: "docase", regex: /^endcase\b/i },
  { kind: "dowhile", regex: /^(?:enddo|endwhile)\b/i },
  { kind: "new", regex: /^endnew\b/i },
];

export interface BranchPattern {
  readonly kind: BlockKind;
  readonly regex: RegExp;
}

export const BRANCH_PATTERNS: ReadonlyArray<BranchPattern> = [
  { kind: "if", regex: /^(?:elseif|else)\b/i },
  { kind: "for", regex: /^when\s+none\b/i },
  { kind: "docase", regex: /^(?:case|otherwise)\b/i },
  { kind: "new", regex: /^when\s+duplicate\b/i },
];

export const REGION_START_REGEX = /^\s*\/\/\s*#?region\b/i;
export const REGION_END_REGEX = /^\s*\/\/\s*#?endregion\b/i;

export const ELSE_REGEX = /^else\b/i;
export const CASE_BRANCH_REGEX = /^(?:case|otherwise)\b/i;

export interface GxScannerState {
  inBlockComment: boolean;
  blockCommentStart: number;
}

export interface ClosedBlockComment {
  readonly startLine: number;
  readonly endLine: number;
}

export interface ScannedLine {
  /**
   * Line text with comments (`//` and `/* ... *\/`) stripped or replaced by spaces,
   * preserving exact 1:1 column offsets and string literals for every non-comment character.
   */
  readonly nonCommentText: string;
  /**
   * Line text with both comments and string literals replaced by spaces,
   * preserving exact 1:1 column offsets for code tokens.
   */
  readonly codeText: string;
  /** Trimmed codeText for statement/keyword matching. */
  readonly trimmedCode: string;
  /** Whether the line began inside a multi-line block comment. */
  readonly startedInBlockComment: boolean;
  /** Whether a block comment was active at any point on this line. */
  readonly sawBlockComment: boolean;
  /** Whether a `//` line comment was encountered on this line. */
  readonly sawLineComment: boolean;
  /** Multi-line block comments that started on an earlier line and closed on this line. */
  readonly closedBlockComments: ReadonlyArray<ClosedBlockComment>;
}

export function createGxScannerState(): GxScannerState {
  return {
    inBlockComment: false,
    blockCommentStart: -1,
  };
}

/**
 * Scans a single GeneXus source line while updating cross-line block comment state.
 * Preserves 1:1 column offsets in both `nonCommentText` and `codeText`.
 */
export function scanGxLine(
  lineText: string,
  lineIndex: number,
  state: GxScannerState,
): ScannedLine {
  const startedInBlockComment = state.inBlockComment;
  let sawBlockComment = startedInBlockComment;
  let sawLineComment = false;
  const closedBlockComments: ClosedBlockComment[] = [];

  let nonCommentChars = "";
  let codeChars = "";

  let i = 0;
  while (i < lineText.length) {
    const ch = lineText[i];
    const next = i + 1 < lineText.length ? lineText[i + 1] : "";

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        if (state.blockCommentStart !== -1 && state.blockCommentStart < lineIndex) {
          closedBlockComments.push({
            startLine: state.blockCommentStart,
            endLine: lineIndex,
          });
        }
        state.blockCommentStart = -1;
        nonCommentChars += "  ";
        codeChars += "  ";
        i += 2;
        continue;
      }
      nonCommentChars += " ";
      codeChars += " ";
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      sawLineComment = true;
      break;
    }

    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      sawBlockComment = true;
      state.blockCommentStart = lineIndex;
      nonCommentChars += "  ";
      codeChars += "  ";
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      nonCommentChars += ch;
      codeChars += " ";
      i += 1;
      while (i < lineText.length) {
        if (lineText[i] === "\\" && i + 1 < lineText.length) {
          nonCommentChars += lineText[i] + lineText[i + 1];
          codeChars += "  ";
          i += 2;
          continue;
        }
        if (lineText[i] === quote) {
          nonCommentChars += lineText[i];
          codeChars += " ";
          i += 1;
          break;
        }
        nonCommentChars += lineText[i];
        codeChars += " ";
        i += 1;
      }
      continue;
    }

    nonCommentChars += ch;
    codeChars += ch;
    i += 1;
  }

  return {
    nonCommentText: nonCommentChars,
    codeText: codeChars,
    trimmedCode: codeChars.trim(),
    startedInBlockComment,
    sawBlockComment,
    sawLineComment,
    closedBlockComments,
  };
}

export interface GxLineReadable {
  lineAt(line: number): { readonly text: string };
}

export interface TokenCodeCheckResult {
  readonly inCode: boolean;
  readonly codeLine: string;
}

/**
 * Scans lines `0..targetLine` with `scanGxLine` so cross-line block comments are
 * tracked accurately, and reports whether `[startChar, endChar)` on `targetLine`
 * contains executable code (outside comments and string literals).
 */
export function checkTokenInCodeLine(
  source: GxLineReadable | readonly string[],
  targetLine: number,
  startChar: number,
  endChar: number,
): TokenCodeCheckResult {
  const getLine = Array.isArray(source)
    ? (index: number) => source[index] ?? ""
    : (index: number) => (source as GxLineReadable).lineAt(index).text;

  const state = createGxScannerState();
  let codeLine = "";
  for (let lineIdx = 0; lineIdx <= targetLine; lineIdx++) {
    const scanned = scanGxLine(getLine(lineIdx), lineIdx, state);
    if (lineIdx === targetLine) {
      codeLine = scanned.codeText;
    }
  }

  const slice = codeLine.slice(startChar, endChar);
  return { inCode: slice.trim().length > 0, codeLine };
}
