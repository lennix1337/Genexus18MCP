import * as vscode from "vscode";
import { GxFileSystemProvider } from "./gxFileSystem";
import {
  classifyVariableType,
  getObjectVariables,
  getStructureFields,
  invalidateStructureCache,
} from "./gxMemberResolver";
import { typeMethods } from "./gxNativeFunctions";
import { resolveNativeSignature } from "./inlayHintsProvider";
import {
  GxCachedSymbol,
  GxCachedSymbolKind,
  GxParameterDirection,
} from "./managers/GxCacheManager";
import { parseNamedBlock } from "./symbolProvider";
import {
  ScannedLine,
  createGxScannerState,
  scanGxLine,
} from "./utils/GxBlockScanner";
import { GxUriParser } from "./utils/GxUriParser";
import { Logger } from "./utils/Logger";

export const GX_SEMANTIC_TOKEN_TYPES = [
  "parameter",
  "variable",
  "property",
  "method",
  "function",
  "class",
  "namespace",
  "enumMember",
  "attribute",
  "kbObject",
  "subroutine",
] as const;

export type GxSemanticTokenType = (typeof GX_SEMANTIC_TOKEN_TYPES)[number];

export const GX_SEMANTIC_TOKEN_MODIFIERS = [
  "declaration",
  "readonly",
  "defaultLibrary",
] as const;

export type GxSemanticTokenModifier =
  (typeof GX_SEMANTIC_TOKEN_MODIFIERS)[number];

export const GX_SEMANTIC_TOKENS_LEGEND = new vscode.SemanticTokensLegend(
  [...GX_SEMANTIC_TOKEN_TYPES],
  [...GX_SEMANTIC_TOKEN_MODIFIERS],
);

const MEMBER_CACHE_TTL_MS = 30_000;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const CATALOG_ERROR_BACKOFF_MS = 30_000;
const CATALOG_FETCH_TIMEOUT_MS = 5_000;
const MAX_CATALOG_FETCH_LIMIT = 500;
const MAX_VARIABLE_MEMBER_LOOKUPS = 16;
const MAX_STRUCTURE_RESOLUTION_CONCURRENCY = 4;
const DEFAULT_METADATA_WAIT_BUDGET_MS = 25;

const OBJECT_CALL_METHODS = new Set<string>([
  "call",
  "udp",
  "link",
  "popup",
  "submit",
]);

const GX_KEYWORDS = new Set<string>([
  "event",
  "endevent",
  "for",
  "each",
  "endfor",
  "where",
  "when",
  "defined",
  "by",
  "unique",
  "order",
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
  "sub",
  "endsub",
  "new",
  "duplicate",
  "endnew",
  "delete",
  "commit",
  "rollback",
  "call",
  "udp",
  "return",
  "exit",
  "print",
  "using",
  "in",
  "out",
  "inout",
  "parm",
  "and",
  "or",
  "not",
  "like",
  "default",
  "none",
  "null",
  "empty",
  "true",
  "false",
  "unknown",
  "numeric",
  "character",
  "varchar",
  "longvarchar",
  "date",
  "datetime",
  "boolean",
  "guid",
  "image",
  "blob",
  "audio",
  "video",
  "collection",
  "error",
  "msg",
  "noaccept",
  "ref",
  "prompt",
  "hidden",
  "color",
  "add",
  "subtract",
  "serial",
  "header",
  "footer",
  "eject",
  "noskip",
  "skip",
  "lineno",
  "pl",
  "mb",
  "mt",
  "to",
  "step",
  "blocking",
  "none",
]);

export interface RawSemanticToken {
  readonly line: number;
  readonly startChar: number;
  readonly length: number;
  readonly tokenType: GxSemanticTokenType;
  readonly modifiers: readonly GxSemanticTokenModifier[];
}

interface CachedMemberSets {
  readonly fields: ReadonlySet<string>;
  readonly methods: ReadonlySet<string>;
  readonly typeName?: string;
  readonly expiresAt: number;
}

interface MemberResolutionTask {
  readonly vars: Set<string>;
  readonly promise: Promise<void>;
  notifyOnPopulate: boolean;
}

interface ClaimedSpan {
  readonly start: number;
  readonly end: number;
}

interface ChainSegment {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly hasAmp: boolean;
}

export interface GxSemanticTokensProviderOptions {
  /**
   * Maximum time in milliseconds to wait for a cold background KB catalog
   * refresh before returning local-only tokens. Defaults to 25 ms.
   */
  metadataWaitBudgetMs?: number;
}

export function classifyKbObjectType(
  rawType: unknown,
): GxCachedSymbolKind | undefined {
  if (typeof rawType !== "string") {
    return undefined;
  }
  const normalized = rawType.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "attribute") {
    return "attribute";
  }
  if (normalized === "module" || normalized === "folder") {
    return normalized === "module" ? "namespace" : undefined;
  }
  if (
    normalized === "sdt" ||
    normalized === "structured data type" ||
    normalized === "structureddatatype" ||
    normalized === "domain" ||
    normalized === "externalobject" ||
    normalized === "external object" ||
    normalized === "businesscomponent" ||
    normalized === "business component"
  ) {
    return "class";
  }
  return "kbObject";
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
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function extractDocumentObjectName(uri: vscode.Uri): string | undefined {
  if (uri.scheme === "untitled") {
    return undefined;
  }
  const parsed = GxUriParser.parse(uri);
  if (parsed?.name) {
    return parsed.name;
  }
  const rawPath = uri.path || "";
  const lastSlash = rawPath.lastIndexOf("/");
  const baseName = lastSlash >= 0 ? rawPath.substring(lastSlash + 1) : rawPath;
  if (!baseName) {
    return undefined;
  }
  const withoutGx = baseName.replace(/\.gx$/i, "");
  const withoutType = withoutGx.replace(
    /\.(prc|trn|wp|sdp|dp|sdt|tab|dom|ext|gam|dso|api|kb|mnu)$/i,
    "",
  );
  return withoutType.trim() || undefined;
}

