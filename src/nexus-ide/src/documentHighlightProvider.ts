import * as vscode from "vscode";
import { parseNamedBlock } from "./symbolProvider";
import {
  BlockKind,
  CLOSE_PATTERNS,
  OPEN_PATTERNS,
  ScannedLine,
  createGxScannerState,
  scanGxLine,
} from "./utils/GxBlockScanner";
import { isVariableToken, stripVariablePrefix } from "./utils/GxVariableToken";

interface BranchPattern {
  readonly kind: BlockKind;
  readonly regex: RegExp;
}

const BRANCH_PATTERNS: ReadonlyArray<BranchPattern> = [
  { kind: "if", regex: /^(?:elseif|else)\b/i },
  { kind: "for", regex: /^when\s+none\b/i },
  { kind: "docase", regex: /^(?:case|otherwise)\b/i },
  { kind: "new", regex: /^when\s+duplicate\b/i },
];

const DO_SUB_REGEX = /^do\b(?!\s+(?:case|while)\b)/i;
const SUB_OPEN_REGEX = /^sub\b/i;
const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const CONDITIONAL_LINE_REGEX = /^(?:if|elseif|where|when|case|do\s+while)\b/i;
const PARM_START_REGEX = /^parm\s*\(/i;
const PARM_OUT_PREFIX_REGEX = /(?:^|[(,])\s*(?:out|inout)\s*:\s*$/i;
const ASSIGNMENT_OP_REGEX = /^\s*(?:\+=|-=|\*=|\/=|=(?!=))/;
const COMPOUND_ASSIGNMENT_OP_REGEX = /^\s*(?:\+=|-=|\*=|\/=)/;
const SIMPLE_ASSIGNMENT_OP_REGEX = /^\s*=(?!=)/;
const TRAILING_LOGICAL_OP_REGEX = /\b(?:and|or)\s*$/i;

const NON_ATTRIBUTE_KEYWORDS = new Set<string>([
  "event",
  "endevent",
  "sub",
  "endsub",
  "for",
  "each",
  "endfor",
  "if",
  "elseif",
  "else",
  "endif",
  "do",
  "case",
  "otherwise",
  "endcase",
  "while",
  "enddo",
  "endwhile",
  "new",
  "duplicate",
  "endnew",
  "where",
  "when",
  "none",
  "order",
  "defined",
  "by",
  "unique",
  "parm",
  "in",
  "out",
  "inout",
  "and",
  "or",
  "not",
  "like",
  "true",
  "false",
  "null",
  "to",
  "step",
  "delete",
  "commit",
  "rollback",
  "return",
  "exit",
  "using",
  "print",
  "header",
  "footer",
  "blocking",
]);

interface BlockHighlightFrame {
  readonly kind: BlockKind;
  readonly keywords: vscode.Range[];
}

interface SubroutineOccurrence {
  readonly nameLower: string;
  readonly range: vscode.Range;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    isIdentStart(ch) ||
    (code >= 48 && code <= 57)
  );
}

function getLeadingWhitespaceLength(text: string): number {
  let i = 0;
  while (i < text.length && /\s/.test(text[i])) {
    i += 1;
  }
  return i;
}

function parseSubroutineOnLine(
  scanned: ScannedLine,
  lineIndex: number,
): SubroutineOccurrence | undefined {
  const { codeText, nonCommentText, trimmedCode } = scanned;
  if (trimmedCode.length === 0) {
    return undefined;
  }

  const leadingWs = getLeadingWhitespaceLength(codeText);
  const rest = codeText.slice(leadingWs);

  const subMatch = SUB_OPEN_REGEX.exec(rest);
  if (subMatch) {
    const keywordStart = leadingWs;
    const keywordEnd = leadingWs + subMatch[0].length;
    const parsed = parseNamedBlock(
      nonCommentText,
      lineIndex,
      keywordStart,
      keywordEnd,
      "",
    );
    if (
      parsed.name.length > 0 &&
      (parsed.selectionRange.start.character !== keywordStart ||
        parsed.selectionRange.end.character !== keywordEnd)
    ) {
      return {
        nameLower: parsed.name.toLowerCase(),
        range: parsed.selectionRange,
      };
    }
    return undefined;
  }

  const doMatch = DO_SUB_REGEX.exec(rest);
  if (doMatch) {
    const keywordStart = leadingWs;
    const keywordEnd = leadingWs + doMatch[0].length;
    const parsed = parseNamedBlock(
      nonCommentText,
      lineIndex,
      keywordStart,
      keywordEnd,
      "",
    );
    if (
      parsed.name.length > 0 &&
      (parsed.selectionRange.start.character !== keywordStart ||
        parsed.selectionRange.end.character !== keywordEnd)
    ) {
      return {
        nameLower: parsed.name.toLowerCase(),
        range: parsed.selectionRange,
      };
    }
  }

  return undefined;
}

function matchBlockKeywordOnLine(
  scanned: ScannedLine,
  lineIndex: number,
): { role: "open" | "branch" | "close"; kind: BlockKind; range: vscode.Range } | undefined {
  const { codeText, trimmedCode } = scanned;
  if (trimmedCode.length === 0) {
    return undefined;
  }

  const leadingWs = getLeadingWhitespaceLength(codeText);
  const rest = codeText.slice(leadingWs);

  for (const pattern of BRANCH_PATTERNS) {
    const match = pattern.regex.exec(rest);
    if (match) {
      return {
        role: "branch",
        kind: pattern.kind,
        range: new vscode.Range(
          lineIndex,
          leadingWs,
          lineIndex,
          leadingWs + match[0].length,
        ),
      };
    }
  }

  for (const pattern of CLOSE_PATTERNS) {
    const match = pattern.regex.exec(rest);
    if (match) {
      return {
        role: "close",
        kind: pattern.kind,
        range: new vscode.Range(
          lineIndex,
          leadingWs,
          lineIndex,
          leadingWs + match[0].length,
        ),
      };
    }
  }

  for (const pattern of OPEN_PATTERNS) {
    const match = pattern.regex.exec(rest);
    if (match) {
      return {
        role: "open",
        kind: pattern.kind,
        range: new vscode.Range(
          lineIndex,
          leadingWs,
          lineIndex,
          leadingWs + match[0].length,
        ),
      };
    }
  }

  return undefined;
}

function countParensDelta(text: string): number {
  let delta = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") {
      delta += 1;
    } else if (text[i] === ")") {
      delta -= 1;
    }
  }
  return delta;
}

