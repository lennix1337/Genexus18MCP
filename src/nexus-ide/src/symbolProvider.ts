import * as vscode from "vscode";
import {
  BlockKind,
  CLOSE_PATTERNS,
  OPEN_PATTERNS,
  createGxScannerState,
  scanGxLine,
} from "./utils/GxBlockScanner";

interface SymbolBlockFrame {
  readonly kind: BlockKind;
  readonly startLine: number;
  readonly startPos: vscode.Position;
  readonly symbol: vscode.DocumentSymbol;
}

const RULE_REGEX = /^(\s*)(parm|order|where)\s*\(.*\)/i;
const UNQUOTED_IDENT_REGEX = /^[&a-zA-Z0-9_.]+/;

export function parseNamedBlock(
  nonCommentText: string,
  lineIndex: number,
  keywordStart: number,
  keywordEnd: number,
  fallbackName: string,
): { name: string; selectionRange: vscode.Range } {
  const keywordRange = new vscode.Range(
    lineIndex,
    keywordStart,
    lineIndex,
    keywordEnd,
  );

  let i = keywordEnd;
  while (i < nonCommentText.length && /\s/.test(nonCommentText[i])) {
    i += 1;
  }

  if (i >= nonCommentText.length) {
    return { name: fallbackName, selectionRange: keywordRange };
  }

  const ch = nonCommentText[i];
  if (ch === "'" || ch === '"') {
    const quote = ch;
    const contentStart = i + 1;
    i += 1;
    let unescaped = "";
    while (i < nonCommentText.length) {
      if (nonCommentText[i] === "\\" && i + 1 < nonCommentText.length) {
        unescaped += nonCommentText[i + 1];
        i += 2;
        continue;
      }
      if (nonCommentText[i] === quote) {
        break;
      }
      unescaped += nonCommentText[i];
      i += 1;
    }
    const contentEnd = i;
    const trimmedName = unescaped.trim();
    if (trimmedName.length > 0 && contentEnd > contentStart) {
      return {
        name: trimmedName,
        selectionRange: new vscode.Range(
          lineIndex,
          contentStart,
          lineIndex,
          contentEnd,
        ),
      };
    }
    return { name: fallbackName, selectionRange: keywordRange };
  }

  const identMatch = UNQUOTED_IDENT_REGEX.exec(nonCommentText.slice(i));
  if (identMatch && identMatch[0].length > 0) {
    const name = identMatch[0];
    return {
      name,
      selectionRange: new vscode.Range(lineIndex, i, lineIndex, i + name.length),
    };
  }

  return { name: fallbackName, selectionRange: keywordRange };
}

function formatStructuralBlockName(kind: BlockKind, keywordText: string): string {
  switch (kind) {
    case "for":
      return /^for\s+each$/i.test(keywordText) ? "For Each" : "For";
    case "if":
      return "If";
    case "docase":
      return "Do Case";
    case "dowhile":
      return "Do While";
    case "new":
      return "New";
    case "sub":
      return "Sub";
    case "event":
      return "Event";
  }
}

