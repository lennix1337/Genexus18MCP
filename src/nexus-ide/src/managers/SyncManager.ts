import * as vscode from "vscode";
import * as path from "path";
import { GX_SCHEME } from "../constants";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxShadowService, HydrationResult } from "../gxShadowService";
import {
  GxSubscriptionHttpError,
  GxSubscriptionStream,
  MAX_MODERN_RESOURCE_SUBSCRIPTIONS,
} from "../infra/GxGatewayClient";
import { GxUriParser } from "../utils/GxUriParser";
import { Logger } from "../utils/Logger";

export const DEFAULT_INITIAL_RECONNECT_DELAY_MS = 1000;
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 60000;
export const DEFAULT_SUBSCRIPTION_DEBOUNCE_MS = 250;
export const DEFAULT_REFRESH_DELAY_MS = 800;
export const DEFAULT_MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const CONFIRM_OVERWRITE_LABEL = "Overwrite with KB";
const SYNC_WITH_KB_ACTION_LABEL = "Sync with KB";

export interface SyncManagerOptions {
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  subscriptionDebounceMs?: number;
  refreshDelayMs?: number;
  maxSseBufferBytes?: number;
}

/**
 * Incremental, bounded Server-Sent Events (SSE) frame parser.
 * Consumes complete events delimited by blank lines and trims processed data
 * from the internal buffer on every chunk.
 */
export class SseFrameParser {
  private _buffer = "";
  private readonly _maxBufferBytes: number;

  constructor(maxBufferBytes = DEFAULT_MAX_SSE_BUFFER_BYTES) {
    this._maxBufferBytes = Math.max(1024, maxBufferBytes);
  }

  public get bufferedLength(): number {
    return this._buffer.length;
  }

  public reset(): void {
    this._buffer = "";
  }

  public push(chunk: string): string[] {
    if (!chunk) {
      return [];
    }

    const normalized = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    if (this._buffer.length + normalized.length > this._maxBufferBytes) {
      Logger.warn(
        `[SyncManager] SSE buffer exceeded ${this._maxBufferBytes} bytes without frame boundary; resetting buffer.`,
      );
      this._buffer = "";
      if (normalized.length > this._maxBufferBytes) {
        return [];
      }
    }

    this._buffer += normalized;
    const payloads: string[] = [];

    let delimiterIndex = this._buffer.indexOf("\n\n");
    while (delimiterIndex !== -1) {
      const rawFrame = this._buffer.slice(0, delimiterIndex);
      this._buffer = this._buffer.slice(delimiterIndex + 2);

      const dataLines: string[] = [];
      for (const line of rawFrame.split("\n")) {
        if (!line || line.startsWith(":")) {
          continue;
        }
        if (line.startsWith("data:")) {
          const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
          dataLines.push(value);
        }
      }

      if (dataLines.length > 0) {
        payloads.push(dataLines.join("\n"));
      }

      delimiterIndex = this._buffer.indexOf("\n\n");
    }

    return payloads;
  }
}

