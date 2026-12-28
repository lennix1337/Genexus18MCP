import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { GxRenameProvider } from "../../renameProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxShadowService } from "../../gxShadowService";

const NO_TOKEN = {} as vscode.CancellationToken;

// Attribute rename (the reachable path for the default word pattern, which excludes '&')
// warns the user with a Yes/No prompt about a reorg check. In a headless test run there is
// no one to click it, so we stub it out for the duration of each test to avoid hanging.
async function withStubbedReorgPrompt<T>(fn: () => Promise<T>): Promise<T> {
  const original = vscode.window.showWarningMessage;
  (vscode.window as any).showWarningMessage = async () => undefined;
  try {
    return await fn();
  } finally {
    (vscode.window as any).showWarningMessage = original;
  }
}

// The FileSystemProvider's Content-Cache constructor tries to reach a real gateway on
// construction of GxGatewayClient only lazily (on calls), so a bare `new GxFileSystemProvider()`
// is safe to use without a running backend as long as we stub `refactor`/`fireFileChange`.
suite("GxRenameProvider - editor refresh on rename", () => {
  test("re-hydrates and refreshes the open editor when the server refactor succeeds", async () => {
    // GxUriParser.isGeneXusUri only recognizes 'file' scheme docs that live under the
    // configured shadow root, so the mirror file must be created inside it.
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-shadow-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "Total.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    assert.strictEqual(doc.isDirty, false, "precondition: freshly opened file must not be dirty");

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).refactor = async () => ({ message: "Renamed OK" });

    let hydrateCalledWith: vscode.Uri | undefined;
    (shadowService as any).hydrateOpenedFile = async (uri: vscode.Uri) => {
      hydrateCalledWith = uri;
      return true;
    };

    let fireFileChangeCalledWith: vscode.Uri | undefined;
    (fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
      fireFileChangeCalledWith = uri;
    };

    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const edit = await withStubbedReorgPrompt(() =>
      provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN),
    );

    assert.ok(edit, "expected a WorkspaceEdit to be returned on success");
    assert.ok(hydrateCalledWith, "expected hydrateOpenedFile to be invoked to refresh the editor");
    assert.strictEqual(hydrateCalledWith!.toString(), doc.uri.toString());
    assert.ok(fireFileChangeCalledWith, "expected fireFileChange to be invoked so VS Code reloads the content");
    assert.strictEqual(fireFileChangeCalledWith!.toString(), doc.uri.toString());
  });

  test("does NOT refresh the editor when the server refactor reports an error", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-doc-err-"));
    const filePath = path.join(tempDir, "Total.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).refactor = async () => ({ error: "Rename failed on server" });

    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-shadow-err-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);

    let hydrateCalled = false;
    (shadowService as any).hydrateOpenedFile = async () => {
      hydrateCalled = true;
      return true;
    };

    let fireFileChangeCalled = false;
    (fsProvider as any).fireFileChange = () => {
      fireFileChangeCalled = true;
    };

    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const edit = await withStubbedReorgPrompt(() =>
      provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN),
    );

    assert.strictEqual(edit, undefined, "expected undefined to be returned on failure");
    assert.strictEqual(hydrateCalled, false, "hydrateOpenedFile must NOT be invoked on a failed rename");
    assert.strictEqual(fireFileChangeCalled, false, "fireFileChange must NOT be invoked on a failed rename");
  });

  test("skips refreshing a dirty document and warns the user instead of hydrating it", async () => {
    // Same shadow-root-backed 'file' document as the success test, but the document goes
    // dirty *while the refactor call is in flight* (a concurrent edit), so it is clean at
    // entry (the pre-rename dirty guard added in provideRenameEdits does not intercept it)
    // and only dirty by the time refreshAffectedEditors runs — this is exactly what that
    // post-rename skip (mirroring SyncManager.handleUpdateNotification) must catch.
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-shadow-dirty-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "Total.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    assert.strictEqual(doc.isDirty, false, "precondition: freshly opened file must not be dirty at entry");

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).refactor = async () => {
      // Simulate a concurrent edit landing while the KB-side rename is in flight.
      const dirtyEdit = new vscode.WorkspaceEdit();
      dirtyEdit.insert(doc.uri, new vscode.Position(0, 0), "// dirty\n");
      await vscode.workspace.applyEdit(dirtyEdit);
      return { message: "Renamed OK" };
    };

    let hydrateCalled = false;
    (shadowService as any).hydrateOpenedFile = async () => {
      hydrateCalled = true;
      return true;
    };

    let fireFileChangeCalled = false;
    (fsProvider as any).fireFileChange = () => {
      fireFileChangeCalled = true;
    };

    let warnedAboutDirty = false;
    const originalShowWarning = vscode.window.showWarningMessage;
    (vscode.window as any).showWarningMessage = async (message: string) => {
      if (message.includes("unsaved changes")) {
        warnedAboutDirty = true;
      }
      return undefined;
    };

    try {
      const provider = new GxRenameProvider(fsProvider, shadowService);
      const wordStart = doc.getText().indexOf("Total");
      const position = new vscode.Position(0, wordStart + 1);

      const edit = await provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN);

      assert.ok(edit, "expected a WorkspaceEdit to still be returned on success");
      assert.strictEqual(hydrateCalled, false, "hydrateOpenedFile must NOT be invoked for a dirty document");
      assert.strictEqual(fireFileChangeCalled, false, "fireFileChange must NOT be invoked for a dirty document");
      assert.ok(warnedAboutDirty, "expected the user to be warned that the dirty document was skipped");
    } finally {
      (vscode.window as any).showWarningMessage = originalShowWarning;
    }
  });
});

