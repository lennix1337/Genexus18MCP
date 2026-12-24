import * as assert from "assert";
import * as vscode from "vscode";
import {
  ACTION_OPEN_OUTPUT_LOG,
  ACTION_REBUILD_KB_INDEX,
  INDEX_KB_COMMAND,
  inspectNavigationPayload,
  isIndexNotReadyFailure,
  NavigationErrorNotifier,
} from "../../utils/NavigationErrorNotifier";

function createTestHarness(options?: {
  cooldownMs?: number;
  selection?: string | undefined;
  now?: () => number;
}) {
  const warnings: Array<{ message: string; actions: string[] }> = [];
  const errors: string[] = [];
  const warns: string[] = [];
  const executedCommands: Array<{ command: string; args: unknown[] }> = [];
  let outputLogShownCount = 0;

  const notifier = new NavigationErrorNotifier(
    {
      showWarningMessage: async (message: string, ...actions: string[]) => {
        warnings.push({ message, actions });
        return options?.selection;
      },
      showOutputLog: () => {
        outputLogShownCount++;
      },
      executeCommand: async (command: string, ...args: unknown[]) => {
        executedCommands.push({ command, args });
        return undefined;
      },
      now: options?.now ?? (() => 1000),
      logError: (msg: string) => errors.push(msg),
      logWarn: (msg: string) => warns.push(msg),
    },
    { cooldownMs: options?.cooldownMs },
  );

  return {
    notifier,
    warnings,
    errors,
    warns,
    executedCommands,
    getOutputLogShownCount: () => outputLogShownCount,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

suite("NavigationErrorNotifier", () => {
  test("inspectNavigationPayload classifies MCP error payloads, IndexNotReady envelopes, and malformed responses", () => {
    assert.strictEqual(
      inspectNavigationPayload({ results: [] }, "results"),
      undefined,
    );
    assert.strictEqual(
      inspectNavigationPayload(
        { status: "ok", result: { affected: [] } },
        "affected",
        true,
      ),
      undefined,
    );

    const statusError = inspectNavigationPayload(
      { status: "error", error: "Gateway timed out" },
      "results",
    );
    assert.strictEqual(statusError?.kind, "mcp-error");
    assert.strictEqual(statusError?.indexNotReady, false);
    assert.strictEqual(statusError?.detail, "Gateway timed out");

    const nestedError = inspectNavigationPayload(
      { status: "ok", result: { status: "error", error: { message: "Worker crashed" } } },
      "affected",
      true,
    );
    assert.strictEqual(nestedError?.kind, "mcp-error");
    assert.strictEqual(nestedError?.detail, "Worker crashed");

    const indexNotReady = inspectNavigationPayload(
      { status: "Indexing", code: "IndexNotReady", message: "Index is warming" },
      "results",
    );
    assert.strictEqual(indexNotReady?.kind, "mcp-error");
    assert.strictEqual(indexNotReady?.indexNotReady, true);

    const malformedMissingArray = inspectNavigationPayload(
      { status: "ok" },
      "results",
    );
    assert.strictEqual(malformedMissingArray?.kind, "malformed");
    assert.ok(malformedMissingArray?.detail.includes("'results'"));

    const malformedNull = inspectNavigationPayload(null, "affected", true);
    assert.strictEqual(malformedNull?.kind, "malformed");
    assert.ok(malformedNull?.detail.includes("'affected'"));
  });

  test("isIndexNotReadyFailure detects IndexNotReady codes, indexing/reindexing statuses, and JSON error strings", () => {
    assert.strictEqual(isIndexNotReadyFailure({ code: "IndexNotReady" }), true);
    assert.strictEqual(isIndexNotReadyFailure({ status: "Indexing" }), true);
    assert.strictEqual(isIndexNotReadyFailure({ indexStatus: "Reindexing" }), true);
    assert.strictEqual(
      isIndexNotReadyFailure(
        new Error(JSON.stringify({ code: "IndexNotReady", error: "KB still indexing" })),
      ),
      true,
    );
    assert.strictEqual(isIndexNotReadyFailure(new Error("Gateway timeout")), false);
    assert.strictEqual(isIndexNotReadyFailure({ status: "error", error: "Denied" }), false);
  });

  test("formats warning with McpErrorFormatter, states results are unavailable, and opens output log on click", async () => {
    const harness = createTestHarness({ selection: ACTION_OPEN_OUTPUT_LOG });

    harness.notifier.notifyException(
      "find-references",
      "CustomerId",
      new Error(JSON.stringify({ error: "Gateway timeout", details: "Timed out after 15s" })),
    );

    await flushMicrotasks();

    assert.strictEqual(harness.errors.length, 1);
    assert.strictEqual(harness.warnings.length, 1);
    assert.ok(harness.warnings[0].message.includes("Find All References"));
    assert.ok(harness.warnings[0].message.includes("CustomerId"));
    assert.ok(harness.warnings[0].message.includes("Gateway timeout"));
    assert.ok(harness.warnings[0].message.includes("Timed out after 15s"));
    assert.ok(
      harness.warnings[0].message.toLowerCase().includes("unavailable"),
      "warning must state results are unavailable",
    );
    assert.ok(
      harness.warnings[0].message.toLowerCase().includes("unused"),
      "warning must clarify zero results do not mean unused",
    );
    assert.deepStrictEqual(harness.warnings[0].actions, [ACTION_OPEN_OUTPUT_LOG]);
    assert.strictEqual(harness.getOutputLogShownCount(), 1);
    assert.strictEqual(harness.executedCommands.length, 0);
  });

  test("offers Rebuild KB Index action for IndexNotReady failures and runs nexus-ide.indexKb on click", async () => {
    const harness = createTestHarness({ selection: ACTION_REBUILD_KB_INDEX });
    const failure = inspectNavigationPayload(
      {
        status: "Indexing",
        code: "IndexNotReady",
        message: "Search index is warming up",
      },
      "results",
    );
    assert.ok(failure);

    harness.notifier.notifyPayloadFailure("find-references", "OrderId", failure);

    await flushMicrotasks();

    assert.strictEqual(harness.warns.length, 1);
    assert.strictEqual(harness.warnings.length, 1);
    assert.deepStrictEqual(harness.warnings[0].actions, [
      ACTION_OPEN_OUTPUT_LOG,
      ACTION_REBUILD_KB_INDEX,
    ]);
    assert.strictEqual(harness.executedCommands.length, 1);
    assert.strictEqual(harness.executedCommands[0].command, INDEX_KB_COMMAND);
    assert.strictEqual(harness.getOutputLogShownCount(), 0);
  });

  test("deduplicates repeated warnings within cooldown while still logging every failure", async () => {
    let currentTime = 1_000;
    const harness = createTestHarness({
      cooldownMs: 5_000,
      now: () => currentTime,
    });

    harness.notifier.notifyException(
      "call-hierarchy-incoming",
      "CalcInvoice",
      new Error("Gateway timeout"),
    );
    currentTime = 3_000;
    harness.notifier.notifyException(
      "call-hierarchy-incoming",
      "calcinvoice",
      new Error("Gateway timeout"),
    );
    // Different operation or target is NOT suppressed.
    harness.notifier.notifyException(
      "call-hierarchy-outgoing",
      "CalcInvoice",
      new Error("Gateway timeout"),
    );
    // After cooldown expires, the original key notifies again.
    currentTime = 6_000;
    harness.notifier.notifyException(
      "call-hierarchy-incoming",
      "CalcInvoice",
      new Error("Gateway timeout"),
    );

    await flushMicrotasks();

    assert.strictEqual(harness.errors.length, 4, "every failure must be logged");
    assert.strictEqual(
      harness.warnings.length,
      3,
      "duplicate within cooldown must be suppressed while distinct operation and post-cooldown notify",
    );
  });

  test("stays completely silent on AbortError or cancelled CancellationToken", async () => {
    const harness = createTestHarness();
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";

    harness.notifier.notifyException("find-references", "CustomerId", abortErr);

    const tokenSource = new vscode.CancellationTokenSource();
    tokenSource.cancel();
    try {
      harness.notifier.notifyException(
        "call-hierarchy-prepare",
        "CalcInvoice",
        new Error("Gateway timeout"),
        tokenSource.token,
      );
      const failure = inspectNavigationPayload({ status: "error", error: "Boom" }, "results");
      assert.ok(failure);
      harness.notifier.notifyPayloadFailure(
        "find-references",
        "CustomerId",
        failure,
        tokenSource.token,
      );
    } finally {
      tokenSource.dispose();
    }

    await flushMicrotasks();

    assert.strictEqual(harness.errors.length, 0);
    assert.strictEqual(harness.warns.length, 0);
    assert.strictEqual(harness.warnings.length, 0);
  });
});