function computeParenDepthAt(
  text: string,
  initialDepth: number,
  targetIndex: number,
): number {
  let depth = initialDepth;
  const limit = Math.min(targetIndex, text.length);
  for (let i = 0; i < limit; i++) {
    if (text[i] === "(") {
      depth += 1;
    } else if (text[i] === ")") {
      depth = Math.max(0, depth - 1);
    }
  }
  return depth;
}

export class GxDocumentHighlightProvider
  implements vscode.DocumentHighlightProvider
{
  public provideDocumentHighlights(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): vscode.DocumentHighlight[] {
    if (
      token?.isCancellationRequested ||
      document.lineCount === 0 ||
      position.line < 0 ||
      position.line >= document.lineCount
    ) {
      return [];
    }

    const scannedLines: ScannedLine[] = new Array(document.lineCount);
    const scannerState = createGxScannerState();

    // Scan up to the cursor line first so we can bail out early when the cursor
    // sits in a comment, non-subroutine string literal, whitespace, or punctuation.
    for (let lineIndex = 0; lineIndex <= position.line; lineIndex++) {
      if (token?.isCancellationRequested) {
        return [];
      }
      scannedLines[lineIndex] = scanGxLine(
        document.lineAt(lineIndex).text,
        lineIndex,
        scannerState,
      );
    }

    const cursorLine = scannedLines[position.line];

    // 1. Subroutine name in `Sub <name>` or `Do <name>`.
    const cursorSub = parseSubroutineOnLine(cursorLine, position.line);
    if (cursorSub && cursorSub.range.contains(position)) {
      if (!this.scanRemainingLines(document, scannedLines, position.line + 1, scannerState, token)) {
        return [];
      }
      return this.highlightSubroutine(scannedLines, cursorSub.nameLower, token);
    }

    // 2. Control-flow block keyword (`If`/`Else`/`EndIf`, `For Each`/`When None`/`EndFor`, etc.).
    const cursorBlockKeyword = matchBlockKeywordOnLine(cursorLine, position.line);
    if (cursorBlockKeyword && cursorBlockKeyword.range.contains(position)) {
      if (!this.scanRemainingLines(document, scannedLines, position.line + 1, scannerState, token)) {
        return [];
      }
      return this.highlightBlockKeywords(scannedLines, position, token);
    }

    // 3. Variable (`&Var`) or bare identifier (attribute) in code (outside comments/strings).
    const target = this.resolveIdentifierTarget(document, cursorLine, position);
    if (!target) {
      return [];
    }

    if (!this.scanRemainingLines(document, scannedLines, position.line + 1, scannerState, token)) {
      return [];
    }

    return this.highlightIdentifier(
      scannedLines,
      target.name,
      target.isVariable,
      token,
    );
  }

  private scanRemainingLines(
    document: vscode.TextDocument,
    scannedLines: ScannedLine[],
    startLine: number,
    scannerState: ReturnType<typeof createGxScannerState>,
    token: vscode.CancellationToken,
  ): boolean {
    for (let lineIndex = startLine; lineIndex < document.lineCount; lineIndex++) {
      if (token?.isCancellationRequested) {
        return false;
      }
      scannedLines[lineIndex] = scanGxLine(
        document.lineAt(lineIndex).text,
        lineIndex,
        scannerState,
      );
    }
    return true;
  }

  private highlightSubroutine(
    scannedLines: ReadonlyArray<ScannedLine>,
    targetNameLower: string,
    token: vscode.CancellationToken,
  ): vscode.DocumentHighlight[] {
    const highlights: vscode.DocumentHighlight[] = [];
    for (let lineIndex = 0; lineIndex < scannedLines.length; lineIndex++) {
      if (token?.isCancellationRequested) {
        return [];
      }
      const occurrence = parseSubroutineOnLine(scannedLines[lineIndex], lineIndex);
      if (occurrence && occurrence.nameLower === targetNameLower) {
        highlights.push(
          new vscode.DocumentHighlight(
            occurrence.range,
            vscode.DocumentHighlightKind.Text,
          ),
        );
      }
    }
    return highlights;
  }

  private highlightBlockKeywords(
    scannedLines: ReadonlyArray<ScannedLine>,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): vscode.DocumentHighlight[] {
    const stack: BlockHighlightFrame[] = [];
    const completed: BlockHighlightFrame[] = [];

    for (let lineIndex = 0; lineIndex < scannedLines.length; lineIndex++) {
      if (token?.isCancellationRequested) {
        return [];
      }

      const kw = matchBlockKeywordOnLine(scannedLines[lineIndex], lineIndex);
      if (!kw) {
        continue;
      }

      if (kw.role === "branch") {
        const top = stack[stack.length - 1];
        if (top && top.kind === kw.kind) {
          top.keywords.push(kw.range);
        }
        continue;
      }

      if (kw.role === "close") {
        let matchIndex = -1;
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s].kind === kw.kind) {
            matchIndex = s;
            break;
          }
        }

        if (matchIndex !== -1) {
          for (let s = stack.length - 1; s > matchIndex; s--) {
            completed.push(stack[s]);
          }
          const frame = stack[matchIndex];
          frame.keywords.push(kw.range);
          completed.push(frame);
          stack.length = matchIndex;
        }
        continue;
      }

      stack.push({
        kind: kw.kind,
        keywords: [kw.range],
      });
    }

    for (const frame of stack) {
      completed.push(frame);
    }

    for (const frame of completed) {
      if (frame.keywords.some((range) => range.contains(position))) {
        return frame.keywords.map(
          (range) =>
            new vscode.DocumentHighlight(
              range,
              vscode.DocumentHighlightKind.Text,
            ),
        );
      }
    }

    return [];
  }

  private resolveIdentifierTarget(
    document: vscode.TextDocument,
    cursorLine: ScannedLine,
    position: vscode.Position,
  ): { name: string; isVariable: boolean } | undefined {
    const { codeText } = cursorLine;
    const col = position.character;

    let wordRange = document.getWordRangeAtPosition(position);

    // Handle cursor positioned directly on '&' before a variable name (e.g., `|&Total`).
    if (
      !wordRange &&
      col < codeText.length &&
      codeText[col] === "&" &&
      col + 1 < codeText.length &&
      isIdentStart(codeText[col + 1])
    ) {
      wordRange = document.getWordRangeAtPosition(position.translate(0, 1));
    }

    if (!wordRange) {
      return undefined;
    }

    const rawWord = document.getText(wordRange);
    if (!rawWord) {
      return undefined;
    }

    // Ensure the matched token is actual code (not inside a comment or string literal).
    const codeSlice = codeText.slice(
      wordRange.start.character,
      wordRange.end.character,
    );
    if (codeSlice !== rawWord) {
      return undefined;
    }

    const isVariable = isVariableToken(document, wordRange, rawWord);
    const name = stripVariablePrefix(rawWord);

    if (!IDENTIFIER_REGEX.test(name)) {
      return undefined;
    }

    if (isVariable) {
      // Ensure the leading '&' itself is also in code (not inside a comment/string).
      const ampIndex = rawWord.startsWith("&")
        ? wordRange.start.character
        : wordRange.start.character - 1;
      if (ampIndex < 0 || codeText[ampIndex] !== "&") {
        return undefined;
      }
      return { name, isVariable: true };
    }

    // Exclude dot-qualified member accesses (e.g., `&var.Total`) from bare attribute matching.
    if (
      wordRange.start.character > 0 &&
      codeText[wordRange.start.character - 1] === "."
    ) {
      return undefined;
    }

    if (NON_ATTRIBUTE_KEYWORDS.has(name.toLowerCase())) {
      return undefined;
    }

    return { name, isVariable: false };
  }

  private highlightIdentifier(
    scannedLines: ReadonlyArray<ScannedLine>,
    targetName: string,
    isVariable: boolean,
    token: vscode.CancellationToken,
  ): vscode.DocumentHighlight[] {
    const highlights: vscode.DocumentHighlight[] = [];
    const escaped = escapeRegExp(targetName);
    const tokenRegex = isVariable
      ? new RegExp(`&${escaped}(?![a-zA-Z0-9_])`, "gi")
      : new RegExp(`(?<![a-zA-Z0-9_&.])${escaped}(?![a-zA-Z0-9_])`, "gi");

    let parmParenDepth = 0;
    let inConditionContinuation = false;

    for (let lineIndex = 0; lineIndex < scannedLines.length; lineIndex++) {
      if (token?.isCancellationRequested) {
        return [];
      }

      const { codeText, trimmedCode } = scannedLines[lineIndex];
      if (trimmedCode.length === 0) {
        continue;
      }

      const startsParm = parmParenDepth === 0 && PARM_START_REGEX.test(trimmedCode);
      const lineParmInitialDepth = parmParenDepth;
      const isConditionalLine =
        inConditionContinuation || CONDITIONAL_LINE_REGEX.test(trimmedCode);

      tokenRegex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = tokenRegex.exec(codeText)) !== null) {
        const matchStart = match.index;
        const matchEnd = matchStart + match[0].length;

        // Extra boundary guard for variables so `foo&Total` doesn't match `&Total`.
        if (
          isVariable &&
          matchStart > 0 &&
          isIdentPart(codeText[matchStart - 1])
        ) {
          continue;
        }

        const kind = this.classifyOccurrence(
          codeText,
          matchStart,
          matchEnd,
          isVariable,
          startsParm,
          lineParmInitialDepth,
          isConditionalLine,
        );

        highlights.push(
          new vscode.DocumentHighlight(
            new vscode.Range(lineIndex, matchStart, lineIndex, matchEnd),
            kind,
          ),
        );
      }

      // Update multi-line `parm(...)` paren depth state.
      if (parmParenDepth > 0 || startsParm) {
        const nextDepth = parmParenDepth + countParensDelta(codeText);
        parmParenDepth = nextDepth > 0 ? nextDepth : 0;
      }

      // Update multi-line condition continuation state.
      if (isConditionalLine) {
        inConditionContinuation = TRAILING_LOGICAL_OP_REGEX.test(trimmedCode);
      } else {
        inConditionContinuation = false;
      }
    }

    return highlights;
  }

  private classifyOccurrence(
    codeText: string,
    matchStart: number,
    matchEnd: number,
    isVariable: boolean,
    startsParm: boolean,
    lineParmInitialDepth: number,
    isConditionalLine: boolean,
  ): vscode.DocumentHighlightKind {
    // 1. `parm(out:&Var)` and `parm(inout:&Var)` declarations.
    if (lineParmInitialDepth > 0 || startsParm) {
      const depthAtToken = computeParenDepthAt(
        codeText,
        lineParmInitialDepth,
        matchStart,
      );
      if (depthAtToken > 0) {
        const beforeToken = codeText.slice(0, matchStart);
        if (PARM_OUT_PREFIX_REGEX.test(beforeToken)) {
          return vscode.DocumentHighlightKind.Write;
        }
        return vscode.DocumentHighlightKind.Read;
      }
    }

    const afterToken = codeText.slice(matchEnd);
    const lastSemi = codeText.lastIndexOf(";", matchStart);
    const segmentBefore = codeText.slice(lastSemi + 1, matchStart).trim();

    // 2. `For &Var =` loop counters.
    if (
      isVariable &&
      /^for$/i.test(segmentBefore) &&
      SIMPLE_ASSIGNMENT_OP_REGEX.test(afterToken)
    ) {
      return vscode.DocumentHighlightKind.Write;
    }

    // 3. Compound assignment targets (`+=`, `-=`, `*=`, `/=`) at statement start.
    if (segmentBefore.length === 0 && COMPOUND_ASSIGNMENT_OP_REGEX.test(afterToken)) {
      return vscode.DocumentHighlightKind.Write;
    }

    // 4. Plain assignment target (`=`) at statement start, excluding conditional lines.
    if (
      !isConditionalLine &&
      segmentBefore.length === 0 &&
      ASSIGNMENT_OP_REGEX.test(afterToken)
    ) {
      return vscode.DocumentHighlightKind.Write;
    }

    return vscode.DocumentHighlightKind.Read;
  }
}
