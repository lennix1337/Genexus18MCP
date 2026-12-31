import * as vscode from "vscode";
import { GxFileSystemProvider } from "./gxFileSystem";
import { GxUriParser } from "./utils/GxUriParser";
import {
  getCachedSubroutineIndex,
  getSubroutineIndex,
  invalidateSubroutineIndex,
} from "./utils/GxSubroutineIndex";
import { hasMcpError } from "./utils/McpErrorFormatter";
import {
  inspectNavigationPayload,
  isIndexNotReadyFailure,
} from "./utils/NavigationErrorNotifier";

const REF_CACHE_TTL_MS = 300000;
const DEFAULT_REFRESH_DEBOUNCE_MS = 150;

export const COMMAND_SHOW_REFERENCES = "gx.showReferences";
export const COMMAND_REFRESH_CODELENS = "gx.refreshCodeLens";

const INCOMPLETE_INDEX_STATUSES = new Set([
  "scanning",
  "indexing",
  "reindexing",
  "empty",
  "cold",
  "warming",
  "building",
  "pending",
]);

export type GxCodeLensKind = "object" | "subroutine";

export type ObjectReferenceResolution =
  | { kind: "ready"; count: number }
  | { kind: "indexing"; count: number }
  | { kind: "unavailable" };

export class GxCodeLens extends vscode.CodeLens {
  constructor(
    range: vscode.Range,
    public readonly documentUri: vscode.Uri,
    public readonly kind: GxCodeLensKind,
    public readonly symbolName: string,
    public readonly anchorPosition: vscode.Position,
    public readonly normalizedName?: string,
    public readonly documentVersion?: number,
  ) {
    super(range);
  }
}

export function formatReferenceCount(count: number): string {
  return count === 1 ? "1 reference" : `${count} references`;
}

export function formatIndexingReferenceLabel(count: number): string {
  return count > 0
    ? `${count}+ references (indexing...)`
    : "References indexing...";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonNegativeFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return undefined;
}

function resolveAuthoritativeTotal(
  payload: Record<string, unknown>,
): number | undefined {
  const directTotal = readNonNegativeFiniteNumber(payload.total);
  if (directTotal !== undefined) {
    return directTotal;
  }

  if (isRecord(payload.pagination)) {
    const paginatedTotal = readNonNegativeFiniteNumber(payload.pagination.total);
    if (paginatedTotal !== undefined) {
      return paginatedTotal;
    }
  }

  const hasMore =
    payload.hasMore === false &&
    (!isRecord(payload.pagination) || payload.pagination.hasMore !== true);
  if (hasMore && Array.isArray(payload.results)) {
    return payload.results.length;
  }

  return undefined;
}

function isIncompleteIndexMeta(meta: unknown): boolean {
  if (!isRecord(meta)) {
    return false;
  }
  if (meta.partial === true || meta.enrichmentPending === true) {
    return true;
  }
  if (typeof meta.indexStatus === "string") {
    return INCOMPLETE_INDEX_STATUSES.has(meta.indexStatus.trim().toLowerCase());
  }
  return false;
}

export function classifyObjectReferenceResponse(
  response: unknown,
): ObjectReferenceResolution {
  const failure = inspectNavigationPayload(response, "results", true);
  if (failure) {
    if (failure.indexNotReady || isIndexNotReadyFailure(response)) {
      return { kind: "indexing", count: 0 };
    }
    return { kind: "unavailable" };
  }

  if (hasMcpError(response)) {
    if (isIndexNotReadyFailure(response)) {
      return { kind: "indexing", count: 0 };
    }
    return { kind: "unavailable" };
  }

  const root = response as Record<string, unknown>;
  const payload = isRecord(root.result) ? root.result : root;
  if (payload !== root && hasMcpError(payload)) {
    if (isIndexNotReadyFailure(payload)) {
      return { kind: "indexing", count: 0 };
    }
    return { kind: "unavailable" };
  }

  const count = resolveAuthoritativeTotal(payload);
  const meta = payload._meta ?? root._meta;
  if (isIncompleteIndexMeta(meta)) {
    return { kind: "indexing", count: count ?? 0 };
  }

  if (count === undefined) {
    return { kind: "unavailable" };
  }

  return { kind: "ready", count };
}

