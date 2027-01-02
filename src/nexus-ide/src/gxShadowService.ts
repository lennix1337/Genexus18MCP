import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { Logger } from "./utils/Logger";
import * as crypto from "crypto";
import {
  TYPE_SUFFIX,
  GxFileSystemProvider,
  ListObjectsPageMeta,
  dedupeBrowseEntries,
  extractListObjectsPageMeta,
  getBrowseEntryKey,
  getListObjectsPageMeta,
  sortBrowseEntries,
} from "./gxFileSystem";
import {
  GxUriParser,
  HydrationState,
  MirrorIndexEntry,
  PersistedHydrationState,
  isPersistedHydrationState,
} from "./utils/GxUriParser";
import { GxGatewayClient } from "./infra/GxGatewayClient";
import {
  McpErrorPayload,
  extractMcpError,
  formatMcpErrorMessage,
  hasMcpError,
  throwIfMcpError,
} from "./utils/McpErrorFormatter";
import { COMMAND_RETRY_HYDRATION, ROOT_PARENT_NAME } from "./constants";
import {
  CancellationInput,
  isAbortError,
  throwIfCancelled,
  toAbortSignal,
} from "./utils/cancellation";
import { runBoundedTasks } from "./utils/boundedConcurrency";

const PLACEHOLDER_PREFIX = "// GXMCP_PLACEHOLDER:";
const INDEX_FILE = ".gx_index.json";
const CONTAINER_INDEX_FILE = ".gx_containers.json";
export const MIRROR_FORMAT_MARKER_FILE = ".gx_mirror_format.json";
export const CURRENT_MIRROR_FORMAT_VERSION = 1;
const LEGACY_TYPE_SUFFIXES = new Set<string>(Object.values(TYPE_SUFFIX));
const DEFAULT_CATALOG_PAGE_SIZE = 500;
const MIN_CATALOG_PAGE_SIZE = 25;
const CATALOG_LIST_TIMEOUT_MS = 120000;
export const DEFAULT_MATERIALIZATION_CONCURRENCY = 32;
export const DEFAULT_INDEX_FLUSH_DEBOUNCE_MS = 150;
const EVENT_LOOP_YIELD_BUDGET_MS = 4;

export { HydrationState, PersistedHydrationState };

export type HydrationResultStatus = "hydrated" | "failed" | "skipped";

export interface HydrationResult {
  status: HydrationResultStatus;
  ok: boolean;
  target?: string;
  objectName?: string;
  objectType?: string;
  part?: string;
  errorMessage?: string;
  errorCode?: string;
  errorPayload?: McpErrorPayload;
  isTimeout?: boolean;
  isBackendUnreachable?: boolean;
  rawError?: unknown;
}

export type SyncToKbStatus = "synced" | "blocked" | "skipped" | "error";

export interface GxShadowServiceOptions {
  materializationConcurrency?: number;
  indexFlushDebounceMs?: number;
}

