import * as assert from "assert";
import * as vscode from "vscode";
import { GxDefinitionProvider } from "../../definitionProvider";
import { GxDocumentSymbolProvider } from "../../symbolProvider";
import { GxCompletionItemProvider } from "../../completionProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { keywords, nativeFunctions, ruleKeywords } from "../../gxNativeFunctions";
import { ProviderManager } from "../../managers/ProviderManager";
import { createAbortError } from "../../utils/cancellation";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

function withDocUri(doc: vscode.TextDocument, uri: vscode.Uri): vscode.TextDocument {
  return {
    uri,
    fileName: uri.fsPath,
    isUntitled: false,
    languageId: doc.languageId,
    version: doc.version,
    isDirty: doc.isDirty,
    isClosed: doc.isClosed,
    eol: doc.eol,
    lineCount: doc.lineCount,
    save: () => doc.save(),
    lineAt: (lineOrPos: any) => doc.lineAt(lineOrPos),
    offsetAt: (position: vscode.Position) => doc.offsetAt(position),
    positionAt: (offset: number) => doc.positionAt(offset),
    getText: (range?: vscode.Range) => doc.getText(range),
    getWordRangeAtPosition: (position: vscode.Position, regex?: RegExp) =>
      doc.getWordRangeAtPosition(position, regex),
    validateRange: (range: vscode.Range) => doc.validateRange(range),
    validatePosition: (position: vscode.Position) => doc.validatePosition(position),
  } as unknown as vscode.TextDocument;
}

const NO_TOKEN = {} as vscode.CancellationToken;
const NO_CONTEXT = {} as vscode.CompletionContext;

suite("GxDefinitionProvider - local Sub resolution", () => {
  test("resolves 'do Subname' to the matching 'Sub Subname' declaration in the same file", async () => {
    const doc = await openDoc(["Sub 'MySub'", "    &x = 1", "Endsub", "", "do 'MySub'"].join("\n"));
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).queryObjects = async () => {
      throw new Error("remote lookup should not be reached for a local Sub");
    };

    const provider = new GxDefinitionProvider(fsProvider);
    const callLine = 4; // "do 'MySub'"
    const lineText = doc.lineAt(callLine).text;
    const position = new vscode.Position(callLine, lineText.indexOf("MySub") + 2);

    const definition = (await provider.provideDefinition(
      doc,
      position,
      NO_TOKEN,
    )) as vscode.Location;

    assert.ok(definition, "expected a Location to be returned");
    assert.strictEqual(definition.uri.toString(), doc.uri.toString());
    assert.strictEqual(definition.range.start.line, 0);
  });

  test("falls through to remote KB object search when the word is not a local Sub call", async () => {
    const doc = await openDoc("&result = MyAttribute");
    const fsProvider = new GxFileSystemProvider();
    let queried = "";
    (fsProvider as any).queryObjects = async (word: string) => {
      queried = word;
      return { results: [{ name: "MyAttribute", type: "Attribute" }] };
    };

    const provider = new GxDefinitionProvider(fsProvider);
    const wordStart = doc.getText().indexOf("MyAttribute");
    const position = new vscode.Position(0, wordStart + 1);

    const definition = (await provider.provideDefinition(
      doc,
      position,
      NO_TOKEN,
    )) as vscode.Location;

    assert.strictEqual(queried, "MyAttribute");
    assert.ok(definition, "expected a Location for the resolved KB object");
    // No shadow mirror is configured in this test, so GxUriParser.toEditorUri
    // falls back to its virtual gxkb18 scheme rather than a real file path.
    assert.strictEqual(definition.uri.toString(), "gxkb18:/Attribute/MyAttribute.gx");
  });

  test("returns undefined when there is no word at the given position", async () => {
    const doc = await openDoc("   ");
    const fsProvider = new GxFileSystemProvider();
    const provider = new GxDefinitionProvider(fsProvider);

    const definition = await provider.provideDefinition(doc, new vscode.Position(0, 1), NO_TOKEN);
    assert.strictEqual(definition, undefined);
  });

  test("resolves scalar and array variables to matching lines in the object's Variables part", async () => {
    const baseDoc = await openDoc(
      ["&Total = 10", "&items(1) = &Total", "&matrix(1, 2) = 'x'"].join("\n"),
    );
    const gxUri = vscode.Uri.parse("gxkb18:/Procedure/CalcOrder.Source.gx");
    const doc = withDocUri(baseDoc, gxUri);

    const variablesContent = [
      "&TotalCount : Numeric(10)",
      "&Total : Numeric(10,2)",
      "&Items(10) : Numeric",
      "&Matrix(5,10) : Character(20)",
    ].join("\n");

    const fsProvider = new GxFileSystemProvider();
    let remoteCalled = false;
    const readUris: string[] = [];
    (fsProvider as any).queryObjects = async () => {
      remoteCalled = true;
      return { results: [{ name: "Total", type: "Attribute" }] };
    };
    (fsProvider as any).readFile = async (uri: vscode.Uri) => {
      readUris.push(uri.toString());
      return Buffer.from(variablesContent, "utf8");
    };

    const provider = new GxDefinitionProvider(fsProvider);

    // Scalar variable
    const scalarDef = (await provider.provideDefinition(
      doc,
      new vscode.Position(0, 2), // inside &Total
      NO_TOKEN,
    )) as vscode.Location;
    assert.ok(scalarDef, "expected Location for scalar variable &Total");
    assert.strictEqual(scalarDef.uri.toString(), "gxkb18:/Procedure/CalcOrder.Variables.gx");
    assert.strictEqual(scalarDef.range.start.line, 1);
    assert.strictEqual(scalarDef.range.start.character, 0);

    // 1D array variable (case-insensitive)
    const arrayDef = (await provider.provideDefinition(
      doc,
      new vscode.Position(1, 2), // inside &items
      NO_TOKEN,
    )) as vscode.Location;
    assert.ok(arrayDef, "expected Location for array variable &items");
    assert.strictEqual(arrayDef.uri.toString(), "gxkb18:/Procedure/CalcOrder.Variables.gx");
    assert.strictEqual(arrayDef.range.start.line, 2);

    // 2D matrix array variable (case-insensitive)
    const matrixDef = (await provider.provideDefinition(
      doc,
      new vscode.Position(2, 2), // inside &matrix
      NO_TOKEN,
    )) as vscode.Location;
    assert.ok(matrixDef, "expected Location for matrix variable &matrix");
    assert.strictEqual(matrixDef.uri.toString(), "gxkb18:/Procedure/CalcOrder.Variables.gx");
    assert.strictEqual(matrixDef.range.start.line, 3);

    assert.strictEqual(remoteCalled, false, "variable resolution must not call queryObjects");
    assert.ok(readUris.length >= 1, "expected Variables part to be read");
  });

  test("returns undefined for undeclared variables without calling remote queryObjects", async () => {
    const baseDoc = await openDoc("&MissingVar = 1");
    const gxUri = vscode.Uri.parse("gxkb18:/Procedure/CalcOrder.Source.gx");
    const doc = withDocUri(baseDoc, gxUri);

    const fsProvider = new GxFileSystemProvider();
    let remoteCalled = false;
    (fsProvider as any).queryObjects = async () => {
      remoteCalled = true;
      return { results: [{ name: "MissingVar", type: "Attribute" }] };
    };
    (fsProvider as any).readFile = async () =>
      Buffer.from("&OtherVar : Numeric(10)\n", "utf8");

    const provider = new GxDefinitionProvider(fsProvider);
    const definition = await provider.provideDefinition(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );

    assert.strictEqual(definition, undefined);
    assert.strictEqual(remoteCalled, false, "undeclared variable must not trigger queryObjects");
  });

  test("isolates cached definitions between &Name variables and Name KB objects", async () => {
    const baseDoc = await openDoc("&CustomerId = CustomerId");
    const gxUri = vscode.Uri.parse("gxkb18:/Procedure/LoadCustomer.Source.gx");
    const doc = withDocUri(baseDoc, gxUri);

    const fsProvider = new GxFileSystemProvider();
    let queryCount = 0;
    (fsProvider as any).readFile = async () =>
      Buffer.from("&Other : Character(10)\n&CustomerId : Numeric(10)\n", "utf8");
    (fsProvider as any).queryObjects = async (word: string) => {
      queryCount++;
      return { results: [{ name: word, type: "Attribute" }] };
    };

    const provider = new GxDefinitionProvider(fsProvider);
    const varPos = new vscode.Position(0, 3); // inside &CustomerId
    const attrPos = new vscode.Position(0, baseDoc.getText().lastIndexOf("CustomerId") + 2);

    const varDef = (await provider.provideDefinition(doc, varPos, NO_TOKEN)) as vscode.Location;
    assert.ok(varDef, "expected Location for &CustomerId");
    assert.strictEqual(varDef.uri.toString(), "gxkb18:/Procedure/LoadCustomer.Variables.gx");
    assert.strictEqual(varDef.range.start.line, 1);
    assert.strictEqual(queryCount, 0);

    const attrDef = (await provider.provideDefinition(doc, attrPos, NO_TOKEN)) as vscode.Location;
    assert.ok(attrDef, "expected Location for CustomerId attribute");
    assert.strictEqual(attrDef.uri.toString(), "gxkb18:/Attribute/CustomerId.gx");
    assert.strictEqual(queryCount, 1);

    // Querying &CustomerId again must still return the Variables part location, not the attribute
    const cachedVarDef = (await provider.provideDefinition(doc, varPos, NO_TOKEN)) as vscode.Location;
    assert.strictEqual(cachedVarDef.uri.toString(), "gxkb18:/Procedure/LoadCustomer.Variables.gx");
    assert.strictEqual(cachedVarDef.range.start.line, 1);
  });

  test("returns undefined safely for variables in untitled docs, read errors, and cancelled tokens", async () => {
    const untitledDoc = await openDoc("&LocalVar = 1");
    const fsProvider = new GxFileSystemProvider();
    let remoteCalled = false;
    (fsProvider as any).queryObjects = async () => {
      remoteCalled = true;
      return { results: [{ name: "LocalVar", type: "Attribute" }] };
    };

    const provider = new GxDefinitionProvider(fsProvider);
    const untitledDef = await provider.provideDefinition(
      untitledDoc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );
    assert.strictEqual(untitledDef, undefined);
    assert.strictEqual(remoteCalled, false);

    // readFile error
    const gxUri = vscode.Uri.parse("gxkb18:/Procedure/BrokenVars.Source.gx");
    const gxDoc = withDocUri(untitledDoc, gxUri);
    (fsProvider as any).readFile = async () => {
      throw new Error("read failed");
    };
    const errorDef = await provider.provideDefinition(
      gxDoc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );
    assert.strictEqual(errorDef, undefined);
    assert.strictEqual(remoteCalled, false);

    // Cancelled token
    let readCalled = false;
    (fsProvider as any).readFile = async () => {
      readCalled = true;
      return Buffer.from("&LocalVar : Numeric(10)\n", "utf8");
    };
    const cancelledToken = { isCancellationRequested: true } as vscode.CancellationToken;
    const cancelledDef = await provider.provideDefinition(
      gxDoc,
      new vscode.Position(0, 3),
      cancelledToken,
    );
    assert.strictEqual(cancelledDef, undefined);
    assert.strictEqual(readCalled, false);
  });
});

