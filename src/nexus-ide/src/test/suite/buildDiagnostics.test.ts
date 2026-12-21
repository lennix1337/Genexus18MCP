import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { AiAutoFixService } from "../../aiAutoFixService";
import { GxCodeActionProvider } from "../../codeActionProvider";
import { GxDiagnosticProvider } from "../../diagnosticProvider";
import { CommandManager } from "../../managers/CommandManager";
import {
  BUILD_DIAGNOSTIC_SOURCE,
  evaluateBuildOutcome,
  groupDiagnosticsByUri,
  parseBuildDiagnostics,
  parseBuildLine,
} from "../../utils/BuildDiagnosticParser";
import { GxUriParser } from "../../utils/GxUriParser";

function makeMockContext(): vscode.ExtensionContext {
  return {
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
}

function makeMockOutputChannel(name: string): vscode.OutputChannel & { lines: string[] } {
  const lines: string[] = [];
  return {
    name,
    lines,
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
      // no-op
    },
    hide() {
      // no-op
    },
    dispose() {
      // no-op
    },
  };
}

suite("BuildDiagnosticParser - extraction and outcome classification", () => {
  test("parses structured Errors/Warnings (BuildTaskStatus PascalCase) and ErrorsDetailed enrichment", () => {
    const raw = {
      Status: "Failed",
      ErrorCount: 2,
      WarningCount: 1,
      Errors: [
        "[gx-object=InvoiceCalc phase=Specifying]: error spc0001: Syntax error in line 14",
        "Customer.Rules.gx(7,3): error gen0010: Invalid rule assignment",
      ],
      ErrorsDetailed: [
        {
          raw: "GxBuild_abc.msbuild(5,5): error spc0001: Syntax error in line 14",
          rewritten: "[gx-object=InvoiceCalc phase=Specifying]: error spc0001: Syntax error in line 14",
          phase: "Specifying",
          gxObject: "Procedure:InvoiceCalc",
          code: "spc0001",
        },
        {
          raw: "Customer.Rules.gx(7,3): error gen0010: Invalid rule assignment",
          phase: "Generating",
          gxObject: "Transaction:Customer",
          code: "gen0010",
        },
      ],
      Warnings: [
        "warning spc0022: Warning in 'InvoiceCalc' (line 3): Unused variable &Tmp",
      ],
    };

    const parsed = parseBuildDiagnostics(raw);
    assert.strictEqual(parsed.errorCount, 2);
    assert.strictEqual(parsed.warningCount, 1);
    assert.strictEqual(parsed.diagnostics.length, 3);

    assert.strictEqual(parsed.diagnostics[0].objectName, "InvoiceCalc");
    assert.strictEqual(parsed.diagnostics[0].line, 14);
    assert.strictEqual(parsed.diagnostics[0].code, "spc0001");
    assert.strictEqual(parsed.diagnostics[0].severity, vscode.DiagnosticSeverity.Error);

    assert.strictEqual(parsed.diagnostics[1].objectName, "Customer");
    assert.strictEqual(parsed.diagnostics[1].part, "Rules");
    assert.strictEqual(parsed.diagnostics[1].line, 7);
    assert.strictEqual(parsed.diagnostics[1].column, 3);
    assert.strictEqual(parsed.diagnostics[1].code, "gen0010");

    assert.strictEqual(parsed.diagnostics[2].objectName, "InvoiceCalc");
    assert.strictEqual(parsed.diagnostics[2].line, 3);
    assert.strictEqual(parsed.diagnostics[2].code, "spc0022");
    assert.strictEqual(parsed.diagnostics[2].severity, vscode.DiagnosticSeverity.Warning);

    const outcome = evaluateBuildOutcome(raw, parsed);
    assert.strictEqual(outcome.outcome, "Failed");
    assert.strictEqual(outcome.errorCount, 2);
    assert.strictEqual(outcome.warningCount, 1);
  });

  test("parses LifecycleResponseShaper compact lowercase payload and deduped warnings", () => {
    const raw = {
      job_id: "op:build-42",
      status: "failed",
      result: {
        Status: "Failed",
        errorCount: 12,
        warningCount: 2,
        truncated: true,
        errors: [
          { message: "error spc0009: Type mismatch in Procedure 'BillingProc' (line 20, col 4)" },
        ],
        warnings: [
          {
            message: "warning spc0022: Deprecated function",
            count: 2,
            sampleLocations: [
              "warning spc0022: Deprecated function in 'BillingProc' (line 5)",
            ],
          },
        ],
      },
    };

    const parsed = parseBuildDiagnostics(raw);
    assert.strictEqual(parsed.truncated, true);
    assert.strictEqual(parsed.followUpJobId, "op:build-42");
    assert.strictEqual(parsed.errorCount, 12);
    assert.strictEqual(parsed.warningCount, 2);
    assert.strictEqual(parsed.diagnostics.length, 2);
    assert.strictEqual(parsed.diagnostics[0].objectType, "Procedure");
    assert.strictEqual(parsed.diagnostics[0].objectName, "BillingProc");
    assert.strictEqual(parsed.diagnostics[0].line, 20);
    assert.strictEqual(parsed.diagnostics[0].column, 4);
    assert.ok(parsed.diagnostics[1].message.includes("(2x)"));
  });

  test("preserves unparseable compiler/MSBuild lines at line 1 attached to fallback target URI", () => {
    const rawLine = "MSBUILD : fatal internal error without line or object";
    const parsedLine = parseBuildLine(rawLine, vscode.DiagnosticSeverity.Error);
    assert.strictEqual(parsedLine.line, 1);
    assert.strictEqual(parsedLine.column, 1);
    assert.strictEqual(parsedLine.objectName, undefined);
    assert.strictEqual(parsedLine.message, rawLine);

    const fallbackUri = vscode.Uri.parse("gxkb18:/Procedure/MyProc.gx");
    const parsed = parseBuildDiagnostics({
      Status: "Failed",
      Errors: [
        rawLine,
        "GxBuild_99912.msbuild(5,5): error : Something broke in MSBuild wrapper",
      ],
    });
    const groups = groupDiagnosticsByUri(parsed, fallbackUri);
    assert.strictEqual(groups.size, 1);
    const group = groups.get(fallbackUri.toString());
    assert.ok(group);
    assert.strictEqual(group!.diagnostics.length, 2);
    assert.strictEqual(group!.diagnostics[0].range.start.line, 0);
    assert.strictEqual(group!.diagnostics[0].message, rawLine);
    assert.strictEqual(group!.diagnostics[0].source, BUILD_DIAGNOSTIC_SOURCE);
    assert.strictEqual(group!.uri.toString(), fallbackUri.toString());
  });

  test("evaluates Succeeded, Success, PartialSuccess, Failed, Error, and ReorgRequired outcomes", () => {
    const check = (payload: Record<string, unknown>, expected: string) => {
      const parsed = parseBuildDiagnostics(payload);
      const result = evaluateBuildOutcome(payload, parsed);
      assert.strictEqual(result.outcome, expected);
    };

    check({ Status: "Succeeded", ErrorCount: 0, WarningCount: 0 }, "Succeeded");
    check({ status: "Success", errorCount: 0 }, "Succeeded");
    check({ Status: "Failed", PartialSuccess: true, ErrorCount: 0, WarningCount: 1 }, "PartialSuccess");
    check({ effective_status: "PartialSuccess", errorCount: 0 }, "PartialSuccess");
    check({ Status: "Failed", ErrorCount: 3, Errors: ["e1", "e2", "e3"] }, "Failed");
    check({ status: "Error", error: "Worker crashed" }, "Failed");
    check({ Status: "ReorgRequired", reorgRequired: true }, "Failed");
    check({ Status: "Succeeded", ErrorCount: 1, Errors: ["err"] }, "Failed");
  });
});

