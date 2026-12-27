import * as vscode from "vscode";
import { GxFileSystemProvider } from "./gxFileSystem";
import { isPrimitiveGxType } from "./gxMemberResolver";
import { createGxScannerState, scanGxLine } from "./utils/GxBlockScanner";
import { GxUriParser } from "./utils/GxUriParser";
import { isVariableToken, stripVariablePrefix } from "./utils/GxVariableToken";
import { Logger } from "./utils/Logger";
import { unwrapMcpResponsePayload } from "./utils/McpResponseEnvelope";

export const DEFAULT_TYPE_DEFINITION_KINDS: readonly string[] = [
  "SDT",
  "StructuredDataType",
  "Transaction",
  "Domain",
  "ExternalObject",
  "Attribute",
];

const DOMAIN_PREFERRED_KINDS: readonly string[] = [
  "Domain",
  "SDT",
  "StructuredDataType",
  "Transaction",
  "ExternalObject",
  "Attribute",
];

const ATTRIBUTE_PREFERRED_KINDS: readonly string[] = [
  "Attribute",
  "Domain",
  "SDT",
  "StructuredDataType",
  "Transaction",
  "ExternalObject",
];

const TYPE_DEFINING_OBJECT_KINDS = new Set(
  DEFAULT_TYPE_DEFINITION_KINDS.map((k) => k.toLowerCase()),
);

const GX_KEYWORDS = new Set([
  "and",
  "by",
  "call",
  "case",
  "commit",
  "defined",
  "delete",
  "do",
  "each",
  "else",
  "elseif",
  "endcase",
  "enddo",
  "endevent",
  "endfor",
  "endif",
  "endnew",
  "endsub",
  "endwhile",
  "event",
  "exit",
  "false",
  "for",
  "if",
  "in",
  "inout",
  "link",
  "msg",
  "new",
  "none",
  "not",
  "null",
  "nullvalue",
  "or",
  "order",
  "otherwise",
  "out",
  "parm",
  "return",
  "rollback",
  "sub",
  "submit",
  "to",
  "true",
  "udp",
  "when",
  "where",
  "while",
]);

export interface VariableTypeCandidate {
  readonly typeName: string;
  readonly preferredKinds: readonly string[];
}

export interface GxVariableMetadata {
  name?: string;
  type?: string;
  basedOnDomain?: string;
  basedOnAttribute?: string;
  isCollection?: boolean;
}

/**
 * Strips `Collection(...)` wrappers, trailing `Collection` suffixes,
 * parenthesized dimensions, and dotted SDT level paths (such as `SdtOrder.Item`)
 * to obtain the root user-defined type name, or `undefined` when primitive/empty.
 */
export function normalizeTypeName(rawType: string): string | undefined {
  let candidate = rawType.trim();
  if (!candidate) return undefined;

  const collectionWrap = candidate.match(/^collection\s*\(([^)]+)\)$/i);
  if (collectionWrap) {
    candidate = collectionWrap[1].trim();
  }

  candidate = candidate.replace(/\s*collection$/i, "").trim();
  candidate = candidate.replace(/\(.*$/, "").trim();

  const dotIdx = candidate.indexOf(".");
  if (dotIdx !== -1) {
    candidate = candidate.slice(0, dotIdx).trim();
    candidate = candidate.replace(/\s*collection$/i, "").trim();
  }

  if (!candidate || isPrimitiveGxType(candidate)) {
    return undefined;
  }

  return candidate;
}

/**
 * Resolves a variable's target type name in priority order:
 * 1. `basedOnDomain`
 * 2. `basedOnAttribute`
 * 3. non-primitive `type` (with Collection / dotted SDT level stripping)
 */
