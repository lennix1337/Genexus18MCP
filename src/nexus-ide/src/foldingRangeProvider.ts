import * as vscode from "vscode";
import {
  BlockKind,
  CLOSE_PATTERNS,
  OPEN_PATTERNS,
  createGxScannerState,
  scanGxLine,
} from "./utils/GxBlockScanner";

interface BlockFrame {
  kind: BlockKind;
  start: number;
  branchStart?: number;
}

const REGION_START_REGEX = /^\s*\/\/\s*#?region\b/i;
const REGION_END_REGEX = /^\s*\/\/\s*#?endregion\b/i;

const ELSE_REGEX = /^else\b/i;
const CASE_BRANCH_REGEX = /^(?:case|otherwise)\b/i;

export class GxFoldingRangeProvider implements vscode.FoldingRangeProvider {
  public provideFoldingRanges(
    document: vscode.TextDocument,
    _context: vscode.FoldingContext,
    token: vscode.CancellationToken,
  ): vscode.FoldingRange[] {
    const ranges: vscode.FoldingRange[] = [];
    const blockStack: BlockFrame[] = [];
    const regionStack: number[] = [];

    const scannerState = createGxScannerState();
    let lineCommentStart = -1;
    let lineCommentEnd = -1;

    const pushRange = (
      start: number,
      end: number,
      kind?: vscode.FoldingRangeKind,
    ): void => {
      if (start >= 0 && start < end) {
        ranges.push(new vscode.FoldingRange(start, end, kind));
      }
    };

    const flushLineComment = (): void => {
      if (lineCommentStart !== -1 && lineCommentStart < lineCommentEnd) {
        pushRange(
          lineCommentStart,
          lineCommentEnd,
          vscode.FoldingRangeKind.Comment,
        );
      }
      lineCommentStart = -1;
      lineCommentEnd = -1;
    };

    for (let lineIndex = 0; lineIndex < document.lineCount; lineIndex++) {
      if (token.isCancellationRequested) {
        return [];
      }

      const lineText = document.lineAt(lineIndex).text;
      const scanned = scanGxLine(lineText, lineIndex, scannerState);

      for (const closed of scanned.closedBlockComments) {
        pushRange(
          closed.startLine,
          closed.endLine,
          vscode.FoldingRangeKind.Comment,
        );
      }

      const { trimmedCode } = scanned;
      const isPureLineComment =
        !scanned.startedInBlockComment &&
        !scanned.sawBlockComment &&
        scanned.sawLineComment &&
        trimmedCode.length === 0;

      if (isPureLineComment) {
        if (REGION_START_REGEX.test(lineText)) {
          flushLineComment();
          regionStack.push(lineIndex);
        } else if (REGION_END_REGEX.test(lineText)) {
          flushLineComment();
          const regionStart = regionStack.pop();
          if (regionStart !== undefined) {
            pushRange(regionStart, lineIndex, vscode.FoldingRangeKind.Region);
          }
        } else {
          if (lineCommentStart === -1) {
            lineCommentStart = lineIndex;
          }
          lineCommentEnd = lineIndex;
        }
        continue;
      }

      flushLineComment();

      if (trimmedCode.length === 0) {
        continue;
      }

      if (ELSE_REGEX.test(trimmedCode)) {
        const top = blockStack[blockStack.length - 1];
        if (top && top.kind === "if") {
          const prevStart = top.branchStart ?? top.start;
          pushRange(prevStart, lineIndex - 1);
          top.branchStart = lineIndex;
        }
        continue;
      }

      if (CASE_BRANCH_REGEX.test(trimmedCode)) {
        const top = blockStack[blockStack.length - 1];
        if (top && top.kind === "docase") {
          if (top.branchStart !== undefined) {
            pushRange(top.branchStart, lineIndex - 1);
          }
          top.branchStart = lineIndex;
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
          const frame = blockStack[matchIndex];
          blockStack.length = matchIndex;

          if (frame.kind === "if") {
            const branchStart = frame.branchStart ?? frame.start;
            pushRange(branchStart, lineIndex - 1);
          } else if (frame.kind === "docase") {
            if (frame.branchStart !== undefined) {
              pushRange(frame.branchStart, lineIndex - 1);
            }
            pushRange(frame.start, lineIndex - 1);
          } else {
            pushRange(frame.start, lineIndex - 1);
          }
        }
        continue;
      }

      for (const pattern of OPEN_PATTERNS) {
        if (pattern.regex.test(trimmedCode)) {
          const frame: BlockFrame = {
            kind: pattern.kind,
            start: lineIndex,
          };
          if (pattern.kind === "if") {
            frame.branchStart = lineIndex;
          }
          blockStack.push(frame);
          break;
        }
      }
    }

    flushLineComment();
    return ranges;
  }
}
