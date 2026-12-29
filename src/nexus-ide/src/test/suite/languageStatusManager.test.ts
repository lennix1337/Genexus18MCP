import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  COMMAND_INDEX_KB,
  COMMAND_OPEN_KB,
  COMMAND_RESTART_BACKEND,
  COMMAND_SHOW_OUTPUT,
  LANGUAGE_STATUS_BACKEND_ID,
  LANGUAGE_STATUS_KB_CONTEXT_ID,
} from "../../constants";
import { rebuildSearchIndex } from "../../extension";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxGatewayClient } from "../../infra/GxGatewayClient";
import {
  BackendHealthMonitor,
  BackendManager,
  BackendStartResult,
  BackendStatusEvent,
} from "../../managers/BackendManager";
import { ContextManager } from "../../managers/ContextManager";
import {
  ActiveGxContext,
  GENEXUS_DOCUMENT_SELECTOR,
  LanguageStatusManager,
} from "../../managers/LanguageStatusManager";

function makeExtensionContext(extensionPath = os.tmpdir()): {
  context: vscode.ExtensionContext;
  subscriptions: vscode.Disposable[];
} {
  const subscriptions: vscode.Disposable[] = [];
  const context = {
    extensionPath,
    extensionMode: vscode.ExtensionMode.Production,
    subscriptions,
  } as unknown as vscode.ExtensionContext;
  return { context, subscriptions };
}

function createFakeLanguageStatusFactory(): {
  createLanguageStatusItem: typeof vscode.languages.createLanguageStatusItem;
  created: Array<{ id: string; selector: vscode.DocumentSelector; disposed: boolean }>;
} {
  const created: Array<{ id: string; selector: vscode.DocumentSelector; disposed: boolean }> = [];
  const createLanguageStatusItem = ((
    id: string,
    selector: vscode.DocumentSelector,
  ): vscode.LanguageStatusItem => {
    const record = { id, selector, disposed: false };
    created.push(record);
    return {
      id,
      name: undefined,
      selector,
      text: "",
      detail: undefined,
      severity: vscode.LanguageStatusSeverity.Information,
      command: undefined,
      accessibilityInformation: undefined,
      busy: false,
      dispose: () => {
        record.disposed = true;
      },
    };
  }) as typeof vscode.languages.createLanguageStatusItem;

  return { createLanguageStatusItem, created };
}