export function resolveVariableTypeCandidate(
  variable: GxVariableMetadata | undefined,
): VariableTypeCandidate | undefined {
  if (!variable) return undefined;

  if (typeof variable.basedOnDomain === "string") {
    const domainName = variable.basedOnDomain.trim();
    if (domainName && !isPrimitiveGxType(domainName)) {
      return {
        typeName: domainName,
        preferredKinds: DOMAIN_PREFERRED_KINDS,
      };
    }
  }

  if (typeof variable.basedOnAttribute === "string") {
    const attrName = variable.basedOnAttribute.trim();
    if (attrName) {
      return {
        typeName: attrName,
        preferredKinds: ATTRIBUTE_PREFERRED_KINDS,
      };
    }
  }

  if (typeof variable.type === "string") {
    const rawType = variable.type.trim();
    const attrPrefixMatch = rawType.match(/^attribute\s*:\s*(.+)$/i);
    if (attrPrefixMatch) {
      const attrName = attrPrefixMatch[1].trim();
      if (attrName) {
        return {
          typeName: attrName,
          preferredKinds: ATTRIBUTE_PREFERRED_KINDS,
        };
      }
    }

    const normalized = normalizeTypeName(rawType);
    if (normalized) {
      return {
        typeName: normalized,
        preferredKinds: DEFAULT_TYPE_DEFINITION_KINDS,
      };
    }
  }

  return undefined;
}

/**
 * Picks the highest-priority exact-name type-defining KB object from a
 * `queryObjects` result list.
 */
export function selectBestTypeObject(
  results: readonly any[],
  typeName: string,
  preferredKinds: readonly string[] = DEFAULT_TYPE_DEFINITION_KINDS,
): { name: string; type: string } | undefined {
  const targetLower = typeName.toLowerCase();
  const exactTypeMatches = results.filter(
    (obj): obj is { name: string; type: string } =>
      Boolean(obj) &&
      typeof obj.name === "string" &&
      typeof obj.type === "string" &&
      obj.name.toLowerCase() === targetLower &&
      TYPE_DEFINING_OBJECT_KINDS.has(obj.type.toLowerCase()),
  );

  if (exactTypeMatches.length === 0) return undefined;

  for (const kind of preferredKinds) {
    const kindLower = kind.toLowerCase();
    const match = exactTypeMatches.find(
      (obj) => obj.type.toLowerCase() === kindLower,
    );
    if (match) return match;
  }

  return exactTypeMatches[0];
}

function isTokenInsideCode(
  document: vscode.TextDocument,
  position: vscode.Position,
  range: vscode.Range,
): { inCode: boolean; codeLine: string } {
  const state = createGxScannerState();
  let codeLine = "";
  for (let lineIdx = 0; lineIdx <= position.line; lineIdx++) {
    const scanned = scanGxLine(document.lineAt(lineIdx).text, lineIdx, state);
    if (lineIdx === position.line) {
      codeLine = scanned.codeText;
    }
  }

  const slice = codeLine.slice(range.start.character, range.end.character);
  return { inCode: slice.trim().length > 0, codeLine };
}

function isSubroutineTarget(codeLine: string, word: string): boolean {
  const match = codeLine.match(/\b(?:do|sub)\s+([a-zA-Z0-9_]+)\b/i);
  return Boolean(match && match[1].toLowerCase() === word.toLowerCase());
}

export class GxTypeDefinitionProvider implements vscode.TypeDefinitionProvider {
  private readonly _locationCache = new Map<
    string,
    { location: vscode.Location | undefined; expires: number }
  >();
  private readonly _variablesCache = new Map<
    string,
    { variables: GxVariableMetadata[]; expires: number }
  >();
  private readonly _cacheTtlMs: number;
  private readonly _now: () => number;

  constructor(
    private readonly provider: GxFileSystemProvider,
    cacheTtlMs = 30000,
    now: () => number = () => Date.now(),
  ) {
    this._cacheTtlMs = cacheTtlMs;
    this._now = now;
  }

  public clearCache(): void {
    this._locationCache.clear();
    this._variablesCache.clear();
  }

