import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  APPLY_RENAME_CONFIRM_LABEL,
  GxRenameProvider,
  extractRenamePreview,
  formatRenamePreviewMessage,
  normalizeSubroutineNewName,
  resolveRenameTarget,
} from "../../renameProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxShadowService } from "../../gxShadowService";

const NO_TOKEN = {} as vscode.CancellationToken;

// Attribute rename warns the user with a Yes/No prompt about a reorg check, and all KB
// renames show a modal dry-run preview confirmation via showInformationMessage. In a
// headless test run there is no one to click them, so we stub them for the duration of
// each test to avoid hanging.
async function withStubbedRenamePrompts<T>(
  fn: () => Promise<T>,
  options?: {
    confirmDryRun?: boolean;
    onPreview?: (message: string, detail?: string) => void;
    onReorgWarning?: (message: string) => void;
  },
): Promise<T> {
  const originalWarning = vscode.window.showWarningMessage;
  const originalInfo = vscode.window.showInformationMessage;
  const confirmDryRun = options?.confirmDryRun ?? true;

  (vscode.window as any).showWarningMessage = async (message: string) => {
    options?.onReorgWarning?.(message);
    return undefined;
  };
  (vscode.window as any).showInformationMessage = async (
    message: string,
    optsOrItem?: unknown,
    ...items: unknown[]
  ) => {
    const isModal =
      optsOrItem && typeof optsOrItem === "object" && (optsOrItem as any).modal === true;
    if (isModal && items.includes(APPLY_RENAME_CONFIRM_LABEL)) {
      options?.onPreview?.(message, (optsOrItem as any).detail);
      return confirmDryRun ? APPLY_RENAME_CONFIRM_LABEL : undefined;
    }
    return undefined;
  };
  try {
    return await fn();
  } finally {
    (vscode.window as any).showWarningMessage = originalWarning;
    (vscode.window as any).showInformationMessage = originalInfo;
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
    const refactorCalls: any[] = [];
    (fsProvider as any).refactor = async (args: any) => {
      refactorCalls.push(args);
      if (args.dryRun) {
        return {
          status: "ok",
          code: "DryRun",
          result: { preview: { action: "RenameVariable", objectName: "Total", oldName: "Total", newName: "NewTotal" } },
        };
      }
      return { message: "Renamed OK" };
    };

    let hydrateCalledWith: vscode.Uri | undefined;
    (shadowService as any).hydrateOpenedFile = async (uri: vscode.Uri) => {
      hydrateCalledWith = uri;
      return { status: "hydrated", ok: true };
    };

    let fireFileChangeCalledWith: vscode.Uri | undefined;
    (fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
      fireFileChangeCalledWith = uri;
    };

    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const edit = await withStubbedRenamePrompts(() =>
      provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN),
    );

    assert.ok(edit, "expected a WorkspaceEdit to be returned on success");
    assert.strictEqual(refactorCalls.length, 2, "expected dryRun followed by live refactor");
    assert.strictEqual(refactorCalls[0].dryRun, true);
    assert.strictEqual(refactorCalls[1].dryRun, false);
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
      return { status: "hydrated", ok: true };
    };

    let fireFileChangeCalled = false;
    (fsProvider as any).fireFileChange = () => {
      fireFileChangeCalled = true;
    };

    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const edit = await withStubbedRenamePrompts(() =>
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
    (fsProvider as any).refactor = async (args: any) => {
      if (args.dryRun) {
        return {
          status: "ok",
          code: "DryRun",
          result: { preview: { action: "RenameVariable", objectName: "Total", oldName: "Total", newName: "NewTotal" } },
        };
      }
      // Simulate a concurrent edit landing while the live KB-side rename is in flight.
      const dirtyEdit = new vscode.WorkspaceEdit();
      dirtyEdit.insert(doc.uri, new vscode.Position(0, 0), "// dirty\n");
      await vscode.workspace.applyEdit(dirtyEdit);
      return { message: "Renamed OK" };
    };

    let hydrateCalled = false;
    (shadowService as any).hydrateOpenedFile = async () => {
      hydrateCalled = true;
      return { status: "hydrated", ok: true };
    };

    let fireFileChangeCalled = false;
    (fsProvider as any).fireFileChange = () => {
      fireFileChangeCalled = true;
    };

    let warnedAboutDirty = false;
    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const edit = await withStubbedRenamePrompts(
      () => provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN),
      {
        onReorgWarning: (message) => {
          if (message.includes("unsaved changes")) {
            warnedAboutDirty = true;
          }
        },
      },
    );

    assert.ok(edit, "expected a WorkspaceEdit to still be returned on success");
    assert.strictEqual(hydrateCalled, false, "hydrateOpenedFile must NOT be invoked for a dirty document");
    assert.strictEqual(fireFileChangeCalled, false, "fireFileChange must NOT be invoked for a dirty document");
    assert.ok(warnedAboutDirty, "expected the user to be warned that the dirty document was skipped");
  });

  test("shows the KB read error once per rename when refresh fails and still fires file change", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-refresh-err-"));
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
      const filePath = path.join(shadowRoot, "Total.gx");
      const rulesPath = path.join(shadowRoot, "Total.Rules.gx");
      fs.writeFileSync(filePath, "&Total = 1");
      fs.writeFileSync(rulesPath, "Rules");
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      const rulesDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(rulesPath));

      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).refactor = async (args: any) => {
        if (args.dryRun) {
          return {
            status: "ok",
            code: "DryRun",
            result: { preview: { action: "RenameVariable", objectName: "Total", oldName: "Total", newName: "NewTotal" } },
          };
        }
        return { message: "Renamed OK" };
      };
      const rulesName = path.basename(rulesPath).toLowerCase();
      (shadowService as any).hydrateOpenedFile = async (uri: vscode.Uri) => {
        if (path.basename(uri.fsPath).toLowerCase() === rulesName) {
          return {
            status: "failed",
            ok: false,
            errorMessage: "Failed to read Total Rules from KB: Object locked",
          };
        }
        return { status: "failed", ok: false };
      };

      const firedUris: string[] = [];
      (fsProvider as any).fireFileChange = (uri: vscode.Uri) => {
        firedUris.push(uri.toString());
      };

      const shownErrors: string[] = [];
      const origShowError = vscode.window.showErrorMessage;
      (vscode.window as any).showErrorMessage = async (message: string) => {
        shownErrors.push(message);
        return undefined;
      };

      try {
        const provider = new GxRenameProvider(fsProvider, shadowService);
        const wordStart = doc.getText().indexOf("Total");
        const position = new vscode.Position(0, wordStart + 1);
        const edit = await withStubbedRenamePrompts(() =>
          provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN),
        );

        assert.ok(edit, "expected WorkspaceEdit on successful rename");
        assert.deepStrictEqual(shownErrors, [
          "Failed to read Total Rules from KB: Object locked",
        ]);
        assert.strictEqual(firedUris.length, 2);
        assert.ok(firedUris.includes(doc.uri.toString()));
        assert.ok(firedUris.includes(rulesDoc.uri.toString()));
      } finally {
        (vscode.window as any).showErrorMessage = origShowError;
      }
    } finally {
      fs.rmSync(shadowRoot, { recursive: true, force: true });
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
    (fsProvider as any).refactor = async (args: any) => {
      refactorCalled = true;
      if (args.dryRun) {
        return {
          status: "ok",
          code: "DryRun",
          result: { preview: { action: "RenameVariable", objectName: "Total", oldName: "Total", newName: "NewTotal" } },
        };
      }
      return { message: "Renamed OK" };
    };
    (fsProvider as any).fireFileChange = () => {};
    (shadowService as any).hydrateOpenedFile = async () => ({ status: "hydrated", ok: true });

    let warningShown = false;
    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const edit = await withStubbedRenamePrompts(
      () => provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN),
      {
        onReorgWarning: () => {
          warningShown = true;
        },
      },
    );

    assert.ok(edit, "expected a WorkspaceEdit to be returned on success");
    assert.strictEqual(refactorCalled, true, "expected refactor to be called for a clean document");
    assert.strictEqual(warningShown, false, "expected no dirty-doc prompt for a clean document");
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
    (shadowService as any).hydrateOpenedFile = async () => ({ status: "hydrated", ok: true });

    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = doc.positionAt(wordStart + 1);

    const result = await withStubbedRenamePrompts(() =>
      provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN),
    );

    assert.strictEqual(result, undefined, "expected undefined to be returned when the user cancels");
    assert.strictEqual(refactorCalled, false, "expected refactor NOT to be called when the user cancels");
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
    (fsProvider as any).refactor = async (args: any) => {
      callOrder.push(args.dryRun ? "dryRun" : "live");
      if (args.dryRun) {
        return {
          status: "ok",
          code: "DryRun",
          result: { preview: { action: "RenameVariable", objectName: "Total", oldName: "Total", newName: "NewTotal" } },
        };
      }
      return { message: "Renamed OK" };
    };
    (fsProvider as any).fireFileChange = () => {};
    (shadowService as any).hydrateOpenedFile = async () => ({ status: "hydrated", ok: true });

    const originalShowWarning = vscode.window.showWarningMessage;
    const originalShowInfo = vscode.window.showInformationMessage;
    (vscode.window as any).showWarningMessage = async () => "Save and Rename";
    (vscode.window as any).showInformationMessage = async (
      _message: string,
      optsOrItem?: unknown,
      ...items: unknown[]
    ) => {
      if (
        optsOrItem &&
        typeof optsOrItem === "object" &&
        (optsOrItem as any).modal === true &&
        items.includes(APPLY_RENAME_CONFIRM_LABEL)
      ) {
        return APPLY_RENAME_CONFIRM_LABEL;
      }
      return undefined;
    };

    try {
      const provider = new GxRenameProvider(fsProvider, shadowService);
      const wordStart = doc.getText().indexOf("Total");
      const position = doc.positionAt(wordStart + 1);

      const result = await provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN);

      assert.ok(result, "expected a WorkspaceEdit to be returned once the save+rename proceeds");
      assert.strictEqual(doc.isDirty, false, "expected document.save() to have persisted the edit");
      assert.deepStrictEqual(callOrder, ["dryRun", "live"], "expected dryRun then live refactor after save");
    } finally {
      (vscode.window as any).showWarningMessage = originalShowWarning;
      (vscode.window as any).showInformationMessage = originalShowInfo;
    }
  });
});

