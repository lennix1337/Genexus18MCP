import * as vscode from "vscode";
import * as fs from "fs";
import { Logger } from "./utils/Logger";
import { GxShadowService } from "./gxShadowService";
import { GxDiagnosticProvider } from "./diagnosticProvider";
import {
  GxGatewayClient,
  GxSubscriptionStream,
  GxSubscriptionStreamOptions,
} from "./infra/GxGatewayClient";
import { GxUriParser } from "./utils/GxUriParser";
import {
  GxMcpToolError,
  extractMcpError,
  formatMcpErrorMessage,
  hasMcpError,
  throwIfMcpError,
} from "./utils/McpErrorFormatter";
import { unwrapMcpResponsePayload } from "./utils/McpResponseEnvelope";
import { GxPartMapper, TYPE_SUFFIX, VALID_TYPES } from "./utils/GxPartMapper";
import { GxCacheManager } from "./managers/GxCacheManager";
import {
  GX_SCHEME,
  DEFAULT_MCP_PORT,
  DEFAULT_STATUS_BAR_TIMEOUT,
  ROOT_PARENT_NAME,
} from "./constants";
import {
  CancellationInput,
  isAbortError,
  throwIfCancelled,
  toAbortSignal,
} from "./utils/cancellation";
import { runBoundedTasks } from "./utils/boundedConcurrency";

export { TYPE_SUFFIX };

export const DEFAULT_TYPED_QUERY_CONCURRENCY = 4;
export const DEFAULT_SOURCE_SEARCH_MAX_RESULTS = 50;
export const DEFAULT_SOURCE_SEARCH_TIMEOUT_MS = 25000;

export type GxSourceSearchScope =
  | "source"
  | "rules"
  | "conditions"
  | "events"
  | "webForm"
  | "layout";

export interface GxSourceSearchOptions {
  pattern: string;
  caseSensitive?: boolean;
  includeComments?: boolean;
  typeFilter?: string;
  scope?: readonly GxSourceSearchScope[];
  maxResults?: number;
  cursor?: string;
  timeoutMs?: number;
}

export interface GxSourceSearchHit {
  objectName: string;
  type: string;
  part: string;
  lineNumber: number;
  lineText: string;
  guid?: string;
  entityKey?: string;
  path?: string;
  contextBefore?: string[];
  contextAfter?: string[];
}

export interface GxSourceSearchResult {
  status: "ok" | "partial";
  code?: string;
  hits: GxSourceSearchHit[];
  count: number;
  partial: boolean;
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
  scannedObjects?: number;
  totalObjects?: number;
  indexStatus?: string;
  incompleteReason?: string;
  incompleteHint?: string;
  partialHint?: string;
  hint?: string;
  retryAfterMs?: number;
  recoverable?: boolean;
  progress?: number;
}

function asOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return undefined;
}

function normalizeSourceSearchHit(entry: unknown): GxSourceSearchHit | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }

  const candidate = entry as Record<string, unknown>;
  const objectName = asOptionalNonEmptyString(candidate.objectName);
  if (!objectName) {
    return undefined;
  }

  const type = asOptionalNonEmptyString(candidate.type) ?? "Object";
  const part = asOptionalNonEmptyString(candidate.part) ?? "source";
  const rawLine = Number(candidate.lineNumber);
  const lineNumber = Number.isFinite(rawLine) && rawLine >= 1 ? Math.floor(rawLine) : 1;
  const lineText = typeof candidate.lineText === "string" ? candidate.lineText : "";
  const contextBefore = Array.isArray(candidate.contextBefore)
    ? candidate.contextBefore.filter((item): item is string => typeof item === "string")
    : undefined;
  const contextAfter = Array.isArray(candidate.contextAfter)
    ? candidate.contextAfter.filter((item): item is string => typeof item === "string")
    : undefined;

  return {
    objectName,
    type,
    part,
    lineNumber,
    lineText,
    ...(asOptionalNonEmptyString(candidate.guid) ? { guid: asOptionalNonEmptyString(candidate.guid) } : {}),
    ...(asOptionalNonEmptyString(candidate.entityKey) ? { entityKey: asOptionalNonEmptyString(candidate.entityKey) } : {}),
    ...(asOptionalNonEmptyString(candidate.path) ? { path: asOptionalNonEmptyString(candidate.path) } : {}),
    ...(contextBefore && contextBefore.length > 0 ? { contextBefore } : {}),
    ...(contextAfter && contextAfter.length > 0 ? { contextAfter } : {}),
  };
}

