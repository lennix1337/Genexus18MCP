import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { GxFileSystemProvider, GxSourceSearchHit } from "./gxFileSystem";
import { GxTreeItem, GxTreeProvider } from "./gxTreeProvider";
import { GxSourceSearchProvider } from "./gxSourceSearchProvider";
import { GxActionsProvider } from "./gxActionsProvider";
import {
  GxBuildDiagnosticProvider,
  GxDiagnosticProvider,
} from "./diagnosticProvider";
import { GxShadowService } from "./gxShadowService";
import { GxTestController } from "./gxTestController";
import { GxCodeLensProvider } from "./codeLensProvider";

import { BackendManager, BackendStartResult } from "./managers/BackendManager";
import {
  BackendStartError,
  createDefaultPreflightDependencies,
  notifyKbStartupFailure,
  runInteractiveKbPreflight,
} from "./managers/KbPreflight";
import { KbIndexingOptions, runKbIndexing } from "./managers/KbIndexingController";
import { ShadowManager } from "./managers/ShadowManager";
import { ContextManager } from "./managers/ContextManager";
import { CommandManager } from "./managers/CommandManager";
import {
  IndexingStatusReporter,
  LanguageStatusManager,
} from "./managers/LanguageStatusManager";
import { ProviderManager } from "./managers/ProviderManager";
import { McpDiscoveryManager } from "./managers/McpDiscoveryManager";
import { SyncManager } from "./managers/SyncManager";
import { GxUriParser, MirrorIndexEntry } from "./utils/GxUriParser";
import { resolveGatewayHttpPort, tryReadGatewayConfig } from "./utils/GatewayConfig";
import { throwIfMcpError } from "./utils/McpErrorFormatter";
import { Logger } from "./utils/Logger";
import { 
  COMMAND_RESTART_BACKEND,
  COMMAND_SEARCH_KB_SOURCE,
  COMMAND_SEARCH_KB_SOURCE_CANCEL,
  COMMAND_SEARCH_KB_SOURCE_CLEAR,
  COMMAND_SEARCH_KB_SOURCE_LOAD_MORE,
  COMMAND_SEARCH_KB_SOURCE_OPEN_HIT,
  COMMAND_SEARCH_KB_SOURCE_SELECT_SCOPE,
  COMMAND_SEARCH_KB_SOURCE_SELECT_TYPE,
  COMMAND_SEARCH_KB_SOURCE_TOGGLE_CASE,
  COMMAND_SHOW_OUTPUT,
  CONTEXT_KB_READY,
  CONTEXT_SOURCE_SEARCH_RUNNING,
  GX_SCHEME, 
  STATE_KEY_FOLDER_ADDED, 
  VIEW_EXPLORER, 
  VIEW_SOURCE_SEARCH,
  VIEW_ACTIONS,
  CONFIG_SECTION,
  CONFIG_EXPLORER_AUTO_REVEAL,
  DEFAULT_STATUS_BAR_TIMEOUT,
  ROOT_PARENT_NAME,
} from "./constants";

export interface RevealInExplorerOptions {
  automatic: boolean;
  focus?: boolean;
  isStale?: () => boolean;
}

export async function revealUriInExplorer(
  treeView: Pick<vscode.TreeView<GxTreeItem>, "visible" | "reveal">,
  treeProvider: Pick<GxTreeProvider, "findItemForUri">,
  uri: vscode.Uri | undefined,
  options: RevealInExplorerOptions,
): Promise<boolean> {
  if (!uri || !GxUriParser.isGeneXusUri(uri)) {
    return false;
  }

  if (options.automatic) {
    const autoReveal = vscode.workspace
      .getConfiguration(CONFIG_SECTION)
      .get<boolean>(CONFIG_EXPLORER_AUTO_REVEAL, true);
    if (!autoReveal || !treeView.visible) {
      return false;
    }
  }

  let item: GxTreeItem | undefined;
  try {
    item = await treeProvider.findItemForUri(uri);
  } catch (error) {
    Logger.debug(
      `[Nexus IDE] Failed to resolve KB Explorer node for ${uri.toString()}: ${error}`,
    );
    return false;
  }

  if (!item) {
    return false;
  }

  if (options.automatic) {
    if (!treeView.visible || options.isStale?.()) {
      return false;
    }
  }

  try {
    await treeView.reveal(item, {
      select: true,
      focus: options.focus ?? !options.automatic,
      expand: false,
    });
    return true;
  } catch (error) {
    Logger.debug(
      `[Nexus IDE] Failed to reveal ${uri.toString()} in KB Explorer: ${error}`,
    );
    return false;
  }
}

let backendManager: BackendManager;
const IS_TEST_MODE = process.env.NEXUS_IDE_TEST_MODE === "1";
let isActivated = false;
let activeShadowRoot: string | undefined;
let pendingMountPromise: Promise<void> | undefined;
let pendingKbBootstrapPromise: Promise<void> | undefined;
let pendingManualRestartPromise: Promise<void> | undefined;
let lifecycleLogPath: string | undefined;
let activeProvider: GxFileSystemProvider | undefined;
let activeTreeProvider: GxTreeProvider | undefined;
let activeShadowService: GxShadowService | undefined;
let activeTestController: GxTestController | undefined;
let activeCodeLensProvider: GxCodeLensProvider | undefined;
let activeLanguageStatusManager: LanguageStatusManager | undefined;
let activeSyncManager: SyncManager | undefined;
let initializationPromise: Promise<void> | undefined;

type BootstrapReporter = (message: string) => void;

