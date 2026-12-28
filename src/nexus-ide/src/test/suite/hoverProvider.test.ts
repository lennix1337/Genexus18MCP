import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxHoverProvider } from "../../hoverProvider";
import { GxUriParser } from "../../utils/GxUriParser";

const NO_TOKEN = {} as vscode.CancellationToken;

function getHoverMarkdown(hover: vscode.Hover | undefined): vscode.MarkdownString {
  assert.ok(hover, "expected a Hover to be returned");
  const first = hover.contents[0];
  assert.ok(first instanceof vscode.MarkdownString, "expected Hover content to be a MarkdownString");
  return first;
}

async function openShadowGxDoc(
  shadowRoot: string,
  relativePath: string,
  content: string,
): Promise<vscode.TextDocument> {
  const fullPath = path.join(shadowRoot, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
  return vscode.workspace.openTextDocument(vscode.Uri.file(fullPath));
}

suite("GxHoverProvider - variable detection, cache isolation, table links, and object lookup", () => {
  let shadowRoot: string;

  setup(() => {
    shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-hover-test-"));
    GxUriParser.configureShadowRoot(shadowRoot);
    GxUriParser.clearMirrorIndex();
  });

  teardown(() => {
    GxUriParser.clearMirrorIndex();
    GxUriParser.configureShadowRoot(undefined);
    fs.rmSync(shadowRoot, { recursive: true, force: true });
  });

  test("resolves local &Variable hover even when VS Code strips '&' from the word range", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "CalcTotal.Source.gx"),
      "&Total = 100",
    );

    const fsProvider = new GxFileSystemProvider();
    let queriedObjectName = "";
    (fsProvider as any).readObjectVariables = async (objName: string) => {
      queriedObjectName = objName;
      return [{ name: "Total", type: "Numeric(10,2)" }];
    };
    (fsProvider as any).readAttributeMetadata = async () => {
      throw new Error("readAttributeMetadata must not be called for a variable");
    };
    (fsProvider as any).queryObjects = async () => {
      throw new Error("queryObjects must not be called for a variable");
    };

    const provider = new GxHoverProvider(fsProvider);
    // Position inside "Total" of "&Total"
    const hover = await provider.provideHover(doc, new vscode.Position(0, 3), NO_TOKEN);
    const md = getHoverMarkdown(hover);

    assert.strictEqual(queriedObjectName, "CalcTotal");
    assert.ok(md.value.includes("(Variable) **&Total**"), `unexpected markdown: ${md.value}`);
    assert.ok(md.value.includes("`Numeric(10,2)`"), `unexpected markdown: ${md.value}`);
  });

  test("bypasses 3-character minimum length for short variable names while filtering short bare identifiers", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "LoopProc.Source.gx"),
      "&i = 1\n&id = id",
    );

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [
      { name: "i", type: "Numeric(4)" },
      { name: "id", type: "Numeric(10)" },
    ];
    let attributeLookups = 0;
    (fsProvider as any).readAttributeMetadata = async () => {
      attributeLookups++;
      return { name: "id", type: "Numeric", length: 10, decimals: 0 };
    };
    (fsProvider as any).queryObjects = async () => ({ results: [] });

    const provider = new GxHoverProvider(fsProvider);

    const hoverI = await provider.provideHover(doc, new vscode.Position(0, 1), NO_TOKEN);
    assert.ok(getHoverMarkdown(hoverI).value.includes("(Variable) **&i**"));

    const hoverId = await provider.provideHover(doc, new vscode.Position(1, 2), NO_TOKEN);
    assert.ok(getHoverMarkdown(hoverId).value.includes("(Variable) **&id**"));

    // Bare "id" on line 1 (after "= ") is < 3 chars and not a variable
    const bareIdPos = new vscode.Position(1, doc.lineAt(1).text.lastIndexOf("id") + 1);
    const hoverBareId = await provider.provideHover(doc, bareIdPos, NO_TOKEN);
    assert.strictEqual(hoverBareId, undefined);
    assert.strictEqual(attributeLookups, 0);
  });

  test("isolates cache entries between &Total and bare Total in the same document", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "InvoiceCalc.Source.gx"),
      "Total = &Total",
    );

    const fsProvider = new GxFileSystemProvider();
    let varCalls = 0;
    let attrCalls = 0;
    (fsProvider as any).readObjectVariables = async () => {
      varCalls++;
      return [{ name: "Total", type: "Numeric(12,2)" }];
    };
    (fsProvider as any).readAttributeMetadata = async (word: string) => {
      attrCalls++;
      if (word === "Total") {
        return {
          name: "Total",
          description: "Invoice Total",
          type: "Numeric",
          length: 12,
          decimals: 2,
          table: "Invoice",
        };
      }
      return null;
    };
    (fsProvider as any).queryObjects = async () => ({ results: [] });

    const provider = new GxHoverProvider(fsProvider);
    const line = doc.lineAt(0).text;
    const barePos = new vscode.Position(0, line.indexOf("Total") + 2);
    const varPos = new vscode.Position(0, line.indexOf("&Total") + 3);

    // 1. Hover bare attribute Total first
    const attrHover = await provider.provideHover(doc, barePos, NO_TOKEN);
    assert.ok(getHoverMarkdown(attrHover).value.includes("(Attribute) **Total**"));

    // 2. Hover &Total next — must NOT return the cached attribute hover
    const varHover = await provider.provideHover(doc, varPos, NO_TOKEN);
    assert.ok(getHoverMarkdown(varHover).value.includes("(Variable) **&Total**"));

    // 3. Re-hover both to confirm cache hits for each distinct key
    const attrHoverCached = await provider.provideHover(doc, barePos, NO_TOKEN);
    const varHoverCached = await provider.provideHover(doc, varPos, NO_TOKEN);
    assert.ok(getHoverMarkdown(attrHoverCached).value.includes("(Attribute) **Total**"));
    assert.ok(getHoverMarkdown(varHoverCached).value.includes("(Variable) **&Total**"));
    assert.strictEqual(attrCalls, 1);
    assert.strictEqual(varCalls, 1);
  });

  test("does not fall through to native functions, attributes, or objects when &Variable is undeclared", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "MissingVars.Source.gx"),
      "&Msg = 'hi'\n&CustomerId = 1",
    );

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [];
    let attrCalled = false;
    let queryCalled = false;
    (fsProvider as any).readAttributeMetadata = async () => {
      attrCalled = true;
      return { name: "CustomerId", type: "Numeric", length: 10, decimals: 0 };
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalled = true;
      return { results: [{ name: "CustomerId", type: "Attribute" }] };
    };

    const provider = new GxHoverProvider(fsProvider);

    // &Msg must not fall through to native function Msg
    const msgHover = await provider.provideHover(doc, new vscode.Position(0, 2), NO_TOKEN);
    assert.strictEqual(msgHover, undefined);

    // &CustomerId must not fall through to attribute or object lookup
    const custHover = await provider.provideHover(doc, new vscode.Position(1, 4), NO_TOKEN);
    assert.strictEqual(custHover, undefined);
    assert.strictEqual(attrCalled, false);
    assert.strictEqual(queryCalled, false);
  });

  test("returns undefined for &Variable when document URI yields an empty object name", async () => {
    // Untitled document has no GeneXus object name in GxUriParser.getObjectName
    const doc = await vscode.workspace.openTextDocument({
      content: "&Total = 1",
      language: "genexus",
    });

    const fsProvider = new GxFileSystemProvider();
    let varCalled = false;
    let attrCalled = false;
    let queryCalled = false;
    (fsProvider as any).readObjectVariables = async () => {
      varCalled = true;
      return [{ name: "Total", type: "Numeric(10)" }];
    };
    (fsProvider as any).readAttributeMetadata = async () => {
      attrCalled = true;
      return { name: "Total", type: "Numeric", length: 10, decimals: 0 };
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalled = true;
      return { results: [{ name: "Total", type: "Attribute" }] };
    };

    const provider = new GxHoverProvider(fsProvider);
    const hover = await provider.provideHover(doc, new vscode.Position(0, 3), NO_TOKEN);

    assert.strictEqual(hover, undefined);
    assert.strictEqual(varCalled, false);
    assert.strictEqual(attrCalled, false);
    assert.strictEqual(queryCalled, false);
  });

  test("links attribute Base Table to local GxUriParser.toEditorUri and keeps MarkdownString.isTrusted disabled", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "ReadCustomer.Source.gx"),
      "CustomerName = 'Ada'",
    );

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readAttributeMetadata = async () => ({
      name: "CustomerName",
      description: "Customer full name",
      type: "Character",
      length: 60,
      decimals: 0,
      table: "Customer",
    });

    const provider = new GxHoverProvider(fsProvider);
    const hover = await provider.provideHover(doc, new vscode.Position(0, 4), NO_TOKEN);
    const md = getHoverMarkdown(hover);

    const expectedUri = GxUriParser.toEditorUri("Table", "Customer").toString();
    assert.strictEqual(expectedUri, "gxkb18:/Table/Customer.gx");
    assert.ok(
      md.value.includes(`**Base Table:** [Customer](${expectedUri})`),
      `expected local table URI link, got: ${md.value}`,
    );
    assert.ok(
      !md.value.includes("genexus.com/search"),
      `unexpected external genexus.com link in: ${md.value}`,
    );
    assert.ok(!md.isTrusted, "MarkdownString.isTrusted must remain disabled");
  });

  test("queries up to 10 objects and selects exact case-insensitive match ranked after prefix hits", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "Caller.Source.gx"),
      "Order.Call()",
    );

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readAttributeMetadata = async () => null;
    let capturedLimit: number | undefined;
    (fsProvider as any).queryObjects = async (_query: string, limit: number) => {
      capturedLimit = limit;
      return {
        results: [
          { name: "OrderReport", type: "Procedure", description: "Prefix hit" },
          { name: "OrderDetail", type: "Transaction", description: "Another prefix hit" },
          {
            name: "Order",
            type: "Transaction",
            description: "Order header transaction",
            parm: "parm(in:&OrderId);",
          },
        ],
      };
    };

    const provider = new GxHoverProvider(fsProvider);
    const hover = await provider.provideHover(doc, new vscode.Position(0, 2), NO_TOKEN);
    const md = getHoverMarkdown(hover);

    assert.strictEqual(capturedLimit, 10);
    assert.ok(md.value.includes("### [Transaction] **Order**"), `unexpected markdown: ${md.value}`);
    assert.ok(md.value.includes("*Order header transaction*"), `unexpected markdown: ${md.value}`);
    assert.ok(md.value.includes("parm(in:&OrderId);"), `unexpected markdown: ${md.value}`);
  });

  test("preserves native function hover and comment suppression", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "NativeAndComments.Source.gx"),
      "Msg('hello')\n// Msg('commented')\n/* Msg('block') */",
    );

    const fsProvider = new GxFileSystemProvider();
    const provider = new GxHoverProvider(fsProvider);

    const nativeHover = await provider.provideHover(doc, new vscode.Position(0, 1), NO_TOKEN);
    assert.ok(getHoverMarkdown(nativeHover).value.includes("(Native) **Msg**"));

    const lineCommentHover = await provider.provideHover(doc, new vscode.Position(1, 4), NO_TOKEN);
    assert.strictEqual(lineCommentHover, undefined);

    const blockCommentHover = await provider.provideHover(doc, new vscode.Position(2, 4), NO_TOKEN);
    assert.strictEqual(blockCommentHover, undefined);
  });
});
