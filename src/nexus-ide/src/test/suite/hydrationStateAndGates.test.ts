import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  COMMAND_RESTART_BACKEND,
  COMMAND_RETRY_HYDRATION,
  COMMAND_SHOW_OUTPUT,
} from "../../constants";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxShadowService, HydrationResult } from "../../gxShadowService";
import { HydrationController } from "../../managers/HydrationController";
import { LanguageStatusManager } from "../../managers/LanguageStatusManager";
import { ShadowManager } from "../../managers/ShadowManager";
import { GxUriParser, MirrorIndexEntry } from "../../utils/GxUriParser";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  GxUriParser.configureShadowRoot(undefined);
  GxUriParser.clearMirrorIndex();
}

function createFakeLanguageStatusFactory(): {
  createLanguageStatusItem: typeof vscode.languages.createLanguageStatusItem;
} {
  const createLanguageStatusItem = ((
    id: string,
    selector: vscode.DocumentSelector,
  ): vscode.LanguageStatusItem => ({
    id,
    name: undefined,
    selector,
    text: "",
    detail: undefined,
    severity: vscode.LanguageStatusSeverity.Information,
    command: undefined,
    accessibilityInformation: undefined,
    busy: false,
    dispose: () => {},
  })) as typeof vscode.languages.createLanguageStatusItem;
  return { createLanguageStatusItem };
}

function makeFakeDocument(
  filePath: string,
  text: string,
  options?: { isDirty?: boolean },
): vscode.TextDocument {
  return {
    uri: vscode.Uri.file(filePath),
    isDirty: Boolean(options?.isDirty),
    getText: () => text,
  } as unknown as vscode.TextDocument;
}