function reportBootstrapStatus(message: string, report?: BootstrapReporter): void {
  const formatted = `[Nexus IDE] ${message}`;
  Logger.info(formatted);
  appendLifecycleLog(formatted);
  report?.(message);
}

function appendLifecycleLog(message: string): void {
  if (!lifecycleLogPath) {
    return;
  }

  try {
    fs.appendFileSync(
      lifecycleLogPath,
      `[${new Date().toISOString()}] ${message}\n`,
    );
  } catch (e) {
    Logger.debug(`[Nexus IDE] Failed to append lifecycle log: ${e}`);
  }
}

export async function isMirrorReadyForMountAsync(
  shadowRoot: string,
  mirrorIndex?: readonly MirrorIndexEntry[],
): Promise<boolean> {
  if (mirrorIndex !== undefined) {
    return mirrorIndex.length > 0;
  }

  try {
    await fs.promises.access(shadowRoot);
  } catch {
    return false;
  }

  const indexPath = path.join(shadowRoot, ".gx_index.json");
  try {
    const raw = await fs.promises.readFile(indexPath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
      Logger.warn(`[Nexus IDE] Mirror index at ${indexPath} is unreadable or corrupt: ${e}`);
    }
    return false;
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error ?? "");
}

function isGatewayTimeout(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return message.includes("timeout gateway");
}

function isGatewayConnectionRefused(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return message.includes("connect econnrefused");
}

function isRootBrowseEntry(entry: any): boolean {
  if (!entry?.name || !entry?.type) {
    return false;
  }

  if (typeof entry?.parentPath === "string") {
    return entry.parentPath.trim().length === 0;
  }

  const entryParent =
    typeof entry?.parent === "string" ? entry.parent.trim() : "";
  return entryParent.length === 0 || entryParent === ROOT_PARENT_NAME;
}

function containsReplacementCharacter(text: string | undefined): boolean {
  return typeof text === "string" && text.includes("\uFFFD");
}

export async function readIndexStatus(provider: GxFileSystemProvider): Promise<any> {
  const status = await provider.callMcpTool(
    "genexus_lifecycle",
    { action: "status", _ts: Date.now() },
    60000,
  );

  throwIfMcpError(status);

  return status;
}

export async function hasUsableSearchIndex(
  provider: Pick<GxFileSystemProvider, "browseObjects">,
  status: any,
): Promise<boolean> {
  const initialProcessed = Number(status?.processed ?? 0);
  const initialTotal = Number(status?.total ?? 0);
  const initialStatusText =
    typeof status?.status === "string" ? status.status : "";

  if (
    status?.isIndexing !== true &&
    initialTotal > 0 &&
    initialStatusText.toLowerCase() !== "error"
  ) {
    return true;
  }

  if (
    status?.isIndexing === true ||
    initialTotal !== 0 ||
    initialProcessed !== 0 ||
    initialStatusText.toLowerCase() === "complete"
  ) {
    return false;
  }

  try {
    const rootEntries = await provider.browseObjects("");
    return Array.isArray(rootEntries) && rootEntries.some(isRootBrowseEntry);
  } catch (e) {
    Logger.debug(`[Nexus IDE] Root browse fallback check failed: ${e}`);
    return false;
  }
}

export async function rebuildSearchIndex(
  provider: GxFileSystemProvider,
  report?: BootstrapReporter,
  options?: Partial<KbIndexingOptions>,
  indexingReporter: IndexingStatusReporter | undefined = activeLanguageStatusManager,
): Promise<void> {
  reportBootstrapStatus("Starting KB reindex...", report);
  indexingReporter?.reportIndexingStarted("Rebuilding KB index...");
  vscode.window.setStatusBarMessage(
    "$(sync~spin) GeneXus: Rebuilding KB index...",
    5000,
  );

  try {
    const result = await runKbIndexing(provider, {
      pollIntervalMs: 1500,
      includeTimestamp: true,
      ...options,
      onProgress: ({ processed, total, statusText }) => {
        const progressMessage =
          `Indexing KB ${processed}/${total}${statusText ? ` - ${statusText}` : ""}`;

        indexingReporter?.reportIndexingProgress(processed, total, statusText);
        vscode.window.setStatusBarMessage(
          `$(sync~spin) GeneXus: ${progressMessage}`,
          2000,
        );
        reportBootstrapStatus(progressMessage, report);
      },
    });

    if (result.status === "completed") {
      indexingReporter?.reportIndexingCompleted(result.processed, result.total);
      reportBootstrapStatus("Search index completed.", report);
    } else if (result.status === "cancelled") {
      indexingReporter?.reportIndexingCancelled();
    }
  } catch (error) {
    indexingReporter?.reportIndexingError(getErrorMessage(error));
    throw error;
  }
}

async function ensureSearchIndexReady(
  provider: GxFileSystemProvider,
  report?: BootstrapReporter,
): Promise<void> {
  let initialStatus: any;
  try {
    initialStatus = await readIndexStatus(provider);
  } catch (error) {
    if (isGatewayTimeout(error)) {
      reportBootstrapStatus(
        "Index status request timed out. Proceeding directly to materialization queries.",
        report,
      );
      return;
    }
    throw error;
  }
  const initialProcessed = Number(initialStatus?.processed ?? 0);
  const initialTotal = Number(initialStatus?.total ?? 0);
  const initialStatusText =
    typeof initialStatus?.status === "string" ? initialStatus.status : "";

  if (await hasUsableSearchIndex(provider, initialStatus)) {
    reportBootstrapStatus(
      initialTotal > 0
        ? `Search index already available (${initialProcessed}/${initialTotal}${initialStatusText ? ` - ${initialStatusText}` : ""}).`
        : "Search index counters were reset, but root browse already returns objects. Reusing the existing index.",
      report,
    );
    return;
  }

  if (
    initialStatus?.isIndexing !== true &&
    initialTotal === 0 &&
    initialProcessed === 0 &&
    initialStatusText.toLowerCase() !== "complete"
  ) {
    reportBootstrapStatus(
      "Search index unavailable during startup: lifecycle status reported no indexed objects.",
      report,
    );
    vscode.window.setStatusBarMessage(
      "$(sync~spin) GeneXus: Building initial KB index...",
      5000,
    );

    report?.("Building initial KB index...");
    await rebuildSearchIndex(provider, report);
    return;
  }

  await rebuildSearchIndex(provider, report);
}

