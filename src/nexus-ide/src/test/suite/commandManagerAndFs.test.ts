import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { STATE_KEY_MCP_DISCOVERY } from "../../constants";
import { GxFileSystemProvider, runBoundedTypedQueries } from "../../gxFileSystem";
import { GxMcpToolError } from "../../utils/McpErrorFormatter";
import { rebuildSearchIndex } from "../../extension";
import { GxShadowService } from "../../gxShadowService";
import { CommandManager } from "../../managers/CommandManager";
import { KbIndexingOptions } from "../../managers/KbIndexingController";
import { GxReferenceProvider } from "../../referenceProvider";
import { GxPartMapper } from "../../utils/GxPartMapper";
import { GxUriParser } from "../../utils/GxUriParser";

interface FakeOutputChannel extends vscode.OutputChannel {
  lines: string[];
  cleared: number;
  shown: number;
}

function createFakeOutputChannel(name: string): FakeOutputChannel {
  const lines: string[] = [];
  const channel: FakeOutputChannel = {
    name,
    lines,
    cleared: 0,
    shown: 0,
    append(value: string) {
      lines.push(value);
    },
    appendLine(value: string) {
      lines.push(value);
    },
    replace(value: string) {
      lines.length = 0;
      lines.push(value);
    },
    clear() {
      channel.cleared += 1;
      lines.length = 0;
    },
    show() {
      channel.shown += 1;
    },
    hide() {},
    dispose() {},
  };
  return channel;
}

interface CommandHarness {
  commands: Map<string, (...args: any[]) => any>;
  subscriptions: vscode.Disposable[];
  fsProvider: GxFileSystemProvider;
  diagnosticProvider: {
    refreshAll: () => Promise<void>;
    lintObject: (objName: string, targetUri?: vscode.Uri) => Promise<number>;
  };
  referenceProvider: GxReferenceProvider;
  getTreeRefreshes: () => number;
  infoMessages: string[];
  warnMessages: string[];
  errorMessages: string[];
  executedCommands: Array<{ command: string; args: any[] }>;
  createdChannels: FakeOutputChannel[];
  progressOptions: vscode.ProgressOptions[];
  progressReports: Array<{ message?: string; increment?: number }>;
  treeRefreshes: number;
  restore: () => void;
}

function createCommandHarness(options?: {
  activeTextEditor?: vscode.TextEditor;
  visibleTextEditors?: vscode.TextEditor[];
  inputBoxResult?: string;
  cancellationToken?: vscode.CancellationToken;
  kbIndexingOptions?: Partial<KbIndexingOptions>;
  inputBoxResults?: Array<string | undefined>;
  quickPickResult?: any;
  quickPickSelector?: (items: any[], opts?: vscode.QuickPickOptions) => any;
  shadowService?: GxShadowService;
}): CommandHarness {
  const commands = new Map<string, (...args: any[]) => any>();
  const subscriptions: vscode.Disposable[] = [];
  const infoMessages: string[] = [];
  const warnMessages: string[] = [];
  const errorMessages: string[] = [];
  const executedCommands: Array<{ command: string; args: any[] }> = [];
  const createdChannels: FakeOutputChannel[] = [];
  const progressOptions: vscode.ProgressOptions[] = [];
  const progressReports: Array<{ message?: string; increment?: number }> = [];
  let treeRefreshes = 0;

  const origRegisterCommand = vscode.commands.registerCommand;
  const origExecuteCommand = vscode.commands.executeCommand;
  const origCreateOutputChannel = vscode.window.createOutputChannel;
  const origWithProgress = vscode.window.withProgress;
  const origShowInfo = vscode.window.showInformationMessage;
  const origShowWarn = vscode.window.showWarningMessage;
  const origShowError = vscode.window.showErrorMessage;
  const origShowInputBox = vscode.window.showInputBox;
  const origShowQuickPick = vscode.window.showQuickPick;
  const origActiveEditorDesc = Object.getOwnPropertyDescriptor(
    vscode.window,
    "activeTextEditor",
  );
  const origVisibleEditorsDesc = Object.getOwnPropertyDescriptor(
    vscode.window,
    "visibleTextEditors",
  );

  (vscode.commands as any).registerCommand = (
    id: string,
    callback: (...args: any[]) => any,
  ) => {
    commands.set(id, callback);
    return { dispose: () => {} };
  };

  (vscode.commands as any).executeCommand = async (
    command: string,
    ...args: any[]
  ) => {
    executedCommands.push({ command, args });
    return undefined;
  };

  (vscode.window as any).createOutputChannel = (name: string) => {
    const channel = createFakeOutputChannel(name);
    createdChannels.push(channel);
    return channel;
  };

  (vscode.window as any).withProgress = async (
    opts: vscode.ProgressOptions,
    task: (progress: any, token: any) => Promise<any>,
  ) => {
    progressOptions.push(opts);
    const token = options?.cancellationToken ?? {
      isCancellationRequested: false,
      onCancellationRequested: () => ({ dispose: () => {} }),
    };
    return task(
      {
        report: (value: { message?: string; increment?: number }) => {
          progressReports.push(value);
        },
      },
      token,
    );
  };

  (vscode.window as any).showInformationMessage = async (msg: string) => {
    infoMessages.push(msg);
    return undefined;
  };
  (vscode.window as any).showWarningMessage = async (msg: string) => {
    warnMessages.push(msg);
    return undefined;
  };
  (vscode.window as any).showErrorMessage = async (msg: string) => {
    errorMessages.push(msg);
    return undefined;
  };
  let inputBoxIdx = 0;
  (vscode.window as any).showInputBox = async () => {
    if (options?.inputBoxResults) {
      return options.inputBoxResults[inputBoxIdx++];
    }
    return options?.inputBoxResult;
  };
  (vscode.window as any).showQuickPick = async (
    items: any[],
    opts?: vscode.QuickPickOptions,
  ) => {
    if (options?.quickPickSelector) {
      return options.quickPickSelector(items, opts);
    }
    return options?.quickPickResult;
  };

  if (options && "activeTextEditor" in options) {
    Object.defineProperty(vscode.window, "activeTextEditor", {
      configurable: true,
      get: () => options.activeTextEditor,
    });
  }
  if (options && "visibleTextEditors" in options) {
    Object.defineProperty(vscode.window, "visibleTextEditors", {
      configurable: true,
      get: () => options.visibleTextEditors ?? [],
    });
  }

  const fsProvider = new GxFileSystemProvider();
  const referenceProvider = new GxReferenceProvider(fsProvider);
  const diagnosticProvider = {
    refreshAll: async () => {},
    lintObject: async () => 0,
  };
  const fakeContext = {
    subscriptions,
    extensionPath: "",
    extensionUri: vscode.Uri.file("/"),
    globalState: { get: () => undefined, update: async () => {} },
  } as unknown as vscode.ExtensionContext;

  const manager = new CommandManager(
    fakeContext,
    fsProvider,
    {
      refresh: () => {
        treeRefreshes += 1;
      },
    } as any,
    diagnosticProvider as any,
    { setStatusBarMessage: () => {}, updateActiveContext: () => {} } as any,
    {} as any,
    undefined,
    referenceProvider,
    undefined,
    options?.shadowService,
    options?.kbIndexingOptions,
  );
  manager.register();

  return {
    commands,
    subscriptions,
    fsProvider,
    diagnosticProvider,
    referenceProvider,
    getTreeRefreshes: () => treeRefreshes,
    infoMessages,
    warnMessages,
    errorMessages,
    executedCommands,
    createdChannels,
    progressOptions,
    progressReports,
    get treeRefreshes() {
      return treeRefreshes;
    },
    restore: () => {
      (vscode.commands as any).registerCommand = origRegisterCommand;
      (vscode.commands as any).executeCommand = origExecuteCommand;
      (vscode.window as any).createOutputChannel = origCreateOutputChannel;
      (vscode.window as any).withProgress = origWithProgress;
      (vscode.window as any).showInformationMessage = origShowInfo;
      (vscode.window as any).showWarningMessage = origShowWarn;
      (vscode.window as any).showErrorMessage = origShowError;
      (vscode.window as any).showInputBox = origShowInputBox;
      (vscode.window as any).showQuickPick = origShowQuickPick;
      if (origActiveEditorDesc) {
        Object.defineProperty(
          vscode.window,
          "activeTextEditor",
          origActiveEditorDesc,
        );
      }
      if (origVisibleEditorsDesc) {
        Object.defineProperty(
          vscode.window,
          "visibleTextEditors",
          origVisibleEditorsDesc,
        );
      }
    },
  };
}