export function normalizeSourceSearchResult(raw: unknown): GxSourceSearchResult {
  throwIfMcpError(raw, "KB source search failed");

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      status: "ok",
      hits: [],
      count: 0,
      partial: false,
      truncated: false,
      hasMore: false,
    };
  }

  const envelope = raw as Record<string, unknown>;
  const rawStatus =
    typeof envelope.status === "string" ? envelope.status.trim().toLowerCase() : "ok";
  const code = asOptionalNonEmptyString(envelope.code);
  const payload =
    envelope.result && typeof envelope.result === "object" && !Array.isArray(envelope.result)
      ? (envelope.result as Record<string, unknown>)
      : envelope;

  const rawHits = Array.isArray(payload.hits)
    ? payload.hits
    : Array.isArray(payload.partialHits)
      ? payload.partialHits
      : [];
  const hits: GxSourceSearchHit[] = [];
  for (const item of rawHits) {
    const normalized = normalizeSourceSearchHit(item);
    if (normalized) {
      hits.push(normalized);
    }
  }

  const nextCursor = asOptionalNonEmptyString(payload.nextCursor);
  const pagination =
    payload.pagination &&
    typeof payload.pagination === "object" &&
    !Array.isArray(payload.pagination)
      ? (payload.pagination as Record<string, unknown>)
      : undefined;

  const partial =
    rawStatus === "partial" ||
    payload.partial === true ||
    payload.complete === false ||
    code === "PartialIndexNoMatch" ||
    code === "Timeout" ||
    code === "Cancelled";
  const truncated = payload.truncated === true;
  const hasMore = Boolean(nextCursor) || pagination?.hasMore === true;
  const count = asOptionalNumber(payload.count) ?? hits.length;

  return {
    status: rawStatus === "partial" || partial ? "partial" : "ok",
    ...(code ? { code } : {}),
    hits,
    count,
    partial,
    truncated,
    hasMore,
    ...(nextCursor ? { nextCursor } : {}),
    ...(asOptionalNumber(payload.scannedObjects) !== undefined
      ? { scannedObjects: asOptionalNumber(payload.scannedObjects) }
      : {}),
    ...(asOptionalNumber(payload.totalObjects) !== undefined
      ? { totalObjects: asOptionalNumber(payload.totalObjects) }
      : {}),
    ...(asOptionalNonEmptyString(payload.indexStatus)
      ? { indexStatus: asOptionalNonEmptyString(payload.indexStatus) }
      : {}),
    ...(asOptionalNonEmptyString(payload.incompleteReason)
      ? { incompleteReason: asOptionalNonEmptyString(payload.incompleteReason) }
      : {}),
    ...(asOptionalNonEmptyString(payload.incompleteHint)
      ? { incompleteHint: asOptionalNonEmptyString(payload.incompleteHint) }
      : {}),
    ...(asOptionalNonEmptyString(payload.partialHint)
      ? { partialHint: asOptionalNonEmptyString(payload.partialHint) }
      : {}),
    ...(asOptionalNonEmptyString(payload.hint)
      ? { hint: asOptionalNonEmptyString(payload.hint) }
      : {}),
    ...(asOptionalNumber(payload.retryAfterMs) !== undefined
      ? { retryAfterMs: asOptionalNumber(payload.retryAfterMs) }
      : {}),
    ...(typeof payload.recoverable === "boolean"
      ? { recoverable: payload.recoverable }
      : {}),
    ...(asOptionalNumber(payload.progress) !== undefined
      ? { progress: asOptionalNumber(payload.progress) }
      : {}),
  };
}

export interface ListObjectsPageMeta {
  hasMore?: boolean;
  nextOffset?: number;
  total?: number;
  partial?: boolean;
  totalIsPartial?: boolean;
  indexNotReady?: boolean;
  retryAfterMs?: number;
  truncated?: boolean;
  suggestedLimit?: number;
}

export const LIST_OBJECTS_PAGE_META = Symbol("ListObjectsPageMeta");

export function getListObjectsPageMeta(value: unknown): ListObjectsPageMeta | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  return (value as Record<symbol, ListObjectsPageMeta | undefined>)[LIST_OBJECTS_PAGE_META];
}

export function extractListObjectsPageMeta(result: any): ListObjectsPageMeta {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return {};
  }

  const pagination = result.pagination && typeof result.pagination === "object"
    ? result.pagination
    : undefined;
  const metaTruncated = result._meta?.truncated;
  const truncated = Boolean(
    metaTruncated &&
      (metaTruncated === true ||
        metaTruncated.reason === "response_exceeded_cap" ||
        typeof metaTruncated.reason === "string"),
  );
  const rawSuggestedLimit = metaTruncated?.follow_up?.args?.limit;
  const suggestedLimit =
    typeof rawSuggestedLimit === "number" && Number.isFinite(rawSuggestedLimit) && rawSuggestedLimit > 0
      ? Math.floor(rawSuggestedLimit)
      : undefined;

  const hasMore =
    typeof result.hasMore === "boolean"
      ? result.hasMore
      : typeof pagination?.hasMore === "boolean"
        ? pagination.hasMore
        : undefined;

  const rawNextOffset =
    typeof result.nextOffset === "number"
      ? result.nextOffset
      : typeof pagination?.nextOffset === "number"
        ? pagination.nextOffset
        : undefined;

  const total =
    typeof result.total === "number"
      ? result.total
      : typeof pagination?.total === "number"
        ? pagination.total
        : undefined;

  const indexStatus = typeof result.indexStatus === "string" ? result.indexStatus.toLowerCase() : "";
  const partial =
    result.partial === true ||
    indexStatus === "ultraliteready";
  const totalIsPartial =
    result.totalIsPartial === true ||
    pagination?.totalIsPartial === true ||
    partial;

  const indexNotReady =
    result.code === "IndexNotReady" ||
    (typeof result.status === "string" && result.status.toLowerCase() === "indexing");

  const retryAfterMs =
    typeof result.retryAfterMs === "number" && Number.isFinite(result.retryAfterMs)
      ? result.retryAfterMs
      : undefined;

  return {
    hasMore,
    nextOffset: rawNextOffset,
    total,
    partial,
    totalIsPartial,
    indexNotReady,
    retryAfterMs,
    truncated,
    suggestedLimit,
  };
}

export function getBrowseEntryKey(entry: any): string {
  const type = String(entry?.type ?? "").toLowerCase();
  const entryPath = typeof entry?.path === "string" ? entry.path.trim() : "";
  if (entryPath.length > 0) {
    return `${type}:${entryPath.toLowerCase()}`;
  }
  const parentPath = typeof entry?.parentPath === "string" ? entry.parentPath.trim() : "";
  const name = String(entry?.name ?? "").toLowerCase();
  return parentPath.length > 0
    ? `${type}:${parentPath.toLowerCase()}/${name}`
    : `${type}:${name}`;
}

function getBrowseTypeSortBucket(type: unknown): number {
  const normalized = typeof type === "string" ? type.toLowerCase() : "";
  return normalized === "folder" || normalized === "module" ? 0 : 1;
}

export function sortBrowseEntries(entries: any[]): any[] {
  return [...entries].sort((left, right) => {
    const bucketDiff =
      getBrowseTypeSortBucket(left?.type) - getBrowseTypeSortBucket(right?.type);
    if (bucketDiff !== 0) {
      return bucketDiff;
    }

    const nameDiff = String(left?.name ?? "").localeCompare(
      String(right?.name ?? ""),
      undefined,
      { sensitivity: "accent" },
    );
    if (nameDiff !== 0) {
      return nameDiff;
    }

    return String(left?.type ?? "").localeCompare(String(right?.type ?? ""), undefined, {
      sensitivity: "accent",
    });
  });
}

export function dedupeBrowseEntries(entries: any[]): any[] {
  const unique = new Map<string, any>();
  for (const entry of entries) {
    if (!entry?.name || !entry?.type) continue;
    unique.set(getBrowseEntryKey(entry), entry);
  }
  return sortBrowseEntries(Array.from(unique.values()));
}

