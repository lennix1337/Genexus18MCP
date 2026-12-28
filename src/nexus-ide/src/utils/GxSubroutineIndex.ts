import * as vscode from "vscode";
import { parseNamedBlock } from "../symbolProvider";
import {
  ScannedLine,
  createGxScannerState,
  scanGxLine,
} from "./GxBlockScanner";

const SUB_OPEN_REGEX = /^sub\b/i;
const DO_SUB_REGEX = /^do\b(?!\s+(?:case|while)\b)/i;
const MAX_CACHED_DOCUMENTS = 100;

export interface SubroutineDeclaration {
  readonly name: string;
  readonly normalizedName: string;
  readonly line: number;
  readonly selectionRange: vscode.Range;
  readonly location: vscode.Location;
}

export interface SubroutineCallSite {
  readonly name: string;
  readonly normalizedName: string;
  readonly line: number;
  readonly range: vscode.Range;
  readonly location: vscode.Location;
}

export interface SubroutineIndex {
  readonly uri: vscode.Uri;
  readonly version: number;
  readonly declarations: ReadonlyArray<SubroutineDeclaration>;
  readonly declarationsByName: ReadonlyMap<
    string,
    ReadonlyArray<SubroutineDeclaration>
  >;
  readonly callsByName: ReadonlyMap<string, ReadonlyArray<SubroutineCallSite>>;
  readonly allCalls: ReadonlyArray<SubroutineCallSite>;
}

export interface SubroutinePositionMatch {
  readonly kind: "declaration" | "call";
  readonly name: string;
  readonly normalizedName: string;
  readonly range: vscode.Range;
}

interface CacheEntry {
  readonly version: number;
  readonly index: SubroutineIndex;
}

const indexCache = new Map<string, CacheEntry>();

function getLeadingWhitespaceLength(text: string): number {
  let i = 0;
  while (i < text.length && /\s/.test(text[i])) {
    i += 1;
  }
  return i;
}

function parseSubroutineLine(
  scanned: ScannedLine,
  lineIndex: number,
): { kind: "declaration" | "call"; name: string; range: vscode.Range } | undefined {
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
        kind: "declaration",
        name: parsed.name,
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
        kind: "call",
        name: parsed.name,
        range: parsed.selectionRange,
      };
    }
  }

  return undefined;
}

function setCachedIndex(uriKey: string, version: number, index: SubroutineIndex): void {
  if (indexCache.has(uriKey)) {
    indexCache.delete(uriKey);
  } else if (indexCache.size >= MAX_CACHED_DOCUMENTS) {
    const oldestKey = indexCache.keys().next().value;
    if (oldestKey !== undefined) {
      indexCache.delete(oldestKey);
    }
  }
  indexCache.set(uriKey, { version, index });
}

/**
 * Scans a GeneXus document in a single pass and returns its local subroutine index,
 * cached per document URI and `document.version`.
 * Returns `undefined` if cancelled before scanning completes.
 */
export function getSubroutineIndex(
  document: vscode.TextDocument,
  token?: vscode.CancellationToken,
): SubroutineIndex | undefined {
  if (token?.isCancellationRequested) {
    return undefined;
  }

  const uriKey = document.uri.toString();
  const cached = indexCache.get(uriKey);
  if (cached && cached.version === document.version) {
    return cached.index;
  }

  const declarations: SubroutineDeclaration[] = [];
  const declarationsByName = new Map<string, SubroutineDeclaration[]>();
  const callsByName = new Map<string, SubroutineCallSite[]>();
  const allCalls: SubroutineCallSite[] = [];
  const scannerState = createGxScannerState();

  for (let lineIndex = 0; lineIndex < document.lineCount; lineIndex++) {
    if (token?.isCancellationRequested) {
      return undefined;
    }

    const lineText = document.lineAt(lineIndex).text;
    const scanned = scanGxLine(lineText, lineIndex, scannerState);
    const parsed = parseSubroutineLine(scanned, lineIndex);
    if (!parsed) {
      continue;
    }

    const normalizedName = parsed.name.toLowerCase();
    const location = new vscode.Location(document.uri, parsed.range);

    if (parsed.kind === "declaration") {
      const decl: SubroutineDeclaration = {
        name: parsed.name,
        normalizedName,
        line: lineIndex,
        selectionRange: parsed.range,
        location,
      };
      declarations.push(decl);
      const list = declarationsByName.get(normalizedName);
      if (list) {
        list.push(decl);
      } else {
        declarationsByName.set(normalizedName, [decl]);
      }
    } else {
      const call: SubroutineCallSite = {
        name: parsed.name,
        normalizedName,
        line: lineIndex,
        range: parsed.range,
        location,
      };
      allCalls.push(call);
      const list = callsByName.get(normalizedName);
      if (list) {
        list.push(call);
      } else {
        callsByName.set(normalizedName, [call]);
      }
    }
  }

  const index: SubroutineIndex = {
    uri: document.uri,
    version: document.version,
    declarations,
    declarationsByName,
    callsByName,
    allCalls,
  };

  setCachedIndex(uriKey, document.version, index);
  return index;
}

/**
 * Returns a previously cached subroutine index for a URI without scanning.
 * If `expectedVersion` is provided, only returns a match with that exact version.
 */
export function getCachedSubroutineIndex(
  uri: vscode.Uri,
  expectedVersion?: number,
): SubroutineIndex | undefined {
  const cached = indexCache.get(uri.toString());
  if (!cached) {
    return undefined;
  }
  if (expectedVersion !== undefined && cached.version !== expectedVersion) {
    return undefined;
  }
  return cached.index;
}

/**
 * Removes any cached subroutine index for the given document URI.
 */
export function invalidateSubroutineIndex(uri: vscode.Uri): void {
  indexCache.delete(uri.toString());
}

/**
 * Clears all cached subroutine indexes.
 */
export function clearSubroutineIndexCache(): void {
  indexCache.clear();
}

/**
 * Checks whether `position` falls inside a `Sub` declaration name or `Do` call name.
 */
export function findSubroutineAtPosition(
  index: SubroutineIndex,
  position: vscode.Position,
): SubroutinePositionMatch | undefined {
  for (const decl of index.declarations) {
    if (decl.line === position.line && decl.selectionRange.contains(position)) {
      return {
        kind: "declaration",
        name: decl.name,
        normalizedName: decl.normalizedName,
        range: decl.selectionRange,
      };
    }
  }

  for (const call of index.allCalls) {
    if (call.line === position.line && call.range.contains(position)) {
      return {
        kind: "call",
        name: call.name,
        normalizedName: call.normalizedName,
        range: call.range,
      };
    }
  }

  return undefined;
}

/**
 * Returns local `vscode.Location[]` references for a subroutine name in document order.
 */
export function getSubroutineReferences(
  index: SubroutineIndex,
  normalizedName: string,
  includeDeclaration: boolean,
): vscode.Location[] {
  const calls = index.callsByName.get(normalizedName) ?? [];
  if (!includeDeclaration) {
    return calls.map((call) => call.location);
  }

  const decls = index.declarationsByName.get(normalizedName) ?? [];
  const locations: vscode.Location[] = [
    ...decls.map((decl) => decl.location),
    ...calls.map((call) => call.location),
  ];

  locations.sort((a, b) => {
    const lineDiff = a.range.start.line - b.range.start.line;
    if (lineDiff !== 0) {
      return lineDiff;
    }
    return a.range.start.character - b.range.start.character;
  });

  return locations;
}