suite("GxRenameProvider - pre-rename dirty document guard", () => {
  test("clean document: proceeds straight to refactor without prompting", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-guard-clean-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "Total.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    assert.strictEqual(doc.isDirty, false, "precondition: freshly opened file must not be dirty");

    const fsProvider = new GxFileSystemProvider();
    let refactorCalled = false;
    (fsProvider as any).refactor = async () => {
      refactorCalled = true;
      return { message: "Renamed OK" };
    };
    (fsProvider as any).fireFileChange = () => {};
    (shadowService as any).hydrateOpenedFile = async () => true;

    let warningShown = false;
    const originalShowWarning = vscode.window.showWarningMessage;
    (vscode.window as any).showWarningMessage = async () => {
      warningShown = true;
      return undefined;
    };

    try {
      const provider = new GxRenameProvider(fsProvider, shadowService);
      const wordStart = doc.getText().indexOf("Total");
      const position = new vscode.Position(0, wordStart + 1);

      const edit = await provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN);

      assert.ok(edit, "expected a WorkspaceEdit to be returned on success");
      assert.strictEqual(refactorCalled, true, "expected refactor to be called for a clean document");
      assert.strictEqual(warningShown, false, "expected no prompt for a clean document");
    } finally {
      (vscode.window as any).showWarningMessage = originalShowWarning;
    }
  });

  test("dirty document + user cancels: refactor is never called and undefined is returned", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-guard-cancel-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "Total.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), "// dirty\n");
    await vscode.workspace.applyEdit(edit);
    assert.strictEqual(doc.isDirty, true, "precondition: the document must be dirty after an unsaved edit");

    const fsProvider = new GxFileSystemProvider();
    let refactorCalled = false;
    (fsProvider as any).refactor = async () => {
      refactorCalled = true;
      return { message: "Renamed OK" };
    };
    (fsProvider as any).fireFileChange = () => {};
    (shadowService as any).hydrateOpenedFile = async () => true;

    const originalShowWarning = vscode.window.showWarningMessage;
    (vscode.window as any).showWarningMessage = async () => undefined; // simulates dismiss/cancel

    try {
      const provider = new GxRenameProvider(fsProvider, shadowService);
      const wordStart = doc.getText().indexOf("Total");
      const position = doc.positionAt(wordStart + 1);

      const result = await provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN);

      assert.strictEqual(result, undefined, "expected undefined to be returned when the user cancels");
      assert.strictEqual(refactorCalled, false, "expected refactor NOT to be called when the user cancels");
    } finally {
      (vscode.window as any).showWarningMessage = originalShowWarning;
    }
  });

  test("dirty document + user saves: document.save() is called before refactor, then refactor proceeds", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-guard-save-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "Total.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), "// dirty\n");
    await vscode.workspace.applyEdit(edit);
    assert.strictEqual(doc.isDirty, true, "precondition: the document must be dirty after an unsaved edit");

    const fsProvider = new GxFileSystemProvider();
    const callOrder: string[] = [];
    (fsProvider as any).refactor = async () => {
      callOrder.push("refactor");
      return { message: "Renamed OK" };
    };
    (fsProvider as any).fireFileChange = () => {};
    (shadowService as any).hydrateOpenedFile = async () => true;

    const originalShowWarning = vscode.window.showWarningMessage;
    (vscode.window as any).showWarningMessage = async () => "Save and Rename";

    try {
      const provider = new GxRenameProvider(fsProvider, shadowService);
      const wordStart = doc.getText().indexOf("Total");
      const position = doc.positionAt(wordStart + 1);

      const result = await provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN);

      assert.ok(result, "expected a WorkspaceEdit to be returned once the save+rename proceeds");
      assert.strictEqual(doc.isDirty, false, "expected document.save() to have persisted the edit");
      assert.deepStrictEqual(callOrder, ["refactor"], "expected refactor to be called after the save");
    } finally {
      (vscode.window as any).showWarningMessage = originalShowWarning;
    }
  });
});

