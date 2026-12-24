import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { GxCallHierarchyProvider } from "../../callHierarchyProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { ProviderManager } from "../../managers/ProviderManager";
import { GxUriParser } from "../../utils/GxUriParser";
import { Logger } from "../../utils/Logger";
import {
  ACTION_OPEN_OUTPUT_LOG,
  ACTION_REBUILD_KB_INDEX,
  NavigationErrorNotifier,
} from "../../utils/NavigationErrorNotifier";

const NO_TOKEN = {} as vscode.CancellationToken;

let docCounter = 0;

async function openShadowGxDoc(
  fileName: string,
  content: string,
): Promise<vscode.TextDocument> {
  const shadowRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "nexus-ide-call-hierarchy-"),
  );
  GxUriParser.configureShadowRoot(shadowRoot);
  const dir = path.join(shadowRoot, "Procedure");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${fileName}_${docCounter++}.prc.gx`);
  fs.writeFileSync(filePath, content, "utf8");
  return vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
}

async function openUntitledGxDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

suite("GxCallHierarchyProvider", () => {
  test("ProviderManager.register registers GxCallHierarchyProvider for genexus and disposes it", () => {
    const subscriptions: vscode.Disposable[] = [];
    const fakeContext = { subscriptions } as unknown as vscode.ExtensionContext;
    const fsProvider = new GxFileSystemProvider();

    const origRegister = vscode.languages.registerCallHierarchyProvider;
    const registeredCalls: { selector: vscode.DocumentSelector; provider: unknown }[] = [];
    let disposed = false;

    (vscode.languages as any).registerCallHierarchyProvider = (
      selector: vscode.DocumentSelector,
      provider: vscode.CallHierarchyProvider,
    ) => {
      registeredCalls.push({ selector, provider });
      return {
        dispose: () => {
          disposed = true;
        },
      };
    };

    try {
      const manager = new ProviderManager(fakeContext, fsProvider);
      manager.register();

      assert.strictEqual(registeredCalls.length, 1);
      assert.strictEqual(registeredCalls[0].selector, "genexus");
      assert.strictEqual(registeredCalls[0].provider, manager.callHierarchyProvider);

      for (const sub of subscriptions) {
        sub.dispose();
      }
      assert.strictEqual(disposed, true, "CallHierarchyProvider registration must be disposed");
    } finally {
      (vscode.languages as any).registerCallHierarchyProvider = origRegister;
    }
  });

  test("prepareCallHierarchy resolves a KB object via queryObjects and GxUriParser.toEditorUri", async () => {
    GxUriParser.configureShadowRoot(undefined);
    const doc = await openUntitledGxDoc("CalcInvoice.Call(&Id)");
    const fsProvider = new GxFileSystemProvider();

    let queriedWord = "";
    (fsProvider as any).queryObjects = async (word: string) => {
      queriedWord = word;
      return {
        results: [
          { name: "CalcInvoiceOther", type: "Procedure" },
          { name: "CalcInvoice", type: "Procedure" },
        ],
      };
    };

    const provider = new GxCallHierarchyProvider(fsProvider);
    const item = await provider.prepareCallHierarchy(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );

    assert.strictEqual(queriedWord, "CalcInvoice");
    assert.ok(item, "expected a CallHierarchyItem for CalcInvoice");
    assert.strictEqual(item.name, "CalcInvoice");
    assert.strictEqual(item.detail, "Procedure");
    assert.strictEqual(item.uri.toString(), "gxkb18:/Procedure/CalcInvoice.gx");
    assert.strictEqual(item.selectionRange.start.line, 0);
    assert.strictEqual(item.selectionRange.start.character, 0);
  });

  test("prepareCallHierarchy returns undefined for GeneXus variables (&Var)", async () => {
    const doc = await openUntitledGxDoc("&Total = 10");
    const fsProvider = new GxFileSystemProvider();
    let queryCalled = false;
    (fsProvider as any).queryObjects = async () => {
      queryCalled = true;
      return { results: [{ name: "Total", type: "Procedure" }] };
    };

    const provider = new GxCallHierarchyProvider(fsProvider);
    const item = await provider.prepareCallHierarchy(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );

    assert.strictEqual(item, undefined);
    assert.strictEqual(queryCalled, false, "variables must not trigger queryObjects");
  });

  test("prepareCallHierarchy on blank line in GeneXus file falls back to active document object", async () => {
    const doc = await openShadowGxDoc("OrderSave", "\n&x = 1\n");
    const fsProvider = new GxFileSystemProvider();
    const provider = new GxCallHierarchyProvider(fsProvider);

    const item = await provider.prepareCallHierarchy(
      doc,
      new vscode.Position(0, 0),
      NO_TOKEN,
    );

    assert.ok(item, "expected CallHierarchyItem for current document object");
    assert.ok(item.name.startsWith("OrderSave"));
    assert.strictEqual(item.detail, "Procedure");
    assert.strictEqual(item.uri.toString(), doc.uri.toString());
  });

  test("prepareCallHierarchy, incoming, and outgoing resolve local Sub calls with zero network requests", async () => {
    const source = [
      "do 'ValidateInput'",
      "",
      "Event 'Enter'",
      "    do 'ValidateInput'",
      "Endevent",
      "",
      "Sub 'ValidateInput'",
      "    do 'HelperA'",
      "    do 'HelperB'",
      "    do 'HelperA'",
      "Endsub",
      "",
      "Sub 'HelperA'",
      "    &ok = true",
      "Endsub",
      "",
      "Sub 'HelperB'",
      "    do 'HelperA'",
      "Endsub",
    ].join("\n");
    const doc = await openShadowGxDoc("LocalSubProc", source);
    const fsProvider = new GxFileSystemProvider();

    (fsProvider as any).queryObjects = async () => {
      throw new Error("queryObjects must not be called for local Sub");
    };
    (fsProvider as any).callMcpTool = async () => {
      throw new Error("callMcpTool must not be called for local Sub");
    };

    const provider = new GxCallHierarchyProvider(fsProvider);

    // Prepare from `do 'ValidateInput'` on line 0
    const preparedFromDo = await provider.prepareCallHierarchy(
      doc,
      new vscode.Position(0, 6),
      NO_TOKEN,
    );
    assert.ok(preparedFromDo, "expected local Sub item from `do` call");
    assert.strictEqual(preparedFromDo.name, "ValidateInput");
    assert.strictEqual(preparedFromDo.detail, "Sub");
    assert.strictEqual(preparedFromDo.selectionRange.start.line, 6);

    // Prepare from `Sub 'HelperA'` declaration on line 12
    const preparedFromDecl = await provider.prepareCallHierarchy(
      doc,
      new vscode.Position(12, 7),
      NO_TOKEN,
    );
    assert.ok(preparedFromDecl, "expected local Sub item from `Sub` declaration");
    assert.strictEqual(preparedFromDecl.name, "HelperA");
    assert.strictEqual(preparedFromDecl.detail, "Sub");
    assert.strictEqual(preparedFromDecl.selectionRange.start.line, 12);

    // Incoming calls for ValidateInput: top-level (line 0) and Event 'Enter' (line 3)
    const validateIncoming = await provider.provideCallHierarchyIncomingCalls(
      preparedFromDo,
      NO_TOKEN,
    );
    assert.strictEqual(validateIncoming.length, 2);
    assert.strictEqual(validateIncoming[0].fromRanges[0].start.line, 0);
    assert.strictEqual(validateIncoming[1].from.name, "Enter");
    assert.strictEqual(validateIncoming[1].from.detail, "Event");
    assert.strictEqual(validateIncoming[1].fromRanges[0].start.line, 3);

    // Outgoing calls from ValidateInput: HelperA (lines 7, 9) and HelperB (line 8)
    const validateOutgoing = await provider.provideCallHierarchyOutgoingCalls(
      preparedFromDo,
      NO_TOKEN,
    );
    assert.strictEqual(validateOutgoing.length, 2);
    assert.strictEqual(validateOutgoing[0].to.name, "HelperA");
    assert.strictEqual(validateOutgoing[0].to.selectionRange.start.line, 12);
    assert.deepStrictEqual(
      validateOutgoing[0].fromRanges.map((r) => r.start.line),
      [7, 9],
    );
    assert.strictEqual(validateOutgoing[1].to.name, "HelperB");
    assert.deepStrictEqual(
      validateOutgoing[1].fromRanges.map((r) => r.start.line),
      [8],
    );

    // Incoming calls for HelperA: ValidateInput (lines 7, 9) and HelperB (line 17)
    const helperIncoming = await provider.provideCallHierarchyIncomingCalls(
      preparedFromDecl,
      NO_TOKEN,
    );
    assert.strictEqual(helperIncoming.length, 2);
    assert.strictEqual(helperIncoming[0].from.name, "ValidateInput");
    assert.deepStrictEqual(
      helperIncoming[0].fromRanges.map((r) => r.start.line),
      [7, 9],
    );
    assert.strictEqual(helperIncoming[1].from.name, "HelperB");
    assert.deepStrictEqual(
      helperIncoming[1].fromRanges.map((r) => r.start.line),
      [17],
    );
  });

  test("provideCallHierarchyIncomingCalls calls genexus_impact up/depth=1 and resolves call-site fromRanges via batched genexus_read", async () => {
    GxUriParser.configureShadowRoot(undefined);
    const fsProvider = new GxFileSystemProvider();
    const mcpCalls: { tool: string; args: any }[] = [];
    const warnings: string[] = [];

    (fsProvider as any).callMcpTool = async (tool: string, args: any) => {
      mcpCalls.push({ tool, args });
      if (tool === "genexus_impact") {
        return {
          status: "ok",
          code: "ImpactComputed",
          target: "CalcInvoice",
          result: {
            root: { name: "CalcInvoice", type: "Procedure" },
            direction: "up",
            affected: [
              { name: "OrderConfirm", type: "Procedure", depth: 1 },
              { name: "InvoicePanel", type: "WebPanel", depth: 1 },
              { name: "BrokenCaller", type: "Procedure", depth: 1 },
              { name: "MissingSourceCaller", type: "Procedure", depth: 1 },
            ],
            fieldTrust: "complete",
          },
        };
      }
      if (tool === "genexus_read") {
        return {
          results: [
            {
              object: "Procedure:OrderConfirm",
              source: "// header\nCalcInvoice.Call(&OrderId)\nCalcInvoice(&OrderId)",
            },
            {
              object: "WebPanel:InvoicePanel",
              isBase64: true,
              source: Buffer.from("Event 'Save'\n    CalcInvoice.Call(&Id)\nEndevent", "utf8").toString("base64"),
            },
            {
              object: "Procedure:BrokenCaller",
              error: "Object locked",
              source: "CalcInvoice.Call()",
            },
          ],
        };
      }
      throw new Error(`Unexpected tool: ${tool}`);
    };

    const provider = new GxCallHierarchyProvider(fsProvider, (msg) =>
      warnings.push(msg),
    );
    const rootItem = new vscode.CallHierarchyItem(
      vscode.SymbolKind.Method,
      "CalcInvoice",
      "Procedure",
      vscode.Uri.parse("gxkb18:/Procedure/CalcInvoice.gx"),
      new vscode.Range(0, 0, 0, 0),
      new vscode.Range(0, 0, 0, 0),
    );

    const incoming = await provider.provideCallHierarchyIncomingCalls(
      rootItem,
      NO_TOKEN,
    );

    assert.strictEqual(warnings.length, 0, "complete fieldTrust must not warn");
    assert.strictEqual(mcpCalls.length, 2);
    assert.strictEqual(mcpCalls[0].tool, "genexus_impact");
    assert.deepStrictEqual(mcpCalls[0].args, {
      name: "CalcInvoice",
      type: "Procedure",
      direction: "up",
      maxDepth: 1,
    });
    assert.strictEqual(mcpCalls[1].tool, "genexus_read");
    assert.strictEqual(mcpCalls[1].args.part, "Source");
    assert.deepStrictEqual(mcpCalls[1].args.targets, [
      "Procedure:OrderConfirm",
      "WebPanel:InvoicePanel",
      "Procedure:BrokenCaller",
      "Procedure:MissingSourceCaller",
    ]);

    assert.strictEqual(incoming.length, 4);
    assert.strictEqual(incoming[0].from.name, "OrderConfirm");
    assert.strictEqual(incoming[0].from.detail, "Procedure");
    assert.deepStrictEqual(
      incoming[0].fromRanges.map((r) => r.start.line),
      [1, 2],
    );

    assert.strictEqual(incoming[1].from.name, "InvoicePanel");
    assert.strictEqual(incoming[1].from.detail, "WebPanel");
    assert.strictEqual(incoming[1].fromRanges.length, 1);
    assert.strictEqual(incoming[1].fromRanges[0].start.line, 1);
    assert.strictEqual(incoming[1].fromRanges[0].start.character, 4);

    // Per-item error and missing result fall back to (0, 0)
    assert.strictEqual(incoming[2].from.name, "BrokenCaller");
    assert.strictEqual(incoming[2].fromRanges[0].start.line, 0);
    assert.strictEqual(incoming[2].fromRanges[0].start.character, 0);

    assert.strictEqual(incoming[3].from.name, "MissingSourceCaller");
    assert.strictEqual(incoming[3].fromRanges[0].start.line, 0);
    assert.strictEqual(incoming[3].fromRanges[0].start.character, 0);
  });

  test("provideCallHierarchyIncomingCalls caps source scanning at 50 callers in chunks of 10 and returns (0,0) for overflow", async () => {
    GxUriParser.configureShadowRoot(undefined);
    const fsProvider = new GxFileSystemProvider();
    const totalCallers = 55;
    const affected = Array.from({ length: totalCallers }, (_, i) => ({
      name: `Caller${String(i).padStart(2, "0")}`,
      type: "Procedure",
      depth: 1,
    }));

    const readChunks: string[][] = [];
    (fsProvider as any).callMcpTool = async (tool: string, args: any) => {
      if (tool === "genexus_impact") {
        return { result: { affected, fieldTrust: "complete" } };
      }
      if (tool === "genexus_read") {
        readChunks.push(args.targets);
        assert.ok(args.targets.length <= 10, "batch chunk must not exceed 10");
        return {
          results: (args.targets as string[]).map((target) => ({
            object: target,
            source: "// line0\nHubProc.Call()",
          })),
        };
      }
      throw new Error(`Unexpected tool: ${tool}`);
    };

    const provider = new GxCallHierarchyProvider(fsProvider);
    const rootItem = new vscode.CallHierarchyItem(
      vscode.SymbolKind.Method,
      "HubProc",
      "Procedure",
      vscode.Uri.parse("gxkb18:/Procedure/HubProc.gx"),
      new vscode.Range(0, 0, 0, 0),
      new vscode.Range(0, 0, 0, 0),
    );

    const incoming = await provider.provideCallHierarchyIncomingCalls(
      rootItem,
      NO_TOKEN,
    );

    assert.strictEqual(readChunks.length, 5, "expected 5 chunks of 10 for 50 scanned callers");
    assert.strictEqual(
      readChunks.reduce((sum, chunk) => sum + chunk.length, 0),
      50,
    );
    assert.strictEqual(incoming.length, totalCallers);

    // First 50 have real line-1 ranges
    for (let i = 0; i < 50; i++) {
      assert.strictEqual(incoming[i].fromRanges[0].start.line, 1);
    }
    // Last 5 overflow callers have (0, 0) fallback ranges
    for (let i = 50; i < totalCallers; i++) {
      assert.strictEqual(incoming[i].fromRanges[0].start.line, 0);
      assert.strictEqual(incoming[i].fromRanges[0].start.character, 0);
    }
  });

  test("provideCallHierarchyOutgoingCalls calls genexus_impact down/depth=1 and scans active open document without genexus_read", async () => {
    const doc = await openShadowGxDoc(
      "MainProc",
      ["// start", "StepOne.Call(&a)", "StepTwo.Call(&b)", "StepOne(&c)"].join("\n"),
    );
    const fsProvider = new GxFileSystemProvider();
    const mcpCalls: { tool: string; args: any }[] = [];

    (fsProvider as any).callMcpTool = async (tool: string, args: any) => {
      mcpCalls.push({ tool, args });
      if (tool === "genexus_impact") {
        return {
          status: "ok",
          result: {
            affected: [
              { name: "StepOne", type: "Procedure", depth: 1 },
              { name: "StepTwo", type: "Transaction", depth: 1 },
            ],
            fieldTrust: "complete",
          },
        };
      }
      throw new Error(`Unexpected tool: ${tool}`);
    };

    const provider = new GxCallHierarchyProvider(fsProvider);
    const rootItem = new vscode.CallHierarchyItem(
      vscode.SymbolKind.Method,
      "MainProc",
      "Procedure",
      doc.uri,
      new vscode.Range(0, 0, 0, 0),
      new vscode.Range(0, 0, 0, 0),
    );

    const outgoing = await provider.provideCallHierarchyOutgoingCalls(
      rootItem,
      NO_TOKEN,
    );

    assert.strictEqual(mcpCalls.length, 1, "must not call genexus_read when caller doc is open");
    assert.strictEqual(mcpCalls[0].tool, "genexus_impact");
    assert.deepStrictEqual(mcpCalls[0].args, {
      name: "MainProc",
      type: "Procedure",
      direction: "down",
      maxDepth: 1,
    });

    assert.strictEqual(outgoing.length, 2);
    assert.strictEqual(outgoing[0].to.name, "StepOne");
    assert.strictEqual(outgoing[0].to.detail, "Procedure");
    assert.deepStrictEqual(
      outgoing[0].fromRanges.map((r) => r.start.line),
      [1, 3],
    );

    assert.strictEqual(outgoing[1].to.name, "StepTwo");
    assert.strictEqual(outgoing[1].to.detail, "Transaction");
    assert.deepStrictEqual(
      outgoing[1].fromRanges.map((r) => r.start.line),
      [2],
    );
  });

  test("provideCallHierarchyOutgoingCalls fetches source via genexus_read for recursive non-open nodes", async () => {
    GxUriParser.configureShadowRoot(undefined);
    const fsProvider = new GxFileSystemProvider();
    const toolsCalled: string[] = [];

    (fsProvider as any).callMcpTool = async (tool: string, args: any) => {
      toolsCalled.push(tool);
      if (tool === "genexus_impact") {
        return {
          result: {
            affected: [{ name: "LeafProc", type: "Procedure", depth: 1 }],
            fieldTrust: "complete",
          },
        };
      }
      if (tool === "genexus_read") {
        assert.deepStrictEqual(args.targets, ["Procedure:MidProc"]);
        return {
          results: [
            {
              object: "Procedure:MidProc",
              source: "// mid\n// line1\nLeafProc.Call()",
            },
          ],
        };
      }
      throw new Error(`Unexpected tool: ${tool}`);
    };

    const provider = new GxCallHierarchyProvider(fsProvider);
    const nestedItem = new vscode.CallHierarchyItem(
      vscode.SymbolKind.Method,
      "MidProc",
      "Procedure",
      vscode.Uri.parse("gxkb18:/Procedure/MidProc.gx"),
      new vscode.Range(0, 0, 0, 0),
      new vscode.Range(0, 0, 0, 0),
    );

    const outgoing = await provider.provideCallHierarchyOutgoingCalls(
      nestedItem,
      NO_TOKEN,
    );

    assert.deepStrictEqual(toolsCalled, ["genexus_impact", "genexus_read"]);
    assert.strictEqual(outgoing.length, 1);
    assert.strictEqual(outgoing[0].to.name, "LeafProc");
    assert.strictEqual(outgoing[0].fromRanges[0].start.line, 2);
  });

  test("surfaces partial coverage warning when genexus_impact returns non-complete fieldTrust", async () => {
    GxUriParser.configureShadowRoot(undefined);
    const fsProvider = new GxFileSystemProvider();
    const warnings: string[] = [];

    (fsProvider as any).callMcpTool = async (tool: string) => {
      if (tool === "genexus_impact") {
        return {
          status: "ok",
          result: {
            affected: [{ name: "CallerA", type: "Procedure", depth: 1 }],
            fieldTrust: "partial:sdk-fallback",
            coverageNote: "Caller edges were augmented from SDK references.",
          },
        };
      }
      return {
        results: [{ object: "Procedure:CallerA", source: "TargetProc.Call()" }],
      };
    };

    const provider = new GxCallHierarchyProvider(fsProvider, (msg) =>
      warnings.push(msg),
    );
    const item = new vscode.CallHierarchyItem(
      vscode.SymbolKind.Method,
      "TargetProc",
      "Procedure",
      vscode.Uri.parse("gxkb18:/Procedure/TargetProc.gx"),
      new vscode.Range(0, 0, 0, 0),
      new vscode.Range(0, 0, 0, 0),
    );

    const incoming = await provider.provideCallHierarchyIncomingCalls(
      item,
      NO_TOKEN,
    );

    assert.strictEqual(incoming.length, 1, "partial coverage must still return available callers");
    assert.strictEqual(warnings.length, 1, "expected one partial coverage notice");
    assert.ok(warnings[0].includes("partial:sdk-fallback"));
    assert.ok(warnings[0].includes("SDK references"));
  });

  test("respects CancellationToken: aborts in-flight genexus_read chunk and logs zero errors/warnings", async () => {
    GxUriParser.configureShadowRoot(undefined);
    const fsProvider = new GxFileSystemProvider();
    const affected = Array.from({ length: 30 }, (_, i) => ({
      name: `Caller${i}`,
      type: "Procedure",
      depth: 1,
    }));

    const tokenSource = new vscode.CancellationTokenSource();
    let readCallCount = 0;
    let signalAborted = false;

    const origWarn = Logger.warn;
    const origError = Logger.error;
    const loggedWarnings: string[] = [];
    const loggedErrors: string[] = [];
    (Logger as any).warn = (msg: string) => loggedWarnings.push(msg);
    (Logger as any).error = (msg: string) => loggedErrors.push(msg);

    (fsProvider as any).callMcpTool = async (
      tool: string,
      _args: any,
      _timeout?: number,
      signal?: AbortSignal,
    ) => {
      if (tool === "genexus_impact") {
        assert.ok(signal instanceof AbortSignal);
        return { result: { affected, fieldTrust: "complete" } };
      }
      readCallCount++;
      assert.ok(signal instanceof AbortSignal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            signalAborted = true;
            const err = new Error("MCP request aborted.");
            err.name = "AbortError";
            (err as { code?: string }).code = "ABORT_ERR";
            reject(err);
          },
          { once: true },
        );
        tokenSource.cancel();
      });
    };

    try {
      const provider = new GxCallHierarchyProvider(fsProvider);
      const item = new vscode.CallHierarchyItem(
        vscode.SymbolKind.Method,
        "TargetProc",
        "Procedure",
        vscode.Uri.parse("gxkb18:/Procedure/TargetProc.gx"),
        new vscode.Range(0, 0, 0, 0),
        new vscode.Range(0, 0, 0, 0),
      );

      const incoming = await provider.provideCallHierarchyIncomingCalls(
        item,
        tokenSource.token,
      );

      assert.deepStrictEqual(incoming, []);
      assert.strictEqual(signalAborted, true);
      assert.strictEqual(readCallCount, 1, "must not issue additional chunks after cancel");
      assert.deepStrictEqual(loggedWarnings, []);
      assert.deepStrictEqual(loggedErrors, []);
    } finally {
      (Logger as any).warn = origWarn;
      (Logger as any).error = origError;
      tokenSource.dispose();
    }
  });

  test("returns empty immediately when token is pre-cancelled before MCP calls", async () => {
    const fsProvider = new GxFileSystemProvider();
    let called = false;
    (fsProvider as any).callMcpTool = async () => {
      called = true;
      return {};
    };
    (fsProvider as any).queryObjects = async () => {
      called = true;
      return {};
    };

    const tokenSource = new vscode.CancellationTokenSource();
    tokenSource.cancel();
    try {
      const doc = await openUntitledGxDoc("CalcInvoice.Call()");
      const provider = new GxCallHierarchyProvider(fsProvider);
      const item = new vscode.CallHierarchyItem(
        vscode.SymbolKind.Method,
        "CalcInvoice",
        "Procedure",
        vscode.Uri.parse("gxkb18:/Procedure/CalcInvoice.gx"),
        new vscode.Range(0, 0, 0, 0),
        new vscode.Range(0, 0, 0, 0),
      );

      assert.strictEqual(
        await provider.prepareCallHierarchy(doc, new vscode.Position(0, 2), tokenSource.token),
        undefined,
      );
      assert.deepStrictEqual(
        await provider.provideCallHierarchyIncomingCalls(item, tokenSource.token),
        [],
      );
      assert.deepStrictEqual(
        await provider.provideCallHierarchyOutgoingCalls(item, tokenSource.token),
        [],
      );
      assert.strictEqual(called, false);
    } finally {
      tokenSource.dispose();
    }
  });

  test("notifies user without blocking when prepareCallHierarchy encounters queryObjects exception or error payload", async () => {
    const doc = await openUntitledGxDoc("CalcInvoice.Call(&Id)");
    const fsProvider = new GxFileSystemProvider();
    const shownWarnings: Array<{ message: string; actions: string[] }> = [];
    const loggedErrors: string[] = [];
    const loggedWarns: string[] = [];

    // Spy on showWarningMessage while returning a never-settling promise to prove
    // prepareCallHierarchy returns immediately without blocking on user toast interaction.
    const spyNotifier = new NavigationErrorNotifier(
      {
        showWarningMessage: (message, ...actions) => {
          shownWarnings.push({ message, actions });
          return new Promise<string | undefined>(() => {});
        },
        logError: (msg) => loggedErrors.push(msg),
        logWarn: (msg) => loggedWarns.push(msg),
      },
      { cooldownMs: 0 },
    );

    const provider = new GxCallHierarchyProvider(fsProvider, undefined, spyNotifier);

    (fsProvider as any).queryObjects = async () => {
      throw new Error("Gateway unreachable");
    };
    const fromException = await provider.prepareCallHierarchy(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );
    assert.strictEqual(fromException, undefined);
    assert.strictEqual(loggedErrors.length, 1);
    assert.strictEqual(shownWarnings.length, 1);
    assert.ok(shownWarnings[0].message.includes("CalcInvoice"));
    assert.ok(shownWarnings[0].message.includes("Gateway unreachable"));
    assert.deepStrictEqual(shownWarnings[0].actions, [ACTION_OPEN_OUTPUT_LOG]);

    (fsProvider as any).queryObjects = async () => ({
      status: "Indexing",
      code: "IndexNotReady",
      message: "KB search index is still building",
    });
    const fromIndexNotReady = await provider.prepareCallHierarchy(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );
    assert.strictEqual(fromIndexNotReady, undefined);
    assert.strictEqual(loggedWarns.length, 1);
    assert.strictEqual(shownWarnings.length, 2);
    assert.deepStrictEqual(shownWarnings[1].actions, [
      ACTION_OPEN_OUTPUT_LOG,
      ACTION_REBUILD_KB_INDEX,
    ]);
  });

  test("notifies user when incoming/outgoing Call Hierarchy receives MCP error payload, malformed response, or exception", async () => {
    GxUriParser.configureShadowRoot(undefined);
    const fsProvider = new GxFileSystemProvider();
    const shownWarnings: Array<{ message: string; actions: string[] }> = [];
    const loggedErrors: string[] = [];
    const loggedWarns: string[] = [];

    const notifier = new NavigationErrorNotifier(
      {
        showWarningMessage: async (message, ...actions) => {
          shownWarnings.push({ message, actions });
          return undefined;
        },
        logError: (msg) => loggedErrors.push(msg),
        logWarn: (msg) => loggedWarns.push(msg),
      },
      { cooldownMs: 0 },
    );

    const provider = new GxCallHierarchyProvider(fsProvider, undefined, notifier);
    const item = new vscode.CallHierarchyItem(
      vscode.SymbolKind.Method,
      "TargetProc",
      "Procedure",
      vscode.Uri.parse("gxkb18:/Procedure/TargetProc.gx"),
      new vscode.Range(0, 0, 0, 0),
      new vscode.Range(0, 0, 0, 0),
    );

    // 1. Incoming MCP error payload
    (fsProvider as any).callMcpTool = async () => ({
      status: "error",
      error: "Impact graph unavailable",
    });
    assert.deepStrictEqual(
      await provider.provideCallHierarchyIncomingCalls(item, NO_TOKEN),
      [],
    );

    // 2. Incoming malformed response missing affected array
    (fsProvider as any).callMcpTool = async () => ({
      status: "ok",
      result: {},
    });
    assert.deepStrictEqual(
      await provider.provideCallHierarchyIncomingCalls(item, NO_TOKEN),
      [],
    );

    // 3. Outgoing exception
    (fsProvider as any).callMcpTool = async () => {
      throw new Error("MCP timeout");
    };
    assert.deepStrictEqual(
      await provider.provideCallHierarchyOutgoingCalls(item, NO_TOKEN),
      [],
    );

    assert.strictEqual(loggedWarns.length, 2);
    assert.strictEqual(loggedErrors.length, 1);
    assert.strictEqual(shownWarnings.length, 3);
    assert.ok(shownWarnings[0].message.includes("Impact graph unavailable"));
    assert.ok(shownWarnings[1].message.includes("'affected'"));
    assert.ok(shownWarnings[2].message.includes("MCP timeout"));
  });
});
