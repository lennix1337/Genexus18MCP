import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  GxCodeLens,
  GxCodeLensProvider,
  formatReferenceCount,
} from "../../codeLensProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxUriParser } from "../../utils/GxUriParser";
import {
  clearSubroutineIndexCache,
  findSubroutineAtPosition,
  getSubroutineIndex,
  getSubroutineReferences,
} from "../../utils/GxSubroutineIndex";

const NO_TOKEN = {} as vscode.CancellationToken;
let docCounter = 0;

function createMockDocument(
  uri: vscode.Uri,
  content: string,
  version = 1,
  languageId = "genexus",
): vscode.TextDocument {
  const lines = content.split("\n");
  return {
    uri,
    version,
    languageId,
    lineCount: lines.length,
    getText: () => content,
    lineAt: (lineOrPos: number | vscode.Position) => {
      const lineNumber =
        typeof lineOrPos === "number" ? lineOrPos : lineOrPos.line;
      const text = lines[lineNumber] ?? "";
      return {
        lineNumber,
        text,
        range: new vscode.Range(lineNumber, 0, lineNumber, text.length),
      } as vscode.TextLine;
    },
  } as unknown as vscode.TextDocument;
}

async function openShadowDoc(
  content: string,
  objectName = `SubProc${docCounter++}`,
): Promise<{ doc: vscode.TextDocument; cleanup: () => void }> {
  const shadowRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "nexus-ide-codelens-doc-"),
  );
  GxUriParser.configureShadowRoot(shadowRoot);
  const procDir = path.join(shadowRoot, "Procedure");
  fs.mkdirSync(procDir, { recursive: true });
  const filePath = path.join(procDir, `${objectName}.gx`);
  fs.writeFileSync(filePath, content, "utf8");
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  return {
    doc,
    cleanup: () => {
      fs.rmSync(shadowRoot, { recursive: true, force: true });
    },
  };
}