suite("GxRenameProvider - routes to the correct server action based on token kind", () => {
  test("renaming a variable ('&Total') sends action: 'RenameVariable' with dryRun first", async () => {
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
    (shadowService as any).hydrateOpenedFile = async () => ({ status: "hydrated", ok: true });

    const receivedCalls: any[] = [];
    (fsProvider as any).refactor = async (args: any) => {
      receivedCalls.push(args);
      if (args.dryRun) {
        return {
          status: "ok",
          code: "DryRun",
          result: { preview: { action: "RenameVariable", objectName: "Total", oldName: "Total", newName: "NewTotal" } },
        };
      }
      return { message: "Renamed OK" };
    };

    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    await withStubbedRenamePrompts(() =>
      provider.provideRenameEdits(doc, position, "NewTotal", NO_TOKEN),
    );

    assert.strictEqual(receivedCalls.length, 2, "expected dryRun and live refactor calls");
    assert.strictEqual(receivedCalls[0].action, "RenameVariable");
    assert.strictEqual(receivedCalls[0].target, "Total");
    assert.strictEqual(receivedCalls[0].dryRun, true);
    assert.strictEqual(receivedCalls[1].action, "RenameVariable");
    assert.strictEqual(receivedCalls[1].target, "Total");
    assert.strictEqual(receivedCalls[1].dryRun, false);
  });

  test("renaming an Attribute resolves via queryObjects, sends RenameAttribute with dryRun first, and offers Reorg prompt", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-route-attr-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
    const filePath = path.join(shadowRoot, "AttributeBlue.gx");
    fs.writeFileSync(filePath, "AttributeBlue = 1");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).fireFileChange = () => {};
    (shadowService as any).hydrateOpenedFile = async () => ({ status: "hydrated", ok: true });
    (fsProvider as any).queryObjects = async () => ({
      results: [{ name: "AttributeBlue", type: "Attribute" }],
    });

    const receivedCalls: any[] = [];
    (fsProvider as any).refactor = async (args: any) => {
      receivedCalls.push(args);
      if (args.dryRun) {
        return {
          status: "ok",
          code: "DryRun",
          result: {
            preview: {
              from: "AttributeBlue",
              to: "AttributeGreen",
              type: "Attribute",
              references: [
                { object: "CustomerTrn", part: "Source", source: "tokenizer", line: 4, column: 2, location: "known" },
              ],
              referenceCount: 1,
            },
          },
        };
      }
      return { message: "Renamed OK" };
    };

    const reorgWarnings: string[] = [];
    const provider = new GxRenameProvider(fsProvider, shadowService);
    const wordStart = doc.getText().indexOf("AttributeBlue");
    const position = new vscode.Position(0, wordStart + 1);

    await withStubbedRenamePrompts(
      () => provider.provideRenameEdits(doc, position, "AttributeGreen", NO_TOKEN),
      {
        onReorgWarning: (msg) => reorgWarnings.push(msg),
      },
    );

    assert.strictEqual(receivedCalls.length, 2, "expected dryRun and live refactor calls");
    assert.strictEqual(receivedCalls[0].action, "RenameAttribute");
    assert.strictEqual(receivedCalls[0].target, "AttributeBlue");
    assert.strictEqual(receivedCalls[0].dryRun, true);
    assert.strictEqual(receivedCalls[1].action, "RenameAttribute");
    assert.strictEqual(receivedCalls[1].target, "AttributeBlue");
    assert.strictEqual(receivedCalls[1].dryRun, false);
    assert.ok(
      reorgWarnings.some((w) => /Reorg/i.test(w)),
      "expected Reorg prompt to be shown after Attribute rename",
    );
  });

  for (const objectType of ["Procedure", "WebPanel", "Transaction", "SDT"]) {
    test(`renaming a ${objectType} sends action: 'RenameObject' with type='${objectType}', dryRun first, and NO Reorg prompt`, async () => {
      const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), `nexus-ide-rename-route-${objectType}-`));
      try {
        const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
        const filePath = path.join(shadowRoot, "CallerProc.gx");
        fs.writeFileSync(filePath, `Target${objectType}.Call()`);
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

        const fsProvider = new GxFileSystemProvider();
        (fsProvider as any).fireFileChange = () => {};
        (shadowService as any).hydrateOpenedFile = async () => ({ status: "hydrated", ok: true });
        (fsProvider as any).queryObjects = async () => ({
          status: "ok",
          result: {
            results: [
              { name: `Target${objectType}Extra`, type: "Procedure" },
              { name: `Target${objectType}`, type: objectType },
            ],
          },
        });

        const receivedCalls: any[] = [];
        (fsProvider as any).refactor = async (args: any) => {
          receivedCalls.push(args);
          if (args.dryRun) {
            return {
              status: "ok",
              code: "DryRun",
              result: {
                preview: {
                  from: `Target${objectType}`,
                  to: `Renamed${objectType}`,
                  type: objectType,
                  references: [
                    { object: "CallerProc", part: "Source", source: "tokenizer", line: 1, column: 1, location: "known" },
                  ],
                  referenceCount: 1,
                },
              },
            };
          }
          return { status: "ok", code: "ObjectRenamed", result: { affectedObjects: 1 } };
        };

        const reorgWarnings: string[] = [];
        let previewMessage = "";
        let previewDetail = "";
        const provider = new GxRenameProvider(fsProvider, shadowService);
        const position = new vscode.Position(0, 2);

        const edit = await withStubbedRenamePrompts(
          () => provider.provideRenameEdits(doc, position, `Renamed${objectType}`, NO_TOKEN),
          {
            onPreview: (msg, detail) => {
              previewMessage = msg;
              previewDetail = detail ?? "";
            },
            onReorgWarning: (msg) => reorgWarnings.push(msg),
          },
        );

        assert.ok(edit, "expected WorkspaceEdit on RenameObject confirmation");
        assert.strictEqual(receivedCalls.length, 2);
        assert.deepStrictEqual(receivedCalls[0], {
          action: "RenameObject",
          target: `Target${objectType}`,
          newName: `Renamed${objectType}`,
          type: objectType,
          dryRun: true,
        });
        assert.deepStrictEqual(receivedCalls[1], {
          action: "RenameObject",
          target: `Target${objectType}`,
          newName: `Renamed${objectType}`,
          type: objectType,
          dryRun: false,
        });
        assert.ok(previewMessage.includes(objectType), `expected preview headline to include ${objectType}`);
        assert.ok(previewDetail.includes("CallerProc"), "expected preview detail to include caller object");
        assert.ok(previewDetail.includes("line 1, col 1"), "expected preview detail to include line/col");
        assert.strictEqual(
          reorgWarnings.some((w) => /Reorg/i.test(w)),
          false,
          `Reorg prompt must NOT be shown for ${objectType} rename`,
        );
      } finally {
        fs.rmSync(shadowRoot, { recursive: true, force: true });
      }
    });
  }

  test("prompts with QuickPick when multiple KB object types share the same name and routes to chosen type", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-disambig-"));
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
      const filePath = path.join(shadowRoot, "Caller.gx");
      fs.writeFileSync(filePath, "Customer.Call()");
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).fireFileChange = () => {};
      (shadowService as any).hydrateOpenedFile = async () => ({ status: "hydrated", ok: true });
      (fsProvider as any).queryObjects = async () => ({
        results: [
          { name: "Customer", type: "Transaction", description: "Customer Transaction" },
          { name: "Customer", type: "WebPanel", description: "Customer WebPanel" },
        ],
      });

      const receivedCalls: any[] = [];
      (fsProvider as any).refactor = async (args: any) => {
        receivedCalls.push(args);
        if (args.dryRun) {
          return {
            status: "ok",
            code: "DryRun",
            result: { preview: { from: "Customer", to: "ClientPanel", type: "WebPanel", references: [] } },
          };
        }
        return { status: "ok", code: "ObjectRenamed" };
      };

      const quickPickLabels: string[] = [];
      const originalQuickPick = vscode.window.showQuickPick;
      (vscode.window as any).showQuickPick = async (items: any[]) => {
        quickPickLabels.push(...items.map((item) => item.label));
        return items.find((item) => item.label === "WebPanel");
      };

      try {
        const provider = new GxRenameProvider(fsProvider, shadowService);
        const edit = await withStubbedRenamePrompts(() =>
          provider.provideRenameEdits(doc, new vscode.Position(0, 2), "ClientPanel", NO_TOKEN),
        );

        assert.ok(edit);
        assert.deepStrictEqual(quickPickLabels, ["Transaction", "WebPanel"]);
        assert.strictEqual(receivedCalls.length, 2);
        assert.strictEqual(receivedCalls[0].action, "RenameObject");
        assert.strictEqual(receivedCalls[0].type, "WebPanel");
        assert.strictEqual(receivedCalls[0].dryRun, true);
        assert.strictEqual(receivedCalls[1].type, "WebPanel");
        assert.strictEqual(receivedCalls[1].dryRun, false);
      } finally {
        (vscode.window as any).showQuickPick = originalQuickPick;
      }
    } finally {
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    }
  });

  test("cancelling QuickPick disambiguation aborts before calling dryRun or live refactor", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-disambig-cancel-"));
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
      const filePath = path.join(shadowRoot, "Caller.gx");
      fs.writeFileSync(filePath, "Customer.Call()");
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).queryObjects = async () => ({
        results: [
          { name: "Customer", type: "Transaction" },
          { name: "Customer", type: "WebPanel" },
        ],
      });

      let refactorCalled = false;
      (fsProvider as any).refactor = async () => {
        refactorCalled = true;
        return { status: "ok" };
      };

      const originalQuickPick = vscode.window.showQuickPick;
      (vscode.window as any).showQuickPick = async () => undefined;

      try {
        const provider = new GxRenameProvider(fsProvider, shadowService);
        const edit = await withStubbedRenamePrompts(() =>
          provider.provideRenameEdits(doc, new vscode.Position(0, 2), "ClientPanel", NO_TOKEN),
        );

        assert.strictEqual(edit, undefined);
        assert.strictEqual(refactorCalled, false, "refactor must not be called when QuickPick is cancelled");
      } finally {
        (vscode.window as any).showQuickPick = originalQuickPick;
      }
    } finally {
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    }
  });

  test("incomplete or ambiguous target lookups do not reach the refactor tool", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-target-"));
    try {
      const filePath = path.join(directory, "Caller.gx");
      fs.writeFileSync(filePath, "GetOrders()");
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      assert.strictEqual(doc.isDirty, false);
      const fsProvider = new GxFileSystemProvider();
      let refactorCalls = 0;
      let exactLookups = 0;
      fsProvider.refactor = async () => { refactorCalls++; };
      const provider = new GxRenameProvider(fsProvider);
      const targets = [
        { name: "GetOrders", type: "Procedure", path: "Sales" },
        { name: "GetOrders", type: "Procedure", path: "Support" },
      ];
      for (const response of [
        { results: [], _meta: { partial: true } },
        { results: targets.slice(0, 1), hasMore: true },
        { results: targets },
      ]) {
        fsProvider.queryObjects = async (_query, _limit, _timeout, filters) => {
          if (filters?.exactMatch) exactLookups++;
          return response;
        };
        const edit = await provider.provideRenameEdits(
          doc, new vscode.Position(0, 2), "FindOrders", NO_TOKEN,
        );
        assert.strictEqual(edit, undefined);
      }
      assert.strictEqual(exactLookups, 3);
      assert.strictEqual(refactorCalls, 0);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("dismissing dry-run preview cancels with zero live mutations and zero editor refreshes", async () => {
    const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-rename-dryrun-cancel-"));
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", shadowRoot);
      const filePath = path.join(shadowRoot, "Caller.gx");
      fs.writeFileSync(filePath, "CustomerName = 'Ada'");
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));

      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).queryObjects = async () => ({
        results: [{ name: "CustomerName", type: "Attribute" }],
      });

      const receivedCalls: any[] = [];
      (fsProvider as any).refactor = async (args: any) => {
        receivedCalls.push(args);
        return {
          status: "ok",
          code: "DryRun",
          result: {
            preview: {
              from: "CustomerName",
              to: "ClientFullName",
              type: "Attribute",
              references: [
                { object: "CustomerTrn", part: "Source", source: "sdk", location: "unknown" },
                { object: "InvoiceProc", part: "Source", source: "tokenizer", line: 10, column: 5, location: "known" },
              ],
              referenceCount: 2,
            },
          },
        };
      };

      let hydrateCalled = false;
      (shadowService as any).hydrateOpenedFile = async () => {
        hydrateCalled = true;
        return { status: "hydrated", ok: true };
      };
      let fireFileChangeCalled = false;
      (fsProvider as any).fireFileChange = () => {
        fireFileChangeCalled = true;
      };

      let capturedDetail = "";
      const provider = new GxRenameProvider(fsProvider, shadowService);
      const edit = await withStubbedRenamePrompts(
        () => provider.provideRenameEdits(doc, new vscode.Position(0, 2), "ClientFullName", NO_TOKEN),
        {
          confirmDryRun: false,
          onPreview: (_msg, detail) => {
            capturedDetail = detail ?? "";
          },
        },
      );

      assert.strictEqual(edit, undefined, "expected undefined when user dismisses preview");
      assert.strictEqual(receivedCalls.length, 1, "expected ONLY the dryRun call and zero live mutations");
      assert.strictEqual(receivedCalls[0].dryRun, true);
      assert.strictEqual(hydrateCalled, false);
      assert.strictEqual(fireFileChangeCalled, false);
      assert.ok(capturedDetail.includes("Affected objects (2)"), "expected affected object count");
      assert.ok(capturedDetail.includes("CustomerTrn"), "expected SDK caller object in preview");
      assert.ok(capturedDetail.includes("InvoiceProc (Source): line 10, col 5"), "expected known line/col in preview");
      assert.ok(
        /Warning:.*unknown line locations/i.test(capturedDetail),
        "expected SDK unknown-location warning in preview detail",
      );
    } finally {
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    }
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
      return { status: "hydrated", ok: true };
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

      const edit = await withStubbedRenamePrompts(() =>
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
      (shadowService as any).hydrateOpenedFile = async () => ({ status: "hydrated", ok: true });

      const receivedCalls: any[] = [];
      (fsProvider as any).refactor = async (args: any) => {
        receivedCalls.push(args);
        if (args.dryRun) {
          return {
            status: "ok",
            code: "DryRun",
            result: { preview: { action: "RenameVariable", objectName: "Total", oldName: "Total", newName: "NewTotal" } },
          };
        }
        return { message: "Renamed OK" };
      };

      const provider = new GxRenameProvider(fsProvider, shadowService);
      const position = new vscode.Position(0, 0); // cursor directly on '&'

      const edit = await withStubbedRenamePrompts(() =>
        provider.provideRenameEdits(doc, position, "&NewTotal", NO_TOKEN),
      );

      assert.ok(edit, "expected WorkspaceEdit on valid variable rename");
      assert.strictEqual(receivedCalls.length, 2);
      assert.strictEqual(receivedCalls[0].action, "RenameVariable");
      assert.strictEqual(receivedCalls[0].target, "Total");
      assert.strictEqual(receivedCalls[0].newName, "NewTotal");
      assert.strictEqual(receivedCalls[0].dryRun, true);
      assert.strictEqual(receivedCalls[1].dryRun, false);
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

  test("GxFileSystemProvider.refactor forwards dryRun and type to genexus_refactor", async () => {
    const fsProvider = new GxFileSystemProvider();
    let calledTool = "";
    let calledArgs: any;
    (fsProvider as any).callMcpTool = async (tool: string, args: any) => {
      calledTool = tool;
      calledArgs = args;
      return { status: "ok" };
    };

    await fsProvider.refactor({
      action: "RenameObject",
      target: "OldProc",
      newName: "NewProc",
      type: "Procedure",
      dryRun: true,
    });

    assert.strictEqual(calledTool, "genexus_refactor");
    assert.deepStrictEqual(calledArgs, {
      action: "RenameObject",
      target: "OldProc",
      newName: "NewProc",
      type: "Procedure",
      dryRun: true,
    });
  });
});