  async provideTypeDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location | undefined> {
    if (token?.isCancellationRequested) return undefined;

    const range = document.getWordRangeAtPosition(position);
    if (!range) return undefined;

    const { inCode, codeLine } = isTokenInsideCode(document, position, range);
    if (!inCode) return undefined;

    const word = document.getText(range);
    const isVar = isVariableToken(document, range, word);
    const symbolName = (isVar ? stripVariablePrefix(word) : word).trim();
    if (!symbolName || /^\d+$/.test(symbolName)) return undefined;

    if (!isVar) {
      if (GX_KEYWORDS.has(symbolName.toLowerCase())) return undefined;
      if (isSubroutineTarget(codeLine, symbolName)) return undefined;
    }

    const cacheKey = `${document.uri.toString()}:${isVar ? "&" : ""}${symbolName.toLowerCase()}`;
    const now = this._now();
    const cached = this._locationCache.get(cacheKey);
    if (cached && cached.expires > now) {
      return cached.location;
    }

    this.pruneExpiredCaches(now);

    try {
      const candidate = isVar
        ? await this.resolveVariableCandidate(document, symbolName, token)
        : await this.resolveAttributeDomainCandidate(symbolName, token);

      if (token?.isCancellationRequested) return undefined;

      if (!candidate) {
        this._locationCache.set(cacheKey, {
          location: undefined,
          expires: this._now() + this._cacheTtlMs,
        });
        return undefined;
      }

      const location = await this.resolveTypeLocation(candidate, token);
      if (token?.isCancellationRequested) return undefined;

      this._locationCache.set(cacheKey, {
        location,
        expires: this._now() + this._cacheTtlMs,
      });
      return location;
    } catch (e) {
      Logger.error(`[Nexus IDE] Type definition error: ${e}`);
      return undefined;
    }
  }

  private async resolveVariableCandidate(
    document: vscode.TextDocument,
    varName: string,
    token: vscode.CancellationToken,
  ): Promise<VariableTypeCandidate | undefined> {
    if (token?.isCancellationRequested) return undefined;

    const objName = GxUriParser.getObjectName(document.uri);
    const variables = await this.getCachedObjectVariables(objName, token);
    if (token?.isCancellationRequested || !variables) return undefined;

    const targetLower = varName.toLowerCase();
    const variable = variables.find(
      (v) => typeof v?.name === "string" && v.name.toLowerCase() === targetLower,
    );

    return resolveVariableTypeCandidate(variable);
  }

  private async getCachedObjectVariables(
    objName: string,
    token: vscode.CancellationToken,
  ): Promise<GxVariableMetadata[] | undefined> {
    const cacheKey = objName.toLowerCase();
    const now = this._now();
    const cached = this._variablesCache.get(cacheKey);
    if (cached && cached.expires > now) {
      return cached.variables;
    }

    if (token?.isCancellationRequested) return undefined;
    const rawVars = await this.provider.readObjectVariables(objName, 15000);
    if (token?.isCancellationRequested) return undefined;

    const variables = Array.isArray(rawVars) ? (rawVars as GxVariableMetadata[]) : [];
    this._variablesCache.set(cacheKey, {
      variables,
      expires: this._now() + this._cacheTtlMs,
    });
    return variables;
  }

  private async resolveAttributeDomainCandidate(
    attrName: string,
    token: vscode.CancellationToken,
  ): Promise<VariableTypeCandidate | undefined> {
    if (token?.isCancellationRequested) return undefined;

    const rawAttr = await this.provider.readAttributeMetadata(attrName, 15000);
    if (token?.isCancellationRequested) return undefined;

    const attrData = unwrapMcpResponsePayload(rawAttr);
    const domainName =
      typeof attrData?.domain === "string" ? attrData.domain.trim() : "";
    if (!domainName) return undefined;

    return {
      typeName: domainName,
      preferredKinds: DOMAIN_PREFERRED_KINDS,
    };
  }

  private async resolveTypeLocation(
    candidate: VariableTypeCandidate,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location | undefined> {
    if (token?.isCancellationRequested) return undefined;

    const rawResult = await this.provider.queryObjects(candidate.typeName, 10, 15000);
    if (token?.isCancellationRequested) return undefined;

    let results: any[] = [];
    if (Array.isArray(rawResult?.results)) {
      results = rawResult.results;
    } else {
      const unwrapped = unwrapMcpResponsePayload(rawResult);
      if (unwrapped && Array.isArray(unwrapped.results)) {
        results = unwrapped.results;
      }
    }

    const best = selectBestTypeObject(
      results,
      candidate.typeName,
      candidate.preferredKinds,
    );
    if (!best) return undefined;

    return new vscode.Location(
      GxUriParser.toEditorUri(best.type, best.name),
      new vscode.Position(0, 0),
    );
  }

  private pruneExpiredCaches(now: number): void {
    if (this._locationCache.size > 200) {
      for (const [key, entry] of this._locationCache) {
        if (entry.expires <= now) this._locationCache.delete(key);
      }
    }
    if (this._variablesCache.size > 50) {
      for (const [key, entry] of this._variablesCache) {
        if (entry.expires <= now) this._variablesCache.delete(key);
      }
    }
  }
}
