import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { GxFileSystemProvider } from "../gxFileSystem";
import { BackendManager } from "./BackendManager";
import { resolveGatewayHttpPort } from "../utils/GatewayConfig";
import { Logger } from "../utils/Logger";
import {
  CONFIG_SECTION,
  CONFIG_MCP_PORT,
  COMMAND_PREFIX,
  MCP_SERVER_LABEL,
  MCP_SERVER_PROVIDER_ID,
  STATE_KEY_MCP_DISCOVERY,
} from "../constants";

export type DiscoverySnapshot = {
  tools: any[];
  resources: any[];
  resourceTemplates: any[];
  prompts: any[];
  fetchedAt: string;
};

export interface RefreshDiscoveryOptions {
  fallbackToCache?: boolean;
}

export const DEFAULT_CLAUDE_MCP_SERVER_NAME = "genexus18mcp";

export interface McpDiscoveryDependencies {
  ensureGatewayRunning?: () => Promise<boolean>;
  isWorkspaceTrusted?: () => boolean;
  getConfiguration?: (section: string) => vscode.WorkspaceConfiguration;
  registerMcpServerDefinitionProvider?: (
    id: string,
    provider: vscode.McpServerDefinitionProvider<vscode.McpHttpServerDefinition>,
  ) => vscode.Disposable;
  registerCommand?: (
    command: string,
    callback: (...args: any[]) => any,
  ) => vscode.Disposable;
  onDidChangeConfiguration?: vscode.Event<vscode.ConfigurationChangeEvent>;
  onDidGrantWorkspaceTrust?: vscode.Event<void>;
  platform?: () => NodeJS.Platform;
  claudeConfigPath?: () => string;
}

export function buildClaudeDesktopMcpEntry(
  platform: NodeJS.Platform = process.platform,
): {
  command: string;
  args: string[];
} {
  return {
    command: platform === "win32" ? "npx.cmd" : "npx",
    args: ["-y", "genexus-mcp@latest"],
  };
}

/**
 * Mirrors `isThirdPartyMcpEntry` in `cli/lib/config.js` so Nexus IDE never
 * overwrites an official HTTP GeneXus MCP entry or another third-party server.
 */
export function isThirdPartyMcpEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }

  const record = entry as Record<string, unknown>;
  if (
    record.url ||
    record.type === "http" ||
    record.type === "sse" ||
    record.type === "remote"
  ) {
    return true;
  }

  const env = record.env ?? record.environment;
  if (env && typeof env === "object") {
    const envRecord = env as Record<string, unknown>;
    if (
      envRecord.GX_CONFIG_PATH ||
      envRecord.GX_PATH ||
      envRecord.GENEXUS_MCP_GATEWAY_EXE
    ) {
      return false;
    }
  }

  if (typeof record.command === "string") {
    if (
      /(^|[\\/])(genexus-mcp(\.cmd)?|GxMcp\.Gateway(\.exe)?|start_mcp\.bat)$/i.test(
        record.command,
      )
    ) {
      return false;
    }
    if (
      /(^|[\\/])(npx|npx\.cmd)$/i.test(record.command) &&
      (!Array.isArray(record.args) || record.args.length === 0)
    ) {
      return false;
    }
  }

  if (
    Array.isArray(record.args) &&
    record.args.some(
      (arg) => typeof arg === "string" && /genexus-mcp/i.test(arg),
    )
  ) {
    return false;
  }

  if (Array.isArray(record.command)) {
    if (
      record.command.some(
        (arg) =>
          typeof arg === "string" &&
          /(genexus-mcp|GxMcp\.Gateway|start_mcp\.bat)/i.test(arg),
      )
    ) {
      return false;
    }
    if (
      record.command.length === 1 &&
      typeof record.command[0] === "string" &&
      /(^|[\\/])(npx|npx\.cmd)$/i.test(record.command[0])
    ) {
      return false;
    }
  }

  return true;
}

/**
 * McpDiscoveryManager: Registers the native VS Code MCP server definition
 * provider so GitHub Copilot discovers GeneXus tools automatically, and
 * manages optional external client registration (Claude Desktop).
 */