suite("GxRenameProvider - local subroutine rename and Refactor Preview", () => {
  async function openGxDoc(content: string): Promise<vscode.TextDocument> {
    return vscode.workspace.openTextDocument({ language: "genexus", content });
  }

  test("prepareRename accepts quoted and unquoted Sub and Do subroutine names", async () => {
    const content = [
      "Do 'CalcTotal'",
      'Do "CalcTotal"',
      "Do CalcTotal",
      "Sub 'CalcTotal'",
      "    &Total = 1",
      "EndSub",
    ].join("\n");
    const doc = await openGxDoc(content);
    const provider = new GxRenameProvider(new GxFileSystemProvider());

    const doSingle = provider.prepareRename(doc, new vscode.Position(0, 6), NO_TOKEN);
    assert.strictEqual(doSingle.placeholder, "CalcTotal");
    assert.strictEqual(doc.getText(doSingle.range), "CalcTotal");

    const doDouble = provider.prepareRename(doc, new vscode.Position(1, 6), NO_TOKEN);
    assert.strictEqual(doDouble.placeholder, "CalcTotal");
    assert.strictEqual(doc.getText(doDouble.range), "CalcTotal");

    const doUnquoted = provider.prepareRename(doc, new vscode.Position(2, 5), NO_TOKEN);
    assert.strictEqual(doUnquoted.placeholder, "CalcTotal");
    assert.strictEqual(doc.getText(doUnquoted.range), "CalcTotal");

    const subSingle = provider.prepareRename(doc, new vscode.Position(3, 7), NO_TOKEN);
    assert.strictEqual(subSingle.placeholder, "CalcTotal");
    assert.strictEqual(doc.getText(subSingle.range), "CalcTotal");

    const resolved = resolveRenameTarget(doc, new vscode.Position(3, 7));
    assert.strictEqual(resolved.ok, true);
    if (resolved.ok) {
      assert.strictEqual(resolved.kind, "subroutine");
      assert.strictEqual(resolved.isVariable, false);
    }
  });

  test("renaming Sub 'CalcTotal' or Do 'CalcTotal' returns a WorkspaceEdit for all local Sub/Do sites without touching strings/comments or calling MCP", async () => {
    const content = [
      "Do 'CalcTotal'",
      'Do "calctotal"',
      "Do CalcTotal",
      "&Msg = 'CalcTotal'",
      "// Do 'CalcTotal'",
      "Sub 'CalcTotal'",
      "    &Total = 1",
      "EndSub",
    ].join("\n");
    const doc = await openGxDoc(content);

    const fsProvider = new GxFileSystemProvider();
    let mcpCalled = false;
    (fsProvider as any).refactor = async () => {
      mcpCalled = true;
      return { status: "ok" };
    };
    (fsProvider as any).queryObjects = async () => {
      mcpCalled = true;
      return { results: [] };
    };

    const provider = new GxRenameProvider(fsProvider);
    const capturedMetadata: Array<vscode.WorkspaceEditEntryMetadata | undefined> = [];
    const originalReplace = vscode.WorkspaceEdit.prototype.replace;
    vscode.WorkspaceEdit.prototype.replace = function (
      uri: vscode.Uri,
      range: vscode.Range,
      newText: string,
      metadata?: vscode.WorkspaceEditEntryMetadata,
    ) {
      capturedMetadata.push(metadata);
      return originalReplace.call(this, uri, range, newText, metadata);
    };

    let edit: vscode.WorkspaceEdit | undefined;
    try {
      // Simulate user typing quoted `'ComputeTotal'` in F2 input box
      edit = await provider.provideRenameEdits(
        doc,
        new vscode.Position(0, 6),
        "'ComputeTotal'",
        NO_TOKEN,
      );
    } finally {
      vscode.WorkspaceEdit.prototype.replace = originalReplace;
    }

    assert.ok(edit, "expected a populated WorkspaceEdit for local subroutine rename");
    assert.strictEqual(mcpCalled, false, "local subroutine rename must NOT call MCP");

    const textEdits = edit!.get(doc.uri);
    assert.strictEqual(textEdits.length, 4, "expected exactly 3 Do calls + 1 Sub declaration");
    assert.deepStrictEqual(
      textEdits.map((te) => te.range.start.line),
      [0, 1, 2, 5],
    );
    for (const te of textEdits) {
      assert.strictEqual(te.newText, "ComputeTotal");
    }

    // Verify every edit requests VS Code's native Refactor Preview confirmation
    assert.strictEqual(capturedMetadata.length, 4);
    for (const meta of capturedMetadata) {
      assert.strictEqual(meta?.needsConfirmation, true, "expected needsConfirmation: true for Refactor Preview");
      assert.ok(meta?.label.includes("CalcTotal") && meta?.label.includes("ComputeTotal"));
    }

    // Apply the resulting TextEdits without confirmation metadata to verify exact output lines
    const plainEdit = new vscode.WorkspaceEdit();
    for (const te of textEdits) {
      plainEdit.replace(doc.uri, te.range, te.newText);
    }
    const applied = await vscode.workspace.applyEdit(plainEdit);
    assert.strictEqual(applied, true);
    const updatedLines = doc.getText().split(/\r?\n/);
    assert.strictEqual(updatedLines[0], "Do 'ComputeTotal'");
    assert.strictEqual(updatedLines[1], 'Do "ComputeTotal"');
    assert.strictEqual(updatedLines[2], "Do ComputeTotal");
    assert.strictEqual(updatedLines[3], "&Msg = 'CalcTotal'", "general string literal must remain untouched");
    assert.strictEqual(updatedLines[4], "// Do 'CalcTotal'", "comment must remain untouched");
    assert.strictEqual(updatedLines[5], "Sub 'ComputeTotal'");
  });

  test("rejects Sub/Do keywords, Do Case, Do While, and string literals outside Sub/Do", async () => {
    const content = [
      "Sub 'CalcTotal'",
      "Do Case",
      "Do While &i < 10",
      "&Text = 'CalcTotal'",
      "// Sub 'CalcTotal'",
    ].join("\n");
    const doc = await openGxDoc(content);
    const provider = new GxRenameProvider(new GxFileSystemProvider());

    // Keyword `Sub` itself
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(0, 1), NO_TOKEN),
      /keyword/i,
    );
    // `Case` in `Do Case`
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(1, 4), NO_TOKEN),
      /keyword/i,
    );
    // `While` in `Do While`
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(2, 4), NO_TOKEN),
      /keyword/i,
    );
    // String literal outside Sub/Do
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(3, 11), NO_TOKEN),
      /comment|string/i,
    );
    // Commented Sub
    assert.throws(
      () => provider.prepareRename(doc, new vscode.Position(4, 10), NO_TOKEN),
      /comment|string/i,
    );
  });

  test("normalizeSubroutineNewName strips matching quotes and rejects blank input", () => {
    assert.strictEqual(normalizeSubroutineNewName("'ComputeTotal'"), "ComputeTotal");
    assert.strictEqual(normalizeSubroutineNewName('"ComputeTotal"'), "ComputeTotal");
    assert.strictEqual(normalizeSubroutineNewName("  ComputeTotal  "), "ComputeTotal");
    assert.strictEqual(normalizeSubroutineNewName("''"), undefined);
    assert.strictEqual(normalizeSubroutineNewName("   "), undefined);
  });

  test("extractRenamePreview and formatRenamePreviewMessage surface known locations and unknown SDK warnings", () => {
    const summary = extractRenamePreview(
      {
        status: "ok",
        code: "DryRun",
        result: {
          preview: {
            from: "CalcInvoice",
            to: "ComputeInvoice",
            type: "Procedure",
            references: [
              { object: "OrderPanel", part: "Source", source: "sdk", location: "unknown" },
              { object: "BillingProc", part: "Source", source: "tokenizer", line: 42, column: 8, location: "known" },
            ],
            referenceCount: 2,
          },
        },
      },
      {
        action: "RenameObject",
        targetKind: "Procedure",
        oldName: "CalcInvoice",
        newName: "ComputeInvoice",
        objectType: "Procedure",
      },
    );

    assert.strictEqual(summary.targetKind, "Procedure");
    assert.deepStrictEqual(summary.affectedObjects, ["OrderPanel", "BillingProc"]);
    assert.strictEqual(summary.knownLocations.length, 1);
    assert.deepStrictEqual(summary.unknownLocationObjects, ["OrderPanel"]);

    const formatted = formatRenamePreviewMessage(summary);
    assert.strictEqual(formatted.message, "Rename Procedure 'CalcInvoice' to 'ComputeInvoice'?");
    assert.ok(formatted.detail.includes("Affected objects (2)"));
    assert.ok(formatted.detail.includes("BillingProc (Source): line 42, col 8"));
    assert.ok(formatted.detail.includes("Warning: 1 SDK caller(s) reported unknown line locations (OrderPanel)"));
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