export async function runBoundedTypedQueries(
  typeFilters: string[],
  executeTypeQuery: (typeFilter: string, signal?: AbortSignal) => Promise<any>,
  options?: {
    continueOnError?: boolean;
    stopOnFirstMatch?: boolean;
    scopeLabel?: string;
    concurrency?: number;
    signal?: AbortSignal;
  },
): Promise<any[]> {
  const signal = options?.signal;
  throwIfCancelled(signal);

  if (typeFilters.length === 0) {
    return [];
  }

  const normalizeResults = (result: any): any[] =>
    Array.isArray(result?.results)
      ? result.results
      : Array.isArray(result)
        ? result
        : [];

  const collected: any[] = [];
  let stopped = false;
  let firstError: unknown;
  let abortError: unknown;

  await runBoundedTasks(
    typeFilters,
    options?.concurrency ?? DEFAULT_TYPED_QUERY_CONCURRENCY,
    async (typeFilter) => {
      try {
        throwIfCancelled(signal);
        const typedResult = await executeTypeQuery(typeFilter, signal);
        throwIfCancelled(signal);

        throwIfMcpError(typedResult);

        const entries = normalizeResults(typedResult);
        if (entries.length > 0) {
          collected.push(...entries);
          if (options?.stopOnFirstMatch) {
            stopped = true;
            return;
          }
        }
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          abortError = error;
          stopped = true;
          return;
        }

        if (!options?.continueOnError) {
          if (firstError === undefined) {
            firstError = error;
          }
          stopped = true;
          return;
        }

        Logger.warn(
          `[GxFS] ${options?.scopeLabel ?? "typed browse"}: ${typeFilter} failed with '${error instanceof Error ? error.message : String(error)}'. Continuing.`,
        );
      }
    },
    { shouldStop: () => stopped || Boolean(signal?.aborted) },
  );

  if (abortError !== undefined) {
    throw abortError;
  }
  throwIfCancelled(signal);
  if (firstError !== undefined) {
    throw firstError;
  }

  return dedupeBrowseEntries(collected);
}

const BROWSE_QUERY_LIMIT = 5000;
const BROWSE_FALLBACK_TYPES = [
  "Folder",
  "Module",
  "Procedure",
  "Transaction",
  "WebPanel",
  "DataProvider",
  "SDT",
  "StructuredDataType",
  "Domain",
  "Image",
  "Table",
  "DataView",
  "Attribute",
  "SDPanel",
  "WorkPanel",
  "ExternalObject",
  "Menu",
];

export class GxFileSystemProvider implements vscode.FileSystemProvider {
  private _emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile: vscode.Event<vscode.FileChangeEvent[]> =
    this._emitter.event;

  private _gateway: GxGatewayClient;
  private _cache: GxCacheManager;
  private _shadowService?: GxShadowService;
  private _diagnosticProvider?: GxDiagnosticProvider;
  private _metadataWarmupStarted: boolean = false;
  public isBulkIndexing: boolean = false;
  public isWorkspaceHydrating: boolean = false;
  private _interactiveHydrations = 0;

  private _kbInitPromise: Promise<any> | null = null;
  private _pendingQueryRequests = new Map<string, Promise<any>>();

  constructor() {
    this._cache = new GxCacheManager();
    this._gateway = new GxGatewayClient(
      `http://127.0.0.1:${DEFAULT_MCP_PORT}/mcp`,
    );
  }

  public set baseUrl(value: string) {
    this._gateway.baseUrl = value;
  }
  public get baseUrl(): string {
    return this._gateway.baseUrl;
  }

  public get cache(): GxCacheManager {
    return this._cache;
  }

  public setShadowService(service: GxShadowService) {
    this._shadowService = service;
    (this._gateway as any)._shadowService = service;
  }

  public ensureMirrorPartFile(
    type: string,
    name: string,
    part: string,
  ): vscode.Uri | null {
    const filePath = this._shadowService?.ensureMirrorPartFile({ type, name }, part);
    return filePath ? vscode.Uri.file(filePath) : null;
  }

  public setDiagnosticProvider(provider: GxDiagnosticProvider) {
    this._diagnosticProvider = provider;
  }

