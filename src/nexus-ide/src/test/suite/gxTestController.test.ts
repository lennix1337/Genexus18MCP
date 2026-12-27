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
import {
  DEFAULT_TYPED_QUERY_CONCURRENCY,
  GxFileSystemProvider,
  LIST_OBJECTS_PAGE_META,
} from "../../gxFileSystem";
import { CommandManager, reportGxTestRunSummary } from "../../managers/CommandManager";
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

  test("total discovery failure preserves existing test tree and retries on next runAllTests/runTestByName", async () => {
    const provider = new GxFileSystemProvider();
    let mode: "initial" | "fail" | "recovered" = "initial";
    let listCallCount = 0;

    (provider as any).listObjects = async (options: { typeFilter?: string }) => {
      listCallCount++;
      if (mode === "fail") {
        throw new Error("Gateway starting up");
      }
      if (options.typeFilter === "UnitTest") {
        return mode === "initial"
          ? [{ name: "InitialUnitTest", type: "UnitTest", parentPath: "Core", guid: "g-init" }]
          : [
              { name: "InitialUnitTest", type: "UnitTest", parentPath: "Core", guid: "g-init" },
              { name: "RecoveredUnitTest", type: "UnitTest", parentPath: "Core", guid: "g-rec" },
            ];
      }
      return [];
    };

    const executedTargets: string[] = [];
    (provider as any).callMcpTool = async (_tool: string, args: any) => {
      const targets: string[] = Array.isArray(args.targets) ? args.targets : [args.name];
      executedTargets.push(...targets);
      return {
        status: "Success",
        results: targets.map((name) => ({ name, status: "passed", durationMs: 10 })),
      };
    };

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.total-fail`,
      isWorkspaceTrusted: () => true,
    });

    try {
      const initialResult = await testCtrl.refresh();
      assert.strictEqual(initialResult.status, "ok");
      assert.strictEqual(testCtrl.hasDiscovered, true);
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 1);

      mode = "fail";
      const failResult = await testCtrl.refresh();
      assert.strictEqual(failResult.status, "failed");
      assert.strictEqual(failResult.failedTypes.length, 4);
      assert.ok(failResult.errorMessage?.includes("Gateway starting up"));
      assert.strictEqual(testCtrl.hasDiscovered, false, "Failed refresh must leave discovery eligible for retry");
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 1, "Must preserve previously discovered tests");
      assert.ok(testCtrl.controller.items.get("folder:core"), "Must preserve existing items in controller.items");

      mode = "recovered";
      const beforeRunCalls = listCallCount;
      const runAllSummary = await testCtrl.runAllTests();
      assert.ok(listCallCount > beforeRunCalls, "runAllTests must retry discovery after a failed pass");
      assert.strictEqual(testCtrl.hasDiscovered, true);
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 2);
      assert.strictEqual(runAllSummary.passed, 2);
      assert.ok(executedTargets.includes("RecoveredUnitTest"));

      // Verify runTestByName also retries after a subsequent total failure
      mode = "fail";
      const failAgain = await testCtrl.refresh();
      assert.strictEqual(failAgain.status, "failed");
      assert.strictEqual(testCtrl.hasDiscovered, false);
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 2);

      mode = "recovered";
      executedTargets.length = 0;
      const beforeSingleCalls = listCallCount;
      const singleSummary = await testCtrl.runTestByName("RecoveredUnitTest");
      assert.ok(listCallCount > beforeSingleCalls, "runTestByName must retry discovery after a failed pass");
      assert.strictEqual(testCtrl.hasDiscovered, true);
      assert.strictEqual(singleSummary?.passed, 1);
      assert.deepStrictEqual(executedTargets, ["RecoveredUnitTest"]);
    } finally {
      testCtrl.dispose();
    }
  });

  test("partial discovery failure preserves failing type items while updating succeeding types", async () => {
    const provider = new GxFileSystemProvider();
    let failUnitTests = false;
    let includeNewRestTest = false;

    (provider as any).listObjects = async (options: { typeFilter?: string }) => {
      if (options.typeFilter === "UnitTest") {
        if (failUnitTests) {
          throw new Error("UnitTest query timed out");
        }
        return [{ name: "PreservedUnitTest", type: "UnitTest", parentPath: "Sales", guid: "u-1" }];
      }
      if (options.typeFilter === "RestTest") {
        return includeNewRestTest
          ? [
              { name: "ExistingRestTest", type: "RestTest", parentPath: "API", guid: "r-1" },
              { name: "NewRestTest", type: "RestTest", parentPath: "API", guid: "r-2" },
            ]
          : [{ name: "ExistingRestTest", type: "RestTest", parentPath: "API", guid: "r-1" }];
      }
      return [];
    };

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.partial-fail`,
      isWorkspaceTrusted: () => true,
    });

    try {
      const initial = await testCtrl.refresh();
      assert.strictEqual(initial.status, "ok");
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 2);

      failUnitTests = true;
      includeNewRestTest = true;
      const partial = await testCtrl.refresh();
      assert.strictEqual(partial.status, "partial");
      assert.deepStrictEqual(partial.failedTypes, ["UnitTest"]);
      assert.strictEqual(testCtrl.hasDiscovered, false, "Partial refresh must remain eligible for retry");
      assert.ok(testCtrl.findTestItemByName("PreservedUnitTest"), "Previously discovered failing-type test must be preserved");
      assert.ok(testCtrl.findTestItemByName("ExistingRestTest"), "Existing succeeding-type test must remain");
      assert.ok(testCtrl.findTestItemByName("NewRestTest"), "Newly discovered succeeding-type test must be added");

      // Next ensureDiscovered retries because last pass was partial
      failUnitTests = false;
      const recovered = await testCtrl.ensureDiscovered();
      assert.strictEqual(recovered.status, "ok");
      assert.strictEqual(testCtrl.hasDiscovered, true);
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 3);
    } finally {
      testCtrl.dispose();
    }
  });

  test("ensureDiscovered shares in-flight refresh promise and respects cancellation", async () => {
    const provider = new GxFileSystemProvider();
    let releaseFirstCall!: () => void;
    let listCalls = 0;

    (provider as any).listObjects = async (options: { typeFilter?: string }) => {
      listCalls++;
      if (options.typeFilter === "UnitTest") {
        await new Promise<void>((resolve) => {
          releaseFirstCall = resolve;
        });
        return [{ name: "SharedTest", type: "UnitTest", parentPath: "Core", guid: "s-1" }];
      }
      return [];
    };

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.inflight`,
      isWorkspaceTrusted: () => true,
    });

    const cts = new vscode.CancellationTokenSource();
    try {
      const first = testCtrl.ensureDiscovered();
      const second = testCtrl.ensureDiscovered();
      const thirdCancelled = testCtrl.ensureDiscovered(cts.token);

      cts.cancel();
      const cancelledRes = await thirdCancelled;
      assert.strictEqual(cancelledRes.status, "cancelled");

      releaseFirstCall();
      const [res1, res2] = await Promise.all([first, second]);
      assert.strictEqual(res1.status, "ok");
      assert.strictEqual(res2.status, "ok");
      assert.strictEqual(listCalls, 4, "Concurrent callers must share one discovery pass across the 4 test types");
    } finally {
      cts.dispose();
      testCtrl.dispose();
    }
  });

  test("nexus-ide.runTest discovers on demand for sidebar and single-test runs, offers Retry on failure, and reports all-skipped as non-error", async () => {
    const provider = new GxFileSystemProvider();
    let failDiscovery = false;
    let testStatus: "passed" | "skipped" = "passed";
    const mcpCalls: any[] = [];

    (provider as any).listObjects = async (options: { typeFilter?: string }) => {
      if (failDiscovery) {
        throw new Error("Gateway offline");
      }
      if (options.typeFilter === "UnitTest") {
        return [
          { name: "FreshSidebarTest", type: "UnitTest", parentPath: "Sales", guid: "fs-1" },
          { name: "ActiveObjectTest", type: "UnitTest", parentPath: "Sales", guid: "fs-2" },
        ];
      }
      return [];
    };

    (provider as any).callMcpTool = async (tool: string, args: any) => {
      assert.strictEqual(tool, "genexus_test");
      mcpCalls.push(args);
      const targets: string[] = Array.isArray(args.targets) ? args.targets : [args.name];
      return {
        status: "Success",
        output: `Ran ${targets.join(", ")}`,
        results: targets.map((name) => ({ name, status: testStatus, durationMs: 15 })),
      };
    };

    const commands = new Map<string, (...args: any[]) => any>();
    const infoMessages: string[] = [];
    const warnMessages: string[] = [];
    const errorCalls: Array<{ msg: string; actions: string[] }> = [];
    let nextErrorAction: string | undefined;

    const origRegister = vscode.commands.registerCommand;
    const origInfo = vscode.window.showInformationMessage;
    const origWarn = vscode.window.showWarningMessage;
    const origError = vscode.window.showErrorMessage;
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
    (vscode.window as any).showWarningMessage = async (msg: string) => {
      warnMessages.push(msg);
      return undefined;
    };
    (vscode.window as any).showErrorMessage = async (msg: string, ...actions: string[]) => {
      errorCalls.push({ msg, actions });
      const chosen = nextErrorAction;
      nextErrorAction = undefined;
      if (chosen === "Retry") {
        failDiscovery = false;
      }
      return chosen;
    };
    (vscode.window as any).createOutputChannel = (name: string) => ({
      name,
      appendLine: () => {},
      show: () => {},
      dispose: () => {},
    });

    const createControllerAndCommand = (suffix: string) => {
      const ctrl = new GxTestController(provider, {
        controllerId: `nexus-ide.gxtest.test.${Date.now()}.${suffix}`,
        isWorkspaceTrusted: () => true,
      });
      const context: any = {
        subscriptions: [],
        extensionPath: process.cwd(),
        workspaceState: { get: () => undefined, update: async () => {} },
      };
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
        ctrl,
      );
      cmdManager.register();
      return { ctrl, handler: commands.get("nexus-ide.runTest")! };
    };

    try {
      // 1. Fresh session sidebar run (no active editor, Test Explorer never opened)
      GxUriParser.getActiveGxUri = () => null;
      const freshSidebar = createControllerAndCommand("fresh-sidebar");
      try {
        assert.strictEqual(freshSidebar.ctrl.hasDiscovered, false);
        await freshSidebar.handler();
        assert.strictEqual(freshSidebar.ctrl.hasDiscovered, true);
        assert.strictEqual(freshSidebar.ctrl.getAllDiscoveredTests().length, 2);
        assert.ok(infoMessages.some((m) => m.includes("GXtest suite PASSED (2/2)")));
        assert.strictEqual(warnMessages.length, 0);
        assert.strictEqual(errorCalls.length, 0);
      } finally {
        freshSidebar.ctrl.dispose();
      }

      // 2. Fresh session active test object run (discovers and delegates to GxTestController, not legacy fallback)
      infoMessages.length = 0;
      warnMessages.length = 0;
      errorCalls.length = 0;
      mcpCalls.length = 0;
      const activeUri = GxUriParser.toEditorUri("UnitTest", "ActiveObjectTest", "Source");
      GxUriParser.getActiveGxUri = () => activeUri;
      const freshSingle = createControllerAndCommand("fresh-single");
      try {
        assert.strictEqual(freshSingle.ctrl.hasDiscovered, false);
        await freshSingle.handler();
        assert.strictEqual(freshSingle.ctrl.hasDiscovered, true);
        assert.ok(freshSingle.ctrl.findTestItemByName("ActiveObjectTest"));
        assert.deepStrictEqual(mcpCalls, [{ name: "ActiveObjectTest" }]);
        assert.ok(infoMessages.some((m) => m.includes("Test ActiveObjectTest PASSED!")));
        assert.strictEqual(errorCalls.length, 0);
      } finally {
        freshSingle.ctrl.dispose();
      }

      // 3. Discovery failure during runTest shows error with Retry action and recovers on Retry
      infoMessages.length = 0;
      warnMessages.length = 0;
      errorCalls.length = 0;
      mcpCalls.length = 0;
      failDiscovery = true;
      nextErrorAction = undefined;
      GxUriParser.getActiveGxUri = () => null;
      const failNamedCase = createControllerAndCommand("fail-named");
      try {
        await failNamedCase.handler({ gxName: "NonDiscoveredProc" });
        assert.strictEqual(errorCalls.length, 1);
        assert.ok(errorCalls[0].actions.includes("Retry"));
        assert.strictEqual(mcpCalls.length, 0, "Must not fall back to legacy genexus_test when discovery fails");
      } finally {
        failNamedCase.ctrl.dispose();
      }

      // 4. Discovery failure during sidebar runTest offers Retry and recovers on Retry
      infoMessages.length = 0;
      warnMessages.length = 0;
      errorCalls.length = 0;
      mcpCalls.length = 0;
      failDiscovery = true;
      nextErrorAction = "Retry";
      GxUriParser.getActiveGxUri = () => null;
      const retryCase = createControllerAndCommand("retry-discovery");
      try {
        await retryCase.handler();
        assert.strictEqual(errorCalls.length, 1);
        assert.ok(errorCalls[0].actions.includes("Retry"));
        assert.strictEqual(warnMessages.length, 0, "Must not tell user to open an object when discovery fails");
        assert.strictEqual(retryCase.ctrl.hasDiscovered, true, "Retry action must re-run discovery and succeed");
        assert.ok(infoMessages.some((m) => m.includes("GXtest suite PASSED (2/2)")));
      } finally {
        retryCase.ctrl.dispose();
      }

      // 5. Legacy genexus_test fallback is preserved when discovery succeeds and named object is not a discovered GXtest item
      infoMessages.length = 0;
      warnMessages.length = 0;
      errorCalls.length = 0;
      mcpCalls.length = 0;
      failDiscovery = false;
      const legacyCase = createControllerAndCommand("legacy-fallback");
      try {
        await legacyCase.handler({ gxName: "LegacyCustomObject" });
        assert.strictEqual(legacyCase.ctrl.hasDiscovered, true);
        assert.deepStrictEqual(mcpCalls, [{ name: "LegacyCustomObject" }]);
        assert.ok(infoMessages.some((m) => m.includes("Test LegacyCustomObject PASSED!")));
        assert.strictEqual(errorCalls.length, 0);
      } finally {
        legacyCase.ctrl.dispose();
      }

      // 6. All-skipped notifications for both suite and single-test runs (non-error warning)
      infoMessages.length = 0;
      warnMessages.length = 0;
      errorCalls.length = 0;
      testStatus = "skipped";
      GxUriParser.getActiveGxUri = () => null;
      const skippedCase = createControllerAndCommand("all-skipped");
      try {
        await skippedCase.handler();
        assert.strictEqual(errorCalls.length, 0, "All-skipped suite run must not show error notification");
        assert.ok(
          warnMessages.some((m) => m.includes("skipped") && m.includes("2")),
          `Expected non-error skipped warning for suite, got: ${JSON.stringify(warnMessages)}`,
        );

        warnMessages.length = 0;
        errorCalls.length = 0;
        await skippedCase.handler({ gxName: "ActiveObjectTest" });
        assert.strictEqual(errorCalls.length, 0, "All-skipped single-test run must not show error notification");
        assert.ok(
          warnMessages.some((m) => m.includes("ActiveObjectTest") && m.includes("skipped")),
          `Expected non-error skipped warning for single test, got: ${JSON.stringify(warnMessages)}`,
        );
      } finally {
        skippedCase.ctrl.dispose();
      }

      // 5. Direct reportGxTestRunSummary edge cases (zero-test, cancelled, failure, errorMessage)
      infoMessages.length = 0;
      warnMessages.length = 0;
      errorCalls.length = 0;
      reportGxTestRunSummary({ total: 0, passed: 0, failed: 0, errored: 0, skipped: 0, cancelled: false });
      assert.strictEqual(warnMessages.length, 1);
      assert.strictEqual(errorCalls.length, 0);

      reportGxTestRunSummary({ total: 2, passed: 0, failed: 0, errored: 0, skipped: 2, cancelled: true });
      assert.ok(infoMessages.some((m) => m.includes("cancelled")));
      assert.strictEqual(errorCalls.length, 0);

      reportGxTestRunSummary({ total: 2, passed: 1, failed: 1, errored: 0, skipped: 0, cancelled: false });
      assert.ok(errorCalls.some((c) => c.msg.includes("1 failure(s)")));
    } finally {
      (vscode.commands as any).registerCommand = origRegister;
      (vscode.window as any).showInformationMessage = origInfo;
      (vscode.window as any).showWarningMessage = origWarn;
      (vscode.window as any).showErrorMessage = origError;
      (vscode.window as any).createOutputChannel = origCreateChannel;
      GxUriParser.getActiveGxUri = origGetActive;
    }
  });

  test("discovers all 4 default types concurrently, bounds concurrency for >4 types, and merges out-of-order results deterministically", async () => {
    interface Deferred<T> {
      promise: Promise<T>;
      resolve: (value: T) => void;
      reject: (reason?: unknown) => void;
    }
    const createDeferred = <T>(): Deferred<T> => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    // 1. All 4 default GX_TEST_TYPES must be in flight concurrently before any resolves,
    //    and out-of-order completion/failures must yield deterministic failedTypes, errorMessage, and dedupe order.
    const provider = new GxFileSystemProvider();
    const deferredByType = new Map<string, Deferred<any[]>>();
    const startedTypes: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    (provider as any).listObjects = async (options: { typeFilter?: string }) => {
      const typeFilter = options.typeFilter ?? "";
      startedTypes.push(typeFilter);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const deferred = createDeferred<any[]>();
      deferredByType.set(typeFilter, deferred);
      try {
        return await deferred.promise;
      } finally {
        inFlight--;
      }
    };

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.parallel-default`,
      isWorkspaceTrusted: () => true,
    });

    try {
      const refreshPromise = testCtrl.refresh();
      await Promise.resolve();

      assert.strictEqual(
        startedTypes.length,
        4,
        `Expected all 4 GX_TEST_TYPES in flight concurrently, got: ${JSON.stringify(startedTypes)}`,
      );
      assert.strictEqual(maxInFlight, 4);

      // Complete out of order: RestTest fails first, then UITestSD resolves, then UITest fails, then UnitTest resolves.
      deferredByType.get("RestTest")!.reject(new Error("RestTest timeout"));
      await Promise.resolve();
      deferredByType.get("UITestSD")!.resolve([
        { name: "SharedDupTest", type: "UITestSD", parentPath: "Core", guid: "shared-guid", description: "from-uitestsd" },
        { name: "SdOnlyTest", type: "UITestSD", parentPath: "Mobile", guid: "sd-1" },
      ]);
      await Promise.resolve();
      deferredByType.get("UITest")!.reject(new Error("UITest timeout"));
      await Promise.resolve();
      deferredByType.get("UnitTest")!.resolve([
        { name: "SharedDupTest", type: "UnitTest", parentPath: "Core", guid: "shared-guid", description: "from-unittest" },
        { name: "UnitOnlyTest", type: "UnitTest", parentPath: "Core", guid: "u-1" },
      ]);

      const result = await refreshPromise;
      assert.strictEqual(result.status, "partial");
      assert.deepStrictEqual(
        result.failedTypes,
        ["UITest", "RestTest"],
        "failedTypes must follow GX_TEST_TYPES order regardless of failure completion order",
      );
      assert.ok(
        result.errorMessage?.includes("UITest"),
        `Expected firstErrorMessage to come from UITest (earlier in GX_TEST_TYPES), got: ${result.errorMessage}`,
      );

      // Deduplication across types must keep the earlier type in GX_TEST_TYPES (UnitTest over UITestSD).
      const sharedItem = testCtrl.findTestItemByName("SharedDupTest");
      assert.ok(sharedItem, "Expected SharedDupTest in discovered items");
      assert.strictEqual(sharedItem!.description, "from-unittest");
      assert.strictEqual(testCtrl.getMetadata(sharedItem!)?.type, "UnitTest");
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 3);
    } finally {
      testCtrl.dispose();
    }

    // 2. Custom testTypes list larger than DEFAULT_TYPED_QUERY_CONCURRENCY must be bounded to 4 workers.
    const boundedProvider = new GxFileSystemProvider();
    const customTypes = ["TypeA", "TypeB", "TypeC", "TypeD", "TypeE", "TypeF", "TypeG"];
    const boundedDeferred = new Map<string, Deferred<any[]>>();
    let boundedInFlight = 0;
    let boundedMaxInFlight = 0;

    (boundedProvider as any).listObjects = async (options: { typeFilter?: string }) => {
      const typeFilter = options.typeFilter ?? "";
      boundedInFlight++;
      boundedMaxInFlight = Math.max(boundedMaxInFlight, boundedInFlight);
      const deferred = createDeferred<any[]>();
      boundedDeferred.set(typeFilter, deferred);
      try {
        return await deferred.promise;
      } finally {
        boundedInFlight--;
      }
    };

    const boundedCtrl = new GxTestController(boundedProvider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.parallel-bounded`,
      testTypes: customTypes,
      isWorkspaceTrusted: () => true,
    });

    try {
      const boundedRefresh = boundedCtrl.refresh();
      await Promise.resolve();

      assert.strictEqual(boundedInFlight, DEFAULT_TYPED_QUERY_CONCURRENCY);
      assert.strictEqual(boundedMaxInFlight, DEFAULT_TYPED_QUERY_CONCURRENCY);
      assert.strictEqual(boundedDeferred.size, DEFAULT_TYPED_QUERY_CONCURRENCY);

      // Release in reverse order as each wave becomes available.
      for (const typeFilter of ["TypeD", "TypeC", "TypeB", "TypeA"]) {
        boundedDeferred.get(typeFilter)!.resolve([
          { name: `${typeFilter}_Test`, type: typeFilter, parentPath: "Suite", guid: `g-${typeFilter}` },
        ]);
        await Promise.resolve();
      }
      // Wait a tick for remaining queued types to start.
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const typeFilter of ["TypeG", "TypeF", "TypeE"]) {
        boundedDeferred.get(typeFilter)!.resolve([
          { name: `${typeFilter}_Test`, type: typeFilter, parentPath: "Suite", guid: `g-${typeFilter}` },
        ]);
        await Promise.resolve();
      }

      const boundedResult = await boundedRefresh;
      assert.strictEqual(boundedResult.status, "ok");
      assert.strictEqual(boundedMaxInFlight, DEFAULT_TYPED_QUERY_CONCURRENCY);
      assert.strictEqual(boundedCtrl.getAllDiscoveredTests().length, customTypes.length);
    } finally {
      boundedCtrl.dispose();
    }
  });

  test("parallel discovery stops claiming remaining types on cancellation and preserves cached tests", async () => {
    const provider = new GxFileSystemProvider();
    const customTypes = ["Type1", "Type2", "Type3", "Type4", "Type5", "Type6"];
    let firstPass = true;
    const secondPassStarted: string[] = [];
    const seenTokens: Array<vscode.CancellationToken | undefined> = [];
    const pendingResolvers: Array<() => void> = [];

    (provider as any).listObjects = async (
      options: { typeFilter?: string },
      _timeoutMs?: number,
      token?: vscode.CancellationToken,
    ) => {
      if (firstPass) {
        return options.typeFilter === "Type1"
          ? [{ name: "CachedBeforeCancel", type: "Type1", parentPath: "Core", guid: "cached-1" }]
          : [];
      }
      secondPassStarted.push(options.typeFilter ?? "");
      seenTokens.push(token);
      await new Promise<void>((resolve) => {
        pendingResolvers.push(resolve);
      });
      return [{ name: `AfterCancel_${options.typeFilter}`, type: options.typeFilter ?? "UnitTest", parentPath: "Core" }];
    };

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.parallel-cancel`,
      testTypes: customTypes,
      isWorkspaceTrusted: () => true,
    });

    const cts = new vscode.CancellationTokenSource();
    try {
      const initial = await testCtrl.refresh();
      assert.strictEqual(initial.status, "ok");
      assert.ok(testCtrl.findTestItemByName("CachedBeforeCancel"));

      firstPass = false;
      const cancelledRefresh = testCtrl.refresh(cts.token);
      await Promise.resolve();

      assert.strictEqual(secondPassStarted.length, DEFAULT_TYPED_QUERY_CONCURRENCY);
      assert.ok(seenTokens.every((t) => t === cts.token), "Every listObjects call must receive the CancellationToken");

      cts.cancel();
      const cancelResult = await cancelledRefresh;
      assert.strictEqual(cancelResult.status, "cancelled");

      // Resolve in-flight stubs after cancellation and verify remaining types are not claimed and tree is intact.
      for (const resolve of pendingResolvers) {
        resolve();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.strictEqual(
        secondPassStarted.length,
        DEFAULT_TYPED_QUERY_CONCURRENCY,
        "Workers must not claim new types after cancellation",
      );
      assert.ok(testCtrl.findTestItemByName("CachedBeforeCancel"), "Previously discovered tests must remain intact");
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 1);
    } finally {
      cts.dispose();
      testCtrl.dispose();
    }
  });

  test("parallel discovery latency tracks slowest type rather than sum of all 4 types", async () => {
    const provider = new GxFileSystemProvider();
    const perTypeDelayMs = 100;
    let inFlight = 0;
    let maxInFlight = 0;

    (provider as any).listObjects = async (options: { typeFilter?: string }) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, perTypeDelayMs));
        return [
          {
            name: `${options.typeFilter}_LatencyTest`,
            type: options.typeFilter ?? "UnitTest",
            parentPath: "Perf",
            guid: `lat-${options.typeFilter}`,
          },
        ];
      } finally {
        inFlight--;
      }
    };

    const testCtrl = new GxTestController(provider, {
      controllerId: `nexus-ide.gxtest.test.${Date.now()}.parallel-latency`,
      isWorkspaceTrusted: () => true,
    });

    try {
      const startMs = Date.now();
      const result = await testCtrl.refresh();
      const elapsedMs = Date.now() - startMs;

      assert.strictEqual(result.status, "ok");
      assert.strictEqual(testCtrl.getAllDiscoveredTests().length, 4);
      assert.strictEqual(maxInFlight, 4, "All 4 default GXtest types should run concurrently");
      assert.ok(
        elapsedMs < perTypeDelayMs * 2.5,
        `Expected parallel discovery (~${perTypeDelayMs}ms) to finish well under sequential sum (${perTypeDelayMs * 4}ms), but took ${elapsedMs}ms`,
      );
    } finally {
      testCtrl.dispose();
    }
  });
});