suite("GxRenameProvider - routes to the correct server action based on token kind", () => {
  test("renaming a variable ('&Total') sends action: 'RenameVariable' to the server", async () => {
    // VS Code's default word pattern excludes '&', so the word range only ever covers
    // "Total" — detection must come from the character preceding the range, not the word
    // text itself. This is the exact bug: before the fix, isVariable was always false here.
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-route-var-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "Total.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).fireFileChange = () => {};
    (shadowService as any).hydrateOpenedFile = async () => true;

    let receivedArgs: any;
    (fsProvider as any).refactor = async (args: any) => {
      receivedArgs = args;
      return { message: "Renamed OK" };
    };

    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    await provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN);

    assert.ok(receivedArgs, "expected provider.refactor to have been called");
    assert.strictEqual(receivedArgs.action, "RenameVariable");
    assert.strictEqual(receivedArgs.target, "Total");
  });

  test("renaming a non-variable token (e.g. an attribute) sends action: 'RenameAttribute' to the server", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-route-attr-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "AttributeBlue.gx");
    fs.writeFileSync(filePath, "AttributeBlue = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).fireFileChange = () => {};
    (shadowService as any).hydrateOpenedFile = async () => true;

    let receivedArgs: any;
    (fsProvider as any).refactor = async (args: any) => {
      receivedArgs = args;
      return { message: "Renamed OK" };
    };

    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("AttributeBlue");
    const position = new vscode.Position(0, wordStart + 1);

    await withStubbedReorgPrompt(() =>
      provider.provideRenameEdits(doc, position, "AttributeGreen", NO_TOKEN),
    );

    assert.ok(receivedArgs, "expected provider.refactor to have been called");
    assert.strictEqual(receivedArgs.action, "RenameAttribute");
    assert.strictEqual(receivedArgs.target, "AttributeBlue");
  });

  test("formats canonical McpResponse.Err with message and hint without [object Object] on rename failure", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-struct-err-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "Total.gx");
    fs.writeFileSync(filePath, "&Total = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).refactor = async () => ({
      status: "error",
      target: "Total",
      error: {
        code: "InvalidIdentifier",
        message: "New variable name '123Bad' is not valid.",
        hint: "Start variable names with a letter.",
      },
    });

    let hydrateCalled = false;
    (shadowService as any).hydrateOpenedFile = async () => {
      hydrateCalled = true;
      return true;
    };

    const shownErrors: string[] = [];
    const origShowError = vscode.window.showErrorMessage;
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      shownErrors.push(msg);
      return undefined;
    };

    try {
      const provider = new GxRenameProvider(fsProvider, shadowService);
      const wordStart = doc.getText().indexOf("Total");
      const position = new vscode.Position(0, wordStart + 1);

      const edit = await withStubbedReorgPrompt(() =>
        provider.provideRenameEdits(doc, position, "123Bad", NO_TOKEN),
      );

      assert.strictEqual(edit, undefined);
      assert.strictEqual(hydrateCalled, false);
      assert.strictEqual(shownErrors.length, 1);
      assert.ok(shownErrors[0].includes("New variable name '123Bad' is not valid."));
      assert.ok(shownErrors[0].includes("Hint: Start variable names with a letter."));
      assert.ok(!shownErrors[0].includes("[object Object]"));
    } finally {
      (vscode.window as any).showErrorMessage = origShowError;
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    }
  });

  test("renaming a variable with cursor directly on '&' and '&'-prefixed newName strips '&'", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-amp-"));
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
      const filePath = path.join(shadowRoot, "Total.gx");
      fs.writeFileSync(filePath, "&Total = 1");
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).fireFileChange = () => {};
      (shadowService as any).hydrateOpenedFile = async () => true;

      let receivedArgs: any;
      (fsProvider as any).refactor = async (args: any) => {
        receivedArgs = args;
        return { message: "Renamed OK" };
      };

      const provider = new GxRenameProvider(fsProvider, shadowService);
      const position = new vscode.Position(0, 0); // cursor directly on '&'

      const edit = await provider.provideRenameEdits(doc, position, "&NewTotal", NO_TOKEN);

      assert.ok(edit, "expected WorkspaceEdit on valid variable rename");
      assert.ok(receivedArgs, "expected provider.refactor to be called");
      assert.strictEqual(receivedArgs.action, "RenameVariable");
      assert.strictEqual(receivedArgs.target, "Total");
      assert.strictEqual(receivedArgs.newName, "NewTotal");
    } finally {
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    }
  });

  test("provideRenameEdits returns undefined without calling refactor on non-renameable tokens", async () => {
    const doc = await vscode.workspace.openTextDocument({
      language: "genexus",
      content: "For Each\n// &CommentVar\nEndFor",
    });

    const fsProvider = new GxFileSystemProvider();
    let refactorCalled = false;
    (fsProvider as any).refactor = async () => {
      refactorCalled = true;
      return { message: "Renamed OK" };
    };

    const provider = new GxRenameProvider(fsProvider);
    const keywordResult = await provider.provideRenameEdits(
      doc,
      new vscode.Position(0, 1), // "For"
      "Other",
      NO_TOKEN,
    );
    const commentResult = await provider.provideRenameEdits(
      doc,
      new vscode.Position(1, 5), // "&CommentVar" inside // comment
      "Other",
      NO_TOKEN,
    );

    assert.strictEqual(keywordResult, undefined);
    assert.strictEqual(commentResult, undefined);
    assert.strictEqual(refactorCalled, false);
  });
});

