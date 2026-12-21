import * as path from "path";
import * as vscode from "vscode";
import { GxFileSystemProvider, TYPE_SUFFIX } from "../gxFileSystem";
import { GxTreeProvider, GxTreeItem } from "../gxTreeProvider";
import { GxDiagnosticProvider } from "../diagnosticProvider";
import { ContextManager } from "./ContextManager";
import { StructureView } from "../webviews/StructureView";
import { IndexView } from "../webviews/IndexView";
import { LayoutView } from "../webviews/LayoutView";
import { HistoryView } from "../webviews/HistoryView";
import { DiagramView } from "../webviews/DiagramView";
import { PropertiesView } from "../webviews/PropertiesView";
import {
  CONFIG_SECTION,
  GX_SCHEME,
  DEFAULT_STATUS_BAR_TIMEOUT,
  STATE_KEY_MCP_DISCOVERY,
} from "../constants";

import { resolveGatewayHttpPort } from "../utils/GatewayConfig";
import { GxUriParser } from "../utils/GxUriParser";
import {
  BuildOutcomeEvaluation,
  evaluateBuildOutcome,
  groupDiagnosticsByUri,
  parseBuildDiagnostics,
  ParsedBuildResult,
} from "../utils/BuildDiagnosticParser";
import { Logger } from "../utils/Logger";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { GxReferenceProvider } from "../referenceProvider";
import {
  AUTO_FIX_PREVIEW_SCHEME,
  AiAutoFixPreviewProvider,
  AiAutoFixService,
  applyPendingAutoFix,
  dismissPendingAutoFix,
  presentAutoFixResult,
} from "../aiAutoFixService";

export function buildCopyMcpConfigSnippet(port: number): string {
  return JSON.stringify(
    {
      servers: {
        genexus: {
          type: "http",
          url: `http://127.0.0.1:${port}/mcp`,
        },
      },
    },
    null,
    2,
  );
}

type DiscoverySnapshot = {
  tools: any[];
  resources: any[];
  resourceTemplates?: any[];
  prompts: any[];
  fetchedAt: string;
};

type DiscoveryResourceItem = vscode.QuickPickItem & {
  itemType: "resource" | "template";
  value: string;
};

