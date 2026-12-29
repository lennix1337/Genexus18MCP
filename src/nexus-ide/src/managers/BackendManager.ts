import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import * as cp from "child_process";
import { GxFileSystemProvider } from "../gxFileSystem";
import { Logger } from "../utils/Logger";
import { notifyKbStartupFailure } from "./KbPreflight";
import {
  buildGatewayIdentity,
  GATEWAY_LEASE_STALE_AFTER_MS,
  GatewayIdentity,
  readGatewayLease,
  readJsonFile,
  resolveGatewayConfigPath,
  resolveGatewayHttpPort,
} from "../utils/GatewayConfig";
import { 
  CONFIG_SECTION, 
  CONFIG_AUTO_START, 
  CONFIG_KB_PATH,
  CONFIG_INSTALL_PATH,
  HEALTH_CHECK_INTERVAL,
  HEALTH_CHECK_TIMEOUT,
  HEALTH_CHECK_TIMEOUT_INDEXING
} from "../constants";

export type BackendStartFailureReason =
  | "untrusted-workspace"
  | "missing-kb-path"
  | "invalid-installation-path"
  | "missing-gateway-binary"
  | "auto-start-disabled"
  | "gateway-startup-error";

export type BackendStartFailure = {
  ok: false;
  reason: BackendStartFailureReason;
  message: string;
  detail?: string;
  path?: string;
};

export type BackendStartResult =
  | { ok: true; reused: boolean }
  | BackendStartFailure;

type ResolvedStartupEnvironment = {
  config: vscode.WorkspaceConfiguration;
  configFile: string;
  persistedConfig: any;
  backendDir: string;
  gatewayExe: string;
  kbPath: string;
  installationPath: string;
};

export type BackendPreflightResult =
  | ({ ok: true } & ResolvedStartupEnvironment)
  | BackendStartFailure;

export type BackendStatusKind =
  | "untrusted-workspace"
  | "missing-kb"
  | "auto-start-disabled"
  | "starting"
  | "connected"
  | "degraded"
  | "disconnected"
  | "stopped"
  | "error";

export interface BackendStatusEvent {
  kind: BackendStatusKind;
  message?: string;
  detail?: string;
  kbPath?: string;
  reused?: boolean;
  consecutiveFailures?: number;
  failureReason?: BackendStartFailureReason;
}