async function mountMaterializedMirror(
  context: vscode.ExtensionContext,
  provider: GxFileSystemProvider,
  shadowRoot: string,
  mirrorIndex?: readonly MirrorIndexEntry[],
): Promise<void> {
  if (!pendingMountPromise) {
    pendingMountPromise = addKbFolder(context, 5, 2000, provider, shadowRoot, mirrorIndex)
      .finally(() => {
        pendingMountPromise = undefined;
      });
  }

  await pendingMountPromise;
}

export type BootstrapKbOptions = {
  forceRematerialize?: boolean;
  reason?: string;
  skipBackendStart?: boolean;
};

export interface PostBackendStartDependencies {
  notifyServerDefinitionsChanged: () => void;
  refreshDiscoverySnapshot: () => unknown;
  bootstrapKb: (options: BootstrapKbOptions) => Promise<void>;
  setKbReadyContext?: (ready: boolean) => PromiseLike<unknown>;
  isTestMode?: boolean;
}

export interface TrustedBackendStartDependencies {
  isWorkspaceTrusted: () => boolean;
  startBackend: (interactive: boolean) => Promise<BackendStartResult>;
  postStart: PostBackendStartDependencies;
}

export interface BackendRecoveryDependencies {
  notifyServerDefinitionsChanged: () => void;
  refreshDiscoverySnapshot: () => unknown;
  initKb: () => Promise<unknown>;
  reconnectSync?: () => void;
  hasMaterializedWorkspaceAsync: () => Promise<boolean>;
  materializeWorkspace: () => Promise<unknown>;
  setWorkspaceHydrating: (hydrating: boolean) => void;
  refreshTree: () => void;
  clearDirCache: () => void;
  refreshCodeLens?: () => void;
  refreshTests?: () => unknown;
  setKbReadyContext?: (ready: boolean) => PromiseLike<unknown>;
  setStatusBarMessage?: (text: string, hideAfterTimeout: number) => unknown;
  isTestMode?: boolean;
}

export async function finalizeStartedBackend(
  reason: string,
  deps: PostBackendStartDependencies,
): Promise<boolean> {
  deps.notifyServerDefinitionsChanged();
  if (deps.isTestMode ?? IS_TEST_MODE) {
    Logger.info("[Nexus IDE] Test mode: skipping live MCP discovery snapshot.");
    return false;
  }

  Logger.info(
    `[Nexus IDE] Backend started successfully (${reason}). Refreshing MCP discovery snapshot...`,
  );
  void deps.refreshDiscoverySnapshot();

  try {
    await deps.bootstrapKb({
      reason,
      skipBackendStart: true,
    });
    const setContext =
      deps.setKbReadyContext ??
      ((ready: boolean) =>
        vscode.commands.executeCommand("setContext", CONTEXT_KB_READY, ready));
    await setContext(true);
    return true;
  } catch (kbError) {
    Logger.error(`[Nexus IDE] KB init failed (${reason}): ${kbError}`);
    return false;
  }
}

export async function runTrustedBackendStart(
  reason: string,
  deps: TrustedBackendStartDependencies,
): Promise<boolean> {
  if (!deps.isWorkspaceTrusted()) {
    Logger.info(
      `[Nexus IDE] Workspace trust is required before starting the backend (${reason}).`,
    );
    return false;
  }

  const startResult = await deps.startBackend(true);
  if (!startResult.ok) {
    Logger.warn(
      `[Nexus IDE] Backend startup was skipped or aborted (${reason}, ${startResult.reason}): ${startResult.message}`,
    );
    return false;
  }

  return finalizeStartedBackend(reason, deps.postStart);
}

export async function handleBackendRecovered(
  deps: BackendRecoveryDependencies,
): Promise<boolean> {
  Logger.info("[Nexus IDE] Backend recovered. Re-materializing workspace...");
  deps.notifyServerDefinitionsChanged();
  if (!(deps.isTestMode ?? IS_TEST_MODE)) {
    void deps.refreshDiscoverySnapshot();
  }
  try {
    await deps.initKb();
    deps.reconnectSync?.();
    if (!(await deps.hasMaterializedWorkspaceAsync())) {
      deps.setWorkspaceHydrating(true);
      await deps.materializeWorkspace();
      deps.setWorkspaceHydrating(false);
    }
    deps.refreshTree();
    deps.clearDirCache();
    deps.refreshCodeLens?.();
    void deps.refreshTests?.();
    const setContext =
      deps.setKbReadyContext ??
      ((ready: boolean) =>
        vscode.commands.executeCommand("setContext", CONTEXT_KB_READY, ready));
    await setContext(true);
    const setStatus =
      deps.setStatusBarMessage ??
      ((text: string, timeout: number) =>
        vscode.window.setStatusBarMessage(text, timeout));
    setStatus("$(check) GeneXus: Workspace recovered", DEFAULT_STATUS_BAR_TIMEOUT);
    return true;
  } catch (e) {
    deps.setWorkspaceHydrating(false);
    Logger.error(`[Nexus IDE] Re-materialization after recovery failed: ${e}`);
    return false;
  }
}