suite("GxUriParser.resolveDiagnosticUri - mirror-first and fallback behavior", () => {
  let shadowRoot: string;

  setup(() => {
    shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gx-build-diag-uri-"));
  });

  teardown(() => {
    GxUriParser.configureShadowRoot(undefined);
    GxUriParser.clearMirrorIndex();
    fs.rmSync(shadowRoot, { recursive: true, force: true });
  });

  test("resolves shadow mirror file first by object name even without explicit type", () => {
    const mirrorFile = path.join(shadowRoot, "Financeiro", "InvoiceCalc.gx");
    fs.mkdirSync(path.dirname(mirrorFile), { recursive: true });
    fs.writeFileSync(mirrorFile, "Msg('hi')\n");

    GxUriParser.configureShadowRoot(shadowRoot);
    GxUriParser.clearMirrorIndex();
    GxUriParser.registerMirrorEntry({
      type: "Procedure",
      name: "InvoiceCalc",
      part: "Source",
      path: "Financeiro/InvoiceCalc.gx",
    });

    const uri = GxUriParser.resolveDiagnosticUri({
      objectName: "InvoiceCalc",
      fallbackUri: vscode.Uri.parse("gxkb18:/Procedure/OtherProc.gx"),
    });
    assert.ok(uri);
    assert.strictEqual(uri!.scheme, "file");
    assert.strictEqual(uri!.fsPath.toLowerCase(), mirrorFile.toLowerCase());
  });

  test("falls back to gxkb18 URI when no shadow mirror exists and to fallbackUri when objectName is missing", () => {
    GxUriParser.configureShadowRoot(undefined);
    GxUriParser.clearMirrorIndex();

    const gxUri = GxUriParser.resolveDiagnosticUri({
      objectName: "RemoteProc",
      objectType: "Procedure",
      part: "Rules",
    });
    assert.ok(gxUri);
    assert.strictEqual(gxUri!.scheme, "gxkb18");
    assert.strictEqual(gxUri!.path, "/Procedure/RemoteProc.Rules.gx");

    const fallbackUri = vscode.Uri.parse("gxkb18:/Procedure/TargetProc.gx");
    const fallbackResolved = GxUriParser.resolveDiagnosticUri({
      fallbackUri,
    });
    assert.strictEqual(fallbackResolved?.toString(), fallbackUri.toString());
  });
});