function assertRangeContainsSelection(symbols: vscode.DocumentSymbol[]): void {
  for (const sym of symbols) {
    assert.ok(
      sym instanceof vscode.DocumentSymbol,
      `expected DocumentSymbol instance for ${sym.name}`,
    );
    assert.ok(
      sym.range.contains(sym.selectionRange),
      `expected range ${JSON.stringify(sym.range)} to contain selectionRange ${JSON.stringify(sym.selectionRange)} for ${sym.name}`,
    );
    assertRangeContainsSelection(sym.children);
  }
}

suite("GxDocumentSymbolProvider - hierarchical document symbols", () => {
  test("extracts Sub, Event and rule (parm/order/where) declarations as DocumentSymbols with full ranges", async () => {
    const source = [
      "Sub 'CalcularTotal'", // 0
      "    &total = 0", // 1
      "Endsub", // 2
      "", // 3
      "Event 'Enter'", // 4
      "    &x = 1", // 5
      "Endevent", // 6
      "", // 7
      "parm(in:&a, out:&b)", // 8
      "order(AttributeId)", // 9
      "where(AttributeId > 0)", // 10
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxDocumentSymbolProvider();

    const symbols = provider.provideDocumentSymbols(doc, NO_TOKEN);
    assertRangeContainsSelection(symbols);

    const byKind = (kind: vscode.SymbolKind) => symbols.filter((s) => s.kind === kind);
    const subs = byKind(vscode.SymbolKind.Function);
    assert.strictEqual(subs.length, 1);
    assert.strictEqual(subs[0].name, "CalcularTotal");
    assert.strictEqual(subs[0].range.start.line, 0);
    assert.strictEqual(subs[0].range.end.line, 2);
    assert.strictEqual(subs[0].selectionRange.start.line, 0);
    assert.strictEqual(subs[0].selectionRange.start.character, 5);
    assert.strictEqual(subs[0].selectionRange.end.character, 18);

    const events = byKind(vscode.SymbolKind.Event);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].name, "Enter");
    assert.strictEqual(events[0].range.start.line, 4);
    assert.strictEqual(events[0].range.end.line, 6);
    assert.strictEqual(events[0].selectionRange.start.line, 4);
    assert.strictEqual(events[0].selectionRange.start.character, 7);
    assert.strictEqual(events[0].selectionRange.end.character, 12);

    const rules = byKind(vscode.SymbolKind.Property);
    assert.strictEqual(rules.length, 3);
    assert.strictEqual(rules[0].name, "parm(in:&a, out:&b)");
    assert.strictEqual(rules[0].selectionRange.start.character, 0);
    assert.strictEqual(rules[0].selectionRange.end.character, 4);
    assert.strictEqual(rules[1].name, "order(AttributeId)");
    assert.strictEqual(rules[2].name, "where(AttributeId > 0)");
  });

  test("builds nested DocumentSymbol trees for structural blocks and nested rules", async () => {
    const source = [
      "parm(in:&CustomerId)", // 0
      "Sub 'ProcessOrders'", // 1
      "    For Each Order", // 2
      "        order(OrderId)", // 3
      "        where(CustomerId = &CustomerId)", // 4
      "        If &total > 0", // 5
      "            New", // 6
      "                AuditMsg = 'ok'", // 7
      "            EndNew", // 8
      "        EndIf", // 9
      "    EndFor", // 10
      "    Do Case", // 11
      "        Case &flag = 1", // 12
      "            Do While &i < 10", // 13
      "                &i += 1", // 14
      "            EndWhile", // 15
      "    EndCase", // 16
      "EndSub", // 17
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxDocumentSymbolProvider();

    const symbols = provider.provideDocumentSymbols(doc, NO_TOKEN);
    assertRangeContainsSelection(symbols);

    assert.strictEqual(symbols.length, 2);
    assert.strictEqual(symbols[0].name, "parm(in:&CustomerId)");
    assert.strictEqual(symbols[0].kind, vscode.SymbolKind.Property);

    const sub = symbols[1];
    assert.strictEqual(sub.name, "ProcessOrders");
    assert.strictEqual(sub.kind, vscode.SymbolKind.Function);
    assert.strictEqual(sub.range.start.line, 1);
    assert.strictEqual(sub.range.end.line, 17);
    assert.strictEqual(sub.children.length, 2);

    const forEach = sub.children[0];
    assert.strictEqual(forEach.name, "For Each");
    assert.strictEqual(forEach.detail, "Order");
    assert.strictEqual(forEach.range.start.line, 2);
    assert.strictEqual(forEach.range.end.line, 10);
    assert.strictEqual(forEach.selectionRange.start.character, 4);
    assert.strictEqual(forEach.selectionRange.end.character, 12);
    assert.strictEqual(forEach.children.length, 3);
    assert.strictEqual(forEach.children[0].name, "order(OrderId)");
    assert.strictEqual(forEach.children[0].kind, vscode.SymbolKind.Property);
    assert.strictEqual(forEach.children[1].name, "where(CustomerId = &CustomerId)");
    assert.strictEqual(forEach.children[1].kind, vscode.SymbolKind.Property);

    const ifBlock = forEach.children[2];
    assert.strictEqual(ifBlock.name, "If");
    assert.strictEqual(ifBlock.range.start.line, 5);
    assert.strictEqual(ifBlock.range.end.line, 9);
    assert.strictEqual(ifBlock.children.length, 1);

    const newBlock = ifBlock.children[0];
    assert.strictEqual(newBlock.name, "New");
    assert.strictEqual(newBlock.range.start.line, 6);
    assert.strictEqual(newBlock.range.end.line, 8);

    const doCase = sub.children[1];
    assert.strictEqual(doCase.name, "Do Case");
    assert.strictEqual(doCase.range.start.line, 11);
    assert.strictEqual(doCase.range.end.line, 16);
    assert.strictEqual(doCase.children.length, 1);

    const doWhile = doCase.children[0];
    assert.strictEqual(doWhile.name, "Do While");
    assert.strictEqual(doWhile.range.start.line, 13);
    assert.strictEqual(doWhile.range.end.line, 15);
  });

  test("ignores commented declarations and string literals while keeping exact selectionRange columns", async () => {
    const source = [
      "// Sub 'LineCommented'", // 0
      "/* Block comment start", // 1
      "Sub 'BlockCommented'", // 2
      "    Event 'AlsoCommented'", // 3
      "    parm(in:&ignored)", // 4
      "EndSub", // 5
      "*/", // 6
      "&msg = \"Sub 'InsideString'\"", // 7
      "/* lead */ Sub 'Calc\\'Total' // trailing", // 8
      "    &obj = new()", // 9
      "    Do 'OtherSub'", // 10
      "EndSub", // 11
      "Event \"Btn\\\"Click\"", // 12
      "    &x = 1", // 13
      "EndEvent", // 14
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxDocumentSymbolProvider();

    const symbols = provider.provideDocumentSymbols(doc, NO_TOKEN);
    assertRangeContainsSelection(symbols);

    assert.strictEqual(symbols.length, 2);

    const sub = symbols[0];
    assert.strictEqual(sub.name, "Calc'Total");
    assert.strictEqual(sub.kind, vscode.SymbolKind.Function);
    assert.strictEqual(sub.range.start.line, 8);
    assert.strictEqual(sub.range.end.line, 11);
    assert.strictEqual(
      doc.getText(sub.selectionRange),
      "Calc\\'Total",
    );
    assert.strictEqual(sub.children.length, 0);

    const ev = symbols[1];
    assert.strictEqual(ev.name, 'Btn"Click');
    assert.strictEqual(ev.kind, vscode.SymbolKind.Event);
    assert.strictEqual(ev.range.start.line, 12);
    assert.strictEqual(ev.range.end.line, 14);
    assert.strictEqual(
      doc.getText(ev.selectionRange),
      'Btn\\"Click',
    );
  });

  test("handles unclosed blocks at EOF, unclosed inner blocks, and mismatched closing keywords safely", async () => {
    const source = [
      "EndIf", // 0 - stray closer
      "Sub 'Outer'", // 1
      "    If &a = 1", // 2
      "        EndFor", // 3 - mismatched closer must not pop If or Sub
      "        &b = 2", // 4
      "    EndIf", // 5
      "    For Each", // 6 - unclosed inner block
      "        &c = 3", // 7
      "EndSub", // 8 - closes Sub cleanly; unclosed For Each ends at line 7
      "Event Start", // 9 - unclosed at EOF
      "    If &d = 4", // 10 - unclosed at EOF
      "        &e = 5", // 11
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxDocumentSymbolProvider();

    const symbols = provider.provideDocumentSymbols(doc, NO_TOKEN);
    assertRangeContainsSelection(symbols);

    assert.strictEqual(symbols.length, 2);

    const outer = symbols[0];
    assert.strictEqual(outer.name, "Outer");
    assert.strictEqual(outer.range.start.line, 1);
    assert.strictEqual(outer.range.end.line, 8);
    assert.strictEqual(outer.children.length, 2);
    assert.strictEqual(outer.children[0].name, "If");
    assert.strictEqual(outer.children[0].range.start.line, 2);
    assert.strictEqual(outer.children[0].range.end.line, 5);
    assert.strictEqual(outer.children[1].name, "For Each");
    assert.strictEqual(outer.children[1].range.start.line, 6);
    assert.strictEqual(outer.children[1].range.end.line, 7);

    const unclosedEvent = symbols[1];
    assert.strictEqual(unclosedEvent.name, "Start");
    assert.strictEqual(unclosedEvent.kind, vscode.SymbolKind.Event);
    assert.strictEqual(unclosedEvent.range.start.line, 9);
    assert.strictEqual(unclosedEvent.range.end.line, 11);
    assert.strictEqual(unclosedEvent.children.length, 1);
    assert.strictEqual(unclosedEvent.children[0].name, "If");
    assert.strictEqual(unclosedEvent.children[0].range.start.line, 10);
    assert.strictEqual(unclosedEvent.children[0].range.end.line, 11);
  });

  test("returns empty array when cancellation is requested", async () => {
    const doc = await openDoc(["Sub 'Cancelled'", "    &x = 1", "EndSub"].join("\n"));
    const provider = new GxDocumentSymbolProvider();
    const cancelledToken = {
      isCancellationRequested: true,
      onCancellationRequested: () => ({ dispose: () => {} }),
    } as vscode.CancellationToken;

    const symbols = provider.provideDocumentSymbols(doc, cancelledToken);
    assert.deepStrictEqual(symbols, []);
  });

  test("returns no symbols for a source file with none of the recognized declarations", async () => {
    const doc = await openDoc("&x = 1\n&y = &x + 1\n");
    const provider = new GxDocumentSymbolProvider();

    const symbols = provider.provideDocumentSymbols(doc, NO_TOKEN);
    assert.strictEqual(symbols.length, 0);
  });

  test("is registered via ProviderManager and returns DocumentSymbol trees from VS Code command", async () => {
    const extension = vscode.extensions.getExtension("lennix1337.nexus-ide");
    if (extension && !extension.isActive) {
      await extension.activate();
    }

    const doc = await openDoc(
      ["Sub 'Registered'", "    If &ok = true", "        &x = 1", "    EndIf", "EndSub"].join("\n"),
    );
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      "vscode.executeDocumentSymbolProvider",
      doc.uri,
    );

    assert.ok(Array.isArray(symbols) && symbols.length === 1);
    assert.strictEqual(symbols[0].name, "Registered");
    assert.strictEqual(symbols[0].range.start.line, 0);
    assert.strictEqual(symbols[0].range.end.line, 4);
    assert.strictEqual(symbols[0].children.length, 1);
    assert.strictEqual(symbols[0].children[0].name, "If");
  });
});

suite("GxCompletionItemProvider - member-access parsing", () => {
  test("suggests structure fields and type methods after '&var.' when the variable is an SDT", async () => {
    const doc = await openDoc("&cliente.");
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [
      { name: "cliente", type: "SDTCliente", length: 0 },
    ];
    (fsProvider as any).getStructure = async () => ({
      children: [{ name: "Nombre", type: "Character" }, { name: "Edad", type: "Numeric" }],
    });

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const position = new vscode.Position(0, doc.getText().length);

    const items = (await provider.provideCompletionItems(
      doc,
      position,
      NO_TOKEN,
      NO_CONTEXT,
    )) as vscode.CompletionItem[];

    const labels = items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));
    assert.ok(labels.includes("Nombre"));
    assert.ok(labels.includes("Edad"));
  });

  test("suggests Character methods after '&var.' when the variable is a plain Character", async () => {
    const doc = await openDoc("&nombre.");
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [
      { name: "nombre", type: "Character", length: 50 },
    ];

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const position = new vscode.Position(0, doc.getText().length);

    const items = (await provider.provideCompletionItems(
      doc,
      position,
      NO_TOKEN,
      NO_CONTEXT,
    )) as vscode.CompletionItem[];

    assert.ok(items.length > 0, "expected at least one Character method suggestion");
    assert.ok(items.every((i) => i.kind === vscode.CompletionItemKind.Method));
  });

  test("filters member suggestions by the partial text typed after the dot", async () => {
    const doc = await openDoc("&cliente.no");
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [
      { name: "cliente", type: "SDTCliente", length: 0 },
    ];
    (fsProvider as any).getStructure = async () => ({
      children: [{ name: "Nombre", type: "Character" }, { name: "Edad", type: "Numeric" }],
    });

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const position = new vscode.Position(0, doc.getText().length);

    const items = (await provider.provideCompletionItems(
      doc,
      position,
      NO_TOKEN,
      NO_CONTEXT,
    )) as vscode.CompletionItem[];

    const labels = items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));
    assert.ok(labels.includes("Nombre"));
    assert.ok(!labels.includes("Edad"));
  });

  test("returns no member items when the variable referenced before the dot is unknown", async () => {
    const doc = await openDoc("&missing.");
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [];

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const position = new vscode.Position(0, doc.getText().length);

    const items = (await provider.provideCompletionItems(
      doc,
      position,
      NO_TOKEN,
      NO_CONTEXT,
    )) as vscode.CompletionItem[];

    assert.strictEqual(items.length, 0);
  });
});