export class GxCodeLensProvider
  implements vscode.CodeLensProvider, vscode.Disposable
{
  private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses: vscode.Event<void> =
    this._onDidChangeCodeLenses.event;

  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _debounceMs: number;
  private _refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private _disposed = false;
  private refCache = new Map<string, { count: number; time: number }>();

  constructor(
    private readonly provider: GxFileSystemProvider,
    options?: { debounceMs?: number },
  ) {
    this._debounceMs = Math.max(
      0,
      options?.debounceMs ?? DEFAULT_REFRESH_DEBOUNCE_MS,
    );

    this._disposables.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (this._disposed || event.contentChanges.length === 0) {
          return;
        }
        if (
          event.document.languageId === "genexus" ||
          GxUriParser.isGeneXusUri(event.document.uri)
        ) {
          this.scheduleRefresh();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        invalidateSubroutineIndex(document.uri);
      }),
    );
  }

  public clearCache(objName?: string): void {
    if (typeof objName === "string" && objName.trim().length > 0) {
      this.refCache.delete(objName.trim().toLowerCase());
      return;
    }
    this.refCache.clear();
  }

  public refresh(objName?: string): void {
    if (this._disposed) {
      return;
    }
    this.clearCache(objName);
    if (this._refreshTimer !== undefined) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = undefined;
    }
    this._onDidChangeCodeLenses.fire();
  }

  private scheduleRefresh(): void {
    if (this._disposed) {
      return;
    }
    if (this._refreshTimer !== undefined) {
      clearTimeout(this._refreshTimer);
    }
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = undefined;
      if (!this._disposed) {
        this._onDidChangeCodeLenses.fire();
      }
    }, this._debounceMs);
  }

  async provideCodeLenses(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
  ): Promise<vscode.CodeLens[]> {
    if (token?.isCancellationRequested) {
      return [];
    }

    const lenses: vscode.CodeLens[] = [];
    const objName = GxUriParser.getObjectName(document.uri);
    if (objName) {
      const topPos = new vscode.Position(0, 0);
      lenses.push(
        new GxCodeLens(
          new vscode.Range(topPos, topPos),
          document.uri,
          "object",
          objName,
          topPos,
          undefined,
          document.version,
        ),
      );
    }

    const index = getSubroutineIndex(document, token);
    if (!index || token?.isCancellationRequested) {
      return lenses;
    }

    for (const decl of index.declarations) {
      lenses.push(
        new GxCodeLens(
          decl.selectionRange,
          document.uri,
          "subroutine",
          decl.name,
          decl.selectionRange.start,
          decl.normalizedName,
          document.version,
        ),
      );
    }

    return lenses;
  }

  async resolveCodeLens(
    codeLens: vscode.CodeLens,
    token: vscode.CancellationToken,
  ): Promise<vscode.CodeLens> {
    if (token?.isCancellationRequested || !(codeLens instanceof GxCodeLens)) {
      return codeLens;
    }

    if (codeLens.kind === "subroutine") {
      return this.resolveSubroutineCodeLens(codeLens, token);
    }

    return this.resolveObjectCodeLens(codeLens, token);
  }

  private resolveSubroutineCodeLens(
    codeLens: GxCodeLens,
    token: vscode.CancellationToken,
  ): vscode.CodeLens {
    const uriKey = codeLens.documentUri.toString();
    const openDoc = vscode.workspace.textDocuments.find(
      (doc) => doc.uri.toString() === uriKey,
    );
    const index = openDoc
      ? getSubroutineIndex(openDoc, token)
      : getCachedSubroutineIndex(codeLens.documentUri, codeLens.documentVersion);

    if (token?.isCancellationRequested) {
      return codeLens;
    }

    const key = codeLens.normalizedName ?? codeLens.symbolName.toLowerCase();
    const calls = index?.callsByName.get(key) ?? [];
    const locations = calls.map((call) => call.location);

    codeLens.command = {
      title: formatReferenceCount(locations.length),
      command: "gx.showReferences",
      arguments: [
        codeLens.symbolName,
        codeLens.documentUri,
        codeLens.anchorPosition,
        locations,
      ],
    };

    return codeLens;
  }

  private async resolveObjectCodeLens(
    codeLens: GxCodeLens,
    token: vscode.CancellationToken,
  ): Promise<vscode.CodeLens> {
    const objName = codeLens.symbolName;
    if (!objName) {
      return codeLens;
    }

    const cacheKey = objName.toLowerCase();

    // Use cache (5 minute ttl) to avoid hammering during scrolling/typing
    const cached = this.refCache.get(cacheKey);
    if (cached && Date.now() - cached.time < REF_CACHE_TTL_MS) {
      codeLens.command = {
        title: formatReferenceCount(cached.count),
        command: COMMAND_SHOW_REFERENCES,
        arguments: [objName, codeLens.documentUri, codeLens.anchorPosition],
      };
      return codeLens;
    }

    try {
      const results = await this.provider.queryObjects(
        `usedby:${objName}`,
        1,
        15000,
      );
      if (token?.isCancellationRequested) {
        return codeLens;
      }

      const resolution = classifyObjectReferenceResponse(results);
      if (resolution.kind === "ready") {
        this.refCache.set(cacheKey, {
          count: resolution.count,
          time: Date.now(),
        });
        codeLens.command = {
          title: formatReferenceCount(resolution.count),
          command: COMMAND_SHOW_REFERENCES,
          arguments: [objName, codeLens.documentUri, codeLens.anchorPosition],
        };
      } else if (resolution.kind === "indexing") {
        codeLens.command = {
          title: formatIndexingReferenceLabel(resolution.count),
          tooltip:
            "KB reference index is still updating. Click to refresh reference count.",
          command: COMMAND_REFRESH_CODELENS,
          arguments: [objName],
        };
      } else {
        codeLens.command = {
          title: "References unavailable (retry)",
          tooltip:
            "Could not resolve object references. Click to retry.",
          command: COMMAND_REFRESH_CODELENS,
          arguments: [objName],
        };
      }
    } catch {
      if (token?.isCancellationRequested) {
        return codeLens;
      }
      codeLens.command = {
        title: "References unavailable (retry)",
        tooltip: "Could not resolve object references. Click to retry.",
        command: COMMAND_REFRESH_CODELENS,
        arguments: [objName],
      };
    }

    return codeLens;
  }

  public dispose(): void {
    this._disposed = true;
    this.refCache.clear();
    if (this._refreshTimer !== undefined) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = undefined;
    }
    for (const d of this._disposables) {
      d.dispose();
    }
    this._onDidChangeCodeLenses.dispose();
  }
}