export class SyncManager {
  private _activeStream?: GxSubscriptionStream;
  private _connectAbortController?: AbortController;
  private _connectGeneration = 0;
  private _isConnecting = false;
  private _kbReady = false;
  private _isDisposed = false;
  private _permanentError = false;
  private _permanentDiagnosticLogged = false;
  private _reconnectTimer?: ReturnType<typeof setTimeout>;
  private _reconnectAttempt = 0;
  private _subscriptionUpdateTimer?: ReturnType<typeof setTimeout>;
  private _subscribedUris = new Set<string>();
  private _recentDocumentOrder = new Map<string, number>();
  private _recencyCounter = 0;
  private _disposables: vscode.Disposable[] = [];
  private readonly _sseParser: SseFrameParser;
  private readonly _initialReconnectDelayMs: number;
  private readonly _maxReconnectDelayMs: number;
  private readonly _subscriptionDebounceMs: number;
  private readonly _refreshDelayMs: number;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly provider: GxFileSystemProvider,
    private readonly shadowService: GxShadowService,
    private readonly onDidSync?: () => void,
    options?: SyncManagerOptions,
  ) {
    this._initialReconnectDelayMs =
      options?.initialReconnectDelayMs ?? DEFAULT_INITIAL_RECONNECT_DELAY_MS;
    this._maxReconnectDelayMs =
      options?.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this._subscriptionDebounceMs =
      options?.subscriptionDebounceMs ?? DEFAULT_SUBSCRIPTION_DEBOUNCE_MS;
    this._refreshDelayMs = options?.refreshDelayMs ?? DEFAULT_REFRESH_DELAY_MS;
    this._sseParser = new SseFrameParser(
      options?.maxSseBufferBytes ?? DEFAULT_MAX_SSE_BUFFER_BYTES,
    );
  }

  public get isPermanentError(): boolean {
    return this._permanentError;
  }

  public get reconnectAttempt(): number {
    return this._reconnectAttempt;
  }

  public get hasPendingReconnectTimer(): boolean {
    return this._reconnectTimer !== undefined;
  }

  public get activeSubscribedUris(): readonly string[] {
    return Array.from(this._subscribedUris);
  }

  public register(): void {
    const syncCommand = vscode.commands.registerCommand(
      "nexus-ide.syncWithKb",
      async () => this.syncActiveEditor(),
    );

    const openListener = vscode.workspace.onDidOpenTextDocument((doc) => {
      if (this.isSyncableGeneXusDocument(doc)) {
        this.recordDocumentRecency(doc.uri);
        this.scheduleSubscriptionRefresh();
      }
    });

    const closeListener = vscode.workspace.onDidCloseTextDocument((doc) => {
      const key = doc.uri.toString();
      this._recentDocumentOrder.delete(key);
      if (this.isSyncableGeneXusDocument(doc)) {
        this.scheduleSubscriptionRefresh();
      }
    });

    const activeEditorListener = vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor && this.isSyncableGeneXusDocument(editor.document)) {
        this.recordDocumentRecency(editor.document.uri);
        this.scheduleSubscriptionRefresh();
      }
    });

    this._disposables.push(
      syncCommand,
      openListener,
      closeListener,
      activeEditorListener,
    );
    this.context.subscriptions.push(
      syncCommand,
      openListener,
      closeListener,
      activeEditorListener,
    );
  }

  /**
   * Starts live KB push subscriptions once a KB session is ready.
   */
  public start(): void {
    if (this._isDisposed) {
      return;
    }

    this._kbReady = true;
    if (this._permanentError || this._activeStream || this._isConnecting) {
      return;
    }

    this.clearReconnectTimer();
    void this.startListening();
  }

  /**
   * Resets permanent protocol errors / backoff state and reconnects cleanly
   * (for example after a backend restart or KB switch).
   */
  public reconnect(): void {
    if (this._isDisposed) {
      return;
    }

    this._kbReady = true;
    this._permanentError = false;
    this._permanentDiagnosticLogged = false;
    this._reconnectAttempt = 0;
    this.closeActiveStream();
    this.clearReconnectTimer();
    this.clearSubscriptionUpdateTimer();
    this.provider.resetGatewaySession?.();
    void this.startListening();
  }

  /**
   * Stops in-flight and active streams and clears all timers without disposing
   * registered commands/listeners.
   */
  public stop(): void {
    this._kbReady = false;
    this.closeActiveStream();
    this.clearReconnectTimer();
    this.clearSubscriptionUpdateTimer();
    this._subscribedUris.clear();
  }

  public async syncActiveEditor(): Promise<boolean> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !this.isSyncableGeneXusDocument(editor.document)) {
      void vscode.window.showErrorMessage(
        "No active GeneXus editor to synchronize with KB.",
      );
      return false;
    }

    return this.syncDocument(editor.document);
  }

  public async syncDocument(doc: vscode.TextDocument): Promise<boolean> {
    if (!this.isSyncableGeneXusDocument(doc)) {
      void vscode.window.showErrorMessage(
        "No active GeneXus editor to synchronize with KB.",
      );
      return false;
    }

    const wasDirty = doc.isDirty;
    if (wasDirty) {
      const choice = await vscode.window.showWarningMessage(
        "This GeneXus editor has unsaved edits. Overwrite local changes with the latest version from the KB?",
        { modal: true },
        CONFIRM_OVERWRITE_LABEL,
      );
      if (choice !== CONFIRM_OVERWRITE_LABEL) {
        return false;
      }
    }

    const objectName = this.resolveObjectNameForDocument(doc);
    if (objectName) {
      this.shadowService.invalidateCache(objectName);
    }

    if (doc.uri.scheme === GX_SCHEME) {
      this.provider.fireFileChange(doc.uri);
      if (wasDirty) {
        await this.tryRevertIfActive(doc.uri);
      }
      this.onDidSync?.();
      void vscode.window.showInformationMessage("Object synchronized with KB.");
      return true;
    }

    let hydrated = false;
    let hydrationErrorMessage: string | undefined;
    try {
      const hydrationResult: HydrationResult | boolean =
        await this.shadowService.hydrateOpenedFile(doc.uri, this.provider);
      if (typeof hydrationResult === "boolean") {
        hydrated = hydrationResult;
      } else {
        hydrated = hydrationResult.status === "hydrated";
        hydrationErrorMessage = hydrationResult.errorMessage;
      }
    } catch (error) {
      Logger.error(`[SyncManager] Manual sync failed for ${doc.uri.fsPath}: ${error}`);
    }

    if (!hydrated) {
      void vscode.window.showErrorMessage(
        hydrationErrorMessage || "Failed to synchronize object with KB.",
      );
      return false;
    }

    this.provider.fireFileChange(doc.uri);
    if (wasDirty) {
      await this.tryRevertIfActive(doc.uri);
    }
    this.onDidSync?.();
    void vscode.window.showInformationMessage("Object synchronized with KB.");
    return true;
  }

  private async tryRevertIfActive(uri: vscode.Uri): Promise<void> {
    if (vscode.window.activeTextEditor?.document.uri.toString() !== uri.toString()) {
      return;
    }
    try {
      await vscode.commands.executeCommand("workbench.action.files.revert");
    } catch (error) {
      Logger.debug(`[SyncManager] Revert after manual sync skipped for ${uri.toString()}: ${error}`);
    }
  }

  public collectOpenSubscriptionUris(): string[] {
    const activeUriStr = vscode.window.activeTextEditor?.document.uri.toString();
    const candidates: Array<{ objectName: string; priority: number; order: number }> = [];
    let index = 0;

    for (const doc of vscode.workspace.textDocuments) {
      if (!this.isSyncableGeneXusDocument(doc)) {
        continue;
      }

      const objectName = this.resolveObjectNameForDocument(doc);
      if (!objectName) {
        continue;
      }

      const uriStr = doc.uri.toString();
      const priority =
        uriStr === activeUriStr
          ? Number.MAX_SAFE_INTEGER
          : (this._recentDocumentOrder.get(uriStr) ?? 0);

      candidates.push({ objectName, priority, order: index++ });
    }

    candidates.sort((a, b) => {
      if (b.priority !== a.priority) {
        return b.priority - a.priority;
      }
      return a.order - b.order;
    });

    const seen = new Set<string>();
    const uris: string[] = [];
    for (const candidate of candidates) {
      const key = candidate.objectName.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      uris.push(`genexus://objects/${candidate.objectName}`);
      if (uris.length >= MAX_MODERN_RESOURCE_SUBSCRIPTIONS) {
        break;
      }
    }

    return uris;
  }

  private async startListening(): Promise<void> {
    if (this._isDisposed || !this._kbReady || this._permanentError || this._isConnecting) {
      return;
    }

    this.closeActiveStream();
    this._sseParser.reset();

    const generation = ++this._connectGeneration;
    const abortController = new AbortController();
    this._connectAbortController = abortController;
    this._isConnecting = true;

    const targetUris = this.collectOpenSubscriptionUris();
    Logger.info(
      `[SyncManager] Opening MCP subscription stream (${targetUris.length} object subscription(s)): ${this.provider.baseUrl}`,
    );

    try {
      const stream = await this.provider.openSubscriptionStream({
        resourceUris: targetUris,
        signal: abortController.signal,
        onData: (chunk) => {
          if (this._isDisposed || generation !== this._connectGeneration) {
            return;
          }
          this.handleSseChunk(chunk);
        },
        onEnd: () => {
          if (this._isDisposed || generation !== this._connectGeneration) {
            return;
          }
          this._activeStream = undefined;
          Logger.info("[SyncManager] Subscription stream ended. Scheduling reconnect...");
          this.scheduleReconnect();
        },
        onError: (err) => {
          if (this._isDisposed || generation !== this._connectGeneration) {
            return;
          }
          this._activeStream = undefined;
          Logger.error(`[SyncManager] Subscription stream error: ${err.message}`);
          this.scheduleReconnect();
        },
      });

      if (this._isDisposed || !this._kbReady || generation !== this._connectGeneration) {
        stream.close();
        return;
      }

      this._isConnecting = false;
      this._connectAbortController = undefined;
      this._activeStream = stream;
      this._reconnectAttempt = 0;
      this._subscribedUris = new Set(stream.subscribedUris);
      Logger.info(
        `[SyncManager] Connected via ${stream.protocol} MCP subscription transport (${stream.subscribedUris.length} URI(s)).`,
      );
    } catch (error) {
      if (generation === this._connectGeneration) {
        this._isConnecting = false;
        this._connectAbortController = undefined;
      }

      if (this._isDisposed || !this._kbReady || generation !== this._connectGeneration || this.isAbortError(error)) {
        return;
      }

      if (error instanceof GxSubscriptionHttpError && error.isPermanent) {
        this._permanentError = true;
        this.clearReconnectTimer();
        if (!this._permanentDiagnosticLogged) {
          this._permanentDiagnosticLogged = true;
          Logger.error(
            `[SyncManager] Live KB sync stopped due to permanent HTTP ${error.statusCode} protocol error (${error.message}). Reconnect or restart the MCP backend after resolving the gateway configuration.`,
          );
        }
        return;
      }

      Logger.error(`[SyncManager] Failed to open MCP subscription stream: ${error}`);
      this.scheduleReconnect();
    }
  }

  private handleSseChunk(chunk: string): void {
    const events = this._sseParser.push(chunk);
    for (const payload of events) {
      this.processSsePayload(payload);
    }
  }

  private processSsePayload(payload: string): void {
    try {
      const data = JSON.parse(payload);
      if (data?.method === "notifications/subscriptions/acknowledged") {
        this._reconnectAttempt = 0;
        Logger.debug("[SyncManager] Modern MCP subscription acknowledged by gateway.");
        return;
      }

      if (data?.method === "notifications/resources/updated") {
        const uri =
          (typeof data?.params?.resourceUri === "string" && data.params.resourceUri.trim()) ||
          (typeof data?.params?.uri === "string" && data.params.uri.trim()) ||
          "";
        if (uri) {
          void this.handleUpdateNotification(uri);
        }
      }
    } catch {
      // Non-JSON SSE event (e.g. legacy session banner), ignore safely.
    }
  }

  private scheduleSubscriptionRefresh(): void {
    if (this._isDisposed || !this._kbReady || this._permanentError || !this._activeStream) {
      return;
    }

    this.clearSubscriptionUpdateTimer();
    this._subscriptionUpdateTimer = setTimeout(() => {
      this._subscriptionUpdateTimer = undefined;
      void this.syncSubscriptionsWithOpenEditors();
    }, this._subscriptionDebounceMs);
  }

  private async syncSubscriptionsWithOpenEditors(): Promise<void> {
    if (this._isDisposed || !this._kbReady || this._permanentError || !this._activeStream) {
      return;
    }

    const desiredObjectUris = this.collectOpenSubscriptionUris();

    if (this._activeStream.protocol === "modern") {
      const currentSet = this._subscribedUris;
      const changed =
        desiredObjectUris.length !== currentSet.size ||
        desiredObjectUris.some((uri) => !currentSet.has(uri));
      if (!changed) {
        return;
      }

      Logger.debug(
        `[SyncManager] Updating modern subscriptions/listen stream (${desiredObjectUris.length} URI(s)).`,
      );
      void this.startListening();
      return;
    }

    // Legacy 2025-11-25 session: subscribe/unsubscribe incrementally over the live session.
    const desiredSet = new Set<string>(["genexus://kb/changes", ...desiredObjectUris]);
    const toAdd = Array.from(desiredSet).filter((uri) => !this._subscribedUris.has(uri));
    const toRemove = Array.from(this._subscribedUris).filter((uri) => !desiredSet.has(uri));

    for (const uri of toAdd) {
      if (this._isDisposed || !this._activeStream) return;
      try {
        await this.provider.subscribeMcpResource(uri);
        this._subscribedUris.add(uri);
      } catch (error) {
        Logger.warn(`[SyncManager] Failed to subscribe to ${uri}: ${error}`);
      }
    }

    for (const uri of toRemove) {
      if (this._isDisposed || !this._activeStream) return;
      try {
        await this.provider.unsubscribeMcpResource(uri);
        this._subscribedUris.delete(uri);
      } catch (error) {
        Logger.warn(`[SyncManager] Failed to unsubscribe from ${uri}: ${error}`);
      }
    }
  }

  private async handleUpdateNotification(uriStr: string): Promise<void> {
    const objectName = this.parseObjectNameFromResourceUri(uriStr);
    if (!objectName) {
      if (uriStr.toLowerCase().includes("/changes")) {
        this.onDidSync?.();
      }
      return;
    }

    // Invalidate cache in ShadowService
    this.shadowService.invalidateCache(objectName);
    this.onDidSync?.();

    const targetLower = objectName.toLowerCase();
    // Find ALL open documents that might match this object (including non-visible tabs)
    // across both file: .gx mirror files and gxkb18: virtual editors.
    const matchingDocs = vscode.workspace.textDocuments.filter((doc) => {
      if (doc.uri.scheme === GX_SCHEME) {
        const parsedName = GxUriParser.parse(doc.uri)?.name;
        if (parsedName && parsedName.toLowerCase() === targetLower) {
          return true;
        }
        const virtualFile = path.basename(doc.uri.path).toLowerCase();
        return (
          virtualFile.startsWith(targetLower + ".") ||
          virtualFile === targetLower + ".gx"
        );
      }

      if (doc.uri.scheme === "file") {
        const parsedName = GxUriParser.parse(doc.uri)?.name;
        if (parsedName && parsedName.toLowerCase() === targetLower) {
          return true;
        }
        const fsPath = doc.uri.fsPath.toLowerCase();
        const fileName = path.basename(fsPath);
        return (
          fileName.startsWith(targetLower + ".") ||
          fileName === targetLower + ".gx"
        );
      }

      return false;
    });

    if (matchingDocs.length > 0) {
      Logger.info(
        `[SyncManager] External change detected for ${objectName}. Refreshing ${matchingDocs.length} documents.`,
      );
      vscode.window.setStatusBarMessage(`$(sync) KB Updated: ${objectName}`, 5000);

      // Wait a bit to ensure the OS/SDK has finished file operations
      if (this._refreshDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this._refreshDelayMs));
      }

      for (const doc of matchingDocs) {
        if (doc.isDirty) {
          Logger.info(`[SyncManager] Skipping refresh for dirty document: ${objectName}`);
          void vscode.window
            .showWarningMessage(
              `KB updated '${objectName}', but you have unsaved local edits.`,
              SYNC_WITH_KB_ACTION_LABEL,
            )
            .then((action) => {
              if (action === SYNC_WITH_KB_ACTION_LABEL) {
                void this.syncDocument(doc);
              }
            });
          continue;
        }

        if (doc.uri.scheme === GX_SCHEME) {
          this.provider.fireFileChange(doc.uri);
          continue;
        }

        // Proactively hydrate to update .gx_mirror file on disk
        const hydrationResult: HydrationResult | boolean =
          await this.shadowService.hydrateOpenedFile(doc.uri, this.provider);
        const success =
          typeof hydrationResult === "boolean"
            ? hydrationResult
            : hydrationResult.status === "hydrated";
        if (success) {
          // Invalidate internal provider caches and tell VS Code to reload the file natively
          this.provider.fireFileChange(doc.uri);
        }
      }
    }
  }

  private scheduleReconnect(): void {
    if (this._isDisposed || !this._kbReady || this._permanentError || this._reconnectTimer) {
      return;
    }

    const delayMs = this.computeReconnectDelayMs(this._reconnectAttempt);
    this._reconnectAttempt += 1;
    Logger.info(
      `[SyncManager] Scheduling reconnect attempt ${this._reconnectAttempt} in ${delayMs}ms...`,
    );

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = undefined;
      void this.startListening();
    }, delayMs);
  }

  public computeReconnectDelayMs(attempt: number): number {
    const exponent = Math.max(0, Math.min(attempt, 30));
    return Math.min(
      this._initialReconnectDelayMs * Math.pow(2, exponent),
      this._maxReconnectDelayMs,
    );
  }

  private parseObjectNameFromResourceUri(uriStr: string): string {
    try {
      const parsed = vscode.Uri.parse(uriStr);
      const authority = parsed.authority.toLowerCase();
      const segments = parsed.path
        .split("/")
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);

      if (authority === "objects" && segments.length > 0) {
        return decodeURIComponent(segments[segments.length - 1]);
      }

      const objectsIndex = segments.findIndex(
        (segment) => segment.toLowerCase() === "objects",
      );
      if (objectsIndex !== -1 && objectsIndex + 1 < segments.length) {
        return decodeURIComponent(segments[objectsIndex + 1]);
      }

      return "";
    } catch {
      return "";
    }
  }

  private isSyncableGeneXusDocument(doc: vscode.TextDocument): boolean {
    if (doc.uri.scheme === GX_SCHEME) {
      return true;
    }
    if (doc.uri.scheme === "file") {
      return (
        doc.uri.fsPath.toLowerCase().endsWith(".gx") ||
        GxUriParser.isGeneXusUri(doc.uri)
      );
    }
    return false;
  }

  private resolveObjectNameForDocument(doc: vscode.TextDocument): string {
    const parsed = GxUriParser.parse(doc.uri);
    if (parsed?.name) {
      return parsed.name;
    }

    const rawPath = doc.uri.scheme === "file" ? doc.uri.fsPath : doc.uri.path;
    const fileName = path.basename(rawPath);
    if (!fileName.toLowerCase().endsWith(".gx")) {
      return "";
    }

    const withoutExt = fileName.slice(0, -3);
    const dotIndex = withoutExt.indexOf(".");
    return dotIndex > 0 ? withoutExt.slice(0, dotIndex) : withoutExt;
  }

  private recordDocumentRecency(uri: vscode.Uri): void {
    this._recencyCounter += 1;
    this._recentDocumentOrder.set(uri.toString(), this._recencyCounter);
  }

  private isAbortError(error: unknown): boolean {
    return (
      (error instanceof Error && error.name === "AbortError") ||
      (typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "ABORT_ERR")
    );
  }

  private closeActiveStream(): void {
    this._connectGeneration += 1;
    this._isConnecting = false;
    this._connectAbortController?.abort();
    this._connectAbortController = undefined;
    this._activeStream?.close();
    this._activeStream = undefined;
  }

  private clearReconnectTimer(): void {
    if (this._reconnectTimer !== undefined) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = undefined;
    }
  }

  private clearSubscriptionUpdateTimer(): void {
    if (this._subscriptionUpdateTimer !== undefined) {
      clearTimeout(this._subscriptionUpdateTimer);
      this._subscriptionUpdateTimer = undefined;
    }
  }

  public dispose(): void {
    this._isDisposed = true;
    this.stop();
    this._recentDocumentOrder.clear();
    for (const disposable of this._disposables) {
      disposable.dispose();
    }
    this._disposables = [];
  }
}