function isHydrationTimeoutError(error: unknown, payload: McpErrorPayload): boolean {
  const combined = [
    error instanceof Error ? error.message : typeof error === "string" ? error : "",
    payload.code ?? "",
    payload.error ?? "",
    payload.message ?? "",
    payload.details ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return (
    combined.includes("timeout") ||
    combined.includes("timed out") ||
    combined.includes("etimedout")
  );
}

function isBackendUnreachableError(error: unknown, payload: McpErrorPayload): boolean {
  const combined = [
    error instanceof Error ? error.message : typeof error === "string" ? error : "",
    payload.code ?? "",
    payload.error ?? "",
    payload.message ?? "",
    payload.details ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return (
    combined.includes("econnrefused") ||
    combined.includes("econnreset") ||
    combined.includes("enotfound") ||
    combined.includes("fetch failed") ||
    combined.includes("socket hang up") ||
    combined.includes("unable to connect")
  );
}

const PATH_COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function sortByPathAsync<T extends { path: string }>(
  entries: readonly T[],
  signal?: AbortSignal,
): Promise<T[]> {
  const result = entries.slice();
  if (result.length <= 512) {
    result.sort((a, b) => PATH_COLLATOR.compare(a.path, b.path));
    return result;
  }

  let sliceStartedAt = Date.now();
  const runSize = 256;
  for (let start = 0; start < result.length; start += runSize) {
    throwIfCancelled(signal);
    const end = Math.min(start + runSize, result.length);
    const slice = result.slice(start, end);
    slice.sort((a, b) => PATH_COLLATOR.compare(a.path, b.path));
    for (let i = 0; i < slice.length; i++) {
      result[start + i] = slice[i];
    }
    if (Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
      await yieldToEventLoop();
      sliceStartedAt = Date.now();
    }
  }

  let src = result;
  let dst = new Array<T>(result.length);
  for (let width = runSize; width < result.length; width *= 2) {
    for (let left = 0; left < result.length; left += width * 2) {
      throwIfCancelled(signal);
      const mid = Math.min(left + width, result.length);
      const right = Math.min(left + width * 2, result.length);
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        if (PATH_COLLATOR.compare(src[i].path, src[j].path) <= 0) {
          dst[k++] = src[i++];
        } else {
          dst[k++] = src[j++];
        }
      }
      while (i < mid) dst[k++] = src[i++];
      while (j < right) dst[k++] = src[j++];

      if (Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
        await yieldToEventLoop();
        sliceStartedAt = Date.now();
      }
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }

  return src;
}

async function stringifyJsonArrayAsync<T>(
  entries: readonly T[],
  signal?: AbortSignal,
): Promise<string> {
  if (entries.length === 0) {
    return "[]";
  }

  const formattedItems = new Array<string>(entries.length);
  let sliceStartedAt = Date.now();
  for (let i = 0; i < entries.length; i++) {
    formattedItems[i] = JSON.stringify(entries[i], null, 2).replace(/^/gm, "  ");
    if ((i & 127) === 127 && Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
      throwIfCancelled(signal);
      await yieldToEventLoop();
      sliceStartedAt = Date.now();
    }
  }

  return `[\n${formattedItems.join(",\n")}\n]`;
}

type CatalogEntry = {
  name: string;
  type: string;
  parent?: string;
  path: string;
  parentPath: string;
};

type ContainerIndexEntry = {
  type: string;
  name: string;
  path: string;
  parentPath?: string;
};

type HydrationTargetInfo = {
  type: string;
  name: string;
  part: string;
};

type MaterializationProgress = {
  currentParent: string;
  directoriesCreated: number;
  filesPrepared: number;
};

export class GxShadowService {
  private _shadowRoot: string;
  private _baseUrl: string;
  private _gateway: GxGatewayClient;
  private _fileHashes = new Map<string, string>();
  private _fileContentCache = new Map<string, string>();
  private _hydrationStates = new Map<string, HydrationState>();
  private _hydratingSaveWarnings = new Map<string, string>();
  private readonly MAX_HASHES = 500;
  private readonly _materializationConcurrency: number;
  private readonly _indexFlushDebounceMs: number;
  private _mirrorIndexFlushTimer: NodeJS.Timeout | undefined;
  private _mirrorIndexDirty = false;
  private _mirrorIndexEpoch = 0;
  private _activeFlushPromise: Promise<void> | null = null;
  private _activeFlushAbortController: AbortController | undefined;
  private _indexWriteQueue: Promise<void> = Promise.resolve();

  constructor(baseUrl: string, shadowRoot?: string, options?: GxShadowServiceOptions) {
    this._baseUrl = baseUrl;
    this._gateway = new GxGatewayClient(baseUrl);
    this._shadowRoot = shadowRoot || this.resolveShadowRoot();
    const configuredConcurrency = options?.materializationConcurrency;
    this._materializationConcurrency =
      typeof configuredConcurrency === "number" &&
      Number.isFinite(configuredConcurrency) &&
      configuredConcurrency >= 1
        ? Math.floor(configuredConcurrency)
        : DEFAULT_MATERIALIZATION_CONCURRENCY;
    const configuredDebounceMs = options?.indexFlushDebounceMs;
    this._indexFlushDebounceMs =
      typeof configuredDebounceMs === "number" &&
      Number.isFinite(configuredDebounceMs) &&
      configuredDebounceMs >= 0
        ? Math.floor(configuredDebounceMs)
        : DEFAULT_INDEX_FLUSH_DEBOUNCE_MS;

    if (!fs.existsSync(this._shadowRoot)) {
      fs.mkdirSync(this._shadowRoot, { recursive: true });
    }

    GxUriParser.configureShadowRoot(this._shadowRoot);
    // Saves can arrive before bootstrap; an unloaded index would be flushed over the one on disk.
    GxUriParser.loadMirrorIndex(this._shadowRoot);
  }

  private resolveShadowRoot(): string {
    let workspaceRoot = vscode.workspace.workspaceFolders?.find(
      (f) => f.uri.scheme === "file",
    )?.uri.fsPath;

    if (workspaceRoot && path.basename(workspaceRoot).toLowerCase() === ".gx_mirror") {
      return workspaceRoot;
    }

    if (!workspaceRoot || workspaceRoot.startsWith("genexus")) {
      // Previously this walked up from __dirname looking for .git/Genexus18MCP.sln
      // to guess a monorepo root when no workspace is open. That guess only makes
      // sense in the dev checkout; in a packaged install there is no repo to find,
      // so inventing a "root" here would be meaningless (and GxShadowService has
      // no vscode.ExtensionContext to gate this on reliably - extension.ts already
      // resolves shadowRoot from context.extensionPath before ever calling here,
      // so this branch is not exercised by any production or dev caller today).
      // Fall back to cwd rather than guess a repo root that may not exist.
      if (!workspaceRoot) workspaceRoot = process.cwd();
    }

    return path.join(workspaceRoot, ".gx_mirror");
  }

  private rememberFile(shadowPath: string, content: Uint8Array | string): void {
    const buffer =
      typeof content === "string"
        ? Buffer.from(content, "utf8")
        : Buffer.from(content);
    const hash = crypto.createHash("sha256").update(buffer).digest("hex");
    const strContent =
      typeof content === "string"
        ? content
        : new TextDecoder().decode(content);

    if (this._fileHashes.size >= this.MAX_HASHES) {
      const firstKey = this._fileHashes.keys().next().value;
      if (firstKey) {
        this._fileHashes.delete(firstKey);
        this._fileContentCache.delete(firstKey);
      }
    }

    this._fileHashes.set(shadowPath, hash);
    this._fileContentCache.set(shadowPath, strContent);
  }

  private writeTrackedFile(shadowPath: string, content: Uint8Array | string): void {
    const buffer =
      typeof content === "string"
        ? Buffer.from(content, "utf8")
        : Buffer.from(content);

    this.rememberFile(shadowPath, buffer);

    const dir = path.dirname(shadowPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const tmpPath = `${shadowPath}.tmp`;
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, shadowPath);
  }

  private getContainerDisplayName(
    name: string,
    type: string,
    siblingNames: Set<string>,
  ): string {
    const lowered = name.toLowerCase();

    const isReserved =
      lowered === ".git" ||
      lowered === ".vscode" ||
      lowered === ".github" ||
      lowered === ".antigravity";

    if (!isReserved && !siblingNames.has(lowered)) {
      siblingNames.add(lowered);
      return name;
    }

    const decorated = `${name} [${type}]`;
    siblingNames.add(decorated.toLowerCase());
    return decorated;
  }

  private getObjectFileName(obj: { name: string; type: string }, part = "Source"): string {
    const partSuffix = part === "Source" ? "" : `.${part}`;
    return `${obj.name}${partSuffix}.gx`;
  }

  private getLegacyObjectFileName(
    obj: { name: string; type: string },
    part = "Source",
  ): string | null {
    const suffix = TYPE_SUFFIX[obj.type];
    if (!suffix) {
      return null;
    }

    const partSuffix = part === "Source" ? "" : `.${part}`;
    return `${obj.name}.${suffix}${partSuffix}.gx`;
  }

  private buildPlaceholder(obj: { name: string; type: string }, part = "Source"): string {
    return `${PLACEHOLDER_PREFIX}${obj.type}:${obj.name}:${part}\n`;
  }

  private getIndexPath(): string {
    return path.join(this._shadowRoot, INDEX_FILE);
  }

  private getContainerIndexPath(): string {
    return path.join(this._shadowRoot, CONTAINER_INDEX_FILE);
  }

  private getFormatMarkerPath(): string {
    return path.join(this._shadowRoot, MIRROR_FORMAT_MARKER_FILE);
  }

  private async hasCurrentFormatMarkerAsync(): Promise<boolean> {
    const markerPath = this.getFormatMarkerPath();
    try {
      const raw = await fs.promises.readFile(markerPath, "utf8");
      const parsed = JSON.parse(raw);
      return (
        Boolean(parsed) &&
        typeof parsed === "object" &&
        (parsed as { version?: unknown }).version === CURRENT_MIRROR_FORMAT_VERSION
      );
    } catch {
      return false;
    }
  }

  private async writeFormatMarkerAsync(signal?: AbortSignal): Promise<void> {
    const payload = `${JSON.stringify({ version: CURRENT_MIRROR_FORMAT_VERSION })}\n`;
    await this.writeAtomicFileAsync(this.getFormatMarkerPath(), payload, signal);
  }

  private normalizeHydrationKey(filePath: string): string {
    return path.resolve(filePath).toLowerCase();
  }

  private tryToRelativeShadowPath(targetPath: string): string | null {
    const resolvedRoot = path.resolve(this._shadowRoot);
    const resolvedTarget = path.resolve(targetPath);
    const rootWithSep = resolvedRoot.endsWith(path.sep)
      ? resolvedRoot
      : resolvedRoot + path.sep;
    if (
      resolvedTarget.toLowerCase() !== resolvedRoot.toLowerCase() &&
      !resolvedTarget.toLowerCase().startsWith(rootWithSep.toLowerCase())
    ) {
      return null;
    }
    return path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, "/");
  }

  public getHydrationState(filePath: string): HydrationState | undefined {
    const key = this.normalizeHydrationKey(filePath);
    const inMemory = this._hydrationStates.get(key);
    if (inMemory !== undefined) {
      return inMemory;
    }

    const relativePath = this.tryToRelativeShadowPath(filePath);
    if (!relativePath) {
      return undefined;
    }

    const indexed = GxUriParser.getMirrorEntryByPath(relativePath);
    if (indexed && isPersistedHydrationState(indexed.hydrationState)) {
      this._hydrationStates.set(key, indexed.hydrationState);
      return indexed.hydrationState;
    }

    return undefined;
  }

  public setHydrationState(
    filePath: string,
    state: HydrationState,
    options?: { persist?: boolean },
  ): void {
    const key = this.normalizeHydrationKey(filePath);
    this._hydrationStates.set(key, state);
    if (state !== "hydrating") {
      this._hydratingSaveWarnings.delete(key);
    }

    if (options?.persist === false || state === "hydrating") {
      return;
    }

    const relativePath = this.tryToRelativeShadowPath(filePath);
    if (!relativePath) {
      return;
    }

    if (GxUriParser.updateMirrorEntryHydrationState(relativePath, state)) {
      this.scheduleMirrorIndexFlush();
    }
  }

  public isHydrated(filePath: string): boolean {
    return this.getHydrationState(filePath) === "hydrated";
  }

  public canSyncToKB(filePath: string): boolean {
    const state = this.getHydrationState(filePath);
    return state === undefined || state === "hydrated";
  }

  private toRelativeShadowPath(targetPath: string): string {
    return path.relative(this._shadowRoot, targetPath).replace(/\\/g, "/");
  }

  private buildIndexEntry(
    filePath: string,
    obj: { name: string; type: string; parentPath?: string; path?: string },
    part = "Source",
    hydrationState?: PersistedHydrationState,
  ): MirrorIndexEntry {
    const entry: MirrorIndexEntry = {
      type: obj.type,
      name: obj.name,
      part,
      path: this.toRelativeShadowPath(filePath),
      parentPath: obj.parentPath,
      containerPath: obj.path,
    };
    if (hydrationState !== undefined) {
      entry.hydrationState = hydrationState;
    }
    return entry;
  }

  private async writeAtomicFileAsync(
    targetPath: string,
    content: Uint8Array | string,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfCancelled(signal);
    const buffer =
      typeof content === "string"
        ? Buffer.from(content, "utf8")
        : Buffer.from(content);

    const dir = path.dirname(targetPath);
    await fs.promises.mkdir(dir, { recursive: true });
    throwIfCancelled(signal);

    const tmpPath = `${targetPath}.tmp`;
    await fs.promises.writeFile(tmpPath, buffer);
    if (signal?.aborted) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      throwIfCancelled(signal);
    }
    await fs.promises.rename(tmpPath, targetPath);
  }

  private async writeTrackedFileAsync(
    shadowPath: string,
    content: Uint8Array | string,
  ): Promise<void> {
    const buffer =
      typeof content === "string"
        ? Buffer.from(content, "utf8")
        : Buffer.from(content);

    this.rememberFile(shadowPath, buffer);
    await this.writeAtomicFileAsync(shadowPath, buffer);
  }

  private async writePlaceholderFile(filePath: string, content: string): Promise<boolean> {
    try {
      await fs.promises.writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        return false;
      }
      throw error;
    }
  }

  private resolveMaterializedHydrationState(
    filePath: string,
    createdPlaceholder: boolean,
    previousStates: ReadonlyMap<string, PersistedHydrationState>,
  ): PersistedHydrationState {
    if (createdPlaceholder) {
      this._hydrationStates.set(this.normalizeHydrationKey(filePath), "unhydrated");
      return "unhydrated";
    }

    const relativeKey = this.toRelativeShadowPath(filePath).toLowerCase();
    const previous = previousStates.get(relativeKey);
    const resolved: PersistedHydrationState =
      previous === "hydrated"
        ? "hydrated"
        : previous === "unhydrated" || previous === "failed"
          ? "unhydrated"
          : this.isPlaceholder(filePath)
            ? "unhydrated"
            : "hydrated";

    this._hydrationStates.set(this.normalizeHydrationKey(filePath), resolved);
    return resolved;
  }

  private enqueueMirrorIndexWrite(task: () => Promise<void>): Promise<void> {
    const run = this._indexWriteQueue.then(task, task);
    this._indexWriteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private scheduleMirrorIndexFlush(): void {
    this._mirrorIndexDirty = true;
    if (this._mirrorIndexFlushTimer) {
      clearTimeout(this._mirrorIndexFlushTimer);
    }
    this._mirrorIndexFlushTimer = setTimeout(() => {
      this._mirrorIndexFlushTimer = undefined;
      void this.runMirrorIndexFlushLoop().catch((error) => {
        if (!isAbortError(error)) {
          Logger.error(`[GxShadow] Debounced mirror index flush failed: ${error}`);
        }
      });
    }, this._indexFlushDebounceMs);
    this._mirrorIndexFlushTimer.unref?.();
  }

  private cancelPendingMirrorIndexFlush(): void {
    this._mirrorIndexEpoch++;
    if (this._mirrorIndexFlushTimer) {
      clearTimeout(this._mirrorIndexFlushTimer);
      this._mirrorIndexFlushTimer = undefined;
    }
    this._mirrorIndexDirty = false;
    if (this._activeFlushAbortController) {
      this._activeFlushAbortController.abort();
      this._activeFlushAbortController = undefined;
    }
  }

  private async cancelPendingMirrorIndexFlushAsync(): Promise<void> {
    this.cancelPendingMirrorIndexFlush();
    if (this._activeFlushPromise) {
      try {
        await this._activeFlushPromise;
      } catch {
        // Expected when an active debounced flush is aborted.
      }
    }
    await this._indexWriteQueue;
  }

  private runMirrorIndexFlushLoop(): Promise<void> {
    if (this._activeFlushPromise) {
      return this._activeFlushPromise;
    }

    const loopPromise = (async () => {
      while (this._mirrorIndexDirty && !this._mirrorIndexFlushTimer) {
        const epoch = this._mirrorIndexEpoch;
        this._mirrorIndexDirty = false;
        const snapshot = GxUriParser.getMirrorIndexSnapshot();
        const abortController = new AbortController();
        this._activeFlushAbortController = abortController;
        try {
          await this.enqueueMirrorIndexWrite(async () => {
            if (this._mirrorIndexEpoch !== epoch || abortController.signal.aborted) {
              return;
            }
            await this.writeMirrorIndexAsync(snapshot, abortController.signal, {
              updateInMemoryIndex: false,
            });
          });
        } catch (error) {
          if (!isAbortError(error)) {
            throw error;
          }
        } finally {
          if (this._activeFlushAbortController === abortController) {
            this._activeFlushAbortController = undefined;
          }
        }
      }
    })().finally(() => {
      if (this._activeFlushPromise === loopPromise) {
        this._activeFlushPromise = null;
      }
    });

    this._activeFlushPromise = loopPromise;
    return loopPromise;
  }

  public async flushMirrorIndex(): Promise<void> {
    if (this._mirrorIndexFlushTimer) {
      clearTimeout(this._mirrorIndexFlushTimer);
      this._mirrorIndexFlushTimer = undefined;
    }

    while (this._mirrorIndexDirty || this._activeFlushPromise) {
      if (this._mirrorIndexFlushTimer) {
        clearTimeout(this._mirrorIndexFlushTimer);
        this._mirrorIndexFlushTimer = undefined;
      }
      if (this._activeFlushPromise) {
        await this._activeFlushPromise;
      } else if (this._mirrorIndexDirty) {
        await this.runMirrorIndexFlushLoop();
      }
    }

    await this._indexWriteQueue;
  }

  private async writeMirrorIndexAsync(
    entries: MirrorIndexEntry[],
    signal?: AbortSignal,
    options?: { updateInMemoryIndex?: boolean },
  ): Promise<void> {
    const updateInMemoryIndex = options?.updateInMemoryIndex ?? true;
    const indexPath = this.getIndexPath();
    const sorted = await sortByPathAsync(entries, signal);
    const serialized = await stringifyJsonArrayAsync(sorted, signal);
    throwIfCancelled(signal);
    await this.writeAtomicFileAsync(indexPath, serialized, signal);
    if (!updateInMemoryIndex) {
      return;
    }
    GxUriParser.clearMirrorIndex();
    let sliceStartedAt = Date.now();
    for (let i = 0; i < sorted.length; i++) {
      GxUriParser.registerMirrorEntry(sorted[i]);
      if ((i & 255) === 255 && Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
        await yieldToEventLoop();
        sliceStartedAt = Date.now();
      }
    }
  }

  private async writeContainerIndexAsync(
    entries: ContainerIndexEntry[],
    signal?: AbortSignal,
  ): Promise<void> {
    const indexPath = this.getContainerIndexPath();
    const sorted = await sortByPathAsync(entries, signal);
    const serialized = await stringifyJsonArrayAsync(sorted, signal);
    throwIfCancelled(signal);
    await this.writeAtomicFileAsync(indexPath, serialized);
  }

  private async hasContainerIndexAsync(): Promise<boolean> {
    const indexPath = this.getContainerIndexPath();
    try {
      const raw = await fs.promises.readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      Logger.warn(`[Nexus IDE] Container index at ${indexPath} is unreadable or corrupt: ${e}`);
      return false;
    }
  }

  private findIndexedShadowPath(
    obj: { name: string; type: string },
    part = "Source",
  ): string | null {
    const mirrorPath = GxUriParser.findMirrorPath(obj.type, obj.name, part);
    if (!mirrorPath || !fs.existsSync(mirrorPath)) {
      return null;
    }

    const canonicalPath = this.resolveCanonicalShadowPath(
      path.dirname(mirrorPath),
      obj,
      part,
    );

    return canonicalPath && fs.existsSync(canonicalPath) ? canonicalPath : mirrorPath;
  }

  private resolveCanonicalShadowPath(
    targetDir: string,
    obj: { name: string; type: string },
    part = "Source",
  ): string | null {
    const relativeDir = path.relative(this._shadowRoot, targetDir);
    const canonicalPath = GxUriParser.resolveWithinRoot(
      this._shadowRoot,
      relativeDir,
      this.getObjectFileName(obj, part),
    );
    if (!canonicalPath) {
      Logger.warn(
        `[GxShadow] Rejected unsafe canonical shadow path for ${obj.type}:${obj.name} (part=${part}).`,
      );
      return null;
    }

    const legacyName = this.getLegacyObjectFileName(obj, part);
    const legacyPath = legacyName
      ? GxUriParser.resolveWithinRoot(this._shadowRoot, relativeDir, legacyName)
      : null;

    if (legacyPath && fs.existsSync(legacyPath)) {
      if (!fs.existsSync(canonicalPath)) {
        fs.renameSync(legacyPath, canonicalPath);
      } else {
        const canonicalContent = fs.readFileSync(canonicalPath, "utf8");
        const legacyContent = fs.readFileSync(legacyPath, "utf8");
        const canonicalIsPlaceholder = canonicalContent.startsWith(PLACEHOLDER_PREFIX);
        const legacyIsPlaceholder = legacyContent.startsWith(PLACEHOLDER_PREFIX);

        let preferredContent = canonicalContent;
        if (canonicalIsPlaceholder && !legacyIsPlaceholder) {
          preferredContent = legacyContent;
        } else if (!legacyIsPlaceholder) {
          const canonicalMtime = fs.statSync(canonicalPath).mtimeMs;
          const legacyMtime = fs.statSync(legacyPath).mtimeMs;
          if (legacyMtime > canonicalMtime) {
            preferredContent = legacyContent;
          }
        }

        if (preferredContent != canonicalContent) {
          this.writeTrackedFile(canonicalPath, preferredContent);
        }

        fs.unlinkSync(legacyPath);
      }
    }

    return canonicalPath;
  }

  private async listExistingDirEntries(dirPath: string): Promise<Set<string>> {
    try {
      const names = await fs.promises.readdir(dirPath);
      return new Set(names.map((name) => name.toLowerCase()));
    } catch {
      return new Set<string>();
    }
  }

  private async resolveCanonicalShadowPathAsync(
    targetDir: string,
    obj: { name: string; type: string },
    part = "Source",
    existingDirEntries: Set<string> | null = null,
  ): Promise<string | null> {
    const relativeDir = path.relative(this._shadowRoot, targetDir);
    const canonicalName = this.getObjectFileName(obj, part);
    const canonicalPath = GxUriParser.resolveWithinRoot(
      this._shadowRoot,
      relativeDir,
      canonicalName,
    );
    if (!canonicalPath) {
      Logger.warn(
        `[GxShadow] Rejected unsafe canonical shadow path for ${obj.type}:${obj.name} (part=${part}).`,
      );
      return null;
    }

    if (!existingDirEntries || existingDirEntries.size === 0) {
      return canonicalPath;
    }

    const legacyName = this.getLegacyObjectFileName(obj, part);
    if (!legacyName || !existingDirEntries.has(legacyName.toLowerCase())) {
      return canonicalPath;
    }

    const legacyPath = GxUriParser.resolveWithinRoot(
      this._shadowRoot,
      relativeDir,
      legacyName,
    );
    if (!legacyPath) {
      return canonicalPath;
    }

    const canonicalExists = existingDirEntries.has(canonicalName.toLowerCase());
    if (!canonicalExists) {
      try {
        await fs.promises.rename(legacyPath, canonicalPath);
        existingDirEntries.delete(legacyName.toLowerCase());
        existingDirEntries.add(canonicalName.toLowerCase());
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw error;
        }
      }
      return canonicalPath;
    }

    try {
      const [canonicalContent, legacyContent] = await Promise.all([
        fs.promises.readFile(canonicalPath, "utf8"),
        fs.promises.readFile(legacyPath, "utf8"),
      ]);
      const canonicalIsPlaceholder = canonicalContent.startsWith(PLACEHOLDER_PREFIX);
      const legacyIsPlaceholder = legacyContent.startsWith(PLACEHOLDER_PREFIX);

      let preferredContent = canonicalContent;
      if (canonicalIsPlaceholder && !legacyIsPlaceholder) {
        preferredContent = legacyContent;
      } else if (!legacyIsPlaceholder) {
        const [canonicalStat, legacyStat] = await Promise.all([
          fs.promises.stat(canonicalPath),
          fs.promises.stat(legacyPath),
        ]);
        if (legacyStat.mtimeMs > canonicalStat.mtimeMs) {
          preferredContent = legacyContent;
        }
      }

      if (preferredContent !== canonicalContent) {
        await this.writeTrackedFileAsync(canonicalPath, preferredContent);
      }

      await fs.promises.unlink(legacyPath);
      existingDirEntries.delete(legacyName.toLowerCase());
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
    }

    return canonicalPath;
  }

  public ensureMirrorPartFile(
    obj: { name: string; type: string },
    part = "Source",
  ): string | null {
    const existingPath = this.findIndexedShadowPath(obj, part);
    if (existingPath) {
      return existingPath;
    }

    const siblingEntry = GxUriParser.findMirrorSibling(obj.type, obj.name);
    if (!siblingEntry) {
      return null;
    }

    const siblingAbsolutePath = GxUriParser.resolveWithinRoot(this._shadowRoot, siblingEntry.path);
    if (!siblingAbsolutePath) {
      Logger.warn(
        `[GxShadow] Rejected unsafe sibling entry path "${siblingEntry.path}" for ${obj.type}:${obj.name}.`,
      );
      return null;
    }
    const targetDir = path.dirname(siblingAbsolutePath);
    const newFilePath = this.resolveCanonicalShadowPath(targetDir, obj, part);

    if (!newFilePath) {
      return null;
    }

    let createdPlaceholder = false;
    if (!fs.existsSync(newFilePath)) {
      this.writeTrackedFile(newFilePath, this.buildPlaceholder(obj, part));
      createdPlaceholder = true;
    }

    const hydrationState: PersistedHydrationState =
      createdPlaceholder || this.isPlaceholder(newFilePath)
        ? "unhydrated"
        : "hydrated";
    this.setHydrationState(newFilePath, hydrationState, { persist: false });

    GxUriParser.registerMirrorEntry(
      this.buildIndexEntry(
        newFilePath,
        {
          name: obj.name,
          type: obj.type,
          parentPath: siblingEntry.parentPath,
          path: siblingEntry.containerPath,
        },
        part,
        hydrationState,
      ),
    );
    this.scheduleMirrorIndexFlush();

    return newFilePath;
  }

  public isPlaceholder(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return false;
    try {
      return fs.readFileSync(filePath, "utf8").startsWith(PLACEHOLDER_PREFIX);
    } catch (e) {
      Logger.debug(`[Nexus IDE] isPlaceholder read failed for ${filePath}: ${e}`);
      return false;
    }
  }

  private tryParsePlaceholderInfo(content: string | undefined): HydrationTargetInfo | null {
    if (!content || !content.startsWith(PLACEHOLDER_PREFIX)) {
      return null;
    }

    const firstLine = content.split(/\r?\n/, 1)[0];
    const encoded = firstLine.substring(PLACEHOLDER_PREFIX.length).trim();
    const segments = encoded.split(":");
    if (segments.length < 3) {
      return null;
    }

    const type = segments.shift()?.trim() || "";
    const part = segments.pop()?.trim() || "Source";
    const name = segments.join(":").trim();

    if (!type || !name) {
      return null;
    }

    return { type, name, part: part || "Source" };
  }

  private resolveHydrationTarget(
    uri: vscode.Uri,
    currentText?: string,
  ): HydrationTargetInfo | null {
    const fromCurrentText = this.tryParsePlaceholderInfo(currentText);
    if (fromCurrentText) {
      return fromCurrentText;
    }

    try {
      const diskContent = fs.readFileSync(uri.fsPath, "utf8");
      const fromDisk = this.tryParsePlaceholderInfo(diskContent);
      if (fromDisk) {
        return fromDisk;
      }
    } catch (e) {
      Logger.debug(`[Nexus IDE] Placeholder-info disk read failed for ${uri.fsPath}: ${e}`);
    }

    const parsed = GxUriParser.parse(uri);
    if (!parsed?.name) {
      return null;
    }

    return {
      type: parsed.type,
      name: parsed.name,
      part: parsed.part || "Source",
    };
  }

  public async hydrateOpenedFile(
    uri: vscode.Uri,
    provider: GxFileSystemProvider,
    currentText?: string,
  ): Promise<HydrationResult> {
    if (uri.scheme !== "file") {
      return {
        status: "skipped",
        ok: false,
        errorMessage: "Only mirror file URIs can be hydrated.",
      };
    }

    const info = this.resolveHydrationTarget(uri, currentText);
    if (!info?.name) {
      const errorMessage = formatMcpErrorMessage(
        "Failed to load object from KB:",
        `Unable to resolve GeneXus object metadata for ${path.basename(uri.fsPath)}.`,
      );
      Logger.warn(`[GxShadow] Unable to resolve hydration target for ${uri.fsPath}`);
      this.setHydrationState(uri.fsPath, "failed", { persist: true });
      return {
        status: "failed",
        ok: false,
        errorMessage,
      };
    }

    const part = info.part || "Source";
    const target =
      info.type && TYPE_SUFFIX[info.type]
        ? `${info.type}:${info.name}`
        : info.name;

    // A failed re-read leaves the loaded source on disk: it must stay saveable.
    const previousState = this.getHydrationState(uri.fsPath);
    const hasLoadedSource =
      previousState === "hydrated" ||
      (previousState === undefined &&
        fs.existsSync(uri.fsPath) &&
        !this.isPlaceholder(uri.fsPath));
    const failedState: PersistedHydrationState = hasLoadedSource ? "hydrated" : "failed";

    this.setHydrationState(uri.fsPath, "hydrating", { persist: false });

    try {
      const result = await provider.callMcpTool(
        "genexus_read",
        {
          name: target,
          part,
        },
        90000,
      );

      if (hasMcpError(result) || !result || typeof result.source !== "string") {
        const errorSource = hasMcpError(result)
          ? result
          : result && typeof result === "object"
            ? {
                ...(result as Record<string, unknown>),
                error:
                  (result as Record<string, unknown>).error ??
                  (result as Record<string, unknown>).message ??
                  "KB read returned no source content.",
              }
            : "KB read returned no source content.";
        const errorPayload = extractMcpError(errorSource);
        const errorMessage = formatMcpErrorMessage(
          `Failed to load ${target} (${part}):`,
          errorSource,
        );
        Logger.warn(`[GxShadow] ${errorMessage}`);
        this.setHydrationState(uri.fsPath, failedState, { persist: true });
        return {
          status: "failed",
          ok: false,
          target,
          objectName: info.name,
          objectType: info.type,
          part,
          errorMessage,
          errorCode: errorPayload.code,
          errorPayload,
          isTimeout: isHydrationTimeoutError(errorSource, errorPayload),
          isBackendUnreachable: isBackendUnreachableError(errorSource, errorPayload),
          rawError: result,
        };
      }

      const text = result.isBase64
        ? Buffer.from(result.source, "base64").toString("utf8")
        : result.source;

      this.writeTrackedFile(uri.fsPath, text);
      this.setHydrationState(uri.fsPath, "hydrated", { persist: true });
      return {
        status: "hydrated",
        ok: true,
        target,
        objectName: info.name,
        objectType: info.type,
        part,
      };
    } catch (error) {
      const errorPayload = extractMcpError(error);
      const errorMessage = formatMcpErrorMessage(
        `Failed to load ${target} (${part}):`,
        error,
      );
      Logger.warn(`[GxShadow] ${errorMessage}`);
      this.setHydrationState(uri.fsPath, failedState, { persist: true });
      return {
        status: "failed",
        ok: false,
        target,
        objectName: info.name,
        objectType: info.type,
        part,
        errorMessage,
        errorCode: errorPayload.code,
        errorPayload,
        isTimeout: isHydrationTimeoutError(error, errorPayload),
        isBackendUnreachable: isBackendUnreachableError(error, errorPayload),
        rawError: error,
      };
    }
  }

  public async materializeWorkspace(
    provider: GxFileSystemProvider,
    cancellation?: CancellationInput,
  ): Promise<void> {
    return this.materializeWorkspaceWithProgress(provider, undefined, cancellation);
  }

  private normalizeCatalogPath(rawPath: unknown): string {
    if (typeof rawPath !== "string") {
      return "";
    }
    return rawPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
  }

  private normalizeCatalogEntry(raw: any): CatalogEntry | null {
    if (!raw?.name || !raw?.type) {
      return null;
    }

    const name = String(raw.name).trim();
    const type = String(raw.type).trim();
    if (!name || !type) {
      return null;
    }

    let parentPath: string;
    if (typeof raw.parentPath === "string") {
      parentPath = this.normalizeCatalogPath(raw.parentPath);
    } else if (typeof raw.path === "string") {
      const normalizedRawPath = this.normalizeCatalogPath(raw.path);
      const lastSlash = normalizedRawPath.lastIndexOf("/");
      parentPath = lastSlash > 0 ? normalizedRawPath.slice(0, lastSlash) : "";
    } else {
      const rawParent = typeof raw.parent === "string" ? raw.parent.trim() : "";
      parentPath =
        rawParent.length === 0 || rawParent === ROOT_PARENT_NAME
          ? ""
          : this.normalizeCatalogPath(rawParent);
    }

    const rawPath = this.normalizeCatalogPath(raw.path);
    const entryPath =
      rawPath.length > 0
        ? rawPath
        : parentPath.length > 0
          ? `${parentPath}/${name}`
          : name;

    return {
      ...raw,
      name,
      type,
      parentPath,
      path: entryPath,
    };
  }

  private normalizeCatalogPage(
    response: any,
  ): { results: any[]; meta: ListObjectsPageMeta } {
    if (Array.isArray(response)) {
      return {
        results: response,
        meta: getListObjectsPageMeta(response) ?? {},
      };
    }

    if (response && typeof response === "object") {
      throwIfMcpError(response);

      return {
        results: Array.isArray(response.results) ? response.results : [],
        meta: extractListObjectsPageMeta(response),
      };
    }

    return { results: [], meta: {} };
  }

  private async tryFetchFullCatalog(
    provider: GxFileSystemProvider,
    reportProgress: (currentParent: string) => void,
    signal?: AbortSignal,
  ): Promise<CatalogEntry[] | null> {
    if (typeof (provider as any)?.listObjects !== "function") {
      return null;
    }

    const collected: CatalogEntry[] = [];
    const seenKeys = new Set<string>();
    let pageSize = DEFAULT_CATALOG_PAGE_SIZE;
    let offset = 0;
    let pageNumber = 0;

    try {
      while (true) {
        throwIfCancelled(signal);
        pageNumber++;
        reportProgress(pageNumber === 1 ? ROOT_PARENT_NAME : `Catalog page ${pageNumber}`);

        const pageStartedAt = Date.now();
        const rawResponse = await provider.listObjects(
          {
            limit: pageSize,
            offset,
          },
          CATALOG_LIST_TIMEOUT_MS,
          signal,
        );
        throwIfCancelled(signal);

        const { results, meta } = this.normalizeCatalogPage(rawResponse);
        const pageElapsedMs = Date.now() - pageStartedAt;

        if (meta.truncated) {
          const candidateLimit =
            typeof meta.suggestedLimit === "number" && meta.suggestedLimit < pageSize
              ? Math.max(MIN_CATALOG_PAGE_SIZE, meta.suggestedLimit)
              : Math.floor(pageSize / 2);

          if (candidateLimit < MIN_CATALOG_PAGE_SIZE || candidateLimit >= pageSize) {
            Logger.warn(
              `[GxShadow] Full-KB catalog page at offset ${offset} exceeded response size cap even at limit=${pageSize}. Falling back to browseObjects.`,
            );
            return null;
          }

          Logger.warn(
            `[GxShadow] Full-KB catalog page at offset ${offset} exceeded response size cap (limit=${pageSize}); retrying with limit=${candidateLimit}.`,
          );
          pageSize = candidateLimit;
          pageNumber--;
          continue;
        }

        if (meta.indexNotReady) {
          Logger.warn(
            `[GxShadow] Full-KB catalog listing returned IndexNotReady at offset ${offset}. Falling back to browseObjects.`,
          );
          return null;
        }

        if (meta.partial || meta.totalIsPartial) {
          Logger.warn(
            `[GxShadow] Full-KB catalog listing returned partial index data at offset ${offset}. Falling back to browseObjects.`,
          );
          return null;
        }

        let pageAdded = 0;
        let normalizeSliceStart = Date.now();
        for (let i = 0; i < results.length; i++) {
          const entry = this.normalizeCatalogEntry(results[i]);
          if (!entry) {
            continue;
          }
          const key = getBrowseEntryKey(entry);
          if (seenKeys.has(key)) {
            continue;
          }
          seenKeys.add(key);
          collected.push(entry);
          pageAdded++;
          if ((i & 255) === 255 && Date.now() - normalizeSliceStart >= EVENT_LOOP_YIELD_BUDGET_MS) {
            throwIfCancelled(signal);
            await yieldToEventLoop();
            normalizeSliceStart = Date.now();
          }
        }

        Logger.info(
          `[GxShadow] Full-KB catalog page ${pageNumber} (offset=${offset}, limit=${pageSize}) returned ${results.length} item(s) (${pageAdded} new) in ${pageElapsedMs}ms.`,
        );

        if (meta.hasMore === false) {
          break;
        }

        if (meta.hasMore === true) {
          const nextOffset =
            typeof meta.nextOffset === "number" && meta.nextOffset > offset
              ? meta.nextOffset
              : offset + results.length;
          if (nextOffset <= offset) {
            Logger.warn(
              `[GxShadow] Full-KB catalog pagination stalled at offset ${offset} while hasMore=true. Falling back to browseObjects.`,
            );
            return null;
          }
          offset = nextOffset;
          continue;
        }

        if (results.length === 0 || results.length < pageSize) {
          break;
        }

        if (pageAdded === 0) {
          Logger.warn(
            `[GxShadow] Full-KB catalog pagination produced no new entries at offset ${offset}. Stopping catalog sweep.`,
          );
          break;
        }

        offset += results.length;
      }
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        throw error;
      }
      Logger.warn(
        `[GxShadow] Full-KB catalog fetch failed: ${error instanceof Error ? error.message : String(error)}. Falling back to browseObjects.`,
      );
      return null;
    }

    if (collected.length === 0) {
      Logger.warn(
        "[GxShadow] Full-KB catalog fetch returned 0 entries. Falling back to browseObjects.",
      );
      return null;
    }

    return collected;
  }

  private async materializeFromCatalog(
    catalogEntries: CatalogEntry[],
    indexEntries: MirrorIndexEntry[],
    containerEntries: ContainerIndexEntry[],
    onDirectoryCreated: (label: string) => void,
    onFilePrepared: (label: string) => void,
    reportProgress: (currentParent: string) => void,
    rootWasCreated: boolean,
    previousHydrationStates: ReadonlyMap<string, PersistedHydrationState>,
    signal?: AbortSignal,
  ): Promise<void> {
    const childrenByParent = new Map<string, CatalogEntry[]>();
    const knownContainerPaths = new Set<string>([""]);

    const addChild = (entry: CatalogEntry) => {
      const parentKey = entry.parentPath.toLowerCase();
      let bucket = childrenByParent.get(parentKey);
      if (!bucket) {
        bucket = [];
        childrenByParent.set(parentKey, bucket);
      }
      bucket.push(entry);
    };

    let sliceStartedAt = Date.now();
    for (let i = 0; i < catalogEntries.length; i++) {
      const entry = catalogEntries[i];
      if (entry.type === "Folder" || entry.type === "Module") {
        knownContainerPaths.add(entry.path.toLowerCase());
      }
      addChild(entry);
      if ((i & 511) === 511 && Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
        throwIfCancelled(signal);
        await yieldToEventLoop();
        sliceStartedAt = Date.now();
      }
    }

    // Ensure every referenced parentPath has an ancestor chain from root so no
    // leaf objects are silently orphaned if the catalog omits an intermediate Folder.
    for (let i = 0; i < catalogEntries.length; i++) {
      const entry = catalogEntries[i];
      if ((i & 511) === 511 && Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
        throwIfCancelled(signal);
        await yieldToEventLoop();
        sliceStartedAt = Date.now();
      }
      if (!entry.parentPath) {
        continue;
      }
      const segments = entry.parentPath.split("/").filter((segment) => segment.length > 0);
      let currentPath = "";
      for (const segment of segments) {
        const parentPath = currentPath;
        currentPath = currentPath.length > 0 ? `${currentPath}/${segment}` : segment;
        const lowerCurrent = currentPath.toLowerCase();
        if (!knownContainerPaths.has(lowerCurrent)) {
          knownContainerPaths.add(lowerCurrent);
          addChild({
            name: segment,
            type: "Folder",
            parentPath,
            path: currentPath,
          });
        }
      }
    }

    type ContainerTask = {
      dirPath: string;
      label: string;
    };

    type FileTask = {
      parentDir: string;
      child: CatalogEntry;
      progressLabel: string;
    };

    const visitedChildGroups = new Set<string>();
    const containerLevels: ContainerTask[][] = [];
    const fileTasks: FileTask[] = [];

    const planCatalog = async (
      parentPath: string,
      parentDir: string,
      depth: number,
    ): Promise<void> => {
      throwIfCancelled(signal);
      if (Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
        await yieldToEventLoop();
        throwIfCancelled(signal);
        sliceStartedAt = Date.now();
      }

      const progressLabel = parentPath || ROOT_PARENT_NAME;
      const parentKey = parentPath.toLowerCase();
      if (visitedChildGroups.has(parentKey)) {
        return;
      }
      visitedChildGroups.add(parentKey);

      const rawChildren = childrenByParent.get(parentKey) ?? [];
      const children = sortBrowseEntries(dedupeBrowseEntries(rawChildren)) as CatalogEntry[];
      const siblingNames = new Set<string>();

      for (const child of children) {
        if (child.type === "Folder" || child.type === "Module") {
          const displayName = this.getContainerDisplayName(
            child.name,
            child.type,
            siblingNames,
          );
          const nextDir = GxUriParser.resolveWithinRoot(parentDir, displayName);
          if (!nextDir) {
            Logger.warn(
              `[GxShadow] Rejected unsafe container path for ${child.type}:${child.name}; skipping.`,
            );
            continue;
          }
          containerEntries.push({
            type: child.type,
            name: child.name,
            path: this.toRelativeShadowPath(nextDir),
            parentPath: child.parentPath,
          });
          let levelBucket = containerLevels[depth];
          if (!levelBucket) {
            levelBucket = [];
            containerLevels[depth] = levelBucket;
          }
          levelBucket.push({
            dirPath: nextDir,
            label: child.path || child.name,
          });
          await planCatalog(child.path || child.name, nextDir, depth + 1);
          continue;
        }

        fileTasks.push({
          parentDir,
          child,
          progressLabel,
        });
      }
    };

    reportProgress(ROOT_PARENT_NAME);
    await planCatalog("", this._shadowRoot, 0);

    // Track whether each directory was newly created (guaranteed empty -> no legacy files)
    // or pre-existing (needs a single async readdir if it receives file writes).
    const newlyCreatedDirs = new Set<string>();
    if (rootWasCreated) {
      newlyCreatedDirs.add(this._shadowRoot);
    }

    for (const level of containerLevels) {
      if (!level || level.length === 0) {
        continue;
      }
      await runBoundedTasks(
        level,
        this._materializationConcurrency,
        async (task) => {
          throwIfCancelled(signal);
          const created = await fs.promises.mkdir(task.dirPath, { recursive: true });
          if (created !== undefined) {
            newlyCreatedDirs.add(task.dirPath);
            onDirectoryCreated(task.label);
          }
        },
        { signal },
      );
    }

    const existingDirsWithFiles = new Set<string>();
    for (const task of fileTasks) {
      if (!newlyCreatedDirs.has(task.parentDir)) {
        existingDirsWithFiles.add(task.parentDir);
      }
    }

    const existingDirEntriesByDir = new Map<string, Set<string>>();
    if (existingDirsWithFiles.size > 0) {
      await runBoundedTasks(
        Array.from(existingDirsWithFiles),
        this._materializationConcurrency,
        async (dirPath) => {
          throwIfCancelled(signal);
          existingDirEntriesByDir.set(dirPath, await this.listExistingDirEntries(dirPath));
        },
        { signal },
      );
    }

    await runBoundedTasks(
      fileTasks,
      this._materializationConcurrency,
      async (task) => {
        throwIfCancelled(signal);
        const existingEntries = newlyCreatedDirs.has(task.parentDir)
          ? null
          : (existingDirEntriesByDir.get(task.parentDir) ?? null);
        const filePath = await this.resolveCanonicalShadowPathAsync(
          task.parentDir,
          task.child,
          "Source",
          existingEntries,
        );
        if (!filePath) {
          Logger.warn(
            `[GxShadow] Rejected unsafe shadow path for ${task.child.type}:${task.child.name} during materialization; skipping.`,
          );
          return;
        }
        throwIfCancelled(signal);
        const createdPlaceholder = await this.writePlaceholderFile(
          filePath,
          this.buildPlaceholder(task.child),
        );
        const hydrationState = this.resolveMaterializedHydrationState(
          filePath,
          createdPlaceholder,
          previousHydrationStates,
        );
        indexEntries.push(this.buildIndexEntry(filePath, task.child, "Source", hydrationState));
        onFilePrepared(task.progressLabel);
      },
      { signal },
    );
  }

  public async materializeWorkspaceWithProgress(
    provider: GxFileSystemProvider,
    onProgress?: (progress: MaterializationProgress) => void,
    cancellation?: CancellationInput,
  ): Promise<void> {
    const { signal, dispose } = toAbortSignal(cancellation);
    try {
      throwIfCancelled(signal);
      this.cancelPendingMirrorIndexFlush();

      const indexEntries: MirrorIndexEntry[] = [];
      const containerEntries: ContainerIndexEntry[] = [];
      const previousHydrationStates = new Map<string, PersistedHydrationState>();
      for (const existing of GxUriParser.getMirrorIndexSnapshot()) {
        if (isPersistedHydrationState(existing.hydrationState)) {
          previousHydrationStates.set(
            existing.path.replace(/\\/g, "/").toLowerCase(),
            existing.hydrationState,
          );
        }
      }
      let directoriesCreated = 0;
      let filesPrepared = 0;

      const reportProgress = (currentParent: string) => {
        onProgress?.({
          currentParent,
          directoriesCreated,
          filesPrepared,
        });
      };

      const onDirectoryCreated = (label: string) => {
        directoriesCreated++;
        reportProgress(label);
      };

      const onFilePrepared = (label: string) => {
        filesPrepared++;
        if (filesPrepared % 25 === 0) {
          reportProgress(label);
        }
      };

      const walk = async (
        parentPath: string,
        parentDir: string,
        dirWasCreated: boolean,
      ) => {
        throwIfCancelled(signal);
        const progressLabel = parentPath || ROOT_PARENT_NAME;
        reportProgress(progressLabel);
        const browseStartedAt = Date.now();
        const children = await provider.browseObjects(parentPath, signal);
        throwIfCancelled(signal);
        const browseElapsedMs = Date.now() - browseStartedAt;
        Logger.info(
          `[GxShadow] browseObjects(${progressLabel}) returned ${children.length} item(s) in ${browseElapsedMs}ms.`,
        );
        if (parentPath.length === 0 && children.length === 0) {
          throw new Error(
            "Materialization root browse returned 0 objects. Search index is reachable, but the root query produced no children.",
          );
        }
        const siblingNames = new Set<string>();
        const containerChildren: Array<{
          childPath: string;
          nextDir: string;
        }> = [];
        const fileChildren: Array<{
          name: string;
          type: string;
          parentPath?: string;
          path?: string;
        }> = [];

        for (const child of children) {
          throwIfCancelled(signal);
          if (!child?.name || !child?.type) continue;

          if (child.type === "Folder" || child.type === "Module") {
            const displayName = this.getContainerDisplayName(
              child.name,
              child.type,
              siblingNames,
            );
            const nextDir = GxUriParser.resolveWithinRoot(parentDir, displayName);
            if (!nextDir) {
              Logger.warn(
                `[GxShadow] Rejected unsafe container path for ${child.type}:${child.name}; skipping.`,
              );
              continue;
            }
            containerEntries.push({
              type: child.type,
              name: child.name,
              path: this.toRelativeShadowPath(nextDir),
              parentPath: child.parentPath,
            });
            containerChildren.push({
              childPath: child.path || child.name,
              nextDir,
            });
            continue;
          }

          fileChildren.push(child);
        }

        if (fileChildren.length > 0) {
          const existingEntries = dirWasCreated
            ? null
            : await this.listExistingDirEntries(parentDir);

          await runBoundedTasks(
            fileChildren,
            this._materializationConcurrency,
            async (child) => {
              throwIfCancelled(signal);
              const filePath = await this.resolveCanonicalShadowPathAsync(
                parentDir,
                child,
                "Source",
                existingEntries,
              );
              if (!filePath) {
                Logger.warn(
                  `[GxShadow] Rejected unsafe shadow path for ${child.type}:${child.name} during materialization; skipping.`,
                );
                return;
              }
              throwIfCancelled(signal);
              const createdPlaceholder = await this.writePlaceholderFile(
                filePath,
                this.buildPlaceholder(child),
              );
              const hydrationState = this.resolveMaterializedHydrationState(
                filePath,
                createdPlaceholder,
                previousHydrationStates,
              );
              indexEntries.push(this.buildIndexEntry(filePath, child, "Source", hydrationState));
              onFilePrepared(progressLabel);
            },
            { signal },
          );
        }

        for (const container of containerChildren) {
          throwIfCancelled(signal);
          const created = await fs.promises.mkdir(container.nextDir, { recursive: true });
          const nextWasCreated = created !== undefined;
          if (nextWasCreated) {
            onDirectoryCreated(container.childPath);
          }
          await walk(container.childPath, container.nextDir, nextWasCreated);
        }
      };

      const createdRoot = await fs.promises.mkdir(this._shadowRoot, { recursive: true });
      const rootWasCreated = createdRoot !== undefined;

      const catalogEntries = await this.tryFetchFullCatalog(provider, reportProgress, signal);
      throwIfCancelled(signal);

      if (catalogEntries) {
        await this.materializeFromCatalog(
          catalogEntries,
          indexEntries,
          containerEntries,
          onDirectoryCreated,
          onFilePrepared,
          reportProgress,
          rootWasCreated,
          previousHydrationStates,
          signal,
        );
      } else {
        await walk("", this._shadowRoot, rootWasCreated);
      }

      throwIfCancelled(signal);
      if (indexEntries.length === 0) {
        throw new Error(
          "Materialization produced 0 entries. Mirror index was not written to avoid a false-ready state.",
        );
      }
      this.cancelPendingMirrorIndexFlush();
      await this.enqueueMirrorIndexWrite(() =>
        this.writeMirrorIndexAsync(indexEntries, signal, { updateInMemoryIndex: true }),
      );
      await this.writeContainerIndexAsync(containerEntries, signal);
      await this.writeFormatMarkerAsync(signal);
      reportProgress("Complete");
    } finally {
      dispose();
    }
  }

  public async resetMirrorWorkspaceAsync(): Promise<void> {
    await this.cancelPendingMirrorIndexFlushAsync();
    this._hydrationStates.clear();
    GxUriParser.clearMirrorIndex();

    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this._shadowRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        await fs.promises.mkdir(this._shadowRoot, { recursive: true });
        return;
      }
      throw error;
    }

    const toRemove = entries
      .filter((entry) => entry.name !== ".mcp_config.json")
      .map((entry) => path.join(this._shadowRoot, entry.name));

    await runBoundedTasks(
      toRemove,
      this._materializationConcurrency,
      async (targetPath) => {
        await fs.promises.rm(targetPath, { recursive: true, force: true });
      },
    );
  }

  public async syncToDisk(
    uri: vscode.Uri,
    content: Uint8Array,
    part: string,
  ): Promise<string | null> {
    try {
      if (!this._shadowRoot) return null;

      const info = GxUriParser.parse(uri);
      if (!info) return null;

      const indexedPath = info.type
        ? this.findIndexedShadowPath({ name: info.name, type: info.type }, part)
        : null;

      let shadowPath: string | null = indexedPath;
      if (!shadowPath) {
        const fallbackDir = GxUriParser.resolveWithinRoot(this._shadowRoot, info.type || "Objects");
        if (!fallbackDir) {
          Logger.warn(
            `[Shadow Service] Rejected unsafe fallback dir for type "${info.type}"; aborting sync.`,
          );
          return null;
        }
        await fs.promises.mkdir(fallbackDir, { recursive: true });
        shadowPath = this.resolveCanonicalShadowPath(
          fallbackDir,
          { name: info.name, type: info.type || "Object" },
          part,
        );
      }

      if (!shadowPath) {
        Logger.warn(
          `[Shadow Service] Rejected unsafe shadow path for ${info.type}:${info.name}; aborting sync.`,
        );
        return null;
      }

      await this.writeTrackedFileAsync(shadowPath, content);
      this.setHydrationState(shadowPath, "hydrated", { persist: false });
      if (info.type) {
        const relativeShadowPath = this.toRelativeShadowPath(shadowPath);
        const existingEntry = GxUriParser.getMirrorEntry(info.type, info.name, part);
        const alreadyIndexed =
          existingEntry !== null &&
          existingEntry.type.toLowerCase() === info.type.toLowerCase() &&
          existingEntry.name.toLowerCase() === info.name.toLowerCase() &&
          existingEntry.part.toLowerCase() === part.toLowerCase() &&
          existingEntry.path.toLowerCase() === relativeShadowPath.toLowerCase();

        if (!alreadyIndexed) {
          GxUriParser.registerMirrorEntry(
            this.buildIndexEntry(
              shadowPath,
              {
                name: info.name,
                type: info.type,
                parentPath: existingEntry?.parentPath ?? info.parentPath,
                path: existingEntry?.containerPath ?? info.containerPath,
              },
              part,
              "hydrated",
            ),
          );
          this.scheduleMirrorIndexFlush();
        } else if (
          existingEntry.hydrationState === "unhydrated" ||
          existingEntry.hydrationState === "failed"
        ) {
          if (GxUriParser.updateMirrorEntryHydrationState(relativeShadowPath, "hydrated")) {
            this.scheduleMirrorIndexFlush();
          }
        }
      }
      return shadowPath;
    } catch (e) {
      Logger.error(`[Shadow Service] SyncToDisk failed: ${e}`);
      return null;
    }
  }

  private async collectLegacyMirrorFilesAsync(rootDir: string): Promise<string[]> {
    const files: string[] = [];
    const queue: string[] = [rootDir];
    let sliceStartedAt = Date.now();

    while (queue.length > 0) {
      const currentDir = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          continue;
        }
        throw error;
      }

      for (const entry of entries) {
        const entryPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          queue.push(entryPath);
          continue;
        }

        if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".gx")) {
          continue;
        }

        const fileStem = entry.name.replace(/\.gx$/i, "");
        const stemParts = fileStem.split(".");
        const possibleSuffixIndex =
          stemParts.length > 1 &&
          LEGACY_TYPE_SUFFIXES.has(stemParts[stemParts.length - 1])
            ? stemParts.length - 1
            : stemParts.length > 2 &&
                LEGACY_TYPE_SUFFIXES.has(stemParts[stemParts.length - 2])
              ? stemParts.length - 2
              : -1;

        if (possibleSuffixIndex >= 0) {
          files.push(entryPath);
        }
      }

      if (Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
        await yieldToEventLoop();
        sliceStartedAt = Date.now();
      }
    }

    return files;
  }

  public async consolidateLegacyMirrorFilesAsync(): Promise<MirrorIndexEntry[]> {
    await this.cancelPendingMirrorIndexFlushAsync();
    const currentIndex = await GxUriParser.loadMirrorIndexAsync(this._shadowRoot);

    if (currentIndex.length > 0 && (await this.hasCurrentFormatMarkerAsync())) {
      return currentIndex;
    }

    const rewrittenEntries: MirrorIndexEntry[] = [];
    const seenKeys = new Set<string>();
    const dirEntriesCache = new Map<string, Set<string>>();
    const getDirEntries = async (dirPath: string): Promise<Set<string>> => {
      const key = dirPath.toLowerCase();
      let cached = dirEntriesCache.get(key);
      if (!cached) {
        cached = await this.listExistingDirEntries(dirPath);
        dirEntriesCache.set(key, cached);
      }
      return cached;
    };

    let changed = false;
    let sliceStartedAt = Date.now();

    for (let i = 0; i < currentIndex.length; i++) {
      const entry = currentIndex[i];
      const resolvedEntryPath = GxUriParser.resolveWithinRoot(this._shadowRoot, entry.path);
      if (!resolvedEntryPath) {
        Logger.warn(
          `[GxShadow] Rejected unsafe mirror index entry path "${entry.path}" for ${entry.type}:${entry.name}; skipping.`,
        );
        continue;
      }

      const targetDir = path.dirname(resolvedEntryPath);
      const dirEntries = await getDirEntries(targetDir);
      const canonicalPath = await this.resolveCanonicalShadowPathAsync(
        targetDir,
        { name: entry.name, type: entry.type },
        entry.part,
        dirEntries,
      );
      if (!canonicalPath) {
        continue;
      }

      const normalized = this.buildIndexEntry(
        canonicalPath,
        {
          name: entry.name,
          type: entry.type,
          parentPath: entry.parentPath,
          path: entry.containerPath,
        },
        entry.part,
        entry.hydrationState,
      );
      const key = `${normalized.type}:${normalized.name}:${normalized.part}`.toLowerCase();

      if (!seenKeys.has(key)) {
        rewrittenEntries.push(normalized);
        seenKeys.add(key);
      }

      if (normalized.path !== entry.path.replace(/\\/g, "/")) {
        changed = true;
      }

      if ((i & 63) === 63 && Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
        await yieldToEventLoop();
        sliceStartedAt = Date.now();
      }
    }

    const legacyFiles = await this.collectLegacyMirrorFilesAsync(this._shadowRoot);
    for (let i = 0; i < legacyFiles.length; i++) {
      const legacyFile = legacyFiles[i];
      const info = GxUriParser.parse(vscode.Uri.file(legacyFile));
      if (!info?.type || !info?.name) {
        continue;
      }

      const targetDir = path.dirname(legacyFile);
      const dirEntries = await getDirEntries(targetDir);
      const canonicalPath = await this.resolveCanonicalShadowPathAsync(
        targetDir,
        { name: info.name, type: info.type },
        info.part,
        dirEntries,
      );
      if (!canonicalPath) {
        continue;
      }

      const normalized = this.buildIndexEntry(
        canonicalPath,
        { name: info.name, type: info.type },
        info.part,
      );
      const key = `${normalized.type}:${normalized.name}:${normalized.part}`.toLowerCase();

      if (!seenKeys.has(key)) {
        rewrittenEntries.push(normalized);
        seenKeys.add(key);
      }

      changed = true;

      if ((i & 63) === 63 && Date.now() - sliceStartedAt >= EVENT_LOOP_YIELD_BUDGET_MS) {
        await yieldToEventLoop();
        sliceStartedAt = Date.now();
      }
    }

    if (changed) {
      await this.enqueueMirrorIndexWrite(() =>
        this.writeMirrorIndexAsync(rewrittenEntries, undefined, { updateInMemoryIndex: true }),
      );
      if (rewrittenEntries.length > 0) {
        await this.writeFormatMarkerAsync();
      }
      return rewrittenEntries;
    }

    if (currentIndex.length > 0) {
      await this.writeFormatMarkerAsync();
    }
    return currentIndex;
  }

  public async hasMaterializedWorkspaceAsync(
    mirrorIndex?: readonly MirrorIndexEntry[],
  ): Promise<boolean> {
    if (!(await this.hasContainerIndexAsync())) {
      return false;
    }

    const index =
      mirrorIndex !== undefined
        ? mirrorIndex
        : await GxUriParser.loadMirrorIndexAsync(this._shadowRoot);
    if (index.length === 0) {
      return false;
    }

    const sampleSize = Math.min(index.length, 5);
    for (let i = 0; i < sampleSize; i++) {
      const fullPath = GxUriParser.resolveWithinRoot(this._shadowRoot, index[i].path);
      if (!fullPath) {
        continue;
      }
      try {
        await fs.promises.access(fullPath);
        return true;
      } catch {
        // Sample entry missing; continue checking remaining samples.
      }
    }

    return false;
  }

  public shouldIgnore(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return true;

    try {
      const content = fs.readFileSync(filePath);
      const currentHash = crypto.createHash("sha256").update(content).digest("hex");
      const expectedHash = this._fileHashes.get(filePath);

      if (currentHash === expectedHash) return true;

      this._fileHashes.set(filePath, currentHash);
      return false;
    } catch (e) {
      Logger.debug(`[Nexus IDE] shouldIgnore hash check failed for ${filePath}: ${e}`);
      return false;
    }
  }

  private async tryDeltaSync(
    filePath: string,
    newContent: string,
    objectTarget: string,
    partName: string,
  ): Promise<boolean> {
    const oldContent = this._fileContentCache.get(filePath);
    if (!oldContent) return false;

    const oldLines = oldContent.split(/\r?\n/);
    const newLines = newContent.split(/\r?\n/);

    let start = 0;
    while (
      start < oldLines.length &&
      start < newLines.length &&
      oldLines[start] === newLines[start]
    ) {
      start++;
    }

    let oldEnd = oldLines.length - 1;
    let newEnd = newLines.length - 1;
    while (
      oldEnd >= start &&
      newEnd >= start &&
      oldLines[oldEnd] === newLines[newEnd]
    ) {
      oldEnd--;
      newEnd--;
    }

    const linesChanged = newEnd - start + 1;
    if (linesChanged > 0 && linesChanged <= 10) {
      const oldFragment = oldLines.slice(start, oldEnd + 1).join("\n");
      const newFragment = newLines.slice(start, newEnd + 1).join("\n");

      if (oldFragment.length > 0) {
        const response = await this._gateway.callMcpTool(
          "genexus_edit",
          {
            name: objectTarget,
            part: partName,
            mode: "patch",
            operation: "Replace",
            context: oldFragment,
            content: newFragment,
          },
          90000,
        );
        return !hasMcpError(response);
      }
    }

    return false;
  }

  private formatShadowSyncError(
    filePath: string,
    fallbackTarget: string,
    fallbackPart: string,
    rawError: unknown,
  ): string {
    const payload = extractMcpError(rawError);
    const target = payload.target || fallbackTarget;
    const part = payload.part || fallbackPart || "Source";
    const segments = [formatMcpErrorMessage("Shadow Sync Error:", payload)];

    if (target && !payload.target) {
      segments.push(`Object: ${target}`);
    }

    if (part && !payload.part) {
      segments.push(`Part: ${part}`);
    }

    segments.push(`File: ${filePath}`);
    return segments.join(" | ");
  }

  public async syncToKB(filePath: string): Promise<SyncToKbStatus> {
    try {
      const hydrationState = this.getHydrationState(filePath);
      if (hydrationState === "hydrating") {
        Logger.debug(
          `[Shadow Service] Skipping KB sync while mirror file is hydrating: ${filePath}`,
        );
        const warningKey = this.normalizeHydrationKey(filePath);
        let contentHash: string | undefined;
        try {
          contentHash = crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
        } catch (error) {
          Logger.debug(`[Shadow Service] Failed to read hydrating file ${filePath}: ${error}`);
        }
        if (
          contentHash === undefined ||
          this._hydratingSaveWarnings.get(warningKey) !== contentHash
        ) {
          if (contentHash !== undefined) {
            this._hydratingSaveWarnings.set(warningKey, contentHash);
          }
          const info = GxUriParser.parse(vscode.Uri.file(filePath));
          const objectLabel = info?.name
            ? `${info.name}${info.part && info.part !== "Source" ? ` (${info.part})` : ""}`
            : path.basename(filePath);
          void vscode.window.showWarningMessage(
            `Blocked saving ${objectLabel} to GeneXus KB because this mirror file is still loading from the KB. The save did not reach the KB and a successful reload can overwrite the local file; wait for loading to finish, then reapply your changes and save again.`,
          );
        }
        return "blocked";
      }

      const content = fs.readFileSync(filePath, "utf8");
      if (content.startsWith(PLACEHOLDER_PREFIX)) {
        return "blocked";
      }

      if (hydrationState === "unhydrated" || hydrationState === "failed") {
        const info = GxUriParser.parse(vscode.Uri.file(filePath));
        const objectLabel = info?.name
          ? `${info.name}${info.part && info.part !== "Source" ? ` (${info.part})` : ""}`
          : path.basename(filePath);
        Logger.warn(
          `[Shadow Service] Blocked KB sync for ${hydrationState} mirror file: ${filePath}`,
        );
        const selection = await vscode.window.showWarningMessage(
          `Blocked saving ${objectLabel} to GeneXus KB because this mirror file has not finished loading from the KB. Load the real source from the KB to avoid overwriting it.`,
          "Load from KB",
          "Dismiss",
        );
        if (selection === "Load from KB") {
          await vscode.commands.executeCommand(
            COMMAND_RETRY_HYDRATION,
            vscode.Uri.file(filePath),
          );
        }
        return "blocked";
      }

      const info = GxUriParser.parse(vscode.Uri.file(filePath));
      if (!info?.name) return "skipped";

      const objectTarget =
        info.type && TYPE_SUFFIX[info.type]
          ? `${info.type}:${info.name}`
          : info.name;
      const partName = info.part || "Source";

      const deltaSuccess = await this.tryDeltaSync(
        filePath,
        content,
        objectTarget,
        partName,
      );

      if (!deltaSuccess) {
        const response = await this._gateway.callMcpTool(
          "genexus_edit",
          {
            name: objectTarget,
            part: partName,
            mode: "full",
            content,
          },
          120000,
        );

        throwIfMcpError(response, "Gateway write failed");
      }

      this._fileContentCache.set(filePath, content);
      return "synced";
    } catch (e) {
      Logger.error(`[Shadow Service] SyncToKB failed for ${filePath}: ${e}`);
      const info = GxUriParser.parse(vscode.Uri.file(filePath));
      const fallbackTarget =
        info?.name
          ? info.type && TYPE_SUFFIX[info.type]
            ? `${info.type}:${info.name}`
            : info.name
          : "";
      const fallbackPart = info?.part || "Source";
      vscode.window.showErrorMessage(
        this.formatShadowSyncError(filePath, fallbackTarget, fallbackPart, e),
      );
      return "error";
    }
  }

  public invalidateCache(objectName: string): void {
    const objectLower = objectName.toLowerCase();
    for (const key of Array.from(this._fileHashes.keys())) {
      if (key.toLowerCase().includes(objectLower)) {
        this._fileHashes.delete(key);
        this._fileContentCache.delete(key);
      }
    }
  }

  public get shadowRoot(): string {
    return this._shadowRoot;
  }
}