  public setPart(uri: vscode.Uri, partName: string) {
    this._cache.filePartState.set(uri.path, partName);
    this._cache.invalidatePartCache(uri.toString(), partName);
    this._cache.mtimes.set(uri.toString(), Date.now());
    this._emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  public fireFileChange(uri: vscode.Uri) {
    const uriStr = uri.toString();
    this._cache.contentCache.delete(uriStr);
    this._cache.partsCache.delete(uriStr);
    for (const key of this._cache.metadataCache.keys()) {
      if (key.startsWith(uriStr + ":")) {
        this._cache.metadataCache.delete(key);
      }
    }
    this._cache.mtimes.set(uriStr, Date.now());
    this._emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  public beginInteractiveHydration(): void {
    this._interactiveHydrations++;
  }

  public endInteractiveHydration(): void {
    this._interactiveHydrations = Math.max(0, this._interactiveHydrations - 1);
  }

  public get hasInteractiveHydration(): boolean {
    return this._interactiveHydrations > 0;
  }

  public getPart(uri: vscode.Uri): string {
    const parsed = GxUriParser.parse(uri);
    if (parsed?.part) {
      return parsed.part;
    }
    return GxPartMapper.getPart(uri, this._cache.filePartState);
  }

  public async initKb() {
    if (this._kbInitPromise) return this._kbInitPromise;

    Logger.info("[Nexus IDE] Warming up KB...");
    try {
      await this.callMcpMethod("ping", undefined, 2000);
    } catch (e) {
      Logger.debug(`[Nexus IDE] Warmup ping failed (retry loop follows): ${e}`);
    }

    this._kbInitPromise = (async () => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= 20; attempt++) {
        try {
          return await this.callMcpMethod("ping", undefined, 5000);
        } catch (error) {
          lastError = error;
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }

      throw lastError ?? new Error("Gateway did not respond to KB initialization ping.");
    })();

    this._kbInitPromise.then(() => {
      Logger.info("[Nexus IDE] KB SDK Init complete. Refreshing Root...");
      this._emitter.fire([
        {
          type: vscode.FileChangeType.Changed,
          uri: vscode.Uri.from({ scheme: GX_SCHEME, path: "/" }),
        },
      ]);
    }).catch((error) => {
      Logger.error(`[Nexus IDE] KB init failed: ${error}`);
      this._kbInitPromise = null;
    });

    return this._kbInitPromise;
  }

  public warmMetadataAfterBootstrap(): void {
    if (this._metadataWarmupStarted) {
      return;
    }

    this._metadataWarmupStarted = true;
    setTimeout(() => {
      void this.shadowMetadata().catch((error) => {
        Logger.error(`[Nexus IDE] Deferred metadata warmup failed: ${error}`);
      });
    }, 1000);
  }

  private async shadowMetadata() {
    try {
      const result = await this.queryObjects(
        "type:Transaction or type:SDT",
        5,
        120000,
      );

      if (result && result.results) {
        for (const obj of result.results) {
          const suffix = TYPE_SUFFIX[obj.type]
            ? `.${TYPE_SUFFIX[obj.type]}`
            : "";
          const uri = vscode.Uri.parse(
            `${GX_SCHEME}:/${obj.type}/${obj.name}${suffix}.gx`,
          );
          const part = obj.type === "Transaction" ? "Structure" : "Source";
          void this.fetchAndCacheMetadata(uri, obj.type, obj.name, part);
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }
    } catch (e) {
      Logger.error(`[Nexus IDE] Shadowing failed: ${e}`);
    }
  }

  private async fetchAndCacheMetadata(
    uri: vscode.Uri,
    objType: string,
    objName: string,
    partName: string,
  ) {
    try {
      const target = VALID_TYPES.has(objType)
        ? `${objType}:${objName}`
        : objName;
      const res = await this.callMcpTool(
        "genexus_read",
        {
          name: target,
          part: partName,
        },
        15000,
      );
      if (res && typeof res.source === "string") {
        const decoded = res.isBase64
          ? Buffer.from(res.source, "base64").toString("utf8")
          : res.source;
        this._cache.metadataCache.set(uri.toString() + ":" + partName, decoded);
      }
    } catch (e) {
      Logger.debug(`[Nexus IDE] Metadata prefetch failed for ${objType}:${objName} (${partName}): ${e}`);
    }
  }

  watch(
    _uri: vscode.Uri,
    _options: { recursive: boolean; excludes: string[] },
  ): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const info = GxUriParser.parse(uri);

    // Support IDE metadata probes (VS Code / Antigravity)
    if (
      info?.path === ".vscode" ||
      info?.path === ".mcp" ||
      info?.path === ".antigravity"
    ) {
      return {
        type: vscode.FileType.Directory,
        ctime: Date.now(),
        mtime: Date.now(),
        size: 0,
      };
    }
    if (
      info?.path.includes("mcp.json") ||
      info?.path.includes("tasks.json") ||
      info?.path.includes("settings.json")
    ) {
      return {
        type: vscode.FileType.File,
        ctime: Date.now(),
        mtime: Date.now(),
        size: 0,
      };
    }

    if (info?.path.startsWith(".") && !info?.path.startsWith(".gx")) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    if (info?.path === "" || !info?.path.endsWith(".gx")) {
      return {
        type: vscode.FileType.Directory,
        ctime: Date.now(),
        mtime: Date.now(),
        size: 0,
      };
    }

    const cachedContent = this._cache.contentCache.get(uri.toString());
    let size = cachedContent ? cachedContent.byteLength : 0;

    if (size === 0) {
      const info = GxUriParser.parse(uri);
      if (info) {
        const shadowRoot = this._shadowService?.shadowRoot || "";
        const shadowPath = GxUriParser.resolveWithinRoot(shadowRoot, info.type, `${info.name}.gx`);
        size = shadowPath && fs.existsSync(shadowPath) ? fs.statSync(shadowPath).size : 0;
      }
    }

    if (!this._cache.mtimes.has(uri.toString()))
      this._cache.mtimes.set(uri.toString(), Date.now());

    return {
      type: vscode.FileType.File,
      ctime: Date.now(),
      mtime: this._cache.mtimes.get(uri.toString())!,
      size: size,
    };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    try {
      const info = GxUriParser.parse(uri);
      const pathStr = info ? info.path : "";

      const parentName = (info?.path === "" || !info)
        ? ROOT_PARENT_NAME
        : info.path.split("/").pop()!;
      const pathSegments = pathStr
        ? pathStr.split("/").filter((segment) => segment.length > 0)
        : [];
      const cacheKey = `dir:${pathStr}`;

      const cached = this._cache.dirCache.get(cacheKey);
      if (cached && Date.now() - cached.time < 300000) {
        return cached.entries;
      }

      let objects: any[] = [];

      if (VALID_TYPES.has(parentName) && pathSegments.length > 0) {
        const result = await this.queryObjects(
          `type:${parentName} @quick`,
          BROWSE_QUERY_LIMIT,
          60000,
        );
        objects = Array.isArray(result?.results)
          ? result.results
          : Array.isArray(result)
            ? result
            : [];
      } else {
        objects = await this.browseObjects(pathStr);
      }

      if (Array.isArray(objects)) {
        const mapped = objects.map((obj: any) => {
          const isDir = obj.type === "Folder" || obj.type === "Module";
          const suffix =
            !isDir && TYPE_SUFFIX[obj.type] ? `.${TYPE_SUFFIX[obj.type]}` : "";
          const name = isDir ? obj.name : `${obj.name}${suffix}.gx`;
          return [
            name,
            isDir ? vscode.FileType.Directory : vscode.FileType.File,
          ];
        }) as [string, vscode.FileType][];

        this._cache.dirCache.set(cacheKey, {
          entries: mapped,
          time: Date.now(),
        });
        return mapped;
      }
    } catch (e) {
      Logger.error(`[GxFS] readDirectory error for ${uri.toString()}: ${e}`);
    }
    return [];
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const partName = this.getPart(uri);
    const uriStr = uri.toString();
    const cacheKey = this._cache.getCacheKey(uri, partName);

    const pCache = this._cache.partsCache.get(uriStr);
    if (pCache && pCache.has(partName)) return pCache.get(partName)!;

    const shadowed = this._cache.metadataCache.get(uriStr + ":" + partName);
    if (shadowed) return Buffer.from(shadowed, "utf8");

    if (this._cache.contentCache.has(uriStr))
      return this._cache.contentCache.get(uriStr)!;

    const cached = this._cache.readCache.get(cacheKey);
    if (cached && Date.now() - cached.time < 30000) return cached.data;

    if (this._cache.pendingReadRequests.has(cacheKey))
      return this._cache.pendingReadRequests.get(cacheKey)!;

    const request = (async () => {
      const info = GxUriParser.parse(uri);
      const target = info ? `${info.type}:${info.name}` : null;
      if (!target) {
        return Buffer.alloc(0);
      }
      try {
        const partsToFetch = Array.from(
          new Set(["Source", "Rules", "Events", "Variables", partName]),
        );
        try {
          const allPartsResult = await this.callMcpTool(
            "genexus_read",
            {
              name: target,
              parts: partsToFetch,
            },
            120000,
          );
          if (
            allPartsResult &&
            !allPartsResult.isError &&
            !allPartsResult.error &&
            allPartsResult.parts &&
            typeof allPartsResult.parts === "object" &&
            !Array.isArray(allPartsResult.parts)
          ) {
            const newPCache = new Map<string, Uint8Array>();
            for (const [fetchedPart, partValue] of Object.entries(
              allPartsResult.parts as Record<string, unknown>,
            )) {
              if (typeof partValue === "string") {
                newPCache.set(fetchedPart, Buffer.from(partValue, "utf8"));
              } else if (
                partValue &&
                typeof partValue === "object" &&
                !(partValue as Record<string, unknown>).error &&
                !(partValue as Record<string, unknown>).isError &&
                typeof (partValue as Record<string, unknown>).source === "string"
              ) {
                const record = partValue as {
                  source: string;
                  isBase64?: boolean;
                };
                const partData = record.isBase64
                  ? Buffer.from(record.source, "base64")
                  : Buffer.from(record.source, "utf8");
                newPCache.set(fetchedPart, partData);
              }
            }
            if (newPCache.size > 0) {
              this._cache.partsCache.set(uriStr, newPCache);
            }
            if (newPCache.has(partName)) {
              const data = newPCache.get(partName)!;
              this._cache.readCache.set(cacheKey, { data, time: Date.now() });
              this._cache.contentCache.set(uriStr, data);
              this._shadowService?.syncToDisk(uri, data, partName);
              return data;
            }
          }
        } catch (prefetchError) {
          Logger.debug(
            `[GxFS] Multi-part prefetch failed for ${target} (${partName}), falling back to single-part read: ${prefetchError}`,
          );
        }

        const result = await this.callMcpTool(
          "genexus_read",
          {
            name: target,
            part: partName,
          },
          120000,
        );
        if (
          result &&
          !hasMcpError(result) &&
          typeof result.source === "string"
        ) {
          const data = result.isBase64
            ? Buffer.from(result.source, "base64")
            : Buffer.from(result.source, "utf8");

          this._cache.readCache.set(cacheKey, { data, time: Date.now() });
          this._cache.contentCache.set(uriStr, data);
          this._shadowService?.syncToDisk(uri, data, partName);
          return data;
        }

        if (hasMcpError(result)) {
          const payload = extractMcpError(result);
          const baseError =
            payload.error ||
            payload.message ||
            "Gateway returned an error";
          const errorDetail = payload.hint
            ? `${baseError} (Hint: ${payload.hint})`
            : baseError;
          Logger.warn(
            `[GxFS] Failed to read part '${partName}' for ${target}: ${errorDetail}`,
          );
          return Buffer.from(`// Error reading part: ${errorDetail}`, "utf8");
        }
        return Buffer.from(`// Part not available: ${partName}`, "utf8");
      } catch (error) {
        Logger.error(
          `[GxFS] Error reading part '${partName}' for ${target}: ${error}`,
        );
        return Buffer.from(`// Error reading part: ${error}`, "utf8");
      } finally {
        this._cache.pendingReadRequests.delete(cacheKey);
      }
    })();

    this._cache.pendingReadRequests.set(cacheKey, request);
    return request;
  }

  writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    return this._writeFile(uri, content, options);
  }

