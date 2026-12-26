import * as assert from "assert";
import * as vscode from "vscode";
import { GxCodeActionProvider } from "../../codeActionProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { CommandManager } from "../../managers/CommandManager";
import { ProviderManager } from "../../managers/ProviderManager";
import { GxReferenceProvider } from "../../referenceProvider";
import {
  buildExtractSubroutineEdit,
  collectSubroutineNames,
  validateSubroutineName,
} from "../../utils/GxExtractRefactor";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

const NO_TOKEN = {} as vscode.CancellationToken;

function contextWith(
  diagnostics: vscode.Diagnostic[],
  only?: vscode.CodeActionKind,
): vscode.CodeActionContext {
  return { diagnostics, only, triggerKind: vscode.CodeActionTriggerKind.Invoke };
}

function unusedVarDiagnostic(range: vscode.Range, code: string | undefined = "GX008"): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(range, "Variable '&Foo' is never used.", vscode.DiagnosticSeverity.Warning);
  diagnostic.code = code;
  diagnostic.source = "GeneXus LSP (Elite)";
  return diagnostic;
}

suite("GxCodeActionProvider - diagnostics-driven quick fixes", () => {
  test("offers 'Remove unused variable' as preferred when a GX008 diagnostic sits at the cursor", async () => {
    const doc = await openDoc("&Foo as Character\n&Bar as Character\n");
    const range = new vscode.Range(0, 0, 0, 4); // "&Foo"
    const diagnostic = unusedVarDiagnostic(range);

    const provider = new GxCodeActionProvider();
    const actions = await provider.provideCodeActions(doc, range, contextWith([diagnostic]), NO_TOKEN);

    assert.strictEqual(actions.length, 1);
    assert.ok(actions[0].title.includes("&Foo"));
    assert.strictEqual(actions[0].isPreferred, true);
    assert.strictEqual(actions[0].diagnostics?.[0], diagnostic);
    assert.strictEqual(actions[0].kind?.value, vscode.CodeActionKind.QuickFix.value);
    assert.ok(actions[0].edit, "expected a WorkspaceEdit that deletes the declaration line");
  });

  test("offers nothing when there is no diagnostic at the cursor, even on a &word", async () => {
    const doc = await openDoc("&Foo as Character\n");
    const range = new vscode.Range(0, 0, 0, 4); // "&Foo", no diagnostics passed in

    const provider = new GxCodeActionProvider();
    const actions = await provider.provideCodeActions(doc, range, contextWith([]), NO_TOKEN);

    assert.strictEqual(actions.length, 0);
  });

  test("offers 'Fix with AI' command quick fix for non-GX008 error diagnostics such as GX001", async () => {
    const doc = await openDoc("For Each\n    Commit\nEndFor\n");
    const range = new vscode.Range(1, 4, 1, 10); // "Commit"
    const diagnostic = new vscode.Diagnostic(range, "Avoid Commit inside For Each.", vscode.DiagnosticSeverity.Error);
    diagnostic.code = "GX001";

    const provider = new GxCodeActionProvider();
    const actions = await provider.provideCodeActions(doc, range, contextWith([diagnostic]), NO_TOKEN);

    assert.strictEqual(actions.length, 1);
    assert.strictEqual(actions[0].title, "Fix with AI (GX001)");
    assert.strictEqual(actions[0].isPreferred, false);
    assert.strictEqual(actions[0].kind?.value, vscode.CodeActionKind.QuickFix.value);
    assert.strictEqual(actions[0].diagnostics?.[0], diagnostic);
    assert.strictEqual(actions[0].edit, undefined, "AI quick fix should run command with preview instead of editing directly");
    assert.strictEqual(actions[0].command?.command, "nexus-ide.autoFix");
    assert.deepStrictEqual(actions[0].command?.arguments, [doc.uri, diagnostic]);
  });

  test("offers 'Fix with AI' for non-GX008 warning diagnostics and omits code suffix when unset", async () => {
    const doc = await openDoc("For Each\n    &x = CustomerName\nEndFor\n");
    const range = new vscode.Range(1, 4, 1, 23);
    const diagnostic = new vscode.Diagnostic(range, "Missing When none clause.", vscode.DiagnosticSeverity.Warning);

    const provider = new GxCodeActionProvider();
    const actions = await provider.provideCodeActions(doc, range, contextWith([diagnostic]), NO_TOKEN);

    assert.strictEqual(actions.length, 1);
    assert.strictEqual(actions[0].title, "Fix with AI");
    assert.strictEqual(actions[0].isPreferred, false);
    assert.strictEqual(actions[0].command?.command, "nexus-ide.autoFix");
    assert.deepStrictEqual(actions[0].command?.arguments, [doc.uri, diagnostic]);
  });

  test("does not offer 'Fix with AI' for Information or Hint diagnostics", async () => {
    const doc = await openDoc("For Each\nEndFor\n");
    const range = new vscode.Range(0, 0, 0, 8);
    const info = new vscode.Diagnostic(range, "Informational note.", vscode.DiagnosticSeverity.Information);
    info.code = "GX099";
    const hint = new vscode.Diagnostic(range, "Style hint.", vscode.DiagnosticSeverity.Hint);

    const provider = new GxCodeActionProvider();
    const actions = await provider.provideCodeActions(doc, range, contextWith([info, hint]), NO_TOKEN);

    assert.strictEqual(actions.length, 0);
  });

  test("falls back to message matching when code is not set", async () => {
    const doc = await openDoc("&Foo as Character\n");
    const range = new vscode.Range(0, 0, 0, 4);
    const diagnostic = new vscode.Diagnostic(range, "Variable '&Foo' is never used.", vscode.DiagnosticSeverity.Warning);
    // code intentionally left unset

    const provider = new GxCodeActionProvider();
    const actions = await provider.provideCodeActions(doc, range, contextWith([diagnostic]), NO_TOKEN);

    assert.strictEqual(actions.length, 1);
    assert.ok(actions[0].title.includes("&Foo"));
  });

  test("does not offer an action when the cursor is outside the diagnostic's range", async () => {
    const doc = await openDoc("&Foo as Character\n&Bar as Character\n");
    const diagRange = new vscode.Range(0, 0, 0, 4); // "&Foo" on line 0
    const cursorRange = new vscode.Range(1, 0, 1, 4); // "&Bar" on line 1
    const diagnostic = unusedVarDiagnostic(diagRange);

    const provider = new GxCodeActionProvider();
    const actions = await provider.provideCodeActions(doc, cursorRange, contextWith([diagnostic]), NO_TOKEN);

    assert.strictEqual(actions.length, 0);
  });
});