suite("GxDiagnosticProvider - build and linter collection isolation", () => {
  test("refreshDiagnostics and clear do not erase active genexus-build diagnostics", async () => {
    const fakeFsProvider = {
      isWorkspaceHydrating: false,
      hasInteractiveHydration: false,
      getPart: () => "Source",
      analyzeObject: async () => ({
        issues: [
          {
            part: "Source",
            line: 1,
            column: 1,
            severity: "Warning",
            code: "GX001",
            description: "Avoid Commit inside For Each.",
          },
        ],
      }),
    } as any;

    const provider = new GxDiagnosticProvider(fakeFsProvider);
    try {
      const doc = await vscode.workspace.openTextDocument({
        content: "For Each\n  Commit\nEndFor\n",
        language: "genexus",
      });

      const parsed = parseBuildDiagnostics({
        Status: "Failed",
        Errors: ["error spc0001: Undeclared variable &Total (line 2)"],
      });
      const groups = groupDiagnosticsByUri(parsed, doc.uri);
      provider.publishBuildDiagnostics(groups);

      assert.strictEqual(provider.getBuildDiagnostics(doc.uri).length, 1);

      // Linter refresh updates the 'genexus' collection only
      await provider.refreshDiagnostics(doc);

      const allDiagnostics = vscode.languages.getDiagnostics(doc.uri);
      const buildDiags = allDiagnostics.filter((d) => d.source === BUILD_DIAGNOSTIC_SOURCE);
      const linterDiags = allDiagnostics.filter((d) => d.source === "GeneXus LSP (Elite)");

      assert.strictEqual(buildDiags.length, 1, "build diagnostic should survive linter refresh");
      assert.strictEqual(linterDiags.length, 1, "linter diagnostic should be published independently");

      // Clearing linter diagnostics must leave build diagnostics intact
      provider.clear(doc);
      assert.strictEqual(provider.getBuildDiagnostics(doc.uri).length, 1);
      const afterClear = vscode.languages.getDiagnostics(doc.uri);
      assert.strictEqual(
        afterClear.filter((d) => d.source === BUILD_DIAGNOSTIC_SOURCE).length,
        1,
      );
      assert.strictEqual(
        afterClear.filter((d) => d.source === "GeneXus LSP (Elite)").length,
        0,
      );

      // Explicit clearBuildDiagnostics removes build diagnostics
      provider.clearBuildDiagnostics(doc.uri);
      assert.strictEqual(provider.getBuildDiagnostics(doc.uri).length, 0);
    } finally {
      provider.dispose();
    }
  });
});