  async preWarm(uri: vscode.Uri): Promise<void> {
    if (uri.scheme === "file") {
      return;
    }

    if (
      !this._cache.partsCache.has(uri.toString()) &&
      !this._cache.pendingReadRequests.has(uri.toString())
    ) {
      this.readFile(uri).catch(() => {});
    }
  }

  private async _writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    _options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const parsed = GxUriParser.parse(uri);
    const target = parsed
      ? `${parsed.type}:${parsed.name}`
      : GxPartMapper.getObjectTarget(uri.path);
    const partName = parsed?.part || this.getPart(uri);
    this._cache.contentCache.set(uri.toString(), content);
    this._cache.mtimes.set(uri.toString(), Date.now());

    try {
      const result = await this.callMcpTool(
        "genexus_edit",
        {
          name: target,
          part: partName,
          mode: "full",
          content: Buffer.from(content).toString("utf8"),
        },
        120000,
      );
      if (!result || hasMcpError(result)) {
        if (result?.issues && this._diagnosticProvider) {
          const editor = vscode.window.visibleTextEditors.find(
            (e: vscode.TextEditor) =>
              e.document.uri.toString() === uri.toString(),
          );
          if (editor)
            this._diagnosticProvider.setDiagnostics(
              editor.document,
              result.issues,
            );
        }
        throwIfMcpError(result, "Save failed");
        throw new GxMcpToolError(result, "Save failed");
      }

      this._cache.commitWrite(uri, partName);
      this._shadowService?.syncToDisk(uri, content, partName);
      this._emitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);

      // Force directory refresh for structural changes
      this.clearDirCache();

