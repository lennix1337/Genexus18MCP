import * as vscode from "vscode";

type BlockKind =
  | "event"
  | "sub"
  | "for"
  | "if"
  | "docase"
  | "dowhile"
  | "new";

interface BlockFrame {
  kind: BlockKind;
  start: number;
  branchStart?: number;
}

const REGION_START_REGEX = /^\s*\/\/\s*#?region\b/i;
const REGION_END_REGEX = /^\s*\/\/\s*#?endregion\b/i;

const OPEN_PATTERNS: ReadonlyArray<{ kind: BlockKind; regex: RegExp }> = [
  { kind: "event", regex: /^event\b/i },
  { kind: "sub", regex: /^sub\b/i },
  { kind: "for", regex: /^for\s+each\b/i },
  { kind: "for", regex: /^for\b(?!\s*\()/i },
  { kind: "if", regex: /^if\b(?!\s*\()/i },
  { kind: "docase", regex: /^do\s+case\b/i },
  { kind: "dowhile", regex: /^do\s+while\b/i },
  { kind: "new", regex: /^new\b(?!\s*\()/i },
];

const CLOSE_PATTERNS: ReadonlyArray<{ kind: BlockKind; regex: RegExp }> = [
  { kind: "event", regex: /^endevent\b/i },
  { kind: "sub", regex: /^endsub\b/i },
  { kind: "for", regex: /^endfor\b/i },
  { kind: "if", regex: /^endif\b/i },
  { kind: "docase", regex: /^endcase\b/i },
  { kind: "dowhile", regex: /^endwhile\b/i },
  { kind: "new", regex: /^endnew\b/i },
];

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

    let inBlockComment = false;
    let blockCommentStart = -1;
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
      const startedInBlockComment = inBlockComment;
      let sawBlockComment = startedInBlockComment;
      let sawLineComment = false;
      let codeChars = "";

      let i = 0;
      while (i < lineText.length) {
        const ch = lineText[i];
        const next = i + 1 < lineText.length ? lineText[i + 1] : "";

        if (inBlockComment) {
          if (ch === "*" && next === "/") {
            inBlockComment = false;
            if (blockCommentStart !== -1 && blockCommentStart < lineIndex) {
              pushRange(
                blockCommentStart,
                lineIndex,
                vscode.FoldingRangeKind.Comment,
              );
            }
            blockCommentStart = -1;
            codeChars += " ";
            i += 2;
            continue;
          }
          i += 1;
          continue;
        }

        if (ch === "/" && next === "/") {
          sawLineComment = true;
          break;
        }

        if (ch === "/" && next === "*") {
          inBlockComment = true;
          sawBlockComment = true;
          blockCommentStart = lineIndex;
          codeChars += " ";
          i += 2;
          continue;
        }

        if (ch === '"' || ch === "'") {
          const quote = ch;
          codeChars += " ";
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

        codeChars += ch;
        i += 1;
      }

      const trimmedCode = codeChars.trim();
      const isPureLineComment =
        !startedInBlockComment &&
        !sawBlockComment &&
        sawLineComment &&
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
