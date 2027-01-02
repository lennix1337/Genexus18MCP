import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  COMMAND_REFRESH_CODELENS,
  COMMAND_SHOW_REFERENCES,
  GxCodeLens,
  GxCodeLensProvider,
  classifyObjectReferenceResponse,
  formatIndexingReferenceLabel,
  formatReferenceCount,
} from "../../codeLensProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { CommandManager } from "../../managers/CommandManager";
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
      // Windows releases VS Code's watcher on a just-closed editor asynchronously.
      fs.rmSync(shadowRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

function buildWorkerQueryResponse(
  total: number,
  limit = 1,
  meta?: Record<string, unknown>,
) {
  const effectiveLimit = limit <= 0 ? total : limit;
  const returnedCount = Math.min(total, effectiveLimit);
  const hasMore = returnedCount < total;
  const results = Array.from({ length: returnedCount }, (_, index) => ({
    name: `Caller${index + 1}`,
    type: "Procedure",
  }));
  return {
    count: returnedCount,
    total,
    hasMore,
    results,
    pagination: {
      offset: 0,
      limit: effectiveLimit,
      returned: returnedCount,
      total,
      hasMore,
      nextOffset: hasMore ? returnedCount : null,
    },
    ...(meta ? { _meta: meta } : {}),
  };
}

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
    (fsProvider as any).queryObjects = async (query: string, limit?: number) => {
      queryCount += 1;
      assert.strictEqual(query, "usedby:BillingProc");
      assert.strictEqual(limit, 1);
      return buildWorkerQueryResponse(4, limit ?? 1);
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
    (fsProvider as any).queryObjects = async (query: string, limit?: number) => {
      queriedTargets.push(query);
      const total = query === "usedby:LeftProc" ? 2 : 7;
      return buildWorkerQueryResponse(total, limit ?? 1);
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

  test("resolves exact total count from results.total, pagination.total, and results.length when hasMore is false", async () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/MultiCallerProc.gx");
    const doc = createMockDocument(uri, "&x = 1", 1);
    const fsProvider = new GxFileSystemProvider();
    let queryCount = 0;
    (fsProvider as any).queryObjects = async (query: string, limit?: number) => {
      queryCount += 1;
      assert.strictEqual(query, "usedby:MultiCallerProc");
      assert.strictEqual(limit, 1);
      // Worker caps count at limit (1) while total and pagination.total report 12.
      return buildWorkerQueryResponse(12, limit ?? 1);
    };

    const lensProvider = new GxCodeLensProvider(fsProvider);
    try {
      const [objectLens] = (await lensProvider.provideCodeLenses(
        doc,
        NO_TOKEN,
      )) as GxCodeLens[];
      const resolved = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(queryCount, 1);
      assert.strictEqual(resolved.command?.title, "12 references");
      assert.strictEqual(resolved.command?.command, COMMAND_SHOW_REFERENCES);

      // Cached for 5 minutes.
      await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(queryCount, 1);
    } finally {
      lensProvider.dispose();
    }

    // Pure classification fallbacks: pagination.total, then results.length only when hasMore === false.
    assert.deepStrictEqual(
      classifyObjectReferenceResponse({
        count: 1,
        hasMore: true,
        results: [{ name: "Caller1" }],
        pagination: { total: 9, hasMore: true },
      }),
      { kind: "ready", count: 9 },
    );

    assert.deepStrictEqual(
      classifyObjectReferenceResponse({
        count: 1,
        hasMore: false,
        results: [{ name: "Caller1" }],
      }),
      { kind: "ready", count: 1 },
    );

    assert.deepStrictEqual(
      classifyObjectReferenceResponse({
        count: 1,
        hasMore: true,
        results: [{ name: "Caller1" }],
      }),
      { kind: "unavailable" },
    );

    // Canonical McpResponse.Ok wrapper support.
    assert.deepStrictEqual(
      classifyObjectReferenceResponse({
        status: "ok",
        result: buildWorkerQueryResponse(6, 1),
      }),
      { kind: "ready", count: 6 },
    );
  });

  test("caches authoritative zero references for 5 minutes", async () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/UnusedProc.gx");
    const doc = createMockDocument(uri, "&x = 1", 1);
    const fsProvider = new GxFileSystemProvider();
    let queryCount = 0;
    (fsProvider as any).queryObjects = async (_query: string, limit?: number) => {
      queryCount += 1;
      return buildWorkerQueryResponse(0, limit ?? 1, { match_quality: "none" });
    };

    const lensProvider = new GxCodeLensProvider(fsProvider);
    try {
      const [objectLens] = (await lensProvider.provideCodeLenses(
        doc,
        NO_TOKEN,
      )) as GxCodeLens[];
      const first = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(first.command?.title, "0 references");
      assert.strictEqual(first.command?.command, COMMAND_SHOW_REFERENCES);
      assert.strictEqual(queryCount, 1);

      const second = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(second.command?.title, "0 references");
      assert.strictEqual(queryCount, 1, "authoritative 0 references should be cached");
    } finally {
      lensProvider.dispose();
    }
  });

  test("renders indexing retry lens and skips cache for _meta.partial, _meta.enrichmentPending, and incomplete _meta.indexStatus", async () => {
    assert.strictEqual(formatIndexingReferenceLabel(0), "References indexing...");
    assert.strictEqual(
      formatIndexingReferenceLabel(3),
      "3+ references (indexing...)",
    );

    const uri = vscode.Uri.parse("gxkb18:/Procedure/IndexingProc.gx");
    const doc = createMockDocument(uri, "&x = 1", 1);
    const fsProvider = new GxFileSystemProvider();
    const responses = [
      buildWorkerQueryResponse(0, 1, { partial: true, indexStatus: "scanning" }),
      buildWorkerQueryResponse(3, 1, { partial: true, indexStatus: "scanning" }),
      buildWorkerQueryResponse(0, 1, { enrichmentPending: true }),
      buildWorkerQueryResponse(0, 1, { indexStatus: "empty" }),
      buildWorkerQueryResponse(5, 1),
    ];
    let queryCount = 0;
    (fsProvider as any).queryObjects = async () => {
      const next = responses[Math.min(queryCount, responses.length - 1)];
      queryCount += 1;
      return next;
    };

    const lensProvider = new GxCodeLensProvider(fsProvider);
    try {
      const [objectLens] = (await lensProvider.provideCodeLenses(
        doc,
        NO_TOKEN,
      )) as GxCodeLens[];

      const partialZero = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(partialZero.command?.title, "References indexing...");
      assert.strictEqual(partialZero.command?.command, COMMAND_REFRESH_CODELENS);
      assert.deepStrictEqual(partialZero.command?.arguments, ["IndexingProc"]);

      const partialSome = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(
        partialSome.command?.title,
        "3+ references (indexing...)",
      );
      assert.strictEqual(partialSome.command?.command, COMMAND_REFRESH_CODELENS);

      const enrichmentPending = await lensProvider.resolveCodeLens(
        objectLens,
        NO_TOKEN,
      );
      assert.strictEqual(
        enrichmentPending.command?.title,
        "References indexing...",
      );
      assert.strictEqual(
        enrichmentPending.command?.command,
        COMMAND_REFRESH_CODELENS,
      );

      const emptyIndex = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(emptyIndex.command?.title, "References indexing...");
      assert.strictEqual(emptyIndex.command?.command, COMMAND_REFRESH_CODELENS);

      // Once ready, count is authoritative and cached.
      const ready = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(ready.command?.title, "5 references");
      assert.strictEqual(ready.command?.command, COMMAND_SHOW_REFERENCES);
      assert.strictEqual(queryCount, 5);

      await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(queryCount, 5, "ready count should now be cached");
    } finally {
      lensProvider.dispose();
    }
  });

  test("renders unavailable or indexing retry lens without caching or showing notifications on MCP errors, malformed payloads, and exceptions", async () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/ErrorProc.gx");
    const doc = createMockDocument(uri, "&x = 1", 1);
    const fsProvider = new GxFileSystemProvider();

    const outcomes: Array<() => Promise<unknown>> = [
      async () => ({ status: "Error", message: "Worker failed" }),
      async () => ({ isError: true, error: "Gateway unavailable" }),
      async () => ({ error: { code: "InternalError", message: "Boom" } }),
      async () => ({
        status: "Error",
        code: "IndexNotReady",
        message: "Search index is building",
      }),
      async () => ({ total: 4 }), // malformed: missing results array
      async () => null,
      async () => {
        throw new Error("ECONNREFUSED");
      },
      async () => buildWorkerQueryResponse(7, 1),
    ];

    let queryCount = 0;
    (fsProvider as any).queryObjects = async () => {
      const fn = outcomes[Math.min(queryCount, outcomes.length - 1)];
      queryCount += 1;
      return fn();
    };

    const shownToasts: string[] = [];
    const origWarn = vscode.window.showWarningMessage;
    const origErr = vscode.window.showErrorMessage;
    const origInfo = vscode.window.showInformationMessage;
    (vscode.window as any).showWarningMessage = (msg: string) => {
      shownToasts.push(msg);
      return Promise.resolve(undefined);
    };
    (vscode.window as any).showErrorMessage = (msg: string) => {
      shownToasts.push(msg);
      return Promise.resolve(undefined);
    };
    (vscode.window as any).showInformationMessage = (msg: string) => {
      shownToasts.push(msg);
      return Promise.resolve(undefined);
    };

    const lensProvider = new GxCodeLensProvider(fsProvider);
    try {
      const [objectLens] = (await lensProvider.provideCodeLenses(
        doc,
        NO_TOKEN,
      )) as GxCodeLens[];

      for (const expectedTitle of [
        "References unavailable (retry)",
        "References unavailable (retry)",
        "References unavailable (retry)",
        "References indexing...",
        "References unavailable (retry)",
        "References unavailable (retry)",
        "References unavailable (retry)",
      ]) {
        const resolved = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
        assert.strictEqual(resolved.command?.title, expectedTitle);
        assert.notStrictEqual(resolved.command?.title, "0 references");
        assert.strictEqual(resolved.command?.command, COMMAND_REFRESH_CODELENS);
        assert.deepStrictEqual(resolved.command?.arguments, ["ErrorProc"]);
      }

      // Subsequent resolution after recovery succeeds because errors were never cached.
      const recovered = await lensProvider.resolveCodeLens(objectLens, NO_TOKEN);
      assert.strictEqual(recovered.command?.title, "7 references");
      assert.strictEqual(recovered.command?.command, COMMAND_SHOW_REFERENCES);
      assert.strictEqual(queryCount, 8);
      assert.strictEqual(
        shownToasts.length,
        0,
        "CodeLens resolution must not show toast or modal notifications",
      );
    } finally {
      (vscode.window as any).showWarningMessage = origWarn;
      (vscode.window as any).showErrorMessage = origErr;
      (vscode.window as any).showInformationMessage = origInfo;
      lensProvider.dispose();
    }
  });

  test("gx.refreshCodeLens command clears targeted cache entry and fires onDidChangeCodeLenses", async () => {
    const uriA = vscode.Uri.parse("gxkb18:/Procedure/RetryAlpha.gx");
    const uriB = vscode.Uri.parse("gxkb18:/Procedure/RetryBeta.gx");
    const docA = createMockDocument(uriA, "&a = 1", 1);
    const docB = createMockDocument(uriB, "&b = 1", 1);

    const fsProvider = new GxFileSystemProvider();
    let alphaCalls = 0;
    let betaCalls = 0;
    (fsProvider as any).queryObjects = async (query: string, limit?: number) => {
      if (query === "usedby:RetryAlpha") {
        alphaCalls += 1;
        return buildWorkerQueryResponse(alphaCalls === 1 ? 2 : 6, limit ?? 1);
      }
      if (query === "usedby:RetryBeta") {
        betaCalls += 1;
        return buildWorkerQueryResponse(betaCalls === 1 ? 3 : 9, limit ?? 1);
      }
      return buildWorkerQueryResponse(0, limit ?? 1);
    };

    const lensProvider = new GxCodeLensProvider(fsProvider);
    let changeEvents = 0;
    const listener = lensProvider.onDidChangeCodeLenses(() => {
      changeEvents += 1;
    });

    const registered = new Map<string, (...args: any[]) => any>();
    const origRegister = vscode.commands.registerCommand;
    (vscode.commands as any).registerCommand = (
      id: string,
      handler: (...args: any[]) => any,
    ) => {
      registered.set(id, handler);
      return { dispose: () => registered.delete(id) };
    };

    const subscriptions: vscode.Disposable[] = [];
    const fakeContext = {
      subscriptions,
      extensionPath: "",
      extensionUri: vscode.Uri.file("/"),
      globalState: { get: () => undefined, update: async () => {} },
    } as unknown as vscode.ExtensionContext;

    try {
      const commandManager = new CommandManager(
        fakeContext,
        fsProvider,
        { refresh: () => {} } as any,
        { refreshAll: async () => {}, lintObject: async () => 0 } as any,
        { setStatusBarMessage: () => {}, updateActiveContext: () => {} } as any,
        {} as any,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        lensProvider,
      );
      commandManager.register();

      const refreshHandler = registered.get(COMMAND_REFRESH_CODELENS);
      assert.ok(refreshHandler, "expected gx.refreshCodeLens to be registered");

      const [lensA] = (await lensProvider.provideCodeLenses(docA, NO_TOKEN)) as GxCodeLens[];
      const [lensB] = (await lensProvider.provideCodeLenses(docB, NO_TOKEN)) as GxCodeLens[];

      const firstA = await lensProvider.resolveCodeLens(lensA, NO_TOKEN);
      const firstB = await lensProvider.resolveCodeLens(lensB, NO_TOKEN);
      assert.strictEqual(firstA.command?.title, "2 references");
      assert.strictEqual(firstB.command?.title, "3 references");
      assert.strictEqual(alphaCalls, 1);
      assert.strictEqual(betaCalls, 1);

      // Targeted retry clears only RetryAlpha and fires onDidChangeCodeLenses.
      refreshHandler!("RetryAlpha");
      assert.strictEqual(changeEvents, 1);

      const secondA = await lensProvider.resolveCodeLens(lensA, NO_TOKEN);
      const secondB = await lensProvider.resolveCodeLens(lensB, NO_TOKEN);
      assert.strictEqual(secondA.command?.title, "6 references");
      assert.strictEqual(secondB.command?.title, "3 references");
      assert.strictEqual(alphaCalls, 2);
      assert.strictEqual(betaCalls, 1, "unrelated object cache entry should remain warm");

      // Unscoped refresh clears all cached entries.
      lensProvider.refresh();
      assert.strictEqual(changeEvents, 2);

      const thirdB = await lensProvider.resolveCodeLens(lensB, NO_TOKEN);
      assert.strictEqual(thirdB.command?.title, "9 references");
      assert.strictEqual(betaCalls, 2);
    } finally {
      (vscode.commands as any).registerCommand = origRegister;
      for (const d of subscriptions) {
        d.dispose();
      }
      listener.dispose();
      lensProvider.dispose();
    }
  });
});