async function bootstrapKbExplorer(
  context: vscode.ExtensionContext,
  provider: GxFileSystemProvider,
  shadowService: GxShadowService,
  treeProvider: GxTreeProvider,
  options: BootstrapKbOptions = {},
): Promise<void> {
  if (!pendingKbBootstrapPromise) {
    const forceRematerialize = options.forceRematerialize === true;
    const reason = options.reason ?? "manual request";
    const skipBackendStart = options.skipBackendStart === true;

    pendingKbBootstrapPromise = (async () => {
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Window,
            title: "GeneXus KB",
          },
          async (progress) => {
            const report: BootstrapReporter = (message) => {
              progress.report({ message });
            };

            reportBootstrapStatus(`Preparing KB Explorer for ${reason}.`, report);

            if (!skipBackendStart) {
              const startResult = await backendManager.start(provider, true);
              if (!startResult.ok) {
                throw new BackendStartError(startResult, reason);
              }
            }

            await provider.initKb();
            activeSyncManager?.start();
            const mirrorIndex = await shadowService.consolidateLegacyMirrorFilesAsync();
            const mirrorReady = await shadowService.hasMaterializedWorkspaceAsync(mirrorIndex);

            if (!forceRematerialize && mirrorReady) {
              reportBootstrapStatus("Existing mirror is valid. Refreshing Explorer views.", report);
              treeProvider.refresh();
              provider.clearDirCache();
              activeCodeLensProvider?.refresh();
              await mountMaterializedMirror(context, provider, shadowService.shadowRoot, mirrorIndex);
              provider.warmMetadataAfterBootstrap();
              return;
            }

            provider.isWorkspaceHydrating = true;
            try {
              await shadowService.resetMirrorWorkspaceAsync();
              reportBootstrapStatus("Mirror reset complete. Ensuring search index is ready...", report);
              await ensureSearchIndexReady(provider, report);
              reportBootstrapStatus("Materializing workspace mirror...", report);
              await shadowService.materializeWorkspaceWithProgress(provider, (state) => {
                const currentParent =
                  state.currentParent === ROOT_PARENT_NAME ? "KB root" : state.currentParent;
                report(
                  `${state.directoriesCreated} folders, ${state.filesPrepared} files, current: ${currentParent}`,
                );
              });
            } finally {
              provider.isWorkspaceHydrating = false;
            }

            treeProvider.refresh();
            provider.clearDirCache();
            activeCodeLensProvider?.refresh();
            await mountMaterializedMirror(
              context,
              provider,
              shadowService.shadowRoot,
              GxUriParser.getMirrorIndexSnapshot(),
            );
            provider.warmMetadataAfterBootstrap();
            vscode.window.setStatusBarMessage(
              "$(check) GeneXus: Mirror workspace ready",
              DEFAULT_STATUS_BAR_TIMEOUT,
            );
            void activeTestController?.refresh();
          },
        );
      } finally {
        pendingKbBootstrapPromise = undefined;
      }
    })();
  }

  await pendingKbBootstrapPromise;
}

export async function ensureKbExplorerReady(
  context: vscode.ExtensionContext,
  options: BootstrapKbOptions = {},
): Promise<boolean> {
  const reason = options.reason ?? "manual request";
  if (initializationPromise) {
    await initializationPromise;
  }

  if (!activeProvider || !activeTreeProvider || !activeShadowService || !backendManager) {
    await notifyKbStartupFailure(
      reason,
      new Error("Extension services are not ready yet."),
    );
    return false;
  }

  if (!options.skipBackendStart) {
    const preflightOutcome = await runInteractiveKbPreflight(
      createDefaultPreflightDependencies(() => backendManager.checkPreflight()),
    );
    if (!preflightOutcome.ok) {
      if (!preflightOutcome.cancelled) {
        await notifyKbStartupFailure(reason, preflightOutcome.failure);
      }
      return false;
    }
  }

  try {
    await bootstrapKbExplorer(
      context,
      activeProvider,
      activeShadowService,
      activeTreeProvider,
      options,
    );
    await vscode.commands.executeCommand("setContext", CONTEXT_KB_READY, true);
    return true;
  } catch (error) {
    await notifyKbStartupFailure(reason, error);
    return false;
  }
}