suite("GxFileSystemProvider.readFile - active MCP migration & cache hygiene", () => {
  test("prefetches multiple parts via genexus_read with parts[] and caches returned parts", async () => {
    const provider = new GxFileSystemProvider();
    const calls: Array<{ name: string; args: any }> = [];
    (provider as any).callMcpTool = async (name: string, args: any) => {
      calls.push({ name, args });
      return {
        name: "MyProc",
        type: "Procedure",
        parts: {
          Source: "msg('hello')",
          Rules: "parm(in:&a);",
        },
      };
    };

    const uri = vscode.Uri.parse("gxkb18:/Procedure/MyProc.gx");
    const sourceBytes = await provider.readFile(uri);
    assert.strictEqual(Buffer.from(sourceBytes).toString("utf8"), "msg('hello')");
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].name, "genexus_read");
    assert.strictEqual(calls[0].args.name, "Procedure:MyProc");
    assert.ok(Array.isArray(calls[0].args.parts));
    assert.ok(calls[0].args.parts.includes("Source"));
    assert.ok(calls[0].args.parts.includes("Rules"));

    // Prefetched parts should be populated in partsCache without another MCP call
    const cachedParts = (provider as any)._cache.partsCache.get(uri.toString());
    assert.ok(cachedParts, "expected partsCache entry for URI");
    assert.strictEqual(
      Buffer.from(cachedParts.get("Rules")).toString("utf8"),
      "parm(in:&a);",
    );
    const secondSourceRead = await provider.readFile(uri);
    assert.strictEqual(
      Buffer.from(secondSourceRead).toString("utf8"),
      "msg('hello')",
    );
    assert.strictEqual(calls.length, 1);
  });

  test("falls back to single-part genexus_read when multi-part prefetch throws", async () => {
    const provider = new GxFileSystemProvider();
    const calls: Array<{ name: string; args: any }> = [];
    (provider as any).callMcpTool = async (name: string, args: any) => {
      calls.push({ name, args });
      if (Array.isArray(args?.parts)) {
        throw new Error("Prefetch unsupported");
      }
      return { source: "FallbackSource()" };
    };

    const uri = vscode.Uri.parse("gxkb18:/Procedure/FallbackProc.gx");
    const bytes = await provider.readFile(uri);
    assert.strictEqual(Buffer.from(bytes).toString("utf8"), "FallbackSource()");
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0].name, "genexus_read");
    assert.ok(Array.isArray(calls[0].args.parts));
    assert.strictEqual(calls[1].name, "genexus_read");
    assert.strictEqual(calls[1].args.part, "Source");
  });

  test("does NOT cache error comments in contentCache or readCache on failure", async () => {
    const provider = new GxFileSystemProvider();
    let shouldFail = true;
    (provider as any).callMcpTool = async (_name: string, args: any) => {
      if (shouldFail) {
        if (Array.isArray(args?.parts)) {
          throw new Error("Prefetch boom");
        }
        return { error: "Temporary gateway error" };
      }
      return { source: "RecoveredSource()" };
    };

    const uri = vscode.Uri.parse("gxkb18:/Procedure/RetryProc.gx");
    const first = await provider.readFile(uri);
    assert.ok(
      Buffer.from(first).toString("utf8").startsWith("// Error reading part:"),
    );

    const cache = (provider as any)._cache;
    assert.strictEqual(cache.contentCache.has(uri.toString()), false);
    assert.strictEqual(
      cache.readCache.has(cache.getCacheKey(uri, "Source")),
      false,
    );

    // Retry should succeed and now return real source
    shouldFail = false;
    const second = await provider.readFile(uri);
    assert.strictEqual(Buffer.from(second).toString("utf8"), "RecoveredSource()");
    assert.strictEqual(cache.contentCache.has(uri.toString()), true);
  });

  test("does NOT cache error comments when single-part read throws", async () => {
    const provider = new GxFileSystemProvider();
    let shouldThrow = true;
    (provider as any).callMcpTool = async () => {
      if (shouldThrow) {
        throw new Error("Network disconnected");
      }
      return { source: "BackOnline()" };
    };

    const uri = vscode.Uri.parse("gxkb18:/Procedure/ThrowProc.gx");
    const first = await provider.readFile(uri);
    assert.ok(
      Buffer.from(first).toString("utf8").includes("Network disconnected"),
    );

    const cache = (provider as any)._cache;
    assert.strictEqual(cache.contentCache.has(uri.toString()), false);
    assert.strictEqual(
      cache.readCache.has(cache.getCacheKey(uri, "Source")),
      false,
    );

    shouldThrow = false;
    const second = await provider.readFile(uri);
    assert.strictEqual(Buffer.from(second).toString("utf8"), "BackOnline()");
  });
});