suite("Hydration State Tracking, Progress UI, and Pre-Sync Safety Gates", () => {
  test("materializeFromCatalog, materializeWorkspaceWithProgress, and ensureMirrorPartFile mark new files unhydrated and persist hydrated state across restarts", async () => {
    const tempRoot = makeTempDir("nexus-ide-hydration-mat-");
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 10,
      });

      // 1. Catalog materialization marks newly created files as unhydrated
      const catalogProvider = {
        listObjects: async () => ({
          results: [
            { name: "Billing", type: "Module", path: "Billing", parentPath: "" },
            {
              name: "CalcInvoice",
              type: "Procedure",
              path: "Billing/CalcInvoice",
              parentPath: "Billing",
            },
          ],
          hasMore: false,
        }),
      } as unknown as GxFileSystemProvider;

      await shadowService.materializeWorkspaceWithProgress(catalogProvider);
      const calcPath = path.join(tempRoot, "Billing", "CalcInvoice.gx");
      assert.strictEqual(shadowService.getHydrationState(calcPath), "unhydrated");
      assert.strictEqual(shadowService.canSyncToKB(calcPath), false);

      // Verify persisted in .gx_index.json
      const indexRaw = JSON.parse(
        fs.readFileSync(path.join(tempRoot, ".gx_index.json"), "utf8"),
      ) as MirrorIndexEntry[];
      const calcEntry = indexRaw.find((entry) => entry.name === "CalcInvoice");
      assert.strictEqual(calcEntry?.hydrationState, "unhydrated");

      // 2. ensureMirrorPartFile marks newly created sibling part as unhydrated
      const rulesPath = shadowService.ensureMirrorPartFile(
        { type: "Procedure", name: "CalcInvoice" },
        "Rules",
      );
      assert.ok(rulesPath, "expected ensureMirrorPartFile to create Rules file");
      assert.strictEqual(shadowService.getHydrationState(rulesPath!), "unhydrated");
      await shadowService.flushMirrorIndex();

      // 3. Hydrate CalcInvoice -> transitions to hydrated and persists across restart
      const readProvider = {
        callMcpTool: async () => ({
          source: "Msg('real source')\n",
        }),
      } as unknown as GxFileSystemProvider;
      const hydrateRes = await shadowService.hydrateOpenedFile(
        vscode.Uri.file(calcPath),
        readProvider,
      );
      assert.strictEqual(hydrateRes.status, "hydrated");
      assert.strictEqual(hydrateRes.ok, true);
      assert.strictEqual(shadowService.getHydrationState(calcPath), "hydrated");
      await shadowService.flushMirrorIndex();

      // Simulate extension restart with a fresh GxShadowService instance
      GxUriParser.clearMirrorIndex();
      const restartedService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 10,
      });
      assert.strictEqual(restartedService.getHydrationState(calcPath), "hydrated");
      assert.strictEqual(restartedService.canSyncToKB(calcPath), true);
      assert.strictEqual(restartedService.getHydrationState(rulesPath!), "unhydrated");
      assert.strictEqual(restartedService.canSyncToKB(rulesPath!), false);

      // 4. Browse-walk materialization (without listObjects) marks new files unhydrated while preserving already-hydrated files
      const walkProvider = {
        browseObjects: async (parentPath: string) => {
          if (parentPath === "") {
            return [
              { name: "Billing", type: "Module", path: "Billing", parentPath: "" },
              { name: "WalkProc", type: "Procedure", path: "WalkProc", parentPath: "" },
            ];
          }
          if (parentPath === "Billing") {
            return [
              {
                name: "CalcInvoice",
                type: "Procedure",
                path: "Billing/CalcInvoice",
                parentPath: "Billing",
              },
            ];
          }
          return [];
        },
      } as unknown as GxFileSystemProvider;

      await restartedService.materializeWorkspaceWithProgress(walkProvider);
      const walkProcPath = path.join(tempRoot, "WalkProc.gx");
      assert.strictEqual(restartedService.getHydrationState(walkProcPath), "unhydrated");
      assert.strictEqual(
        restartedService.getHydrationState(calcPath),
        "hydrated",
        "already-hydrated file must stay hydrated across re-materialization",
      );
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("hydrateOpenedFile returns structured HydrationResult with formatted MCP errors, timeouts, and unreachable status", async () => {
    const tempRoot = makeTempDir("nexus-ide-hydration-err-");
    try {
      const filePath = path.join(tempRoot, "OrderProc.gx");
      fs.writeFileSync(filePath, "// GXMCP_PLACEHOLDER:Procedure:OrderProc:Source\n", "utf8");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify([
          {
            type: "Procedure",
            name: "OrderProc",
            part: "Source",
            path: "OrderProc.gx",
            hydrationState: "unhydrated",
          },
        ]),
        "utf8",
      );

      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 10,
      });

      // Track hydrating state while in-flight
      let stateDuringRead: string | undefined;
      const mcpErrorProvider = {
        callMcpTool: async () => {
          stateDuringRead = shadowService.getHydrationState(filePath);
          return {
            status: "error",
            target: "Procedure:OrderProc",
            error: {
              code: "ObjectLocked",
              message: "Object is locked in KB.",
              hint: "Close GeneXus IDE or release the lock.",
            },
          };
        },
      } as unknown as GxFileSystemProvider;

      const mcpErrResult = await shadowService.hydrateOpenedFile(
        vscode.Uri.file(filePath),
        mcpErrorProvider,
      );
      assert.strictEqual(stateDuringRead, "hydrating");
      assert.strictEqual(mcpErrResult.status, "failed");
      assert.strictEqual(mcpErrResult.ok, false);
      assert.strictEqual(mcpErrResult.errorCode, "ObjectLocked");
      assert.ok(mcpErrResult.errorMessage?.includes("Object is locked in KB."));
      assert.ok(mcpErrResult.errorMessage?.includes("Hint: Close GeneXus IDE or release the lock."));
      assert.strictEqual(shadowService.getHydrationState(filePath), "failed");

      // Timeout error
      const timeoutProvider = {
        callMcpTool: async () => {
          throw new Error("Timeout Gateway (90000ms) while reading Procedure:OrderProc");
        },
      } as unknown as GxFileSystemProvider;

      const timeoutResult = await shadowService.hydrateOpenedFile(
        vscode.Uri.file(filePath),
        timeoutProvider,
      );
      assert.strictEqual(timeoutResult.status, "failed");
      assert.strictEqual(timeoutResult.isTimeout, true);
      assert.ok(timeoutResult.errorMessage?.includes("Timeout Gateway"));

      // Connection refused error
      const unreachableProvider = {
        callMcpTool: async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:5000");
        },
      } as unknown as GxFileSystemProvider;

      const unreachableResult = await shadowService.hydrateOpenedFile(
        vscode.Uri.file(filePath),
        unreachableProvider,
      );
      assert.strictEqual(unreachableResult.status, "failed");
      assert.strictEqual(unreachableResult.isBackendUnreachable, true);
      assert.ok(unreachableResult.errorMessage?.includes("ECONNREFUSED"));
      await shadowService.flushMirrorIndex();
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("HydrationController shows progress UI, updates LanguageStatusManager, deduplicates failure notifications, and recovers on Retry", async () => {
    const tempRoot = makeTempDir("nexus-ide-hydration-ctrl-");
    try {
      const filePath = path.join(tempRoot, "SlowProc.gx");
      const placeholder = "// GXMCP_PLACEHOLDER:Procedure:SlowProc:Source\n";
      fs.writeFileSync(filePath, placeholder, "utf8");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify([
          {
            type: "Procedure",
            name: "SlowProc",
            part: "Source",
            path: "SlowProc.gx",
            hydrationState: "unhydrated",
          },
        ]),
        "utf8",
      );

      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 10,
      });

      const fakeFactory = createFakeLanguageStatusFactory();
      const languageStatusManager = new LanguageStatusManager(
        { subscriptions: [] } as unknown as vscode.ExtensionContext,
        undefined,
        {
          isWorkspaceTrusted: () => true,
          getConfiguredKbPath: () => "C:\\KBs\\SalesKB",
          createLanguageStatusItem: fakeFactory.createLanguageStatusItem,
        },
      );

      let interactiveCount = 0;
      let fireChangeCalls = 0;
      let shouldFail = true;
      let busyDuringRead = false;
      let statusTextDuringRead = "";

      const provider = {
        beginInteractiveHydration: () => {
          interactiveCount++;
        },
        endInteractiveHydration: () => {
          interactiveCount = Math.max(0, interactiveCount - 1);
        },
        fireFileChange: () => {
          fireChangeCalls++;
        },
        callMcpTool: async () => {
          busyDuringRead = languageStatusManager.kbContextStatusItem.busy;
          statusTextDuringRead = languageStatusManager.kbContextStatusItem.text;
          if (shouldFail) {
            return {
              status: "error",
              error: {
                code: "ReadTimeout",
                message: "KB worker timed out reading SlowProc.",
                hint: "Retry once the worker finishes.",
              },
            };
          }
          return { source: "Msg('hydrated successfully')\n" };
        },
      } as unknown as GxFileSystemProvider;

      const progressTitles: string[] = [];
      const shownErrors: Array<{ message: string; actions: string[] }> = [];
      const executedCommands: string[] = [];

      const doc = makeFakeDocument(filePath, placeholder);

      const controller = new HydrationController({
        provider,
        shadowService,
        languageStatusManager,
        withProgress: (async (
          options: vscode.ProgressOptions,
          task: (
            progress: vscode.Progress<{ message?: string; increment?: number }>,
            token: vscode.CancellationToken,
          ) => Thenable<unknown>,
        ) => {
          progressTitles.push(options.title ?? "");
          return task(
            { report: () => {} },
            { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) },
          );
        }) as typeof vscode.window.withProgress,
        showErrorMessage: (async (message: string, ...items: string[]) => {
          shownErrors.push({ message, actions: items });
          return undefined;
        }) as unknown as typeof vscode.window.showErrorMessage,
        executeCommand: (async (command: string) => {
          executedCommands.push(command);
          return undefined;
        }) as typeof vscode.commands.executeCommand,
        getActiveTextEditor: () => ({ document: doc }) as unknown as vscode.TextEditor,
        getTextDocuments: () => [doc],
      });

      try {
        // 1. First open fails -> shows progress, updates language status, notifies with Retry & Show Output
        const firstResult = await controller.hydrateMirrorDocument(doc);
        assert.strictEqual(firstResult, false);
        assert.strictEqual(interactiveCount, 0, "interactive hydration count must balance to 0");
        assert.strictEqual(busyDuringRead, true, "kbContextStatusItem must be busy while hydrating");
        assert.ok(statusTextDuringRead.includes("Loading SlowProc"));
        assert.strictEqual(progressTitles.length, 1);
        assert.ok(progressTitles[0].includes("Loading SlowProc"));
        assert.strictEqual(shownErrors.length, 1);
        assert.ok(shownErrors[0].message.includes("KB worker timed out reading SlowProc."));
        assert.deepStrictEqual(shownErrors[0].actions, ["Retry", "Show Output"]);
        assert.strictEqual(
          languageStatusManager.kbContextStatusItem.severity,
          vscode.LanguageStatusSeverity.Error,
        );
        assert.strictEqual(
          languageStatusManager.kbContextStatusItem.command?.command,
          COMMAND_RETRY_HYDRATION,
        );

        // 2. Tab switch back to the same failed doc deduplicates failure notification
        const tabSwitchResult = await controller.hydrateMirrorDocument(doc);
        assert.strictEqual(tabSwitchResult, false);
        assert.strictEqual(
          shownErrors.length,
          1,
          "repeated tab switches must not spam duplicate failure notifications",
        );

        // 3. Backend recovers and user clicks Retry (via retryHydration)
        shouldFail = false;
        const retryResult = await controller.retryHydration(doc.uri);
        assert.strictEqual(retryResult, true);
        assert.strictEqual(shadowService.getHydrationState(filePath), "hydrated");
        assert.strictEqual(fs.readFileSync(filePath, "utf8"), "Msg('hydrated successfully')\n");
        assert.strictEqual(fireChangeCalls, 1);
        assert.ok(executedCommands.includes("workbench.action.files.revert"));
        assert.strictEqual(languageStatusManager.kbContextStatusItem.busy, false);
        assert.strictEqual(
          languageStatusManager.kbContextStatusItem.severity,
          vscode.LanguageStatusSeverity.Information,
        );
      } finally {
        languageStatusManager.dispose();
        await shadowService.flushMirrorIndex();
      }
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("HydrationController offers Restart Backend when unreachable and handles dirty-buffer conflicts", async () => {
    const tempRoot = makeTempDir("nexus-ide-hydration-actions-");
    try {
      const filePath = path.join(tempRoot, "OfflineProc.gx");
      const placeholder = "// GXMCP_PLACEHOLDER:Procedure:OfflineProc:Source\n";
      fs.writeFileSync(filePath, placeholder, "utf8");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify([
          {
            type: "Procedure",
            name: "OfflineProc",
            part: "Source",
            path: "OfflineProc.gx",
            hydrationState: "unhydrated",
          },
        ]),
        "utf8",
      );

      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 10,
      });

      const shownErrors: Array<{ message: string; actions: string[] }> = [];
      const executedCommands: string[] = [];
      let errorActionToReturn: string | undefined = "Restart Backend";

      const provider = {
        beginInteractiveHydration: () => {},
        endInteractiveHydration: () => {},
        fireFileChange: () => {},
      } as unknown as GxFileSystemProvider;

      let stubResult: HydrationResult = {
        status: "failed",
        ok: false,
        objectName: "OfflineProc",
        part: "Source",
        errorMessage: "Failed to load Procedure:OfflineProc (Source): | connect ECONNREFUSED",
        isBackendUnreachable: true,
      };
      (shadowService as any).hydrateOpenedFile = async () => stubResult;

      const controller = new HydrationController({
        provider,
        shadowService,
        recoverBackend: async () => false,
        withProgress: (async (_opts: vscode.ProgressOptions, task: any) =>
          task({ report: () => {} }, {})) as typeof vscode.window.withProgress,
        showErrorMessage: (async (message: string, ...items: string[]) => {
          shownErrors.push({ message, actions: items });
          return errorActionToReturn;
        }) as unknown as typeof vscode.window.showErrorMessage,
        executeCommand: (async (command: string) => {
          executedCommands.push(command);
          return undefined;
        }) as typeof vscode.commands.executeCommand,
        getActiveTextEditor: () => undefined,
        getTextDocuments: () => [],
      });

      // 1. Unreachable backend -> offers Restart Backend and executes COMMAND_RESTART_BACKEND
      const cleanDoc = makeFakeDocument(filePath, placeholder, { isDirty: false });
      await controller.hydrateMirrorDocument(cleanDoc);
      assert.strictEqual(shownErrors.length, 1);
      assert.deepStrictEqual(shownErrors[0].actions, [
        "Retry",
        "Restart Backend",
        "Show Output",
      ]);
      assert.ok(executedCommands.includes(COMMAND_RESTART_BACKEND));

      // 2. Dirty-buffer conflict -> shows actionable notification with Retry and Show Output
      controller.clearFailureNotification(cleanDoc.uri);
      stubResult = {
        status: "hydrated",
        ok: true,
        objectName: "OfflineProc",
        part: "Source",
      };
      errorActionToReturn = "Show Output";
      const dirtyDoc = makeFakeDocument(filePath, placeholder, { isDirty: true });
      const dirtyResult = await controller.hydrateMirrorDocument(dirtyDoc);
      assert.strictEqual(dirtyResult, false);
      assert.strictEqual(shownErrors.length, 2);
      assert.ok(shownErrors[1].message.includes("unsaved changes"));
      assert.deepStrictEqual(shownErrors[1].actions, ["Retry", "Show Output"]);
      assert.ok(executedCommands.includes(COMMAND_SHOW_OUTPUT));
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("syncToKB blocks genexus_edit when placeholder prefix is deleted from unhydrated or failed file and offers Load from KB / Dismiss", async () => {
    const tempRoot = makeTempDir("nexus-ide-sync-gate-");
    try {
      const filePath = path.join(tempRoot, "ProtectedProc.gx");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify([
          {
            type: "Procedure",
            name: "ProtectedProc",
            part: "Source",
            path: "ProtectedProc.gx",
            hydrationState: "unhydrated",
          },
        ]),
        "utf8",
      );
      // User deleted // GXMCP_PLACEHOLDER: line and typed arbitrary code before saving
      fs.writeFileSync(filePath, "// accidental edit on unhydrated file\n", "utf8");

      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 10,
      });

      let gatewayEditCalls = 0;
      (shadowService as any)._gateway = {
        callMcpTool: async () => {
          gatewayEditCalls++;
          return { status: "ok" };
        },
      };

      const warnings: Array<{ message: string; actions: string[] }> = [];
      const executedCommands: Array<{ command: string; args: unknown[] }> = [];
      let warningChoice: string | undefined = "Dismiss";

      const origShowWarning = vscode.window.showWarningMessage;
      const origExecuteCommand = vscode.commands.executeCommand;
      (vscode.window as any).showWarningMessage = async (
        message: string,
        ...actions: string[]
      ) => {
        warnings.push({ message, actions });
        return warningChoice;
      };
      (vscode.commands as any).executeCommand = async (command: string, ...args: unknown[]) => {
        executedCommands.push({ command, args });
        return undefined;
      };

      try {
        // 1. Unhydrated file with deleted placeholder + Dismiss -> blocks genexus_edit
        const dismissStatus = await shadowService.syncToKB(filePath);
        assert.strictEqual(dismissStatus, "blocked");
        assert.strictEqual(gatewayEditCalls, 0, "genexus_edit must NOT be called for unhydrated file");
        assert.strictEqual(warnings.length, 1);
        assert.deepStrictEqual(warnings[0].actions, ["Load from KB", "Dismiss"]);
        assert.strictEqual(executedCommands.length, 0);

        // 2. Failed file + Load from KB -> blocks genexus_edit and triggers COMMAND_RETRY_HYDRATION
        shadowService.setHydrationState(filePath, "failed", { persist: true });
        warningChoice = "Load from KB";
        const loadStatus = await shadowService.syncToKB(filePath);
        assert.strictEqual(loadStatus, "blocked");
        assert.strictEqual(gatewayEditCalls, 0, "genexus_edit must NOT be called for failed file");
        assert.strictEqual(warnings.length, 2);
        assert.strictEqual(executedCommands.length, 1);
        assert.strictEqual(executedCommands[0].command, COMMAND_RETRY_HYDRATION);
        assert.strictEqual(
          (executedCommands[0].args[0] as vscode.Uri).fsPath,
          vscode.Uri.file(filePath).fsPath,
        );

        // 3. Once hydrated (persisted across restart), saving runs genexus_edit normally
        shadowService.setHydrationState(filePath, "hydrated", { persist: true });
        await shadowService.flushMirrorIndex();

        GxUriParser.clearMirrorIndex();
        const restartedService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
          indexFlushDebounceMs: 10,
        });
        let restartedEditCalls = 0;
        (restartedService as any)._gateway = {
          callMcpTool: async () => {
            restartedEditCalls++;
            return { status: "ok" };
          },
        };

        const syncedStatus = await restartedService.syncToKB(filePath);
        assert.strictEqual(syncedStatus, "synced");
        assert.strictEqual(
          restartedEditCalls,
          1,
          "hydrated file must sync to KB normally across restarts",
        );
      } finally {
        (vscode.window as any).showWarningMessage = origShowWarning;
        (vscode.commands as any).executeCommand = origExecuteCommand;
      }
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("syncToKB warns once per confirmed saved content while hydrating and never suppresses unreadable saves", async () => {
    const tempRoot = makeTempDir("nexus-ide-sync-hydrating-");
    try {
      const filePath = path.join(tempRoot, "LoadingProc.gx");
      fs.writeFileSync(filePath, "line one\n", "utf8");
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 10,
      });

      let gatewayEditCalls = 0;
      (shadowService as any)._gateway = {
        callMcpTool: async () => {
          gatewayEditCalls++;
          return { status: "ok" };
        },
      };

      const warnings: string[] = [];
      const origShowWarning = vscode.window.showWarningMessage;
      (vscode.window as any).showWarningMessage = async (message: string) => {
        warnings.push(message);
        return undefined;
      };

      try {
        shadowService.setHydrationState(filePath, "hydrating");
        assert.strictEqual(await shadowService.syncToKB(filePath), "blocked");
        assert.strictEqual(await shadowService.syncToKB(filePath), "blocked");
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes("a successful reload can overwrite"));

        fs.writeFileSync(filePath, "line two\n", "utf8");
        assert.strictEqual(await shadowService.syncToKB(filePath), "blocked");
        assert.strictEqual(warnings.length, 2);

        fs.rmSync(filePath);
        assert.strictEqual(await shadowService.syncToKB(filePath), "blocked");
        assert.strictEqual(await shadowService.syncToKB(filePath), "blocked");
        assert.strictEqual(warnings.length, 4);
        assert.strictEqual(gatewayEditCalls, 0, "genexus_edit must NOT be called while hydrating");
      } finally {
        (vscode.window as any).showWarningMessage = origShowWarning;
      }
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("ShadowManager skips diagnostic refresh when syncToKB is blocked", async () => {
    const tempRoot = makeTempDir("nexus-ide-shadow-mgr-");
    try {
      const filePath = path.join(tempRoot, "BlockedProc.gx");
      fs.writeFileSync(filePath, "// edited stub\n", "utf8");

      let changeHandler: ((uri: vscode.Uri) => Promise<void>) | undefined;
      const origCreateWatcher = vscode.workspace.createFileSystemWatcher;
      (vscode.workspace as any).createFileSystemWatcher = () => ({
        onDidChange: (cb: (uri: vscode.Uri) => Promise<void>) => {
          changeHandler = cb;
          return { dispose: () => {} };
        },
        onDidCreate: () => ({ dispose: () => {} }),
        dispose: () => {},
      });

      let refreshCalls = 0;
      const fakeShadowService = {
        shadowRoot: tempRoot,
        shouldIgnore: () => false,
        syncToKB: async () => "blocked" as const,
      } as unknown as GxShadowService;
      const fakeDiagnosticProvider = {
        refreshAll: async () => {
          refreshCalls++;
        },
      } as any;

      const manager = new ShadowManager(
        { subscriptions: [] } as unknown as vscode.ExtensionContext,
        {} as GxFileSystemProvider,
        fakeShadowService,
        fakeDiagnosticProvider,
      );

      try {
        manager.register();
        assert.ok(changeHandler, "expected ShadowManager to register onDidChange handler");
        await changeHandler!(vscode.Uri.file(filePath));
        assert.strictEqual(
          refreshCalls,
          0,
          "diagnostic refresh must be skipped when syncToKB is blocked",
        );
      } finally {
        manager.dispose();
        (vscode.workspace as any).createFileSystemWatcher = origCreateWatcher;
      }
    } finally {
      cleanupTempDir(tempRoot);
    }
  });
});