export function activate(context: vscode.ExtensionContext) {
  if (isActivated) {
    Logger.info("[Nexus IDE] Activation skipped; extension already initialized.");
    return;
  }
  isActivated = true;
  Logger.activate(context);

  Logger.info("[Nexus IDE] Extension activating...");
  lifecycleLogPath = path.join(context.extensionPath, "extension_lifecycle.log");
  appendLifecycleLog("[Nexus IDE] activate()");

  const provider = new GxFileSystemProvider();
  activeProvider = provider;

  // 1. REGISTER COMMANDS FIRST (Ensure they are always available)
  context.subscriptions.push(
    vscode.commands.registerCommand("nexus-ide.openKb", async () => {
      Logger.info("[Nexus IDE] Command 'nexus-ide.openKb' triggered.");
      await ensureKbExplorerReady(context, {
        forceRematerialize: false,
        reason: "Open KB",
      });
    }),
    vscode.commands.registerCommand("nexus-ide.addKbFolder", async () => {
      Logger.info("[Nexus IDE] Manual 'nexus-ide.addKbFolder' triggered.");
      await ensureKbExplorerReady(context, {
        forceRematerialize: false,
        reason: "Force Add KB Folder",
      });
    }),
    vscode.commands.registerCommand("nexus-ide.refreshFilesystem", async () => {
      Logger.info(
        "[Nexus IDE] Command 'nexus-ide.refreshFilesystem' triggered.",
      );
      await ensureKbExplorerReady(context, {
        forceRematerialize: true,
        reason: "Refresh KB Explorer",
      });
    }),
    vscode.commands.registerCommand(COMMAND_RESTART_BACKEND, async () => {
      Logger.info(`[Nexus IDE] Command '${COMMAND_RESTART_BACKEND}' triggered.`);
      if (pendingManualRestartPromise) {
        return pendingManualRestartPromise;
      }

      const runManualRestart = async (): Promise<void> => {
        if (initializationPromise) {
          await initializationPromise;
        }
        if (!activeProvider || !backendManager) {
          await notifyKbStartupFailure(
            "Restart MCP Backend",
            new Error("Extension services are not ready yet."),
          );
          return;
        }

        try {
          const result = await backendManager.restart(activeProvider, true);
          if (!result.ok) {
            await notifyKbStartupFailure("Restart MCP Backend", result);
          } else {
            activeSyncManager?.reconnect();
          }
        } catch (error) {
          await notifyKbStartupFailure("Restart MCP Backend", error);
        } finally {
          activeLanguageStatusManager?.ensureNotBusy();
        }
      };

      const restartTask = runManualRestart().finally(() => {
        if (pendingManualRestartPromise === restartTask) {
          pendingManualRestartPromise = undefined;
        }
      });
      pendingManualRestartPromise = restartTask;
      return restartTask;
    }),
    vscode.commands.registerCommand(COMMAND_SHOW_OUTPUT, () => {
      Logger.show();
    }),
  );

  // 2. REGISTER FILESYSTEM PROVIDER
  try {
    context.subscriptions.push(
      vscode.workspace.registerFileSystemProvider(GX_SCHEME, provider, {
        isCaseSensitive: false,
        isReadonly: false,
      }),
    );
    Logger.info(
      `[Nexus IDE] GxFileSystemProvider registered for scheme '${GX_SCHEME}'.`,
    );

    // Warm up
    vscode.workspace.fs
      .stat(vscode.Uri.from({ scheme: GX_SCHEME, path: "/" }))
      .then(
        () => Logger.info(`[Nexus IDE] Scheme '${GX_SCHEME}' warm up success.`),
        () => {},
      );
  } catch (e) {
    Logger.error(`[Nexus IDE] FS registration failed: ${e}`);
  }

  // 3. DEFERRED INITIALIZATION
  initializationPromise = (async () => {
    try {
      await initializeExtension(context, provider);
      Logger.info("[Nexus IDE] Initialization complete.");
    } catch (e) {
      Logger.error(`[Nexus IDE] Init error: ${e}`);
      if (e instanceof Error) {
        Logger.error(`[Nexus IDE] Stack: ${e.stack}`);
      }
    }
  })();

  setImmediate(async () => {
    await initializationPromise;
  });

  // Auto-add folder will now happen inside initializeExtension or on command
}

function resolveShadowRootPath(context: vscode.ExtensionContext): string {
  const config = tryReadGatewayConfig(context.extensionPath);
  const configured = config?.Environment?.GX_SHADOW_PATH;
  if (typeof configured === "string" && configured.trim().length > 0) {
    return configured;
  }

  return path.join(context.extensionPath, ".gx_mirror");
}