suite("GxSubroutineIndex - local subroutine scanning and version caching", () => {
  setup(() => {
    clearSubroutineIndexCache();
  });

  test("indexes Sub declarations and Do calls across single-quoted, double-quoted, unquoted, and escaped forms case-insensitively", () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/OrderProc.gx");
    const source = [
      "Do 'ValidateOrder'", // 0
      'Do "validateorder"', // 1
      "Do VALIDATEORDER", // 2
      "Do 'It\\'s OK'", // 3
      "Sub 'ValidateOrder'", // 4
      "    &ok = True", // 5
      "EndSub", // 6
      "Sub \"It\\'s OK\"", // 7
      "    &ok = True", // 8
      "EndSub", // 9
      "Sub UncalledSub", // 10
      "EndSub", // 11
    ].join("\n");

    const doc = createMockDocument(uri, source, 1);
    const index = getSubroutineIndex(doc, NO_TOKEN);
    assert.ok(index, "expected subroutine index");
    assert.strictEqual(index!.declarations.length, 3);
    assert.strictEqual(index!.declarations[0].name, "ValidateOrder");
    assert.strictEqual(index!.declarations[0].line, 4);
    assert.strictEqual(index!.declarations[1].name, "It's OK");
    assert.strictEqual(index!.declarations[1].line, 7);
    assert.strictEqual(index!.declarations[2].name, "UncalledSub");
    assert.strictEqual(index!.declarations[2].line, 10);

    const validateCalls = index!.callsByName.get("validateorder") ?? [];
    assert.strictEqual(validateCalls.length, 3);
    assert.deepStrictEqual(
      validateCalls.map((c) => c.line),
      [0, 1, 2],
    );

    const escapedCalls = index!.callsByName.get("it's ok") ?? [];
    assert.strictEqual(escapedCalls.length, 1);
    assert.strictEqual(escapedCalls[0].line, 3);

    const uncalledCalls = index!.callsByName.get("uncalledsub") ?? [];
    assert.strictEqual(uncalledCalls.length, 0);
  });

  test("excludes Do Case, Do While, line comments, block comments, and string literals", () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/ExclusionProc.gx");
    const source = [
      "Do Case", // 0
      "    Case &x = 1", // 1
      "        Do 'Foo'", // 2 - real call
      "EndCase", // 3
      "Do While &i < 5", // 4
      "    &i += 1", // 5
      "EndDo", // 6
      "// Do 'Foo'", // 7 - line comment
      "/* Do 'Foo' */", // 8 - single-line block comment
      "/*", // 9 - multi-line block comment start
      "Do 'Foo'", // 10 - inside block comment
      "Sub 'CommentedSub'", // 11 - inside block comment
      "*/", // 12 - block comment end
      "&msg = \"Do 'Foo'\"", // 13 - double-quoted string literal
      "&msg2 = 'Do \"Foo\"'", // 14 - single-quoted string literal
      "Sub 'Foo' // trailing comment", // 15 - real Sub
      "EndSub", // 16
    ].join("\n");

    const doc = createMockDocument(uri, source, 1);
    const index = getSubroutineIndex(doc, NO_TOKEN)!;

    assert.strictEqual(index.declarations.length, 1);
    assert.strictEqual(index.declarations[0].name, "Foo");
    assert.strictEqual(index.declarations[0].line, 15);

    const fooCalls = index.callsByName.get("foo") ?? [];
    assert.strictEqual(fooCalls.length, 1);
    assert.strictEqual(fooCalls[0].line, 2);
  });

  test("reuses cached index for unchanged URI + version and rescans when version increments", () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/CacheProc.gx");
    const docV1 = createMockDocument(uri, "Do 'Alpha'\nSub 'Alpha'\nEndSub", 1);
    const first = getSubroutineIndex(docV1, NO_TOKEN);
    const second = getSubroutineIndex(docV1, NO_TOKEN);
    assert.strictEqual(first, second, "expected identical cached index object for same version");

    const docV2 = createMockDocument(
      uri,
      "Do 'Alpha'\nDo 'Alpha'\nSub 'Alpha'\nEndSub",
      2,
    );
    const third = getSubroutineIndex(docV2, NO_TOKEN);
    assert.notStrictEqual(third, first, "expected rescan when document.version changes");
    assert.strictEqual(third!.callsByName.get("alpha")?.length, 2);
  });

  test("returns undefined and does not cache when CancellationToken is cancelled", () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/CancelProc.gx");
    const doc = createMockDocument(uri, "Do 'Alpha'\nSub 'Alpha'\nEndSub", 1);
    const tokenSource = new vscode.CancellationTokenSource();
    tokenSource.cancel();
    try {
      const cancelled = getSubroutineIndex(doc, tokenSource.token);
      assert.strictEqual(cancelled, undefined);

      const uncancelled = getSubroutineIndex(doc, NO_TOKEN);
      assert.ok(uncancelled, "subsequent non-cancelled scan must still succeed");
      assert.strictEqual(uncancelled!.declarations.length, 1);
    } finally {
      tokenSource.dispose();
    }
  });

  test("findSubroutineAtPosition and getSubroutineReferences support both Sub and Do positions", () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/PosProc.gx");
    const source = [
      "Do 'Calc'", // 0
      "Do 'Calc'", // 1
      "Sub 'Calc'", // 2
      "EndSub", // 3
    ].join("\n");
    const doc = createMockDocument(uri, source, 1);
    const index = getSubroutineIndex(doc, NO_TOKEN)!;

    const onCall = findSubroutineAtPosition(index, new vscode.Position(0, 5));
    assert.ok(onCall);
    assert.strictEqual(onCall!.kind, "call");
    assert.strictEqual(onCall!.normalizedName, "calc");

    const onDecl = findSubroutineAtPosition(index, new vscode.Position(2, 6));
    assert.ok(onDecl);
    assert.strictEqual(onDecl!.kind, "declaration");
    assert.strictEqual(onDecl!.normalizedName, "calc");

    const withDecl = getSubroutineReferences(index, "calc", true);
    assert.deepStrictEqual(
      withDecl.map((l) => l.range.start.line),
      [0, 1, 2],
    );

    const withoutDecl = getSubroutineReferences(index, "calc", false);
    assert.deepStrictEqual(
      withoutDecl.map((l) => l.range.start.line),
      [0, 1],
    );
  });
});