export class McpDiscoveryManager {
  private readonly _onDidChangeMcpServerDefinitions =
    new vscode.EventEmitter<void>();
  public readonly onDidChangeMcpServerDefinitions: vscode.Event<void> =
    this._onDidChangeMcpServerDefinitions.event;
  private registered = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly provider: GxFileSystemProvider,
    private readonly deps: McpDiscoveryDependencies = {},
  ) {}

  public register(): void {
    if (this.registered) {
      return;
    }
    this.registered = true;

    this.context.subscriptions.push(this._onDidChangeMcpServerDefinitions);

    const registerProvider =
      this.deps.registerMcpServerDefinitionProvider ??
      ((
        id: string,
        provider: vscode.McpServerDefinitionProvider<vscode.McpHttpServerDefinition>,
      ) => vscode.lm.registerMcpServerDefinitionProvider(id, provider));

    const mcpProvider: vscode.McpServerDefinitionProvider<vscode.McpHttpServerDefinition> =
      {
        onDidChangeMcpServerDefinitions: this.onDidChangeMcpServerDefinitions,
        provideMcpServerDefinitions: (token) =>
          this.provideMcpServerDefinitions(token),
        resolveMcpServerDefinition: (server, token) =>
          this.resolveMcpServerDefinition(server, token),
      };

    this.context.subscriptions.push(
      registerProvider(MCP_SERVER_PROVIDER_ID, mcpProvider),
    );
    Logger.info(
      `[McpDiscoveryManager] Registered native VS Code MCP server definition provider '${MCP_SERVER_PROVIDER_ID}'.`,
    );

    const onDidChangeConfiguration =
      this.deps.onDidChangeConfiguration ??
      vscode.workspace.onDidChangeConfiguration;
    this.context.subscriptions.push(
      onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`${CONFIG_SECTION}.${CONFIG_MCP_PORT}`)) {
          this.provider.baseUrl = this.getGatewayUrl();
          Logger.info(
            `[McpDiscoveryManager] '${CONFIG_SECTION}.${CONFIG_MCP_PORT}' changed; notifying VS Code MCP server definitions (${this.provider.baseUrl}).`,
          );
          this.notifyServerDefinitionsChanged();
        }
      }),
    );

    const onDidGrantWorkspaceTrust =
      this.deps.onDidGrantWorkspaceTrust ??
      vscode.workspace.onDidGrantWorkspaceTrust;
    this.context.subscriptions.push(
      onDidGrantWorkspaceTrust(() => {
        Logger.info(
          "[McpDiscoveryManager] Workspace trust granted; notifying VS Code MCP server definitions.",
        );
        this.notifyServerDefinitionsChanged();
      }),
    );

    this.registerCommands();
  }

  public notifyServerDefinitionsChanged(): void {
    this._onDidChangeMcpServerDefinitions.fire();
  }

  public provideMcpServerDefinitions(
    token?: vscode.CancellationToken,
  ): vscode.McpHttpServerDefinition[] {
    if (token?.isCancellationRequested) {
      return [];
    }

    if (!this.isWorkspaceTrusted()) {
      Logger.info(
        "[McpDiscoveryManager] Workspace is not trusted; withholding MCP server definitions.",
      );
      return [];
    }

    const url = this.getGatewayUrl();
    const version = this.getExtensionVersion();
    return [
      new vscode.McpHttpServerDefinition(
        MCP_SERVER_LABEL,
        vscode.Uri.parse(url),
        undefined,
        version,
      ),
    ];
  }

  public async resolveMcpServerDefinition(
    server: vscode.McpHttpServerDefinition,
    token?: vscode.CancellationToken,
  ): Promise<vscode.McpHttpServerDefinition | undefined> {
    if (token?.isCancellationRequested) {
      return undefined;
    }

    if (!this.isWorkspaceTrusted()) {
      Logger.warn(
        "[McpDiscoveryManager] Workspace is not trusted; refusing to start the local GeneXus MCP gateway.",
      );
      return undefined;
    }

    const url = this.getGatewayUrl();
    this.provider.baseUrl = url;

    if (this.deps.ensureGatewayRunning) {
      const ready = await this.deps.ensureGatewayRunning();
      if (!ready || token?.isCancellationRequested) {
        Logger.warn(
          "[McpDiscoveryManager] Local GeneXus MCP gateway is not ready; cancelling MCP server resolution.",
        );
        return undefined;
      }
    }

    server.uri = vscode.Uri.parse(this.getGatewayUrl());
    return server;
  }

  public async refreshDiscoverySnapshot(
    options: RefreshDiscoveryOptions = {},
  ): Promise<DiscoverySnapshot | null> {
    const fallbackToCache = options.fallbackToCache ?? true;
    try {
      const [tools, resources, resourceTemplates, prompts] = await Promise.all([
        this.provider.listMcpTools(15000),
        this.provider.listMcpResources(15000),
        this.provider.listMcpResourceTemplates(15000),
        this.provider.listMcpPrompts(15000),
      ]);

      const snapshot: DiscoverySnapshot = {
        tools,
        resources,
        resourceTemplates,
        prompts,
        fetchedAt: new Date().toISOString(),
      };

      await this.context.globalState.update(STATE_KEY_MCP_DISCOVERY, snapshot);
      Logger.info(
        `[McpDiscoveryManager] MCP discovery loaded: ${tools.length} tools, ${resources.length} resources, ${resourceTemplates.length} templates, ${prompts.length} prompts.`,
      );
      return snapshot;
    } catch (e) {
      Logger.warn(`[McpDiscoveryManager] Live MCP discovery failed: ${e}`);
      if (fallbackToCache) {
        const cached = this.context.globalState.get<DiscoverySnapshot>(
          STATE_KEY_MCP_DISCOVERY,
        );
        if (cached) {
          Logger.info(
            "[McpDiscoveryManager] Using cached MCP discovery snapshot.",
          );
          return cached;
        }
      }

      return null;
    }
  }

  private isWorkspaceTrusted(): boolean {
    return this.deps.isWorkspaceTrusted
      ? this.deps.isWorkspaceTrusted()
      : BackendManager.isWorkspaceTrusted();
  }

  private getEffectivePort(): number {
    const getConfig =
      this.deps.getConfiguration ??
      ((section: string) => vscode.workspace.getConfiguration(section));
    return resolveGatewayHttpPort(
      this.context.extensionPath,
      getConfig(CONFIG_SECTION),
    );
  }

  private getGatewayUrl(): string {
    return `http://127.0.0.1:${this.getEffectivePort()}/mcp`;
  }

  private getExtensionVersion(): string | undefined {
    const version = this.context.extension?.packageJSON?.version;
    return typeof version === "string" && version.length > 0
      ? version
      : undefined;
  }

  /**
   * Comandos para registro global.
   */
  private registerCommands(): void {
    const registerCommand =
      this.deps.registerCommand ??
      ((command: string, callback: (...args: any[]) => any) =>
        vscode.commands.registerCommand(command, callback));

    this.context.subscriptions.push(
      registerCommand(`${COMMAND_PREFIX}.registerMcpGlobally`, async () => {
        const choice = await vscode.window.showInformationMessage(
          "Deseja registrar o GeneXus MCP no Claude Desktop?",
          "Sim (Recomendado)",
          "Nao",
        );

        if (choice === "Sim (Recomendado)") {
          await this.updateClaudeConfig();
        }
      }),
    );
  }

  public async updateClaudeConfig(): Promise<boolean> {
    if (!this.isWorkspaceTrusted()) {
      Logger.warn(
        "[McpDiscoveryManager] Workspace is not trusted; refusing to modify Claude Desktop config.",
      );
      vscode.window.showWarningMessage(
        "Workspace trust is required before modifying Claude Desktop configuration.",
      );
      return false;
    }

    const platform = this.deps.platform ? this.deps.platform() : os.platform();
    if (platform !== "win32") {
      return false;
    }

    const claudePath = this.deps.claudeConfigPath
      ? this.deps.claudeConfigPath()
      : path.join(
          os.homedir(),
          "AppData",
          "Roaming",
          "Claude",
          "claude_desktop_config.json",
        );

    try {
      let config: Record<string, any> = { mcpServers: {} };
      if (fs.existsSync(claudePath)) {
        const parsed = JSON.parse(fs.readFileSync(claudePath, "utf8"));
        config =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : { mcpServers: {} };
      }

      if (
        !config.mcpServers ||
        typeof config.mcpServers !== "object" ||
        Array.isArray(config.mcpServers)
      ) {
        config.mcpServers = {};
      }

      const existing = config.mcpServers[DEFAULT_CLAUDE_MCP_SERVER_NAME];
      if (existing && isThirdPartyMcpEntry(existing)) {
        const message = `Existing '${DEFAULT_CLAUDE_MCP_SERVER_NAME}' entry in Claude Desktop config is a third-party or HTTP MCP server. Refusing to overwrite.`;
        Logger.warn(`[McpDiscoveryManager] ${message}`);
        vscode.window.showWarningMessage(message);
        return false;
      }

      config.mcpServers[DEFAULT_CLAUDE_MCP_SERVER_NAME] =
        buildClaudeDesktopMcpEntry(platform);

      if (
        config.mcpServers.genexus &&
        !isThirdPartyMcpEntry(config.mcpServers.genexus)
      ) {
        delete config.mcpServers.genexus;
      }
      if (
        config.mcpServers.genexus18 &&
        !isThirdPartyMcpEntry(config.mcpServers.genexus18)
      ) {
        delete config.mcpServers.genexus18;
      }

      fs.mkdirSync(path.dirname(claudePath), { recursive: true });
      fs.writeFileSync(claudePath, JSON.stringify(config, null, 2));
      vscode.window.showInformationMessage(
        `GeneXus MCP registrado no Claude Desktop (${DEFAULT_CLAUDE_MCP_SERVER_NAME}) com sucesso!`,
      );
      return true;
    } catch (e) {
      vscode.window.showErrorMessage(
        `Falha ao atualizar config do Claude: ${e}`,
      );
      return false;
    }
  }
}