function expandQuotedRange(
  nonCommentText: string,
  range: vscode.Range,
): { start: number; end: number } {
  let start = range.start.character;
  let end = range.end.character;
  if (start > 0 && end < nonCommentText.length) {
    const before = nonCommentText[start - 1];
    const after = nonCommentText[end];
    if ((before === "'" || before === '"') && after === before) {
      start -= 1;
      end += 1;
    }
  }
  return { start, end };
}

function hasOpenParenAfter(text: string, index: number): boolean {
  let i = index;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) {
    i += 1;
  }
  return i < text.length && text[i] === "(";
}

function overlapsClaimed(
  claimed: readonly ClaimedSpan[] | undefined,
  start: number,
  end: number,
): boolean {
  if (!claimed || claimed.length === 0) {
    return false;
  }
  for (const span of claimed) {
    if (start < span.end && end > span.start) {
      return true;
    }
  }
  return false;
}

function parseParmDeclarations(scannedLines: readonly ScannedLine[]): {
  directions: Map<string, GxParameterDirection | undefined>;
  declarationSites: Set<string>;
} {
  const directions = new Map<string, GxParameterDirection | undefined>();
  const declarationSites = new Set<string>();

  let inParm = false;
  let parenDepth = 0;

  for (let lineIndex = 0; lineIndex < scannedLines.length; lineIndex++) {
    const code = scannedLines[lineIndex].codeText;
    let i = 0;

    while (i < code.length) {
      if (!inParm) {
        if (
          (code[i] === "p" || code[i] === "P") &&
          (i === 0 || !isIdentPart(code[i - 1])) &&
          /^parm\b/i.test(code.slice(i))
        ) {
          let j = i + 4;
          while (j < code.length && (code[j] === " " || code[j] === "\t")) {
            j += 1;
          }
          if (j < code.length && code[j] === "(") {
            inParm = true;
            parenDepth = 1;
            i = j + 1;
            continue;
          }
        }
        i += 1;
        continue;
      }

      const ch = code[i];
      if (ch === "(") {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ")") {
        parenDepth -= 1;
        if (parenDepth <= 0) {
          inParm = false;
          parenDepth = 0;
        }
        i += 1;
        continue;
      }

      if (parenDepth === 1) {
        const dirMatch = /^(in|out|inout)\s*:\s*(&[A-Za-z_][A-Za-z0-9_]*)/i.exec(
          code.slice(i),
        );
        if (dirMatch && (i === 0 || !isIdentPart(code[i - 1]))) {
          const dir = dirMatch[1].toLowerCase() as GxParameterDirection;
          const fullVar = dirMatch[2];
          const varOffsetInMatch = dirMatch[0].lastIndexOf(fullVar);
          const varStart = i + varOffsetInMatch;
          const varNameLower = fullVar.slice(1).toLowerCase();
          directions.set(varNameLower, dir);
          declarationSites.add(`${lineIndex}:${varStart}`);
          i += dirMatch[0].length;
          continue;
        }

        if (ch === "&" && i + 1 < code.length && isIdentStart(code[i + 1])) {
          const varStart = i;
          let j = i + 2;
          while (j < code.length && isIdentPart(code[j])) {
            j += 1;
          }
          const varNameLower = code.slice(varStart + 1, j).toLowerCase();
          if (!directions.has(varNameLower)) {
            directions.set(varNameLower, undefined);
          }
          declarationSites.add(`${lineIndex}:${varStart}`);
          i = j;
          continue;
        }
      }

      i += 1;
    }
  }

  return { directions, declarationSites };
}

function collectDotAccessedVariables(
  scannedLines: readonly ScannedLine[],
  startLine: number,
  endLine: number,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const regex = /&([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*[A-Za-z_][A-Za-z0-9_]*/g;

  for (let lineIndex = startLine; lineIndex <= endLine; lineIndex++) {
    const code = scannedLines[lineIndex].codeText;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(code)) !== null) {
      const varName = match[1];
      const lower = varName.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        ordered.push(varName);
        if (ordered.length >= MAX_VARIABLE_MEMBER_LOOKUPS) {
          return ordered;
        }
      }
    }
  }

  return ordered;
}

function raceWithCancellationAndBudget<T>(
  promise: Promise<T>,
  token: vscode.CancellationToken,
  budgetMs?: number,
): Promise<T | undefined> {
  if (token.isCancellationRequested) {
    return Promise.resolve(undefined);
  }
  return new Promise<T | undefined>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      sub.dispose();
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve(value);
    };

    const sub = token.onCancellationRequested(() => finish(undefined));
    if (budgetMs !== undefined && budgetMs >= 0) {
      timer = setTimeout(() => finish(undefined), budgetMs);
    }

    promise.then(
      (val) => finish(token.isCancellationRequested ? undefined : val),
      () => finish(undefined),
    );
  });
}