export class GxDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  public provideDocumentSymbols(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
  ): vscode.DocumentSymbol[] {
    if (token?.isCancellationRequested || document.lineCount === 0) {
      return [];
    }

    const rootSymbols: vscode.DocumentSymbol[] = [];
    const blockStack: SymbolBlockFrame[] = [];
    const scannerState = createGxScannerState();

    const attachSymbol = (symbol: vscode.DocumentSymbol): void => {
      const parent = blockStack[blockStack.length - 1];
      if (parent) {
        parent.symbol.children.push(symbol);
      } else {
        rootSymbols.push(symbol);
      }
    };

    for (let lineIndex = 0; lineIndex < document.lineCount; lineIndex++) {
      if (token?.isCancellationRequested) {
        return [];
      }

      const line = document.lineAt(lineIndex);
      const scanned = scanGxLine(line.text, lineIndex, scannerState);
      const { trimmedCode, codeText, nonCommentText } = scanned;

      if (trimmedCode.length === 0) {
        continue;
      }

      // Check for block closers first.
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
          // Close any unclosed inner blocks at the line before the outer closer
          // (or their own start line if adjacent) so they stay inside the parent.
          for (let s = blockStack.length - 1; s > matchIndex; s--) {
            const inner = blockStack[s];
            const innerEndLine = Math.max(inner.startLine, lineIndex - 1);
            const innerEndPos = document.lineAt(innerEndLine).range.end;
            inner.symbol.range = new vscode.Range(inner.startPos, innerEndPos);
          }

          const frame = blockStack[matchIndex];
          frame.symbol.range = new vscode.Range(frame.startPos, line.range.end);
          blockStack.length = matchIndex;
        }
        continue;
      }

      // Check for block openers.
      let opened = false;
      for (const pattern of OPEN_PATTERNS) {
        const leadingWhitespace = codeText.length - codeText.trimStart().length;
        const match = pattern.regex.exec(codeText.slice(leadingWhitespace));
        if (!match) {
          continue;
        }

        const keywordStart = leadingWhitespace;
        const keywordEnd = leadingWhitespace + match[0].length;
        const startPos = new vscode.Position(lineIndex, keywordStart);
        const provisionalRange = new vscode.Range(startPos, line.range.end);

        let name: string;
        let detail = "";
        let symbolKind: vscode.SymbolKind;
        let selectionRange: vscode.Range;

        if (pattern.kind === "sub") {
          const parsed = parseNamedBlock(
            nonCommentText,
            lineIndex,
            keywordStart,
            keywordEnd,
            "Sub",
          );
          name = parsed.name;
          symbolKind = vscode.SymbolKind.Function;
          selectionRange = parsed.selectionRange;
        } else if (pattern.kind === "event") {
          const parsed = parseNamedBlock(
            nonCommentText,
            lineIndex,
            keywordStart,
            keywordEnd,
            "Event",
          );
          name = parsed.name;
          symbolKind = vscode.SymbolKind.Event;
          selectionRange = parsed.selectionRange;
        } else {
          name = formatStructuralBlockName(pattern.kind, match[0]);
          detail = nonCommentText.slice(keywordEnd).trim();
          symbolKind = vscode.SymbolKind.Struct;
          selectionRange = new vscode.Range(
            lineIndex,
            keywordStart,
            lineIndex,
            keywordEnd,
          );
        }

        const symbol = new vscode.DocumentSymbol(
          name,
          detail,
          symbolKind,
          provisionalRange,
          selectionRange,
        );
        attachSymbol(symbol);
        blockStack.push({
          kind: pattern.kind,
          startLine: lineIndex,
          startPos,
          symbol,
        });
        opened = true;
        break;
      }

      if (opened) {
        continue;
      }

      // Check for rules: parm(...), order(...), where(...).
      const ruleMatch = RULE_REGEX.exec(nonCommentText);
      if (ruleMatch) {
        const ruleStart = ruleMatch[1].length;
        const ruleKeyword = ruleMatch[2];
        const trimmedRule = ruleMatch[0].trim();
        const ruleEnd = ruleStart + trimmedRule.length;

        const ruleRange = new vscode.Range(
          lineIndex,
          ruleStart,
          lineIndex,
          ruleEnd,
        );
        const ruleSelectionRange = new vscode.Range(
          lineIndex,
          ruleStart,
          lineIndex,
          ruleStart + ruleKeyword.length,
        );

        const symbol = new vscode.DocumentSymbol(
          trimmedRule,
          "",
          vscode.SymbolKind.Property,
          ruleRange,
          ruleSelectionRange,
        );
        attachSymbol(symbol);
      }
    }

    // Close any unclosed blocks at EOF so every symbol has a valid range containing selectionRange.
    const lastLineEnd = document.lineAt(document.lineCount - 1).range.end;
    for (let s = blockStack.length - 1; s >= 0; s--) {
      const frame = blockStack[s];
      frame.symbol.range = new vscode.Range(frame.startPos, lastLineEnd);
    }

    return rootSymbols;
  }
}