suite("CommandManager - buildObject, rebuildAll, OutputChannel reuse, and Auto-Fix integration", () => {
  const originalCreateOutputChannel = vscode.window.createOutputChannel;
  const originalShowErrorMessage = vscode.window.showErrorMessage;
  const originalShowWarningMessage = vscode.window.showWarningMessage;
  const originalShowInformationMessage = vscode.window.showInformationMessage;

  teardown(() => {
    (vscode.window as any).createOutputChannel = originalCreateOutputChannel;
    (vscode.window as any).showErrorMessage = originalShowErrorMessage;
    (vscode.window as any).showWarningMessage = originalShowWarningMessage;
    (vscode.window as any).showInformationMessage = originalShowInformationMessage;
    GxUriParser.configureShadowRoot(undefined);
    GxUriParser.clearMirrorIndex();
  });

  test("buildObject reuses one GeneXus Build OutputChannel, follows truncated results, and replaces stale diagnostics", async () => {
    const createdChannels: Array<ReturnType<typeof makeMockOutputChannel>> = [];
    const errorToasts: string[] = [];
    const infoToasts: string[] = [];

    (vscode.window as any).createOutputChannel = (name: string) => {
      const ch = makeMockOutputChannel(name);
      createdChannels.push(ch);
      return ch;
    };
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errorToasts.push(msg);
      return undefined;
    };
    (vscode.window as any).showInformationMessage = async (msg: string) => {
      infoToasts.push(msg);
      return undefined;
    };

    const mcpCalls: Array<{ name: string; args: any }> = [];
    let buildRun = 0;
    const mockFsProvider = {
      isWorkspaceHydrating: false,
      hasInteractiveHydration: false,
      getPart: () => "Source",
      callMcpTool: async (name: string, args: any) => {
        mcpCalls.push({ name, args });
        if (args.action === "build") {
          buildRun++;
          if (buildRun === 1) {
            return {
              Status: "Failed",
              errorCount: 12,
              truncated: true,
              jobId: "op:job-1",
              errors: Array.from({ length: 10 }, (_, i) => `error spc0001: Error ${i + 1} (line ${i + 1})`),
            };
          }
          return {
            Status: "Succeeded",
            ErrorCount: 0,
            WarningCount: 0,
            Errors: [],
            Warnings: [],
          };
        }
        if (args.action === "result" && args.job_id === "op:job-1") {
          return {
            Status: "Failed",
            errorCount: 12,
            truncated: false,
            errors: Array.from({ length: 12 }, (_, i) => `error spc0001: Error ${i + 1} (line ${i + 1})`),
          };
        }
        return {};
      },
    } as any;

    const diagnosticProvider = new GxDiagnosticProvider(mockFsProvider);
    const context = makeMockContext();
    const cmdManager = new CommandManager(
      context,
      mockFsProvider,
      {} as any,
      diagnosticProvider,
      {} as any,
      {},
    );

    const targetUri = vscode.Uri.parse("gxkb18:/Procedure/OrderCalc.gx");
    try {
      // First build fails with truncated payload -> follows up via action=result to get all 12 errors
      await cmdManager.runBuildObject(targetUri);

      assert.strictEqual(createdChannels.length, 1, "should create one GeneXus Build output channel");
      assert.strictEqual(createdChannels[0].name, "GeneXus Build");
      assert.strictEqual(mcpCalls[0].args.compact, false, "build request should pass compact: false");
      assert.strictEqual(mcpCalls[1].args.action, "result", "truncated response should trigger action=result follow-up");
      assert.strictEqual(mcpCalls[1].args.compact, false);

      const publishedAfterFail = diagnosticProvider.getBuildDiagnostics(targetUri);
      assert.strictEqual(publishedAfterFail.length, 12, "all 12 untruncated errors should be published");
      assert.strictEqual(publishedAfterFail[0].source, BUILD_DIAGNOSTIC_SOURCE);
      assert.strictEqual(publishedAfterFail[0].code, "spc0001");
      assert.ok(errorToasts.some((m) => m.includes("12")));

      // Second build succeeds -> reuses the same output channel and clears stale diagnostics
      await cmdManager.runBuildObject(targetUri);

      assert.strictEqual(createdChannels.length, 1, "second build must reuse the same OutputChannel");
      assert.strictEqual(
        diagnosticProvider.getBuildDiagnostics(targetUri).length,
        0,
        "successful rebuild must clear stale build diagnostics for the object",
      );
      assert.strictEqual(infoToasts.length, 1);
    } finally {
      diagnosticProvider.dispose();
    }
  });

  test("rebuildAll evaluates Gateway status, publishes diagnostics for multiple objects, and clears on zero errors", async () => {
    const errorToasts: string[] = [];
    const infoToasts: string[] = [];

    (vscode.window as any).createOutputChannel = (name: string) => makeMockOutputChannel(name);
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errorToasts.push(msg);
      return undefined;
    };
    (vscode.window as any).showInformationMessage = async (msg: string) => {
      infoToasts.push(msg);
      return undefined;
    };

    let rebuildRun = 0;
    const mockFsProvider = {
      isWorkspaceHydrating: false,
      hasInteractiveHydration: false,
      getPart: () => "Source",
      callMcpTool: async (_name: string, args: any) => {
        assert.strictEqual(args.action, "rebuild");
        assert.strictEqual(args.compact, false);
        rebuildRun++;
        if (rebuildRun === 1) {
          return {
            Status: "Failed",
            ErrorCount: 2,
            WarningCount: 1,
            Errors: [
              "[gx-object=Procedure:ProcA phase=Specifying]: error spc0001: Missing EndIf (line 10)",
              "[gx-object=Transaction:TrnB phase=Generating]: error gen0005: Invalid formula (line 4)",
            ],
            Warnings: [
              "warning spc0022: Unused variable in Procedure 'ProcA' (line 2)",
            ],
          };
        }
        return {
          Status: "Succeeded",
          ErrorCount: 0,
          WarningCount: 0,
          Errors: [],
          Warnings: [],
        };
      },
    } as any;

    const diagnosticProvider = new GxDiagnosticProvider(mockFsProvider);
    const cmdManager = new CommandManager(
      makeMockContext(),
      mockFsProvider,
      {} as any,
      diagnosticProvider,
      {} as any,
      {},
    );

    const uriA = vscode.Uri.parse("gxkb18:/Procedure/ProcA.gx");
    const uriB = vscode.Uri.parse("gxkb18:/Transaction/TrnB.gx");

    try {
      await cmdManager.runRebuildAll();

      assert.strictEqual(infoToasts.length, 0, "failed rebuildAll must not show a success toast");
      assert.strictEqual(errorToasts.length, 1);
      assert.ok(errorToasts[0].includes("2 error(s)"), `expected error count in toast, got: ${errorToasts[0]}`);

      const diagsA = diagnosticProvider.getBuildDiagnostics(uriA);
      const diagsB = diagnosticProvider.getBuildDiagnostics(uriB);
      assert.strictEqual(diagsA.length, 2, "ProcA should have 1 error and 1 warning");
      assert.strictEqual(diagsB.length, 1, "TrnB should have 1 error");
      assert.strictEqual(diagsB[0].range.start.line, 3); // 1-based line 4 -> 0-based line 3

      // Second rebuild succeeds with 0 errors -> clears all genexus-build diagnostics
      await cmdManager.runRebuildAll();
      assert.strictEqual(diagnosticProvider.getBuildDiagnostics(uriA).length, 0);
      assert.strictEqual(diagnosticProvider.getBuildDiagnostics(uriB).length, 0);
      assert.strictEqual(infoToasts.length, 1);
    } finally {
      diagnosticProvider.dispose();
    }
  });

  test("published GeneXus Build diagnostic integrates with GxCodeActionProvider and AiAutoFixService.proposeFix", async () => {
    const mockFsProvider = {
      isWorkspaceHydrating: false,
      hasInteractiveHydration: false,
      getPart: () => "Source",
      callMcpTool: async () => ({}),
    } as any;

    const diagnosticProvider = new GxDiagnosticProvider(mockFsProvider);
    try {
      const doc = await vscode.workspace.openTextDocument({
        content: "If &Flag = 1\n  &Total = &Unk\nEndIf\n",
        language: "genexus",
      });

      const parsed = parseBuildDiagnostics({
        Status: "Failed",
        Errors: ["error spc0001: Variable '&Unk' is not defined (line 2, col 12)"],
      });
      diagnosticProvider.publishBuildDiagnostics(groupDiagnosticsByUri(parsed, doc.uri));

      const diagnostics = vscode.languages.getDiagnostics(doc.uri);
      const buildDiag = diagnostics.find((d) => d.source === BUILD_DIAGNOSTIC_SOURCE);
      assert.ok(buildDiag, "expected published GeneXus Build diagnostic in vscode.languages.getDiagnostics");

      // 1. GxCodeActionProvider offers Fix with AI Quick Fix
      const codeActionProvider = new GxCodeActionProvider();
      const actions = await codeActionProvider.provideCodeActions(
        doc,
        buildDiag!.range,
        {
          diagnostics: [buildDiag!],
          only: undefined,
          triggerKind: vscode.CodeActionTriggerKind.Invoke,
        },
        {} as vscode.CancellationToken,
      );
      assert.strictEqual(actions.length, 1);
      assert.strictEqual(actions[0].title, "Fix with AI (spc0001)");
      assert.strictEqual(actions[0].command?.command, "nexus-ide.autoFix");
      assert.deepStrictEqual(actions[0].command?.arguments, [doc.uri, buildDiag]);

      // 2. AiAutoFixService.proposeFix consumes the published build diagnostic
      const autoFixService = new AiAutoFixService({
        selectChatModels: async () => [
          {
            id: "mock-model",
            name: "Mock Model",
            vendor: "copilot",
            family: "gpt-4o",
            version: "1.0",
            maxInputTokens: 4096,
            countTokens: async (text) => Math.ceil((typeof text === "string" ? text : text.content).length / 4),
            sendRequest: async () => ({
              text: (async function* () {
                yield JSON.stringify({
                  explanation: "Replaced undefined variable &Unk with 0.",
                  code: "If &Flag = 1\n  &Total = 0\nEndIf\n",
                });
              })(),
            } as unknown as vscode.LanguageModelChatResponse),
          },
        ],
        callMcpTool: async () => ({}),
      });

      const fix = await autoFixService.proposeFix({
        document: doc,
        diagnostic: buildDiag!,
        objectName: "SampleProc",
        partName: "Source",
      });
      assert.strictEqual(fix.status, "proposed");
      if (fix.status === "proposed") {
        assert.ok(fix.promptText.includes("spc0001"));
        assert.ok(fix.code.includes("&Total = 0"));
      }
    } finally {
      diagnosticProvider.dispose();
    }
  });
});
