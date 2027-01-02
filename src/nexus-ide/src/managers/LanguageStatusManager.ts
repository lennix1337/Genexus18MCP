import * as vscode from "vscode";
import {
  COMMAND_INDEX_KB,
  COMMAND_OPEN_KB,
  COMMAND_RESTART_BACKEND,
  COMMAND_RETRY_HYDRATION,
  COMMAND_SHOW_OUTPUT,
  CONFIG_KB_PATH,
  CONFIG_SECTION,
  LANGUAGE_STATUS_BACKEND_ID,
  LANGUAGE_STATUS_KB_CONTEXT_ID,
} from "../constants";
import {
  BackendManager,
  BackendStatusEvent,
} from "./BackendManager";

export const GENEXUS_DOCUMENT_SELECTOR: vscode.DocumentSelector = {
  language: "genexus",
};

export interface ActiveGxContext {
  objectName: string;
  part: string;
  uri?: vscode.Uri;
}

export interface IndexingStatusReporter {
  reportIndexingStarted(message?: string): void;
  reportIndexingProgress(processed: number, total: number, statusText?: string): void;
  reportIndexingCompleted(processed?: number, total?: number): void;
  reportIndexingCancelled(): void;
  reportIndexingError(message: string): void;
}

export interface HydrationStatusReporter {
  reportHydrationStarted(targetLabel: string, uri?: vscode.Uri): void;
  reportHydrationCompleted(uri?: vscode.Uri): void;
  reportHydrationFailed(targetLabel: string, message: string, uri?: vscode.Uri): void;
  clearHydrationStatus(uri?: vscode.Uri): void;
}

export interface LanguageStatusManagerOptions {
  isWorkspaceTrusted?: () => boolean;
  getConfiguredKbPath?: () => string;
  createLanguageStatusItem?: typeof vscode.languages.createLanguageStatusItem;
}

type IndexingState =
  | { state: "idle" }
  | { state: "running"; processed: number; total: number; statusText?: string; message?: string }
  | { state: "error"; message: string };

type HydrationUiState =
  | { state: "idle" }
  | { state: "hydrating"; targetLabel: string; uriKey?: string }
  | { state: "failed"; targetLabel: string; message: string; uriKey?: string; uri?: vscode.Uri };

