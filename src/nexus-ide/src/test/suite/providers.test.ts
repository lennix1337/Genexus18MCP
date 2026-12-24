import * as assert from "assert";
import * as vscode from "vscode";
import { GxDefinitionProvider } from "../../definitionProvider";
import { GxDocumentSymbolProvider } from "../../symbolProvider";
import { GxCompletionItemProvider } from "../../completionProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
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
