import * as assert from "assert";
import * as vscode from "vscode";
import {
  GxTestController,
  MAX_TEST_BATCH_CHARS,
  buildSafeTestBatches,
  extractFolderSegments,
  isSafeTestTarget,
  parseStructuredTestResponse,
} from "../../gxTestController";
import { GxFileSystemProvider, LIST_OBJECTS_PAGE_META } from "../../gxFileSystem";
import { CommandManager } from "../../managers/CommandManager";
import { GxUriParser } from "../../utils/GxUriParser";

suite("GxTestController - Native Test Explorer", () => {
  test("buildSafeTestBatches splits large target lists within the 256-char safe cap", () => {
    assert.strictEqual(isSafeTestTarget("ModuleA.UnitTest_01"), true);
    assert.strictEqual(isSafeTestTarget('Bad"<Exec/>'), false);
    assert.strictEqual(isSafeTestTarget("A".repeat(MAX_TEST_BATCH_CHARS + 1)), false);

    const names = Array.from({ length: 18 }, (_, i) => `Sales_OrderValidation_UnitTest_${String(i + 1).padStart(2, "0")}`);
    const batches = buildSafeTestBatches(names, (n) => n);

    assert.ok(batches.length > 1, "Expected multiple batches for 18 long test names");
    for (const batch of batches) {
      const joined = batch.join(";");
      assert.ok(joined.length <= MAX_TEST_BATCH_CHARS, `Batch exceeded cap: ${joined.length}`);
      assert.strictEqual(isSafeTestTarget(joined), true);
    }
    assert.deepStrictEqual(batches.flat(), names);
  });

  test("extractFolderSegments groups by module/folder path and strips Root Module", () => {
    assert.deepStrictEqual(
      extractFolderSegments({ name: "CalcTaxTest", parentPath: "Root Module/Billing/Tests" }),
      ["Billing", "Tests"],
    );
    assert.deepStrictEqual(
      extractFolderSegments({ name: "CalcTaxTest", path: "Sales/Tests/CalcTaxTest" }),
      ["Sales", "Tests"],
    );
    assert.deepStrictEqual(extractFolderSegments({ name: "RootTest" }), []);
  });

  test("parseStructuredTestResponse requires individual results and reports GXtestNotInstalled", () => {
    const structured = parseStructuredTestResponse(
      {
        status: "Failed",
        output: "MSBuild log",
        results: [
          { name: "TestA", status: "passed", durationMs: 120 },
          { name: "TestB", status: "failed", durationMs: 45, message: "Expected 10 got 5" },
        ],
      },
      ["TestA", "TestB"],
    );

    assert.strictEqual(structured.results.get("testa")?.status, "passed");
    assert.strictEqual(structured.results.get("testa")?.durationMs, 120);
    assert.strictEqual(structured.results.get("testb")?.status, "failed");
    assert.strictEqual(structured.results.get("testb")?.message, "Expected 10 got 5");

    const duplicates = parseStructuredTestResponse({ results: [
      { name: "TestA", status: "failed", durationMs: 5, message: "first" },
      { name: "testa", status: "errored", durationMs: 7, message: "second" },
      { name: "TestA", status: "passed", durationMs: 11 },
    ] }, ["TestA"]);
    assert.deepStrictEqual(duplicates.results.get("testa"), {
      name: "TestA", status: "errored", durationMs: 23, message: "first\nsecond",
    });

    const coarse = parseStructuredTestResponse(
      { status: "Success", output: "Tests execution succeeded" },
      ["LegacyTest"],
    );
    assert.strictEqual(coarse.results.get("legacytest")?.status, "errored");
    assert.match(coarse.results.get("legacytest")?.message ?? "", /No individual result/);
    const partial = parseStructuredTestResponse(
      { status: "Success", results: [{ name: "TestA", status: "passed" }] },
      ["TestA", "TestB"],
    );
    assert.strictEqual(partial.results.get("testa")?.status, "passed");
    assert.strictEqual(partial.results.get("testb")?.status, "errored");

    const missing = parseStructuredTestResponse(
      {
        status: "error",
        error: {
          code: "GXtestNotInstalled",
          message: "GXtest is not installed",
          hint: "Install GXtest for GeneXus 18.",
        },
      },
      ["TestA"],
    );
    assert.strictEqual(missing.errorCode, "GXtestNotInstalled");
    assert.strictEqual(missing.results.get("testa")?.status, "errored");
    assert.ok(missing.errorMessage?.includes("GXtest is not installed"));
  });

  test("discovers GXtest objects grouped by KB folder path with editor URIs and ranges for gutter icons", async () => {
    const provider = new GxFileSystemProvider();
    const listCalls: Array<{ typeFilter?: string; offset?: number }> = [];

    (provider as any).listObjects = async (options: { typeFilter?: string; offset?: number }) => {
      listCalls.push({ typeFilter: options.typeFilter, offset: options.offset });
      if (options.typeFilter === "UnitTest" && (options.offset ?? 0) === 0) {
        const page1: any[] = [
          { name: "OrderTotalTest", type: "UnitTest", parentPath: "Root Module/Sales/UnitTests", guid: "g1" },
        ];
        Object.defineProperty(page1, LIST_OBJECTS_PAGE_META, {
          value: { hasMore: true, nextOffset: 1 },
          enumerable: false,
        });
        return page1;
      }
      if (options.typeFilter === "UnitTest" && options.offset === 1) {
        return [
          { name: "TaxCalcTest", type: "UnitTest", parentPath: "Root Module/Sales/UnitTests", guid: "g2" },
        ];
      }
      if (options.typeFilter === "RestTest") {
        return [
          { name: "CustomerApiTest", type: "RestTest", parentPath: "API", guid: "g3" },
        ];
      }
      return [];
    };

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.discover`,
      isWorkspaceTrusted: () => true,
    });

    try {
      await testCtrl.controller.resolveHandler?.(undefined);

      assert.ok(listCalls.some((c) => c.typeFilter === "UnitTest" && c.offset === 0));
      assert.ok(listCalls.some((c) => c.typeFilter === "UnitTest" && c.offset === 1));
      assert.ok(listCalls.some((c) => c.typeFilter === "UITest"));
      assert.ok(listCalls.some((c) => c.typeFilter === "UITestSD"));
      assert.ok(listCalls.some((c) => c.typeFilter === "RestTest"));

      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 3);

      const salesFolder = testCtrl.controller.items.get("folder:sales");
      assert.ok(salesFolder, "Expected Sales root folder");
      const unitTestsFolder = salesFolder!.children.get("folder:sales/unittests");
      assert.ok(unitTestsFolder, "Expected Sales/UnitTests nested folder");
      assert.strictEqual(unitTestsFolder!.children.size, 2);

      const orderTest = testCtrl.findTestItemByName("OrderTotalTest");
      assert.ok(orderTest, "Expected OrderTotalTest to be indexed by name");
      assert.ok(orderTest!.uri, "Expected workspace URI for gutter play icon");
      assert.ok(orderTest!.range, "Expected range on line 0 for gutter play icon");
      assert.strictEqual(orderTest!.range!.start.line, 0);
    } finally {
      testCtrl.dispose();
    }
  });

  test("executes folder subtrees in batches, reports per-test states, and stops on cancellation", async () => {
    const provider = new GxFileSystemProvider();
    const longTests = Array.from({ length: 12 }, (_, i) => ({
      name: `Billing_InvoiceValidation_UnitTest_${String(i + 1).padStart(2, "0")}`,
      type: "UnitTest",
      parentPath: "Billing",
      guid: `guid-${i}`,
    }));

    (provider as any).listObjects = async (options: { typeFilter?: string }) =>
      options.typeFilter === "UnitTest" ? longTests : [];

    const mcpCalls: any[] = [];
    const cts = new vscode.CancellationTokenSource();

    (provider as any).callMcpTool = async (tool: string, args: any) => {
      assert.strictEqual(tool, "genexus_test");
      mcpCalls.push(args);
      const targets: string[] = Array.isArray(args.targets) ? args.targets : [args.name];
      // Cancel before the response is delivered, so no test is marked passed.
      if (mcpCalls.length === 1) {
        cts.cancel();
      }
      return {
        status: "Failed",
        output: `Ran ${targets.length} tests`,
        results: targets.map((name, idx) => ({
          name,
          status: idx === 0 ? "failed" : "passed",
          durationMs: 25 + idx,
          message: idx === 0 ? "Assertion failed: total mismatch" : undefined,
        })),
      };
    };

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.cancel`,
      isWorkspaceTrusted: () => true,
    });

    try {
      await testCtrl.refresh();
      const billingFolder = testCtrl.controller.items.get("folder:billing");
      assert.ok(billingFolder, "Expected Billing folder");

      const request = new vscode.TestRunRequest([billingFolder!], undefined, testCtrl.runProfile);
      const summary = await testCtrl.executeRunRequest(request, cts.token);

      assert.strictEqual(mcpCalls.length, 1, "Must stop remaining batches once cancelled");
      assert.strictEqual(summary.cancelled, true);
      assert.strictEqual(summary.total, 12);
      assert.strictEqual(summary.failed, 0);
      assert.strictEqual(summary.passed, 0);
      assert.strictEqual(summary.skipped, summary.total);
      assert.strictEqual(
        summary.passed + summary.failed + summary.errored + summary.skipped,
        summary.total,
      );
    } finally {
      cts.dispose();
      testCtrl.dispose();
    }
  });

  test("refuses to spawn GXtest in untrusted workspaces and handles GXtestNotInstalled cleanly", async () => {
    const provider = new GxFileSystemProvider();
    let mcpCalled = false;

    (provider as any).listObjects = async (options: { typeFilter?: string }) =>
      options.typeFilter === "UnitTest"
        ? [{ name: "UntrustedTest", type: "UnitTest", parentPath: "Core", guid: "u1" }]
        : [];
    (provider as any).callMcpTool = async () => {
      mcpCalled = true;
      return { status: "Success" };
    };

    const untrustedCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.untrusted`,
      isWorkspaceTrusted: () => false,
    });

    try {
      await untrustedCtrl.refresh();
      const summary = await untrustedCtrl.runAllTests();
      assert.strictEqual(mcpCalled, false, "Must never call genexus_test in untrusted workspace");
      assert.strictEqual(summary.errorCode, "UntrustedWorkspace");
      assert.strictEqual(summary.errored, 1);
    } finally {
      untrustedCtrl.dispose();
    }

    (provider as any).callMcpTool = async () => ({
      status: "error",
      error: {
        code: "GXtestNotInstalled",
        message: "GXtest is not installed",
        hint: "Install GXtest for GeneXus 18.",
      },
    });

    const missingCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.missing`,
      isWorkspaceTrusted: () => true,
    });

    try {
      await missingCtrl.refresh();
      const summary = await missingCtrl.runAllTests();
      assert.strictEqual(summary.errorCode, "GXtestNotInstalled");
      assert.strictEqual(summary.errored, 1);
      assert.ok(summary.errorMessage?.includes("GXtest is not installed"));
    } finally {
      missingCtrl.dispose();
    }
  });

  test("nexus-ide.runTest delegates discovered tests to GxTestController and writes raw output", async () => {
    const provider = new GxFileSystemProvider();
    (provider as any).listObjects = async (options: { typeFilter?: string }) =>
      options.typeFilter === "UnitTest"
        ? [{ name: "MyDiscoveredTest", type: "UnitTest", parentPath: "Sales", guid: "d1" }]
        : [];
    (provider as any).callMcpTool = async () => ({
      status: "Success",
      output: "Raw MSBuild GXtest output",
      results: [{ name: "MyDiscoveredTest", status: "passed", durationMs: 88 }],
    });

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.delegate`,
      isWorkspaceTrusted: () => true,
    });

    const commands = new Map<string, (...args: any[]) => any>();
    const infoMessages: string[] = [];
    const appendedLines: string[] = [];
    const origRegister = vscode.commands.registerCommand;
    const origInfo = vscode.window.showInformationMessage;
    const origCreateChannel = vscode.window.createOutputChannel;
    const origGetActive = GxUriParser.getActiveGxUri;

    (vscode.commands as any).registerCommand = (id: string, cb: any) => {
      commands.set(id, cb);
      return { dispose: () => {} };
    };
    (vscode.window as any).showInformationMessage = async (msg: string) => {
      infoMessages.push(msg);
      return undefined;
    };
    (vscode.window as any).createOutputChannel = (name: string) => ({
      name,
      appendLine: (line: string) => appendedLines.push(line),
      show: () => {},
      dispose: () => {},
    });
    GxUriParser.getActiveGxUri = () => null;

    try {
      await testCtrl.refresh();
      const context: any = { subscriptions: [], extensionPath: process.cwd(), workspaceState: { get: () => undefined, update: async () => {} } };
      const cmdManager = new CommandManager(
        context,
        provider,
        { refresh: () => {} } as any,
        { refreshAll: async () => {} } as any,
        {} as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        testCtrl,
      );
      cmdManager.register();

      const runTestHandler = commands.get("nexus-ide.runTest")!;
      await runTestHandler({ gxName: "MyDiscoveredTest" });

      assert.ok(infoMessages.some((m) => m.includes("MyDiscoveredTest PASSED")));
      assert.ok(appendedLines.some((l) => l.includes("Raw MSBuild GXtest output")));

      // Invoking with no active object (Action Center button) runs all discovered tests
      infoMessages.length = 0;
      await runTestHandler();
      assert.ok(infoMessages.some((m) => m.includes("GXtest suite PASSED (1/1)")));
    } finally {
      (vscode.commands as any).registerCommand = origRegister;
      (vscode.window as any).showInformationMessage = origInfo;
      (vscode.window as any).createOutputChannel = origCreateChannel;
      GxUriParser.getActiveGxUri = origGetActive;
      testCtrl.dispose();
    }
  });
});
