import * as path from "path";
import * as vscode from "vscode";
import { GxFileSystemProvider, TYPE_SUFFIX } from "../gxFileSystem";
import { GxShadowService, HydrationResult } from "../gxShadowService";
import { GxTreeProvider, GxTreeItem } from "../gxTreeProvider";
import {
  GxBuildDiagnosticProvider,
  GxDiagnosticProvider,
} from "../diagnosticProvider";
import { GX_TASK_TYPE, GxTaskProvider } from "../gxTaskProvider";
import {
  GxTestController,
  GxTestDiscoveryResult,
  GxTestRunSummary,
} from "../gxTestController";
import { BackendManager } from "./BackendManager";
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
import {
  buildExtractSubroutineEdit,
  collectSubroutineNames,
  isValidExtractSelection,
  validateSubroutineName,
} from "../utils/GxExtractRefactor";
import { GxPartMapper } from "../utils/GxPartMapper";
import { GxUriParser } from "../utils/GxUriParser";
import { Logger } from "../utils/Logger";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { unwrapMcpResponsePayload } from "../utils/McpResponseEnvelope";
import { isMcpSuccessResponse } from "../utils/McpResponseStatus";
import {
  getGatewayFailureMessage,
  runMcpCommand,
  stringifyGatewayResult,
} from "./CommandRunner";
import { GxReferenceProvider } from "../referenceProvider";
import {
  COMMAND_REFRESH_CODELENS,
  GxCodeLensProvider,
} from "../codeLensProvider";
import {
  AUTO_FIX_PREVIEW_SCHEME,
  AiAutoFixPreviewProvider,
  AiAutoFixService,
  applyPendingAutoFix,
  dismissPendingAutoFix,
  presentAutoFixResult,
} from "../aiAutoFixService";
import {
  DEFAULT_CLAUDE_MCP_SERVER_NAME,
  DiscoverySnapshot as McpDiscoverySnapshot,
  RefreshDiscoveryOptions,
  buildClaudeDesktopMcpEntry,
} from "./McpDiscoveryManager";
import { KbIndexingOptions, runKbIndexing } from "./KbIndexingController";
import { IndexingStatusReporter } from "./LanguageStatusManager";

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

export function buildCopyClaudeMcpConfigSnippet(
  platform: NodeJS.Platform = process.platform,
): string {
  return JSON.stringify(
    {
      mcpServers: {
        [DEFAULT_CLAUDE_MCP_SERVER_NAME]: buildClaudeDesktopMcpEntry(platform),
      },
    },
    null,
    2,
  );
}

export function reportGxTestRunSummary(
  summary: GxTestRunSummary,
  targetName?: string,
): void {
  if (summary.errorMessage) {
    vscode.window.showErrorMessage(summary.errorMessage);
    return;
  }
  if (summary.cancelled) {
    vscode.window.showInformationMessage(
      targetName ? `Test ${targetName} cancelled.` : "GXtest suite cancelled.",
    );
    return;
  }
  if (summary.failed > 0 || summary.errored > 0) {
    const failureCount = summary.failed + summary.errored;
    vscode.window.showErrorMessage(
      targetName
        ? `Test ${targetName} FAILED. Check Test Explorer or output.`
        : `GXtest suite finished with ${failureCount} failure(s). Check Test Explorer or output.`,
    );
    return;
  }
  if (summary.total === 0) {
    vscode.window.showWarningMessage(
      targetName
        ? `No GXtest tests were executed for ${targetName}.`
        : "No GXtest tests were executed.",
    );
    return;
  }
  if (summary.passed === 0 && summary.skipped > 0) {
    vscode.window.showWarningMessage(
      targetName
        ? `Test ${targetName} skipped (${summary.skipped} skipped).`
        : `GXtest suite skipped (${summary.skipped}/${summary.total} skipped).`,
    );
    return;
  }
  if (summary.passed > 0) {
    if (targetName) {
      vscode.window.showInformationMessage(`Test ${targetName} PASSED!`);
    } else if (summary.skipped > 0) {
      vscode.window.showInformationMessage(
        `GXtest suite PASSED (${summary.passed}/${summary.total}, ${summary.skipped} skipped).`,
      );
    } else {
      vscode.window.showInformationMessage(
        `GXtest suite PASSED (${summary.passed}/${summary.total}).`,
      );
    }
    return;
  }
  vscode.window.showWarningMessage(
    targetName
      ? `Test ${targetName} finished with no reported results. Check Test Explorer or output.`
      : "GXtest suite finished with no reported results. Check Test Explorer or output.",
  );
}

type DiscoverySnapshot = Omit<McpDiscoverySnapshot, "resourceTemplates"> & {
  resourceTemplates?: any[];
};

type CopyMcpTargetItem = vscode.QuickPickItem & {
  target: "vscode" | "claude";
};

type DiscoveryResourceItem = vscode.QuickPickItem & {
  itemType: "resource" | "template";
  value: string;
};

type SwitchPartItem = vscode.QuickPickItem & {
  partName: string;
};