suite("GxCodeLensProvider - object and subroutine CodeLenses", () => {
  setup(() => {
    clearSubroutineIndexCache();
  });

  test("formatReferenceCount formats singular and plural labels", () => {
    assert.strictEqual(formatReferenceCount(0), "0 references");
    assert.strictEqual(formatReferenceCount(1), "1 reference");
    assert.strictEqual(formatReferenceCount(3), "3 references");
  });

  test("emits one object lens at line 0 and one subroutine lens per Sub declaration with exact call-site locations", async () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/BillingProc.gx");
    const source = [
      "Do 'ValidateOrder'", // 0
      "Do 'CalculateTax'", // 1
      "Do 'ValidateOrder'", // 2
      "Sub 'ValidateOrder'", // 3
      "    &valid = True", // 4
      "EndSub", // 5
      "Sub 'CalculateTax'", // 6
      "    &tax = 10", // 7
      "EndSub", // 8
      "Sub 'UnusedHelper'", // 9
      "EndSub", // 10
    ].join("\n");
    const doc = createMockDocument(uri, source, 1);

    const fsProvider = new GxFileSystemProvider();
    let queryCount = 0;
    (fsProvider as any).queryObjects = async (query: string) => {
      queryCount += 1;
      assert.strictEqual(query, "usedby:BillingProc");
      return { count: 4, results: [] };
    };

    const lensProvider = new GxCodeLensProvider(fsProvider);
    try {
      const lenses = await lensProvider.provideCodeLenses(doc, NO_TOKEN);
      assert.strictEqual(lenses.length, 4, "expected 1 object lens + 3 subroutine lenses");

      const [objectLens, validateLens, taxLens, unusedLens] =
        lenses as GxCodeLens[];

      assert.strictEqual(objectLens.kind, "object");
      assert.strictEqual(objectLens.range.start.line, 0);
      assert.strictEqual(objectLens.documentUri.toString(), uri.toString());

      assert.strictEqual(validateLens.kind, "subroutine");
      assert.strictEqual(validateLens.symbolName, "ValidateOrder");
      assert.strictEqual(validateLens.range.start.line, 3);

      assert.strictEqual(taxLens.kind, "subroutine");
      assert.strictEqual(taxLens.symbolName, "CalculateTax");
      assert.strictEqual(taxLens.range.start.line, 6);

      assert.strictEqual(unusedLens.kind, "subroutine");
      assert.strictEqual(unusedLens.symbolName, "UnusedHelper");
      assert.strictEqual(unusedLens.range.start.line, 9);

      // Resolve subroutine lenses: zero MCP calls.
      const resolvedValidate = await lensProvider.resolveCodeLens(validateLens, NO_TOKEN);
      const resolvedTax = await lensProvider.resolveCodeLens(taxLens, NO_TOKEN);
      const resolvedUnused = await lensProvider.resolveCodeLens(unusedLens, NO_TOKEN);
      assert.strictEqual(queryCount, 0, "subroutine CodeLenses must not call queryObjects");

      assert.strictEqual(resolvedValidate.command?.title, "2 references");
      assert.strictEqual(resolvedValidate.command?.command, "gx.showReferences");
      const validateArgs = resolvedValidate.command?.arguments ?? [];
      assert.strictEqual(validateArgs[0], "ValidateOrder");
      assert.strictEqual((validateArgs[1] as vscode.Uri).toString(), uri.toString());
      assert.strictEqual((validateArgs[2] as vscode.Position).line, 3);
      const validateLocations = validateArgs[3] as vscode.Location[];
      assert.deepStrictEqual(
        validateLocations.map((loc) => loc.range.start.line),
        [0, 2],
      );

      assert.strictEqual(resolvedTax.command?.title, "1 reference");
      const taxLocations = (resolvedTax.command?.arguments?.[3] ?? []) as vscode.Location[];
      assert.deepStrictEqual(
        taxLocations.map((loc) => loc.range.start.line),
        [1],
      );

      assert.strictEqual(resolvedUnused.command?.title, "0 references");
      const unusedLocations = (resolvedUnused.command?.arguments?.[3] ?? []) as vscode.Location[];
      assert.strictEqual(unusedLocations.length, 0);

      // Resolve object lens: uses bound URI/name and 5-minute TTL cache.
      const resolvedObject = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(queryCount, 1);
      assert.strictEqual(resolvedObject.command?.title, "4 references");
      assert.strictEqual(resolvedObject.command?.command, "gx.showReferences");
      assert.strictEqual(resolvedObject.command?.arguments?.[0], "BillingProc");
      assert.strictEqual(
        (resolvedObject.command?.arguments?.[1] as vscode.Uri).toString(),
        uri.toString(),
      );
      assert.strictEqual(
        (resolvedObject.command?.arguments?.[2] as vscode.Position).line,
        0,
      );

      // Second resolve hits refCache without another queryObjects call.
      await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(queryCount, 1, "expected 5-minute refCache hit");
    } finally {
      lensProvider.dispose();
    }
  });

  test("resolves both object and subroutine lenses for an unfocused split-editor document", async () => {
    const leftUri = vscode.Uri.parse("gxkb18:/Procedure/LeftProc.gx");
    const rightUri = vscode.Uri.parse("gxkb18:/WebPanel/RightPanel.gx");

    const leftDoc = createMockDocument(
      leftUri,
      ["Do 'LeftSub'", "Sub 'LeftSub'", "EndSub"].join("\n"),
      1,
    );
    const rightDoc = createMockDocument(
      rightUri,
      ["Sub 'RightSub'", "EndSub"].join("\n"),
      1,
    );

    const fsProvider = new GxFileSystemProvider();
    const queriedTargets: string[] = [];
    (fsProvider as any).queryObjects = async (query: string) => {
      queriedTargets.push(query);
      return { count: query === "usedby:LeftProc" ? 2 : 7, results: [] };
    };

    // Stub vscode.window.activeTextEditor to point at rightDoc while resolving leftDoc's lenses.
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      vscode.window,
      "activeTextEditor",
    );
    Object.defineProperty(vscode.window, "activeTextEditor", {
      configurable: true,
      get: () => ({ document: rightDoc }) as unknown as vscode.TextEditor,
    });

    const lensProvider = new GxCodeLensProvider(fsProvider);
    try {
      const leftLenses = await lensProvider.provideCodeLenses(leftDoc, NO_TOKEN);
      assert.strictEqual(leftLenses.length, 2);

      const resolvedObj = await lensProvider.resolveCodeLens(leftLenses[0], NO_TOKEN);
      const resolvedSub = await lensProvider.resolveCodeLens(leftLenses[1], NO_TOKEN);

      assert.deepStrictEqual(queriedTargets, ["usedby:LeftProc"]);
      assert.strictEqual(resolvedObj.command?.title, "2 references");
      assert.strictEqual(
        (resolvedObj.command?.arguments?.[1] as vscode.Uri).toString(),
        leftUri.toString(),
      );

      assert.strictEqual(resolvedSub.command?.title, "1 reference");
      assert.strictEqual(
        (resolvedSub.command?.arguments?.[1] as vscode.Uri).toString(),
        leftUri.toString(),
      );
      const locs = resolvedSub.command?.arguments?.[3] as vscode.Location[];
      assert.strictEqual(locs.length, 1);
      assert.strictEqual(locs[0].uri.toString(), leftUri.toString());
    } finally {
      lensProvider.dispose();
      if (originalDescriptor) {
        Object.defineProperty(
          vscode.window,
          "activeTextEditor",
          originalDescriptor,
        );
      }
    }
  });

  test("fires debounced onDidChangeCodeLenses and updates subroutine count after editing a Do call", async () => {
    const initial = [
      "Do 'ValidateOrder'",
      "Sub 'ValidateOrder'",
      "    &ok = True",
      "EndSub",
    ].join("\n");
    const { doc, cleanup } = await openShadowDoc(initial, "LiveEditProc");
    const editor = await vscode.window.showTextDocument(doc);
    const fsProvider = new GxFileSystemProvider();
    const lensProvider = new GxCodeLensProvider(fsProvider, { debounceMs: 20 });

    let changeEvents = 0;
    const listener = lensProvider.onDidChangeCodeLenses(() => {
      changeEvents += 1;
    });

    try {
      const beforeLenses = await lensProvider.provideCodeLenses(doc, NO_TOKEN);
      const beforeSub = await lensProvider.resolveCodeLens(
        beforeLenses.find((l) => (l as GxCodeLens).kind === "subroutine")!,
        NO_TOKEN,
      );
      assert.strictEqual(beforeSub.command?.title, "1 reference");

      // Remove the `Do 'ValidateOrder'` line.
      await editor.edit((editBuilder) => {
        editBuilder.replace(doc.lineAt(0).range, "// removed");
      });

      // Wait for debounce timer to fire.
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(
        changeEvents >= 1,
        "expected onDidChangeCodeLenses to fire after editing a genexus document",
      );

      const afterLenses = await lensProvider.provideCodeLenses(doc, NO_TOKEN);
      const afterSub = await lensProvider.resolveCodeLens(
        afterLenses.find((l) => (l as GxCodeLens).kind === "subroutine")!,
        NO_TOKEN,
      );
      assert.strictEqual(afterSub.command?.title, "0 references");
    } finally {
      listener.dispose();
      lensProvider.dispose();
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
      cleanup();
    }
  });
});