suite("LanguageStatusManager and recovery command wiring", () => {
  test("creates both language status items scoped to genexus and pushes manager to subscriptions", () => {
    const { context, subscriptions } = makeExtensionContext();
    const emitter = new vscode.EventEmitter<BackendStatusEvent>();
    const fakeFactory = createFakeLanguageStatusFactory();
    const manager = new LanguageStatusManager(
      context,
      { onDidChangeStatus: emitter.event, currentStatus: undefined },
      {
        isWorkspaceTrusted: () => true,
        getConfiguredKbPath: () => "C:\\KBs\\SalesKB",
        createLanguageStatusItem: fakeFactory.createLanguageStatusItem,
      },
    );

    try {
      assert.strictEqual(manager.backendStatusItem.id, LANGUAGE_STATUS_BACKEND_ID);
      assert.strictEqual(manager.kbContextStatusItem.id, LANGUAGE_STATUS_KB_CONTEXT_ID);
      assert.deepStrictEqual(manager.backendStatusItem.selector, GENEXUS_DOCUMENT_SELECTOR);
      assert.deepStrictEqual(manager.kbContextStatusItem.selector, GENEXUS_DOCUMENT_SELECTOR);
      assert.ok(subscriptions.includes(manager));
      assert.strictEqual(manager.kbContextStatusItem.command?.command, COMMAND_SHOW_OUTPUT);
      assert.strictEqual(manager.kbContextStatusItem.text, "SalesKB");
    } finally {
      manager.dispose();
      emitter.dispose();
    }

    assert.strictEqual(fakeFactory.created.length, 2);
    assert.strictEqual(fakeFactory.created[0].disposed, true);
    assert.strictEqual(fakeFactory.created[1].disposed, true);
  });

  test("untrusted workspace shows Warning severity with nexus-ide.openKb and never busy", () => {
    const { context } = makeExtensionContext();
    const emitter = new vscode.EventEmitter<BackendStatusEvent>();
    const fakeFactory = createFakeLanguageStatusFactory();
    const manager = new LanguageStatusManager(
      context,
      { onDidChangeStatus: emitter.event, currentStatus: undefined },
      {
        isWorkspaceTrusted: () => false,
        getConfiguredKbPath: () => "",
        createLanguageStatusItem: fakeFactory.createLanguageStatusItem,
      },
    );

    try {
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Warning,
      );
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(manager.backendStatusItem.command?.command, COMMAND_OPEN_KB);
      assert.ok(manager.backendStatusItem.text.toLowerCase().includes("untrusted"));

      assert.strictEqual(
        manager.kbContextStatusItem.severity,
        vscode.LanguageStatusSeverity.Warning,
      );
      assert.strictEqual(manager.kbContextStatusItem.command?.command, COMMAND_SHOW_OUTPUT);
    } finally {
      manager.dispose();
      emitter.dispose();
    }
  });

  test("missing KB path shows Warning severity with nexus-ide.openKb", () => {
    const { context } = makeExtensionContext();
    const emitter = new vscode.EventEmitter<BackendStatusEvent>();
    const fakeFactory = createFakeLanguageStatusFactory();
    const manager = new LanguageStatusManager(
      context,
      { onDidChangeStatus: emitter.event, currentStatus: undefined },
      {
        isWorkspaceTrusted: () => true,
        getConfiguredKbPath: () => "",
        createLanguageStatusItem: fakeFactory.createLanguageStatusItem,
      },
    );

    try {
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Warning,
      );
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(manager.backendStatusItem.command?.command, COMMAND_OPEN_KB);

      assert.strictEqual(
        manager.kbContextStatusItem.severity,
        vscode.LanguageStatusSeverity.Warning,
      );
      assert.strictEqual(manager.kbContextStatusItem.command?.command, COMMAND_SHOW_OUTPUT);
    } finally {
      manager.dispose();
      emitter.dispose();
    }
  });

  test("transitions cleanly across startup, connected, indexing, degraded, disconnected, and error states", () => {
    const { context } = makeExtensionContext();
    const emitter = new vscode.EventEmitter<BackendStatusEvent>();
    const fakeFactory = createFakeLanguageStatusFactory();
    const manager = new LanguageStatusManager(
      context,
      { onDidChangeStatus: emitter.event, currentStatus: undefined },
      {
        isWorkspaceTrusted: () => true,
        getConfiguredKbPath: () => "C:\\KBs\\DemoKB",
        createLanguageStatusItem: fakeFactory.createLanguageStatusItem,
      },
    );

    try {
      // Starting
      emitter.fire({
        kind: "starting",
        kbPath: "C:\\KBs\\DemoKB",
        message: "Starting MCP Gateway...",
      });
      assert.strictEqual(manager.backendStatusItem.busy, true);
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Information,
      );
      assert.strictEqual(manager.backendStatusItem.command?.command, COMMAND_SHOW_OUTPUT);

      // Connected
      emitter.fire({
        kind: "connected",
        kbPath: "C:\\KBs\\DemoKB",
        reused: false,
      });
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Information,
      );
      assert.strictEqual(manager.backendStatusItem.command?.command, COMMAND_INDEX_KB);

      // Indexing started and progressing
      manager.reportIndexingStarted("Rebuilding KB index...");
      assert.strictEqual(manager.backendStatusItem.busy, true);
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Information,
      );

      manager.reportIndexingProgress(42, 100, "Scanning procedures");
      assert.strictEqual(manager.backendStatusItem.busy, true);
      assert.ok(manager.backendStatusItem.text.includes("42/100"));
      assert.strictEqual(manager.backendStatusItem.detail, "Scanning procedures");

      // Healthy ping during indexing must not clear active indexing busy state
      emitter.fire({ kind: "connected", message: "MCP Gateway connected" });
      assert.strictEqual(manager.backendStatusItem.busy, true);
      assert.ok(manager.backendStatusItem.text.includes("42/100"));

      // Indexing completed
      manager.reportIndexingCompleted(100, 100);
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Information,
      );
      assert.strictEqual(manager.backendStatusItem.command?.command, COMMAND_INDEX_KB);
      assert.ok((manager.backendStatusItem.detail ?? "").includes("100/100"));

      // Indexing error offers retry via nexus-ide.indexKb
      manager.reportIndexingError("Index worker crashed");
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Error,
      );
      assert.strictEqual(manager.backendStatusItem.command?.command, COMMAND_INDEX_KB);
      assert.strictEqual(manager.backendStatusItem.detail, "Index worker crashed");

      // Cancellation clears indexing error/running back to backend state
      manager.reportIndexingCancelled();
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Information,
      );

      // Degraded (retrying ping)
      emitter.fire({
        kind: "degraded",
        consecutiveFailures: 2,
        message: "MCP Gateway health check retry (2/3)",
      });
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Warning,
      );
      assert.strictEqual(
        manager.backendStatusItem.command?.command,
        COMMAND_RESTART_BACKEND,
      );
      assert.ok(manager.backendStatusItem.text.includes("2/3"));

      // Disconnected
      emitter.fire({
        kind: "disconnected",
        consecutiveFailures: 3,
        message: "GeneXus MCP Server stopped responding.",
      });
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(
        manager.backendStatusItem.severity,
        vscode.LanguageStatusSeverity.Error,
      );
      assert.strictEqual(
        manager.backendStatusItem.command?.command,
        COMMAND_RESTART_BACKEND,
      );
    } finally {
      manager.dispose();
      emitter.dispose();
    }
  });

  test("updates kbContextStatus for active GeneXus object/part and resets when leaving GeneXus editor", () => {
    const { context } = makeExtensionContext();
    const emitter = new vscode.EventEmitter<BackendStatusEvent>();
    const fakeFactory = createFakeLanguageStatusFactory();
    const manager = new LanguageStatusManager(
      context,
      { onDidChangeStatus: emitter.event, currentStatus: undefined },
      {
        isWorkspaceTrusted: () => true,
        getConfiguredKbPath: () => "C:\\KBs\\BillingKB",
        createLanguageStatusItem: fakeFactory.createLanguageStatusItem,
      },
    );

    try {
      manager.updateActiveContext({ objectName: "InvoiceCalc", part: "Source" });
      assert.strictEqual(
        manager.kbContextStatusItem.severity,
        vscode.LanguageStatusSeverity.Information,
      );
      assert.strictEqual(manager.kbContextStatusItem.text, "InvoiceCalc (Source)");
      assert.strictEqual(manager.kbContextStatusItem.detail, "KB: BillingKB");
      assert.strictEqual(manager.kbContextStatusItem.command?.command, COMMAND_SHOW_OUTPUT);

      manager.updateActiveContext(undefined);
      assert.strictEqual(manager.kbContextStatusItem.text, "BillingKB");
      assert.strictEqual(manager.kbContextStatusItem.command?.command, COMMAND_SHOW_OUTPUT);
    } finally {
      manager.dispose();
      emitter.dispose();
    }
  });

  test("ensureNotBusy clears stuck busy flag and dispose prevents further mutations", () => {
    const { context } = makeExtensionContext();
    const emitter = new vscode.EventEmitter<BackendStatusEvent>();
    const fakeFactory = createFakeLanguageStatusFactory();
    const manager = new LanguageStatusManager(
      context,
      { onDidChangeStatus: emitter.event, currentStatus: undefined },
      {
        isWorkspaceTrusted: () => true,
        getConfiguredKbPath: () => "C:\\KBs\\DemoKB",
        createLanguageStatusItem: fakeFactory.createLanguageStatusItem,
      },
    );

    emitter.fire({ kind: "starting", message: "Restarting MCP Gateway..." });
    assert.strictEqual(manager.backendStatusItem.busy, true);

    manager.ensureNotBusy();
    assert.strictEqual(manager.backendStatusItem.busy, false);

    const textBeforeDispose = manager.backendStatusItem.text;
    manager.dispose();
    // Double dispose is safe
    manager.dispose();

    emitter.fire({ kind: "disconnected", message: "Should be ignored" });
    manager.reportIndexingStarted("Should be ignored");
    manager.updateActiveContext({ objectName: "Ignored", part: "Rules" });
    assert.strictEqual(manager.backendStatusItem.text, textBeforeDispose);
    emitter.dispose();
  });

  test("works with real vscode.languages.createLanguageStatusItem API", () => {
    const { context } = makeExtensionContext();
    const emitter = new vscode.EventEmitter<BackendStatusEvent>();
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const manager = new LanguageStatusManager(
      context,
      { onDidChangeStatus: emitter.event, currentStatus: undefined },
      {
        isWorkspaceTrusted: () => true,
        getConfiguredKbPath: () => "C:\\KBs\\LiveApiKB",
        createLanguageStatusItem: (id, selector) =>
          vscode.languages.createLanguageStatusItem(`${id}.test.${suffix}`, selector),
      },
    );

    try {
      emitter.fire({ kind: "connected", kbPath: "C:\\KBs\\LiveApiKB" });
      assert.strictEqual(manager.backendStatusItem.busy, false);
      assert.strictEqual(manager.backendStatusItem.command?.command, COMMAND_INDEX_KB);
      assert.strictEqual(manager.kbContextStatusItem.text, "LiveApiKB");
    } finally {
      manager.dispose();
      emitter.dispose();
    }
  });

  test("BackendManager.restart deduplicates concurrent calls and emits starting status", async () => {
    const { context } = makeExtensionContext();
    const manager = new BackendManager(context);
    const events: BackendStatusEvent[] = [];
    const sub = manager.onDidChangeStatus((e) => events.push(e));

    let startCalls = 0;
    let resolveStart!: (result: BackendStartResult) => void;
    (manager as any).start = () => {
      startCalls++;
      return new Promise<BackendStartResult>((resolve) => {
        resolveStart = resolve;
      });
    };

    try {
      const fakeProvider = {} as GxFileSystemProvider;
      const first = manager.restart(fakeProvider, true);
      const second = manager.restart(fakeProvider, true);

      assert.strictEqual(startCalls, 1);
      assert.strictEqual(events[0]?.kind, "starting");

      resolveStart({ ok: true, reused: false });
      const [r1, r2] = await Promise.all([first, second]);
      assert.deepStrictEqual(r1, { ok: true, reused: false });
      assert.deepStrictEqual(r2, { ok: true, reused: false });
    } finally {
      sub.dispose();
    }
  });

  test("BackendHealthMonitor reports healthy, retry warning, and disconnected status updates", async () => {
    const { context } = makeExtensionContext();
    const origShowWarning = vscode.window.showWarningMessage;
    (vscode.window as any).showWarningMessage = async () => "Wait";

    let shouldSucceed = false;
    const fakeProvider = {
      isBulkIndexing: false,
      callMcpMethod: async () => {
        if (shouldSucceed) {
          return { ok: true };
        }
        throw new Error("ECONNREFUSED");
      },
    } as unknown as GxFileSystemProvider;

    const reported: BackendStatusEvent[] = [];
    const fakeManager = {
      notifyHealthStatus: (event: BackendStatusEvent) => reported.push(event),
      restart: async (): Promise<BackendStartResult> => ({ ok: true, reused: false }),
    } as unknown as BackendManager;

    try {
      const monitor = new BackendHealthMonitor(fakeProvider, context, fakeManager);

      await monitor.check();
      assert.strictEqual(reported[0]?.kind, "degraded");
      assert.strictEqual(reported[0]?.consecutiveFailures, 1);

      await monitor.check();
      assert.strictEqual(reported[1]?.kind, "degraded");
      assert.strictEqual(reported[1]?.consecutiveFailures, 2);

      await monitor.check();
      assert.strictEqual(reported[2]?.kind, "disconnected");
      assert.strictEqual(reported[2]?.consecutiveFailures, 3);

      await new Promise((resolve) => setImmediate(resolve));
      shouldSucceed = true;
      await monitor.check();
      assert.strictEqual(reported[3]?.kind, "connected");
    } finally {
      (vscode.window as any).showWarningMessage = origShowWarning;
    }
  });

  test("ContextManager wires showOutput command, tooltip, and notifies context listener", () => {
    const { context } = makeExtensionContext();
    const received: Array<ActiveGxContext | undefined> = [];
    const fakeProvider = {
      getPart: () => "Events",
    } as unknown as GxFileSystemProvider;

    const contextManager = new ContextManager(context, fakeProvider, (ctx) => {
      received.push(ctx);
    });

    const statusBarItem = (contextManager as any).statusBarItem as vscode.StatusBarItem;
    assert.strictEqual(statusBarItem.command, COMMAND_SHOW_OUTPUT);
    assert.ok(typeof statusBarItem.tooltip === "string" && statusBarItem.tooltip.length > 0);

    const gxUri = vscode.Uri.parse("gxkb18:/Procedures/CustomerCalc.prc.gx");
    contextManager.updateActiveContext(gxUri);
    assert.strictEqual(statusBarItem.command, COMMAND_SHOW_OUTPUT);
    assert.ok(String(statusBarItem.tooltip).includes("CustomerCalc"));
    assert.deepStrictEqual(received[0], {
      objectName: "CustomerCalc",
      part: "Events",
      uri: gxUri,
    });

    contextManager.updateActiveContext(undefined);
    assert.strictEqual(received[1], undefined);
    statusBarItem.dispose();
  });

  test("GxGatewayClient status bar spinner attaches nexus-ide.showOutput command", () => {
    const statusBarItem = (GxGatewayClient as any).statusBarItem as vscode.StatusBarItem;
    assert.strictEqual(statusBarItem.command, COMMAND_SHOW_OUTPUT);
  });

  test("rebuildSearchIndex reports start, progress, completion, and errors to IndexingStatusReporter", async () => {
    const calls: string[] = [];
    const reporter = {
      reportIndexingStarted: (msg?: string) => calls.push(`start:${msg ?? ""}`),
      reportIndexingProgress: (p: number, t: number, s?: string) =>
        calls.push(`progress:${p}/${t}:${s ?? ""}`),
      reportIndexingCompleted: (p?: number, t?: number) =>
        calls.push(`completed:${p}/${t}`),
      reportIndexingCancelled: () => calls.push("cancelled"),
      reportIndexingError: (msg: string) => calls.push(`error:${msg}`),
    };

    let pollCount = 0;
    const provider = {
      isBulkIndexing: false,
      callMcpTool: async (_name: string, args: Record<string, unknown>) => {
        if (args.action === "index") {
          return { ok: true };
        }
        pollCount++;
        if (pollCount === 1) {
          return { processed: 5, total: 10, status: "Indexing", isIndexing: true };
        }
        return { processed: 10, total: 10, status: "Complete", isIndexing: false };
      },
    } as unknown as GxFileSystemProvider;

    await rebuildSearchIndex(
      provider,
      undefined,
      { pollIntervalMs: 1, delay: async () => undefined },
      reporter,
    );

    assert.ok(calls.some((c) => c.startsWith("start:")));
    assert.ok(calls.includes("progress:5/10:Indexing"));
    assert.ok(calls.includes("completed:10/10"));
  });

  test("package.json contributes nexus-ide.restartBackend and nexus-ide.showOutput under GeneXus category", () => {
    const manifestPath = path.resolve(__dirname, "..", "..", "..", "package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      contributes: {
        commands: Array<{ command: string; title: string; category?: string }>;
      };
    };

    const restartCmd = manifest.contributes.commands.find(
      (c) => c.command === COMMAND_RESTART_BACKEND,
    );
    const outputCmd = manifest.contributes.commands.find(
      (c) => c.command === COMMAND_SHOW_OUTPUT,
    );

    assert.ok(restartCmd, "expected nexus-ide.restartBackend in contributes.commands");
    assert.strictEqual(restartCmd!.category, "GeneXus");
    assert.ok(outputCmd, "expected nexus-ide.showOutput in contributes.commands");
    assert.strictEqual(outputCmd!.category, "GeneXus");
  });
});
