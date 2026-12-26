import * as vscode from "vscode";
import {
  BlockKind,
  CLOSE_PATTERNS,
  OPEN_PATTERNS,
  createGxScannerState,
  scanGxLine,
} from "./GxBlockScanner";
import { GxPartMapper } from "./GxPartMapper";
import { GxUriParser } from "./GxUriParser";
import { parseNamedBlock } from "../symbolProvider";

const EXECUTABLE_PARTS = new Set(["source", "events"]);
const KNOWN_PARTS = new Set([
  "source",
  "events",
  "rules",
  "variables",
  "structure",
  "layout",
  "indexes",
  "conditions",
  "properties",
  "webform",
  "documentation",
]);

const MID_BLOCK_CLAUSE_PATTERN =
  /^(?:else|otherwise|case|when\s+none|when\s+duplicate)\b/i;

export function isExecutableGxPart(part: string): boolean {
  return EXECUTABLE_PARTS.has(part.trim().toLowerCase());
}

export function resolveDocumentPart(
  uri: vscode.Uri,
  getPart?: (uri: vscode.Uri) => string,
): string {
  if (getPart) {
    return getPart(uri);
  }

  const parsed = GxUriParser.parse(uri);
  if (parsed?.part) {
    return parsed.part;
  }

  const fileName = uri.path.split("/").pop() || "";
  if (/\.gx$/i.test(fileName)) {
    const withoutGx = fileName.replace(/\.gx$/i, "");
    const dotParts = withoutGx.split(".");
    if (dotParts.length > 1) {
      const maybePart = dotParts[dotParts.length - 1];
      if (KNOWN_PARTS.has(maybePart.toLowerCase())) {
        return maybePart;
      }
    }
  }

  return GxPartMapper.getPart(uri, new Map());
}

/**
 * Validates whether the selected range in a GeneXus document is eligible for
 * extraction refactoring (Extract to Subroutine / Extract to Procedure).
 */
export function isValidExtractSelection(
  document: vscode.TextDocument,
  range: vscode.Range,
  getPart?: (uri: vscode.Uri) => string,
): boolean {
  if (range.isEmpty) {
    return false;
  }

  const part = resolveDocumentPart(document.uri, getPart);
  if (!isExecutableGxPart(part)) {
    return false;
  }

  const selectedText = document.getText(range);
  if (selectedText.trim().length === 0) {
    return false;
  }

  const scannerState = createGxScannerState();
  const blockStack: BlockKind[] = [];
  let hasNonCommentCode = false;

  const endLine = Math.min(range.end.line, document.lineCount - 1);
  for (let lineIndex = 0; lineIndex <= endLine; lineIndex += 1) {
    const lineText = document.lineAt(lineIndex).text;
    const scanned = scanGxLine(lineText, lineIndex, scannerState);

    if (lineIndex < range.start.line) {
      continue;
    }

    const sliceStart = lineIndex === range.start.line ? range.start.character : 0;
    const sliceEnd =
      lineIndex === range.end.line ? range.end.character : lineText.length;

    // Only whole statements can move: nothing but comments may be left on the
    // selection's first and last lines.
    if (
      lineIndex === range.start.line &&
      scanned.nonCommentText.slice(0, sliceStart).trim().length > 0
    ) {
      return false;
    }
    if (
      lineIndex === range.end.line &&
      (range.end.character > 0 || range.start.line === range.end.line) &&
      scanned.nonCommentText.slice(sliceEnd).trim().length > 0
    ) {
      return false;
    }

    const selectedNonComment = scanned.nonCommentText.slice(sliceStart, sliceEnd);
    const selectedCode = scanned.codeText.slice(sliceStart, sliceEnd);

    if (selectedNonComment.trim().length > 0) {
      hasNonCommentCode = true;
    }

    const trimmedCode = selectedCode.trim();
    if (trimmedCode.length === 0) {
      continue;
    }

    const openMatch = OPEN_PATTERNS.find((pattern) =>
      pattern.regex.test(trimmedCode),
    );
    if (openMatch) {
      // A Sub or Event declaration cannot be nested inside another Sub.
      if (openMatch.kind === "sub" || openMatch.kind === "event") {
        return false;
      }
      blockStack.push(openMatch.kind);
      continue;
    }

    const closeMatch = CLOSE_PATTERNS.find((pattern) =>
      pattern.regex.test(trimmedCode),
    );
    if (closeMatch) {
      if (
        blockStack.length === 0 ||
        blockStack[blockStack.length - 1] !== closeMatch.kind
      ) {
        return false;
      }
      blockStack.pop();
      continue;
    }

    if (blockStack.length === 0 && MID_BLOCK_CLAUSE_PATTERN.test(trimmedCode)) {
      return false;
    }
  }

  return hasNonCommentCode && blockStack.length === 0;
}

/**
 * Collects the lowercase names of all `Sub` declarations in the document,
 * ignoring comments and string literals.
 */
