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
      const position = new vscode.Position(0, wordStart + 1);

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
      const position = new vscode.Position(0, wordStart + 1);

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
});