export class GxSemanticTokensProvider
  implements
    vscode.DocumentSemanticTokensProvider,
    vscode.DocumentRangeSemanticTokensProvider,
    vscode.Disposable
{
  private readonly _onDidChangeSemanticTokens = new vscode.EventEmitter<void>();
  public readonly onDidChangeSemanticTokens: vscode.Event<void> =
    this._onDidChangeSemanticTokens.event;

  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _varCache = new Map<string, any[]>();
  private readonly _memberCache = new Map<string, CachedMemberSets>();
  private readonly _memberResolutionTasks = new Map<string, MemberResolutionTask>();
  private readonly _objectInvalidationGen = new Map<string, number>();
  private readonly _metadataWaitBudgetMs: number;

  private _mirrorHydrated = false;
  private _catalogExpiresAt = 0;
  private _catalogRefreshPromise: Promise<void> | undefined;
  private _invalidationGen = 0;
  private _globalInvalidationGen = 0;
  private _disposed = false;

  constructor(
    private readonly provider: GxFileSystemProvider,
    options?: GxSemanticTokensProviderOptions,
  ) {
    this._metadataWaitBudgetMs =
      options?.metadataWaitBudgetMs ?? DEFAULT_METADATA_WAIT_BUDGET_MS;

    this._disposables.push(
      this.provider.cache.onDidInvalidateSignatures((objectName) => {
        this._invalidateLocalCachesAndNotify(objectName);
      }),
      this.provider.cache.onDidInvalidateSymbols((objectName) => {
        this._invalidateLocalCachesAndNotify(objectName);
      }),
    );
  }

  private _invalidateLocalCachesAndNotify(objectName?: string): void {
    const normalized = objectName?.trim().toLowerCase();
    const nextGen = ++this._invalidationGen;

    if (normalized) {
      this._objectInvalidationGen.set(normalized, nextGen);

      for (const key of Array.from(this._varCache.keys())) {
        if (key.trim().toLowerCase() === normalized) {
          this._varCache.delete(key);
        }
      }

      const memberPrefix = `${normalized}::`;
      for (const [key, entry] of Array.from(this._memberCache.entries())) {
        if (key.startsWith(memberPrefix) || entry.typeName === normalized) {
          this._memberCache.delete(key);
        }
      }

      this._memberResolutionTasks.delete(normalized);
      invalidateStructureCache(normalized, this.provider);
    } else {
      this._globalInvalidationGen = nextGen;
      this._objectInvalidationGen.clear();
      this._varCache.clear();
      this._memberCache.clear();
      this._memberResolutionTasks.clear();
      invalidateStructureCache(undefined, this.provider);
      this._mirrorHydrated = false;
      this._catalogExpiresAt = 0;
    }

    if (!this._disposed) {
      this._onDidChangeSemanticTokens.fire();
    }
  }

  public refresh(): void {
    this._invalidateLocalCachesAndNotify();
  }

  public dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    for (const d of this._disposables) {
      d.dispose();
    }
    this._disposables.length = 0;
    this._varCache.clear();
    this._memberCache.clear();
    this._memberResolutionTasks.clear();
    this._objectInvalidationGen.clear();
    this._onDidChangeSemanticTokens.dispose();
  }

  public async provideDocumentSemanticTokens(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
  ): Promise<vscode.SemanticTokens | undefined> {
    if (token.isCancellationRequested || document.lineCount === 0) {
      return new vscode.SemanticTokensBuilder(GX_SEMANTIC_TOKENS_LEGEND).build();
    }
    return this._tokenizeLines(document, 0, document.lineCount - 1, undefined, token);
  }

  public async provideDocumentRangeSemanticTokens(
    document: vscode.TextDocument,
    range: vscode.Range,
    token: vscode.CancellationToken,
  ): Promise<vscode.SemanticTokens | undefined> {
    if (token.isCancellationRequested || document.lineCount === 0) {
      return new vscode.SemanticTokensBuilder(GX_SEMANTIC_TOKENS_LEGEND).build();
    }
    const startLine = Math.max(0, Math.min(range.start.line, document.lineCount - 1));
    const endLine = Math.max(
      startLine,
      Math.min(range.end.line, document.lineCount - 1),
    );
    return this._tokenizeLines(document, startLine, endLine, range, token);
  }

  private _hydrateFromMirrorIndex(): void {
    if (this._mirrorHydrated) {
      return;
    }
    this._mirrorHydrated = true;
    try {
      const snapshot = GxUriParser.getMirrorIndexSnapshot();
      if (!snapshot || snapshot.length === 0) {
        return;
      }
      const symbols: GxCachedSymbol[] = [];
      for (const entry of snapshot) {
        const kind = classifyKbObjectType(entry.type);
        if (kind && entry.name) {
          symbols.push({
            name: entry.name,
            kind,
            objectType: entry.type,
          });
        }
      }
      if (symbols.length > 0) {
        this.provider.cache.setSymbols(symbols);
      }
    } catch (e) {
      Logger.debug(`[GxSemanticTokens] Mirror index hydration skipped: ${e}`);
    }
  }

  private _ensureCatalogRefreshStarted(): Promise<void> | undefined {
    const now = Date.now();
    if (now < this._catalogExpiresAt) {
      return undefined;
    }
    if (this._catalogRefreshPromise) {
      return this._catalogRefreshPromise;
    }

    const runRefresh = async (): Promise<void> => {
      try {
        const [attrResult, objResult] = await Promise.allSettled([
          this.provider.listObjects(
            { typeFilter: "Attribute", limit: MAX_CATALOG_FETCH_LIMIT },
            CATALOG_FETCH_TIMEOUT_MS,
          ),
          this.provider.listObjects(
            { limit: MAX_CATALOG_FETCH_LIMIT },
            CATALOG_FETCH_TIMEOUT_MS,
          ),
        ]);

        const collected: GxCachedSymbol[] = [];
        let anySucceeded = false;

        if (attrResult.status === "fulfilled" && Array.isArray(attrResult.value)) {
          anySucceeded = true;
          for (const entry of attrResult.value) {
            if (entry && typeof entry.name === "string" && entry.name.trim()) {
              collected.push({
                name: entry.name.trim(),
                kind: "attribute",
                objectType: "Attribute",
              });
            }
          }
        }

        if (objResult.status === "fulfilled" && Array.isArray(objResult.value)) {
          anySucceeded = true;
          for (const entry of objResult.value) {
            if (!entry || typeof entry.name !== "string" || !entry.name.trim()) {
              continue;
            }
            const kind = classifyKbObjectType(entry.type);
            if (!kind) {
              continue;
            }
            collected.push({
              name: entry.name.trim(),
              kind,
              objectType: typeof entry.type === "string" ? entry.type : undefined,
            });
          }
        }

        const settledNow = Date.now();
        if (anySucceeded) {
          this._catalogExpiresAt = settledNow + CATALOG_TTL_MS;
          if (collected.length > 0) {
            this.provider.cache.setSymbols(collected, settledNow);
            if (!this._disposed) {
              this._onDidChangeSemanticTokens.fire();
            }
          }
        } else {
          this._catalogExpiresAt = settledNow + CATALOG_ERROR_BACKOFF_MS;
        }
      } catch (e) {
        Logger.debug(`[GxSemanticTokens] Background catalog refresh failed: ${e}`);
        this._catalogExpiresAt = Date.now() + CATALOG_ERROR_BACKOFF_MS;
      }
    };

    const refreshPromise = runRefresh().finally(() => {
      if (this._catalogRefreshPromise === refreshPromise) {
        this._catalogRefreshPromise = undefined;
      }
    });

    this._catalogRefreshPromise = refreshPromise;
    return refreshPromise;
  }

  private _isInvalidatedSince(
    startGen: number,
    normalizedObjName: string,
    normalizedTypeName?: string,
  ): boolean {
    if (this._disposed || this._globalInvalidationGen > startGen) {
      return true;
    }
    if ((this._objectInvalidationGen.get(normalizedObjName) ?? 0) > startGen) {
      return true;
    }
    if (
      normalizedTypeName &&
      (this._objectInvalidationGen.get(normalizedTypeName) ?? 0) > startGen
    ) {
      return true;
    }
    return false;
  }

  private _ensureMemberResolutionStarted(
    objName: string,
    varNames: readonly string[],
  ): MemberResolutionTask | undefined {
    if (varNames.length === 0 || this._disposed) {
      return undefined;
    }

    const normalizedObjName = objName.trim().toLowerCase();
    if (!normalizedObjName) {
      return undefined;
    }

    const now = Date.now();
    const uncached: string[] = [];
    for (const varName of varNames) {
      const key = `${normalizedObjName}::${varName.toLowerCase()}`;
      const cached = this._memberCache.get(key);
      if (!cached || now >= cached.expiresAt) {
        uncached.push(varName);
      }
    }

    if (uncached.length === 0) {
      return undefined;
    }

    const existing = this._memberResolutionTasks.get(normalizedObjName);
    const missingFromExisting = existing
      ? uncached.filter((v) => !existing.vars.has(v.toLowerCase()))
      : uncached;

    if (existing && missingFromExisting.length === 0) {
      return existing;
    }

    const startGen = this._invalidationGen;
    const trackedVars = new Set<string>(existing ? existing.vars : []);
    for (const v of missingFromExisting) {
      trackedVars.add(v.toLowerCase());
    }

    const task: MemberResolutionTask = {
      vars: trackedVars,
      notifyOnPopulate: existing?.notifyOnPopulate ?? false,
      promise: Promise.resolve(),
    };

    const runResolution = async (): Promise<void> => {
      let populatedAny = false;
      try {
        const vars = await getObjectVariables(this.provider, objName, this._varCache);
        if (
          !vars ||
          vars.length === 0 ||
          this._isInvalidatedSince(startGen, normalizedObjName)
        ) {
          return;
        }

        const varByLower = new Map<string, any>();
        for (const variable of vars) {
          if (variable && typeof variable.name === "string") {
            varByLower.set(variable.name.toLowerCase(), variable);
          }
        }

        const structureGroups = new Map<
          string,
          { rawType: string; varNames: string[] }
        >();

        for (const varName of missingFromExisting) {
          const variable = varByLower.get(varName.toLowerCase());
          if (!variable) {
            continue;
          }
          const typeInfo = classifyVariableType(variable.type);
          if (!typeInfo) {
            continue;
          }

          if (!typeInfo.isStructureType) {
            const allMethods =
              typeMethods[typeInfo.resolvedType] || typeMethods["Character"];
            const methods = new Set<string>(
              allMethods.map((m) => m.name.toLowerCase()),
            );
            const key = `${normalizedObjName}::${varName.toLowerCase()}`;
            this._memberCache.set(key, {
              fields: new Set<string>(),
              methods,
              expiresAt: Date.now() + MEMBER_CACHE_TTL_MS,
            });
            populatedAny = true;
            continue;
          }

          const normalizedType = typeInfo.resolvedType.trim().toLowerCase();
          let group = structureGroups.get(normalizedType);
          if (!group) {
            group = { rawType: typeInfo.resolvedType, varNames: [] };
            structureGroups.set(normalizedType, group);
          }
          group.varNames.push(varName);
        }

        const groups = Array.from(structureGroups.entries());
        if (groups.length > 0) {
          let nextIndex = 0;
          const workerCount = Math.min(
            MAX_STRUCTURE_RESOLUTION_CONCURRENCY,
            groups.length,
          );

          const workers = Array.from({ length: workerCount }, async () => {
            while (nextIndex < groups.length) {
              if (this._isInvalidatedSince(startGen, normalizedObjName)) {
                return;
              }
              const currentIndex = nextIndex++;
              const [normalizedType, group] = groups[currentIndex];
              try {
                const { fields: resolvedFields, ok } = await getStructureFields(
                  this.provider,
                  group.rawType,
                );
                if (
                  !ok ||
                  this._isInvalidatedSince(
                    startGen,
                    normalizedObjName,
                    normalizedType,
                  )
                ) {
                  continue;
                }

                const fields = new Set<string>(
                  resolvedFields.map((f) => f.name.toLowerCase()),
                );
                const allMethods =
                  typeMethods[group.rawType] || typeMethods["Character"];
                const methods = new Set<string>(
                  allMethods.map((m) => m.name.toLowerCase()),
                );
                const expiresAt = Date.now() + MEMBER_CACHE_TTL_MS;

                for (const varName of group.varNames) {
                  const key = `${normalizedObjName}::${varName.toLowerCase()}`;
                  this._memberCache.set(key, {
                    fields,
                    methods,
                    typeName: normalizedType,
                    expiresAt,
                  });
                }
                populatedAny = true;
              } catch (e) {
                Logger.debug(
                  `[GxSemanticTokens] Member lookup failed for ${objName} (${group.rawType}): ${e}`,
                );
              }
            }
          });

          await Promise.all(workers);
        }
      } catch (e) {
        Logger.debug(
          `[GxSemanticTokens] Member resolution failed for ${objName}: ${e}`,
        );
      } finally {
        if (
          populatedAny &&
          task.notifyOnPopulate &&
          !this._isInvalidatedSince(startGen, normalizedObjName)
        ) {
          this._onDidChangeSemanticTokens.fire();
        }
      }
    };

    const resolutionPromise = existing
      ? Promise.all([existing.promise, runResolution()]).then(() => undefined)
      : runResolution();

    const trackedPromise = resolutionPromise.finally(() => {
      if (this._memberResolutionTasks.get(normalizedObjName) === task) {
        this._memberResolutionTasks.delete(normalizedObjName);
      }
    });

    (task as { promise: Promise<void> }).promise = trackedPromise;
    this._memberResolutionTasks.set(normalizedObjName, task);
    return task;
  }

  private _lookupCachedMemberSets(
    objName: string | undefined,
    varName: string,
  ): CachedMemberSets | undefined {
    if (!objName) {
      return undefined;
    }
    const key = `${objName.toLowerCase()}::${varName.toLowerCase()}`;
    const entry = this._memberCache.get(key);
    if (!entry) {
      return undefined;
    }
    if (Date.now() >= entry.expiresAt) {
      this._memberCache.delete(key);
      return undefined;
    }
    return entry;
  }

  private _lookupKbSymbol(name: string): GxCachedSymbol | undefined {
    const lookup = this.provider.cache.getSymbol(name);
    if (lookup.hit && lookup.value) {
      return lookup.value;
    }
    return undefined;
  }

  private async _tokenizeLines(
    document: vscode.TextDocument,
    startLine: number,
    endLine: number,
    clipRange: vscode.Range | undefined,
    token: vscode.CancellationToken,
  ): Promise<vscode.SemanticTokens | undefined> {
    // 1. Scan lines 0..endLine once so block comments and parm(...) declarations are accurate.
    const scannerState = createGxScannerState();
    const scannedLines: ScannedLine[] = new Array(endLine + 1);
    for (let lineIndex = 0; lineIndex <= endLine; lineIndex++) {
      if (token.isCancellationRequested) {
        return undefined;
      }
      scannedLines[lineIndex] = scanGxLine(
        document.lineAt(lineIndex).text,
        lineIndex,
        scannerState,
      );
    }

    // 2. Hydrate from local mirror index and trigger bounded async KB catalog refresh.
    this._hydrateFromMirrorIndex();
    const metadataBudgetDeadline =
      this._metadataWaitBudgetMs > 0
        ? Date.now() + this._metadataWaitBudgetMs
        : 0;
    const pendingCatalog = this._ensureCatalogRefreshStarted();
    if (pendingCatalog && this._metadataWaitBudgetMs > 0) {
      await raceWithCancellationAndBudget(
        pendingCatalog,
        token,
        this._metadataWaitBudgetMs,
      );
      if (token.isCancellationRequested) {
        return undefined;
      }
    }

    // 3. Parse parm(...) parameter declarations across scanned lines.
    const { directions: paramDirections, declarationSites: parmDeclSites } =
      parseParmDeclarations(scannedLines);

    // 4. Resolve member metadata for &var.member expressions within the metadata wait budget.
    const objName = extractDocumentObjectName(document.uri);
    if (objName) {
      const dotVars = collectDotAccessedVariables(scannedLines, startLine, endLine);
      if (dotVars.length > 0) {
        const pendingMembers = this._ensureMemberResolutionStarted(objName, dotVars);
        if (pendingMembers) {
          const remainingBudgetMs =
            this._metadataWaitBudgetMs > 0
              ? Math.max(0, metadataBudgetDeadline - Date.now())
              : 0;
          if (remainingBudgetMs > 0) {
            const completed = await raceWithCancellationAndBudget(
              pendingMembers.promise.then(() => true),
              token,
              remainingBudgetMs,
            );
            if (token.isCancellationRequested) {
              return undefined;
            }
            if (!completed) {
              pendingMembers.notifyOnPopulate = true;
            }
          } else {
            pendingMembers.notifyOnPopulate = true;
          }
        }
      }
    }

    // 5. Collect raw semantic tokens across [startLine..endLine].
    const rawTokens: RawSemanticToken[] = [];
    const claimedByLine = new Map<number, ClaimedSpan[]>();

    const claimSpan = (line: number, start: number, end: number): void => {
      let list = claimedByLine.get(line);
      if (!list) {
        list = [];
        claimedByLine.set(line, list);
      }
      list.push({ start, end });
    };

    const pushToken = (
      line: number,
      startChar: number,
      length: number,
      tokenType: GxSemanticTokenType,
      modifiers: readonly GxSemanticTokenModifier[] = [],
    ): void => {
      if (length <= 0 || startChar < 0) {
        return;
      }
      if (clipRange) {
        if (line < clipRange.start.line || line > clipRange.end.line) {
          return;
        }
        if (
          line === clipRange.start.line &&
          startChar + length <= clipRange.start.character
        ) {
          return;
        }
        if (
          line === clipRange.end.line &&
          startChar >= clipRange.end.character
        ) {
          return;
        }
      }
      rawTokens.push({ line, startChar, length, tokenType, modifiers });
    };

    for (let lineIndex = startLine; lineIndex <= endLine; lineIndex++) {
      if (token.isCancellationRequested) {
        return undefined;
      }

      const scanned = scannedLines[lineIndex];
      const { codeText, nonCommentText, trimmedCode } = scanned;

      if (trimmedCode.length === 0) {
        continue;
      }

      // 5a. Sub / Event declarations via parseNamedBlock from symbolProvider.ts
      const leadingWs = codeText.length - codeText.trimStart().length;
      const trimmedStart = codeText.slice(leadingWs);
      const subMatch = /^sub\b/i.exec(trimmedStart);
      if (subMatch) {
        const keywordStart = leadingWs;
        const keywordEnd = leadingWs + subMatch[0].length;
        const parsed = parseNamedBlock(
          nonCommentText,
          lineIndex,
          keywordStart,
          keywordEnd,
          "Sub",
        );
        if (
          parsed.selectionRange.start.character !== keywordStart ||
          parsed.selectionRange.end.character !== keywordEnd
        ) {
          const span = expandQuotedRange(nonCommentText, parsed.selectionRange);
          pushToken(lineIndex, span.start, span.end - span.start, "subroutine", [
            "declaration",
          ]);
          claimSpan(lineIndex, span.start, span.end);
        }
      } else {
        const eventMatch = /^event\b/i.exec(trimmedStart);
        if (eventMatch) {
          const keywordStart = leadingWs;
          const keywordEnd = leadingWs + eventMatch[0].length;
          const parsed = parseNamedBlock(
            nonCommentText,
            lineIndex,
            keywordStart,
            keywordEnd,
            "Event",
          );
          if (
            parsed.selectionRange.start.character !== keywordStart ||
            parsed.selectionRange.end.character !== keywordEnd
          ) {
            if (parsed.name.startsWith("&") && parsed.name.includes(".")) {
              // e.g. Event &Btn.Click -> emit &Btn (variable/parameter) and Click (method.declaration)
              const dotIdx = nonCommentText.indexOf(
                ".",
                parsed.selectionRange.start.character,
              );
              if (dotIdx > parsed.selectionRange.start.character) {
                const methodStart = dotIdx + 1;
                const methodEnd = parsed.selectionRange.end.character;
                if (methodEnd > methodStart) {
                  pushToken(
                    lineIndex,
                    methodStart,
                    methodEnd - methodStart,
                    "method",
                    ["declaration"],
                  );
                  claimSpan(lineIndex, methodStart, methodEnd);
                }
              }
            } else {
              const span = expandQuotedRange(nonCommentText, parsed.selectionRange);
              pushToken(lineIndex, span.start, span.end - span.start, "method", [
                "declaration",
              ]);
              claimSpan(lineIndex, span.start, span.end);
            }
          }
        }
      }

      // 5b. Subroutine invocations: Do 'LoadData', Do "LoadData", or Do LoadData (excluding Do Case / Do While)
      const doRegex = /\bdo\b/gi;
      let doMatch: RegExpExecArray | null;
      while ((doMatch = doRegex.exec(codeText)) !== null) {
        const doStart = doMatch.index;
        if (
          doStart > 0 &&
          (codeText[doStart - 1] === "." || codeText[doStart - 1] === "&")
        ) {
          continue;
        }
        let cursor = doStart + doMatch[0].length;
        while (
          cursor < nonCommentText.length &&
          (nonCommentText[cursor] === " " || nonCommentText[cursor] === "\t")
        ) {
          cursor += 1;
        }
        if (cursor >= nonCommentText.length) {
          continue;
        }
        const nextCh = nonCommentText[cursor];
        if (nextCh === "'" || nextCh === '"') {
          const quote = nextCh;
          const literalStart = cursor;
          cursor += 1;
          while (cursor < nonCommentText.length) {
            if (
              nonCommentText[cursor] === "\\" &&
              cursor + 1 < nonCommentText.length
            ) {
              cursor += 2;
              continue;
            }
            if (nonCommentText[cursor] === quote) {
              cursor += 1;
              break;
            }
            cursor += 1;
          }
          if (cursor > literalStart + 2) {
            pushToken(
              lineIndex,
              literalStart,
              cursor - literalStart,
              "subroutine",
            );
            claimSpan(lineIndex, literalStart, cursor);
          }
        } else if (isIdentStart(nextCh)) {
          const identStart = cursor;
          cursor += 1;
          while (cursor < nonCommentText.length && isIdentPart(nonCommentText[cursor])) {
            cursor += 1;
          }
          const ident = nonCommentText.slice(identStart, cursor);
          const lower = ident.toLowerCase();
          if (lower !== "case" && lower !== "while") {
            pushToken(lineIndex, identStart, ident.length, "subroutine");
            claimSpan(lineIndex, identStart, cursor);
          }
        }
      }

      // 5c. Variables, parameters, member accesses, built-in functions, KB attributes, and KB objects
      const claimed = claimedByLine.get(lineIndex);
      let i = 0;
      while (i < codeText.length) {
        const ch = codeText[i];

        const startsVar =
          ch === "&" && i + 1 < codeText.length && isIdentStart(codeText[i + 1]);
        const startsIdent = !startsVar && isIdentStart(ch);

        if (!startsVar && !startsIdent) {
          i += 1;
          continue;
        }

        // Parse a full dotted chain: &Var.Field.Method or Module.Object.Call or CustomerId
        const segments: ChainSegment[] = [];
        let cursor = i;
        while (cursor < codeText.length) {
          const segHasAmp =
            segments.length === 0 &&
            codeText[cursor] === "&" &&
            cursor + 1 < codeText.length &&
            isIdentStart(codeText[cursor + 1]);
          if (!segHasAmp && !isIdentStart(codeText[cursor])) {
            break;
          }
          const segStart = cursor;
          if (segHasAmp) {
            cursor += 1;
          }
          cursor += 1;
          while (cursor < codeText.length && isIdentPart(codeText[cursor])) {
            cursor += 1;
          }
          segments.push({
            text: codeText.slice(segStart, cursor),
            start: segStart,
            end: cursor,
            hasAmp: segHasAmp,
          });

          // Check for `.NextSegment`
          let dotCursor = cursor;
          while (
            dotCursor < codeText.length &&
            (codeText[dotCursor] === " " || codeText[dotCursor] === "\t")
          ) {
            dotCursor += 1;
          }
          if (dotCursor < codeText.length && codeText[dotCursor] === ".") {
            let nextIdentCursor = dotCursor + 1;
            while (
              nextIdentCursor < codeText.length &&
              (codeText[nextIdentCursor] === " " ||
                codeText[nextIdentCursor] === "\t")
            ) {
              nextIdentCursor += 1;
            }
            if (
              nextIdentCursor < codeText.length &&
              isIdentStart(codeText[nextIdentCursor])
            ) {
              cursor = nextIdentCursor;
              continue;
            }
          }
          break;
        }

        const chainEnd = segments[segments.length - 1].end;
        const followedByParen = hasOpenParenAfter(codeText, chainEnd);

        this._classifyChain(
          lineIndex,
          segments,
          followedByParen,
          objName,
          paramDirections,
          parmDeclSites,
          claimed,
          pushToken,
        );

        i = chainEnd;
      }
    }

    // 6. Sort strictly in ascending (line, startChar) order, deduplicate overlaps, and build payload.
    rawTokens.sort((a, b) => a.line - b.line || a.startChar - b.startChar);

    const builder = new vscode.SemanticTokensBuilder(GX_SEMANTIC_TOKENS_LEGEND);
    let prevLine = -1;
    let prevEnd = -1;

    for (const tok of rawTokens) {
      if (tok.length <= 0) {
        continue;
      }
      if (tok.line === prevLine && tok.startChar < prevEnd) {
        continue;
      }
      builder.push(
        new vscode.Range(
          tok.line,
          tok.startChar,
          tok.line,
          tok.startChar + tok.length,
        ),
        tok.tokenType,
        tok.modifiers,
      );
      prevLine = tok.line;
      prevEnd = tok.startChar + tok.length;
    }

    return builder.build();
  }

  private _classifyChain(
    lineIndex: number,
    segments: readonly ChainSegment[],
    followedByParen: boolean,
    objName: string | undefined,
    paramDirections: ReadonlyMap<string, GxParameterDirection | undefined>,
    parmDeclSites: ReadonlySet<string>,
    claimed: readonly ClaimedSpan[] | undefined,
    pushToken: (
      line: number,
      startChar: number,
      length: number,
      tokenType: GxSemanticTokenType,
      modifiers?: readonly GxSemanticTokenModifier[],
    ) => void,
  ): void {
    const first = segments[0];

    // Case 1: Chain starts with a GeneXus variable (&Var, &Sdt.Field, &Sdt.ToJson())
    if (first.hasAmp) {
      const varName = first.text.slice(1);
      const varLower = varName.toLowerCase();

      if (!overlapsClaimed(claimed, first.start, first.end)) {
        const isDecl = parmDeclSites.has(`${lineIndex}:${first.start}`);
        if (isDecl || paramDirections.has(varLower)) {
          const dir = paramDirections.get(varLower);
          const modifiers: GxSemanticTokenModifier[] = [];
          if (isDecl) {
            modifiers.push("declaration");
          }
          if (dir === "in") {
            modifiers.push("readonly");
          }
          pushToken(
            lineIndex,
            first.start,
            first.end - first.start,
            "parameter",
            modifiers,
          );
        } else {
          pushToken(lineIndex, first.start, first.end - first.start, "variable");
        }
      }

      if (segments.length > 1) {
        const cachedMembers = this._lookupCachedMemberSets(objName, varName);
        for (let s = 1; s < segments.length; s++) {
          const seg = segments[s];
          if (overlapsClaimed(claimed, seg.start, seg.end)) {
            continue;
          }
          const isLast = s === segments.length - 1;
          const memberLower = seg.text.toLowerCase();

          let memberType: GxSemanticTokenType;
          if (s === 1 && cachedMembers) {
            if (cachedMembers.fields.has(memberLower)) {
              memberType = "property";
            } else if (cachedMembers.methods.has(memberLower)) {
              memberType = "method";
            } else {
              memberType = isLast && followedByParen ? "method" : "property";
            }
          } else {
            memberType = isLast && followedByParen ? "method" : "property";
          }

          pushToken(lineIndex, seg.start, seg.end - seg.start, memberType);
        }
      }
      return;
    }

    // Case 2: Single bare identifier (no dots)
    if (segments.length === 1) {
      if (overlapsClaimed(claimed, first.start, first.end)) {
        return;
      }
      const lower = first.text.toLowerCase();
      if (GX_KEYWORDS.has(lower)) {
        return;
      }

      if (followedByParen && resolveNativeSignature(first.text)) {
        pushToken(
          lineIndex,
          first.start,
          first.end - first.start,
          "function",
          ["defaultLibrary"],
        );
        return;
      }

      const kbSym = this._lookupKbSymbol(first.text);
      if (kbSym) {
        pushToken(lineIndex, first.start, first.end - first.start, kbSym.kind);
      }
      return;
    }

    // Case 3: Dotted bare chain (e.g. OrderCalc.Call(&Id), Billing.OrderCalc.Call(&Id), OrderStatus.Active)
    const last = segments[segments.length - 1];
    const lastLower = last.text.toLowerCase();

    if (followedByParen && OBJECT_CALL_METHODS.has(lastLower)) {
      const targetIndex = segments.length - 2;
      for (let s = 0; s < targetIndex; s++) {
        const seg = segments[s];
        if (!overlapsClaimed(claimed, seg.start, seg.end)) {
          pushToken(lineIndex, seg.start, seg.end - seg.start, "namespace");
        }
      }

      const targetSeg = segments[targetIndex];
      if (
        !overlapsClaimed(claimed, targetSeg.start, targetSeg.end) &&
        !GX_KEYWORDS.has(targetSeg.text.toLowerCase())
      ) {
        const cachedTarget = this._lookupKbSymbol(targetSeg.text);
        pushToken(
          lineIndex,
          targetSeg.start,
          targetSeg.end - targetSeg.start,
          cachedTarget?.kind ?? "kbObject",
        );
      }

      if (!overlapsClaimed(claimed, last.start, last.end)) {
        pushToken(lineIndex, last.start, last.end - last.start, "method", [
          "defaultLibrary",
        ]);
      }
      return;
    }

    const firstLower = first.text.toLowerCase();
    if (GX_KEYWORDS.has(firstLower)) {
      return;
    }

    const firstSym = this._lookupKbSymbol(first.text);
    if (!firstSym) {
      // Unresolved bare dotted chain: leave receiver to TextMate fallback,
      // and only classify a trailing call method if followed by `(`.
      if (followedByParen && !overlapsClaimed(claimed, last.start, last.end)) {
        pushToken(lineIndex, last.start, last.end - last.start, "method");
      }
      return;
    }

    if (!overlapsClaimed(claimed, first.start, first.end)) {
      pushToken(lineIndex, first.start, first.end - first.start, firstSym.kind);
    }

    for (let s = 1; s < segments.length; s++) {
      const seg = segments[s];
      if (overlapsClaimed(claimed, seg.start, seg.end)) {
        continue;
      }
      const isLast = s === segments.length - 1;
      if (firstSym.kind === "class" && !followedByParen && isLast) {
        pushToken(lineIndex, seg.start, seg.end - seg.start, "enumMember");
      } else if (firstSym.kind === "namespace") {
        const cachedSeg = this._lookupKbSymbol(seg.text);
        if (cachedSeg) {
          pushToken(lineIndex, seg.start, seg.end - seg.start, cachedSeg.kind);
        } else if (isLast && followedByParen) {
          pushToken(lineIndex, seg.start, seg.end - seg.start, "kbObject");
        }
      } else {
        pushToken(
          lineIndex,
          seg.start,
          seg.end - seg.start,
          isLast && followedByParen ? "method" : "property",
        );
      }
    }
  }
}
