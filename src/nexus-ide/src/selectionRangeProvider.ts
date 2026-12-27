import * as vscode from "vscode";
import {
  BlockKind,
  CLOSE_PATTERNS,
  OPEN_PATTERNS,
  ScannedLine,
  createGxScannerState,
  scanGxLine,
} from "./utils/GxBlockScanner";
import { isVariableToken } from "./utils/GxVariableToken";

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

const REGION_START_REGEX = /^\s*\/\/\s*#?region\b/i;
const REGION_END_REGEX = /^\s*\/\/\s*#?endregion\b/i;

const NON_CALL_KEYWORDS = new Set<string>([
  "if",
  "elseif",
  "else",
  "while",
  "case",
  "where",
  "when",
  "return",
  "not",
  "and",
  "or",
  "to",
  "step",
  "for",
  "each",
  "do",
  "new",
  "sub",
  "event",
]);

interface BlockFrame {
  readonly kind: BlockKind;
  readonly openLine: number;
  readonly branches: number[];
}

interface StringSpan {
  readonly line: number;
  readonly startCol: number;
  readonly endCol: number;
  readonly closed: boolean;
}

interface DelimitedGroupInfo {
  readonly openPos: vscode.Position;
  readonly closePos: vscode.Position;
  readonly isMultiLine: boolean;
}

interface DocumentAnalysis {
  readonly scannedLines: ReadonlyArray<ScannedLine>;
  readonly stringsByLine: ReadonlyMap<number, ReadonlyArray<StringSpan>>;
  readonly expressionRanges: ReadonlyArray<vscode.Range>;
  readonly multiLineGroups: ReadonlyArray<DelimitedGroupInfo>;
  readonly multiLineBlockComments: ReadonlyArray<vscode.Range>;
  readonly structuralRanges: ReadonlyArray<vscode.Range>;
}

interface OpenDelimiterFrame {
  readonly kind: "(" | "[";
  readonly openPos: vscode.Position;
  readonly commas: vscode.Position[];
  readonly prefixStart?: vscode.Position;
}