export class BackendManager {
  private backendProcess: cp.ChildProcess | undefined;
  private healthMonitor: BackendHealthMonitor | undefined;
  private ownsBackendProcess = false;
  private isStopping = false;
  private pendingRestartPromise: Promise<BackendStartResult> | undefined;
  private readonly _onDidChangeStatus = new vscode.EventEmitter<BackendStatusEvent>();
  public readonly onDidChangeStatus: vscode.Event<BackendStatusEvent> = this._onDidChangeStatus.event;
  private _currentStatus: BackendStatusEvent | undefined;
  public onRecovered: (() => Promise<void>) | undefined;
  private static readonly STARTUP_RETRIES = 20;
  private static readonly STARTUP_DELAY_MS = 1500;
  private readonly backendLogPath: string;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.backendLogPath = path.join(
      this.context.extensionPath,
      "backend_manager_debug.log",
    );
    this.context.subscriptions?.push(this._onDidChangeStatus);
  }

  public get currentStatus(): BackendStatusEvent | undefined {
    return this._currentStatus;
  }

  public notifyHealthStatus(event: BackendStatusEvent): void {
    this.emitStatus(event);
  }

  private emitStatus(event: BackendStatusEvent): void {
    const nextEvent: BackendStatusEvent = {
      ...event,
      kbPath: event.kbPath ?? this._currentStatus?.kbPath,
    };
    this._currentStatus = nextEvent;
    this._onDidChangeStatus.fire(nextEvent);
  }

  private emitPreflightFailure(failure: BackendStartFailure): void {
    if (failure.reason === "untrusted-workspace") {
      this.emitStatus({
        kind: "untrusted-workspace",
        message: failure.message,
        failureReason: failure.reason,
      });
      return;
    }

    if (failure.reason === "missing-kb-path") {
      this.emitStatus({
        kind: "missing-kb",
        message: failure.message,
        detail: failure.path,
        kbPath: "",
        failureReason: failure.reason,
      });
      return;
    }

    this.emitStatus({
      kind: "error",
      message: failure.message,
      detail: failure.detail ?? failure.path,
      failureReason: failure.reason,
    });
  }

  /**
   * Starting the Gateway persists KB/install configuration and spawns a local
   * process. VS Code must explicitly trust the workspace before either side
   * effect is allowed.
   */
  static isWorkspaceTrusted(): boolean {
    return BackendManager.canStartWorkspace(vscode.workspace.isTrusted);
  }

  static canStartWorkspace(isTrusted: boolean | undefined): boolean {
    return isTrusted !== false;
  }

  static shouldPersistRuntimeConfig(forceStart: boolean, autoStart: boolean | undefined): boolean {
    return forceStart || autoStart === true;
  }

  static resolveExistingDirectory(candidate: string | undefined): string {
    const trimmed = typeof candidate === "string" ? candidate.trim() : "";
    if (!trimmed) {
      return "";
    }

    try {
      if (fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory()) {
        return trimmed;
      }
    } catch (e) {
      Logger.debug(`[BackendManager] Failed to inspect directory '${trimmed}': ${e}`);
    }

    return "";
  }

  private static hasExplicitSettingValue(
    config: vscode.WorkspaceConfiguration,
    key: string,
  ): boolean {
    const inspected = config.inspect<string>(key);
    const explicitValues = [
      inspected?.workspaceFolderValue,
      inspected?.workspaceValue,
      inspected?.globalValue,
    ];
    return explicitValues.some(
      (value) => typeof value === "string" && value.trim().length > 0,
    );
  }

  async checkPreflight(
    configOverride?: vscode.WorkspaceConfiguration,
  ): Promise<BackendPreflightResult> {
    if (!BackendManager.isWorkspaceTrusted()) {
      this.trace("Backend startup blocked because the workspace is not trusted.");
      Logger.warn(
        "[BackendManager] Workspace is not trusted; backend startup and config persistence are blocked.",
      );
      return {
        ok: false,
        reason: "untrusted-workspace",
        message: "Workspace trust is required to start the local GeneXus MCP backend.",
      };
    }

    const config = configOverride ?? vscode.workspace.getConfiguration(CONFIG_SECTION);
    const configFile = resolveGatewayConfigPath(this.context.extensionPath);

    let persistedConfig: any = undefined;
    if (fs.existsSync(configFile)) {
      try {
        persistedConfig = readJsonFile(configFile);
      } catch (e) {
        Logger.error(`[BackendManager] Failed to read canonical config.json: ${e}`);
      }
    }

    const configuredKbPath = config.get<string>(CONFIG_KB_PATH, "").trim();
    const explicitKbSetting = BackendManager.hasExplicitSettingValue(config, CONFIG_KB_PATH);
    const discoveredKbPath = await this.findBestKbPath(config);
    const kbPath =
      discoveredKbPath ||
      (!explicitKbSetting
        ? BackendManager.resolveExistingDirectory(persistedConfig?.Environment?.KBPath)
        : "");

    if (!kbPath) {
      this.trace(`Preflight failed: missing or invalid kbPath='${configuredKbPath}'`);
      Logger.info(
        "[BackendManager] Missing or invalid KB Path. Backend startup aborted.",
      );
      return {
        ok: false,
        reason: "missing-kb-path",
        message: configuredKbPath
          ? `Configured GeneXus Knowledge Base folder does not exist: ${configuredKbPath}`
          : "GeneXus Knowledge Base path is not configured.",
        path: configuredKbPath || undefined,
      };
    }

    const configuredInstallPath = config.get<string>(CONFIG_INSTALL_PATH, "").trim();
    const explicitInstallSetting = BackendManager.hasExplicitSettingValue(
      config,
      CONFIG_INSTALL_PATH,
    );
    const validInstallPath = this.findBestInstallationPath(config);
    const installationPath =
      validInstallPath ||
      (!explicitInstallSetting
        ? BackendManager.resolveExistingDirectory(persistedConfig?.GeneXus?.InstallationPath)
        : "");

    if (!installationPath) {
      this.trace(
        `Preflight failed: invalid installationPath='${configuredInstallPath}'`,
      );
      Logger.info(
        "[BackendManager] Missing or invalid GeneXus installation path. Backend startup aborted.",
      );
      return {
        ok: false,
        reason: "invalid-installation-path",
        message: configuredInstallPath
          ? `GeneXus 18 installation directory was not found: ${configuredInstallPath}`
          : "GeneXus 18 installation path is not configured.",
        path: configuredInstallPath || undefined,
      };
    }

    const resolvedBackend = this.resolveBackendDirectory();
    const backendDir = resolvedBackend.backendDir;
    const gatewayExe = resolvedBackend.gatewayExe;

    if (!fs.existsSync(gatewayExe)) {
      this.trace(`Gateway executable not found: ${gatewayExe}`);
      Logger.error(
        `[BackendManager] GeneXus MCP Gateway executable not found at: ${gatewayExe}`,
      );
      return {
        ok: false,
        reason: "missing-gateway-binary",
        message: "GeneXus MCP Gateway executable was not found.",
        detail: `Expected gateway binary at: ${gatewayExe}`,
        path: gatewayExe,
      };
    }

    return {
      ok: true,
      config,
      configFile,
      persistedConfig,
      backendDir,
      gatewayExe,
      kbPath,
      installationPath,
    };
  }

  async start(
    provider: GxFileSystemProvider,
    forceStart = false,
  ): Promise<BackendStartResult> {
    const preflight = await this.checkPreflight();
    if (!preflight.ok) {
      this.emitPreflightFailure(preflight);
      return preflight;
    }

    const {
      config,
      configFile,
      persistedConfig,
      backendDir,
      kbPath,
      installationPath,
    } = preflight;
    const autoStart = config.get<boolean>(CONFIG_AUTO_START, false);

    const gatewayIdentity = buildGatewayIdentity(
      this.context.extensionPath,
      config,
      kbPath,
      installationPath,
    );

    if (await this.isGatewayAlreadyReady(provider, gatewayIdentity)) {
      Logger.info("[BackendManager] Reusing already running MCP Gateway.");
      this.trace(
        `gateway_reused pid=${readGatewayLease(gatewayIdentity.leasePath)?.processId ?? "unknown"} key=${gatewayIdentity.instanceKey}`,
      );
      this.ownsBackendProcess = false;
      this.healthMonitor?.stop();
      this.healthMonitor = new BackendHealthMonitor(provider, this.context, this);
      this.healthMonitor.start();
      this.emitStatus({
        kind: "connected",
        kbPath,
        reused: true,
        message: "MCP Gateway connected",
      });
      return { ok: true, reused: true };
    }

    if (!BackendManager.shouldPersistRuntimeConfig(forceStart, autoStart)) {
      this.trace("Auto-start disabled and no ready gateway was detected.");
      this.emitStatus({
        kind: "auto-start-disabled",
        kbPath,
        message: "Backend auto-start is disabled and no running MCP Gateway was detected.",
        failureReason: "auto-start-disabled",
      });
      return {
        ok: false,
        reason: "auto-start-disabled",
        message: "Backend auto-start is disabled and no running MCP Gateway was detected.",
      };
    }

    this.emitStatus({
      kind: "starting",
      kbPath,
      message: "Starting MCP Gateway...",
    });

    // Persist only after an effective start was authorized. In particular,
    // autoStart=false must not rewrite the shared config as a background side
    // effect while the extension is merely probing for a ready gateway.
    this.persistRuntimeConfig(
      configFile,
      persistedConfig,
      installationPath,
      kbPath,
      config,
    );

    await this.cleanupBrokenGatewayInstance(gatewayIdentity, provider);

    Logger.info("[BackendManager] Starting MCP Gateway...");
    this.trace(`Starting MCP Gateway. backendDir='${backendDir}' configFile='${configFile}' effectivePort='${effectivePortPreview(config)}'`);
    try {
      const effectivePort = this.getEffectivePort(config);
      const launchSpec = this.resolveLaunchSpec(backendDir);
      Logger.info(
        `[BackendManager] Launch command: ${launchSpec.command} ${launchSpec.args.join(" ")}`.trim(),
      );
      this.trace(
        `Launch command: ${launchSpec.command} ${launchSpec.args.join(" ")}`.trim(),
      );

      this.backendProcess = cp.spawn(launchSpec.command, launchSpec.args, {
        cwd: backendDir,
        detached: false,
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
        env: {
          ...process.env,
          GX_CONFIG_PATH: configFile,
          GX_MCP_PORT: String(effectivePort),
          GX_MCP_STDIO: "false",
        },
      });
      this.ownsBackendProcess = true;
      this.trace(`Spawned gateway PID=${this.backendProcess?.pid ?? "unknown"}`);

      if (this.backendProcess) {
        const spawned = this.backendProcess;
        this.backendProcess.on("error", (error) => {
          this.trace(`Gateway spawn error: ${error.message}`);
          Logger.error(`[BackendManager] Gateway spawn failed: ${error}`);
          this.emitStatus({
            kind: "error",
            kbPath,
            message: "Failed to start the GeneXus MCP Gateway process.",
            detail: error.message,
            failureReason: "gateway-startup-error",
          });
        });

        this.backendProcess.on("exit", (code) => {
          this.trace(`Gateway process exit. code=${code ?? "null"}`);
          Logger.info(`[BackendManager] Gateway exited with code ${code}`);
          // stop() or a restart already let go of this process: its late exit
          // says nothing about the current gateway.
          if (this.backendProcess !== spawned) return;
          this.backendProcess = undefined;
          if (!this.isStopping) {
            this.emitStatus({
              kind: "disconnected",
              kbPath,
              message: `MCP Gateway exited (code ${code ?? "null"})`,
            });
          }
        });
      }
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      this.trace(`Failed to spawn gateway: ${detail}`);
      Logger.error(`[BackendManager] Failed to spawn Gateway: ${detail}`);
      this.emitStatus({
        kind: "error",
        kbPath,
        message: "Failed to start the GeneXus MCP Gateway process.",
        detail,
        failureReason: "gateway-startup-error",
      });
      return {
        ok: false,
        reason: "gateway-startup-error",
        message: "Failed to start the GeneXus MCP Gateway process.",
        detail,
      };
    }

    try {
      await this.waitForGatewayReady(provider);
      this.trace("waitForGatewayReady completed successfully.");
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      this.trace(`waitForGatewayReady failed: ${detail}`);
      Logger.error(`[BackendManager] Gateway startup failed: ${detail}`);
      this.emitStatus({
        kind: "error",
        kbPath,
        message: "GeneXus MCP Gateway did not become ready in time.",
        detail,
        failureReason: "gateway-startup-error",
      });
      return {
        ok: false,
        reason: "gateway-startup-error",
        message: "GeneXus MCP Gateway did not become ready in time.",
        detail,
      };
    }

    this.healthMonitor?.stop();
    this.healthMonitor = new BackendHealthMonitor(provider, this.context, this);
    this.healthMonitor.start();
    this.emitStatus({
      kind: "connected",
      kbPath,
      reused: false,
      message: "MCP Gateway connected",
    });
    return { ok: true, reused: false };
  }

  stop(emitStopped = true) {
    this.trace(
      `stop() called. ownsBackendProcess=${this.ownsBackendProcess} pid=${this.backendProcess?.pid ?? "none"}`,
    );
    this.isStopping = true;
    try {
      this.healthMonitor?.stop();
      if (this.backendProcess && this.ownsBackendProcess) {
        this.backendProcess.kill();
      }
      this.backendProcess = undefined;
      this.ownsBackendProcess = false;
    } finally {
      this.isStopping = false;
    }
    if (emitStopped) {
      this.emitStatus({
        kind: "stopped",
        message: "MCP Gateway stopped",
      });
    }
  }

  private async findBestKbPath(
    configOverride?: vscode.WorkspaceConfiguration,
  ): Promise<string> {
    const config = configOverride ?? vscode.workspace.getConfiguration(CONFIG_SECTION);
    const kbPath = config.get<string>(CONFIG_KB_PATH, "");
    const existingConfigured = BackendManager.resolveExistingDirectory(kbPath);

    if (existingConfigured) {
      return existingConfigured;
    }

    if (kbPath.trim().length > 0) {
      return "";
    }

    try {
      Logger.info("[BackendManager] Searching for .gxw files...");
      const files = await vscode.workspace.findFiles(
        "*.gxw",
        "**/node_modules/**",
        1,
      );
      Logger.info(
        `[BackendManager] findFiles returned ${files.length} results.`,
      );
      if (files.length > 0) {
        const found = path.dirname(files[0].fsPath);
        Logger.info(`[BackendManager] Found KB at: ${found}`);
        return found;
      }
    } catch (e) {
      Logger.error(`[BackendManager] Error in findFiles: ${e}`);
    }

    // Use configuration or empty string, no hardcoded defaults
    return "";
  }

  findBestInstallationPath(
    configOverride?: vscode.WorkspaceConfiguration,
  ): string {
    const config = configOverride ?? vscode.workspace.getConfiguration(CONFIG_SECTION);
    const currentPath = config.get<string>(CONFIG_INSTALL_PATH, "");
    return BackendManager.resolveExistingDirectory(currentPath);
  }

  private getEffectivePort(config: vscode.WorkspaceConfiguration): number {
    return resolveGatewayHttpPort(this.context.extensionPath, config);
  }

  private persistRuntimeConfig(
    configFile: string,
    persistedConfig: any,
    installationPath: string,
    kbPath: string,
    config: vscode.WorkspaceConfiguration,
  ): void {
    if (!fs.existsSync(configFile)) return;
    try {
      const currentConfig = persistedConfig ?? readJsonFile(configFile);
      currentConfig.GeneXus = currentConfig.GeneXus || {};
      currentConfig.Environment = currentConfig.Environment || {};
      currentConfig.Server = currentConfig.Server || {};
      currentConfig.GeneXus.InstallationPath = installationPath;
      currentConfig.Environment.KBPath = kbPath;
      currentConfig.Server.HttpPort = this.getEffectivePort(config);
      fs.writeFileSync(configFile, JSON.stringify(currentConfig, null, 2));
    } catch (e) {
      Logger.error(`[BackendManager] Failed to update canonical config.json: ${e}`);
    }
  }

  async restart(
    provider: GxFileSystemProvider,
    forceStart = false,
  ): Promise<BackendStartResult> {
    if (this.pendingRestartPromise) {
      return this.pendingRestartPromise;
    }

    const runRestart = async (): Promise<BackendStartResult> => {
      this.emitStatus({
        kind: "starting",
        message: "Restarting MCP Gateway...",
      });

      this.stop(false);
      let result: BackendStartResult;
      try {
        result = await this.start(provider, forceStart);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.emitStatus({
          kind: "error",
          message: "Failed to restart the GeneXus MCP Gateway.",
          detail,
          failureReason: "gateway-startup-error",
        });
        throw error;
      }

      if (result.ok && this.onRecovered) {
        try { await this.onRecovered(); }
        catch (e) { Logger.error(`[BackendManager] onRecovered callback failed: ${e}`); }
      }
      return result;
    };

    const restartPromise = runRestart().finally(() => {
      if (this.pendingRestartPromise === restartPromise) {
        this.pendingRestartPromise = undefined;
      }
    });
    this.pendingRestartPromise = restartPromise;
    return restartPromise;
  }

  private resolveLaunchSpec(backendDir: string): { command: string; args: string[] } {
    const gatewayDll = path.join(backendDir, "GxMcp.Gateway.dll");
    const gatewayExe = path.join(backendDir, "GxMcp.Gateway.exe");

    if (fs.existsSync(gatewayExe)) {
      return {
        command: gatewayExe,
        args: [],
      };
    }

    if (fs.existsSync(gatewayDll)) {
      return {
        command: "dotnet",
        args: [gatewayDll],
      };
    }

    return {
      command: gatewayExe,
      args: [],
    };
  }

  private resolveBackendDirectory(): { backendDir: string; gatewayExe: string } {
    // Packaged backend/ under the extension install dir is the FIRST, authoritative
    // resolution. Dev-tree bin/publish paths are only consulted when we can prove
    // we're running from the dev checkout (extensionMode === Development) - never
    // let a dev path win in a packaged install.
    const packagedBackendDir = path.join(this.context.extensionPath, "backend");
    const packagedGatewayExe = path.join(packagedBackendDir, "GxMcp.Gateway.exe");

    if (this.context.extensionMode === vscode.ExtensionMode.Development) {
      const devGatewayDir = path.join(
        this.context.extensionPath,
        "..",
        "GxMcp.Gateway",
        "bin",
        "Debug",
        "net10.0-windows",
      );
      const devGatewayExe = path.join(devGatewayDir, "GxMcp.Gateway.exe");

      if (fs.existsSync(devGatewayExe)) {
        Logger.info(`[BackendManager] Using development gateway at: ${devGatewayDir}`);
        return {
          backendDir: devGatewayDir,
          gatewayExe: devGatewayExe,
        };
      }

      const publishDir = path.join(this.context.extensionPath, "..", "..", "publish");
      const publishGatewayExe = path.join(publishDir, "GxMcp.Gateway.exe");
      if (fs.existsSync(publishGatewayExe)) {
        Logger.info(`[BackendManager] Using development publish backend at: ${publishDir}`);
        return {
          backendDir: publishDir,
          gatewayExe: publishGatewayExe,
        };
      }
    }

    return {
      backendDir: packagedBackendDir,
      gatewayExe: packagedGatewayExe,
    };
  }

  private async cleanupBrokenGatewayInstance(
    gatewayIdentity: GatewayIdentity,
    provider: GxFileSystemProvider,
  ): Promise<void> {
    const lease = readGatewayLease(gatewayIdentity.leasePath);
    if (!lease) {
      return;
    }

    if (lease.instanceKey !== gatewayIdentity.instanceKey) {
      return;
    }

    const leaseAgeMs = Date.now() - Date.parse(lease.updatedUtc);
    const processAlive = this.isProcessAlive(lease.processId);
    if (!processAlive) {
      this.trace(`lease_recovered pid=${lease.processId} key=${gatewayIdentity.instanceKey}`);
      this.deleteLeaseFile(gatewayIdentity.leasePath);
      return;
    }

    if (leaseAgeMs <= GATEWAY_LEASE_STALE_AFTER_MS) {
      return;
    }

    try {
      const status = await provider.callMcpMethod("ping", undefined, 2000);
      if (status) {
        return;
      }
    } catch (e) {
      // Load-bearing: ping throwing here confirms the leased gateway isn't
      // responding, so control falls through to the taskkill below.
      Logger.debug(`[BackendManager] Stale-lease ping failed (falling through to cleanup): ${e}`);
    }

    try {
      cp.spawnSync(
        "taskkill.exe",
        ["/PID", String(lease.processId), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      this.trace(`duplicate_instance_prevented pid=${lease.processId} key=${gatewayIdentity.instanceKey}`);
      this.deleteLeaseFile(gatewayIdentity.leasePath);
    } catch (error) {
      this.trace(`Failed to cleanup stale gateway pid=${lease.processId}: ${String(error)}`);
    }
  }

  private async waitForGatewayReady(provider: GxFileSystemProvider): Promise<void> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= BackendManager.STARTUP_RETRIES; attempt++) {
      try {
        const status = await provider.callMcpMethod("ping", undefined, 2000);
        if (status) {
          this.trace(`Gateway ready after ${attempt} attempt(s).`);
          Logger.info(
            `[BackendManager] Gateway ready after ${attempt} attempt(s).`,
          );
          return;
        }
      } catch (e) {
        lastError = e;
        this.trace(`Gateway not ready on attempt ${attempt}: ${String(e)}`);
      }

      await new Promise((resolve) =>
        setTimeout(resolve, BackendManager.STARTUP_DELAY_MS),
      );
    }

    throw new Error(
      `Gateway did not become ready in time. Last error: ${lastError}`,
    );
  }

  private async isGatewayAlreadyReady(
    provider: GxFileSystemProvider,
    gatewayIdentity: GatewayIdentity,
  ): Promise<boolean> {
    try {
      const status = await provider.callMcpMethod("ping", undefined, 5000);
      if (!status) {
        return false;
      }
    } catch (e) {
      Logger.debug(`[BackendManager] isGatewayAlreadyReady ping failed: ${e}`);
      return false;
    }

    const lease = readGatewayLease(gatewayIdentity.leasePath);
    if (!lease) {
      this.trace(`gateway_reused port_only port=${gatewayIdentity.port}`);
      return true;
    }

    if (lease.instanceKey !== gatewayIdentity.instanceKey) {
      this.trace(
        `gateway_reused lease_mismatch port=${gatewayIdentity.port} liveKey=${lease.instanceKey} expectedKey=${gatewayIdentity.instanceKey}`,
      );
      return true;
    }

    if (!this.isProcessAlive(lease.processId)) {
      this.trace(`lease_recovered pid=${lease.processId} key=${gatewayIdentity.instanceKey}`);
      this.deleteLeaseFile(gatewayIdentity.leasePath);
      return false;
    }

    const leaseAgeMs = Date.now() - Date.parse(lease.updatedUtc);
    if (leaseAgeMs > GATEWAY_LEASE_STALE_AFTER_MS) {
      this.trace(`Lease is stale for key=${gatewayIdentity.instanceKey} pid=${lease.processId}`);
      return false;
    }

    return true;
  }

  private trace(message: string): void {
    try {
      fs.appendFileSync(
        this.backendLogPath,
        `[${new Date().toISOString()}] ${message}\n`,
      );
    } catch (e) {
      Logger.debug(`[BackendManager] Failed to append trace log: ${e}`);
    }
  }

  private isProcessAlive(processId: number): boolean {
    if (!Number.isInteger(processId) || processId <= 0) {
      return false;
    }

    try {
      process.kill(processId, 0);
      return true;
    } catch {
      // process.kill(pid, 0) throwing ESRCH is the normal/expected way this
      // check reports "not alive" - not a failure worth logging (called on
      // every health-check tick).
      return false;
    }
  }

  private deleteLeaseFile(leasePath: string): void {
    try {
      if (fs.existsSync(leasePath)) {
        fs.unlinkSync(leasePath);
      }
    } catch (e) {
      Logger.debug(`[BackendManager] Failed to delete lease file ${leasePath}: ${e}`);
    }
  }
}