      vscode.window.setStatusBarMessage(`$(check) Saved ${target}`, DEFAULT_STATUS_BAR_TIMEOUT);
    } catch (err: any) {
      vscode.window.showErrorMessage(formatMcpErrorMessage("Save Error:", err));
      throw err;
    }
  }

  public async triggerSave(
    uri: vscode.Uri,
    content: Uint8Array,
  ): Promise<void> {
    return this._writeFile(uri, content, { create: false, overwrite: true });
  }

  public async listMcpTools(customTimeout?: number): Promise<any[]> {
    return this._gateway.listMcpTools(customTimeout);
  }

  public async listMcpResources(customTimeout?: number): Promise<any[]> {
    return this._gateway.listMcpResources(customTimeout);
  }

  public async listMcpResourceTemplates(customTimeout?: number): Promise<any[]> {
    return this._gateway.listMcpResourceTemplates(customTimeout);
  }

  public async listMcpPrompts(customTimeout?: number): Promise<any[]> {
    return this._gateway.listMcpPrompts(customTimeout);
  }

  public async callMcpTool(
    name: string,
    args?: any,
    customTimeout?: number,
    signal?: AbortSignal,
  ): Promise<any> {
    return this._gateway.callMcpTool(name, args, customTimeout, signal);
  }

  public async readMcpResource(
    uri: string,
    customTimeout?: number,
    signal?: AbortSignal,
  ): Promise<any> {
    throwIfCancelled(signal);
    return this._gateway.readMcpResource(uri, customTimeout, signal);
  }

  public async getMcpPrompt(
    name: string,
    args?: any,
    customTimeout?: number,
  ): Promise<any> {
    return this._gateway.getMcpPrompt(name, args, customTimeout);
  }

  public async callMcpMethod(
    method: string,
    params?: any,
    customTimeout?: number,
  ): Promise<any> {
    return this._gateway.callMcp(method, params, customTimeout);
  }

  public get isModernProtocol(): boolean {
    return this._gateway.isModernProtocol;
  }

  public resetGatewaySession(): void {
    this._gateway.resetSession();
  }

  public async openSubscriptionStream(
    options: GxSubscriptionStreamOptions,
  ): Promise<GxSubscriptionStream> {
    return this._gateway.openSubscriptionStream(options);
  }

  public async subscribeMcpResource(
    uri: string,
    customTimeout?: number,
    signal?: AbortSignal,
  ): Promise<any> {
    return this._gateway.subscribeMcpResource(uri, customTimeout, signal);
  }

  public async unsubscribeMcpResource(
    uri: string,
    customTimeout?: number,
    signal?: AbortSignal,
  ): Promise<any> {
    return this._gateway.unsubscribeMcpResource(uri, customTimeout, signal);
  }

  public async queryObjects(
    query: string,
    limit?: number,
    customTimeout?: number,
    filters?: { typeFilter?: string; domainFilter?: string; exactMatch?: boolean },
    signal?: AbortSignal,
  ): Promise<any> {
    throwIfCancelled(signal);

    const requestKey = `${query}::${limit ?? ""}::${customTimeout ?? ""}::${filters?.typeFilter ?? ""}::${filters?.domainFilter ?? ""}::${filters?.exactMatch === true}`;
    if (!signal) {
      const pending = this._pendingQueryRequests.get(requestKey);
      if (pending) {
        return pending;
      }
    }

    const request = this.callMcpTool(
      "genexus_query",
      {
        query,
        limit,
        ...(filters?.typeFilter ? { typeFilter: filters.typeFilter } : {}),
        ...(filters?.domainFilter ? { domainFilter: filters.domainFilter } : {}),
        ...(filters?.exactMatch ? { exactMatch: true } : {}),
      },
      customTimeout,
      signal,
    ).finally(() => {
      if (!signal) {
        this._pendingQueryRequests.delete(requestKey);
      }
    });

    if (!signal) {
      this._pendingQueryRequests.set(requestKey, request);
    }
    return request;
  }

  public async searchSource(
    options: GxSourceSearchOptions,
    customTimeout?: number,
    signal?: AbortSignal,
  ): Promise<GxSourceSearchResult> {
    throwIfCancelled(signal);

    const pattern = typeof options.pattern === "string" ? options.pattern : "";
    const maxResults =
      typeof options.maxResults === "number" && Number.isFinite(options.maxResults) && options.maxResults > 0
        ? Math.floor(options.maxResults)
        : DEFAULT_SOURCE_SEARCH_MAX_RESULTS;
    const timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_SOURCE_SEARCH_TIMEOUT_MS;
    const effectiveHttpTimeout =
      customTimeout !== undefined ? customTimeout : Math.max(timeoutMs + 10000, 35000);

    const args: Record<string, unknown> = {
      pattern,
      caseSensitive: options.caseSensitive === true,
      includeComments: options.includeComments === true,
      maxResults,
      timeoutMs,
    };

    const trimmedTypeFilter = options.typeFilter?.trim();
    if (trimmedTypeFilter) {
      args.typeFilter = trimmedTypeFilter;
    }

    if (Array.isArray(options.scope) && options.scope.length > 0) {
      args.scope = [...options.scope];
    }

    const trimmedCursor = options.cursor?.trim();
    if (trimmedCursor) {
      args.cursor = trimmedCursor;
    }

    const raw = await this.callMcpTool(
      "genexus_search_source",
      args,
      effectiveHttpTimeout,
      signal,
    );
    throwIfCancelled(signal);
    return normalizeSourceSearchResult(raw);
  }

  public async listObjects(
    options?: {
      filter?: string;
      limit?: number;
      offset?: number;
      parent?: string;
      parentPath?: string;
      typeFilter?: string;
    },
    customTimeout?: number,
    cancellation?: CancellationInput,
  ): Promise<any[]> {
    const { signal, dispose } = toAbortSignal(cancellation);
    try {
      throwIfCancelled(signal);
      const result = await this.callMcpTool(
        "genexus_list_objects",
        {
          ...(options?.filter ? { filter: options.filter } : {}),
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
          ...(options?.offset !== undefined ? { offset: options.offset } : {}),
          ...(options?.parent !== undefined ? { parent: options.parent } : {}),
          ...(options?.parentPath !== undefined ? { parentPath: options.parentPath } : {}),
          ...(options?.typeFilter ? { typeFilter: options.typeFilter } : {}),
        },
        customTimeout,
        signal,
      );
      throwIfCancelled(signal);

      throwIfMcpError(result);

      const entries = Array.isArray(result)
        ? result
        : Array.isArray(result?.results)
          ? result.results
          : [];

      const pageMeta = extractListObjectsPageMeta(result);
      if (Object.values(pageMeta).some((v) => v !== undefined && v !== false)) {
        Object.defineProperty(entries, LIST_OBJECTS_PAGE_META, {
          value: pageMeta,
          enumerable: false,
          configurable: true,
        });
      }

      return entries;
    } finally {
      dispose();
    }
  }

  public async browseObjects(
    parentPath: string,
    cancellation?: CancellationInput,
  ): Promise<any[]> {
    const { signal, dispose } = toAbortSignal(cancellation);
    try {
      throwIfCancelled(signal);

      const parentName = parentPath.length > 0
        ? parentPath.split("/").filter((segment) => segment.length > 0).pop() ?? ROOT_PARENT_NAME
        : ROOT_PARENT_NAME;
      const normalizeQueryResults = (result: any): any[] =>
        Array.isArray(result?.results)
          ? result.results
          : Array.isArray(result)
            ? result
            : [];

      const getEntryKey = getBrowseEntryKey;
      const sortEntries = sortBrowseEntries;
      const dedupeEntries = dedupeBrowseEntries;

      const loadTypedQueries = (
        query: string,
        typeFilters: string[],
        timeoutMs: number,
        options?: {
          continueOnError?: boolean;
          stopOnFirstMatch?: boolean;
          scopeLabel?: string;
          concurrency?: number;
        },
      ): Promise<any[]> =>
        runBoundedTypedQueries(
          typeFilters,
          (typeFilter, activeSignal) =>
            this.queryObjects(
              query,
              BROWSE_QUERY_LIMIT,
              timeoutMs,
              { typeFilter },
              activeSignal,
            ),
          {
            ...options,
            signal,
          },
        );

      const isRootEntry = (entry: any): boolean => {
        if (typeof entry?.parentPath === "string") {
          return entry.parentPath.trim().length === 0;
        }
        const entryParent =
          typeof entry?.parent === "string" ? entry.parent.trim() : "";
        return entryParent.length === 0 || entryParent === ROOT_PARENT_NAME;
      };

      const isDirectChild = (entry: any): boolean => {
        if (!entry?.name || !entry?.type) {
          return false;
        }

        if (typeof entry?.parentPath === "string") {
          return entry.parentPath.trim() === parentPath;
        }

        const entryParent =
          typeof entry?.parent === "string" ? entry.parent.trim() : "";

        if (parentPath.length === 0) {
          return entryParent.length === 0 || entryParent === ROOT_PARENT_NAME;
        }

        // Nested parent: a name-only match is ambiguous across modules
        // (e.g. ModuloA/Procs vs ModuloB/Procs). Require parentPath to disambiguate.
        if (parentPath.includes("/")) {
          return false;
        }

        return entryParent === parentName;
      };

      const loadChildrenFromStructuralList = async (): Promise<any[]> => {
        const collected: any[] = [];
        const seenKeys = new Set<string>();
        let offset = 0;
        let pageNumber = 0;

        while (true) {
          throwIfCancelled(signal);
          pageNumber++;
          const entries = await this.listObjects(
            {
              parent: parentName,
              parentPath,
              limit: BROWSE_QUERY_LIMIT,
              offset,
            },
            120000,
            signal,
          );
          throwIfCancelled(signal);

          if (!Array.isArray(entries) || entries.length === 0) {
            break;
          }

          const normalizedPage = dedupeEntries(entries).filter((entry) =>
            isDirectChild(entry),
          );

          let pageAdded = 0;
          for (const entry of normalizedPage) {
            const key = getEntryKey(entry);
            if (seenKeys.has(key)) {
              continue;
            }

            seenKeys.add(key);
            collected.push(entry);
            pageAdded++;
          }

          if (pageNumber > 1 && pageAdded > 0) {
            Logger.warn(
              `[GxFS] Structural list page ${pageNumber} added ${pageAdded} child(ren) for ${parentName}.`,
            );
          }

          if (entries.length < BROWSE_QUERY_LIMIT) {
            break;
          }

          if (pageAdded === 0) {
            Logger.warn(
              `[GxFS] Structural list pagination stalled for ${parentName} at offset ${offset}. Aborting further page fetches to avoid an infinite loop.`,
            );
            break;
          }

          offset += BROWSE_QUERY_LIMIT;
        }

        const normalized = sortEntries(collected);

        if (normalized.length > 0) {
          Logger.warn(
            `[GxFS] Structural list resolved ${normalized.length} child(ren) for ${parentName}.`,
          );
        }

        return normalized;
      };

      const loadRootFallback = async (): Promise<any[]> => {
        throwIfCancelled(signal);
        Logger.warn(
          `[GxFS] Falling back to bounded root enumeration after direct root browse failed or returned no items.`,
        );

        const rootContainerTypes = ["Folder", "Module"];
        const rootLeafTypes = BROWSE_FALLBACK_TYPES.filter(
          (typeFilter) => !rootContainerTypes.includes(typeFilter),
        );

        const containerEntries = (
          await loadTypedQueries(
            "@quick",
            rootContainerTypes,
            45000,
            {
              continueOnError: true,
              scopeLabel: "root container fallback",
            },
          )
        ).filter(isRootEntry);

        throwIfCancelled(signal);

        const leafEntries = (
          await loadTypedQueries(
            "@quick",
            rootLeafTypes,
            30000,
            {
              continueOnError: true,
              stopOnFirstMatch: false,
              scopeLabel: "root leaf fallback",
            },
          )
        ).filter(isRootEntry);

        const combinedEntries = dedupeEntries([
          ...containerEntries,
          ...leafEntries,
        ]);

        if (combinedEntries.length > 0) {
          Logger.warn(
            `[GxFS] Root fallback resolved ${combinedEntries.length} root item(s), including ${containerEntries.length} container(s).`,
          );
        }

        return combinedEntries;
      };

      let rootFallbackAttempted = false;
      let rootFallbackResult: any[] = [];
      const runRootFallbackOnce = async (): Promise<any[]> => {
        throwIfCancelled(signal);
        if (rootFallbackAttempted) {
          return rootFallbackResult;
        }
        rootFallbackAttempted = true;
        rootFallbackResult = await loadRootFallback();
        return rootFallbackResult;
      };

      try {
        const structuralChildren = await loadChildrenFromStructuralList();
        if (structuralChildren.length > 0) {
          return structuralChildren;
        }
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          throw error;
        }
        Logger.warn(
          `[GxFS] Structural list failed for ${parentName}: ${error instanceof Error ? error.message : String(error)}. Falling back to search-based browse.`,
        );
      }

      if (parentName === ROOT_PARENT_NAME) {
        const fallbackObjects = await runRootFallbackOnce();
        if (fallbackObjects.length > 0) {
          Logger.warn(
            `[GxFS] Root browse resolved immediately via fallback query with ${fallbackObjects.length} container(s).`,
          );
          return fallbackObjects;
        }
      }

      let result: any;
      try {
        throwIfCancelled(signal);
        const scopedQuery = parentPath.length === 0
          ? "@quick"
          : `parentPath:"${parentPath}" @quick`;
        result = await this.queryObjects(
          scopedQuery,
          BROWSE_QUERY_LIMIT,
          90000,
          undefined,
          signal,
        );
        throwIfCancelled(signal);
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          throw error;
        }
        if (parentPath.length === 0) {
          const fallbackObjects = await runRootFallbackOnce();
          if (fallbackObjects.length > 0) {
            Logger.warn(
              `[GxFS] Root browse failed with '${error instanceof Error ? error.message : String(error)}'; recovered ${fallbackObjects.length} root containers via fallback query.`,
            );
            return fallbackObjects;
          }
        }
        throw error;
      }

      if (hasMcpError(result)) {
        const extracted = extractMcpError(result);
        const errorMessage = extracted.error || extracted.message || "";
        if (parentPath.length === 0 && /timeout gateway/i.test(errorMessage)) {
          const fallbackObjects = await runRootFallbackOnce();
          if (fallbackObjects.length > 0) {
            Logger.warn(
              `[GxFS] Root browse timed out; recovered ${fallbackObjects.length} root containers via fallback query.`,
            );
            return fallbackObjects;
          }
        }
        throwIfMcpError(result);
      }

      const objects = parentPath.length === 0
        ? normalizeQueryResults(result).filter((entry) => isRootEntry(entry))
        : normalizeQueryResults(result);

      if (parentPath.length === 0 && objects.length === 0) {
        const fallbackObjects = await runRootFallbackOnce();
        if (fallbackObjects.length > 0) {
          Logger.warn(
            `[GxFS] Root browse returned 0 objects; recovered ${fallbackObjects.length} root containers via fallback query.`,
          );
          return fallbackObjects;
        }
      }

      if (!(result?.isTruncated === true)) {
        return objects;
      }

      if (parentPath.length === 0) {
        const fallbackObjects = await runRootFallbackOnce();
        if (fallbackObjects.length > 0) {
          Logger.warn(
            `[GxFS] Root browse used fallback after truncated result and recovered ${fallbackObjects.length} item(s).`,
          );
        }
        return fallbackObjects;
      }

      return loadTypedQueries(
        `parentPath:"${parentPath}" @quick`,
        BROWSE_FALLBACK_TYPES,
        90000,
        {
          scopeLabel: `typed child browse for ${parentPath}`,
        },
      );
    } finally {
      dispose();
    }
  }

  public async readObjectVariables(
    name: string,
    customTimeout?: number,
    signal?: AbortSignal,
  ): Promise<any[]> {
    throwIfCancelled(signal);
    const result = await this.readMcpResource(
      `genexus://objects/${name}/variables`,
      customTimeout,
      signal,
    );
    if (Array.isArray(result)) {
      return result;
    }
    const payload = unwrapMcpResponsePayload(result);
    if (payload && Array.isArray(payload.variables)) {
      return payload.variables;
    }
    return [];
  }

  public async readAttributeMetadata(
    name: string,
    customTimeout?: number,
    signal?: AbortSignal,
  ): Promise<any> {
    throwIfCancelled(signal);
    return this.readMcpResource(`genexus://attributes/${name}`, customTimeout, signal);
  }

  public async inspectObject(
    name: string,
    include?: string[],
    customTimeout?: number,
  ): Promise<any> {
    return this.callMcpTool(
      "genexus_inspect",
      include && include.length > 0 ? { name, include } : { name },
      customTimeout,
    );
  }

  public async analyzeObject(
    name: string,
    mode: string,
    customTimeout?: number,
  ): Promise<any> {
    return this.callMcpTool("genexus_analyze", { name, mode }, customTimeout);
  }

  public async getStructure(
    name: string,
    action: "get_visual" | "update_visual" | "get_indexes" | "get_logic",
    payload?: any,
    customTimeout?: number,
  ): Promise<any> {
    return this.callMcpTool(
      "genexus_structure",
      payload === undefined ? { action, name } : { action, name, payload },
      customTimeout,
    );
  }

  public async formatCode(code: string, customTimeout?: number): Promise<any> {
    return this.callMcpTool("genexus_format", { code }, customTimeout);
  }

  public async refactor(
    args: {
      action: string;
      target?: string;
      newName?: string;
      objectName?: string;
      type?: string;
      dryRun?: boolean;
      code?: string;
      procedureName?: string;
    },
    customTimeout?: number,
  ): Promise<any> {
    return this.callMcpTool("genexus_refactor", args, customTimeout);
  }

  public clearDirCache(): void {
    this._cache.clearDirectoryCache();
    this._emitter.fire([
      {
        type: vscode.FileChangeType.Changed,
        uri: vscode.Uri.from({ scheme: GX_SCHEME, path: "/" }),
      },
    ]);
  }

  createDirectory(_uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions("Not supported");
  }
  delete(_uri: vscode.Uri, _options: { recursive: boolean }): void {
    throw vscode.FileSystemError.NoPermissions("Not supported");
  }
  rename(
    _oldUri: vscode.Uri,
    _newUri: vscode.Uri,
    _options: { overwrite: boolean },
  ): void {
    throw vscode.FileSystemError.NoPermissions("Not supported");
  }
  copy(
    _source: vscode.Uri,
    _destination: vscode.Uri,
    _options: { overwrite: boolean },
  ): void {
    throw vscode.FileSystemError.NoPermissions("Not supported");
  }
}