interface ActiveChain {
  readonly startPos: vscode.Position;
  endPos: vscode.Position;
  segmentCount: number;
  lastIdentifierLower?: string;
  readonly prefixRanges: vscode.Range[];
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
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function createLineSpanRange(
  document: vscode.TextDocument,
  startLine: number,
  endLine: number,
): vscode.Range | undefined {
  if (
    startLine < 0 ||
    endLine < startLine ||
    endLine >= document.lineCount
  ) {
    return undefined;
  }
  return new vscode.Range(
    startLine,
    0,
    endLine,
    document.lineAt(endLine).text.length,
  );
}

function trimRange(
  scannedLines: ReadonlyArray<ScannedLine>,
  start: vscode.Position,
  end: vscode.Position,
): vscode.Range | undefined {
  if (start.isAfterOrEqual(end)) {
    return undefined;
  }

  let sLine = start.line;
  let sCol = start.character;
  while (sLine <= end.line) {
    const text = scannedLines[sLine].nonCommentText;
    const limit = sLine === end.line ? Math.min(end.character, text.length) : text.length;
    while (sCol < limit && isWhitespace(text[sCol])) {
      sCol += 1;
    }
    if (sCol < limit) {
      break;
    }
    sLine += 1;
    sCol = 0;
  }

  if (sLine > end.line || (sLine === end.line && sCol >= end.character)) {
    return undefined;
  }

  let eLine = end.line;
  let eCol = end.character;
  while (eLine >= sLine) {
    const text = scannedLines[eLine].nonCommentText;
    const floor = eLine === sLine ? sCol : 0;
    let cur = Math.min(eCol, text.length);
    while (cur > floor && isWhitespace(text[cur - 1])) {
      cur -= 1;
    }
    if (cur > floor) {
      eCol = cur;
      break;
    }
    eLine -= 1;
    eCol = eLine >= 0 ? scannedLines[eLine].nonCommentText.length : 0;
  }

  if (eLine < sLine || (eLine === sLine && eCol <= sCol)) {
    return undefined;
  }

  return new vscode.Range(sLine, sCol, eLine, eCol);
}

function trimRawRange(
  document: vscode.TextDocument,
  start: vscode.Position,
  end: vscode.Position,
): vscode.Range | undefined {
  if (start.isAfterOrEqual(end)) {
    return undefined;
  }

  let sLine = start.line;
  let sCol = start.character;
  while (sLine <= end.line) {
    const text = document.lineAt(sLine).text;
    const limit = sLine === end.line ? Math.min(end.character, text.length) : text.length;
    while (sCol < limit && isWhitespace(text[sCol])) {
      sCol += 1;
    }
    if (sCol < limit) {
      break;
    }
    sLine += 1;
    sCol = 0;
  }

  if (sLine > end.line || (sLine === end.line && sCol >= end.character)) {
    return undefined;
  }

  let eLine = end.line;
  let eCol = end.character;
  while (eLine >= sLine) {
    const text = document.lineAt(eLine).text;
    const floor = eLine === sLine ? sCol : 0;
    let cur = Math.min(eCol, text.length);
    while (cur > floor && isWhitespace(text[cur - 1])) {
      cur -= 1;
    }
    if (cur > floor) {
      eCol = cur;
      break;
    }
    eLine -= 1;
    eCol = eLine >= 0 ? document.lineAt(eLine).text.length : 0;
  }

  if (eLine < sLine || (eLine === sLine && eCol <= sCol)) {
    return undefined;
  }

  return new vscode.Range(sLine, sCol, eLine, eCol);
}

function scanStringsOnLine(nonCommentText: string, lineIndex: number): StringSpan[] {
  const spans: StringSpan[] = [];
  let i = 0;
  while (i < nonCommentText.length) {
    const ch = nonCommentText[i];
    if (ch === '"' || ch === "'") {
      const startCol = i;
      const quote = ch;
      let closed = false;
      i += 1;
      while (i < nonCommentText.length) {
        if (nonCommentText[i] === "\\" && i + 1 < nonCommentText.length) {
          i += 2;
          continue;
        }
        if (nonCommentText[i] === quote) {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      spans.push({
        line: lineIndex,
        startCol,
        endCol: i,
        closed,
      });
      continue;
    }
    i += 1;
  }
  return spans;
}

function scanBlockCommentsOnLine(
  lineText: string,
  lineIndex: number,
  openPos: vscode.Position | undefined,
  document: vscode.TextDocument,
  structuralRanges: vscode.Range[],
  multiLineBlockComments: vscode.Range[],
): vscode.Position | undefined {
  let activeOpen = openPos;
  let i = 0;
  while (i < lineText.length) {
    const ch = lineText[i];
    const next = i + 1 < lineText.length ? lineText[i + 1] : "";

    if (activeOpen) {
      if (ch === "*" && next === "/") {
        const closeEnd = new vscode.Position(lineIndex, i + 2);
        const fullComment = new vscode.Range(activeOpen, closeEnd);
        structuralRanges.push(fullComment);
        if (activeOpen.line !== lineIndex) {
          multiLineBlockComments.push(fullComment);
        }
        const innerStart = activeOpen.translate(0, 2);
        const innerEnd = new vscode.Position(lineIndex, i);
        const trimmedInner = trimRawRange(document, innerStart, innerEnd);
        if (trimmedInner) {
          structuralRanges.push(trimmedInner);
        }
        activeOpen = undefined;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      break;
    }

    if (ch === "/" && next === "*") {
      activeOpen = new vscode.Position(lineIndex, i);
      i += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < lineText.length) {
        if (lineText[i] === "\\" && i + 1 < lineText.length) {
          i += 2;
          continue;
        }
        if (lineText[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    i += 1;
  }
  return activeOpen;
}

function emitBlockRanges(
  document: vscode.TextDocument,
  frame: BlockFrame,
  closeLine: number,
  hasExplicitClose: boolean,
  structuralRanges: vscode.Range[],
): void {
  const fullRange = createLineSpanRange(document, frame.openLine, closeLine);
  if (fullRange) {
    structuralRanges.push(fullRange);
  }

  const bodyStart = frame.openLine + 1;
  const bodyEnd = hasExplicitClose ? closeLine - 1 : closeLine;
  const bodyRange = createLineSpanRange(document, bodyStart, bodyEnd);
  if (bodyRange) {
    structuralRanges.push(bodyRange);
  }

  if (frame.branches.length === 0) {
    return;
  }

  // For blocks whose opener header itself begins the first branch (If, For Each, New),
  // emit the first branch body so it strictly nests inside block body -> full block.
  if (frame.kind !== "docase") {
    const firstBranchBodyEnd = frame.branches[0] - 1;
    const firstBranchBody = createLineSpanRange(
      document,
      frame.openLine + 1,
      firstBranchBodyEnd,
    );
    if (firstBranchBody) {
      structuralRanges.push(firstBranchBody);
    }
  }

  for (let i = 0; i < frame.branches.length; i++) {
    const branchStart = frame.branches[i];
    const branchEnd =
      i + 1 < frame.branches.length ? frame.branches[i + 1] - 1 : bodyEnd;

    const fullBranch = createLineSpanRange(document, branchStart, branchEnd);
    if (fullBranch) {
      structuralRanges.push(fullBranch);
    }

    const branchBody = createLineSpanRange(document, branchStart + 1, branchEnd);
    if (branchBody) {
      structuralRanges.push(branchBody);
    }
  }
}

function analyzeDocument(
  document: vscode.TextDocument,
  token?: vscode.CancellationToken,
): DocumentAnalysis | undefined {
  const scannedLines: ScannedLine[] = new Array(document.lineCount);
  const stringsByLine = new Map<number, StringSpan[]>();
  const structuralRanges: vscode.Range[] = [];
  const multiLineBlockComments: vscode.Range[] = [];

  const scannerState = createGxScannerState();
  const blockStack: BlockFrame[] = [];
  const regionStack: number[] = [];

  let lineCommentStart = -1;
  let lineCommentEnd = -1;
  let activeBlockCommentOpen: vscode.Position | undefined;

  const flushLineCommentGroup = (): void => {
    if (lineCommentStart !== -1 && lineCommentStart < lineCommentEnd) {
      const groupRange = createLineSpanRange(
        document,
        lineCommentStart,
        lineCommentEnd,
      );
      if (groupRange) {
        structuralRanges.push(groupRange);
      }
    }
    lineCommentStart = -1;
    lineCommentEnd = -1;
  };

  for (let lineIndex = 0; lineIndex < document.lineCount; lineIndex++) {
    if (token?.isCancellationRequested) {
      return undefined;
    }

    const lineText = document.lineAt(lineIndex).text;
    const scanned = scanGxLine(lineText, lineIndex, scannerState);
    scannedLines[lineIndex] = scanned;

    if (scanned.sawBlockComment || activeBlockCommentOpen) {
      activeBlockCommentOpen = scanBlockCommentsOnLine(
        lineText,
        lineIndex,
        activeBlockCommentOpen,
        document,
        structuralRanges,
        multiLineBlockComments,
      );
    }

    const lineStrings = scanStringsOnLine(scanned.nonCommentText, lineIndex);
    if (lineStrings.length > 0) {
      stringsByLine.set(lineIndex, lineStrings);
    }

    const { trimmedCode } = scanned;
    const isPureLineComment =
      !scanned.startedInBlockComment &&
      !scanned.sawBlockComment &&
      scanned.sawLineComment &&
      trimmedCode.length === 0;

    if (isPureLineComment) {
      if (REGION_START_REGEX.test(lineText)) {
        flushLineCommentGroup();
        regionStack.push(lineIndex);
      } else if (REGION_END_REGEX.test(lineText)) {
        flushLineCommentGroup();
        const regionStart = regionStack.pop();
        if (regionStart !== undefined) {
          const fullRegion = createLineSpanRange(document, regionStart, lineIndex);
          if (fullRegion) {
            structuralRanges.push(fullRegion);
          }
          const regionBody = createLineSpanRange(
            document,
            regionStart + 1,
            lineIndex - 1,
          );
          if (regionBody) {
            structuralRanges.push(regionBody);
          }
        }
      } else {
        if (lineCommentStart === -1) {
          lineCommentStart = lineIndex;
        }
        lineCommentEnd = lineIndex;
      }
      continue;
    }

    flushLineCommentGroup();

    if (trimmedCode.length === 0) {
      continue;
    }

    let matchedBranch: BlockKind | undefined;
    for (const pattern of BRANCH_PATTERNS) {
      if (pattern.regex.test(trimmedCode)) {
        matchedBranch = pattern.kind;
        break;
      }
    }

    if (matchedBranch) {
      const top = blockStack[blockStack.length - 1];
      if (top && top.kind === matchedBranch) {
        top.branches.push(lineIndex);
      }
      continue;
    }

    let matchedClose: BlockKind | undefined;
    for (const pattern of CLOSE_PATTERNS) {
      if (pattern.regex.test(trimmedCode)) {
        matchedClose = pattern.kind;
        break;
      }
    }

    if (matchedClose) {
      let matchIndex = -1;
      for (let s = blockStack.length - 1; s >= 0; s--) {
        if (blockStack[s].kind === matchedClose) {
          matchIndex = s;
          break;
        }
      }

      if (matchIndex !== -1) {
        // Close any unclosed inner blocks before closing the matched block.
        for (let s = blockStack.length - 1; s > matchIndex; s--) {
          emitBlockRanges(
            document,
            blockStack[s],
            lineIndex - 1,
            false,
            structuralRanges,
          );
        }
        const frame = blockStack[matchIndex];
        blockStack.length = matchIndex;
        emitBlockRanges(document, frame, lineIndex, true, structuralRanges);
      }
      continue;
    }

    for (const pattern of OPEN_PATTERNS) {
      if (pattern.regex.test(trimmedCode)) {
        blockStack.push({
          kind: pattern.kind,
          openLine: lineIndex,
          branches: [],
        });
        break;
      }
    }
  }

  flushLineCommentGroup();

  // Handle unclosed block comment gracefully.
  if (activeBlockCommentOpen && document.lineCount > 0) {
    const lastLine = document.lineCount - 1;
    const eofPos = new vscode.Position(lastLine, document.lineAt(lastLine).text.length);
    const unclosedComment = new vscode.Range(activeBlockCommentOpen, eofPos);
    structuralRanges.push(unclosedComment);
    if (activeBlockCommentOpen.line !== lastLine) {
      multiLineBlockComments.push(unclosedComment);
    }
  }

  // Handle unclosed blocks gracefully without throwing.
  if (document.lineCount > 0) {
    const lastLine = document.lineCount - 1;
    while (blockStack.length > 0) {
      const frame = blockStack.pop()!;
      emitBlockRanges(document, frame, lastLine, false, structuralRanges);
    }
  }

  const exprResult = scanExpressions(scannedLines, token);
  if (!exprResult) {
    return undefined;
  }

  return {
    scannedLines,
    stringsByLine,
    expressionRanges: exprResult.expressionRanges,
    multiLineGroups: exprResult.multiLineGroups,
    multiLineBlockComments,
    structuralRanges,
  };
}

function scanExpressions(
  scannedLines: ReadonlyArray<ScannedLine>,
  token?: vscode.CancellationToken,
):
  | {
      expressionRanges: vscode.Range[];
      multiLineGroups: DelimitedGroupInfo[];
    }
  | undefined {
  const expressionRanges: vscode.Range[] = [];
  const multiLineGroups: DelimitedGroupInfo[] = [];
  const delimiterStack: OpenDelimiterFrame[] = [];

  let activeChain: ActiveChain | undefined;
  let pendingDot = false;

  const finalizeChain = (): void => {
    if (activeChain && activeChain.segmentCount > 1) {
      for (const prefixRange of activeChain.prefixRanges) {
        expressionRanges.push(prefixRange);
      }
      expressionRanges.push(
        new vscode.Range(activeChain.startPos, activeChain.endPos),
      );
    }
    activeChain = undefined;
    pendingDot = false;
  };

  for (let lineIndex = 0; lineIndex < scannedLines.length; lineIndex++) {
    if (token?.isCancellationRequested) {
      return undefined;
    }

    const text = scannedLines[lineIndex].nonCommentText;
    let i = 0;

    // A newline ends an intra-line chain unless a dot is pending.
    if (!pendingDot) {
      finalizeChain();
    }

    while (i < text.length) {
      const ch = text[i];

      if (isWhitespace(ch)) {
        i += 1;
        continue;
      }

      // Skip string literals as atomic tokens.
      if (ch === '"' || ch === "'") {
        finalizeChain();
        const quote = ch;
        i += 1;
        while (i < text.length) {
          if (text[i] === "\\" && i + 1 < text.length) {
            i += 2;
            continue;
          }
          if (text[i] === quote) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }

      // Dot member access
      if (ch === ".") {
        if (activeChain) {
          pendingDot = true;
        }
        i += 1;
        continue;
      }

      // Variable or identifier (&Var or Ident)
      if (
        (ch === "&" && i + 1 < text.length && isIdentStart(text[i + 1])) ||
        isIdentStart(ch)
      ) {
        const startCol = i;
        const hasAmp = ch === "&";
        if (hasAmp) {
          i += 1;
        }
        const identStart = i;
        while (i < text.length && isIdentPart(text[i])) {
          i += 1;
        }
        const identLower = text.slice(identStart, i).toLowerCase();
        const startPos = new vscode.Position(lineIndex, startCol);
        const endPos = new vscode.Position(lineIndex, i);

        if (pendingDot && activeChain && !hasAmp) {
          if (activeChain.segmentCount > 1) {
            activeChain.prefixRanges.push(
              new vscode.Range(activeChain.startPos, activeChain.endPos),
            );
          }
          activeChain.endPos = endPos;
          activeChain.segmentCount += 1;
          activeChain.lastIdentifierLower = identLower;
          pendingDot = false;
        } else {
          finalizeChain();
          activeChain = {
            startPos,
            endPos,
            segmentCount: 1,
            lastIdentifierLower: hasAmp ? undefined : identLower,
            prefixRanges: [],
          };
        }
        continue;
      }

      // Opening delimiter: `(` or `[`
      if (ch === "(" || ch === "[") {
        const openPos = new vscode.Position(lineIndex, i);
        let prefixStart: vscode.Position | undefined;

        if (activeChain && !pendingDot) {
          const isSingleControlKeyword =
            activeChain.segmentCount === 1 &&
            activeChain.lastIdentifierLower !== undefined &&
            NON_CALL_KEYWORDS.has(activeChain.lastIdentifierLower);

          if (!isSingleControlKeyword) {
            prefixStart = activeChain.startPos;
            // Preserve the callee dotted chain (e.g. `&Order.Customer.Format`) before
            // stepping into the call arguments.
            if (activeChain.segmentCount > 1) {
              for (const prefixRange of activeChain.prefixRanges) {
                expressionRanges.push(prefixRange);
              }
              expressionRanges.push(
                new vscode.Range(activeChain.startPos, activeChain.endPos),
              );
            }
          }
        }

        activeChain = undefined;
        pendingDot = false;

        delimiterStack.push({
          kind: ch,
          openPos,
          commas: [],
          prefixStart,
        });
        i += 1;
        continue;
      }

      // Comma inside a delimited group
      if (ch === ",") {
        finalizeChain();
        const top = delimiterStack[delimiterStack.length - 1];
        if (top) {
          top.commas.push(new vscode.Position(lineIndex, i));
        }
        i += 1;
        continue;
      }

      // Closing delimiter: `)` or `]`
      if (ch === ")" || ch === "]") {
        finalizeChain();
        const expectedOpen: "(" | "[" = ch === ")" ? "(" : "[";
        let matchIndex = -1;
        for (let s = delimiterStack.length - 1; s >= 0; s--) {
          if (delimiterStack[s].kind === expectedOpen) {
            matchIndex = s;
            break;
          }
        }

        if (matchIndex !== -1) {
          const frame = delimiterStack[matchIndex];
          delimiterStack.length = matchIndex;

          const closePos = new vscode.Position(lineIndex, i);
          const closeEndPos = new vscode.Position(lineIndex, i + 1);
          const innerStartPos = frame.openPos.translate(0, 1);

          // Inner content range (argument list / parenthesized expression)
          const innerRange = trimRange(scannedLines, innerStartPos, closePos);
          if (innerRange) {
            expressionRanges.push(innerRange);
          }

          // Comma-separated argument ranges
          if (frame.commas.length > 0) {
            let segStart = innerStartPos;
            for (const commaPos of frame.commas) {
              const argRange = trimRange(scannedLines, segStart, commaPos);
              if (argRange) {
                expressionRanges.push(argRange);
              }
              segStart = commaPos.translate(0, 1);
            }
            const lastArgRange = trimRange(scannedLines, segStart, closePos);
            if (lastArgRange) {
              expressionRanges.push(lastArgRange);
            }
          }

          // Outer delimited group `(...)` or `[...]`
          expressionRanges.push(new vscode.Range(frame.openPos, closeEndPos));

          if (frame.openPos.line !== closePos.line) {
            multiLineGroups.push({
              openPos: frame.openPos,
              closePos: closeEndPos,
              isMultiLine: true,
            });
          }

          // Full call or index expression (e.g. `MyProc.Call(...)`, `&Arr[&Idx]`)
          if (frame.prefixStart) {
            expressionRanges.push(new vscode.Range(frame.prefixStart, closeEndPos));
            activeChain = {
              startPos: frame.prefixStart,
              endPos: closeEndPos,
              segmentCount: 1,
              prefixRanges: [],
            };
          } else {
            activeChain = {
              startPos: frame.openPos,
              endPos: closeEndPos,
              segmentCount: 1,
              prefixRanges: [],
            };
          }
        }

        i += 1;
        continue;
      }

      // Any other punctuation or operator ends the current dotted chain.
      finalizeChain();
      i += 1;
    }
  }

  finalizeChain();

  return { expressionRanges, multiLineGroups };
}

function findLineCommentStartCol(lineText: string, scanned: ScannedLine): number {
  if (!scanned.sawLineComment) {
    return -1;
  }
  const idx = scanned.nonCommentText.length;
  if (idx + 1 < lineText.length && lineText[idx] === "/" && lineText[idx + 1] === "/") {
    return idx;
  }
  return -1;
}

function collectSingleLineStatementRanges(
  document: vscode.TextDocument,
  scanned: ScannedLine,
  lineIndex: number,
  position: vscode.Position,
  candidates: vscode.Range[],
): void {
  const lineText = document.lineAt(lineIndex).text;
  const nonComment = scanned.nonCommentText;
  const codeText = scanned.codeText;

  // Check if cursor is in a `//` line comment on this line.
  const commentCol = findLineCommentStartCol(lineText, scanned);
  if (commentCol !== -1 && position.character >= commentCol) {
    const commentRange = new vscode.Range(lineIndex, commentCol, lineIndex, lineText.length);
    candidates.push(commentRange);

    const innerStart = commentCol + 2;
    const innerRange = trimRawRange(
      document,
      new vscode.Position(lineIndex, innerStart),
      new vscode.Position(lineIndex, lineText.length),
    );
    if (innerRange) {
      candidates.push(innerRange);
    }
  }

  // Find top-level semicolons on this line (outside strings, comments, parens/brackets).
  const semicolons: number[] = [];
  let depth = 0;
  for (let i = 0; i < codeText.length; i++) {
    const ch = codeText[i];
    if (ch === "(" || ch === "[") {
      depth += 1;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (ch === ";" && depth === 0) {
      semicolons.push(i);
    }
  }

  if (semicolons.length > 0) {
    let segStart = 0;
    for (const semiCol of semicolons) {
      const withoutSemi = trimRawRange(
        document,
        new vscode.Position(lineIndex, segStart),
        new vscode.Position(lineIndex, semiCol),
      );
      if (withoutSemi) {
        candidates.push(withoutSemi);
        // Also include the trailing semicolon for easy statement deletion/movement.
        candidates.push(
          new vscode.Range(
            withoutSemi.start,
            new vscode.Position(lineIndex, semiCol + 1),
          ),
        );
      }
      segStart = semiCol + 1;
    }

    const tail = trimRawRange(
      document,
      new vscode.Position(lineIndex, segStart),
      new vscode.Position(lineIndex, nonComment.length),
    );
    if (tail) {
      candidates.push(tail);
    }
  }

  // Trimmed non-comment code portion of the line.
  const trimmedCodeRange = trimRawRange(
    document,
    new vscode.Position(lineIndex, 0),
    new vscode.Position(lineIndex, nonComment.length),
  );
  if (trimmedCodeRange) {
    candidates.push(trimmedCodeRange);
  }

  // Trimmed full line (includes trailing comment if present).
  const trimmedFullLine = trimRawRange(
    document,
    new vscode.Position(lineIndex, 0),
    new vscode.Position(lineIndex, lineText.length),
  );
  if (trimmedFullLine) {
    candidates.push(trimmedFullLine);
  }

  // Full line (including indentation).
  candidates.push(new vscode.Range(lineIndex, 0, lineIndex, lineText.length));
}

function collectMultiLineStatementRanges(
  document: vscode.TextDocument,
  scannedLines: ReadonlyArray<ScannedLine>,
  group: DelimitedGroupInfo,
  candidates: vscode.Range[],
): void {
  const startLine = group.openPos.line;
  const endLine = group.closePos.line;

  const startCode = scannedLines[startLine].codeText;
  let stmtStartCol = 0;
  for (let i = group.openPos.character - 1; i >= 0; i--) {
    if (startCode[i] === ";") {
      stmtStartCol = i + 1;
      break;
    }
  }

  const endNonComment = scannedLines[endLine].nonCommentText;
  const endCode = scannedLines[endLine].codeText;
  let stmtEndCol = endNonComment.length;
  let semiCol = -1;
  for (let i = group.closePos.character; i < endCode.length; i++) {
    if (endCode[i] === ";") {
      stmtEndCol = i;
      semiCol = i;
      break;
    }
  }

  const trimmedStmt = trimRange(
    scannedLines,
    new vscode.Position(startLine, stmtStartCol),
    new vscode.Position(endLine, stmtEndCol),
  );
  if (trimmedStmt) {
    candidates.push(trimmedStmt);
    if (semiCol !== -1) {
      candidates.push(
        new vscode.Range(trimmedStmt.start, new vscode.Position(endLine, semiCol + 1)),
      );
    }
  }

  const fullLines = createLineSpanRange(document, startLine, endLine);
  if (fullLines) {
    candidates.push(fullLines);
  }
}

function collectTokenAndVariableRanges(
  document: vscode.TextDocument,
  scanned: ScannedLine,
  position: vscode.Position,
  candidates: vscode.Range[],
): void {
  const { codeText } = scanned;
  const col = position.character;

  // Cursor positioned directly on '&' before a variable identifier (e.g. `|&Total`).
  if (
    col < codeText.length &&
    codeText[col] === "&" &&
    (col === 0 || !isIdentPart(codeText[col - 1])) &&
    col + 1 < codeText.length &&
    isIdentStart(codeText[col + 1])
  ) {
    const nextWordRange = document.getWordRangeAtPosition(position.translate(0, 1));
    if (nextWordRange) {
      const nextWord = document.getText(nextWordRange);
      if (isVariableToken(document, nextWordRange, nextWord)) {
        candidates.push(
          new vscode.Range(
            position.line,
            col,
            position.line,
            nextWordRange.end.character,
          ),
        );
        return;
      }
    }
  }

  const wordRange = document.getWordRangeAtPosition(position);
  if (!wordRange) {
    return;
  }

  const rawWord = document.getText(wordRange);
  if (!rawWord) {
    return;
  }

  const codeSlice = codeText.slice(
    wordRange.start.character,
    wordRange.end.character,
  );
  const isCodeToken = codeSlice === rawWord;

  if (isCodeToken && isVariableToken(document, wordRange, rawWord)) {
    const ampCol = rawWord.startsWith("&")
      ? wordRange.start.character
      : wordRange.start.character - 1;
    const bareStart = ampCol + 1;

    if (
      ampCol >= 0 &&
      codeText[ampCol] === "&" &&
      (ampCol === 0 || !isIdentPart(codeText[ampCol - 1]))
    ) {
      const bareRange = new vscode.Range(
        position.line,
        bareStart,
        position.line,
        wordRange.end.character,
      );
      if (bareRange.contains(position)) {
        candidates.push(bareRange);
      }
      candidates.push(
        new vscode.Range(
          position.line,
          ampCol,
          position.line,
          wordRange.end.character,
        ),
      );
      return;
    }
  }

  candidates.push(wordRange);
}

function buildSelectionRangeForPosition(
  document: vscode.TextDocument,
  analysis: DocumentAnalysis,
  position: vscode.Position,
): vscode.SelectionRange {
  const candidates: vscode.Range[] = [];
  const lineIndex = position.line;
  const scanned = analysis.scannedLines[lineIndex];

  // 1. Word & GeneXus variable (`Total` -> `&Total`).
  collectTokenAndVariableRanges(document, scanned, position, candidates);

  // 2. String literals (inner text -> quoted string).
  const lineStrings = analysis.stringsByLine.get(lineIndex);
  if (lineStrings) {
    for (const span of lineStrings) {
      const fullRange = new vscode.Range(
        span.line,
        span.startCol,
        span.line,
        span.endCol,
      );
      if (!fullRange.contains(position)) {
        continue;
      }
      const innerEnd = span.closed ? span.endCol - 1 : span.endCol;
      if (span.startCol + 1 < innerEnd) {
        const innerRange = new vscode.Range(
          span.line,
          span.startCol + 1,
          span.line,
          innerEnd,
        );
        if (innerRange.contains(position)) {
          candidates.push(innerRange);
        }
      }
      candidates.push(fullRange);
    }
  }

  // 3. Delimited groups, arguments, dotted chains, and call expressions.
  for (const range of analysis.expressionRanges) {
    if (range.contains(position)) {
      candidates.push(range);
    }
  }

  // 4. Statements and lines.
  const inMultiLineBlockComment = analysis.multiLineBlockComments.some((r) =>
    r.contains(position),
  );
  const enclosingMultiLineGroups = analysis.multiLineGroups.filter((g) =>
    new vscode.Range(g.openPos, g.closePos).contains(position),
  );
  if (enclosingMultiLineGroups.length > 0) {
    for (const group of enclosingMultiLineGroups) {
      collectMultiLineStatementRanges(
        document,
        analysis.scannedLines,
        group,
        candidates,
      );
    }
  } else if (!inMultiLineBlockComment) {
    collectSingleLineStatementRanges(
      document,
      scanned,
      lineIndex,
      position,
      candidates,
    );
  }

  // 5. Structural ranges (block comments, comment groups, branches, blocks, regions).
  for (const range of analysis.structuralRanges) {
    if (range.contains(position)) {
      candidates.push(range);
    }
  }

  // 6. Full document range.
  const docRange = createLineSpanRange(document, 0, document.lineCount - 1);
  if (docRange) {
    candidates.push(docRange);
  }

  return buildStrictSelectionRangeChain(document, position, candidates);
}

function buildStrictSelectionRangeChain(
  document: vscode.TextDocument,
  position: vscode.Position,
  candidates: ReadonlyArray<vscode.Range>,
): vscode.SelectionRange {
  const containing: Array<{
    range: vscode.Range;
    startOffset: number;
    span: number;
  }> = [];

  for (const range of candidates) {
    if (!range.contains(position)) {
      continue;
    }
    const startOffset = document.offsetAt(range.start);
    const endOffset = document.offsetAt(range.end);
    containing.push({
      range,
      startOffset,
      span: endOffset - startOffset,
    });
  }

  // Sort from smallest (innermost) to largest (outermost).
  containing.sort((a, b) => a.span - b.span || b.startOffset - a.startOffset);

  const strictChain: vscode.Range[] = [];
  for (const item of containing) {
    if (strictChain.length === 0) {
      strictChain.push(item.range);
      continue;
    }
    const prev = strictChain[strictChain.length - 1];
    if (item.range.contains(prev) && !item.range.isEqual(prev)) {
      strictChain.push(item.range);
    }
  }

  if (strictChain.length === 0) {
    return new vscode.SelectionRange(new vscode.Range(position, position));
  }

  let current: vscode.SelectionRange | undefined;
  for (let i = strictChain.length - 1; i >= 0; i--) {
    current = new vscode.SelectionRange(strictChain[i], current);
  }

  return current!;
}

export class GxSelectionRangeProvider implements vscode.SelectionRangeProvider {
  public provideSelectionRanges(
    document: vscode.TextDocument,
    positions: readonly vscode.Position[],
    token: vscode.CancellationToken,
  ): vscode.SelectionRange[] {
    if (
      token?.isCancellationRequested ||
      positions.length === 0 ||
      document.lineCount === 0
    ) {
      return [];
    }

    const analysis = analyzeDocument(document, token);
    if (!analysis || token?.isCancellationRequested) {
      return [];
    }

    const results: vscode.SelectionRange[] = [];
    for (const position of positions) {
      if (token?.isCancellationRequested) {
        return [];
      }
      if (position.line < 0 || position.line >= document.lineCount) {
        results.push(
          new vscode.SelectionRange(new vscode.Range(position, position)),
        );
        continue;
      }
      results.push(buildSelectionRangeForPosition(document, analysis, position));
    }

    return results;
  }
}