export class CommandManager {
  private readonly autoFixService: AiAutoFixService;
  private readonly autoFixPreviewProvider: AiAutoFixPreviewProvider;
  private buildOutputChannel?: vscode.OutputChannel;
  private readonly referenceProvider: GxReferenceProvider;
  private readonly outputChannels = new Map<string, vscode.OutputChannel>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly provider: GxFileSystemProvider,
    private readonly treeProvider: GxTreeProvider,
    private readonly diagnosticProvider: GxDiagnosticProvider,
    private readonly contextManager: ContextManager,
    private readonly historyProvider: any,
    autoFixPreviewProvider?: AiAutoFixPreviewProvider,
    referenceProvider?: GxReferenceProvider,
  ) {
    this.autoFixPreviewProvider =
      autoFixPreviewProvider ?? new AiAutoFixPreviewProvider();
    this.referenceProvider =
      referenceProvider ?? new GxReferenceProvider(this.provider);
    this.autoFixService = new AiAutoFixService({
      callMcpTool: (name, args, customTimeout, signal) =>
        this.provider.callMcpTool(name, args, customTimeout, signal),
    });
  }

  private getOutputChannel(name: string): vscode.OutputChannel {
    let channel = this.outputChannels.get(name);
    if (!channel) {
      channel = vscode.window.createOutputChannel(name);
      this.outputChannels.set(name, channel);
      this.context.subscriptions.push(channel);
    }
    return channel;
  }

  private getGatewayFailureMessage(
    prefix: string,
    result: unknown,
  ): string | undefined {
    if (result === null || result === undefined) {
      return `${prefix}: Empty response from Gateway.`;
    }
    if (typeof result !== "object") {
      return undefined;
    }

    const payload = result as Record<string, unknown>;
    const status =
      typeof payload.status === "string"
        ? payload.status.trim().toLowerCase()
        : "";
    const statusIndicatesFailure =
      status === "error" ||
      status === "failed" ||
      status === "failure" ||
      status === "aborted" ||
      status === "cancelled" ||
      status === "canceled" ||
      status === "timeout" ||
      status.startsWith("fail") ||
      status.startsWith("err");

    const hasErrorField =
      typeof payload.error === "string"
        ? payload.error.trim().length > 0
        : payload.error !== undefined &&
          payload.error !== null &&
          payload.error !== false;

    if (
      payload.isError === true ||
      payload.success === false ||
      payload.ok === false ||
      hasErrorField ||
      statusIndicatesFailure
    ) {
      if (typeof payload.error === "string" && payload.error.trim().length > 0) {
        return formatMcpErrorMessage(prefix, payload);
      }
      const detail =
        (typeof payload.message === "string" && payload.message.trim()) ||
        (typeof payload.output === "string" && payload.output.trim()) ||
        (typeof payload.details === "string" && payload.details.trim()) ||
        (status ? `Status: ${String(payload.status)}` : "Unknown failure");
      return `${prefix}: ${detail}`;
    }

    return undefined;
  }

  register() {
    this.registerSwitchPartCommands();
    this.registerBuildCommands();
    this.registerKbCommands();
    this.registerRefactorCommands();
    this.registerMiscCommands();
  }

  private stringifyGatewayResult(value: unknown): string {
    if (value === null || value === undefined) {
      return "";
    }

    if (typeof value === "string") {
      return value;
    }

    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (typeof obj.message === "string" && obj.message.length > 0) {
        return obj.message;
      }
      if (typeof obj.output === "string" && obj.output.length > 0) {
        return obj.output;
      }
      if (typeof obj.error === "string" && obj.error.length > 0) {
        return obj.error;
      }

      try {
        return JSON.stringify(obj, null, 2);
      } catch (e) {
        Logger.debug(`[Nexus IDE] Failed to stringify gateway result: ${e}`);
        return String(value);
      }
    }

    return String(value);
  }

  private registerSwitchPartCommands() {
    const switchPart = async (partName: string, uri?: vscode.Uri) => {
      const targetUri = uri || GxUriParser.getActiveGxUri();

      if (!targetUri) return;
      const targetInfo = GxUriParser.parse(targetUri);
      const isTransaction = targetInfo?.type === "Transaction";
      const isTable = targetInfo?.type === "Table";

      if (
        (partName === "Structure" && (isTransaction || isTable)) ||
        partName === "Layout" ||
        partName === "Indexes"
      ) {
        if (partName === "Structure") {
          await StructureView.show(targetUri, this.provider);
        } else if (partName === "Indexes") {
          await IndexView.show(targetUri, this.provider);
        } else {
          await LayoutView.show(targetUri, this.provider);
        }
        return;
      }

      const editorUri = targetInfo
        ? this.provider.ensureMirrorPartFile(targetInfo.type, targetInfo.name, partName) ||
          GxUriParser.toEditorUri(targetInfo.type, targetInfo.name, partName)
        : targetUri;

      if (editorUri.scheme === GX_SCHEME) {
        this.provider.setPart(editorUri, partName);
      }

      await vscode.commands.executeCommand("vscode.open", editorUri, {
        preview: false,
        preserveFocus: true,
      });

      this.contextManager.setStatusBarMessage(`Switched to ${partName}`, 2000);
      this.contextManager.updateActiveContext(editorUri);
    };

    const parts = [
      "Source",
      "Rules",
      "Events",
      "Variables",
      "Structure",
      "Layout",
      "Indexes",
      "Documentation",
      "Help",
    ];
    for (const part of parts) {
      this.context.subscriptions.push(
        vscode.commands.registerCommand(`nexus-ide.switchPart.${part}`, (u) =>
          switchPart(part, u),
        ),
        vscode.commands.registerCommand(
          `nexus-ide.switchPart.${part}.active`,
          (u) => switchPart(part, u),
        ),
      );
    }

    this.context.subscriptions.push(
      vscode.commands.registerCommand("nexus-ide.showVisualStructure", (u) =>
        StructureView.show(u, this.provider),
      ),
      vscode.commands.registerCommand(
        "nexus-ide.repairVirtualFolder",
        async () => {
          const { ensureKbExplorerReady } = require("../extension");
          const ready = await ensureKbExplorerReady(this.context, {
            forceRematerialize: false,
            reason: "Repair Virtual Folder",
          });
          if (ready) {
            vscode.window.showInformationMessage(
              "Attempted to repair Virtual Folder mount. Check Explorer.",
            );
          }
        },
      ),
    );
  }

  private getBuildOutputChannel(): vscode.OutputChannel {
    if (!this.buildOutputChannel) {
      this.buildOutputChannel =
        vscode.window.createOutputChannel("GeneXus Build");
      this.context.subscriptions.push(this.buildOutputChannel);
    }
    return this.buildOutputChannel;
  }

  private notifyWithOpenProblems(
    severity: "error" | "warning",
    message: string,
  ): void {
    const show =
      severity === "error"
        ? vscode.window.showErrorMessage(message, "Open Problems")
        : vscode.window.showWarningMessage(message, "Open Problems");
    void Promise.resolve(show).then((selection) => {
      if (selection === "Open Problems") {
        void vscode.commands.executeCommand("workbench.actions.view.problems");
      }
    });
  }

  private async fetchFullBuildResult(initialResult: any): Promise<any> {
    const initialParsed = parseBuildDiagnostics(initialResult);
    if (!initialParsed.truncated || !initialParsed.followUpJobId) {
      return initialResult;
    }

    try {
      const fullResult = await this.provider.callMcpTool(
        "genexus_lifecycle",
        {
          action: "result",
          job_id: initialParsed.followUpJobId,
          taskId: initialParsed.followUpJobId,
          compact: false,
        },
        120000,
      );
      if (fullResult) {
        const fullParsed = parseBuildDiagnostics(fullResult);
        if (
          !fullParsed.truncated ||
          fullParsed.diagnostics.length >= initialParsed.diagnostics.length
        ) {
          return fullResult;
        }
      }
    } catch (e) {
      Logger.warn(
        `[Nexus IDE] Failed to fetch untruncated build result for job ${initialParsed.followUpJobId}: ${e}`,
      );
    }

    return initialResult;
  }

  private appendBuildSummaryToOutput(
    outputChannel: vscode.OutputChannel,
    label: string,
    result: any,
    parsed: ParsedBuildResult,
    evaluation: BuildOutcomeEvaluation,
  ): void {
    outputChannel.appendLine(
      `[Build] ${label}: ${evaluation.outcome} (${evaluation.errorCount} error(s), ${evaluation.warningCount} warning(s))`,
    );

    if (parsed.diagnostics.length > 0) {
      for (const diag of parsed.diagnostics) {
        const level =
          diag.severity === vscode.DiagnosticSeverity.Warning
            ? "WARN"
            : "ERROR";
        const loc = diag.objectName
          ? ` [${diag.objectName}:${diag.line}]`
          : diag.line > 1
            ? ` [line ${diag.line}]`
            : "";
        outputChannel.appendLine(`  [${level}]${loc} ${diag.message}`);
      }
      return;
    }

    const fallbackText =
      this.stringifyGatewayResult(
        result?.output || result?.message || result?.error || result?.summary,
      ) || "";
    if (fallbackText) {
      outputChannel.appendLine(fallbackText);
    }
  }

  private resolveBuildTarget(item?: GxTreeItem | vscode.Uri): {
    objName?: string;
    targetUri?: vscode.Uri;
  } {
    if (item instanceof vscode.Uri) {
      const objName = GxUriParser.getObjectName(item) || undefined;
      return { objName, targetUri: item };
    }

    if (item) {
      const objName = item.gxName || undefined;
      const targetUri = item.resourceUri;
      return { objName, targetUri };
    }

    const activeUri = GxUriParser.getActiveGxUri() ?? undefined;
    const objName = activeUri ? GxUriParser.getObjectName(activeUri) || undefined : undefined;
    return { objName, targetUri: activeUri };
  }

  public async runBuildObject(item?: GxTreeItem | vscode.Uri): Promise<void> {
    const resolved = this.resolveBuildTarget(item);
    const objName = resolved.objName;

    if (!objName) {
      vscode.window.showErrorMessage("Selecione um objeto para Build.");
      return;
    }

    const targetUri =
      resolved.targetUri ??
      GxUriParser.resolveDiagnosticUri({ objectName: objName }) ??
      undefined;

    const outputChannel = this.getBuildOutputChannel();
    outputChannel.show(true);
    outputChannel.appendLine(
      `[Build] Iniciando 'Build with this only' para: ${objName}...`,
    );

    this.diagnosticProvider.clearBuildDiagnostics(targetUri, objName);

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `GeneXus: Building ${objName}...`,
        cancellable: false,
      },
      async (_progress) => {
        try {
          const initialResult = await this.provider.callMcpTool(
            "genexus_lifecycle",
            {
              action: "build",
              target: objName,
              compact: false,
            },
            600000,
          );

          const result = await this.fetchFullBuildResult(initialResult);
          const parsed = parseBuildDiagnostics(result);
          const evaluation = evaluateBuildOutcome(result, parsed);
          const groups = groupDiagnosticsByUri(parsed, targetUri);

          if (groups.size > 0) {
            this.diagnosticProvider.publishBuildDiagnostics(groups);
          } else {
            this.diagnosticProvider.clearBuildDiagnostics(targetUri, objName);
          }

          this.appendBuildSummaryToOutput(
            outputChannel,
            objName,
            result,
            parsed,
            evaluation,
          );

          if (evaluation.outcome === "Succeeded") {
            const warnSuffix =
              evaluation.warningCount > 0
                ? ` (${evaluation.warningCount} warning(s))`
                : "";
            vscode.window.showInformationMessage(
              `Build de ${objName} concluído${warnSuffix}!`,
            );
          } else if (evaluation.outcome === "PartialSuccess") {
            this.notifyWithOpenProblems(
              "warning",
              `Build de ${objName} concluído parcialmente (${evaluation.errorCount} erro(s), ${evaluation.warningCount} aviso(s)).`,
            );
          } else {
            const countSummary = `${evaluation.errorCount} erro(s), ${evaluation.warningCount} aviso(s)`;
            this.notifyWithOpenProblems(
              "error",
              `Falha no Build de ${objName} (${countSummary}). Verifique o painel Problems.`,
            );
          }
        } catch (e) {
          outputChannel.appendLine(`ERRO CRÍTICO: ${e}`);
          vscode.window.showErrorMessage(
            `Erro ao chamar o Gateway para Build: ${e}`,
          );
        }
      },
    );
  }

  public async runRebuildAll(): Promise<void> {
    const outputChannel = this.getBuildOutputChannel();
    outputChannel.show(true);
    outputChannel.appendLine("[Build] Iniciando Rebuild All...");

    this.diagnosticProvider.clearBuildDiagnostics();

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Rebuilding All objects...",
        cancellable: false,
      },
      async () => {
        try {
          const initialResult = await this.provider.callMcpTool(
            "genexus_lifecycle",
            { action: "rebuild", compact: false },
            600000,
          );

          const result = await this.fetchFullBuildResult(initialResult);
          const parsed = parseBuildDiagnostics(result);
          const evaluation = evaluateBuildOutcome(result, parsed);
          const fallbackUri =
            GxUriParser.getActiveGxUri() ??
            vscode.Uri.parse(`${GX_SCHEME}:/Build/KnowledgeBase.gx`);
          const groups = groupDiagnosticsByUri(parsed, fallbackUri);

          if (evaluation.errorCount === 0 && groups.size === 0) {
            this.diagnosticProvider.clearBuildDiagnostics();
          } else if (groups.size > 0) {
            this.diagnosticProvider.publishBuildDiagnostics(groups);
          } else {
            this.diagnosticProvider.clearBuildDiagnostics();
          }

          this.appendBuildSummaryToOutput(
            outputChannel,
            "Rebuild All",
            result,
            parsed,
            evaluation,
          );

          if (evaluation.outcome === "Succeeded") {
            const warnSuffix =
              evaluation.warningCount > 0
                ? ` (${evaluation.warningCount} warning(s))`
                : "";
            vscode.window.showInformationMessage(
              `Rebuild All completed${warnSuffix}!`,
            );
          } else if (evaluation.outcome === "PartialSuccess") {
            this.notifyWithOpenProblems(
              "warning",
              `Rebuild All completed partially (${evaluation.errorCount} error(s), ${evaluation.warningCount} warning(s)).`,
            );
          } else {
            const countSummary = `${evaluation.errorCount} error(s), ${evaluation.warningCount} warning(s)`;
            this.notifyWithOpenProblems(
              "error",
              `Rebuild All failed (${countSummary}). Open Problems to inspect build errors.`,
            );
          }
        } catch (e) {
          outputChannel.appendLine(`ERRO CRÍTICO: ${e}`);
          vscode.window.showErrorMessage(`Rebuild All failed: ${e}`);
        }
      },
    );
  }

  private registerBuildCommands() {
    this.context.subscriptions.push(
      vscode.commands.registerCommand("nexus-ide.runReorg", async () => {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Checking and Installing Database (Reorg)...",
            cancellable: false,
          },
          async () => {
            const result = await this.provider.callMcpTool(
              "genexus_lifecycle",
              { action: "reorg" },
              600000,
            );
            if (result && result.status === "Success") {
              vscode.window.showInformationMessage(
                "Reorganization successful.",
              );
            } else {
              vscode.window.showErrorMessage(
                "Reorganization failed: " +
                  (result?.output || result?.error || "Unknown error"),
              );
            }
          },
        );
      }),

      vscode.commands.registerCommand(
        "nexus-ide.buildObject",
        async (item?: GxTreeItem | vscode.Uri) => {
          await this.runBuildObject(item);
        },
      ),

      vscode.commands.registerCommand("nexus-ide.rebuildAll", async () => {
        await this.runRebuildAll();
      }),

      vscode.commands.registerCommand(
        "nexus-ide.getSQL",
        async (item?: GxTreeItem) => {
          let objName = item?.gxName;

          if (!objName) {
            const targetUri = GxUriParser.getActiveGxUri();
            if (targetUri) {
              objName = GxUriParser.getObjectName(targetUri);
            }
          }

          if (!objName) {
            vscode.window.showErrorMessage("Selecione uma Transação ou Tabela.");
            return;
          }

          const outputChannel = this.getOutputChannel("GeneXus SQL");
          outputChannel.show();
          outputChannel.appendLine(`[SQL] Extraindo DDL para: ${objName}...`);

          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `GeneXus: Generating SQL for ${objName}...`,
              cancellable: false,
            },
            async () => {
              try {
                const result = await this.provider.callMcpTool(
                  "genexus_db",
                  { action: "sql_ddl", name: objName },
                  30000,
                );

                if (
                  result &&
                  !result.isError &&
                  !result.error &&
                  typeof result.ddl === "string" &&
                  result.ddl.length > 0
                ) {
                  outputChannel.clear();
                  outputChannel.appendLine(
                    `-- SQL DDL para ${objName} (${result.dbms || "Oracle"})`,
                  );
                  outputChannel.appendLine(
                    `-- Fonte: ${result.source || "Unknown"}`,
                  );
                  outputChannel.appendLine("");
                  outputChannel.appendLine(result.ddl);
                  vscode.window.showInformationMessage(
                    `SQL de ${objName} extraído com sucesso!`,
                  );
                } else {
                  const errorMsg =
                    this.getGatewayFailureMessage(
                      `Falha ao obter SQL de ${objName}`,
                      result,
                    ) || `Falha ao obter SQL de ${objName}: Não foi possível extrair o SQL.`;
                  Logger.error(`[Nexus IDE] ${errorMsg}`);
                  outputChannel.appendLine(`ERRO: ${errorMsg}`);
                  vscode.window.showErrorMessage(errorMsg);
                }
              } catch (e) {
                Logger.error(`[Nexus IDE] getSQL failed for ${objName}: ${e}`);
                const errorMsg = formatMcpErrorMessage(
                  `Falha ao obter SQL de ${objName}`,
                  e,
                );
                outputChannel.appendLine(`ERRO CRÍTICO: ${errorMsg}`);
                vscode.window.showErrorMessage(errorMsg);
              }
            },
          );
        },
      ),
    );
  }

  private registerKbCommands() {
    this.context.subscriptions.push(
      vscode.commands.registerCommand("nexus-ide.indexKb", async () => {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "GeneXus: Real-time Indexing KB...",
            cancellable: false,
          },
          async (progress) => {
            try {
              this.provider.isBulkIndexing = true;
              await this.provider.callMcpTool(
                "genexus_lifecycle",
                { action: "index" },
                300000,
              );

              let isDone = false;
              let lastProcessed = 0;

              while (!isDone) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
                const status = await this.provider.callMcpTool(
                  "genexus_lifecycle",
                  { action: "status" },
                  15000,
                );

                if (status && status.isIndexing) {
                  const current = status.processed || 0;
                  const total = status.total || 1;
                  const increment = ((current - lastProcessed) / total) * 100;
                  lastProcessed = current;

                  const percent = Math.round((current / total) * 100);
                  progress.report({
                    message: `[${percent}%] Indexing: ${current}/${total} objects (${status.status || "Processing"})`,
                    increment: increment > 0 ? increment : undefined,
                  });

                  // Update status bar as well for visibility outside notification
                  vscode.window.setStatusBarMessage(
                    `$(sync~spin) GeneXus: Indexando (${current}/${total})...`,
                    2000,
                  );
                } else if (
                  status &&
                  (status.status === "Complete" ||
                    (!status.isIndexing && status.status !== "Indexing"))
                ) {
                  isDone = true;
                }
              }

              this.treeProvider.refresh();
              vscode.window.showInformationMessage(
                 "GeneXus KB Indexed! Hierarchy and Search are now ready.",
              );
            } catch (e) {
              vscode.window.showErrorMessage(`Indexing failed: ${e}`);
            } finally {
              this.provider.isBulkIndexing = false;
            }
          },
        );
      }),

      vscode.commands.registerCommand("nexus-ide.newObject", async () => {
        const types = Object.keys(TYPE_SUFFIX);
        const selectedType = await vscode.window.showQuickPick(types, {
          placeHolder: "Select object type to create",
        });
        if (!selectedType) return;
        const name = await vscode.window.showInputBox({
          prompt: `Enter name for the new ${selectedType}`,
          placeHolder: "e.g. MyNewObject",
        });
        if (!name) return;

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Creating ${selectedType}: ${name}...`,
            cancellable: false,
          },
          async () => {
            try {
              const result = await this.provider.callMcpTool(
                "genexus_create_object",
                {
                  type: selectedType,
                  name: name,
                },
                60000,
              );
              if (result && result.status === "Success") {
                vscode.window.showInformationMessage(
                  `${selectedType} '${name}' created!`,
                );
                const uri = GxUriParser.toEditorUri(selectedType, name);
                await vscode.commands.executeCommand("vscode.open", uri);
                this.provider.clearDirCache();
                this.treeProvider.refresh();
              } else {
                vscode.window.showErrorMessage(
                  `Failed to create object: ${result?.error || "Unknown error"}`,
                );
              }
            } catch (e) {
              vscode.window.showErrorMessage(`Error creating object: ${e}`);
            }
          },
        );
      }),
    );
  }

  private registerRefactorCommands() {
    this.context.subscriptions.push(
      vscode.commands.registerCommand("nexus-ide.renameAttribute", async () => {
        const oldName = await vscode.window.showInputBox({
          prompt: "Enter current attribute name",
          placeHolder: "e.g. CustomerName",
        });
        if (!oldName) return;
        const newName = await vscode.window.showInputBox({
          prompt: `Rename attribute '${oldName}' to:`,
          placeHolder: "e.g. CustomerFullName",
        });
        if (!newName) return;

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Renaming Attribute ${oldName} -> ${newName}...`,
            cancellable: false,
          },
          async () => {
            try {
              const result = await this.provider.callMcpTool(
                "genexus_refactor",
                {
                  action: "RenameAttribute",
                  target: oldName,
                  newName: newName,
                },
                300000,
              );
              if (result && result.status === "Success") {
                vscode.window.showInformationMessage(
                  `Attribute renamed successfully!`,
                );
                this.provider.clearDirCache();
                this.treeProvider.refresh();
              } else {
                vscode.window.showErrorMessage(
                  `Failed to rename: ${result?.error || "Unknown error"}`,
                );
              }
            } catch (e) {
              vscode.window.showErrorMessage(`Error renaming attribute: ${e}`);
            }
          },
        );
      }),

      vscode.commands.registerCommand(
        "nexus-ide.createVariable",
        async (uri: vscode.Uri, varName: string) => {
          const info = GxUriParser.parse(uri);
          const objName = info?.name;
          if (!objName) {
            vscode.window.showErrorMessage("Nao foi possivel resolver o objeto alvo.");
            return;
          }
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Creating Variable &${varName}...`,
              cancellable: false,
            },
            async () => {
              try {
                const result = await this.provider.callMcpTool(
                  "genexus_add_variable",
                  {
                    name: objName,
                    varName: varName,
                  },
                  60000,
                );
                if (result && result.status === "Success") {
                  vscode.window.showInformationMessage(
                    `Variable &${varName} created successfully.`,
                  );
                } else {
                  vscode.window.showErrorMessage(
                    `Failed to create variable: ${result.error || JSON.stringify(result)}`,
                  );
                }
              } catch (e) {
                vscode.window.showErrorMessage(`Error: ${e}`);
              }
            },
          );
        },
      ),
    );
  }

  private registerMiscCommands() {
    this.context.subscriptions.push(
      vscode.commands.registerCommand("nexus-ide.showMcpDiscovery", async () => {
        const snapshot = this.context.globalState.get<DiscoverySnapshot>(
          STATE_KEY_MCP_DISCOVERY,
        );
        if (!snapshot) {
          vscode.window.showWarningMessage(
            "Nenhum snapshot MCP encontrado. Aguarde o discovery ou reinicie a extensao.",
          );
          return;
        }

        const doc = await vscode.workspace.openTextDocument({
          language: "json",
          content: JSON.stringify(snapshot, null, 2),
        });
        await vscode.window.showTextDocument(doc, { preview: false });
      }),

      vscode.commands.registerCommand("nexus-ide.openMcpResource", async () => {
        const snapshot = this.context.globalState.get<DiscoverySnapshot>(
          STATE_KEY_MCP_DISCOVERY,
        );
        if (!snapshot) {
          vscode.window.showWarningMessage(
            "Nenhum snapshot MCP encontrado. Aguarde o discovery ou reinicie a extensao.",
          );
          return;
        }

        const resourceItems: DiscoveryResourceItem[] = (snapshot.resources ?? []).map((resource) => ({
          label: resource.name || resource.uri,
          description: resource.uri,
          detail: resource.description,
          itemType: "resource" as const,
          value: resource.uri,
        }));
        const templateItems: DiscoveryResourceItem[] = (snapshot.resourceTemplates ?? []).map(
          (template) => ({
            label: template.name || template.uriTemplate,
            description: template.uriTemplate,
            detail: template.description,
            itemType: "template" as const,
            value: template.uriTemplate,
          }),
        );

        const selected = await vscode.window.showQuickPick<DiscoveryResourceItem>(
          [...resourceItems, ...templateItems],
          { placeHolder: "Selecione um MCP resource ou resource template" },
        );
        if (!selected) return;

        let uri = selected.value;
        if (selected.itemType === "template") {
          const resolvedUri = await this.resolveResourceTemplate(selected.value);
          if (!resolvedUri) return;
          uri = resolvedUri;
        }

        const result = await this.provider.readMcpResource(uri, 30000);
        const doc = await vscode.workspace.openTextDocument({
          language: "json",
          content:
            typeof result === "string"
              ? result
              : JSON.stringify(result, null, 2),
        });
        await vscode.window.showTextDocument(doc, { preview: false });
      }),

      vscode.commands.registerCommand("nexus-ide.runMcpPrompt", async () => {
        const snapshot = this.context.globalState.get<DiscoverySnapshot>(
          STATE_KEY_MCP_DISCOVERY,
        );
        if (!snapshot) {
          vscode.window.showWarningMessage(
            "Nenhum snapshot MCP encontrado. Aguarde o discovery ou reinicie a extensao.",
          );
          return;
        }

        const selected = await vscode.window.showQuickPick(
          (snapshot.prompts ?? []).map((prompt) => ({
            label: prompt.name,
            detail: prompt.description,
            prompt,
          })),
          { placeHolder: "Selecione um MCP prompt" },
        );
        if (!selected) return;

        const args = await this.collectPromptArguments(selected.prompt);
        if (args === undefined) return;

        const response = await this.provider.getMcpPrompt(
          selected.prompt.name,
          args,
          30000,
        );
        const messages = Array.isArray(response?.messages) ? response.messages : [];
        const content = messages
          .map((message: any, index: number) => {
            const text =
              typeof message?.content?.text === "string"
                ? message.content.text
                : JSON.stringify(message?.content ?? {}, null, 2);
            return `# Message ${index + 1}\n\n${text}`;
          })
          .join("\n\n");

        const doc = await vscode.workspace.openTextDocument({
          language: "markdown",
          content: content || JSON.stringify(response, null, 2),
        });
        await vscode.window.showTextDocument(doc, { preview: false });
      }),

      vscode.commands.registerCommand("nexus-ide.refreshTree", async () => {
        const { ensureKbExplorerReady } = require("../extension");
        const ready = await ensureKbExplorerReady(this.context, {
          forceRematerialize: true,
          reason: "Refresh Tree",
        });
        if (ready) {
          this.contextManager.setStatusBarMessage(
            "$(refresh) Nexus IDE: Tree refreshed",
            3000,
          );
        }
      }),

      vscode.commands.registerCommand(
        "nexus-ide.refreshDiagnostics",
        async () => {
          await this.diagnosticProvider.refreshAll();
        },
      ),

      vscode.commands.registerCommand("nexus-ide.forceSave", async () => {
        const editor = vscode.window.activeTextEditor;
        let targetUri = editor?.document.uri;
        if (!targetUri || !GxUriParser.isGeneXusUri(targetUri)) {
          const visibleGxEditor = vscode.window.visibleTextEditors.find(
            (e) => GxUriParser.isGeneXusUri(e.document.uri)
          );
          if (visibleGxEditor) targetUri = visibleGxEditor.document.uri;
        }
        if (!targetUri || !GxUriParser.isGeneXusUri(targetUri)) return;
        const uri = targetUri;
        const activeEditor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString());
        if (!activeEditor) return;
        const content = Buffer.from(activeEditor.document.getText(), "utf8");

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `GeneXus: Salvando ${uri.fsPath}...`,
            cancellable: false,
          },
          async () => {
            try {
              await this.provider.triggerSave(uri, content);
              this.contextManager.setStatusBarMessage(
                `$(check) Salvo: ${uri.fsPath}`,
                DEFAULT_STATUS_BAR_TIMEOUT,
              );
            } catch (e) {
              vscode.window.showErrorMessage(`Erro ao salvar: ${e}`);
            }
          },
        );
      }),

      vscode.commands.registerCommand(
        "gx.showReferences",
        async (objName?: string) => {
          const activeEditor = vscode.window.activeTextEditor;
          if (!activeEditor) return;
          const targetName =
            objName || GxUriParser.getObjectName(activeEditor.document.uri);
          const locations = targetName
            ? await this.referenceProvider.findReferencesByName(targetName)
            : [];
          await vscode.commands.executeCommand(
            "editor.action.showReferences",
            activeEditor.document.uri,
            new vscode.Position(0, 0),
            locations,
          );
        },
      ),

      vscode.commands.registerCommand("nexus-ide.viewHistory", (u) =>
        HistoryView.show(u, this.provider, this.historyProvider),
      ),
      vscode.commands.registerCommand("nexus-ide.generateDiagram", (u) =>
        DiagramView.show(u, this.provider, this.context.extensionUri),
      ),
      vscode.commands.registerCommand(
        "nexus-ide.showProperties",
        async (uri?: vscode.Uri, controlName?: string) => {
          const targetUri = uri || GxUriParser.getActiveGxUri();
          if (!targetUri) return;

          const info = GxUriParser.parse(targetUri);
          if (!info) return;

          const target = `${info.type}:${info.name}`;
          await PropertiesView.show(target, controlName || null, this.provider);
        },
      ),

      vscode.commands.registerCommand("nexus-ide.copyMcpConfig", async () => {
        const port = resolveGatewayHttpPort(
          this.context.extensionPath,
          vscode.workspace.getConfiguration(CONFIG_SECTION),
        );
        const snippet = buildCopyMcpConfigSnippet(port);
        await vscode.env.clipboard.writeText(snippet);
        vscode.window.showInformationMessage(
          `GeneXus MCP configuration snippet (http://127.0.0.1:${port}/mcp) copied to clipboard!`,
        );
      }),

      vscode.commands.registerCommand(
        "nexus-ide.runTest",
        async (item?: GxTreeItem) => {
          let objName = item?.gxName;
          if (!objName) {
            const targetUri = GxUriParser.getActiveGxUri();
            if (targetUri) {
              objName = GxUriParser.getObjectName(targetUri);
            }
          }
          if (!objName) {
            vscode.window.showWarningMessage(
              "Open or select a GeneXus object to run unit tests.",
            );
            return;
          }

          const outputChannel = this.getOutputChannel("GeneXus Test");
          outputChannel.show();
          outputChannel.appendLine(`[GXtest] Running tests for: ${objName}...`);

          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Running GXtest: ${objName}...`,
              cancellable: false,
            },
            async () => {
              try {
                const result = await this.provider.callMcpTool(
                  "genexus_test",
                  {
                    name: objName,
                  },
                  300000,
                );
                if (
                  result &&
                  !result.isError &&
                  !result.error &&
                  result.status === "Success"
                ) {
                  outputChannel.appendLine(
                    this.stringifyGatewayResult(result.output || result.message) ||
                      "Test passed!",
                  );
                  vscode.window.showInformationMessage(`Test ${objName} PASSED!`);
                } else {
                  const detail = result
                    ? this.stringifyGatewayResult(
                        result.output || result.error || result,
                      )
                    : "Empty response from Gateway.";
                  Logger.error(`[Nexus IDE] Test ${objName} failed: ${detail}`);
                  outputChannel.appendLine(detail || "Test failed.");
                  vscode.window.showErrorMessage(
                    `Test ${objName} FAILED. Check output.`,
                  );
                }
              } catch (e) {
                Logger.error(`[Nexus IDE] runTest failed for ${objName}: ${e}`);
                const errorMsg = formatMcpErrorMessage(
                  `Test ${objName} failed`,
                  e,
                );
                outputChannel.appendLine(`ERROR: ${errorMsg}`);
                vscode.window.showErrorMessage(errorMsg);
              }
            },
          );
        },
      ),

      vscode.commands.registerCommand(
        "nexus-ide.runLinter",
        async (item?: GxTreeItem) => {
          let objName = item?.gxName;
          if (!objName) {
            const targetUri = GxUriParser.getActiveGxUri();
            if (targetUri) {
              objName = GxUriParser.getObjectName(targetUri);
            }
          }
          if (!objName) {
            vscode.window.showWarningMessage(
              "Open or select a GeneXus object to run the Performance Linter.",
            );
            return;
          }

          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Running Performance Linter: ${objName}...`,
              cancellable: false,
            },
            async () => {
              try {
                await this.diagnosticProvider.refreshAll();
                vscode.window.showInformationMessage(
                  `Linter completed for ${objName}. Check Problems tab.`,
                );
              } catch (e) {
                Logger.error(`[Nexus IDE] runLinter failed for ${objName}: ${e}`);
                vscode.window.showErrorMessage(
                  formatMcpErrorMessage(
                    `Performance Linter failed for ${objName}`,
                    e,
                  ),
                );
              }
            },
          );
        },
      ),

      vscode.commands.registerCommand(
        "nexus-ide.extractProcedure",
        async () => {
          const activeEditor = vscode.window.activeTextEditor;
          const targetEditor =
            activeEditor && GxUriParser.isGeneXusUri(activeEditor.document.uri)
              ? activeEditor
              : vscode.window.visibleTextEditors.find((e) =>
                  GxUriParser.isGeneXusUri(e.document.uri),
                );

          if (!targetEditor) {
            vscode.window.showWarningMessage(
              "Open a GeneXus object editor to extract code to a Procedure.",
            );
            return;
          }

          const activeDoc = targetEditor.document;
          const selection = targetEditor.selection;
          const code = activeDoc.getText(selection);
          if (!code) {
            vscode.window.showErrorMessage(
              "Selecione um bloco de código para extrair.",
            );
            return;
          }

          const procName = await vscode.window.showInputBox({
            prompt: "Nome do novo Procedimento:",
            placeHolder: "e.g. CalculateTax",
          });
          if (!procName) return;

          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Extracting to ${procName}...`,
              cancellable: false,
            },
            async () => {
              try {
                const sourceName = GxUriParser.getObjectName(activeDoc.uri);
                const result = await this.provider.callMcpTool(
                  "genexus_refactor",
                  {
                    action: "ExtractProcedure",
                    objectName: sourceName,
                    code,
                    procedureName: procName,
                  },
                  300000,
                );

                if (
                  result &&
                  !result.isError &&
                  !result.error &&
                  result.status === "Success"
                ) {
                  vscode.window.showInformationMessage(
                    `Procedure '${procName}' created and call injected!`,
                  );
                  await vscode.commands.executeCommand("nexus-ide.refreshTree");
                  await vscode.commands.executeCommand(
                    "workbench.action.files.save",
                  );
                } else {
                  const errorMsg =
                    this.getGatewayFailureMessage("Extraction failed", result) ||
                    "Extraction failed: Unknown error";
                  Logger.error(`[Nexus IDE] ${errorMsg}`);
                  vscode.window.showErrorMessage(errorMsg);
                }
              } catch (e) {
                Logger.error(
                  `[Nexus IDE] extractProcedure failed for ${procName}: ${e}`,
                );
                vscode.window.showErrorMessage(
                  formatMcpErrorMessage("Extraction failed", e),
                );
              }
            },
          );
        },
      ),

      vscode.commands.registerCommand(
        "nexus-ide.autoFix",
        async (targetUri?: vscode.Uri, targetDiagnostic?: vscode.Diagnostic) => {
          let activeDoc: vscode.TextDocument | undefined;
          if (targetUri instanceof vscode.Uri) {
            try {
              activeDoc = await vscode.workspace.openTextDocument(targetUri);
            } catch (e) {
              Logger.warn(`[AutoFix] Failed to open target URI '${targetUri.toString()}': ${e}`);
            }
          }

          if (!activeDoc) {
            const editor = vscode.window.activeTextEditor;
            activeDoc = editor?.document;
            if (
              !activeDoc ||
              (!GxUriParser.isGeneXusUri(activeDoc.uri) &&
                activeDoc.languageId !== "genexus")
            ) {
              const visibleEditor = vscode.window.visibleTextEditors.find(
                (e) =>
                  GxUriParser.isGeneXusUri(e.document.uri) ||
                  e.document.languageId === "genexus",
              );
              activeDoc = visibleEditor?.document;
            }
          }

          if (!activeDoc) {
            vscode.window.showErrorMessage(
              "Abra um objeto GeneXus para usar o Auto-Fix.",
            );
            return;
          }

          const diagnostics = vscode.languages.getDiagnostics(activeDoc.uri);
          const diagnostic =
            targetDiagnostic ??
            diagnostics.find(
              (d) => d.severity === vscode.DiagnosticSeverity.Error,
            ) ??
            diagnostics.find(
              (d) => d.severity === vscode.DiagnosticSeverity.Warning,
            );

          if (!diagnostic) {
            vscode.window.showInformationMessage(
              "Nenhum erro ou aviso encontrado neste objeto.",
            );
            return;
          }

          const activeInfo = GxUriParser.parse(activeDoc.uri);
          const objectName =
            activeInfo?.name ||
            path.basename(activeDoc.uri.path).replace(/\.gx$/i, "") ||
            "GeneXusObject";
          const partName = activeInfo?.part || "Source";

          const fixResult = await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "AI Analyzing diagnostic and proposing fix...",
              cancellable: true,
            },
            async (_progress, token) => {
              try {
                return await this.autoFixService.proposeFix(
                  {
                    document: activeDoc!,
                    diagnostic,
                    objectName,
                    partName,
                  },
                  token,
                );
              } catch (e) {
                vscode.window.showErrorMessage(`Erro no Auto-Fix: ${e}`);
                return undefined;
              }
            },
          );

          if (!fixResult) {
            return;
          }

          await presentAutoFixResult(
            activeDoc,
            objectName,
            partName,
            fixResult,
            this.autoFixPreviewProvider,
          );
        },
      ),
      vscode.commands.registerCommand(
        "nexus-ide.autoFix.apply",
        async (uri?: vscode.Uri) => {
          const previewUri = this.resolveAutoFixPreviewUri(uri);
          if (!previewUri) {
            vscode.window.showWarningMessage(
              "No active AI Auto-Fix preview found.",
            );
            return;
          }

          const outcome = await applyPendingAutoFix(
            previewUri,
            this.autoFixPreviewProvider,
          );
          if (outcome === "applied" || outcome === "stale") {
            await this.closeAutoFixPreviewTab(previewUri);
          }
        },
      ),
      vscode.commands.registerCommand(
        "nexus-ide.autoFix.dismiss",
        async (uri?: vscode.Uri) => {
          const previewUri = this.resolveAutoFixPreviewUri(uri);
          if (!previewUri) {
            return;
          }

          dismissPendingAutoFix(previewUri, this.autoFixPreviewProvider);
          await this.closeAutoFixPreviewTab(previewUri);
        },
      ),
    );
  }

  private resolveAutoFixPreviewUri(uri?: vscode.Uri): vscode.Uri | undefined {
    if (uri && uri.scheme === AUTO_FIX_PREVIEW_SCHEME) {
      return uri;
    }

    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri && activeUri.scheme === AUTO_FIX_PREVIEW_SCHEME) {
      return activeUri;
    }

    const activeTabInput = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
    if (
      activeTabInput instanceof vscode.TabInputTextDiff &&
      activeTabInput.modified.scheme === AUTO_FIX_PREVIEW_SCHEME
    ) {
      return activeTabInput.modified;
    }

    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.scheme === AUTO_FIX_PREVIEW_SCHEME) {
        return editor.document.uri;
      }
    }

    return undefined;
  }

  private async closeAutoFixPreviewTab(previewUri: vscode.Uri): Promise<void> {
    const target = previewUri.toString();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const input = tab.input;
        const matchesDiff =
          input instanceof vscode.TabInputTextDiff &&
          input.modified.toString() === target;
        const matchesText =
          input instanceof vscode.TabInputText &&
          input.uri.toString() === target;
        if (matchesDiff || matchesText) {
          try {
            await vscode.window.tabGroups.close(tab);
          } catch (err) {
            Logger.debug(`[AiAutoFix] Could not close preview tab: ${err}`);
          }
          return;
        }
      }
    }
  }

  private async resolveResourceTemplate(template: string): Promise<string | undefined> {
    let resolved = template;
    const placeholders = [...template.matchAll(/\{([^}]+)\}/g)].map(
      (match) => match[1],
    );

    for (const placeholder of placeholders) {
      const value = await vscode.window.showInputBox({
        prompt: `Informe o valor para '${placeholder}'`,
        value: placeholder === "part" ? "Source" : undefined,
      });
      if (!value) {
        return undefined;
      }

      resolved = resolved.replace(`{${placeholder}}`, value);
    }

    return resolved;
  }

  private async collectPromptArguments(prompt: any): Promise<any | undefined> {
    const args: Record<string, string> = {};
    const promptArgs = Array.isArray(prompt?.arguments) ? prompt.arguments : [];

    for (const arg of promptArgs) {
      const allowedValues: string[] = Array.isArray(arg?.allowedValues)
        ? arg.allowedValues.filter(
            (candidate: unknown): candidate is string =>
              typeof candidate === "string" && candidate.length > 0,
          )
        : [];

      let value: string | undefined;
      if (allowedValues.length > 0) {
        const options: vscode.QuickPickItem[] = allowedValues.map(
          (allowedValue: string) => ({
            label: allowedValue,
            detail: arg.description || `Selecione um valor para '${arg.name}'`,
          }),
        );
        const selected = await vscode.window.showQuickPick(
          options,
          {
            placeHolder: arg.description || `Selecione um valor para '${arg.name}'`,
          },
        );
        value = selected?.label;
      } else {
        value = await vscode.window.showInputBox({
          prompt: arg.description || `Informe o valor para '${arg.name}'`,
          placeHolder: arg.name,
        });
      }

      if (value === undefined) {
        return undefined;
      }

      if (value || arg.required) {
        args[arg.name] = value;
      }
    }

    return args;
  }
}