suite("GxCodeActionProvider - RefactorExtract actions", () => {
  test("ProviderManager registers GxCodeActionProvider with both QuickFix and RefactorExtract kinds", () => {
    const registered: Array<{
      selector: vscode.DocumentSelector;
      metadata?: vscode.CodeActionProviderMetadata;
    }> = [];
    const origRegister = vscode.languages.registerCodeActionsProvider;
    const subscriptions: vscode.Disposable[] = [];

    (vscode.languages as any).registerCodeActionsProvider = (
      selector: vscode.DocumentSelector,
      _provider: vscode.CodeActionProvider,
      metadata?: vscode.CodeActionProviderMetadata,
    ) => {
      registered.push({ selector, metadata });
      return { dispose: () => {} };
    };

    try {
      const fakeContext = {
        subscriptions,
        extensionPath: "",
        extensionUri: vscode.Uri.file("/"),
      } as unknown as vscode.ExtensionContext;
      const fsProvider = new GxFileSystemProvider();
      const manager = new ProviderManager(fakeContext, fsProvider);
      manager.register();

      assert.strictEqual(registered.length, 1);
      assert.strictEqual(registered[0].selector, "genexus");
      const kinds = registered[0].metadata?.providedCodeActionKinds ?? [];
      assert.deepStrictEqual(
        kinds.map((k) => k.value),
        [
          vscode.CodeActionKind.QuickFix.value,
          vscode.CodeActionKind.RefactorExtract.value,
        ],
      );
    } finally {
      (vscode.languages as any).registerCodeActionsProvider = origRegister;
      for (const sub of subscriptions) {
        sub.dispose();
      }
    }
  });

  test("returns both Extract to Subroutine and Extract to Procedure... for a valid Source selection with no diagnostics", async () => {
    const doc = await openDoc([
      "For Each Order",
      "    &Total = &Qty * &Price",
      "    &Tax = &Total * 0.1",
      "EndFor",
    ].join("\n"));
    const selection = new vscode.Selection(1, 0, 2, 23);

    const provider = new GxCodeActionProvider(() => "Source");
    const actions = await provider.provideCodeActions(
      doc,
      selection,
      contextWith([]),
      NO_TOKEN,
    );

    assert.strictEqual(actions.length, 2);
    assert.strictEqual(actions[0].title, "Extract to Subroutine");
    assert.strictEqual(actions[0].kind?.value, vscode.CodeActionKind.RefactorExtract.value);
    assert.strictEqual(actions[0].command?.command, "nexus-ide.extractSubroutine");
    assert.deepStrictEqual(actions[0].command?.arguments, [doc.uri, selection]);

    assert.strictEqual(actions[1].title, "Extract to Procedure...");
    assert.strictEqual(actions[1].kind?.value, vscode.CodeActionKind.RefactorExtract.value);
    assert.strictEqual(actions[1].command?.command, "nexus-ide.extractProcedure");
    assert.deepStrictEqual(actions[1].command?.arguments, [doc.uri, selection]);
  });

  test("returns extraction actions for valid statement blocks in Events part and balanced nested blocks", async () => {
    const doc = await openDoc([
      "Event 'Save'",
      "    If &IsValid",
      "        &Status = 'OK'",
      "    EndIf",
      "EndEvent",
    ].join("\n"));
    const selection = new vscode.Selection(1, 0, 3, 9);

    const provider = new GxCodeActionProvider(() => "Events");
    const actions = await provider.provideCodeActions(
      doc,
      selection,
      contextWith([]),
      NO_TOKEN,
    );

    assert.strictEqual(actions.length, 2);
    assert.deepStrictEqual(
      actions.map((a) => a.title),
      ["Extract to Subroutine", "Extract to Procedure..."],
    );
  });

  test("filters actions strictly by context.only (QuickFix vs RefactorExtract / Refactor)", async () => {
    const doc = await openDoc([
      "For Each",
      "    Commit",
      "EndFor",
    ].join("\n"));
    const selection = new vscode.Selection(1, 4, 1, 10);
    const diagnostic = new vscode.Diagnostic(
      selection,
      "Avoid Commit inside For Each.",
      vscode.DiagnosticSeverity.Error,
    );
    diagnostic.code = "GX001";

    const provider = new GxCodeActionProvider(() => "Source");

    const quickFixOnly = await provider.provideCodeActions(
      doc,
      selection,
      contextWith([diagnostic], vscode.CodeActionKind.QuickFix),
      NO_TOKEN,
    );
    assert.strictEqual(quickFixOnly.length, 1);
    assert.strictEqual(quickFixOnly[0].kind?.value, vscode.CodeActionKind.QuickFix.value);
    assert.strictEqual(quickFixOnly[0].title, "Fix with AI (GX001)");

    const refactorExtractOnly = await provider.provideCodeActions(
      doc,
      selection,
      contextWith([diagnostic], vscode.CodeActionKind.RefactorExtract),
      NO_TOKEN,
    );
    assert.strictEqual(refactorExtractOnly.length, 2);
    assert.ok(
      refactorExtractOnly.every(
        (a) => a.kind?.value === vscode.CodeActionKind.RefactorExtract.value,
      ),
    );

    const refactorOnly = await provider.provideCodeActions(
      doc,
      selection,
      contextWith([diagnostic], vscode.CodeActionKind.Refactor),
      NO_TOKEN,
    );
    assert.strictEqual(refactorOnly.length, 2);
    assert.ok(
      refactorOnly.every(
        (a) => a.kind?.value === vscode.CodeActionKind.RefactorExtract.value,
      ),
    );
  });

  test("returns no extraction actions for empty, whitespace, comment-only, unbalanced, or non-code selections", async () => {
    const provider = new GxCodeActionProvider(() => "Source");

    // Empty selection
    const basicDoc = await openDoc("&a = 1\n&b = 2\n");
    assert.strictEqual(
      (
        await provider.provideCodeActions(
          basicDoc,
          new vscode.Selection(0, 2, 0, 2),
          contextWith([]),
          NO_TOKEN,
        )
      ).length,
      0,
    );

    // Whitespace-only selection
    const wsDoc = await openDoc("    \n\t  \n&a = 1\n");
    assert.strictEqual(
      (
        await provider.provideCodeActions(
          wsDoc,
          new vscode.Selection(0, 0, 1, 3),
          contextWith([]),
          NO_TOKEN,
        )
      ).length,
      0,
    );

    // Line-comment-only and block-comment-only selections (including mid-block comment)
    const commentDoc = await openDoc([
      "// single line comment",
      "/* block start",
      "   middle of block comment",
      "   block end */",
      "&a = 1",
    ].join("\n"));
    assert.strictEqual(
      (
        await provider.provideCodeActions(
          commentDoc,
          new vscode.Selection(0, 0, 0, 22),
          contextWith([]),
          NO_TOKEN,
        )
      ).length,
      0,
    );
    assert.strictEqual(
      (
        await provider.provideCodeActions(
          commentDoc,
          new vscode.Selection(2, 0, 2, 26),
          contextWith([]),
          NO_TOKEN,
        )
      ).length,
      0,
    );
    assert.strictEqual(
      (
        await provider.provideCodeActions(
          commentDoc,
          new vscode.Selection(0, 0, 3, 15),
          contextWith([]),
          NO_TOKEN,
        )
      ).length,
      0,
    );

    // Unbalanced control blocks: If, For, Sub, Event, and orphan Else
    const unbalancedCases = [
      { content: "If &x > 0\n    &y = 1\nEndIf\n", sel: new vscode.Selection(0, 0, 1, 10) },
      { content: "For Each\n    &y = 1\nEndFor\n", sel: new vscode.Selection(0, 0, 1, 10) },
      { content: "Sub 'Foo'\n    &y = 1\nEndSub\n", sel: new vscode.Selection(0, 0, 1, 10) },
      { content: "Event 'Click'\n    &y = 1\nEndEvent\n", sel: new vscode.Selection(0, 0, 1, 10) },
      { content: "If &x > 0\n    &y = 1\nElse\n    &y = 2\nEndIf\n", sel: new vscode.Selection(2, 0, 3, 10) },
    ];
    for (const tc of unbalancedCases) {
      const doc = await openDoc(tc.content);
      const actions = await provider.provideCodeActions(
        doc,
        tc.sel,
        contextWith([]),
        NO_TOKEN,
      );
      assert.strictEqual(
        actions.length,
        0,
        `expected no extraction actions for unbalanced selection in:\n${tc.content}`,
      );
    }

    // Non-code GeneXus parts: Variables, Structure, Rules
    for (const part of ["Variables", "Structure", "Rules"]) {
      const partProvider = new GxCodeActionProvider(() => part);
      const actions = await partProvider.provideCodeActions(
        basicDoc,
        new vscode.Selection(0, 0, 0, 6),
        contextWith([]),
        NO_TOKEN,
      );
      assert.strictEqual(
        actions.length,
        0,
        `expected no extraction actions for non-code part '${part}'`,
      );
    }
  });

  test("rejects empty and duplicate subroutine names (case-insensitive, ignoring comments)", async () => {
    const doc = await openDoc([
      "// Sub 'CommentedOut'",
      "Sub 'CalculateTotals'",
      "    &Total = 1",
      "EndSub",
      "",
      "Sub UpdateCache",
      "    &Done = True",
      "EndSub",
    ].join("\n"));

    const existing = collectSubroutineNames(doc);
    assert.ok(existing.has("calculatetotals"));
    assert.ok(existing.has("updatecache"));
    assert.strictEqual(existing.has("commentedout"), false);

    assert.ok(validateSubroutineName("", existing));
    assert.ok(validateSubroutineName("   ", existing));
    assert.ok(validateSubroutineName("calculatetotals", existing)?.includes("already exists"));
    assert.ok(validateSubroutineName("UPDATECACHE", existing)?.includes("already exists"));
    assert.strictEqual(validateSubroutineName("CommentedOut", existing), undefined);
    assert.strictEqual(validateSubroutineName("ComputeDiscount", existing), undefined);
  });

  test("applies atomic local subroutine edit on unsaved buffer preserving indentation and supports single-step undo", async () => {
    const original = [
      "For Each Order",
      "    &Total = &Qty * &Price",
      "    &Tax = &Total * 0.1",
      "EndFor",
      "",
    ].join("\n");
    const doc = await openDoc(original);
    const editor = await vscode.window.showTextDocument(doc);
    const selection = new vscode.Selection(1, 0, 2, 23);

    const edit = buildExtractSubroutineEdit(doc, selection, "CalculateTax", "    ");
    const applied = await vscode.workspace.applyEdit(edit);
    assert.strictEqual(applied, true);

    const expected = [
      "For Each Order",
      "    Do 'CalculateTax'",
      "EndFor",
      "",
      "Sub 'CalculateTax'",
      "    &Total = &Qty * &Price",
      "    &Tax = &Total * 0.1",
      "EndSub",
      "",
    ].join("\n");
    assert.strictEqual(editor.document.getText(), expected);

    // Single-step undo must revert both the Do replacement and appended Sub block
    await vscode.commands.executeCommand("undo");
    assert.strictEqual(editor.document.getText(), original);
  });

  test("nexus-ide.extractSubroutine rejects duplicate names and applies atomic edit via command", async () => {
    const original = [
      "&Total = &Qty * &Price",
      "&Tax = &Total * 0.1",
      "",
      "Sub 'ExistingSub'",
      "    &x = 1",
      "EndSub",
      "",
    ].join("\n");
    const doc = await openDoc(original);
    const selection = new vscode.Selection(0, 0, 1, 19);

    const registeredCommands = new Map<string, (...args: any[]) => any>();
    const errorMessages: string[] = [];
    const inputQueue: Array<string | undefined> = ["existingsub", "ComputeTax"];

    const origRegister = vscode.commands.registerCommand;
    const origShowInputBox = vscode.window.showInputBox;
    const origShowError = vscode.window.showErrorMessage;
    const subscriptions: vscode.Disposable[] = [];

    (vscode.commands as any).registerCommand = (
      id: string,
      cb: (...args: any[]) => any,
    ) => {
      registeredCommands.set(id, cb);
      return { dispose: () => {} };
    };
    (vscode.window as any).showInputBox = async () => inputQueue.shift();
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      errorMessages.push(msg);
      return undefined;
    };

    try {
      const fsProvider = new GxFileSystemProvider();
      const manager = new CommandManager(
        {
          subscriptions,
          extensionPath: "",
          extensionUri: vscode.Uri.file("/"),
          globalState: { get: () => undefined, update: async () => {} },
        } as unknown as vscode.ExtensionContext,
        fsProvider,
        { refresh: () => {} } as any,
        { refreshAll: async () => {} } as any,
        {} as any,
        {} as any,
        {} as any,
        new GxReferenceProvider(fsProvider),
      );
      manager.register();

      const handler = registeredCommands.get("nexus-ide.extractSubroutine")!;
      assert.ok(handler, "expected nexus-ide.extractSubroutine to be registered");

      // First invocation: duplicate name rejected without modifying document
      await handler(doc.uri, selection);
      assert.strictEqual(errorMessages.length, 1);
      assert.ok(errorMessages[0].includes("already exists"));
      assert.strictEqual(doc.getText(), original);

      // Second invocation: valid name applies atomic edit
      await handler(doc.uri, selection);
      assert.strictEqual(errorMessages.length, 1);
      assert.ok(doc.getText().includes("Do 'ComputeTax'"));
      assert.ok(doc.getText().includes("Sub 'ComputeTax'\n    &Total = &Qty * &Price\n    &Tax = &Total * 0.1\nEndSub"));
    } finally {
      (vscode.commands as any).registerCommand = origRegister;
      (vscode.window as any).showInputBox = origShowInputBox;
      (vscode.window as any).showErrorMessage = origShowError;
      for (const sub of subscriptions) {
        sub.dispose();
      }
    }
  });

  test("nexus-ide.extractProcedure accepts explicit targetUri and targetRange from lightbulb", async () => {
    const targetUri = vscode.Uri.parse("gxkb18:/Procedure/OrderProcessor.gx");
    const targetRange = new vscode.Range(1, 4, 2, 23);
    const targetEditor = {
      document: {
        uri: targetUri,
        isDirty: false,
        getText: (r: vscode.Range) =>
          r === targetRange ? "&Total = &Qty * &Price\n    &Tax = &Total * 0.1" : "",
      },
      selection: new vscode.Selection(0, 0, 0, 0),
    } as unknown as vscode.TextEditor;

    const registeredCommands = new Map<string, (...args: any[]) => any>();
    const refactorCalls: Array<{ name: string; args: any }> = [];
    const origRegister = vscode.commands.registerCommand;
    const origExecute = vscode.commands.executeCommand;
    const origShowInputBox = vscode.window.showInputBox;
    const origShowInfo = vscode.window.showInformationMessage;
    const origWithProgress = vscode.window.withProgress;
    const origVisibleDesc = Object.getOwnPropertyDescriptor(
      vscode.window,
      "visibleTextEditors",
    );
    const subscriptions: vscode.Disposable[] = [];

    (vscode.commands as any).registerCommand = (
      id: string,
      cb: (...args: any[]) => any,
    ) => {
      registeredCommands.set(id, cb);
      return { dispose: () => {} };
    };
    (vscode.commands as any).executeCommand = async () => undefined;
    (vscode.window as any).showInputBox = async () => "CalcOrderTax";
    (vscode.window as any).showInformationMessage = async () => undefined;
    (vscode.window as any).withProgress = async (_opts: any, task: any) =>
      task({ report: () => {} }, { isCancellationRequested: false });
    Object.defineProperty(vscode.window, "visibleTextEditors", {
      configurable: true,
      get: () => [targetEditor],
    });

    try {
      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).callMcpTool = async (name: string, args: any) => {
        refactorCalls.push({ name, args });
        return { status: "ok" };
      };
      (fsProvider as any).fireFileChange = () => {};

      const manager = new CommandManager(
        {
          subscriptions,
          extensionPath: "",
          extensionUri: vscode.Uri.file("/"),
          globalState: { get: () => undefined, update: async () => {} },
        } as unknown as vscode.ExtensionContext,
        fsProvider,
        { refresh: () => {} } as any,
        { refreshAll: async () => {} } as any,
        {} as any,
        {} as any,
        {} as any,
        new GxReferenceProvider(fsProvider),
      );
      manager.register();

      const handler = registeredCommands.get("nexus-ide.extractProcedure")!;
      await handler(targetUri, targetRange);

      assert.strictEqual(refactorCalls.length, 1);
      assert.strictEqual(refactorCalls[0].name, "genexus_refactor");
      assert.strictEqual(refactorCalls[0].args.action, "ExtractProcedure");
      assert.strictEqual(refactorCalls[0].args.objectName, "OrderProcessor");
      assert.strictEqual(
        refactorCalls[0].args.code,
        "&Total = &Qty * &Price\n    &Tax = &Total * 0.1",
      );
      assert.strictEqual(refactorCalls[0].args.procedureName, "CalcOrderTax");
    } finally {
      (vscode.commands as any).registerCommand = origRegister;
      (vscode.commands as any).executeCommand = origExecute;
      (vscode.window as any).showInputBox = origShowInputBox;
      (vscode.window as any).showInformationMessage = origShowInfo;
      (vscode.window as any).withProgress = origWithProgress;
      if (origVisibleDesc) {
        Object.defineProperty(vscode.window, "visibleTextEditors", origVisibleDesc);
      }
      for (const sub of subscriptions) {
        sub.dispose();
      }
    }
  });
});