export async function addKbFolder(
  context: vscode.ExtensionContext,
  maxRetries = 5,
  delayMs = 2000,
  provider?: any,
  shadowRoot?: string,
  mirrorIndex?: readonly MirrorIndexEntry[],
) {
  const folders = vscode.workspace.workspaceFolders || [];
  const targetShadowRoot = shadowRoot || activeShadowRoot || resolveShadowRootPath(context);
  const mirrorReady = await isMirrorReadyForMountAsync(targetShadowRoot, mirrorIndex);

  if (!mirrorReady) {
    reportBootstrapStatus("Mirror is not ready for mount yet. Skipping workspace add.");
    vscode.window.setStatusBarMessage(
      "$(sync~spin) GeneXus: waiting for KB materialization...",
      DEFAULT_STATUS_BAR_TIMEOUT,
    );
    return;
  }

  const shadowUri = vscode.Uri.file(targetShadowRoot);
  const hasShadowFolder = folders.some((f) => f.uri.scheme === "file" && f.uri.fsPath === targetShadowRoot);
  if (hasShadowFolder) {
    reportBootstrapStatus("Mirror workspace already mounted. Forcing refresh.");

    try {
      provider?.clearDirCache?.();
      activeCodeLensProvider?.refresh();
      activeTreeProvider?.refresh();
    } catch (e) {
      Logger.warn(`[Nexus IDE] Failed to refresh mounted mirror folder: ${getErrorMessage(e)}`);
    }

    try {
      await vscode.commands.executeCommand(`${VIEW_EXPLORER}.focus`);
    } catch (e) {
      Logger.debug(`[Nexus IDE] Explorer view focus failed: ${e}`);
    }

    vscode.window.setStatusBarMessage(
      "$(folder-opened) GeneXus KB ready in Explorer",
      DEFAULT_STATUS_BAR_TIMEOUT,
    );
    return;
  }

  if (!hasShadowFolder) {
    reportBootstrapStatus("Checking if mirror workspace is ready for auto-mount...");

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await fs.promises.mkdir(targetShadowRoot, { recursive: true });

        reportBootstrapStatus(`Adding workspace folder: ${targetShadowRoot} on attempt ${attempt}`);
        vscode.workspace.updateWorkspaceFolders(folders.length, 0, {
          uri: shadowUri,
          name: "GeneXus KB",
        });
        context.globalState.update(STATE_KEY_FOLDER_ADDED, true);
        try {
          await vscode.commands.executeCommand(`${VIEW_EXPLORER}.focus`);
        } catch (e) {
          Logger.debug(`[Nexus IDE] Explorer view focus failed: ${e}`);
        }
        vscode.window.setStatusBarMessage(
          "$(folder-opened) GeneXus KB mounted in Explorer",
          DEFAULT_STATUS_BAR_TIMEOUT,
        );
        return; // Success, exit retry loop
      } catch {
        Logger.warn(
          `[Nexus IDE] Mirror mount point not ready yet (Attempt ${attempt}/${maxRetries}). Retrying in ${delayMs}ms...`,
        );
        if (attempt < maxRetries) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        } else {
          Logger.error("[Nexus IDE] Auto-mount failed after maximum retries.");
          vscode.window.showWarningMessage("Failed to connect to GeneXus KB MCP Server. You can try reconnecting manually from the Command Palette.");
        }
      }
    }
  }
}
function initializeExtension(
  context: vscode.ExtensionContext,
  provider: GxFileSystemProvider,
) {
  Logger.info("[Nexus IDE] Starting deferred initialization...");
  appendLifecycleLog("[Nexus IDE] initializeExtension()");
  void vscode.commands.executeCommand("setContext", CONTEXT_KB_READY, false);

  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const port = resolveGatewayHttpPort(context.extensionPath, config);
  Logger.info(`[Nexus IDE] Using MCP port ${port}.`);
  provider.baseUrl = `http://127.0.0.1:${port}/mcp`;
  activeShadowRoot = resolveShadowRootPath(context);

  // Initialize Managers
  backendManager = new BackendManager(context);
  const languageStatusManager = new LanguageStatusManager(context, backendManager);
  activeLanguageStatusManager = languageStatusManager;
  const contextManager = new ContextManager(context, provider, (activeContext) => {
    languageStatusManager.updateActiveContext(activeContext);
  });
  const shadowService = new GxShadowService(provider.baseUrl, activeShadowRoot);
  provider.setShadowService(shadowService);

  const discoveryManager = new McpDiscoveryManager(context, provider, {
    ensureGatewayRunning: async () => {
      if (!BackendManager.isWorkspaceTrusted()) {
        return false;
      }
      const currentConfig = vscode.workspace.getConfiguration(CONFIG_SECTION);
      const currentPort = resolveGatewayHttpPort(
        context.extensionPath,
        currentConfig,
      );
      provider.baseUrl = `http://127.0.0.1:${currentPort}/mcp`;
      const startResult = await backendManager.start(provider, true);
      return startResult.ok;
    },
  });
  discoveryManager.register();

  const diagnosticProvider = new GxDiagnosticProvider(provider);
  provider.setDiagnosticProvider(diagnosticProvider);

  const buildDiagnosticProvider = new GxBuildDiagnosticProvider();
  context.subscriptions.push(buildDiagnosticProvider);

  const treeProvider = new GxTreeProvider(
    shadowService.shadowRoot,
    context.extensionUri,
  );
  activeTreeProvider = treeProvider;
  activeShadowService = shadowService;

  const shadowManager = new ShadowManager(
    context,
    provider,
    shadowService,
    diagnosticProvider,
  );
  shadowManager.register();

  // UI Components
  const treeView = vscode.window.createTreeView(VIEW_EXPLORER, {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  treeView.onDidChangeSelection((e) => {
    if (e.selection.length > 0) {
      const item: any = e.selection[0];
      if (item && item.resourceUri) {
        provider.preWarm(item.resourceUri);
      }
    }
  });

  const actionsProvider = new GxActionsProvider();
  vscode.window.createTreeView(VIEW_ACTIONS, {
    treeDataProvider: actionsProvider,
    showCollapseAll: false,
  });

  void vscode.commands.executeCommand(
    "setContext",
    CONTEXT_SOURCE_SEARCH_RUNNING,
    false,
  );
  const sourceSearchProvider = new GxSourceSearchProvider(provider, shadowService);
  const sourceSearchView = vscode.window.createTreeView(VIEW_SOURCE_SEARCH, {
    treeDataProvider: sourceSearchProvider,
    showCollapseAll: true,
  });
  sourceSearchProvider.bindTreeView(sourceSearchView);
  context.subscriptions.push(
    sourceSearchProvider,
    sourceSearchView,
    vscode.commands.registerCommand(
      COMMAND_SEARCH_KB_SOURCE,
      (initialQuery?: string) => sourceSearchProvider.promptAndSearch(initialQuery),
    ),
    vscode.commands.registerCommand(
      COMMAND_SEARCH_KB_SOURCE_TOGGLE_CASE,
      () => sourceSearchProvider.toggleCaseSensitive(),
    ),
    vscode.commands.registerCommand(
      COMMAND_SEARCH_KB_SOURCE_SELECT_SCOPE,
      () => sourceSearchProvider.selectScope(),
    ),
    vscode.commands.registerCommand(
      COMMAND_SEARCH_KB_SOURCE_SELECT_TYPE,
      () => sourceSearchProvider.selectTypeFilter(),
    ),
    vscode.commands.registerCommand(
      COMMAND_SEARCH_KB_SOURCE_CANCEL,
      () => sourceSearchProvider.cancelSearch(),
    ),
    vscode.commands.registerCommand(
      COMMAND_SEARCH_KB_SOURCE_CLEAR,
      () => sourceSearchProvider.clearResults(),
    ),
    vscode.commands.registerCommand(
      COMMAND_SEARCH_KB_SOURCE_LOAD_MORE,
      () => sourceSearchProvider.loadMore(),
    ),
    vscode.commands.registerCommand(
      COMMAND_SEARCH_KB_SOURCE_OPEN_HIT,
      (hit?: GxSourceSearchHit) => {
        if (hit) {
          return sourceSearchProvider.openHit(hit);
        }
        return undefined;
      },
    ),
  );

  const providerManager = new ProviderManager(
    context,
    provider,
    shadowService,
    undefined,
    buildDiagnosticProvider,
  );
  providerManager.register();
  activeCodeLensProvider = providerManager.codeLensProvider;

  const testController = new GxTestController(provider);
  activeTestController = testController;
  context.subscriptions.push(testController);

  const syncManager = new SyncManager(context, provider, shadowService, () => {
    void testController.refresh();
  });
  activeSyncManager = syncManager;
  syncManager.register();
  context.subscriptions.push({ dispose: () => syncManager.dispose() });

  const revealInExplorer = (
    uri: vscode.Uri | undefined,
    options: RevealInExplorerOptions = { automatic: false, focus: true },
  ) => revealUriInExplorer(treeView, treeProvider, uri, options);

  context.subscriptions.push(
    treeView.onDidChangeVisibility(async (e) => {
      if (!e.visible) {
        return;
      }
      const activeUri = vscode.window.activeTextEditor?.document.uri;
      if (activeUri) {
        await revealInExplorer(activeUri, {
          automatic: true,
          focus: false,
          isStale: () =>
            vscode.window.activeTextEditor?.document.uri.toString() !==
            activeUri.toString(),
        });
      }
    }),
  );

  const commandManager = new CommandManager(
    context,
    provider,
    treeProvider,
    diagnosticProvider,
    contextManager,
    providerManager.historyProvider,
    providerManager.autoFixPreviewProvider,
    providerManager.referenceProvider,
    (options) => discoveryManager.refreshDiscoverySnapshot(options),
    shadowService,
    undefined,
    testController,
    revealInExplorer,
    languageStatusManager,
    providerManager.codeLensProvider,
    providerManager.taskProvider,
  );
  commandManager.register();

  contextManager.register();
  diagnosticProvider.subscribeToEvents(context);

  let pendingBackendRecovery: Promise<boolean> | undefined;
  const pendingMirrorHydrations = new Map<string, Promise<void>>();
  const recoverBackend = async (
    reason: string,
    report?: BootstrapReporter,
  ): Promise<boolean> => {
    if (!pendingBackendRecovery) {
      pendingBackendRecovery = (async () => {
        reportBootstrapStatus(
          `Backend unavailable during ${reason}. Attempting recovery...`,
          report,
        );
        const startResult = await backendManager.start(provider, true);
        if (!startResult.ok) {
          reportBootstrapStatus(
            `Backend recovery could not start during ${reason} (${startResult.reason}): ${startResult.message}`,
            report,
          );
          return false;
        }

        reportBootstrapStatus(
          `Backend recovery completed for ${reason}.`,
          report,
        );
        discoveryManager.notifyServerDefinitionsChanged();
        return true;
      })().finally(() => {
        pendingBackendRecovery = undefined;
      });
    }

    return pendingBackendRecovery;
  };

  // Recovery callback: re-materialize workspace when backend restarts
  backendManager.onRecovered = async () => {
    await handleBackendRecovered({
      notifyServerDefinitionsChanged: () =>
        discoveryManager.notifyServerDefinitionsChanged(),
      refreshDiscoverySnapshot: () =>
        discoveryManager.refreshDiscoverySnapshot(),
      initKb: () => provider.initKb(),
      reconnectSync: () => activeSyncManager?.reconnect(),
      hasMaterializedWorkspaceAsync: () =>
        shadowService.hasMaterializedWorkspaceAsync(),
      materializeWorkspace: () => shadowService.materializeWorkspace(provider),
      setWorkspaceHydrating: (hydrating) => {
        provider.isWorkspaceHydrating = hydrating;
      },
      refreshTree: () => treeProvider.refresh(),
      clearDirCache: () => provider.clearDirCache(),
      refreshCodeLens: () => activeCodeLensProvider?.refresh(),
      refreshTests: () => testController.refresh(),
    });
  };

  const postStartDeps: PostBackendStartDependencies = {
    notifyServerDefinitionsChanged: () =>
      discoveryManager.notifyServerDefinitionsChanged(),
    refreshDiscoverySnapshot: () =>
      discoveryManager.refreshDiscoverySnapshot(),
    bootstrapKb: (options) =>
      bootstrapKbExplorer(context, provider, shadowService, treeProvider, options),
  };

  // Start Backend and register discovery tools
  const startTrustedBackend = async (reason: string): Promise<void> => {
    await runTrustedBackendStart(reason, {
      isWorkspaceTrusted: () => BackendManager.isWorkspaceTrusted(),
      startBackend: (interactive) => backendManager.start(provider, interactive),
      postStart: postStartDeps,
    });
  };

  if (!BackendManager.isWorkspaceTrusted()) {
    context.subscriptions.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        void startTrustedBackend("workspace trust granted");
      }),
    );
  }

  backendManager
    .start(provider)
    .then(async (startResult) => {
      if (!startResult.ok) {
        Logger.warn(
          `[Nexus IDE] Backend startup was skipped or aborted (${startResult.reason}): ${startResult.message}`,
        );
        return;
      }
      await finalizeStartedBackend("startup", postStartDeps);
    })
    .catch((e) => Logger.error(`[Nexus IDE] Backend start failed: ${e}`));

  // Watch for Save event

  const hydrateMirrorDocument = async (doc: vscode.TextDocument): Promise<void> => {
    const hydrateKey = doc.uri.toString();
    const existingHydration = pendingMirrorHydrations.get(hydrateKey);
    if (existingHydration) {
      await existingHydration;
      return;
    }

    const runHydration = async (): Promise<void> => {
      if (!GxUriParser.isGeneXusUri(doc.uri) || doc.uri.scheme !== "file") {
        return;
      }

      const shouldHydrate =
        doc.getText().startsWith("// GXMCP_PLACEHOLDER:") ||
        shadowService.isPlaceholder(doc.uri.fsPath) ||
        containsReplacementCharacter(doc.getText());

      if (!shouldHydrate) {
        return;
      }

      Logger.info(`[Nexus IDE] Hydrating mirror file: ${doc.uri.fsPath}`);
      provider.beginInteractiveHydration();

      let hydrated = false;
      let hydrationError: unknown;
      try {
        hydrated = await shadowService.hydrateOpenedFile(
          doc.uri,
          provider,
          doc.getText(),
        );
      } catch (error) {
        hydrationError = error;
        if (isGatewayConnectionRefused(error)) {
          try {
            const recovered = await recoverBackend("file hydration");
            if (recovered) {
              hydrated = await shadowService.hydrateOpenedFile(
                doc.uri,
                provider,
                doc.getText(),
              );
            }
          } catch (recoveryError) {
            Logger.error(
              `[Nexus IDE] Backend recovery failed for ${doc.uri.fsPath}: ${recoveryError}`,
            );
            return;
          }
        } else {
          Logger.error(`[Nexus IDE] Hydration failed for ${doc.uri.fsPath}: ${error}`);
          return;
        }
      } finally {
        provider.endInteractiveHydration();
      }
      if (!hydrated && shadowService.isPlaceholder(doc.uri.fsPath)) {
        Logger.error(
          `[Nexus IDE] Hydration failed for ${doc.uri.fsPath}: ${hydrationError ?? "hydrate returned false"}`,
        );
      }
      if (!hydrated || doc.isDirty) {
        return;
      }

      let hydratedText: string;
      try {
        hydratedText = fs.readFileSync(doc.uri.fsPath, "utf8");
      } catch (error) {
        Logger.error(`[Nexus IDE] Failed to read hydrated mirror file: ${error}`);
        return;
      }

      if (
        !hydratedText ||
        hydratedText.startsWith("// GXMCP_PLACEHOLDER:") ||
        hydratedText === doc.getText()
      ) {
        return;
      }

      provider.fireFileChange(doc.uri);
      const activeEditor = vscode.window.activeTextEditor;
      if (activeEditor?.document.uri.toString() === doc.uri.toString()) {
        try {
          await vscode.commands.executeCommand("workbench.action.files.revert");
        } catch (error) {
          Logger.error(
            `[Nexus IDE] Failed to revert hydrated mirror file ${doc.uri.fsPath}: ${error}`,
          );
        }
      }

      setTimeout(() => {
        const refreshedDoc = vscode.workspace.textDocuments.find(
          (candidate) => candidate.uri.toString() === doc.uri.toString(),
        );
        if (refreshedDoc) {
          void diagnosticProvider.refreshDiagnostics(refreshedDoc);
        }
      }, 2000);
    };

    const hydrationPromise = runHydration().finally(() => {
      pendingMirrorHydrations.delete(hydrateKey);
    });
    pendingMirrorHydrations.set(hydrateKey, hydrationPromise);
    await hydrationPromise;
  };

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc: vscode.TextDocument) => {
      if (GxUriParser.isGeneXusUri(doc.uri)) {
        setTimeout(() => {
          diagnosticProvider.refreshAll();
        }, 1000);
      }
    }),
    vscode.workspace.onDidOpenTextDocument(async (doc: vscode.TextDocument) => {
      await hydrateMirrorDocument(doc);
    }),
    vscode.window.onDidChangeActiveTextEditor(async (editor) => {
      if (!editor) {
        return;
      }

      await hydrateMirrorDocument(editor.document);
      await revealInExplorer(editor.document.uri, {
        automatic: true,
        focus: false,
        isStale: () =>
          vscode.window.activeTextEditor?.document.uri.toString() !==
          editor.document.uri.toString(),
      });
    }),
  );

  const visibleMirrorDocs = Array.from(
    new Map(
      vscode.window.visibleTextEditors.map((editor) => [
        editor.document.uri.toString(),
        editor.document,
      ]),
    ).values(),
  );

  void Promise.all(
    visibleMirrorDocs.map((doc) => hydrateMirrorDocument(doc)),
  ).catch((error) => {
    Logger.error(`[Nexus IDE] Initial mirror hydration failed: ${error}`);
  });

  Logger.info("[Nexus IDE] Deferred initialization complete.");
}

export async function deactivate(): Promise<void> {
  appendLifecycleLog("[Nexus IDE] deactivate()");
  isActivated = false;
  void vscode.commands.executeCommand("setContext", CONTEXT_KB_READY, false);
  activeTestController = undefined;
  activeLanguageStatusManager = undefined;
  activeSyncManager?.dispose();
  activeSyncManager = undefined;
  pendingManualRestartPromise = undefined;
  if (activeShadowService) {
    try {
      await activeShadowService.flushMirrorIndex();
    } catch (error) {
      Logger.error(`[Nexus IDE] Failed to flush mirror index during deactivate: ${error}`);
    }
  }
  if (backendManager) {
    backendManager.stop();
  }
}