suite("CommandManager - migrated tools, references, error handling, and channel reuse", () => {
  test("nexus-ide.getSQL invokes genexus_db(action=sql_ddl), unwraps canonical McpResponse.Ok envelope, renders ddl/dbms/source, and reuses GeneXus SQL channel", async () => {
    const harness = createCommandHarness();
    try {
      const mcpCalls: Array<{ name: string; args: any }> = [];
      (harness.fsProvider as any).callMcpTool = async (name: string, args: any) => {
        mcpCalls.push({ name, args });
        return {
          status: "ok",
          code: "TableDDL",
          result: {
            ddl: "CREATE TABLE Customer (CustomerId NUMBER);",
            dbms: "Oracle",
            source: "Native (reorg.sql)",
          },
        };
      };

      const handler = harness.commands.get("nexus-ide.getSQL")!;
      await handler({ gxName: "Customer" });
      await handler({ gxName: "Customer" });

      assert.strictEqual(mcpCalls.length, 2);
      assert.strictEqual(mcpCalls[0].name, "genexus_db");
      assert.deepStrictEqual(mcpCalls[0].args, {
        action: "sql_ddl",
        name: "Customer",
      });

      const sqlChannels = harness.createdChannels.filter(
        (c) => c.name === "GeneXus SQL",
      );
      assert.strictEqual(sqlChannels.length, 1, "GeneXus SQL channel must be reused");
      assert.ok(harness.subscriptions.includes(sqlChannels[0]));

      const joined = sqlChannels[0].lines.join("\n");
      assert.ok(joined.includes("CREATE TABLE Customer"));
      assert.ok(joined.includes("Oracle"));
      assert.ok(joined.includes("Native (reorg.sql)"));
      assert.strictEqual(harness.infoMessages.length, 2);
      assert.strictEqual(harness.errorMessages.length, 0);
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.getSQL surfaces canonical McpResponse.Err message and handles missing or truncated ddl", async () => {
    const harness = createCommandHarness();
    try {
      let response: unknown = {
        status: "error",
        error: {
          code: "TableDDLFailed",
          message: "Table Customer not found in KB.",
        },
      };
      (harness.fsProvider as any).callMcpTool = async () => response;

      const handler = harness.commands.get("nexus-ide.getSQL")!;
      await handler({ gxName: "Customer" });

      assert.strictEqual(harness.infoMessages.length, 0);
      assert.strictEqual(harness.errorMessages.length, 1);
      assert.ok(
        harness.errorMessages[0].includes("Table Customer not found in KB."),
        `expected Worker error message, got: ${harness.errorMessages[0]}`,
      );

      response = {
        status: "ok",
        code: "TableDDL",
        isTruncated: true,
        result: {
          ddl: "CREATE TABLE Customer (CustomerId NUMBER);",
          dbms: "Oracle",
          source: "Native (reorg.sql)",
        },
      };
      await handler({ gxName: "Customer" });

      assert.strictEqual(harness.infoMessages.length, 0);
      assert.strictEqual(harness.errorMessages.length, 2);
      assert.ok(
        harness.errorMessages[1].includes("Unable to extract SQL."),
        `expected fallback error for truncated payload, got: ${harness.errorMessages[1]}`,
      );
    } finally {
      harness.restore();
    }
  });

  test("gx.showReferences resolves real vscode.Location[] via GxReferenceProvider", async () => {
    const activeUri = vscode.Uri.parse("gxkb18:/Transaction/Customer.trn.gx");
    const harness = createCommandHarness({
      activeTextEditor: {
        document: { uri: activeUri },
      } as unknown as vscode.TextEditor,
    });
    try {
      (harness.fsProvider as any).queryObjects = async () => ({
        results: [{ type: "Procedure", name: "PrintCustomer" }],
      });
      (harness.fsProvider as any).callMcpTool = async (_name: string, args: any) => ({
        results: (args.targets as string[]).map((target) => ({
          object: target,
          source: "For Each Customer\n  msg(CustomerName)\nEndFor",
        })),
      });

      const handler = harness.commands.get("gx.showReferences")!;
      await handler("Customer");

      const showRefCall = harness.executedCommands.find(
        (c) => c.command === "editor.action.showReferences",
      );
      assert.ok(showRefCall, "expected editor.action.showReferences to be executed");
      const locations = showRefCall!.args[2] as vscode.Location[];
      assert.ok(Array.isArray(locations) && locations.length === 1);
      assert.ok(locations[0].uri.toString().includes("PrintCustomer"));
      assert.strictEqual(locations[0].range.start.line, 0);
    } finally {
      harness.restore();
    }
  });

  test("gx.showReferences supports explicit targetUri, anchorPosition, and precomputed locations without activeTextEditor or MCP queries", async () => {
    const targetUri = vscode.Uri.parse("gxkb18:/Procedure/OrderProc.gx");
    const otherActiveUri = vscode.Uri.parse("gxkb18:/WebPanel/OtherPanel.gx");
    const anchorPos = new vscode.Position(12, 5);
    const precomputed = [
      new vscode.Location(targetUri, new vscode.Range(2, 4, 2, 17)),
      new vscode.Location(targetUri, new vscode.Range(8, 4, 8, 17)),
    ];

    const harness = createCommandHarness({
      activeTextEditor: {
        document: { uri: otherActiveUri },
      } as unknown as vscode.TextEditor,
    });
    try {
      let queryObjectsCalled = false;
      (harness.fsProvider as any).queryObjects = async () => {
        queryObjectsCalled = true;
        return { results: [] };
      };

      const handler = harness.commands.get("gx.showReferences")!;
      await handler("ValidateOrder", targetUri, anchorPos, precomputed);

      assert.strictEqual(
        queryObjectsCalled,
        false,
        "precomputed subroutine locations must not trigger queryObjects",
      );
      const showRefCall = harness.executedCommands.find(
        (c) => c.command === "editor.action.showReferences",
      );
      assert.ok(showRefCall, "expected editor.action.showReferences to be executed");
      assert.strictEqual((showRefCall!.args[0] as vscode.Uri).toString(), targetUri.toString());
      assert.strictEqual((showRefCall!.args[1] as vscode.Position).line, 12);
      assert.strictEqual((showRefCall!.args[1] as vscode.Position).character, 5);
      assert.deepStrictEqual(showRefCall!.args[2], precomputed);
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.rebuildAll delegates to vscode.tasks.executeTask with rebuild definition", async () => {
    const harness = createCommandHarness();
    const origExecuteTask = vscode.tasks.executeTask;
    const executedTasks: vscode.Task[] = [];
    (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
      executedTasks.push(task);
      return { task, terminate: () => {} };
    };
    try {
      const handler = harness.commands.get("nexus-ide.rebuildAll")!;
      await handler();

      assert.strictEqual(executedTasks.length, 1);
      assert.strictEqual(executedTasks[0].definition.type, "genexus");
      assert.strictEqual(executedTasks[0].definition.action, "rebuild");
      assert.strictEqual(executedTasks[0].name, "Rebuild All");
      assert.strictEqual(executedTasks[0].group, vscode.TaskGroup.Rebuild);
      assert.deepStrictEqual(executedTasks[0].problemMatchers, []);
      assert.ok(executedTasks[0].execution instanceof vscode.CustomExecution);
    } finally {
      (vscode.tasks as any).executeTask = origExecuteTask;
      harness.restore();
    }
  });

  test("nexus-ide.runTest warns when no GeneXus object is active, catches rejections, and reuses GeneXus Test channel", async () => {
    const harness = createCommandHarness({
      activeTextEditor: undefined,
      visibleTextEditors: [],
    });
    try {
      const origGetActive = GxUriParser.getActiveGxUri;
      GxUriParser.getActiveGxUri = () => null;
      try {
        const handler = harness.commands.get("nexus-ide.runTest")!;
        await handler();
        assert.strictEqual(harness.warnMessages.length, 1);
        assert.strictEqual(harness.createdChannels.length, 0);

        (harness.fsProvider as any).callMcpTool = async () => {
          throw new Error("Gateway crashed");
        };
        await handler({ gxName: "MyUnitTest" });
        assert.strictEqual(harness.errorMessages.length, 1);
        assert.ok(harness.errorMessages[0].includes("Gateway crashed"));

        (harness.fsProvider as any).callMcpTool = async () => ({
          status: "Success",
          output: "All assertions passed",
        });
        await handler({ gxName: "MyUnitTest" });
        assert.strictEqual(harness.infoMessages.length, 1);

        const testChannels = harness.createdChannels.filter(
          (c) => c.name === "GeneXus Test",
        );
        assert.strictEqual(testChannels.length, 1, "GeneXus Test channel must be reused");
        assert.ok(harness.subscriptions.includes(testChannels[0]));
      } finally {
        GxUriParser.getActiveGxUri = origGetActive;
      }
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.runLinter lints the selected or active object directly, reports issue count on success, and surfaces errors", async () => {
    const harness = createCommandHarness({
      activeTextEditor: undefined,
      visibleTextEditors: [],
    });
    try {
      const origGetActive = GxUriParser.getActiveGxUri;
      GxUriParser.getActiveGxUri = () => null;
      try {
        const handler = harness.commands.get("nexus-ide.runLinter")!;

        // No active or selected object -> warning
        await handler();
        assert.strictEqual(harness.warnMessages.length, 1);

        // Selected tree item -> passes gxName and resourceUri to lintObject and shows issue count
        const lintCalls: Array<{ objName: string; targetUri?: vscode.Uri }> = [];
        harness.diagnosticProvider.lintObject = async (
          objName: string,
          targetUri?: vscode.Uri,
        ) => {
          lintCalls.push({ objName, targetUri });
          return 2;
        };
        const selectedUri = vscode.Uri.parse("gxkb18:/Procedure/MyProc.gx");
        await handler({ gxName: "MyProc", resourceUri: selectedUri });
        assert.strictEqual(lintCalls.length, 1);
        assert.strictEqual(lintCalls[0].objName, "MyProc");
        assert.strictEqual(lintCalls[0].targetUri?.toString(), selectedUri.toString());
        assert.strictEqual(harness.infoMessages.length, 1);
        assert.ok(harness.infoMessages[0].includes("MyProc"));
        assert.ok(harness.infoMessages[0].includes("2 issues"));
        assert.strictEqual(harness.errorMessages.length, 0);

        // Active editor fallback with 0 issues
        const activeUri = vscode.Uri.parse("gxkb18:/Procedure/ActiveProc.gx");
        GxUriParser.getActiveGxUri = () => activeUri;
        harness.diagnosticProvider.lintObject = async (
          objName: string,
          targetUri?: vscode.Uri,
        ) => {
          lintCalls.push({ objName, targetUri });
          return 0;
        };
        await handler();
        assert.strictEqual(lintCalls.length, 2);
        assert.strictEqual(lintCalls[1].objName, "ActiveProc");
        assert.strictEqual(lintCalls[1].targetUri?.toString(), activeUri.toString());
        assert.strictEqual(harness.infoMessages.length, 2);
        assert.ok(harness.infoMessages[1].includes("ActiveProc"));
        assert.ok(harness.infoMessages[1].includes("no issues"));

        // Backend error -> surfaces formatted error toast and does not emit completion toast
        const infoCountBeforeError = harness.infoMessages.length;
        harness.diagnosticProvider.lintObject = async () => {
          throw new GxMcpToolError({
            status: "error",
            code: "ObjectNotFound",
            message: "Object not found.",
            hint: "Verify the object name with genexus_query.",
            target: "MissingProc",
          });
        };
        await handler({ gxName: "MissingProc" });
        assert.strictEqual(harness.infoMessages.length, infoCountBeforeError);
        assert.strictEqual(harness.errorMessages.length, 1);
        assert.ok(harness.errorMessages[0].includes("Performance Linter failed for MissingProc"));
        assert.ok(harness.errorMessages[0].includes("Object not found."));
        assert.ok(harness.errorMessages[0].includes("Verify the object name"));
      } finally {
        GxUriParser.getActiveGxUri = origGetActive;
      }
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.extractProcedure reads selection from the GeneXus editor owning activeDoc and catches MCP errors", async () => {
    const unrelatedEditor = {
      document: {
        uri: vscode.Uri.parse("untitled:Notes.txt"),
        getText: () => "UNRELATED",
      },
      selection: new vscode.Selection(0, 0, 0, 9),
    } as unknown as vscode.TextEditor;

    const gxSelection = new vscode.Selection(1, 0, 1, 14);
    const gxEditor = {
      document: {
        uri: vscode.Uri.parse("gxkb18:/Procedure/InvoiceCalc.gx"),
        getText: (sel: vscode.Selection) =>
          sel === gxSelection ? "&Total = &Qty * &Price" : "WRONG_SELECTION",
      },
      selection: gxSelection,
    } as unknown as vscode.TextEditor;

    const harness = createCommandHarness({
      activeTextEditor: unrelatedEditor,
      visibleTextEditors: [unrelatedEditor, gxEditor],
      inputBoxResult: "CalculateTotal",
    });
    try {
      const refactorCalls: any[] = [];
      (harness.fsProvider as any).callMcpTool = async (name: string, args: any) => {
        refactorCalls.push({ name, args });
        throw new Error("Refactor failed");
      };

      const handler = harness.commands.get("nexus-ide.extractProcedure")!;
      await handler();

      assert.strictEqual(refactorCalls.length, 1);
      assert.strictEqual(refactorCalls[0].name, "genexus_refactor");
      assert.strictEqual(refactorCalls[0].args.objectName, "InvoiceCalc");
      assert.strictEqual(refactorCalls[0].args.code, "&Total = &Qty * &Price");
      assert.strictEqual(refactorCalls[0].args.procedureName, "CalculateTotal");
      assert.strictEqual(harness.errorMessages.length, 1);
      assert.ok(harness.errorMessages[0].includes("Refactor failed"));
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.buildObject delegates to vscode.tasks.executeTask with target and warns when no object is selected", async () => {
    const harness = createCommandHarness({
      activeTextEditor: undefined,
      visibleTextEditors: [],
    });
    const origExecuteTask = vscode.tasks.executeTask;
    const origGetActive = GxUriParser.getActiveGxUri;
    const executedTasks: vscode.Task[] = [];
    (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
      executedTasks.push(task);
      return { task, terminate: () => {} };
    };
    GxUriParser.getActiveGxUri = () => null;
    try {
      const handler = harness.commands.get("nexus-ide.buildObject")!;
      await handler();
      assert.strictEqual(executedTasks.length, 0);
      assert.deepStrictEqual(harness.errorMessages, ["Select an object to build."]);

      await handler({ gxName: "MyProc" });
      assert.strictEqual(executedTasks.length, 1);
      assert.strictEqual(executedTasks[0].definition.type, "genexus");
      assert.strictEqual(executedTasks[0].definition.action, "build");
      assert.strictEqual(executedTasks[0].definition.target, "MyProc");
      assert.strictEqual(executedTasks[0].name, "Build MyProc");
      assert.deepStrictEqual(executedTasks[0].problemMatchers, []);
      assert.ok(executedTasks[0].execution instanceof vscode.CustomExecution);
    } finally {
      GxUriParser.getActiveGxUri = origGetActive;
      (vscode.tasks as any).executeTask = origExecuteTask;
      harness.restore();
    }
  });

  test("nexus-ide.buildKb, buildObject, rebuildAll, and runReorg all delegate to vscode.tasks.executeTask", async () => {
    const harness = createCommandHarness();
    const origExecuteTask = vscode.tasks.executeTask;
    const executedTasks: vscode.Task[] = [];
    (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
      executedTasks.push(task);
      return { task, terminate: () => {} };
    };
    try {
      await harness.commands.get("nexus-ide.buildKb")!();
      await harness.commands.get("nexus-ide.buildObject")!({ gxName: "MyProc" });
      await harness.commands.get("nexus-ide.rebuildAll")!();
      await harness.commands.get("nexus-ide.runReorg")!();

      assert.strictEqual(executedTasks.length, 4);
      assert.deepStrictEqual(
        executedTasks.map((t) => ({
          action: t.definition.action,
          target: t.definition.target,
        })),
        [
          { action: "build_all", target: undefined },
          { action: "build", target: "MyProc" },
          { action: "rebuild", target: undefined },
          { action: "reorg", target: undefined },
        ],
      );
    } finally {
      (vscode.tasks as any).executeTask = origExecuteTask;
      harness.restore();
    }
  });

  test("nexus-ide.indexKb enables cancellation, reports progress, completes, and resets isBulkIndexing", async () => {
    let observedBulkIndexingDuringPoll = false;
    const harness = createCommandHarness({
      kbIndexingOptions: {
        pollIntervalMs: 1,
        delay: async () => {},
      },
    });
    try {
      const replies = [
        { status: "Indexing" },
        { isIndexing: true, processed: 5, total: 10, status: "Indexing" },
        { isIndexing: false, processed: 10, total: 10, status: "Complete" },
      ];
      let callIndex = 0;
      (harness.fsProvider as any).callMcpTool = async () => {
        if (callIndex > 0) {
          observedBulkIndexingDuringPoll = harness.fsProvider.isBulkIndexing;
        }
        return replies[callIndex++];
      };

      const handler = harness.commands.get("nexus-ide.indexKb")!;
      await handler();

      assert.strictEqual(harness.progressOptions.length, 1);
      assert.strictEqual(harness.progressOptions[0].cancellable, true);
      assert.strictEqual(observedBulkIndexingDuringPoll, true);
      assert.strictEqual(harness.fsProvider.isBulkIndexing, false);
      assert.strictEqual(harness.progressReports.length, 1);
      assert.ok(harness.progressReports[0].message?.includes("[50%]"));
      assert.strictEqual(harness.treeRefreshes, 1);
      assert.deepStrictEqual(harness.infoMessages, [
        "GeneXus KB Indexed! Hierarchy and Search are now ready.",
      ]);
      assert.deepStrictEqual(harness.errorMessages, []);
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.indexKb aborts with error when initial index response returns { error }", async () => {
    const harness = createCommandHarness({
      kbIndexingOptions: {
        pollIntervalMs: 1,
        delay: async () => {},
      },
    });
    try {
      const calls: any[] = [];
      (harness.fsProvider as any).callMcpTool = async (_name: string, args: any) => {
        calls.push(args);
        return { error: "KB is locked by another process" };
      };

      const handler = harness.commands.get("nexus-ide.indexKb")!;
      await handler();

      assert.strictEqual(calls.length, 1, "must not poll after initial index error");
      assert.strictEqual(harness.fsProvider.isBulkIndexing, false);
      assert.strictEqual(harness.treeRefreshes, 0);
      assert.deepStrictEqual(harness.infoMessages, []);
      assert.strictEqual(harness.errorMessages.length, 1);
      assert.ok(harness.errorMessages[0].includes("KB is locked by another process"));
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.indexKb fails fast when polling returns status Error", async () => {
    const harness = createCommandHarness({
      kbIndexingOptions: {
        pollIntervalMs: 1,
        delay: async () => {},
      },
    });
    try {
      const calls: any[] = [];
      (harness.fsProvider as any).callMcpTool = async (_name: string, args: any) => {
        calls.push(args);
        if (args.action === "index") {
          return { status: "Indexing" };
        }
        return { isIndexing: false, status: "Error", message: "Index database corrupted" };
      };

      const handler = harness.commands.get("nexus-ide.indexKb")!;
      await handler();

      assert.strictEqual(calls.length, 2);
      assert.strictEqual(harness.fsProvider.isBulkIndexing, false);
      assert.strictEqual(harness.treeRefreshes, 0);
      assert.deepStrictEqual(harness.infoMessages, []);
      assert.strictEqual(harness.errorMessages.length, 1);
      assert.ok(harness.errorMessages[0].includes("Index database corrupted"));
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.indexKb exits cleanly on user cancellation without success or error toast", async () => {
    const tokenSource = new vscode.CancellationTokenSource();
    const harness = createCommandHarness({
      cancellationToken: tokenSource.token,
      kbIndexingOptions: {
        pollIntervalMs: 1,
        delay: async () => {
          tokenSource.cancel();
        },
      },
    });
    try {
      const calls: any[] = [];
      (harness.fsProvider as any).callMcpTool = async (_name: string, args: any) => {
        calls.push(args);
        return { status: "Indexing", isIndexing: true, processed: 1, total: 10 };
      };

      const handler = harness.commands.get("nexus-ide.indexKb")!;
      await handler();

      assert.strictEqual(calls.length, 1);
      assert.strictEqual(harness.fsProvider.isBulkIndexing, false);
      assert.strictEqual(harness.treeRefreshes, 0);
      assert.deepStrictEqual(harness.infoMessages, []);
      assert.deepStrictEqual(harness.errorMessages, []);
    } finally {
      tokenSource.dispose();
      harness.restore();
    }
  });

  test("nexus-ide.indexKb times out after the configured limit and resets isBulkIndexing", async () => {
    let clock = 1000;
    const harness = createCommandHarness({
      kbIndexingOptions: {
        pollIntervalMs: 10,
        timeoutMs: 25,
        now: () => clock,
        delay: async (ms: number) => {
          clock += ms;
        },
      },
    });
    try {
      (harness.fsProvider as any).callMcpTool = async (_name: string, args: any) => {
        if (args.action === "index") {
          return { status: "Indexing" };
        }
        return { isIndexing: true, processed: 1, total: 100, status: "Indexing" };
      };

      const handler = harness.commands.get("nexus-ide.indexKb")!;
      await handler();

      assert.strictEqual(harness.fsProvider.isBulkIndexing, false);
      assert.strictEqual(harness.treeRefreshes, 0);
      assert.deepStrictEqual(harness.infoMessages, []);
      assert.strictEqual(harness.errorMessages.length, 1);
      assert.ok(harness.errorMessages[0].includes("Timed out"));
    } finally {
      harness.restore();
    }
  });

  test("rebuildSearchIndex fails immediately on status Error instead of polling until timeout", async () => {
    const provider = new GxFileSystemProvider();
    let statusPolls = 0;
    (provider as any).callMcpTool = async (_name: string, args: any) => {
      if (args.action === "index") {
        return { status: "Indexing" };
      }
      statusPolls++;
      return { isIndexing: false, processed: 0, total: 10, status: "Error" };
    };

    await assert.rejects(
      () =>
        rebuildSearchIndex(provider, undefined, {
          pollIntervalMs: 1,
          timeoutMs: 60_000,
          delay: async () => {},
        }),
      /error/i,
    );

    assert.strictEqual(statusPolls, 1, "rebuildSearchIndex must fail on the first Error poll");
    assert.strictEqual(provider.isBulkIndexing, false);
  });

  test("nexus-ide.newObject, renameAttribute, and createVariable accept canonical status ok, legacy Success, and format canonical errors", async () => {
    // 1. newObject with canonical "ok", legacy "Success", and canonical error object
    for (const statusValue of ["ok", "Success"]) {
      const harness = createCommandHarness({
        quickPickResult: "Procedure",
        inputBoxResult: "CreateInvoice",
      });
      try {
        (harness.fsProvider as any).callMcpTool = async () => ({ status: statusValue });
        const handler = harness.commands.get("nexus-ide.newObject")!;
        await handler();

        assert.strictEqual(harness.errorMessages.length, 0);
        assert.deepStrictEqual(harness.infoMessages, ["Procedure 'CreateInvoice' created!"]);
        assert.strictEqual(harness.getTreeRefreshes(), 1);
        assert.ok(
          harness.executedCommands.some((c) => c.command === "vscode.open"),
          "newObject must open the created object on success",
        );
      } finally {
        harness.restore();
      }
    }

    {
      const harness = createCommandHarness({
        quickPickResult: "Procedure",
        inputBoxResult: "CreateInvoice",
      });
      try {
        (harness.fsProvider as any).callMcpTool = async () => ({
          status: "error",
          target: "CreateInvoice",
          error: {
            code: "DuplicateName",
            message: "Object already exists.",
            hint: "Pick a different name.",
          },
        });
        await harness.commands.get("nexus-ide.newObject")!();

        assert.strictEqual(harness.infoMessages.length, 0);
        assert.strictEqual(harness.errorMessages.length, 1);
        assert.ok(harness.errorMessages[0].includes("Object already exists."));
        assert.ok(harness.errorMessages[0].includes("Hint: Pick a different name."));
        assert.ok(!harness.errorMessages[0].includes("[object Object]"));
        assert.ok(!harness.errorMessages[0].includes('{"'));
      } finally {
        harness.restore();
      }
    }

    // 2. renameAttribute with canonical "ok" and canonical error object
    {
      const harness = createCommandHarness({
        inputBoxResults: ["CustomerName", "CustomerFullName"],
      });
      try {
        (harness.fsProvider as any).callMcpTool = async () => ({ status: "ok" });
        await harness.commands.get("nexus-ide.renameAttribute")!();

        assert.strictEqual(harness.errorMessages.length, 0);
        assert.deepStrictEqual(harness.infoMessages, ["Attribute renamed successfully!"]);
        assert.strictEqual(harness.getTreeRefreshes(), 1);
      } finally {
        harness.restore();
      }
    }

    {
      const harness = createCommandHarness({
        inputBoxResults: ["CustomerName", "CustomerFullName"],
      });
      try {
        (harness.fsProvider as any).callMcpTool = async () => ({
          status: "error",
          error: {
            code: "AttributeNotFound",
            message: "Attribute CustomerName was not found.",
            hint: "Verify the attribute name.",
          },
        });
        await harness.commands.get("nexus-ide.renameAttribute")!();

        assert.strictEqual(harness.infoMessages.length, 0);
        assert.strictEqual(harness.errorMessages.length, 1);
        assert.ok(harness.errorMessages[0].includes("Attribute CustomerName was not found."));
        assert.ok(harness.errorMessages[0].includes("Hint: Verify the attribute name."));
        assert.ok(!harness.errorMessages[0].includes("[object Object]"));
      } finally {
        harness.restore();
      }
    }

    // 3. createVariable with canonical "ok", legacy "Success", and canonical error object (no raw JSON)
    {
      const harness = createCommandHarness();
      try {
        const uri = vscode.Uri.parse("gxkb18:/Procedure/InvoiceCalc.gx");
        const handler = harness.commands.get("nexus-ide.createVariable")!;

        (harness.fsProvider as any).callMcpTool = async () => ({ status: "ok" });
        await handler(uri, "TaxRate");
        assert.strictEqual(harness.errorMessages.length, 0);
        assert.deepStrictEqual(harness.infoMessages, ["Variable &TaxRate created successfully."]);

        harness.infoMessages.length = 0;
        (harness.fsProvider as any).callMcpTool = async () => ({
          status: "error",
          error: {
            code: "InvalidVariable",
            message: "Variable already defined.",
            hint: "Reuse the existing variable.",
          },
        });
        await handler(uri, "TaxRate");
        assert.strictEqual(harness.infoMessages.length, 0);
        assert.strictEqual(harness.errorMessages.length, 1);
        assert.ok(harness.errorMessages[0].includes("Variable already defined."));
        assert.ok(harness.errorMessages[0].includes("Hint: Reuse the existing variable."));
        assert.ok(!harness.errorMessages[0].includes("[object Object]"));
        assert.ok(!harness.errorMessages[0].includes('{"'));
      } finally {
        harness.restore();
      }
    }
  });

  test("nexus-ide.extractProcedure accepts canonical status ok, re-hydrates clean shadow/virtual docs without saving, and skips dirty docs", async () => {
    // Part A: Clean shadow file document -> hydrates from KB, fires file change, never invokes files.save
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-extract-shadow-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "InvoiceCalc.gx");
    fs.writeFileSync(filePath, "&Total = &Qty * &Price");
    const shadowDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    assert.strictEqual(shadowDoc.isDirty, false);

    const hydratedUris: string[] = [];
    (shadowService as any).hydrateOpenedFile = async (uri: vscode.Uri) => {
      hydratedUris.push(uri.toString());
      return { status: "hydrated", ok: true };
    };

    const shadowSelection = new vscode.Selection(0, 0, 0, 22);
    const shadowEditor = {
      document: shadowDoc,
      selection: shadowSelection,
    } as unknown as vscode.TextEditor;

    const shadowHarness = createCommandHarness({
      activeTextEditor: shadowEditor,
      visibleTextEditors: [shadowEditor],
      inputBoxResult: "CalculateTotal",
      shadowService,
    });
    try {
      const firedUris: string[] = [];
      (shadowHarness.fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
        firedUris.push(uri.toString());
      };
      (shadowHarness.fsProvider as any).callMcpTool = async () => ({ status: "ok" });

      await shadowHarness.commands.get("nexus-ide.extractProcedure")!();

      assert.strictEqual(shadowHarness.errorMessages.length, 0);
      assert.deepStrictEqual(shadowHarness.infoMessages, [
        "Procedure 'CalculateTotal' created and call injected!",
      ]);
      assert.ok(
        !shadowHarness.executedCommands.some((c) => c.command === "workbench.action.files.save"),
        "extractProcedure must never invoke workbench.action.files.save",
      );
      assert.ok(
        shadowHarness.executedCommands.some((c) => c.command === "nexus-ide.refreshTree"),
        "extractProcedure must refresh the KB Explorer tree",
      );
      assert.ok(
        hydratedUris.includes(shadowDoc.uri.toString()),
        "extractProcedure must re-hydrate clean shadow files from the KB",
      );
      assert.ok(
        firedUris.includes(shadowDoc.uri.toString()),
        "extractProcedure must fire file change for clean shadow files",
      );
    } finally {
      shadowHarness.restore();
    }

    // Part B: Clean virtual gxkb18 document -> fires file change without saving
    const virtualUri = vscode.Uri.parse("gxkb18:/Procedure/VirtualCalc.gx");
    const virtualSelection = new vscode.Selection(0, 0, 0, 10);
    const virtualEditor = {
      document: {
        uri: virtualUri,
        isDirty: false,
        getText: () => "&Total = 1",
      },
      selection: virtualSelection,
    } as unknown as vscode.TextEditor;

    const virtualHarness = createCommandHarness({
      activeTextEditor: virtualEditor,
      visibleTextEditors: [virtualEditor],
      inputBoxResult: "ExtractVirtual",
    });
    try {
      const firedUris: string[] = [];
      (virtualHarness.fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
        firedUris.push(uri.toString());
      };
      (virtualHarness.fsProvider as any).callMcpTool = async () => ({ status: "ok" });

      await virtualHarness.commands.get("nexus-ide.extractProcedure")!();

      assert.strictEqual(virtualHarness.errorMessages.length, 0);
      assert.ok(
        !virtualHarness.executedCommands.some((c) => c.command === "workbench.action.files.save"),
      );
      assert.deepStrictEqual(firedUris, [virtualUri.toString()]);
    } finally {
      virtualHarness.restore();
    }

    // Part C: Dirty document -> skips re-hydration and warns user to reload manually
    const dirtyUri = vscode.Uri.parse("gxkb18:/Procedure/DirtyCalc.gx");
    const dirtySelection = new vscode.Selection(0, 0, 0, 10);
    const dirtyEditor = {
      document: {
        uri: dirtyUri,
        isDirty: true,
        getText: () => "&Total = 1",
      },
      selection: dirtySelection,
    } as unknown as vscode.TextEditor;

    const dirtyHarness = createCommandHarness({
      activeTextEditor: dirtyEditor,
      visibleTextEditors: [dirtyEditor],
      inputBoxResult: "ExtractDirty",
      shadowService,
    });
    try {
      const hydratedBefore = hydratedUris.length;
      let fired = false;
      (dirtyHarness.fsProvider as any).fireFileChange = () => {
        fired = true;
      };
      (dirtyHarness.fsProvider as any).callMcpTool = async () => ({ status: "ok" });

      await dirtyHarness.commands.get("nexus-ide.extractProcedure")!();

      assert.strictEqual(dirtyHarness.errorMessages.length, 0);
      assert.strictEqual(hydratedUris.length, hydratedBefore);
      assert.strictEqual(fired, false);
      assert.strictEqual(dirtyHarness.warnMessages.length, 1);
      assert.ok(dirtyHarness.warnMessages[0].includes("unsaved changes"));
    } finally {
      dirtyHarness.restore();
    }

    // Part D: Canonical object-shaped error on extraction renders readable error without [object Object]
    const errHarness = createCommandHarness({
      activeTextEditor: virtualEditor,
      visibleTextEditors: [virtualEditor],
      inputBoxResult: "ExtractFail",
    });
    try {
      (errHarness.fsProvider as any).callMcpTool = async () => ({
        status: "error",
        error: {
          code: "SyntaxError",
          message: "Selection is not a valid block.",
          hint: "Select complete statements.",
        },
      });
      await errHarness.commands.get("nexus-ide.extractProcedure")!();

      assert.strictEqual(errHarness.infoMessages.length, 0);
      assert.strictEqual(errHarness.errorMessages.length, 1);
      assert.ok(errHarness.errorMessages[0].includes("Selection is not a valid block."));
      assert.ok(errHarness.errorMessages[0].includes("Hint: Select complete statements."));
      assert.ok(!errHarness.errorMessages[0].includes("[object Object]"));
    } finally {
      errHarness.restore();
    }
  });

  test("nexus-ide.extractProcedure shows the KB read error once when refresh fails and still fires file changes", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-extract-refresh-err-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "InvoiceCalc.gx");
    const rulesPath = path.join(shadowRoot, "InvoiceCalc.Rules.gx");
    fs.writeFileSync(filePath, "&Total = &Qty * &Price");
    fs.writeFileSync(rulesPath, "Rules");
    const shadowDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const rulesDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(rulesPath));
    assert.strictEqual(shadowDoc.isDirty, false);
    assert.strictEqual(rulesDoc.isDirty, false);

    const rulesName = path.basename(rulesPath).toLowerCase();
    (shadowService as any).hydrateOpenedFile = async (uri: vscode.Uri) => {
      if (path.basename(uri.fsPath).toLowerCase() === rulesName) {
        return {
          status: "failed",
          ok: false,
          errorMessage: "KB read failed for InvoiceCalc.Rules: Object locked",
        };
      }
      return { status: "failed", ok: false };
    };

    const shadowSelection = new vscode.Selection(0, 0, 0, 22);
    const shadowEditor = {
      document: shadowDoc,
      selection: shadowSelection,
    } as unknown as vscode.TextEditor;

    const harness = createCommandHarness({
      activeTextEditor: shadowEditor,
      visibleTextEditors: [shadowEditor],
      inputBoxResult: "CalculateTotalError",
      shadowService,
    });
    try {
      const firedUris: string[] = [];
      (harness.fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
        firedUris.push(uri.toString());
      };
      (harness.fsProvider as any).callMcpTool = async () => ({ status: "ok" });

      await harness.commands.get("nexus-ide.extractProcedure")!();

      assert.deepStrictEqual(harness.errorMessages, [
        "KB read failed for InvoiceCalc.Rules: Object locked",
      ]);
      assert.strictEqual(firedUris.length, 2);
      assert.ok(firedUris.includes(shadowDoc.uri.toString()));
      assert.ok(firedUris.includes(rulesDoc.uri.toString()));
    } finally {
      harness.restore();
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    }
  });

  test("_writeFile formats canonical McpResponse.Err with hint and updates diagnostics before throwing GxMcpToolError", async () => {
    const provider = new GxFileSystemProvider();
    const uri = vscode.Uri.parse("gxkb18:/Procedure/SaveStructuredErr.gx");
    const issues = [{ line: 3, message: "Unknown variable &Foo" }];
    const diagnosticCalls: Array<{ uri: string; issues: any[] }> = [];
    provider.setDiagnosticProvider({
      setDiagnostics: (doc: vscode.TextDocument, reportedIssues: any[]) => {
        diagnosticCalls.push({ uri: doc.uri.toString(), issues: reportedIssues });
      },
    } as any);

    const fakeEditor = {
      document: { uri },
    } as unknown as vscode.TextEditor;

    const origVisibleDesc = Object.getOwnPropertyDescriptor(
      vscode.window,
      "visibleTextEditors",
    );
    const origShowError = vscode.window.showErrorMessage;
    const shownErrors: string[] = [];

    Object.defineProperty(vscode.window, "visibleTextEditors", {
      configurable: true,
      get: () => [fakeEditor],
    });
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      shownErrors.push(msg);
      return undefined;
    };

    (provider as any).callMcpTool = async () => ({
      status: "error",
      target: "Procedure:SaveStructuredErr",
      issues,
      error: {
        code: "ValidationFailed",
        message: "Syntax error on line 3.",
        hint: "Declare &Foo in Variables before saving.",
      },
    });

    try {
      await assert.rejects(
        () => provider.writeFile(uri, Buffer.from("&Foo = 1", "utf8"), { create: false, overwrite: true }),
        (err: unknown) =>
          err instanceof GxMcpToolError &&
          err.message === "Syntax error on line 3." &&
          err.payload.hint === "Declare &Foo in Variables before saving.",
      );

      assert.strictEqual(diagnosticCalls.length, 1);
      assert.strictEqual(diagnosticCalls[0].uri, uri.toString());
      assert.deepStrictEqual(diagnosticCalls[0].issues, issues);

      assert.strictEqual(shownErrors.length, 1);
      assert.ok(shownErrors[0].includes("Syntax error on line 3."));
      assert.ok(shownErrors[0].includes("Hint: Declare &Foo in Variables before saving."));
      assert.ok(!shownErrors[0].includes("[object Object]"));
    } finally {
      (vscode.window as any).showErrorMessage = origShowError;
      if (origVisibleDesc) {
        Object.defineProperty(vscode.window, "visibleTextEditors", origVisibleDesc);
      }
    }
  });

  test("readFile, listObjects, browseObjects, and runBoundedTypedQueries handle structured MCP error objects", async () => {
    const provider = new GxFileSystemProvider();

    // 1. readFile formats structured error message and hint without [object Object]
    (provider as any).callMcpTool = async (_name: string, args: any) => {
      if (Array.isArray(args?.parts)) {
        throw new Error("skip prefetch");
      }
      return {
        status: "error",
        error: {
          code: "ObjectNotFound",
          message: "Object MissingProc was not found.",
          hint: "Refresh KB Explorer and retry.",
        },
      };
    };
    const readBytes = await provider.readFile(
      vscode.Uri.parse("gxkb18:/Procedure/MissingProc.gx"),
    );
    const readText = Buffer.from(readBytes).toString("utf8");
    assert.ok(readText.startsWith("// Error reading part:"));
    assert.ok(readText.includes("Object MissingProc was not found."));
    assert.ok(readText.includes("Hint: Refresh KB Explorer and retry."));
    assert.ok(!readText.includes("[object Object]"));

    // 2. listObjects throws GxMcpToolError on structured error and legacy string error
    (provider as any).callMcpTool = async () => ({
      status: "error",
      error: {
        code: "IndexNotReady",
        message: "Search index is not ready.",
        hint: "Run Index KB.",
      },
    });
    await assert.rejects(
      () => provider.listObjects({ limit: 50 }),
      (err: unknown) =>
        err instanceof GxMcpToolError &&
        err.message === "Search index is not ready." &&
        err.payload.hint === "Run Index KB.",
    );

    (provider as any).callMcpTool = async () => ({ error: "Legacy list error" });
    await assert.rejects(
      () => provider.listObjects({ limit: 50 }),
      (err: unknown) =>
        err instanceof GxMcpToolError && err.message === "Legacy list error",
    );

    // 3. runBoundedTypedQueries throws GxMcpToolError on structured error
    await assert.rejects(
      () =>
        runBoundedTypedQueries(["Procedure"], async () => ({
          status: "error",
          error: {
            code: "QueryFailed",
            message: "Typed query failed.",
            hint: "Check worker logs.",
          },
        })),
      (err: unknown) =>
        err instanceof GxMcpToolError &&
        err.message === "Typed query failed." &&
        err.payload.hint === "Check worker logs.",
    );

    // 4. browseObjects throws GxMcpToolError on non-timeout structured error
    const browseProvider = new GxFileSystemProvider();
    (browseProvider as any).listObjects = async () => {
      throw new Error("skip listObjects");
    };
    (browseProvider as any).callMcpTool = async () => ({
      status: "error",
      error: {
        code: "KbUnavailable",
        message: "Knowledge Base is unavailable.",
        hint: "Open the KB first.",
      },
    });
    await assert.rejects(
      () => browseProvider.browseObjects("ModuloA"),
      (err: unknown) =>
        err instanceof GxMcpToolError &&
        err.message === "Knowledge Base is unavailable." &&
        err.payload.hint === "Open the KB first.",
    );

    // 5. browseObjects preserves root timeout fallback when structured error message matches /timeout gateway/i
    const timeoutProvider = new GxFileSystemProvider();
    let fallbackCalls = 0;
    (timeoutProvider as any).listObjects = async () => [];
    (timeoutProvider as any).callMcpTool = async (_tool: string, args: any) => {
      if (args?.typeFilter) {
        fallbackCalls += 1;
        return args.typeFilter === "Module"
          ? { results: [{ name: "RootMod", type: "Module", parent: "Root Module", parentPath: "" }] }
          : { results: [] };
      }
      return {
        status: "error",
        error: {
          code: "GatewayTimeout",
          message: "Timeout gateway while listing root objects",
        },
      };
    };
    const recovered = await timeoutProvider.browseObjects("");
    assert.ok(fallbackCalls > 0, "expected root timeout fallback to execute");
    assert.strictEqual(recovered.length, 1);
    assert.strictEqual(recovered[0].name, "RootMod");
  });

  test("nexus-ide.buildKb executes incremental build_all task without an active editor", async () => {
    const harness = createCommandHarness({
      activeTextEditor: undefined,
      visibleTextEditors: [],
    });
    const origExecuteTask = vscode.tasks.executeTask;
    const executedTasks: vscode.Task[] = [];
    (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
      executedTasks.push(task);
      return { task, terminate: () => {} };
    };
    try {
      const handler = harness.commands.get("nexus-ide.buildKb");
      assert.ok(handler, "expected nexus-ide.buildKb to be registered");
      await handler!();

      assert.strictEqual(executedTasks.length, 1);
      assert.strictEqual(executedTasks[0].definition.type, "genexus");
      assert.strictEqual(executedTasks[0].definition.action, "build_all");
      assert.strictEqual(executedTasks[0].name, "Build KB");
      assert.strictEqual(executedTasks[0].group, vscode.TaskGroup.Build);
      assert.deepStrictEqual(executedTasks[0].problemMatchers, []);
    } finally {
      (vscode.tasks as any).executeTask = origExecuteTask;
      harness.restore();
    }
  });

  test("nexus-ide.runReorg executes reorg task via vscode.tasks.executeTask", async () => {
    const harness = createCommandHarness();
    const origExecuteTask = vscode.tasks.executeTask;
    const executedTasks: vscode.Task[] = [];
    (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
      executedTasks.push(task);
      return { task, terminate: () => {} };
    };
    try {
      await harness.commands.get("nexus-ide.runReorg")!();

      assert.strictEqual(executedTasks.length, 1);
      assert.strictEqual(executedTasks[0].definition.type, "genexus");
      assert.strictEqual(executedTasks[0].definition.action, "reorg");
      assert.strictEqual(executedTasks[0].name, "Reorg");
      assert.strictEqual(executedTasks[0].group, vscode.TaskGroup.Build);
      assert.deepStrictEqual(executedTasks[0].problemMatchers, []);
    } finally {
      (vscode.tasks as any).executeTask = origExecuteTask;
      harness.restore();
    }
  });

  test("nexus-ide.showVisualStructure falls back to active GeneXus editor and shows notification when none is open", async () => {
    const origCreateWebviewPanel = vscode.window.createWebviewPanel;

    // 1. No active editor -> shows clear error message without throwing
    const noEditorHarness = createCommandHarness({
      activeTextEditor: undefined,
      visibleTextEditors: [],
    });
    try {
      await noEditorHarness.commands.get("nexus-ide.showVisualStructure")!(undefined);
      assert.strictEqual(noEditorHarness.errorMessages.length, 1);
      assert.ok(
        noEditorHarness.errorMessages[0].includes(
          "Open or select a GeneXus object to view its visual structure.",
        ),
      );
    } finally {
      noEditorHarness.restore();
    }

    // 2. Active GeneXus editor -> opens visual structure for that object
    const activeUri = vscode.Uri.parse("gxkb18:/Transaction/Customer.Structure.gx");
    const fakeEditor = {
      document: { uri: activeUri },
    } as unknown as vscode.TextEditor;
    const activeHarness = createCommandHarness({
      activeTextEditor: fakeEditor,
      visibleTextEditors: [fakeEditor],
    });
    let createdPanelTitle = "";
    let disposeCallback: (() => void) | undefined;
    (vscode.window as any).createWebviewPanel = (
      _viewType: string,
      title: string,
    ) => {
      createdPanelTitle = title;
      return {
        title,
        reveal: () => {},
        dispose: () => {
          disposeCallback?.();
        },
        onDidDispose: (cb: () => void) => {
          disposeCallback = cb;
          return { dispose: () => {} };
        },
        webview: {
          html: "",
          cspSource: "https://test.csp",
          postMessage: async () => true,
          onDidReceiveMessage: () => ({ dispose: () => {} }),
        },
      };
    };
    try {
      (activeHarness.fsProvider as any).callMcpTool = async () => ({
        status: "ok",
        result: { children: [] },
      });
      await activeHarness.commands.get("nexus-ide.showVisualStructure")!(undefined);
      assert.strictEqual(activeHarness.errorMessages.length, 0);
      assert.strictEqual(createdPanelTitle, "Customer - Structure");
    } finally {
      disposeCallback?.();
      (vscode.window as any).createWebviewPanel = origCreateWebviewPanel;
      activeHarness.restore();
    }
  });

  test("nexus-ide.openMcpResource and runMcpPrompt handle empty discovery lists, progress, failure payloads, and required prompt validation", async () => {
    const origRegisterCommand = vscode.commands.registerCommand;
    const origWithProgress = vscode.window.withProgress;
    const origShowInfo = vscode.window.showInformationMessage;
    const origShowError = vscode.window.showErrorMessage;
    const origShowQuickPick = vscode.window.showQuickPick;
    const origShowInputBox = vscode.window.showInputBox;
    const origCreateOutputChannel = vscode.window.createOutputChannel;
    const origOpenTextDocument = vscode.workspace.openTextDocument;
    const origShowTextDocument = vscode.window.showTextDocument;

    const commands = new Map<string, (...args: any[]) => any>();
    const infoCalls: Array<{ msg: string; actions: string[] }> = [];
    const errorMessages: string[] = [];
    const progressTitles: string[] = [];
    const openedDocs: any[] = [];
    const inputBoxOptionsSeen: vscode.InputBoxOptions[] = [];
    let quickPickCalls = 0;
    let infoActionToReturn: string | undefined;
    let quickPickSelector: (items: any[]) => any = () => undefined;
    let inputBoxValue: string | undefined = "Customer";
    let refreshCount = 0;
    let nextRefreshSnapshot: any = null;
    const state = new Map<string, any>();

    (vscode.commands as any).registerCommand = (
      id: string,
      cb: (...args: any[]) => any,
    ) => {
      commands.set(id, cb);
      return { dispose: () => {} };
    };
    (vscode.window as any).createOutputChannel = (name: string) =>
      createFakeOutputChannel(name);
    (vscode.window as any).withProgress = async (
      opts: vscode.ProgressOptions,
      task: () => Promise<any>,
    ) => {
      progressTitles.push(String(opts.title));
      return task();
    };
    (vscode.window as any).showInformationMessage = async (
      msg: string,
      ...actions: string[]
    ) => {
      infoCalls.push({ msg, actions });
      const action = infoActionToReturn;
      infoActionToReturn = undefined;
      return action;
    };
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errorMessages.push(msg);
      return undefined;
    };
    (vscode.window as any).showQuickPick = async (items: any[]) => {
      quickPickCalls += 1;
      return quickPickSelector(items);
    };
    (vscode.window as any).showInputBox = async (
      opts: vscode.InputBoxOptions,
    ) => {
      inputBoxOptionsSeen.push(opts);
      return inputBoxValue;
    };
    (vscode.workspace as any).openTextDocument = async (opts: any) => {
      openedDocs.push(opts);
      return { uri: vscode.Uri.parse("untitled:doc") };
    };
    (vscode.window as any).showTextDocument = async () => undefined;

    try {
      const fsProvider = new GxFileSystemProvider();
      const fakeContext = {
        subscriptions: [],
        extensionPath: "",
        extensionUri: vscode.Uri.file("/"),
        globalState: {
          get: (key: string) => state.get(key),
          update: async (key: string, val: any) => {
            state.set(key, val);
          },
        },
      } as unknown as vscode.ExtensionContext;

      const manager = new CommandManager(
        fakeContext,
        fsProvider,
        { refresh: () => {} } as any,
        { refreshAll: async () => {}, lintObject: async () => 0 } as any,
        { setStatusBarMessage: () => {}, updateActiveContext: () => {} } as any,
        {} as any,
        undefined,
        new GxReferenceProvider(fsProvider),
        async () => {
          refreshCount += 1;
          if (nextRefreshSnapshot) {
            state.set(STATE_KEY_MCP_DISCOVERY, nextRefreshSnapshot);
          }
          return nextRefreshSnapshot;
        },
      );
      manager.register();

      // 1. Empty resource list -> notice with Refresh Discovery option, no empty QuickPick
      state.set(STATE_KEY_MCP_DISCOVERY, {
        tools: [],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      });
      await commands.get("nexus-ide.openMcpResource")!();
      assert.strictEqual(quickPickCalls, 0, "must not open empty QuickPick");
      assert.strictEqual(infoCalls.length, 1);
      assert.deepStrictEqual(infoCalls[0].actions, ["Refresh Discovery"]);

      // 2. Empty resource list -> clicking Refresh Discovery reloads and reads resource, error payload shows error toast instead of untitled doc
      infoActionToReturn = "Refresh Discovery";
      nextRefreshSnapshot = {
        tools: [],
        resources: [{ name: "KB Info", uri: "genexus://kb/info" }],
        resourceTemplates: [],
        prompts: [],
      };
      quickPickSelector = (items) => items[0];
      (fsProvider as any).readMcpResource = async () => ({
        status: "error",
        error: { code: "NotFound", message: "KB info unavailable" },
      });
      await commands.get("nexus-ide.openMcpResource")!();
      assert.strictEqual(refreshCount, 1);
      assert.strictEqual(quickPickCalls, 1);
      assert.strictEqual(openedDocs.length, 0, "must not open untitled doc on error payload");
      assert.ok(
        progressTitles.some((t) => t.includes("genexus://kb/info")),
        "expected progress notification for readMcpResource",
      );
      assert.ok(
        errorMessages.some((m) => m.includes("KB info unavailable")),
        "expected formatted error notification for resource error payload",
      );

      // 3. Empty prompt list -> notice with Refresh Discovery option, no empty QuickPick
      state.set(STATE_KEY_MCP_DISCOVERY, {
        tools: [],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      });
      await commands.get("nexus-ide.runMcpPrompt")!();
      assert.strictEqual(quickPickCalls, 1, "must not open empty prompt QuickPick");
      assert.deepStrictEqual(infoCalls[infoCalls.length - 1].actions, [
        "Refresh Discovery",
      ]);

      // 4. Required prompt argument validates empty/whitespace input inline and prompt error does not open untitled doc
      state.set(STATE_KEY_MCP_DISCOVERY, {
        tools: [],
        resources: [],
        resourceTemplates: [],
        prompts: [
          {
            name: "explain_object",
            description: "Explain a KB object",
            arguments: [
              { name: "objectName", description: "Target object", required: true },
              { name: "notes", description: "Optional notes", required: false },
            ],
          },
        ],
      });
      quickPickSelector = (items) => items[0];
      inputBoxValue = "Customer";
      (fsProvider as any).getMcpPrompt = async () => {
        throw new Error("Prompt execution failed");
      };
      await commands.get("nexus-ide.runMcpPrompt")!();

      assert.strictEqual(inputBoxOptionsSeen.length, 2);
      const requiredValidator = inputBoxOptionsSeen[0].validateInput;
      assert.ok(requiredValidator, "required prompt argument must define validateInput");
      assert.ok(
        typeof requiredValidator!("") === "string",
        "empty string must be rejected by validateInput",
      );
      assert.ok(
        typeof requiredValidator!("   ") === "string",
        "whitespace-only string must be rejected by validateInput",
      );
      assert.strictEqual(
        requiredValidator!("Customer"),
        undefined,
        "non-empty value must pass validateInput",
      );
      assert.strictEqual(
        inputBoxOptionsSeen[1].validateInput,
        undefined,
        "optional prompt argument should not require non-empty input",
      );
      assert.strictEqual(openedDocs.length, 0, "must not open untitled doc on prompt failure");
      assert.ok(
        progressTitles.some((t) => t.includes("explain_object")),
        "expected progress notification for getMcpPrompt",
      );
      assert.ok(
        errorMessages.some((m) => m.includes("Prompt execution failed")),
        "expected formatted error notification for prompt failure",
      );
    } finally {
      (vscode.commands as any).registerCommand = origRegisterCommand;
      (vscode.window as any).withProgress = origWithProgress;
      (vscode.window as any).showInformationMessage = origShowInfo;
      (vscode.window as any).showErrorMessage = origShowError;
      (vscode.window as any).showQuickPick = origShowQuickPick;
      (vscode.window as any).showInputBox = origShowInputBox;
      (vscode.window as any).createOutputChannel = origCreateOutputChannel;
      (vscode.workspace as any).openTextDocument = origOpenTextDocument;
      (vscode.window as any).showTextDocument = origShowTextDocument;
    }
  });
});

suite("CommandManager - part QuickPick, cycling, and GxPartMapper valid parts", () => {
  test("GxPartMapper.getValidPartsForType matches object-type rules and returns empty for unsupported types", () => {
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("Transaction"), [
      "Structure",
      "Rules",
      "Events",
      "Variables",
      "Layout",
      "Indexes",
    ]);
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("Table"), [
      "Structure",
      "Indexes",
    ]);
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("WebPanel"), [
      "Rules",
      "Events",
      "Variables",
      "Layout",
    ]);
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("SDPanel"), [
      "Rules",
      "Events",
      "Variables",
      "Layout",
    ]);
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("SDT"), [
      "Structure",
      "Source",
      "Rules",
      "Variables",
    ]);
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("StructuredDataType"), [
      "Structure",
      "Source",
      "Rules",
      "Variables",
    ]);
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("Procedure"), [
      "Source",
      "Rules",
      "Variables",
    ]);
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("DataProvider"), [
      "Source",
      "Rules",
      "Variables",
    ]);
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("procedure"), [
      "Source",
      "Rules",
      "Variables",
    ]);

    // Defensive copy check
    const procParts = GxPartMapper.getValidPartsForType("Procedure");
    procParts.push("Mutated");
    assert.deepStrictEqual(GxPartMapper.getValidPartsForType("Procedure"), [
      "Source",
      "Rules",
      "Variables",
    ]);

    // Unsupported or empty types
    for (const unsupported of ["Attribute", "Domain", "ExternalObject", "Image", "", null, undefined]) {
      assert.deepStrictEqual(GxPartMapper.getValidPartsForType(unsupported), []);
    }
  });

  test("nexus-ide.switchPart shows QuickPick with active-part indicator, switches on selection with editor focus, and exits cleanly on cancel", async () => {
    const activeUri = vscode.Uri.parse("gxkb18:/Procedure/CalcTax.gx");
    const seenItems: any[][] = [];
    const seenOpts: Array<vscode.QuickPickOptions | undefined> = [];
    let selectPart: string | undefined = "Rules";

    const harness = createCommandHarness({
      activeTextEditor: {
        document: { uri: activeUri },
      } as unknown as vscode.TextEditor,
      quickPickSelector: (items, opts) => {
        seenItems.push(items);
        seenOpts.push(opts);
        if (!selectPart) return undefined;
        return items.find((item) => item.partName === selectPart);
      },
    });

    try {
      const handler = harness.commands.get("nexus-ide.switchPart")!;
      await handler();

      assert.strictEqual(seenItems.length, 1);
      assert.deepStrictEqual(
        seenItems[0].map((item) => item.partName),
        ["Source", "Rules", "Variables"],
      );
      assert.ok(
        seenItems[0][0].label.includes("$(check)") && seenItems[0][0].description === "Active",
        "active Source part must be marked in QuickPick",
      );
      assert.strictEqual(seenItems[0][1].description, undefined);
      assert.ok(seenOpts[0]?.placeHolder?.includes("CalcTax"));

      const openCalls = harness.executedCommands.filter((c) => c.command === "vscode.open");
      assert.strictEqual(openCalls.length, 1);
      assert.strictEqual(
        (openCalls[0].args[0] as vscode.Uri).toString(),
        "gxkb18:/Procedure/CalcTax.Rules.gx",
      );
      assert.strictEqual(
        openCalls[0].args[1]?.preserveFocus,
        false,
        "switching text parts must keep editor focus active",
      );
      assert.strictEqual(harness.errorMessages.length, 0);

      // Cancelled QuickPick -> no-op
      selectPart = undefined;
      await handler();
      assert.strictEqual(
        harness.executedCommands.filter((c) => c.command === "vscode.open").length,
        1,
      );
      assert.strictEqual(harness.errorMessages.length, 0);
    } finally {
      harness.restore();
    }
  });

  test("nexus-ide.switchPartNext and switchPartPrevious cycle through valid parts with wraparound", async () => {
    let activeUri = vscode.Uri.parse("gxkb18:/Procedure/CalcTax.gx");
    const harness = createCommandHarness({
      activeTextEditor: {
        get document() {
          return { uri: activeUri };
        },
      } as unknown as vscode.TextEditor,
    });

    try {
      const nextHandler = harness.commands.get("nexus-ide.switchPartNext")!;
      const prevHandler = harness.commands.get("nexus-ide.switchPartPrevious")!;

      // Forward: Source -> Rules -> Variables -> Source (wraparound)
      await nextHandler();
      let openCalls = harness.executedCommands.filter((c) => c.command === "vscode.open");
      assert.strictEqual((openCalls[0].args[0] as vscode.Uri).toString(), "gxkb18:/Procedure/CalcTax.Rules.gx");

      activeUri = openCalls[0].args[0] as vscode.Uri;
      await nextHandler();
      openCalls = harness.executedCommands.filter((c) => c.command === "vscode.open");
      assert.strictEqual((openCalls[1].args[0] as vscode.Uri).toString(), "gxkb18:/Procedure/CalcTax.Variables.gx");

      activeUri = openCalls[1].args[0] as vscode.Uri;
      await nextHandler();
      openCalls = harness.executedCommands.filter((c) => c.command === "vscode.open");
      assert.strictEqual((openCalls[2].args[0] as vscode.Uri).toString(), "gxkb18:/Procedure/CalcTax.gx");

      // Backward: Source -> Variables (wraparound) -> Rules -> Source
      activeUri = openCalls[2].args[0] as vscode.Uri;
      await prevHandler();
      openCalls = harness.executedCommands.filter((c) => c.command === "vscode.open");
      assert.strictEqual((openCalls[3].args[0] as vscode.Uri).toString(), "gxkb18:/Procedure/CalcTax.Variables.gx");

      activeUri = openCalls[3].args[0] as vscode.Uri;
      await prevHandler();
      openCalls = harness.executedCommands.filter((c) => c.command === "vscode.open");
      assert.strictEqual((openCalls[4].args[0] as vscode.Uri).toString(), "gxkb18:/Procedure/CalcTax.Rules.gx");

      assert.strictEqual(harness.errorMessages.length, 0);
    } finally {
      harness.restore();
    }
  });

  test("part commands exit cleanly without errors when no GeneXus editor is active, type is unsupported, or part is invalid for type", async () => {
    let quickPickCalls = 0;
    const harness = createCommandHarness({
      activeTextEditor: undefined,
      visibleTextEditors: [],
      quickPickSelector: () => {
        quickPickCalls += 1;
        return undefined;
      },
    });

    const origGetActive = GxUriParser.getActiveGxUri;
    try {
      // 1. No active GeneXus editor
      GxUriParser.getActiveGxUri = () => null;
      await harness.commands.get("nexus-ide.switchPart")!();
      await harness.commands.get("nexus-ide.switchPartNext")!();
      await harness.commands.get("nexus-ide.switchPartPrevious")!();
      await harness.commands.get("nexus-ide.switchPart.Rules")!();

      assert.strictEqual(quickPickCalls, 0);
      assert.strictEqual(harness.executedCommands.length, 0);
      assert.strictEqual(harness.errorMessages.length, 0);
      assert.strictEqual(harness.warnMessages.length, 0);

      // 2. Unsupported object type (Domain)
      GxUriParser.getActiveGxUri = () => vscode.Uri.parse("gxkb18:/Domain/CountryCode.gx");
      await harness.commands.get("nexus-ide.switchPart")!();
      await harness.commands.get("nexus-ide.switchPartNext")!();
      await harness.commands.get("nexus-ide.switchPartPrevious")!();

      assert.strictEqual(quickPickCalls, 0);
      assert.strictEqual(harness.executedCommands.length, 0);
      assert.strictEqual(harness.errorMessages.length, 0);

      // The new picker and cycling do not disable an existing toolbar command.
      await harness.commands.get("nexus-ide.switchPart.Source")!();
      assert.strictEqual(harness.executedCommands.length, 1);
      assert.strictEqual(harness.executedCommands[0].command, "vscode.open");
      harness.executedCommands.length = 0;

      // 3. Direct part shortcut invalid for active object type (Events on a Procedure)
      GxUriParser.getActiveGxUri = () => vscode.Uri.parse("gxkb18:/Procedure/CalcTax.gx");
      await harness.commands.get("nexus-ide.switchPart.Events")!();
      assert.strictEqual(harness.executedCommands.length, 0);
      assert.strictEqual(harness.errorMessages.length, 0);
    } finally {
      GxUriParser.getActiveGxUri = origGetActive;
      harness.restore();
    }
  });
});
