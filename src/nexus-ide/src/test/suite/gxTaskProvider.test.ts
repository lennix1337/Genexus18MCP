import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  GxBuildDiagnosticProvider,
  GxDiagnosticProvider,
} from "../../diagnosticProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import {
  BUILD_POLL_WAIT_SECONDS,
  GX_TASK_TYPE,
  GxBuildTerminal,
  GxTaskDefinition,
  GxTaskProvider,
  MIN_UNCHANGED_POLL_DELAY_MS,
  diffTailLines,
} from "../../gxTaskProvider";
import { ProviderManager } from "../../managers/ProviderManager";
import { GxUriParser } from "../../utils/GxUriParser";
import { GxMcpToolError } from "../../utils/McpErrorFormatter";

function runTerminal(
  terminal: GxBuildTerminal,
  onWrite?: (chunk: string) => void,
): Promise<{ output: string; exitCode: number }> {
  return new Promise((resolve) => {
    let output = "";
    terminal.onDidWrite((chunk) => {
      output += chunk;
      onWrite?.(chunk);
    });
    terminal.onDidClose((exitCode) => {
      resolve({ output, exitCode });
    });
    terminal.open();
  });
}

suite("GxTaskProvider & GxBuildDiagnosticProvider", () => {
  test("provideTasks returns default GeneXus build tasks with empty problemMatchers", () => {
    const fsProvider = new GxFileSystemProvider();
    const buildDiagnostics = new GxBuildDiagnosticProvider();
    try {
      const taskProvider = new GxTaskProvider(fsProvider, buildDiagnostics);
      const tasks = taskProvider.provideTasks();

      assert.strictEqual(tasks.length, 4);
      const byName = new Map(tasks.map((t) => [t.name, t]));

      const buildKb = byName.get("Build KB");
      assert.ok(buildKb, "expected Build KB task");
      assert.strictEqual(buildKb!.definition.type, GX_TASK_TYPE);
      assert.strictEqual(buildKb!.definition.action, "build_all");
      assert.strictEqual(buildKb!.group, vscode.TaskGroup.Build);
      assert.strictEqual(buildKb!.source, "GeneXus");
      assert.deepStrictEqual(buildKb!.problemMatchers, []);
      assert.ok(buildKb!.execution instanceof vscode.CustomExecution);

      const buildActive = byName.get("Build Active Object");
      assert.ok(buildActive, "expected Build Active Object task");
      assert.strictEqual(buildActive!.definition.action, "build");
      assert.strictEqual(buildActive!.group, vscode.TaskGroup.Build);
      assert.deepStrictEqual(buildActive!.problemMatchers, []);

      const rebuildAll = byName.get("Rebuild All");
      assert.ok(rebuildAll, "expected Rebuild All task");
      assert.strictEqual(rebuildAll!.definition.action, "rebuild");
      assert.strictEqual(rebuildAll!.group, vscode.TaskGroup.Rebuild);
      assert.deepStrictEqual(rebuildAll!.problemMatchers, []);

      const reorg = byName.get("Reorg");
      assert.ok(reorg, "expected Reorg task");
      assert.strictEqual(reorg!.definition.action, "reorg");
      assert.strictEqual(reorg!.group, vscode.TaskGroup.Build);
      assert.deepStrictEqual(reorg!.problemMatchers, []);
    } finally {
      buildDiagnostics.dispose();
    }
  });

  test("resolveTask resolves custom tasks.json genexus definitions and rejects invalid ones", () => {
    const fsProvider = new GxFileSystemProvider();
    const buildDiagnostics = new GxBuildDiagnosticProvider();
    try {
      const taskProvider = new GxTaskProvider(fsProvider, buildDiagnostics);

      const customTask = new vscode.Task(
        {
          type: GX_TASK_TYPE,
          action: "build",
          target: "CustomerProc",
          mode: "compile_check",
          environment: "NetCore",
          force: true,
        },
        vscode.TaskScope.Workspace,
        "Compile Check CustomerProc",
        "Workspace",
      );

      const resolved = taskProvider.resolveTask(customTask);
      assert.ok(resolved, "expected custom genexus task to resolve");
      assert.strictEqual(resolved!.name, "Compile Check CustomerProc");
      assert.strictEqual(resolved!.definition.action, "build");
      assert.strictEqual(resolved!.definition.target, "CustomerProc");
      assert.strictEqual(resolved!.definition.mode, "compile_check");
      assert.strictEqual(resolved!.definition.environment, "NetCore");
      assert.strictEqual(resolved!.definition.force, true);
      assert.deepStrictEqual(resolved!.problemMatchers, []);
      assert.ok(resolved!.execution instanceof vscode.CustomExecution);

      const invalidActionTask = new vscode.Task(
        { type: GX_TASK_TYPE, action: "invalid_action" },
        vscode.TaskScope.Workspace,
        "Invalid",
        "Workspace",
      );
      assert.strictEqual(taskProvider.resolveTask(invalidActionTask), undefined);

      const otherTypeTask = new vscode.Task(
        { type: "shell", action: "build_all" },
        vscode.TaskScope.Workspace,
        "Other",
        "Workspace",
      );
      assert.strictEqual(taskProvider.resolveTask(otherTypeTask), undefined);
    } finally {
      buildDiagnostics.dispose();
    }
  });

  test("ProviderManager.register registers GxTaskProvider via vscode.tasks.registerTaskProvider", () => {
    const subscriptions: vscode.Disposable[] = [];
    const fakeContext = { subscriptions } as unknown as vscode.ExtensionContext;
    const fsProvider = new GxFileSystemProvider();
    const origRegisterTaskProvider = vscode.tasks.registerTaskProvider;
    const registered: Array<{ type: string; provider: vscode.TaskProvider }> = [];

    (vscode.tasks as any).registerTaskProvider = (
      type: string,
      provider: vscode.TaskProvider,
    ) => {
      registered.push({ type, provider });
      return { dispose: () => {} };
    };

    try {
      const manager = new ProviderManager(fakeContext, fsProvider);
      manager.register();

      assert.strictEqual(registered.length, 1);
      assert.strictEqual(registered[0].type, GX_TASK_TYPE);
      assert.strictEqual(registered[0].provider, manager.taskProvider);
    } finally {
      (vscode.tasks as any).registerTaskProvider = origRegisterTaskProvider;
      for (const sub of subscriptions) {
        sub.dispose();
      }
    }
  });

  test("diffTailLines returns only newly appended lines across sliding tail windows", () => {
    assert.deepStrictEqual(diffTailLines([], ["a", "b"]), ["a", "b"]);
    assert.deepStrictEqual(diffTailLines(["a", "b"], ["a", "b", "c"]), ["c"]);
    assert.deepStrictEqual(diffTailLines(["a", "b", "c"], ["b", "c", "d", "e"]), [
      "d",
      "e",
    ]);
    assert.deepStrictEqual(diffTailLines(["a", "b"], ["a", "b"]), []);
    assert.deepStrictEqual(diffTailLines(["a", "b"], ["x", "y"]), ["x", "y"]);
  });

  test("GxBuildTerminal polls status with until: change, streams phases and TailLines, and exits 0 on success", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const replies = [
      {
        job_id: "job-100",
        status: "running",
        phase: "OpeningKB",
        TailLines: ["Opening Knowledge Base..."],
        _meta: { snapshot: "snap-1" },
      },
      {
        job_id: "job-100",
        status: "running",
        phase: "Specifying",
        TailLines: ["Opening Knowledge Base...", "Specifying MyProc..."],
        _meta: { snapshot: "snap-2" },
      },
      {
        job_id: "job-100",
        status: "succeeded",
        phase: "Done",
        TailLines: ["Specifying MyProc...", "Build succeeded: 0 errors, 0 warnings"],
        summary: "Build succeeded: 0 errors, 0 warnings",
      },
    ];

    const fakeProvider = {
      callMcpTool: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return replies[calls.length - 1];
      },
    };
    const buildDiagnostics = new GxBuildDiagnosticProvider();
    try {
      const terminal = new GxBuildTerminal(fakeProvider, buildDiagnostics, {
        type: GX_TASK_TYPE,
        action: "build_all",
      });
      const { output, exitCode } = await runTerminal(terminal);

      assert.strictEqual(exitCode, 0);
      assert.strictEqual(calls.length, 3);
      assert.deepStrictEqual(calls[0], {
        name: "genexus_lifecycle",
        args: { action: "build_all" },
      });
      assert.deepStrictEqual(calls[1], {
        name: "genexus_lifecycle",
        args: {
          action: "status",
          job_id: "job-100",
          until: "change",
          wait_seconds: BUILD_POLL_WAIT_SECONDS,
          since: "snap-1",
        },
      });
      assert.deepStrictEqual(calls[2], {
        name: "genexus_lifecycle",
        args: {
          action: "status",
          job_id: "job-100",
          until: "change",
          wait_seconds: BUILD_POLL_WAIT_SECONDS,
          since: "snap-2",
        },
      });

      assert.ok(output.includes("[Phase] OpeningKB"));
      assert.ok(output.includes("[Phase] Specifying"));
      assert.ok(output.includes("[Phase] Done"));
      assert.strictEqual(
        output.split("Opening Knowledge Base...").length - 1,
        1,
        "Opening Knowledge Base... must not be duplicated",
      );
      assert.strictEqual(
        output.split("Specifying MyProc...").length - 1,
        1,
        "Specifying MyProc... must not be duplicated",
      );
    } finally {
      buildDiagnostics.dispose();
    }
  });

  test("GxBuildTerminal sends action: cancel and exits non-zero when terminated via close() or Ctrl+C", async () => {
    for (const mode of ["close", "ctrlc"] as const) {
      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      let resolveSecondPoll!: () => void;
      const secondPollStarted = new Promise<void>((resolve) => {
        resolveSecondPoll = resolve;
      });

      const fakeProvider = {
        callMcpTool: async (
          name: string,
          args: Record<string, unknown>,
          _timeout?: number,
          signal?: AbortSignal,
        ) => {
          calls.push({ name, args });
          if (args.action === "build_all") {
            return { job_id: "job-cancel-1", status: "running", phase: "Compiling" };
          }
          if (args.action === "status") {
            resolveSecondPoll();
            return new Promise((_res, rej) => {
              signal?.addEventListener("abort", () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                rej(err);
              });
            });
          }
          if (args.action === "cancel") {
            return { status: "cancelled", job_id: "job-cancel-1" };
          }
          return { status: "ok" };
        },
      };

      const buildDiagnostics = new GxBuildDiagnosticProvider();
      try {
        const terminal = new GxBuildTerminal(fakeProvider, buildDiagnostics, {
          type: GX_TASK_TYPE,
          action: "build_all",
        });
        const runPromise = runTerminal(terminal);
        await secondPollStarted;

        if (mode === "close") {
          terminal.close();
        } else {
          terminal.handleInput("\x03");
        }

        const { output, exitCode } = await runPromise;
        assert.notStrictEqual(exitCode, 0, `${mode} must exit with non-zero code`);
        const statusCall = calls.find((c) => c.args.action === "status");
        assert.ok(statusCall, `${mode} must have an active status long-poll`);
        assert.strictEqual(statusCall!.args.wait_seconds, 30);
        const cancelCall = calls.find((c) => c.args.action === "cancel");
        assert.ok(cancelCall, `${mode} must invoke genexus_lifecycle action=cancel`);
        assert.deepStrictEqual(cancelCall!.args, {
          action: "cancel",
          job_id: "job-cancel-1",
        });
        assert.ok(
          output.includes("job-cancel-1"),
          `${mode} output should confirm cancellation`,
        );
      } finally {
        buildDiagnostics.dispose();
      }
    }
  });

  test("GxBuildDiagnosticProvider maps spc####, CS####, warnings, and environment errors to shadow-mirror and virtual URIs, and clears without touching linter diagnostics", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-build-diag-"));
    const procDir = path.join(tempRoot, "Procedure");
    fs.mkdirSync(procDir, { recursive: true });
    const mirrorProcPath = path.join(procDir, "MirroredProc.gx");
    fs.writeFileSync(mirrorProcPath, "// mirrored proc\n", "utf8");

    GxUriParser.configureShadowRoot(tempRoot);
    GxUriParser.replaceMirrorIndex([
      {
        type: "Procedure",
        name: "MirroredProc",
        part: "Source",
        path: "Procedure/MirroredProc.gx",
      },
    ]);

    const fsProvider = new GxFileSystemProvider();
    const linterProvider = new GxDiagnosticProvider(fsProvider);
    const buildDiagnostics = new GxBuildDiagnosticProvider();

    const mirrorUri = GxUriParser.toEditorUri("Procedure", "MirroredProc");
    const virtualUri = GxUriParser.toEditorUri("WebPanel", "VirtualPanel");
    assert.strictEqual(mirrorUri.scheme, "file");
    assert.strictEqual(virtualUri.scheme, "gxkb18");

    try {
      // Seed a linter diagnostic on MirroredProc to verify isolation.
      (fsProvider as any).analyzeObject = async () => ({
        target: "MirroredProc",
        issues: [
          {
            part: "Source",
            line: 1,
            column: 1,
            severity: "Warning",
            code: "GX001",
            description: "Linter warning must survive build clear",
          },
        ],
      });
      await linterProvider.lintObject("MirroredProc", mirrorUri);

      const summary = buildDiagnostics.updateFromBuildStatus({
        Status: "Failed",
        ErrorsDetailed: [
          {
            code: "spc0001",
            raw: "error spc0001: Unknown variable &MissingVar [MirroredProc, line 12]",
            gxObject: "MirroredProc",
            category: "spec",
            phase: "Specifying",
          },
          {
            raw: "C:\\KB\\web\\VirtualPanel.cs(42,7): error CS0103: The name 'foo' does not exist",
            gxObject: "WebPanel:VirtualPanel",
            category: "code",
            phase: "Compiling",
          },
          {
            raw: "error MSB3245: Could not resolve reference 'GeneXus.Common.dll'",
            category: "environment",
            phase: "Compiling",
          },
        ],
        Warnings: [
          "warning spc0038: There is no index for order [MirroredProc, line 5]",
        ],
      });

      assert.strictEqual(summary.errorCount, 3);
      assert.strictEqual(summary.warningCount, 1);

      // Shadow-mirror file has linter warning + 1 spec error + 1 build warning
      const mirrorDiags = vscode.languages.getDiagnostics(mirrorUri);
      const mirrorBuildErr = mirrorDiags.find((d) => d.code === "spc0001");
      assert.ok(mirrorBuildErr, "expected spc0001 error on shadow-mirror URI");
      assert.strictEqual(mirrorBuildErr!.severity, vscode.DiagnosticSeverity.Error);
      assert.strictEqual(mirrorBuildErr!.source, "GeneXus Build (spec)");
      assert.strictEqual(mirrorBuildErr!.range.start.line, 11);

      const mirrorBuildWarn = mirrorDiags.find((d) => d.code === "spc0038");
      assert.ok(mirrorBuildWarn, "expected spc0038 warning on shadow-mirror URI");
      assert.strictEqual(mirrorBuildWarn!.severity, vscode.DiagnosticSeverity.Warning);
      assert.strictEqual(mirrorBuildWarn!.range.start.line, 4);

      // Virtual gxkb18 URI has CS0103 error at line 42, col 7 (0-based 41, 6)
      const virtualDiags = vscode.languages.getDiagnostics(virtualUri);
      assert.strictEqual(virtualDiags.length, 1);
      assert.strictEqual(virtualDiags[0].code, "CS0103");
      assert.strictEqual(virtualDiags[0].severity, vscode.DiagnosticSeverity.Error);
      assert.strictEqual(virtualDiags[0].source, "GeneXus Build (code)");
      assert.strictEqual(virtualDiags[0].range.start.line, 41);
      assert.strictEqual(virtualDiags[0].range.start.character, 6);

      // Environment error without gxObject appears under workspace fallback URI
      const fallbackUri = buildDiagnostics.getWorkspaceFallbackUri();
      const envDiags = vscode.languages.getDiagnostics(fallbackUri);
      const envDiag = envDiags.find((d) => d.code === "MSB3245");
      assert.ok(envDiag, "expected MSB3245 environment error under fallback URI");
      assert.strictEqual(envDiag!.source, "GeneXus Build (environment)");
      assert.strictEqual(envDiag!.severity, vscode.DiagnosticSeverity.Error);

      // Subsequent successful build clears genexus-build while preserving linter GX001
      const cleanSummary = buildDiagnostics.updateFromBuildStatus({
        Status: "Succeeded",
        ErrorsDetailed: [],
        Warnings: [],
      });
      assert.strictEqual(cleanSummary.errorCount, 0);
      assert.strictEqual(cleanSummary.warningCount, 0);

      const afterMirrorDiags = vscode.languages.getDiagnostics(mirrorUri);
      assert.strictEqual(afterMirrorDiags.length, 1);
      assert.strictEqual(afterMirrorDiags[0].code, "GX001");
      assert.strictEqual(vscode.languages.getDiagnostics(virtualUri).length, 0);
      assert.strictEqual(
        vscode.languages
          .getDiagnostics(fallbackUri)
          .filter((d) => d.code === "MSB3245").length,
        0,
      );
    } finally {
      buildDiagnostics.dispose();
      linterProvider.dispose();
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("GxBuildTerminal reports formatted MCP error and fallback diagnostic on exception", async () => {
    const fakeProvider = {
      callMcpTool: async () => {
        throw new GxMcpToolError({
          status: "error",
          error: {
            code: "ReorgFailed",
            message: "Unable to acquire database lock",
            hint: "Close active SQL connections and retry",
          },
        });
      },
    };
    const buildDiagnostics = new GxBuildDiagnosticProvider();
    try {
      const terminal = new GxBuildTerminal(fakeProvider, buildDiagnostics, {
        type: GX_TASK_TYPE,
        action: "reorg",
      });
      const { output, exitCode } = await runTerminal(terminal);
      assert.strictEqual(exitCode, 1);
      assert.ok(output.includes("Unable to acquire database lock"));
      assert.ok(output.includes("Hint: Close active SQL connections and retry"));

      const fallbackDiags = vscode.languages.getDiagnostics(
        buildDiagnostics.getWorkspaceFallbackUri(),
      );
      assert.ok(
        fallbackDiags.some((d) => d.message.includes("Unable to acquire database lock")),
      );
    } finally {
      buildDiagnostics.dispose();
    }
  });

  test("$gx-build problemMatcher pattern parses MSBuild, C#, and normalized GeneXus lines", () => {
    const manifestPath = path.resolve(__dirname, "..", "..", "..", "package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const matcher = (manifest.contributes.problemMatchers ?? []).find(
      (m: any) => m.name === "gx-build",
    );
    assert.ok(matcher, "expected gx-build problemMatcher in package.json");
    assert.strictEqual(matcher.owner, "genexus-build");

    const regex = new RegExp(matcher.pattern.regexp);

    const cases = [
      {
        line: "C:\\KBs\\Demo\\web\\MyProc.cs(42,13): error CS0103: The name 'x' does not exist",
        file: "C:\\KBs\\Demo\\web\\MyProc.cs",
        lineNo: "42",
        col: "13",
        severity: "error",
        code: "CS0103",
        message: "The name 'x' does not exist",
      },
      {
        line: "Procedure/MyProc.gx(12): warning spc0038: There is no index for order",
        file: "Procedure/MyProc.gx",
        lineNo: "12",
        col: undefined,
        severity: "warning",
        code: "spc0038",
        message: "There is no index for order",
      },
      {
        line: "[gx-object=MyProc phase=Specifying]: error spc0001: Unknown variable &Foo",
        file: "MyProc",
        lineNo: undefined,
        col: undefined,
        severity: "error",
        code: "spc0001",
        message: "Unknown variable &Foo",
      },
    ];

    for (const tc of cases) {
      const m = regex.exec(tc.line);
      assert.ok(m, `expected $gx-build regex to match: ${tc.line}`);
      assert.strictEqual(m![matcher.pattern.file], tc.file);
      assert.strictEqual(m![matcher.pattern.line], tc.lineNo);
      assert.strictEqual(m![matcher.pattern.column], tc.col);
      assert.strictEqual(m![matcher.pattern.severity], tc.severity);
      assert.strictEqual(m![matcher.pattern.code], tc.code);
      assert.strictEqual(m![matcher.pattern.message], tc.message);
    }
  });

  test("GxBuildTerminal pauses at least 500ms before re-polling when an unchanged running snapshot returns immediately", async () => {
    assert.strictEqual(BUILD_POLL_WAIT_SECONDS, 30);
    assert.ok(
      MIN_UNCHANGED_POLL_DELAY_MS >= 500,
      "minimum unchanged poll delay must be at least 500ms",
    );

    const pollTimestamps: number[] = [];
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const replies = [
      {
        job_id: "job-200",
        status: "running",
        phase: "Compiling",
        TailLines: ["Compiling objects..."],
        _meta: { snapshot: "snap-same" },
      },
      {
        job_id: "job-200",
        status: "running",
        phase: "Compiling",
        TailLines: ["Compiling objects..."],
        _meta: { snapshot: "snap-same" },
      },
      {
        job_id: "job-200",
        status: "succeeded",
        phase: "Done",
        summary: "Build succeeded: 0 errors, 0 warnings",
      },
    ];

    const fakeProvider = {
      callMcpTool: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        if (args.action === "status") {
          pollTimestamps.push(Date.now());
        }
        return replies[calls.length - 1];
      },
    };

    const buildDiagnostics = new GxBuildDiagnosticProvider();
    try {
      const terminal = new GxBuildTerminal(fakeProvider, buildDiagnostics, {
        type: GX_TASK_TYPE,
        action: "build_all",
      });
      const { exitCode } = await runTerminal(terminal);

      assert.strictEqual(exitCode, 0);
      assert.strictEqual(pollTimestamps.length, 2);
      const gapMs = pollTimestamps[1] - pollTimestamps[0];
      assert.ok(
        gapMs >= 450,
        `expected at least ~500ms retry delay between unchanged status polls, got ${gapMs}ms`,
      );
      assert.strictEqual(calls[1].args.wait_seconds, 30);
      assert.strictEqual(calls[2].args.wait_seconds, 30);
    } finally {
      buildDiagnostics.dispose();
    }
  });

  test("GxBuildTerminal handles ReorgRequired with reorganization message and Run Reorg notification action", async () => {
    const origShowWarning = vscode.window.showWarningMessage;
    const origExecuteCommand = vscode.commands.executeCommand;

    for (const [userChoice, environment] of [
      ["Run Reorg", undefined],
      [undefined, undefined],
      [undefined, "TestEnvironment"],
    ] as const) {
      const warnings: Array<{ message: string; items: string[] }> = [];
      const executed: Array<{ command: string; args: unknown[] }> = [];
      let resolveNotificationHandled!: () => void;
      const notificationHandled = new Promise<void>((resolve) => {
        resolveNotificationHandled = resolve;
      });

      (vscode.window as any).showWarningMessage = async (
        message: string,
        ...items: string[]
      ) => {
        warnings.push({ message, items });
        setTimeout(() => resolveNotificationHandled(), 0);
        return userChoice;
      };
      (vscode.commands as any).executeCommand = async (
        command: string,
        ...args: unknown[]
      ) => {
        executed.push({ command, args });
        return undefined;
      };

      const fakeProvider = {
        callMcpTool: async () => ({
          job_id: "job-reorg-1",
          status: "ReorgRequired",
          success: false,
          summary:
            "Build All stopped because the KB requires reorganization; run action=reorg explicitly and retry.",
        }),
      };

      const buildDiagnostics = new GxBuildDiagnosticProvider();
      try {
        const terminal = new GxBuildTerminal(fakeProvider, buildDiagnostics, {
          type: GX_TASK_TYPE,
          action: "build_all",
          environment,
        });
        const { output, exitCode } = await runTerminal(terminal);
        await notificationHandled;
        await new Promise((resolve) => setTimeout(resolve, 10));

        assert.notStrictEqual(exitCode, 0);
        assert.ok(
          output.includes("requires database reorganization"),
          `expected reorganization guidance in terminal output, got: ${output}`,
        );
        assert.strictEqual(
          output.includes("build_all failed"),
          false,
          "must not print generic build failure message for ReorgRequired",
        );

        const fallbackDiags = vscode.languages.getDiagnostics(
          buildDiagnostics.getWorkspaceFallbackUri(),
        );
        assert.strictEqual(
          fallbackDiags.length,
          0,
          "must not publish generic fallback error diagnostic for ReorgRequired",
        );

        assert.strictEqual(warnings.length, 1);
        assert.strictEqual(warnings[0].items.includes("Run Reorg"), !environment);
        if (environment) assert.ok(warnings[0].message.includes(environment));

        if (userChoice === "Run Reorg") {
          assert.ok(
            executed.some((entry) => entry.command === "nexus-ide.runReorg"),
            "selecting Run Reorg must execute nexus-ide.runReorg",
          );
        } else {
          assert.strictEqual(
            executed.some((entry) => entry.command === "nexus-ide.runReorg"),
            false,
            "dismissing notification must not execute nexus-ide.runReorg",
          );
        }
      } finally {
        (vscode.window as any).showWarningMessage = origShowWarning;
        (vscode.commands as any).executeCommand = origExecuteCommand;
        buildDiagnostics.dispose();
      }
    }
  });

  test("GxBuildTerminal exits 1 when build action has no target and no active GeneXus editor", async () => {
    const origGetActive = GxUriParser.getActiveGxUri;
    GxUriParser.getActiveGxUri = () => null;
    const buildDiagnostics = new GxBuildDiagnosticProvider();
    let called = false;
    const fakeProvider = {
      callMcpTool: async () => {
        called = true;
        return { status: "succeeded" };
      },
    };
    try {
      const def: GxTaskDefinition = { type: GX_TASK_TYPE, action: "build" };
      const terminal = new GxBuildTerminal(fakeProvider, buildDiagnostics, def);
      const { output, exitCode } = await runTerminal(terminal);
      assert.strictEqual(exitCode, 1);
      assert.strictEqual(called, false);
      assert.ok(output.includes("Select or open a GeneXus object"));
    } finally {
      GxUriParser.getActiveGxUri = origGetActive;
      buildDiagnostics.dispose();
    }
  });
});