export class CommandManager {
  private readonly autoFixService: AiAutoFixService;
  private readonly autoFixPreviewProvider: AiAutoFixPreviewProvider;
  private readonly referenceProvider: GxReferenceProvider;
  private readonly taskProvider: GxTaskProvider;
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
    private readonly refreshDiscoverySnapshot?: (
      options?: RefreshDiscoveryOptions,
    ) => Promise<DiscoverySnapshot | null>,
    private readonly shadowService?: GxShadowService,
    private readonly kbIndexingOptions?: Partial<KbIndexingOptions>,
    private readonly testController?: GxTestController,
    private readonly revealInExplorer?: (
      uri: vscode.Uri | undefined,
      options?: { automatic: boolean; focus?: boolean },
    ) => Promise<boolean>,
    private readonly indexingStatusReporter?: IndexingStatusReporter,
    private readonly codeLensProvider?: GxCodeLensProvider,
    taskProvider?: GxTaskProvider,
  ) {
    this.autoFixPreviewProvider =
      autoFixPreviewProvider ?? new AiAutoFixPreviewProvider();
    this.referenceProvider =
      referenceProvider ?? new GxReferenceProvider(this.provider);
    if (taskProvider) {
      this.taskProvider = taskProvider;
    } else {
      const buildDiagnostics = new GxBuildDiagnosticProvider();
      this.context.subscriptions.push(buildDiagnostics);
      this.taskProvider = new GxTaskProvider(this.provider, buildDiagnostics);
    }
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
    return getGatewayFailureMessage(prefix, result);
  }

  register() {
    this.registerSwitchPartCommands();
    this.registerBuildCommands();
    this.registerKbCommands();
    this.registerRefactorCommands();
    this.registerMiscCommands();
  }

  private stringifyGatewayResult(value: unknown): string {
    return stringifyGatewayResult(value);
  }

  private registerSwitchPartCommands() {
    const partIcons: Record<string, string> = {
      Structure: "$(layout)",
      Source: "$(file-code)",
      Rules: "$(list-unordered)",
      Events: "$(zap)",
      Variables: "$(symbol-variable)",
      Layout: "$(browser)",
      Indexes: "$(list-tree)",
    };

    const switchPart = async (partName: string, uri?: vscode.Uri) => {
      const targetUri = uri || GxUriParser.getActiveGxUri();

      if (!targetUri) return;
      const targetInfo = GxUriParser.parse(targetUri);
      if (targetInfo) {
        const validParts = GxPartMapper.getValidPartsForType(targetInfo.type);
        if (
          validParts.length > 0 &&
          GxPartMapper.isStandardPart(partName) &&
          !validParts.some((p) => p.toLowerCase() === partName.toLowerCase())
        ) {
          return;
        }
      }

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
        preserveFocus: false,
      });

      this.contextManager.setStatusBarMessage(`Switched to ${partName}`, 2000);
      this.contextManager.updateActiveContext(editorUri);
    };

    const cyclePart = async (step: 1 | -1, uri?: vscode.Uri) => {
      const targetUri = uri || GxUriParser.getActiveGxUri();
      if (!targetUri) return;

      const targetInfo = GxUriParser.parse(targetUri);
      const validParts = GxPartMapper.getValidPartsForType(targetInfo?.type);
      if (validParts.length === 0) return;

      const currentPart = this.provider.getPart(targetUri);
      const currentIndex = validParts.findIndex(
        (part) => part.toLowerCase() === currentPart.toLowerCase(),
      );

      let nextIndex: number;
      if (currentIndex === -1) {
        nextIndex = step === 1 ? 0 : validParts.length - 1;
      } else {
        nextIndex = (currentIndex + step + validParts.length) % validParts.length;
      }

      await switchPart(validParts[nextIndex], targetUri);
    };

    this.context.subscriptions.push(
      vscode.commands.registerCommand(
        "nexus-ide.switchPart",
        async (uri?: vscode.Uri) => {
          const targetUri = uri || GxUriParser.getActiveGxUri();
          if (!targetUri) return;

          const targetInfo = GxUriParser.parse(targetUri);
          const validParts = GxPartMapper.getValidPartsForType(targetInfo?.type);
          if (!targetInfo || validParts.length === 0) return;

          const currentPart = this.provider.getPart(targetUri);
          const items: SwitchPartItem[] = validParts.map((part) => {
            const isActive = part.toLowerCase() === currentPart.toLowerCase();
            const icon = isActive ? "$(check)" : partIcons[part] || "$(file)";
            return {
              label: `${icon} ${part}`,
              description: isActive ? "Active" : undefined,
              partName: part,
            };
          });

          const selected = await vscode.window.showQuickPick<SwitchPartItem>(
            items,
            {
              placeHolder: `Switch part for ${targetInfo.name} (${targetInfo.type})`,
            },
          );
          if (!selected) return;

          await switchPart(selected.partName, targetUri);
        },
      ),
      vscode.commands.registerCommand(
        "nexus-ide.switchPartNext",
        (uri?: vscode.Uri) => cyclePart(1, uri),
      ),
      vscode.commands.registerCommand(
        "nexus-ide.switchPartPrevious",
        (uri?: vscode.Uri) => cyclePart(-1, uri),
      ),
    );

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
      vscode.commands.registerCommand(
        "nexus-ide.showVisualStructure",
        (u?: vscode.Uri) => StructureView.show(u, this.provider),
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

  private resolveCommandObjectName(
    target?: GxTreeItem | vscode.Uri,
  ): string | undefined {
    if (target instanceof vscode.Uri) {
      if (!GxUriParser.isGeneXusUri(target)) {
        return undefined;
      }
      const name = GxUriParser.getObjectName(target).trim();
      return name || undefined;
    }

    if (target?.gxName) {
      const name = target.gxName.trim();
      if (name) {
        return name;
      }
    }

    const activeUri = GxUriParser.getActiveGxUri();
    if (activeUri && GxUriParser.isGeneXusUri(activeUri)) {
      const name = GxUriParser.getObjectName(activeUri).trim();
      return name || undefined;
    }

    return undefined;
  }

  private registerBuildCommands() {
    this.context.subscriptions.push(
      vscode.commands.registerCommand("nexus-ide.runReorg", async () => {
        const task = this.taskProvider.createTask(
          { type: GX_TASK_TYPE, action: "reorg" },
          "Reorg",
          vscode.TaskGroup.Build,
        );
        await vscode.tasks.executeTask(task);
      }),

      vscode.commands.registerCommand("nexus-ide.buildKb", async () => {
        const task = this.taskProvider.createTask(
          { type: GX_TASK_TYPE, action: "build_all" },
          "Build KB",
          vscode.TaskGroup.Build,
        );
        await vscode.tasks.executeTask(task);
      }),

      vscode.commands.registerCommand(
        "nexus-ide.buildObject",
        async (target?: GxTreeItem | vscode.Uri) => {
          const objName = this.resolveCommandObjectName(target);

          if (!objName) {
            vscode.window.showErrorMessage("Select an object to build.");
            return;
          }

          const task = this.taskProvider.createTask(
            { type: GX_TASK_TYPE, action: "build", target: objName },
            `Build ${objName}`,
            vscode.TaskGroup.Build,
          );
          await vscode.tasks.executeTask(task);
        },
      ),

      vscode.commands.registerCommand("nexus-ide.rebuildAll", async () => {
        const task = this.taskProvider.createTask(
          { type: GX_TASK_TYPE, action: "rebuild" },
          "Rebuild All",
          vscode.TaskGroup.Rebuild,
        );
        await vscode.tasks.executeTask(task);
      }),

      vscode.commands.registerCommand(
        "nexus-ide.getSQL",
        async (target?: GxTreeItem | vscode.Uri) => {
          const objName = this.resolveCommandObjectName(target);

          if (!objName) {
            vscode.window.showErrorMessage("Select a Transaction or Table.");
            return;
          }

          const outputChannel = this.getOutputChannel("GeneXus SQL");
          outputChannel.show();
          outputChannel.appendLine(`[SQL] Extracting DDL for: ${objName}...`);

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
                const payload = unwrapMcpResponsePayload(result);

                if (
                  payload &&
                  typeof payload.ddl === "string" &&
                  payload.ddl.length > 0
                ) {
                  outputChannel.clear();
                  outputChannel.appendLine(
                    `-- SQL DDL for ${objName} (${payload.dbms || "Oracle"})`,
                  );
                  outputChannel.appendLine(
                    `-- Source: ${payload.source || "Unknown"}`,
                  );
                  outputChannel.appendLine("");
                  outputChannel.appendLine(payload.ddl);
                  vscode.window.showInformationMessage(
                    `SQL for ${objName} extracted successfully!`,
                  );
                } else {
                  const errorMsg =
                    this.getGatewayFailureMessage(
                      `Failed to get SQL for ${objName}`,
                      result,
                    ) || `Failed to get SQL for ${objName}: Unable to extract SQL.`;
                  Logger.error(`[Nexus IDE] ${errorMsg}`);
                  outputChannel.appendLine(`ERROR: ${errorMsg}`);
                  vscode.window.showErrorMessage(errorMsg);
                }
              } catch (e) {
                Logger.error(`[Nexus IDE] getSQL failed for ${objName}: ${e}`);
                const errorMsg = formatMcpErrorMessage(
                  `Failed to get SQL for ${objName}`,
                  e,
                );
                outputChannel.appendLine(`CRITICAL ERROR: ${errorMsg}`);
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
            cancellable: true,
          },
          async (progress, token) => {
            try {
              this.indexingStatusReporter?.reportIndexingStarted("Indexing KB...");
              let lastProcessed = 0;
              const result = await runKbIndexing(this.provider, {
                pollIntervalMs: 1000,
                statusTimeoutMs: 15000,
                ...this.kbIndexingOptions,
                token,
                onProgress: ({ processed, total, statusText, isIndexing }) => {
                  if (!isIndexing) {
                    return;
                  }

                  const effectiveTotal = total > 0 ? total : 1;
                  const increment = ((processed - lastProcessed) / effectiveTotal) * 100;
                  lastProcessed = processed;

                  const percent = Math.round((processed / effectiveTotal) * 100);
                  progress.report({
                    message: `[${percent}%] Indexing: ${processed}/${effectiveTotal} objects (${statusText || "Processing"})`,
                    increment: increment > 0 ? increment : undefined,
                  });

                  this.indexingStatusReporter?.reportIndexingProgress(
                    processed,
                    effectiveTotal,
                    statusText || "Processing",
                  );

                  // Update status bar as well for visibility outside notification
                  vscode.window.setStatusBarMessage(
                    `$(sync~spin) GeneXus: Indexing (${processed}/${effectiveTotal})...`,
                    2000,
                  );
                },
              });

              if (result.status === "cancelled") {
                this.indexingStatusReporter?.reportIndexingCancelled();
                return;
              }

              this.indexingStatusReporter?.reportIndexingCompleted(
                result.processed,
                result.total,
              );
              this.treeProvider.refresh();
              vscode.window.showInformationMessage(
                "GeneXus KB Indexed! Hierarchy and Search are now ready.",
              );
            } catch (e) {
              const message = e instanceof Error ? e.message : String(e);
              this.indexingStatusReporter?.reportIndexingError(message);
              vscode.window.showErrorMessage(`Indexing failed: ${message}`);
            }
          },
        );
      }),

      vscode.commands.registerCommand(
        "nexus-ide.newObject",
        async (containerItem?: GxTreeItem) => {
          const isContainerTreeItem =
            containerItem instanceof GxTreeItem ||
            (!!containerItem &&
              typeof containerItem === "object" &&
              "resourceUri" in containerItem &&
              (containerItem as { resourceUri?: unknown }).resourceUri instanceof
                vscode.Uri);
          const validContainer =
            isContainerTreeItem && !containerItem.isVirtualGroup
              ? containerItem
              : undefined;

          let parentPath: string | undefined;
          if (validContainer) {
            if (typeof this.treeProvider.getRelativePath === "function") {
              parentPath = this.treeProvider.getRelativePath(validContainer);
            } else if (
              this.shadowService?.shadowRoot &&
              validContainer.resourceUri.scheme === "file"
            ) {
              const rel = path
                .relative(
                  path.resolve(this.shadowService.shadowRoot),
                  path.resolve(validContainer.resourceUri.fsPath),
                )
                .replace(/\\/g, "/");
              if (
                rel &&
                rel !== "." &&
                !rel.startsWith("..") &&
                !path.isAbsolute(rel)
              ) {
                parentPath = rel;
              }
            }
          }

          const types = Object.keys(TYPE_SUFFIX);
          const selectedType = await vscode.window.showQuickPick(types, {
            placeHolder: parentPath
              ? `Select object type to create in ${parentPath}`
              : "Select object type to create",
          });
          if (!selectedType) return;
          const name = await vscode.window.showInputBox({
            prompt: parentPath
              ? `Enter name for the new ${selectedType} in ${parentPath}`
              : `Enter name for the new ${selectedType}`,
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
                const payload: Record<string, unknown> = {
                  type: selectedType,
                  name: name,
                };
                if (parentPath) {
                  // Mirror directories may be disambiguated as "Name [Module]", and a
                  // single bare segment would match same-named containers at any depth.
                  // A sibling Folder and Module may share a name, so say which kind was clicked.
                  const key =
                    validContainer?.contextValue === "gx_module"
                      ? "module"
                      : validContainer?.contextValue === "gx_folder"
                        ? "folder"
                        : "parentPath";
                  payload[key] = [
                    "Root Module",
                    ...parentPath
                      .split("/")
                      .map((segment) => segment.replace(/ \[(Folder|Module)\]$/, "")),
                  ].join("/");
                }
                const result = await this.provider.callMcpTool(
                  "genexus_create_object",
                  payload,
                  60000,
                );
                if (isMcpSuccessResponse(result)) {
                  // The object is saved in Root Module first; a refused move still answers ok.
                  if (result?.result?.placement?.moved === false) {
                    vscode.window.showWarningMessage(
                      `${selectedType} '${name}' was created in Root Module, not in ${parentPath}: ${result.result.placement.detail?.error?.message ?? "the move was refused."}`,
                    );
                  } else {
                    vscode.window.showInformationMessage(
                      `${selectedType} '${name}' created!`,
                    );
                  }
                  const uri = GxUriParser.toEditorUri(selectedType, name);
                  await vscode.commands.executeCommand("vscode.open", uri);
                  this.provider.clearDirCache();
                  this.codeLensProvider?.refresh();
                  if (
                    validContainer &&
                    typeof this.treeProvider.refreshNode === "function"
                  ) {
                    this.treeProvider.refreshNode(validContainer);
                  } else {
                    this.treeProvider.refresh();
                  }
                  if (this.revealInExplorer) {
                    await this.revealInExplorer(uri, {
                      automatic: true,
                      focus: false,
                    });
                  }
                } else {
                  vscode.window.showErrorMessage(
                    formatMcpErrorMessage("Failed to create object:", result),
                  );
                }
              } catch (e) {
                vscode.window.showErrorMessage(
                  formatMcpErrorMessage("Error creating object:", e),
                );
              }
            },
          );
        },
      ),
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
              if (isMcpSuccessResponse(result)) {
                vscode.window.showInformationMessage(
                  `Attribute renamed successfully!`,
                );
                this.provider.clearDirCache();
                this.codeLensProvider?.refresh();
                this.treeProvider.refresh();
              } else {
                vscode.window.showErrorMessage(
                  formatMcpErrorMessage("Failed to rename:", result),
                );
              }
            } catch (e) {
              vscode.window.showErrorMessage(
                formatMcpErrorMessage("Error renaming attribute:", e),
              );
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
            vscode.window.showErrorMessage("Could not resolve target object.");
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
                if (isMcpSuccessResponse(result)) {
                  vscode.window.showInformationMessage(
                    `Variable &${varName} created successfully.`,
                  );
                } else {
                  vscode.window.showErrorMessage(
                    formatMcpErrorMessage("Failed to create variable:", result),
                  );
                }
              } catch (e) {
                vscode.window.showErrorMessage(
                  formatMcpErrorMessage("Error creating variable:", e),
                );
              }
            },
          );
        },
      ),
    );
  }

  private async loadDiscoverySnapshot(
    forceRefresh = false,
  ): Promise<DiscoverySnapshot | null> {
    if (!forceRefresh) {
      const cached = this.context.globalState.get<DiscoverySnapshot>(
        STATE_KEY_MCP_DISCOVERY,
      );
      if (cached) {
        return cached;
      }
    }

    while (true) {
      const snapshot = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "GeneXus: Refreshing MCP discovery snapshot...",
          cancellable: false,
        },
        async () => {
          if (!this.refreshDiscoverySnapshot) {
            Logger.warn(
              "[CommandManager] Discovery refresh callback is not configured.",
            );
            return null;
          }
          try {
            return await this.refreshDiscoverySnapshot({
              fallbackToCache: !forceRefresh,
            });
          } catch (e) {
            Logger.warn(`[CommandManager] On-demand MCP discovery failed: ${e}`);
            return null;
          }
        },
      );

      if (snapshot) {
        return snapshot;
      }

      const action = await vscode.window.showErrorMessage(
        "Could not load the MCP discovery snapshot. Ensure the GeneXus MCP gateway is running.",
        "Retry Discovery",
        "Open Output Log",
      );
      if (action === "Retry Discovery") {
        continue;
      }
      if (action === "Open Output Log") {
        Logger.show();
      }
      return null;
    }
  }

  private registerMiscCommands() {
    this.context.subscriptions.push(
      vscode.commands.registerCommand("nexus-ide.refreshMcpDiscovery", async () => {
        const snapshot = await this.loadDiscoverySnapshot(true);
        if (!snapshot) {
          return;
        }
        vscode.window.showInformationMessage(
          `MCP discovery refreshed: ${(snapshot.tools ?? []).length} tools, ${(snapshot.resources ?? []).length} resources, ${(snapshot.prompts ?? []).length} prompts.`,
        );
      }),

      vscode.commands.registerCommand("nexus-ide.showMcpDiscovery", async () => {
        const snapshot = await this.loadDiscoverySnapshot();
        if (!snapshot) {
          return;
        }

        const doc = await vscode.workspace.openTextDocument({
          language: "json",
          content: JSON.stringify(snapshot, null, 2),
        });
        await vscode.window.showTextDocument(doc, { preview: false });
      }),

      vscode.commands.registerCommand("nexus-ide.openMcpResource", async () => {
        let snapshot = await this.loadDiscoverySnapshot();
        if (!snapshot) {
          return;
        }

        const buildResourceItems = (
          current: DiscoverySnapshot,
        ): DiscoveryResourceItem[] => {
          const resourceItems: DiscoveryResourceItem[] = (
            current.resources ?? []
          ).map((resource) => ({
            label: resource.name || resource.uri,
            description: resource.uri,
            detail: resource.description,
            itemType: "resource" as const,
            value: resource.uri,
          }));
          const templateItems: DiscoveryResourceItem[] = (
            current.resourceTemplates ?? []
          ).map((template) => ({
            label: template.name || template.uriTemplate,
            description: template.uriTemplate,
            detail: template.description,
            itemType: "template" as const,
            value: template.uriTemplate,
          }));
          return [...resourceItems, ...templateItems];
        };

        let items = buildResourceItems(snapshot);
        if (items.length === 0) {
          const action = await vscode.window.showInformationMessage(
            "No MCP resources or resource templates are available.",
            "Refresh Discovery",
          );
          if (action !== "Refresh Discovery") {
            return;
          }
          snapshot = await this.loadDiscoverySnapshot(true);
          if (!snapshot) {
            return;
          }
          items = buildResourceItems(snapshot);
          if (items.length === 0) {
            vscode.window.showInformationMessage(
              "No MCP resources or resource templates are available.",
            );
            return;
          }
        }

        const selected = await vscode.window.showQuickPick<DiscoveryResourceItem>(
          items,
          { placeHolder: "Select an MCP resource or resource template" },
        );
        if (!selected) return;

        let uri = selected.value;
        if (selected.itemType === "template") {
          const resolvedUri = await this.resolveResourceTemplate(selected.value);
          if (!resolvedUri) return;
          uri = resolvedUri;
        }

        const outcome = await runMcpCommand({
          title: `GeneXus: Reading MCP resource ${uri}...`,
          failurePrefix: `Failed to read MCP resource '${uri}'`,
          outputChannel: this.getOutputChannel("GeneXus Build"),
          execute: () => this.provider.readMcpResource(uri, 30000),
        });
        if (!outcome.ok) {
          return;
        }

        const result = outcome.value;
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
        let snapshot = await this.loadDiscoverySnapshot();
        if (!snapshot) {
          return;
        }

        const buildPromptItems = (current: DiscoverySnapshot) =>
          (current.prompts ?? []).map((prompt) => ({
            label: prompt.name,
            detail: prompt.description,
            prompt,
          }));

        let items = buildPromptItems(snapshot);
        if (items.length === 0) {
          const action = await vscode.window.showInformationMessage(
            "No MCP prompts are available.",
            "Refresh Discovery",
          );
          if (action !== "Refresh Discovery") {
            return;
          }
          snapshot = await this.loadDiscoverySnapshot(true);
          if (!snapshot) {
            return;
          }
          items = buildPromptItems(snapshot);
          if (items.length === 0) {
            vscode.window.showInformationMessage(
              "No MCP prompts are available.",
            );
            return;
          }
        }

        const selected = await vscode.window.showQuickPick(items, {
          placeHolder: "Select an MCP prompt",
        });
        if (!selected) return;

        const args = await this.collectPromptArguments(selected.prompt);
        if (args === undefined) return;

        const outcome = await runMcpCommand({
          title: `GeneXus: Running MCP prompt ${selected.prompt.name}...`,
          failurePrefix: `Failed to run MCP prompt '${selected.prompt.name}'`,
          outputChannel: this.getOutputChannel("GeneXus Build"),
          execute: () =>
            this.provider.getMcpPrompt(selected.prompt.name, args, 30000),
        });
        if (!outcome.ok) {
          return;
        }

        const response = outcome.value;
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

      vscode.commands.registerCommand(
        "nexus-ide.refreshTree",
        async (item?: GxTreeItem) => {
          const isTreeItem =
            item instanceof GxTreeItem ||
            (!!item &&
              typeof item === "object" &&
              "resourceUri" in item &&
              (item as { resourceUri?: unknown }).resourceUri instanceof
                vscode.Uri);

          if (isTreeItem && !item.isVirtualGroup) {
            this.treeProvider.refreshNode(item);
            const label = item.label?.toString() || item.gxName;
            this.contextManager.setStatusBarMessage(
              label
                ? `$(refresh) Nexus IDE: Refreshed ${label}`
                : "$(refresh) Nexus IDE: Folder refreshed",
              3000,
            );
            return;
          }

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
        },
      ),

      vscode.commands.registerCommand(
        "nexus-ide.revealInExplorer",
        async (uri?: vscode.Uri) => {
          const targetUri =
            uri instanceof vscode.Uri ? uri : GxUriParser.getActiveGxUri();
          if (!targetUri || !GxUriParser.isGeneXusUri(targetUri)) {
            vscode.window.showWarningMessage(
              "Open a GeneXus object to reveal it in KB Explorer.",
            );
            return;
          }

          if (!this.revealInExplorer) {
            return;
          }

          const revealed = await this.revealInExplorer(targetUri, {
            automatic: false,
            focus: true,
          });
          if (!revealed) {
            vscode.window.showInformationMessage(
              "Could not locate the active GeneXus object in KB Explorer.",
            );
          }
        },
      ),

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
            title: `GeneXus: Saving ${uri.fsPath}...`,
            cancellable: false,
          },
          async () => {
            try {
              await this.provider.triggerSave(uri, content);
              this.contextManager.setStatusBarMessage(
                `$(check) Saved: ${uri.fsPath}`,
                DEFAULT_STATUS_BAR_TIMEOUT,
              );
            } catch (e) {
              vscode.window.showErrorMessage(`Error saving: ${e}`);
            }
          },
        );
      }),

      vscode.commands.registerCommand(
        "gx.showReferences",
        async (
          objName?: string,
          targetUri?: vscode.Uri,
          anchorPosition?: vscode.Position,
          precomputedLocations?: vscode.Location[],
        ) => {
          const uri = targetUri ?? vscode.window.activeTextEditor?.document.uri;
          if (!uri) return;
          const position = anchorPosition ?? new vscode.Position(0, 0);
          let locations: vscode.Location[];
          if (Array.isArray(precomputedLocations)) {
            locations = precomputedLocations;
          } else {
            const targetName = objName || GxUriParser.getObjectName(uri);
            locations = targetName
              ? await this.referenceProvider.findReferencesByName(targetName)
              : [];
          }
          await vscode.commands.executeCommand(
            "editor.action.showReferences",
            uri,
            position,
            locations,
          );
        },
      ),

      vscode.commands.registerCommand(
        COMMAND_REFRESH_CODELENS,
        (objName?: string) => {
          const normalized =
            typeof objName === "string" && objName.trim().length > 0
              ? objName.trim()
              : undefined;
          this.codeLensProvider?.refresh(normalized);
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
        async (target?: vscode.Uri | GxTreeItem, controlName?: unknown) => {
          const resolvedControlName =
            typeof controlName === "string" ? controlName : null;
          const isTreeItem =
            target instanceof GxTreeItem ||
            (!!target &&
              typeof target === "object" &&
              "resourceUri" in target &&
              (target as { resourceUri?: unknown }).resourceUri instanceof
                vscode.Uri);

          if (isTreeItem) {
            const item = target as GxTreeItem;
            if (item.isVirtualGroup) return;

            const info = GxUriParser.parse(item.resourceUri);
            const objType = info?.type || item.gxType;
            const objName = info?.name || item.gxName;
            if (!objType || !objName) return;

            await PropertiesView.show(
              `${objType}:${objName}`,
              resolvedControlName,
              this.provider,
            );
            return;
          }

          const targetUri =
            (target instanceof vscode.Uri ? target : undefined) ||
            GxUriParser.getActiveGxUri();
          if (!targetUri) return;

          const info = GxUriParser.parse(targetUri);
          if (!info) return;

          const propTarget = `${info.type}:${info.name}`;
          await PropertiesView.show(
            propTarget,
            resolvedControlName,
            this.provider,
          );
        },
      ),

      vscode.commands.registerCommand("nexus-ide.copyMcpConfig", async () => {
        const port = resolveGatewayHttpPort(
          this.context.extensionPath,
          vscode.workspace.getConfiguration(CONFIG_SECTION),
        );
        const claudeEntry = buildClaudeDesktopMcpEntry();
        const selected = await vscode.window.showQuickPick<CopyMcpTargetItem>(
          [
            {
              label: "VS Code / GitHub Copilot",
              description: "HTTP (servers.genexus)",
              detail: `http://127.0.0.1:${port}/mcp`,
              target: "vscode",
            },
            {
              label: "Claude Desktop",
              description: `stdio via npx (mcpServers.${DEFAULT_CLAUDE_MCP_SERVER_NAME})`,
              detail: `${claudeEntry.command} ${claudeEntry.args.join(" ")}`,
              target: "claude",
            },
          ],
          {
            placeHolder: "Select the MCP client configuration format to copy",
          },
        );
        if (!selected) {
          return;
        }

        if (selected.target === "claude") {
          const snippet = buildCopyClaudeMcpConfigSnippet();
          await vscode.env.clipboard.writeText(snippet);
          vscode.window.showInformationMessage(
            `GeneXus MCP configuration snippet for Claude Desktop (mcpServers.${DEFAULT_CLAUDE_MCP_SERVER_NAME}) copied to clipboard!`,
          );
          return;
        }

        const snippet = buildCopyMcpConfigSnippet(port);
        await vscode.env.clipboard.writeText(snippet);
        vscode.window.showInformationMessage(
          `GeneXus MCP configuration snippet for VS Code / GitHub Copilot (http://127.0.0.1:${port}/mcp) copied to clipboard!`,
        );
      }),

      vscode.commands.registerCommand(
        "nexus-ide.runTest",
        async (item?: GxTreeItem) => {
          const runTestCommand = async (targetItem?: GxTreeItem): Promise<void> => {
            let objName = targetItem?.gxName;
            if (!objName) {
              const targetUri = GxUriParser.getActiveGxUri();
              if (targetUri) {
                objName = GxUriParser.getObjectName(targetUri);
              }
            }

            if (!this.testController && !objName) {
              vscode.window.showWarningMessage(
                "Open or select a GeneXus object to run unit tests.",
              );
              return;
            }

            if (!BackendManager.isWorkspaceTrusted()) {
              vscode.window.showWarningMessage(
                "GXtest execution is disabled in untrusted workspaces. Trust this workspace to run GeneXus tests.",
              );
              return;
            }

            const showDiscoveryRetryError = async (
              discovery: GxTestDiscoveryResult,
            ): Promise<void> => {
              const detail = discovery.errorMessage
                ? discovery.errorMessage
                : "GXtest discovery failed. Check that the GeneXus MCP Gateway is running.";
              const choice = await vscode.window.showErrorMessage(detail, "Retry");
              if (choice === "Retry") {
                await runTestCommand(targetItem);
              }
            };

            let discoveryResult: GxTestDiscoveryResult | undefined;
            if (this.testController) {
              if (!this.testController.hasDiscovered) {
                discoveryResult = await vscode.window.withProgress(
                  {
                    location: vscode.ProgressLocation.Notification,
                    title: "Discovering GXtest objects...",
                    cancellable: true,
                  },
                  async (_progress, token) =>
                    this.testController!.ensureDiscovered(token),
                );
              } else {
                discoveryResult = await this.testController.ensureDiscovered();
              }

              if (discoveryResult.status === "cancelled") {
                return;
              }
              if (discoveryResult.status === "failed") {
                await showDiscoveryRetryError(discoveryResult);
                return;
              }
            }

            if (!objName) {
              if (
                this.testController &&
                this.testController.getAllDiscoveredTests().length > 0
              ) {
                const outputChannel = this.getOutputChannel("GeneXus Test");
                outputChannel.show();
                const summary = await this.testController.runAllTests(
                  outputChannel,
                  undefined,
                  true,
                );
                reportGxTestRunSummary(summary);
                // A suite that ran without one test type must not read as complete.
                if (discoveryResult?.status === "partial") {
                  await showDiscoveryRetryError(discoveryResult);
                }
                return;
              }
              if (discoveryResult?.status === "partial") {
                await showDiscoveryRetryError(discoveryResult);
                return;
              }
              vscode.window.showWarningMessage(
                "No GXtest objects discovered in this Knowledge Base. Open or select a GeneXus object to run unit tests.",
              );
              return;
            }

            const outputChannel = this.getOutputChannel("GeneXus Test");
            outputChannel.show();

            if (this.testController?.findTestItemByName(objName)) {
              outputChannel.appendLine(
                `[GXtest] Running test via Test Explorer: ${objName}...`,
              );
              const summary = await this.testController.runTestByName(
                objName,
                outputChannel,
                undefined,
                true,
              );
              if (summary) {
                reportGxTestRunSummary(summary, objName);
                return;
              }
            } else if (discoveryResult?.status === "partial") {
              await showDiscoveryRetryError(discoveryResult);
              return;
            }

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
                    630000,
                  );
                  if (isMcpSuccessResponse(result)) {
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
          };

          await runTestCommand(item);
        },
      ),

      vscode.commands.registerCommand(
        "nexus-ide.runLinter",
        async (item?: GxTreeItem) => {
          let targetUri: vscode.Uri | undefined = item?.resourceUri;
          let objName =
            item?.gxName ||
            (targetUri ? GxUriParser.getObjectName(targetUri) : undefined);
          if (!objName) {
            const activeUri = GxUriParser.getActiveGxUri();
            if (activeUri) {
              targetUri = activeUri;
              objName = GxUriParser.getObjectName(activeUri);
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
                const issueCount = await this.diagnosticProvider.lintObject(
                  objName,
                  targetUri,
                );
                const summary =
                  issueCount === 0
                    ? `Linter completed for ${objName}: no issues found.`
                    : `Linter completed for ${objName}: ${issueCount} ${issueCount === 1 ? "issue" : "issues"} found. Check Problems tab.`;
                vscode.window.showInformationMessage(summary);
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
        async (targetUri?: vscode.Uri, targetRange?: vscode.Range) => {
          const activeEditor = vscode.window.activeTextEditor;
          let activeDoc: vscode.TextDocument | undefined;
          let selection: vscode.Range | undefined =
            targetRange instanceof vscode.Range ? targetRange : undefined;

          if (targetUri instanceof vscode.Uri) {
            const targetKey = targetUri.toString();
            const matchingEditor =
              activeEditor?.document.uri.toString() === targetKey
                ? activeEditor
                : vscode.window.visibleTextEditors.find(
                    (e) => e.document.uri.toString() === targetKey,
                  );

            if (matchingEditor) {
              activeDoc = matchingEditor.document;
              if (!selection) {
                selection = matchingEditor.selection;
              }
            } else {
              activeDoc = vscode.workspace.textDocuments.find(
                (doc) => doc.uri.toString() === targetKey,
              );
              if (!activeDoc) {
                try {
                  activeDoc = await vscode.workspace.openTextDocument(targetUri);
                } catch (e) {
                  Logger.warn(
                    `[Nexus IDE] Failed to open target URI '${targetUri.toString()}' for extractProcedure: ${e}`,
                  );
                }
              }
            }

            if (activeDoc && !GxUriParser.isGeneXusUri(activeDoc.uri)) {
              activeDoc = undefined;
            }
          }

          if (!activeDoc) {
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

            activeDoc = targetEditor.document;
            if (!selection) {
              selection = targetEditor.selection;
            }
          }

          const code = selection ? activeDoc.getText(selection) : "";
          if (!code || code.trim().length === 0) {
            vscode.window.showErrorMessage(
              "Select a block of code to extract.",
            );
            return;
          }

          const procName = await vscode.window.showInputBox({
            prompt: "New Procedure name:",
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

                if (isMcpSuccessResponse(result)) {
                  vscode.window.showInformationMessage(
                    `Procedure '${procName}' created and call injected!`,
                  );
                  await vscode.commands.executeCommand("nexus-ide.refreshTree");
                  await this.refreshExtractedEditors(sourceName, activeDoc);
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
        "nexus-ide.extractSubroutine",
        async (targetUri?: vscode.Uri, targetRange?: vscode.Range) => {
          const activeEditor = vscode.window.activeTextEditor;
          let targetEditor: vscode.TextEditor | undefined;
          let targetDoc: vscode.TextDocument | undefined;
          let selection: vscode.Range | undefined =
            targetRange instanceof vscode.Range ? targetRange : undefined;

          if (targetUri instanceof vscode.Uri) {
            const targetKey = targetUri.toString();
            targetEditor =
              activeEditor?.document.uri.toString() === targetKey
                ? activeEditor
                : vscode.window.visibleTextEditors.find(
                    (e) => e.document.uri.toString() === targetKey,
                  );

            if (targetEditor) {
              targetDoc = targetEditor.document;
              if (!selection) {
                selection = targetEditor.selection;
              }
            } else {
              targetDoc = vscode.workspace.textDocuments.find(
                (doc) => doc.uri.toString() === targetKey,
              );
              if (!targetDoc) {
                try {
                  targetDoc = await vscode.workspace.openTextDocument(targetUri);
                } catch (e) {
                  Logger.warn(
                    `[Nexus IDE] Failed to open target URI '${targetUri.toString()}' for extractSubroutine: ${e}`,
                  );
                }
              }
            }
          }

          if (!targetDoc) {
            targetEditor =
              activeEditor &&
              (GxUriParser.isGeneXusUri(activeEditor.document.uri) ||
                activeEditor.document.languageId === "genexus")
                ? activeEditor
                : vscode.window.visibleTextEditors.find(
                    (e) =>
                      GxUriParser.isGeneXusUri(e.document.uri) ||
                      e.document.languageId === "genexus",
                  );

            if (!targetEditor) {
              vscode.window.showWarningMessage(
                "Open a GeneXus editor to extract code to a Subroutine.",
              );
              return;
            }

            targetDoc = targetEditor.document;
            if (!selection) {
              selection = targetEditor.selection;
            }
          }

          if (
            !selection ||
            selection.isEmpty ||
            targetDoc.getText(selection).trim().length === 0
          ) {
            vscode.window.showErrorMessage(
              "Select a block of code to extract.",
            );
            return;
          }

          if (
            !isValidExtractSelection(targetDoc, selection, (uri) =>
              this.provider.getPart(uri),
            )
          ) {
            vscode.window.showErrorMessage(
              "Select complete statements in Source or Events to extract.",
            );
            return;
          }

          const existingSubs = collectSubroutineNames(targetDoc);
          const rawSubName = await vscode.window.showInputBox({
            prompt: "New Subroutine name:",
            placeHolder: "e.g. CalculateTotals",
            validateInput: (value) => validateSubroutineName(value, existingSubs),
          });
          if (rawSubName === undefined) return;

          const validationError = validateSubroutineName(rawSubName, existingSubs);
          if (validationError) {
            vscode.window.showErrorMessage(validationError);
            return;
          }

          const subName = rawSubName.trim();
          const indentUnit =
            targetEditor?.options.insertSpaces === false
              ? "\t"
              : " ".repeat(
                  typeof targetEditor?.options.tabSize === "number"
                    ? targetEditor.options.tabSize
                    : 4,
                );

          const edit = buildExtractSubroutineEdit(
            targetDoc,
            selection,
            subName,
            indentUnit,
          );
          const applied = await vscode.workspace.applyEdit(edit);
          if (!applied) {
            vscode.window.showErrorMessage(
              `Failed to extract subroutine '${subName}'.`,
            );
          }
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
              "Open a GeneXus object to use Auto-Fix.",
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
              "No errors or warnings found in this object.",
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
                vscode.window.showErrorMessage(`Auto-Fix error: ${e}`);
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
        prompt: `Enter value for '${placeholder}'`,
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
            detail: arg.description || `Select a value for '${arg.name}'`,
          }),
        );
        const selected = await vscode.window.showQuickPick(
          options,
          {
            placeHolder: arg.description || `Select a value for '${arg.name}'`,
          },
        );
        value = selected?.label;
      } else {
        value = await vscode.window.showInputBox({
          prompt: arg.description || `Enter value for '${arg.name}'`,
          placeHolder: arg.name,
          validateInput: arg.required
            ? (input: string) =>
                input.trim().length === 0
                  ? `Value for '${arg.name}' is required.`
                  : undefined
            : undefined,
        });
      }

      if (value === undefined) {
        return undefined;
      }

      if (arg.required && value.trim().length === 0) {
        return undefined;
      }

      if (value || arg.required) {
        args[arg.name] = value;
      }
    }

    return args;
  }

  /**
   * Re-hydrates open GeneXus editor(s) for the extracted source object from the KB
   * instead of invoking file save (which would overwrite the KB with the stale local
   * buffer). Mirrors GxRenameProvider.refreshAffectedEditors, including the dirty guard.
   */
  private async refreshExtractedEditors(
    objectName: string,
    activeDoc: vscode.TextDocument,
  ): Promise<void> {
    const normalizedName = objectName.toLowerCase();
    const docs = vscode.workspace.textDocuments.filter(
      (doc) =>
        GxUriParser.isGeneXusUri(doc.uri) &&
        GxUriParser.getObjectName(doc.uri).toLowerCase() === normalizedName,
    );

    if (
      GxUriParser.isGeneXusUri(activeDoc.uri) &&
      !docs.some((doc) => doc.uri.toString() === activeDoc.uri.toString())
    ) {
      docs.push(activeDoc);
    }

    let refreshErrorMessage: string | undefined;
    for (const doc of docs) {
      if (doc.isDirty) {
        vscode.window.showWarningMessage(
          `Nexus IDE: skipped refreshing '${doc.uri.fsPath}' after extraction — it has unsaved changes. Reload it manually to see the change.`,
        );
        continue;
      }

      let refreshed = true;
      if (doc.uri.scheme === "file" && this.shadowService) {
        const result: HydrationResult | boolean =
          await this.shadowService.hydrateOpenedFile(doc.uri, this.provider);
        if (typeof result === "boolean") {
          refreshed = result;
          if (!refreshed && !refreshErrorMessage) {
            refreshErrorMessage = `Failed to refresh '${doc.uri.fsPath}' after extraction.`;
          }
        } else {
          refreshed = result.status === "hydrated";
          if (!refreshed && !refreshErrorMessage) {
            refreshErrorMessage =
              result.errorMessage || `Failed to refresh '${doc.uri.fsPath}' after extraction.`;
          }
        }
      }

      if (refreshed) {
        this.provider.fireFileChange(doc.uri);
      }
    }

    if (refreshErrorMessage) {
      vscode.window.showErrorMessage(refreshErrorMessage);
    }
  }
}