export function collectSubroutineNames(document: vscode.TextDocument): Set<string> {
  const names = new Set<string>();
  const scannerState = createGxScannerState();

  for (let lineIndex = 0; lineIndex < document.lineCount; lineIndex += 1) {
    const lineText = document.lineAt(lineIndex).text;
    const scanned = scanGxLine(lineText, lineIndex, scannerState);
    if (!/^sub\b/i.test(scanned.trimmedCode)) {
      continue;
    }

    const keywordStart = scanned.codeText.search(/\S/);
    if (keywordStart < 0) {
      continue;
    }

    const parsed = parseNamedBlock(
      scanned.nonCommentText,
      lineIndex,
      keywordStart,
      keywordStart + 3,
      "",
    );
    if (parsed.name.length > 0) {
      names.add(parsed.name.toLowerCase());
    }
  }

  return names;
}

/**
 * Validates a user-provided subroutine name against emptiness, forbidden quote/newline
 * characters, and existing subroutine names in the document (case-insensitive).
 */
export function validateSubroutineName(
  rawName: string | undefined,
  existingNames: ReadonlySet<string>,
): string | undefined {
  const trimmed = (rawName ?? "").trim();
  if (trimmed.length === 0) {
    return "Subroutine name cannot be empty.";
  }

  if (/['"\r\n]/.test(trimmed)) {
    return "Subroutine name cannot contain quotes or line breaks.";
  }

  if (existingNames.has(trimmed.toLowerCase())) {
    return `Subroutine '${trimmed}' already exists in this document.`;
  }

  return undefined;
}

/**
 * Builds a single atomic `WorkspaceEdit` that replaces `range` with `Do '<subName>'`
 * (preserving leading indentation) and appends `Sub '<subName>' ... EndSub` at the
 * end of the document.
 */
export function buildExtractSubroutineEdit(
  document: vscode.TextDocument,
  range: vscode.Range,
  subName: string,
  indentUnit = "    ",
): vscode.WorkspaceEdit {
  const eol = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
  const rawSelected = document.getText(range);
  const startLineText = document.lineAt(range.start.line).text;
  const beforeStart = startLineText.slice(0, range.start.character);
  const endsAtLineStart =
    range.end.line > range.start.line && range.end.character === 0;

  const rawLines = rawSelected.split(/\r?\n/);
  if (endsAtLineStart && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  // Reconstruct leading whitespace for the first line when the selection started
  // after leading indentation on the start line.
  const bodyLines = rawLines.slice();
  if (bodyLines.length > 0 && beforeStart.length > 0 && beforeStart.trim().length === 0) {
    bodyLines[0] = beforeStart + bodyLines[0];
  }

  // Trim leading and trailing blank lines in the extracted subroutine body.
  while (bodyLines.length > 0 && bodyLines[0].trim().length === 0) {
    bodyLines.shift();
  }
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim().length === 0) {
    bodyLines.pop();
  }

  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of bodyLines) {
    if (line.trim().length === 0) continue;
    const indentMatch = /^[ \t]*/.exec(line);
    const indentLen = indentMatch ? indentMatch[0].length : 0;
    if (indentLen < minIndent) {
      minIndent = indentLen;
    }
  }
  if (!Number.isFinite(minIndent)) {
    minIndent = 0;
  }

  const formattedBody = bodyLines
    .map((line) => {
      if (line.trim().length === 0) {
        return "";
      }
      return indentUnit + line.slice(minIndent);
    })
    .join(eol);

  // Determine leading indentation to keep in front of `Do '<subName>'`.
  let callPrefix = "";
  if (beforeStart.trim().length === 0) {
    const firstNonEmptyRawLine = rawLines.find((line) => line.trim().length > 0);
    if (firstNonEmptyRawLine !== undefined) {
      if (rawLines[0].trim().length > 0) {
        callPrefix = /^[ \t]*/.exec(rawLines[0])?.[0] ?? "";
      } else {
        callPrefix = /^[ \t]*/.exec(firstNonEmptyRawLine)?.[0] ?? "";
      }
    }
  }

  const callReplacement = `${callPrefix}Do '${subName}'${endsAtLineStart ? eol : ""}`;
  const subBlock = `Sub '${subName}'${eol}${formattedBody}${eol}EndSub${eol}`;

  const lastLine = document.lineAt(document.lineCount - 1);
  const eofPos = lastLine.range.end;
  const edit = new vscode.WorkspaceEdit();

  if (range.end.isEqual(eofPos)) {
    const separator = callReplacement.endsWith(eol) ? eol : `${eol}${eol}`;
    edit.replace(document.uri, range, `${callReplacement}${separator}${subBlock}`);
    return edit;
  }

  const fullText = document.getText();
  let appendPrefix: string;
  if (fullText.endsWith(`${eol}${eol}`) || fullText.endsWith("\n\n")) {
    appendPrefix = "";
  } else if (fullText.endsWith(eol) || fullText.endsWith("\n")) {
    appendPrefix = eol;
  } else {
    appendPrefix = `${eol}${eol}`;
  }

  edit.replace(document.uri, range, callReplacement);
  edit.insert(document.uri, eofPos, `${appendPrefix}${subBlock}`);
  return edit;
}
