import * as assert from "assert";
import * as vscode from "vscode";
import {
  getGatewayFailureMessage,
  runLifecycleCommand,
  runMcpCommand,
  stringifyGatewayResult,
} from "../../managers/CommandRunner";
import { GxMcpToolError } from "../../utils/McpErrorFormatter";

function createFakeChannel(name = "GeneXus Build") {
  const lines: string[] = [];
  let shown = 0;
  const channel: vscode.OutputChannel & { lines: string[]; getShown: () => number } = {
    name,
    lines,
    getShown: () => shown,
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
      lines.length = 0;
    },
    show() {
      shown += 1;
    },
    hide() {},
    dispose() {},
  };
  return channel;
}

suite("CommandRunner", () => {
  test("getGatewayFailureMessage detects empty responses, failure statuses, structured errors, and JSON error strings", () => {
    assert.strictEqual(
      getGatewayFailureMessage("Build KB failed", null),
      "Build KB failed: Empty response from Gateway.",
    );
    assert.strictEqual(
      getGatewayFailureMessage("Build KB failed", undefined),
      "Build KB failed: Empty response from Gateway.",
    );
    assert.strictEqual(
      getGatewayFailureMessage("Read failed", "plain text resource body"),
      undefined,
    );
    assert.strictEqual(
      getGatewayFailureMessage("Build KB failed", { status: "succeeded", output: "OK" }),
      undefined,
    );

    const structured = getGatewayFailureMessage("Reorg failed", {
      status: "error",
      error: { code: "DbLocked", message: "Database is locked", hint: "Retry later" },
    });
    assert.ok(structured?.includes("Reorg failed"));
    assert.ok(structured?.includes("Database is locked"));
    assert.ok(structured?.includes("Hint: Retry later"));

    const failedStatus = getGatewayFailureMessage("Build KB failed", {
      status: "failed",
      summary: "2 compilation errors",
    });
    assert.strictEqual(failedStatus, "Build KB failed: 2 compilation errors");

    const jsonStringError = getGatewayFailureMessage(
      "Read failed",
      JSON.stringify({ isError: true, error: "Resource not found" }),
    );
    assert.ok(jsonStringError?.includes("Read failed"));
    assert.ok(jsonStringError?.includes("Resource not found"));
  });

  test("stringifyGatewayResult handles primitives, objects, and circular references", () => {
    assert.strictEqual(stringifyGatewayResult(undefined), "");
    assert.strictEqual(stringifyGatewayResult(null), "");
    assert.strictEqual(stringifyGatewayResult("raw text"), "raw text");
    assert.strictEqual(stringifyGatewayResult({ message: "Done" }), "Done");
    assert.strictEqual(stringifyGatewayResult({ output: "Compiled" }), "Compiled");
    assert.strictEqual(stringifyGatewayResult({ error: "Boom" }), "Boom");
    assert.strictEqual(stringifyGatewayResult({ count: 3 }), '{\n  "count": 3\n}');

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.strictEqual(typeof stringifyGatewayResult(circular), "string");
  });

  test("runLifecycleCommand logs output, shows progress, and formats failures and thrown exceptions", async () => {
    const origWithProgress = vscode.window.withProgress;
    const origShowInfo = vscode.window.showInformationMessage;
    const origShowError = vscode.window.showErrorMessage;

    const progressTitles: string[] = [];
    const infoMessages: string[] = [];
    const errorMessages: string[] = [];

    (vscode.window as any).withProgress = async (
      opts: vscode.ProgressOptions,
      task: () => Promise<any>,
    ) => {
      progressTitles.push(String(opts.title));
      return task();
    };
    (vscode.window as any).showInformationMessage = async (msg: string) => {
      infoMessages.push(msg);
      return undefined;
    };
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errorMessages.push(msg);
      return undefined;
    };

    try {
      const channel = createFakeChannel();

      // 1. Success path
      const okOutcome = await runLifecycleCommand({
        title: "GeneXus: Building KB...",
        failurePrefix: "Build KB failed",
        successMessage: "Build KB completed!",
        startLogLine: "[Build] Starting incremental Build KB...",
        outputChannel: channel,
        execute: async () => ({ status: "succeeded", output: "0 errors, 0 warnings" }),
      });
      assert.strictEqual(okOutcome.ok, true);
      assert.strictEqual(channel.getShown(), 1);
      assert.deepStrictEqual(progressTitles, ["GeneXus: Building KB..."]);
      assert.deepStrictEqual(infoMessages, ["Build KB completed!"]);
      assert.strictEqual(errorMessages.length, 0);
      assert.ok(channel.lines.some((line) => line.includes("Starting incremental Build KB")));
      assert.ok(channel.lines.some((line) => line.includes("0 errors, 0 warnings")));

      // 2. Failure payload path
      const failOutcome = await runLifecycleCommand({
        title: "Checking and Installing Database (Reorg)...",
        failurePrefix: "Reorganization failed",
        successMessage: "Reorganization successful.",
        outputChannel: channel,
        execute: async () => ({
          status: "error",
          error: { code: "ReorgConflict", message: "Table lock detected" },
        }),
      });
      assert.strictEqual(failOutcome.ok, false);
      assert.strictEqual(errorMessages.length, 1);
      assert.ok(errorMessages[0].includes("Reorganization failed"));
      assert.ok(errorMessages[0].includes("Table lock detected"));
      assert.ok(channel.lines.some((line) => line.includes("Table lock detected")));

      // 3. Thrown exception path
      const errOutcome = await runLifecycleCommand({
        title: "Checking and Installing Database (Reorg)...",
        failurePrefix: "Reorganization failed",
        successMessage: "Reorganization successful.",
        outputChannel: channel,
        execute: async () => {
          throw new GxMcpToolError({
            status: "error",
            error: { code: "GatewayDown", message: "Gateway disconnected" },
          });
        },
      });
      assert.strictEqual(errOutcome.ok, false);
      assert.strictEqual(errorMessages.length, 2);
      assert.ok(errorMessages[1].includes("Reorganization failed"));
      assert.ok(errorMessages[1].includes("Gateway disconnected"));
    } finally {
      (vscode.window as any).withProgress = origWithProgress;
      (vscode.window as any).showInformationMessage = origShowInfo;
      (vscode.window as any).showErrorMessage = origShowError;
    }
  });

  test("runMcpCommand wraps calls in progress, returns value on success, and handles error payloads and exceptions", async () => {
    const origWithProgress = vscode.window.withProgress;
    const origShowError = vscode.window.showErrorMessage;

    const progressTitles: string[] = [];
    const errorMessages: string[] = [];

    (vscode.window as any).withProgress = async (
      opts: vscode.ProgressOptions,
      task: () => Promise<any>,
    ) => {
      progressTitles.push(String(opts.title));
      return task();
    };
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errorMessages.push(msg);
      return undefined;
    };

    try {
      const channel = createFakeChannel();

      const okResult = await runMcpCommand({
        title: "GeneXus: Reading MCP resource genexus://kb/info...",
        failurePrefix: "Failed to read MCP resource",
        outputChannel: channel,
        execute: async () => ({ kb: "DemoKB" }),
      });
      assert.strictEqual(okResult.ok, true);
      if (okResult.ok) {
        assert.deepStrictEqual(okResult.value, { kb: "DemoKB" });
      }
      assert.strictEqual(errorMessages.length, 0);

      const payloadErr = await runMcpCommand({
        title: "GeneXus: Reading MCP resource genexus://missing...",
        failurePrefix: "Failed to read MCP resource",
        outputChannel: channel,
        execute: async () => ({ isError: true, error: "Resource missing" }),
      });
      assert.strictEqual(payloadErr.ok, false);
      assert.strictEqual(errorMessages.length, 1);
      assert.ok(errorMessages[0].includes("Resource missing"));
      assert.ok(channel.lines.some((line) => line.includes("Resource missing")));

      const thrownErr = await runMcpCommand({
        title: "GeneXus: Running MCP prompt review...",
        failurePrefix: "Failed to run MCP prompt",
        outputChannel: channel,
        execute: async () => {
          throw new Error("Socket hang up");
        },
      });
      assert.strictEqual(thrownErr.ok, false);
      assert.strictEqual(errorMessages.length, 2);
      assert.ok(errorMessages[1].includes("Socket hang up"));
      assert.strictEqual(progressTitles.length, 3);
    } finally {
      (vscode.window as any).withProgress = origWithProgress;
      (vscode.window as any).showErrorMessage = origShowError;
    }
  });
});