function effectivePortPreview(config: vscode.WorkspaceConfiguration): number {
  return resolveGatewayHttpPort(
    path.resolve(__dirname, "..", ".."),
    config,
  );
}

export class BackendHealthMonitor {
  private _interval: NodeJS.Timeout | undefined;
  private _consecutiveFailures = 0;
  private _isRestarting = false;
  private _isWarningVisible = false;

  constructor(
    private readonly provider: GxFileSystemProvider,
    private readonly context: vscode.ExtensionContext,
    private readonly manager: BackendManager,
  ) {}

  start() {
    if (this._interval) return;
    this._interval = setInterval(() => this.check(), HEALTH_CHECK_INTERVAL);
  }

  async check() {
    if (this._isRestarting || this._isWarningVisible) return;

    const isIndexing = this.provider.isBulkIndexing;
    const timeout = isIndexing ? HEALTH_CHECK_TIMEOUT_INDEXING : HEALTH_CHECK_TIMEOUT;

    try {
      const status = await this.provider.callMcpMethod("ping", undefined, timeout);
      if (status) {
        this._consecutiveFailures = 0;
        this.manager.notifyHealthStatus?.({
          kind: "connected",
          message: "MCP Gateway connected",
        });
      } else {
        throw new Error("No response");
      }
    } catch {
      if (isIndexing) return;

      this._consecutiveFailures++;
      if (this._consecutiveFailures >= 3) {
        this.manager.notifyHealthStatus?.({
          kind: "disconnected",
          consecutiveFailures: this._consecutiveFailures,
          message: "GeneXus MCP Server stopped responding.",
        });
        void this.showWarning();
      } else {
        this.manager.notifyHealthStatus?.({
          kind: "degraded",
          consecutiveFailures: this._consecutiveFailures,
          message: `MCP Gateway health check retry (${this._consecutiveFailures}/3)`,
        });
      }
    }
  }

  private async showWarning() {
    if (this._isWarningVisible) return;

    this._isWarningVisible = true;
    this._consecutiveFailures = 0;

    let selection: string | undefined;
    try {
      selection = await vscode.window.showWarningMessage(
        "GeneXus MCP Server stopped responding.",
        "Restart Services",
        "Wait",
      );
    } finally {
      this._isWarningVisible = false;
    }

    if (selection === "Restart Services") {
      this._isRestarting = true;
      try {
        const result = await this.manager.restart(this.provider, true);
        if (!result.ok) {
          await notifyKbStartupFailure("Backend Restart", result);
        }
      } catch (error) {
        await notifyKbStartupFailure("Backend Restart", error);
      } finally {
        this._isRestarting = false;
        this._consecutiveFailures = 0;
      }
    }
  }

  stop() {
    if (this._interval) {
      clearInterval(this._interval);
      this._interval = undefined;
    }
  }
}