suite("GxRenameProvider - prepareRename token validation", () => {
  async function openGxDoc(content: string): Promise<vscode.TextDocument> {
    return vscode.workspace.openTextDocument({ language: "genexus", content });
  }

  function createProvider(): GxRenameProvider {
    return new GxRenameProvider(new GxFileSystemProvider());
  }

  test("accepts a valid variable when cursor is inside the identifier", async () => {
    const doc = await openGxDoc("&Total = 1");
    const provider = createProvider();

    const prepared = provider.prepareRename(doc, new vscode.Position(0, 3), NO_TOKEN);
    assert.strictEqual(prepared.placeholder, "Total");
    assert.strictEqual(prepared.range.start.line, 0);
    assert.strictEqual(prepared.range.start.character, 1);
    assert.strictEqual(prepared.range.end.line, 0);
    assert.strictEqual(prepared.range.end.character, 6);
  });

  test("accepts a valid variable when cursor is directly on the leading '&'", async () => {
    const doc = await openGxDoc("  &Total = 1");
    const provider = createProvider();

    const prepared = provider.prepareRename(doc, new vscode.Position(0, 2), NO_TOKEN);
    assert.strictEqual(prepared.placeholder, "Total");
    assert.strictEqual(prepared.range.start.character, 3);
    assert.strictEqual(prepared.range.end.character, 8);
  });

  test("accepts variables whose names match GeneXus keywords or native functions", async () => {
    const doc = await openGxDoc("&Date = Today()\n&Error = Str(&Total, 10, 0)");
    const provider = createProvider();

    const datePrepared = provider.prepareRename(doc, new vscode.Position(0, 2), NO_TOKEN);
    assert.strictEqual(datePrepared.placeholder, "Date");

    const errorPrepared = provider.prepareRename(doc, new vscode.Position(1, 2), NO_TOKEN);
    assert.strictEqual(errorPrepared.placeholder, "Error");
  });

  test("accepts a valid bare attribute", async () => {
    const doc = await openGxDoc("AttributeBlue = 1");
    const provider = createProvider();

    const prepared = provider.prepareRename(doc, new vscode.Position(0, 4), NO_TOKEN);
    assert.strictEqual(prepared.placeholder, "AttributeBlue");
    assert.strictEqual(prepared.range.start.character, 0);
    assert.strictEqual(prepared.range.end.character, "AttributeBlue".length);
  });

  test("rejects GeneXus keywords", async () => {
    const doc = await openGxDoc("For Each\nIf &Total > 0\nEndIf\nEndFor");
    const provider = createProvider();

    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 1), NO_TOKEN),
      /keyword/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(1, 1), NO_TOKEN),
      /keyword/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(2, 2), NO_TOKEN),
      /keyword/i,
    );
  });

  test("rejects tokens inside // line comments", async () => {
    const doc = await openGxDoc("AttributeBlue = 1 // AttributeBlue &Total");
    const provider = createProvider();

    const commentAttrCol = doc.lineAt(0).text.lastIndexOf("AttributeBlue") + 2;
    const commentVarCol = doc.lineAt(0).text.indexOf("&Total") + 2;
    const commentAmpCol = doc.lineAt(0).text.indexOf("&Total");

    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, commentAttrCol), NO_TOKEN),
      /comment|string/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, commentVarCol), NO_TOKEN),
      /comment|string/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, commentAmpCol), NO_TOKEN),
      /No renameable|comment|string/i,
    );
  });

  test("rejects tokens inside multi-line /* ... */ block comments opened on an earlier line", async () => {
    const doc = await openGxDoc("/* start comment\nAttributeBlue = &Total\nend */ AttributeGreen = 2");
    const provider = createProvider();

    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(1, 3), NO_TOKEN),
      /comment|string/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(1, 18), NO_TOKEN),
      /comment|string/i,
    );

    // Code after closing */ on line 2 must still be renameable.
    const afterCloseCol = doc.lineAt(2).text.indexOf("AttributeGreen") + 2;
    const prepared = provider.prepareRename(doc, new vscode.Position(2, afterCloseCol), NO_TOKEN);
    assert.strictEqual(prepared.placeholder, "AttributeGreen");
  });

  test("rejects tokens inside single- and double-quoted string literals", async () => {
    const doc = await openGxDoc('&Msg = "AttributeBlue &Total"\n&Other = \'AttributeGreen &Count\'');
    const provider = createProvider();

    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 10), NO_TOKEN),
      /comment|string/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 24), NO_TOKEN),
      /comment|string/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(1, 12), NO_TOKEN),
      /comment|string/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(1, 27), NO_TOKEN),
      /comment|string/i,
    );
  });

  test("rejects numeric literals", async () => {
    const doc = await openGxDoc("&Total = 12345");
    const provider = createProvider();

    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 11), NO_TOKEN),
      /not a valid GeneXus identifier/i,
    );
  });

  test("rejects built-in GeneXus native functions", async () => {
    const doc = await openGxDoc("&Now = ServerNow()\n&Day = Today()");
    const provider = createProvider();

    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 10), NO_TOKEN),
      /built-in/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(1, 9), NO_TOKEN),
      /built-in/i,
    );
  });

  test("rejects dot-qualified member accesses", async () => {
    const doc = await openGxDoc("&Customer.MemberName = 'Ada'");
    const provider = createProvider();

    const memberCol = doc.lineAt(0).text.indexOf("MemberName") + 2;
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, memberCol), NO_TOKEN),
      /member/i,
    );

    // The root variable before the dot remains renameable.
    const prepared = provider.prepareRename(doc, new vscode.Position(0, 3), NO_TOKEN);
    assert.strictEqual(prepared.placeholder, "Customer");
  });

  test("rejects whitespace, punctuation, and cancelled tokens", async () => {
    const doc = await openGxDoc("   &Total = 1");
    const provider = createProvider();

    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 0), NO_TOKEN),
      /No renameable/i,
    );
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 10), NO_TOKEN),
      /No renameable/i,
    );

    const cancelledToken = { isCancellationRequested: true } as vscode.CancellationToken;
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 5), cancelledToken),
      /cancelled/i,
    );
  });
});