export class LanguageStatusManager
  implements vscode.Disposable, IndexingStatusReporter, HydrationStatusReporter
{
  public readonly backendStatusItem: vscode.LanguageStatusItem;
  public readonly kbContextStatusItem: vscode.LanguageStatusItem;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly isWorkspaceTrustedFn: () => boolean;
  private readonly getConfiguredKbPathFn: () => string;

  private backendStatus: BackendStatusEvent;
  private indexingState: IndexingState = { state: "idle" };
  private hydrationState: HydrationUiState = { state: "idle" };
  private activeContext: ActiveGxContext | undefined;
  private activeKbPath: string;
  private disposed = false;

  constructor(
    context: vscode.ExtensionContext,
    backendManager?: Pick<BackendManager, "onDidChangeStatus" | "currentStatus">,
    options: LanguageStatusManagerOptions = {},
  ) {
    this.isWorkspaceTrustedFn =
      options.isWorkspaceTrusted ?? (() => BackendManager.isWorkspaceTrusted());
    this.getConfiguredKbPathFn =
      options.getConfiguredKbPath ??
      (() =>
        vscode.workspace
          .getConfiguration(CONFIG_SECTION)
          .get<string>(CONFIG_KB_PATH, "")
          .trim());

    const createItem =
      options.createLanguageStatusItem ?? vscode.languages.createLanguageStatusItem;

    this.backendStatusItem = createItem(
      LANGUAGE_STATUS_BACKEND_ID,
      GENEXUS_DOCUMENT_SELECTOR,
    );
    this.backendStatusItem.name = "GeneXus MCP Gateway";

    this.kbContextStatusItem = createItem(
      LANGUAGE_STATUS_KB_CONTEXT_ID,
      GENEXUS_DOCUMENT_SELECTOR,
    );
    this.kbContextStatusItem.name = "GeneXus KB Context";

    this.disposables.push(this.backendStatusItem, this.kbContextStatusItem);

    this.activeKbPath = this.getConfiguredKbPathFn();
    this.backendStatus = this.resolveInitialBackendStatus(backendManager?.currentStatus);

    if (backendManager?.onDidChangeStatus) {
      this.disposables.push(
        backendManager.onDidChangeStatus((event) => {
          this.handleBackendStatus(event);
        }),
      );
    }

    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`${CONFIG_SECTION}.${CONFIG_KB_PATH}`)) {
          this.refreshConfigurationState();
        }
      }),
    );

    if (typeof vscode.workspace.onDidGrantWorkspaceTrust === "function") {
      this.disposables.push(
        vscode.workspace.onDidGrantWorkspaceTrust(() => {
          this.refreshConfigurationState();
        }),
      );
    }

    context.subscriptions?.push(this);

    this.renderBackendStatus();
    this.renderKbContextStatus();
  }

  public handleBackendStatus(event: BackendStatusEvent): void {
    if (this.disposed) {
      return;
    }

    if (typeof event.kbPath === "string") {
      this.activeKbPath = event.kbPath.trim();
    }

    this.backendStatus = event;
    if (
      event.kind === "disconnected" ||
      event.kind === "stopped" ||
      event.kind === "error" ||
      event.kind === "missing-kb" ||
      event.kind === "untrusted-workspace"
    ) {
      if (this.indexingState.state === "running") {
        this.indexingState = { state: "idle" };
      }
    }

    this.renderBackendStatus();
    this.renderKbContextStatus();
  }

  public updateActiveContext(activeContext: ActiveGxContext | undefined): void {
    if (this.disposed) {
      return;
    }

    this.activeContext = activeContext;
    this.renderKbContextStatus();
  }

  public reportIndexingStarted(message = "Indexing KB..."): void {
    if (this.disposed) {
      return;
    }

    this.indexingState = {
      state: "running",
      processed: 0,
      total: 0,
      message,
    };
    this.renderBackendStatus();
  }

  public reportIndexingProgress(
    processed: number,
    total: number,
    statusText?: string,
  ): void {
    if (this.disposed) {
      return;
    }

    this.indexingState = {
      state: "running",
      processed,
      total,
      statusText,
    };
    this.renderBackendStatus();
  }

  public reportIndexingCompleted(processed?: number, total?: number): void {
    if (this.disposed) {
      return;
    }

    this.indexingState = { state: "idle" };
    if (
      this.backendStatus.kind === "connected" ||
      this.backendStatus.kind === "starting"
    ) {
      const countDetail =
        typeof total === "number" && total > 0
          ? `Indexed ${processed ?? total}/${total} objects`
          : "KB search index ready";
      this.backendStatus = {
        ...this.backendStatus,
        kind: "connected",
        detail: countDetail,
      };
    }
    this.renderBackendStatus();
  }

  public reportIndexingCancelled(): void {
    if (this.disposed) {
      return;
    }

    this.indexingState = { state: "idle" };
    this.renderBackendStatus();
  }

  public reportIndexingError(message: string): void {
    if (this.disposed) {
      return;
    }

    this.indexingState = {
      state: "error",
      message: message || "KB indexing failed.",
    };
    this.renderBackendStatus();
  }

  public reportHydrationStarted(targetLabel: string, uri?: vscode.Uri): void {
    if (this.disposed) {
      return;
    }

    this.hydrationState = {
      state: "hydrating",
      targetLabel: targetLabel || "GeneXus object",
      uriKey: uri?.toString(),
    };
    this.renderKbContextStatus();
  }

  public reportHydrationCompleted(uri?: vscode.Uri): void {
    if (this.disposed) {
      return;
    }

    if (
      uri &&
      this.hydrationState.state !== "idle" &&
      this.hydrationState.uriKey &&
      this.hydrationState.uriKey !== uri.toString()
    ) {
      return;
    }

    this.hydrationState = { state: "idle" };
    this.renderKbContextStatus();
  }

  public reportHydrationFailed(
    targetLabel: string,
    message: string,
    uri?: vscode.Uri,
  ): void {
    if (this.disposed) {
      return;
    }

    this.hydrationState = {
      state: "failed",
      targetLabel: targetLabel || "GeneXus object",
      message: message || "Failed to load object from KB.",
      uriKey: uri?.toString(),
      uri,
    };
    this.renderKbContextStatus();
  }

  public clearHydrationStatus(uri?: vscode.Uri): void {
    this.reportHydrationCompleted(uri);
  }

  public ensureNotBusy(): void {
    if (this.disposed) {
      return;
    }

    if (this.indexingState.state === "running") {
      this.indexingState = { state: "idle" };
    }
    if (this.hydrationState.state === "hydrating") {
      this.hydrationState = { state: "idle" };
      this.kbContextStatusItem.busy = false;
      this.renderKbContextStatus();
    }
    if (this.backendStatus.kind === "starting") {
      this.backendStatus = this.resolveInitialBackendStatus(undefined);
    }
    this.backendStatusItem.busy = false;
    this.renderBackendStatus();
  }

  public refreshConfigurationState(): void {
    if (this.disposed) {
      return;
    }

    this.activeKbPath = this.getConfiguredKbPathFn();

    if (!this.isWorkspaceTrustedFn()) {
      this.backendStatus = {
        kind: "untrusted-workspace",
        message: "Workspace trust is required to start the local GeneXus MCP backend.",
      };
    } else if (!this.activeKbPath) {
      this.backendStatus = {
        kind: "missing-kb",
        message: "GeneXus Knowledge Base path is not configured.",
        kbPath: "",
      };
    } else if (
      this.backendStatus.kind === "untrusted-workspace" ||
      this.backendStatus.kind === "missing-kb"
    ) {
      this.backendStatus = {
        kind: "stopped",
        kbPath: this.activeKbPath,
        message: "MCP Gateway not started",
      };
    }

    this.renderBackendStatus();
    this.renderKbContextStatus();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    while (this.disposables.length > 0) {
      const disposable = this.disposables.pop();
      disposable?.dispose();
    }
  }

  private resolveInitialBackendStatus(
    existingStatus: BackendStatusEvent | undefined,
  ): BackendStatusEvent {
    if (existingStatus) {
      if (typeof existingStatus.kbPath === "string" && existingStatus.kbPath.trim()) {
        this.activeKbPath = existingStatus.kbPath.trim();
      }
      return existingStatus;
    }

    if (!this.isWorkspaceTrustedFn()) {
      return {
        kind: "untrusted-workspace",
        message: "Workspace trust is required to start the local GeneXus MCP backend.",
      };
    }

    if (!this.activeKbPath) {
      return {
        kind: "missing-kb",
        message: "GeneXus Knowledge Base path is not configured.",
        kbPath: "",
      };
    }

    return {
      kind: "stopped",
      kbPath: this.activeKbPath,
      message: "MCP Gateway idle",
    };
  }

  private renderBackendStatus(): void {
    if (this.disposed) {
      return;
    }

    const item = this.backendStatusItem;

    if (this.indexingState.state === "running") {
      const { processed, total, statusText, message } = this.indexingState;
      item.severity = vscode.LanguageStatusSeverity.Information;
      item.busy = true;
      item.text = total > 0 ? `Indexing KB (${processed}/${total})` : "Indexing KB...";
      item.detail = statusText || message || "Building GeneXus search index";
      item.command = {
        command: COMMAND_SHOW_OUTPUT,
        title: "Show Output",
        tooltip: "Open GeneXus Nexus IDE output log",
      };
      return;
    }

    if (this.indexingState.state === "error") {
      item.severity = vscode.LanguageStatusSeverity.Error;
      item.busy = false;
      item.text = "KB Indexing Failed";
      item.detail = this.indexingState.message;
      item.command = {
        command: COMMAND_INDEX_KB,
        title: "Index KB",
        tooltip: "Retry GeneXus KB indexing",
      };
      return;
    }

    switch (this.backendStatus.kind) {
      case "untrusted-workspace":
        item.severity = vscode.LanguageStatusSeverity.Warning;
        item.busy = false;
        item.text = "Workspace Untrusted";
        item.detail =
          this.backendStatus.message ||
          "Trust this workspace and open a KB to start the GeneXus MCP Gateway.";
        item.command = {
          command: COMMAND_OPEN_KB,
          title: "Open KB",
          tooltip: "Open a GeneXus Knowledge Base",
        };
        break;

      case "missing-kb":
        item.severity = vscode.LanguageStatusSeverity.Warning;
        item.busy = false;
        item.text = "No KB Configured";
        item.detail =
          this.backendStatus.message ||
          "Configure a GeneXus Knowledge Base path to start the MCP Gateway.";
        item.command = {
          command: COMMAND_OPEN_KB,
          title: "Open KB",
          tooltip: "Open a GeneXus Knowledge Base",
        };
        break;

      case "starting":
        item.severity = vscode.LanguageStatusSeverity.Information;
        item.busy = true;
        item.text = this.backendStatus.message || "Starting MCP Gateway...";
        item.detail = this.formatKbFolderName()
          ? `KB: ${this.formatKbFolderName()}`
          : "Connecting to GeneXus MCP Gateway";
        item.command = {
          command: COMMAND_SHOW_OUTPUT,
          title: "Show Output",
          tooltip: "Open GeneXus Nexus IDE output log",
        };
        break;

      case "connected":
        item.severity = vscode.LanguageStatusSeverity.Information;
        item.busy = false;
        item.text = "MCP Gateway Ready";
        item.detail =
          this.backendStatus.detail ||
          (this.backendStatus.reused
            ? "Connected to running MCP Gateway"
            : "Connected to GeneXus MCP Gateway");
        item.command = {
          command: COMMAND_INDEX_KB,
          title: "Index KB",
          tooltip: "Rebuild the GeneXus Knowledge Base search index",
        };
        break;

      case "degraded":
        item.severity = vscode.LanguageStatusSeverity.Warning;
        item.busy = false;
        item.text =
          typeof this.backendStatus.consecutiveFailures === "number"
            ? `MCP Gateway Retrying (${this.backendStatus.consecutiveFailures}/3)`
            : "MCP Gateway Unresponsive";
        item.detail =
          this.backendStatus.message ||
          "Health check ping failed; retrying connection.";
        item.command = {
          command: COMMAND_RESTART_BACKEND,
          title: "Restart Backend",
          tooltip: "Restart the GeneXus MCP Gateway",
        };
        break;

      case "auto-start-disabled":
      case "stopped":
        item.severity = vscode.LanguageStatusSeverity.Warning;
        item.busy = false;
        item.text =
          this.backendStatus.kind === "auto-start-disabled"
            ? "MCP Gateway Paused"
            : "MCP Gateway Stopped";
        item.detail =
          this.backendStatus.message ||
          "Start or restart the GeneXus MCP Gateway to reconnect.";
        item.command = {
          command: COMMAND_RESTART_BACKEND,
          title: "Restart Backend",
          tooltip: "Start or restart the GeneXus MCP Gateway",
        };
        break;

      case "disconnected":
      case "error":
      default:
        item.severity = vscode.LanguageStatusSeverity.Error;
        item.busy = false;
        item.text =
          this.backendStatus.kind === "disconnected"
            ? "MCP Gateway Disconnected"
            : "MCP Gateway Error";
        item.detail =
          this.backendStatus.detail ||
          this.backendStatus.message ||
          "GeneXus MCP Gateway is unavailable.";
        item.command = {
          command: COMMAND_RESTART_BACKEND,
          title: "Restart Backend",
          tooltip: "Restart the GeneXus MCP Gateway",
        };
        break;
    }
  }

  private renderKbContextStatus(): void {
    if (this.disposed) {
      return;
    }

    const item = this.kbContextStatusItem;
    const kbFolder = this.formatKbFolderName();
    const isTrusted = this.isWorkspaceTrustedFn();

    item.busy = false;
    item.command = {
      command: COMMAND_SHOW_OUTPUT,
      title: "Show Output",
      tooltip: "Open GeneXus Nexus IDE output log",
    };

    if (!isTrusted) {
      item.severity = vscode.LanguageStatusSeverity.Warning;
      item.text = "KB Context Unavailable";
      item.detail = "Workspace trust is required";
      return;
    }

    if (this.hydrationState.state === "hydrating") {
      item.severity = vscode.LanguageStatusSeverity.Information;
      item.busy = true;
      item.text = `Loading ${this.hydrationState.targetLabel}...`;
      item.detail = "Hydrating GeneXus object from KB";
      item.command = {
        command: COMMAND_SHOW_OUTPUT,
        title: "Show Output",
        tooltip: "Open GeneXus Nexus IDE output log",
      };
      return;
    }

    if (
      this.hydrationState.state === "failed" &&
      (!this.activeContext?.uri ||
        !this.hydrationState.uriKey ||
        this.activeContext.uri.toString() === this.hydrationState.uriKey)
    ) {
      item.severity = vscode.LanguageStatusSeverity.Error;
      item.busy = false;
      item.text = `Failed to load ${this.hydrationState.targetLabel}`;
      item.detail = this.hydrationState.message;
      item.command = {
        command: COMMAND_RETRY_HYDRATION,
        title: "Retry",
        tooltip: "Retry loading GeneXus object from KB",
        arguments: this.hydrationState.uri ? [this.hydrationState.uri] : undefined,
      };
      return;
    }

    if (!kbFolder && !this.activeContext) {
      item.severity = vscode.LanguageStatusSeverity.Warning;
      item.text = "No KB Selected";
      item.detail = "Open a GeneXus Knowledge Base";
      return;
    }

    item.severity = vscode.LanguageStatusSeverity.Information;
    if (this.activeContext) {
      item.text = `${this.activeContext.objectName} (${this.activeContext.part})`;
      item.detail = kbFolder ? `KB: ${kbFolder}` : "Active GeneXus object";
    } else {
      item.text = kbFolder;
      item.detail = "Active GeneXus Knowledge Base";
    }
  }

  private formatKbFolderName(): string {
    const raw = this.activeKbPath.trim();
    if (!raw) {
      return "";
    }
    const normalized = raw.replace(/[\\/]+$/, "");
    const segments = normalized.split(/[\\/]/).filter(Boolean);
    return segments[segments.length - 1] || normalized;
  }
}