suite("GxCompletionItemProvider - cancellation, parallelism, and caching", () => {
  test("returns [] immediately without invoking any RPC when token is already cancelled", async () => {
    const doc = await openDoc("For Each Customer\n    Cust\nEndFor");
    const fsProvider = new GxFileSystemProvider();
    let varCalls = 0;
    let queryCalls = 0;
    let structureCalls = 0;

    (fsProvider as any).readObjectVariables = async () => {
      varCalls++;
      return [{ name: "x", type: "Numeric", length: 4 }];
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      return { results: [{ name: "CustomerName", dataType: "Character", length: 40, decimals: 0, table: "Customer" }] };
    };
    (fsProvider as any).getStructure = async () => {
      structureCalls++;
      return { children: [{ name: "CustomerId", type: "Numeric" }] };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const cts = new vscode.CancellationTokenSource();
    cts.cancel();
    try {
      const items = (await provider.provideCompletionItems(
        doc,
        new vscode.Position(1, 8),
        cts.token,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];

      assert.deepStrictEqual(items, []);
      assert.strictEqual(varCalls, 0);
      assert.strictEqual(queryCalls, 0);
      assert.strictEqual(structureCalls, 0);
    } finally {
      cts.dispose();
    }
  });

  test("aborts in-flight queryObjects via AbortSignal, returns [] on AbortError, and skips base-table fallback", async () => {
    const doc = await openDoc("For Each Customer\n    Cust\nEndFor");
    const fsProvider = new GxFileSystemProvider();
    let capturedSignal: AbortSignal | undefined;
    let structureCalls = 0;
    let queryCalls = 0;

    (fsProvider as any).readObjectVariables = async () => [];
    (fsProvider as any).queryObjects = async (
      _query: string,
      _limit?: number,
      _timeout?: number,
      _filters?: unknown,
      signal?: AbortSignal,
    ) => {
      queryCalls++;
      capturedSignal = signal;
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) {
          reject(createAbortError());
          return;
        }
        signal?.addEventListener("abort", () => reject(createAbortError()), { once: true });
      });
    };
    (fsProvider as any).getStructure = async () => {
      structureCalls++;
      return { children: [{ name: "CustomerId", type: "Numeric" }] };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const cts = new vscode.CancellationTokenSource();
    try {
      const pending = provider.provideCompletionItems(
        doc,
        new vscode.Position(1, 8),
        cts.token,
        NO_CONTEXT,
      );
      // Let microtasks start the queryObjects call
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(capturedSignal, "expected AbortSignal to be passed to queryObjects");
      assert.strictEqual(capturedSignal!.aborted, false);

      cts.cancel();
      const items = (await pending) as vscode.CompletionItem[];

      assert.strictEqual(capturedSignal!.aborted, true);
      assert.deepStrictEqual(items, []);
      assert.strictEqual(structureCalls, 0, "base-table fallback must be skipped after cancellation");
      assert.strictEqual(queryCalls, 1);
    } finally {
      cts.dispose();
    }
  });

  test("cancelling Variables-part SDT lookup aborts queryObjects and returns []", async () => {
    const doc = await openDoc("&cli: SDT");
    const fsProvider = new GxFileSystemProvider();
    let capturedSignal: AbortSignal | undefined;

    (fsProvider as any).queryObjects = async (
      _query: string,
      _limit?: number,
      _timeout?: number,
      _filters?: unknown,
      signal?: AbortSignal,
    ) => {
      capturedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(createAbortError()), { once: true });
      });
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Variables");
    const cts = new vscode.CancellationTokenSource();
    try {
      const pending = provider.provideCompletionItems(
        doc,
        new vscode.Position(0, doc.getText().length),
        cts.token,
        NO_CONTEXT,
      );
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(capturedSignal, "expected AbortSignal in Variables part queryObjects");

      cts.cancel();
      const items = (await pending) as vscode.CompletionItem[];

      assert.strictEqual(capturedSignal!.aborted, true);
      assert.deepStrictEqual(items, []);
    } finally {
      cts.dispose();
    }
  });

  test("runs getVariables and attribute queryObjects concurrently via Promise.all", async () => {
    const doc = await openDoc("Cust");
    const fsProvider = new GxFileSystemProvider();

    let resolveVars!: (value: any[]) => void;
    let queryStartedBeforeVarsResolved = false;
    let varsResolved = false;

    (fsProvider as any).readObjectVariables = () =>
      new Promise<any[]>((resolve) => {
        resolveVars = (val) => {
          varsResolved = true;
          resolve(val);
        };
      });

    (fsProvider as any).queryObjects = async () => {
      queryStartedBeforeVarsResolved = !varsResolved;
      return {
        results: [
          { name: "CustomerName", dataType: "Character", length: 40, decimals: 0, table: "Customer" },
        ],
      };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const pending = provider.provideCompletionItems(
      doc,
      new vscode.Position(0, 4),
      NO_TOKEN,
      NO_CONTEXT,
    );

    // Give the event loop a tick; queryObjects must already have started while readObjectVariables is pending
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(
      queryStartedBeforeVarsResolved,
      true,
      "expected queryObjects to start concurrently before readObjectVariables resolves",
    );

    resolveVars([{ name: "localVar", type: "Numeric", length: 4 }]);
    const items = (await pending) as vscode.CompletionItem[];
    const labels = items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));

    assert.ok(labels.includes("&localVar"));
    assert.ok(labels.includes("CustomerName"));
  });

  test("reuses getStructureFields across repeated For Each completions and preserves base-attribute formatting", async () => {
    const fsProvider = new GxFileSystemProvider();
    let structureCalls = 0;

    (fsProvider as any).readObjectVariables = async () => [];
    (fsProvider as any).queryObjects = async () => ({
      results: [
        { name: "OtherAttr", dataType: "Numeric", length: 8, decimals: 0, table: "OtherTable" },
      ],
    });
    (fsProvider as any).getStructure = async () => {
      structureCalls++;
      return {
        children: [
          { name: "CustomerId", type: "Numeric" },
          { name: "CustomerName", type: "Character" },
          { name: "InvoiceDate", type: "Date" },
        ],
      };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const doc1 = await openDoc("For Each Customer\n    Cu\nEndFor");
    const doc2 = await openDoc("For Each Customer\n    Cust\nEndFor");

    const items1 = (await provider.provideCompletionItems(
      doc1,
      new vscode.Position(1, 6),
      NO_TOKEN,
      NO_CONTEXT,
    )) as vscode.CompletionItem[];
    const items2 = (await provider.provideCompletionItems(
      doc2,
      new vscode.Position(1, 8),
      NO_TOKEN,
      NO_CONTEXT,
    )) as vscode.CompletionItem[];

    assert.strictEqual(structureCalls, 1, "getStructure should be called only once via getStructureFields cache");

    const baseAttr1 = items1.find((i) => i.label === "CustomerName");
    const baseAttr2 = items2.find((i) => i.label === "CustomerName");
    assert.ok(baseAttr1 && baseAttr2);
    assert.strictEqual(baseAttr1.detail, "(Base Attribute) Character");
    assert.strictEqual(baseAttr1.sortText, "000_000_CustomerName");
    assert.strictEqual(baseAttr1.preselect, true);
    assert.strictEqual(items2.find((i) => i.label === "InvoiceDate"), undefined);
  });

  test("caches successful queryObjects responses for 30s, never caches failures/empty/malformed, and evicts oldest entry at cap", async () => {
    const fsProvider = new GxFileSystemProvider();
    let queryCalls = 0;
    let mode: "ok" | "empty" | "errorEnvelope" | "malformed" | "throw" = "ok";

    (fsProvider as any).readObjectVariables = async () => [];
    (fsProvider as any).queryObjects = async (query: string) => {
      queryCalls++;
      if (mode === "throw") {
        throw new Error("Gateway timeout");
      }
      if (mode === "empty") {
        return { results: [] };
      }
      if (mode === "errorEnvelope") {
        return { status: "error", error: "transient timeout", results: [{ name: "Bad", dataType: "Numeric", length: 4, decimals: 0 }] };
      }
      if (mode === "malformed") {
        return { results: "not-an-array" };
      }
      const suffix = query.split(" ").pop() || "Attr";
      return {
        results: [
          { name: `${suffix}Attr`, dataType: "Character", length: 20, decimals: 0, table: "T1" },
        ],
      };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    const doc = await openDoc("Alpha");
    const docCase = await openDoc("alpha");

    // 1. First call populates cache; second call (different case) hits cache
    const first = (await provider.provideCompletionItems(doc, new vscode.Position(0, 5), NO_TOKEN, NO_CONTEXT)) as vscode.CompletionItem[];
    const second = (await provider.provideCompletionItems(docCase, new vscode.Position(0, 5), NO_TOKEN, NO_CONTEXT)) as vscode.CompletionItem[];
    assert.strictEqual(queryCalls, 1, "normalized repeat query should hit TTL cache");
    assert.ok(first.some((i) => i.label === "AlphaAttr"));
    assert.ok(second.some((i) => i.label === "AlphaAttr"));

    // 2. Empty, error-envelope, malformed, and thrown responses are never cached
    const docTransient = await openDoc("Beta");
    mode = "empty";
    await provider.provideCompletionItems(docTransient, new vscode.Position(0, 4), NO_TOKEN, NO_CONTEXT);
    mode = "errorEnvelope";
    await provider.provideCompletionItems(docTransient, new vscode.Position(0, 4), NO_TOKEN, NO_CONTEXT);
    mode = "malformed";
    await provider.provideCompletionItems(docTransient, new vscode.Position(0, 4), NO_TOKEN, NO_CONTEXT);
    mode = "throw";
    await assert.rejects(() =>
      provider.provideCompletionItems(docTransient, new vscode.Position(0, 4), NO_TOKEN, NO_CONTEXT),
    );
    mode = "ok";
    const recovered = (await provider.provideCompletionItems(docTransient, new vscode.Position(0, 4), NO_TOKEN, NO_CONTEXT)) as vscode.CompletionItem[];
    assert.strictEqual(queryCalls, 6, "empty/error/malformed/thrown responses must not be cached");
    assert.ok(recovered.some((i) => i.label === "BetaAttr"));

    // Subsequent call after recovery hits cache
    await provider.provideCompletionItems(docTransient, new vscode.Position(0, 4), NO_TOKEN, NO_CONTEXT);
    assert.strictEqual(queryCalls, 6);

    // 3. TTL expiry after 30 seconds refetches
    const realNow = Date.now;
    const baseTime = realNow();
    try {
      Date.now = () => baseTime + GxCompletionItemProvider.QUERY_CACHE_TTL_MS + 1;
      await provider.provideCompletionItems(doc, new vscode.Position(0, 5), NO_TOKEN, NO_CONTEXT);
      assert.strictEqual(queryCalls, 7, "expired entry must trigger a fresh queryObjects call");
    } finally {
      Date.now = realNow;
    }

    // 4. Capacity eviction removes the oldest entry
    const capProvider = new GxCompletionItemProvider(fsProvider, () => "Source");
    queryCalls = 0;
    const maxEntries = GxCompletionItemProvider.QUERY_CACHE_MAX_ENTRIES;
    // One line per word: the cache is keyed by the word, and opening one document
    // per entry made the test spend its time budget in the VS Code host.
    const words = await openDoc(
      Array.from({ length: maxEntries + 1 }, (_, i) => `Word${i}`).join("\n"),
    );
    const complete = (i: number) =>
      capProvider.provideCompletionItems(words, new vscode.Position(i, `Word${i}`.length), NO_TOKEN, NO_CONTEXT);

    for (let i = 0; i < maxEntries; i++) {
      await complete(i);
    }
    assert.strictEqual(queryCalls, maxEntries);

    // Adding one more entry evicts Word0 (oldest)
    await complete(maxEntries);
    assert.strictEqual(queryCalls, maxEntries + 1);

    // Word1 is still cached
    await complete(1);
    assert.strictEqual(queryCalls, maxEntries + 1, "second-oldest entry should remain cached");

    // Word0 was evicted and triggers a new RPC
    await complete(0);
    assert.strictEqual(queryCalls, maxEntries + 2, "oldest entry should have been evicted at capacity");
  });

  test("reduces multi-character For Each typing RPCs from up to 2L uncached calls via structure and query caching", async () => {
    const fsProvider = new GxFileSystemProvider();
    let queryCalls = 0;
    let structureCalls = 0;

    (fsProvider as any).readObjectVariables = async () => [];
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      // Return KB-wide attribute from a different table so the base-table fallback runs
      return {
        results: [
          { name: "OrderCustomerRef", dataType: "Numeric", length: 8, decimals: 0, table: "Order" },
        ],
      };
    };
    (fsProvider as any).getStructure = async () => {
      structureCalls++;
      return {
        children: [
          { name: "CustomerId", type: "Numeric" },
          { name: "CustomerName", type: "Character" },
        ],
      };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    // Simulate typing "Custom" (L = 6 prefixes) plus backspacing to "Cust" and "Cus" (2 repeated prefixes)
    const keystrokes = ["C", "Cu", "Cus", "Cust", "Custo", "Custom", "Cust", "Cus"];
    const uniquePrefixes = new Set(keystrokes).size; // 6
    const uncachedBaselineRpcs = 2 * keystrokes.length; // 16 (queryObjects + getStructure per keystroke)

    for (const prefix of keystrokes) {
      const doc = await openDoc(`For Each Customer\n    ${prefix}\nEndFor`);
      const items = (await provider.provideCompletionItems(
        doc,
        new vscode.Position(1, 4 + prefix.length),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];
      assert.ok(
        items.some((i) => i.label === "CustomerName" && i.detail === "(Base Attribute) Character"),
        `expected CustomerName base attribute for prefix "${prefix}"`,
      );
    }

    const actualTotalRpcs = queryCalls + structureCalls;
    assert.strictEqual(structureCalls, 1, "base-table getStructure should execute once instead of once per keystroke");
    assert.strictEqual(queryCalls, uniquePrefixes, "repeated prefixes should hit the query TTL cache");
    assert.ok(
      actualTotalRpcs < uncachedBaselineRpcs,
      `expected cached RPC count (${actualTotalRpcs}) to be strictly less than uncached 2L baseline (${uncachedBaselineRpcs})`,
    );
  });
});

suite("GxCompletionItemProvider - Rules part dispatch and cache invalidation", () => {
  test("returns only resolved fields and methods on '&var.' in Rules part without rule keywords or variables", async () => {
    const doc = await openDoc("default(&Customer., 'x');");
    const fsProvider = new GxFileSystemProvider();
    let varCalls = 0;

    (fsProvider as any).readObjectVariables = async () => {
      varCalls++;
      return [
        { name: "Customer", type: "SDTCustomer", length: 0 },
        { name: "OtherVar", type: "Character", length: 20 },
      ];
    };
    (fsProvider as any).getStructure = async () => ({
      children: [
        { name: "CustomerId", type: "Numeric" },
        { name: "CustomerName", type: "Character" },
      ],
    });
    (fsProvider as any).queryObjects = async () => {
      throw new Error("queryObjects must not be called for member access");
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Rules");
    try {
      const pos = new vscode.Position(0, "default(&Customer.".length);
      const items = (await provider.provideCompletionItems(
        doc,
        pos,
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];

      const labels = items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));
      assert.ok(labels.includes("CustomerId"), "expected SDT field CustomerId");
      assert.ok(labels.includes("CustomerName"), "expected SDT field CustomerName");
      assert.ok(
        items.every(
          (i) =>
            i.kind === vscode.CompletionItemKind.Field ||
            i.kind === vscode.CompletionItemKind.Method,
        ),
        "member completion in Rules must contain only fields and methods",
      );
      for (const rk of ruleKeywords) {
        assert.ok(
          !labels.includes(rk.name),
          `rule keyword "${rk.name}" must not appear in &var. member dropdown`,
        );
      }
      assert.ok(!labels.includes("&Customer"), "local variable must not appear in &var. member dropdown");
      assert.ok(!labels.includes("&OtherVar"), "other local variables must not appear in &var. member dropdown");
      assert.strictEqual(varCalls, 1);
    } finally {
      provider.dispose();
    }
  });

  test("returns [] for unknown '&missing.' member access in Rules part", async () => {
    const doc = await openDoc("&missing.");
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [
      { name: "Customer", type: "SDTCustomer", length: 0 },
    ];

    const provider = new GxCompletionItemProvider(fsProvider, () => "Rules");
    try {
      const items = (await provider.provideCompletionItems(
        doc,
        new vscode.Position(0, doc.getText().length),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];

      assert.deepStrictEqual(items, []);
    } finally {
      provider.dispose();
    }
  });

  test("Rules top-level completion deduplicates variables, prioritizes rule keywords, runs lookups concurrently, and omits procedural keywords and For Each scanning", async () => {
    const doc = await openDoc("For Each Customer\nCust");
    const fsProvider = new GxFileSystemProvider();
    let varCalls = 0;
    let structureCalls = 0;
    let resolveVars!: (value: any[]) => void;
    let varsResolved = false;
    let queryStartedBeforeVarsResolved = false;

    (fsProvider as any).readObjectVariables = () => {
      varCalls++;
      return new Promise<any[]>((resolve) => {
        resolveVars = (val) => {
          varsResolved = true;
          resolve(val);
        };
      });
    };
    (fsProvider as any).queryObjects = async () => {
      queryStartedBeforeVarsResolved = !varsResolved;
      return {
        results: [
          { name: "CustomerName", dataType: "Character", length: 40, decimals: 0, table: "Customer" },
        ],
      };
    };
    (fsProvider as any).getStructure = async () => {
      structureCalls++;
      return { children: [{ name: "CustomerId", type: "Numeric" }] };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Rules");
    try {
      const pending = provider.provideCompletionItems(
        doc,
        new vscode.Position(1, 4),
        NO_TOKEN,
        NO_CONTEXT,
      );

      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(
        queryStartedBeforeVarsResolved,
        true,
        "expected attribute queryObjects to run concurrently with readObjectVariables in Rules",
      );

      resolveVars([
        { name: "CustomerId", type: "Numeric", length: 8 },
        { name: "Status", type: "Character", length: 1 },
      ]);

      const items = (await pending) as vscode.CompletionItem[];
      const labels = items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));

      // Variables fetched once and emitted exactly once each
      assert.strictEqual(varCalls, 1, "readObjectVariables must be called once per Rules completion request");
      assert.strictEqual(
        labels.filter((l) => l === "&CustomerId").length,
        1,
        "expected &CustomerId to appear exactly once",
      );
      assert.strictEqual(
        labels.filter((l) => l === "&Status").length,
        1,
        "expected &Status to appear exactly once",
      );

      // Rule keywords present with top priority (000_)
      const parmItem = items.find((i) => i.label === "Parm");
      assert.ok(parmItem, "expected rule keyword Parm");
      assert.strictEqual(parmItem!.sortText, "000_Parm");

      // Variables sort after rule keywords and before native functions
      const varItem = items.find((i) => i.label === "&CustomerId");
      assert.ok(varItem);
      assert.strictEqual(varItem!.sortText, "001_CustomerId");

      // Native functions and KB attributes remain available
      const sampleNative = nativeFunctions[0];
      assert.ok(labels.includes(sampleNative.name), "expected native functions in Rules");
      assert.ok(labels.includes("CustomerName"), "expected KB attribute in Rules");

      // Procedural block snippets and For Each base-table scanning are excluded
      for (const kw of keywords) {
        assert.ok(
          !labels.includes(kw.name),
          `procedural keyword "${kw.name}" must not appear in Rules completion`,
        );
      }
      assert.strictEqual(structureCalls, 0, "For Each base-table scanning must not run in Rules");
      const attrItem = items.find((i) => i.label === "CustomerName");
      assert.strictEqual(attrItem?.preselect, undefined, "Rules attributes must not be For Each preselected");
    } finally {
      provider.dispose();
    }
  });

  test("invalidates varCache, queryCache, and structure cache when GxCacheManager emits signature or symbol invalidation", async () => {
    const fsProvider = new GxFileSystemProvider();
    let varCalls = 0;
    let queryCalls = 0;
    let structureCalls = 0;

    (fsProvider as any).readObjectVariables = async () => {
      varCalls++;
      return [
        { name: `Customer${varCalls}`, type: "SDTCustomer", length: 0 },
      ];
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      return {
        results: [
          { name: `CustAttr${queryCalls}`, dataType: "Character", length: 20, decimals: 0, table: "Customer" },
        ],
      };
    };
    (fsProvider as any).getStructure = async () => {
      structureCalls++;
      return {
        children: [{ name: `FieldV${structureCalls}`, type: "Character" }],
      };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    try {
      const topDoc = await openDoc("Cust");
      const memberDoc1 = await openDoc("&Customer1.");

      // Populate varCache, queryCache, and structure cache
      const firstTop = (await provider.provideCompletionItems(
        topDoc,
        new vscode.Position(0, 4),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];
      const firstMember = (await provider.provideCompletionItems(
        memberDoc1,
        new vscode.Position(0, memberDoc1.getText().length),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];

      assert.strictEqual(varCalls, 1);
      assert.strictEqual(queryCalls, 1);
      assert.strictEqual(structureCalls, 1);
      assert.ok(firstTop.some((i) => i.label === "&Customer1"));
      assert.ok(firstTop.some((i) => i.label === "CustAttr1"));
      assert.ok(firstMember.some((i) => i.label === "FieldV1"));

      // Second pass hits all caches
      await provider.provideCompletionItems(topDoc, new vscode.Position(0, 4), NO_TOKEN, NO_CONTEXT);
      await provider.provideCompletionItems(
        memberDoc1,
        new vscode.Position(0, memberDoc1.getText().length),
        NO_TOKEN,
        NO_CONTEXT,
      );
      assert.strictEqual(varCalls, 1);
      assert.strictEqual(queryCalls, 1);
      assert.strictEqual(structureCalls, 1);

      // Fire onDidInvalidateSignatures via GxCacheManager
      fsProvider.cache.invalidateSignature("TestObj");

      const secondTop = (await provider.provideCompletionItems(
        topDoc,
        new vscode.Position(0, 4),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];
      const memberDoc2 = await openDoc("&Customer2.");
      const secondMember = (await provider.provideCompletionItems(
        memberDoc2,
        new vscode.Position(0, memberDoc2.getText().length),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];

      assert.strictEqual(varCalls, 2, "signature invalidation must clear varCache");
      assert.strictEqual(queryCalls, 2, "signature invalidation must clear queryCache");
      assert.strictEqual(structureCalls, 2, "signature invalidation must clear structure cache");
      assert.ok(secondTop.some((i) => i.label === "&Customer2"));
      assert.ok(secondTop.some((i) => i.label === "CustAttr2"));
      assert.ok(secondMember.some((i) => i.label === "FieldV2"));

      // Fire onDidInvalidateSymbols via GxCacheManager
      fsProvider.cache.invalidateSymbols("SDTCustomer");

      const thirdTop = (await provider.provideCompletionItems(
        topDoc,
        new vscode.Position(0, 4),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];
      const memberDoc3 = await openDoc("&Customer3.");
      const thirdMember = (await provider.provideCompletionItems(
        memberDoc3,
        new vscode.Position(0, memberDoc3.getText().length),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];

      assert.strictEqual(varCalls, 3, "symbol invalidation must clear varCache");
      assert.strictEqual(queryCalls, 3, "symbol invalidation must clear queryCache");
      assert.strictEqual(structureCalls, 3, "symbol invalidation must clear structure cache");
      assert.ok(thirdTop.some((i) => i.label === "&Customer3"));
      assert.ok(thirdTop.some((i) => i.label === "CustAttr3"));
      assert.ok(thirdMember.some((i) => i.label === "FieldV3"));
    } finally {
      provider.dispose();
    }
  });

  test("in-flight queryObjectsCached started before invalidation does not write stale data into queryCache", async () => {
    const fsProvider = new GxFileSystemProvider();
    let queryCalls = 0;
    let resolveFirstQuery!: (value: any) => void;

    (fsProvider as any).readObjectVariables = async () => [];
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      if (queryCalls === 1) {
        return new Promise((resolve) => {
          resolveFirstQuery = resolve;
        });
      }
      return {
        results: [
          { name: "FreshAttr", dataType: "Character", length: 20, decimals: 0, table: "Customer" },
        ],
      };
    };

    const provider = new GxCompletionItemProvider(fsProvider, () => "Source");
    try {
      const doc = await openDoc("Cust");
      const firstRequest = provider.provideCompletionItems(
        doc,
        new vscode.Position(0, 4),
        NO_TOKEN,
        NO_CONTEXT,
      );

      // Wait until the first queryObjects RPC is in flight
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(queryCalls, 1);

      // Invalidate while the first request is still in flight
      fsProvider.cache.invalidateSymbols();

      // Now resolve the stale in-flight request
      resolveFirstQuery({
        results: [
          { name: "StaleAttr", dataType: "Character", length: 20, decimals: 0, table: "Customer" },
        ],
      });
      await firstRequest;

      // Next request must NOT serve StaleAttr from queryCache; it must refetch FreshAttr
      const secondItems = (await provider.provideCompletionItems(
        doc,
        new vscode.Position(0, 4),
        NO_TOKEN,
        NO_CONTEXT,
      )) as vscode.CompletionItem[];

      assert.strictEqual(queryCalls, 2, "stale in-flight query must not populate queryCache after invalidation");
      assert.ok(secondItems.some((i) => i.label === "FreshAttr"));
      assert.ok(!secondItems.some((i) => i.label === "StaleAttr"));
    } finally {
      provider.dispose();
    }
  });

  test("dispose unsubscribes cache listeners and minimal GxFileSystemProvider mocks without cache are handled safely", async () => {
    // 1. Minimal mock without provider.cache must not throw
    const minimalFsMock = {
      readObjectVariables: async () => [{ name: "x", type: "Numeric", length: 4 }],
      queryObjects: async () => ({ results: [] }),
    } as unknown as GxFileSystemProvider;
    const minimalProvider = new GxCompletionItemProvider(minimalFsMock, () => "Rules");
    const rulesDoc = await openDoc("pa");
    const minimalItems = (await minimalProvider.provideCompletionItems(
      rulesDoc,
      new vscode.Position(0, 2),
      NO_TOKEN,
      NO_CONTEXT,
    )) as vscode.CompletionItem[];
    assert.ok(minimalItems.some((i) => i.label === "&x"));
    minimalProvider.dispose();

    // 2. dispose() unsubscribes from GxCacheManager events
    let sigListeners = 0;
    let symListeners = 0;
    let clearCalls = 0;
    const stubFs = {
      cache: {
        onDidInvalidateSignatures: () => {
          sigListeners++;
          return {
            dispose: () => {
              sigListeners--;
            },
          };
        },
        onDidInvalidateSymbols: () => {
          symListeners++;
          return {
            dispose: () => {
              symListeners--;
            },
          };
        },
      },
    } as unknown as GxFileSystemProvider;

    const disposableProvider = new GxCompletionItemProvider(stubFs, () => "Source");
    const origClear = disposableProvider.clearCache.bind(disposableProvider);
    disposableProvider.clearCache = () => {
      clearCalls++;
      origClear();
    };

    assert.strictEqual(sigListeners, 1);
    assert.strictEqual(symListeners, 1);

    disposableProvider.dispose();
    assert.strictEqual(sigListeners, 0, "signature listener must be disposed");
    assert.strictEqual(symListeners, 0, "symbol listener must be disposed");
    assert.strictEqual(clearCalls, 1, "dispose must clear caches");
  });

  test("ProviderManager.register stores GxCompletionItemProvider and registers it as a disposable", () => {
    const subscriptions: vscode.Disposable[] = [];
    const fakeContext = { subscriptions } as unknown as vscode.ExtensionContext;
    const fsProvider = new GxFileSystemProvider();
    const manager = new ProviderManager(fakeContext, fsProvider);

    assert.ok(
      manager.completionProvider instanceof GxCompletionItemProvider,
      "expected ProviderManager to store completionProvider",
    );

    const origRegister = vscode.languages.registerCompletionItemProvider;
    let registeredProvider: vscode.CompletionItemProvider | undefined;
    (vscode.languages as any).registerCompletionItemProvider = (
      _selector: vscode.DocumentSelector,
      provider: vscode.CompletionItemProvider,
    ) => {
      registeredProvider = provider;
      return { dispose: () => {} };
    };

    try {
      manager.register();
      assert.strictEqual(
        registeredProvider,
        manager.completionProvider,
        "expected ProviderManager.register to register its stored completionProvider instance",
      );
      assert.ok(
        subscriptions.includes(manager.completionProvider),
        "expected completionProvider to be pushed into context.subscriptions for disposal",
      );
    } finally {
      (vscode.languages as any).registerCompletionItemProvider = origRegister;
      for (const sub of subscriptions) {
        sub.dispose();
      }
    }
  });
});
