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

  test("filters GeneXus keywords, numeric literals, string literals, and multi-line comments with 0 RPCs", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "KeywordFilter.Source.gx"),
      [
        "For Each Order CustomerId",
        "  Where CustomerStatus = 12345",
        "  &Label = 'CustomerName'",
        "  /* MultiLineAttr",
        "     AnotherCommentedAttr */",
        "EndFor",
        "Return",
      ].join("\n"),
    );

    const fsProvider = new GxFileSystemProvider();
    let attrCalls = 0;
    let queryCalls = 0;
    let varCalls = 0;
    (fsProvider as any).readAttributeMetadata = async () => {
      attrCalls++;
      return null;
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      return { results: [] };
    };
    (fsProvider as any).readObjectVariables = async () => {
      varCalls++;
      return [];
    };

    const provider = new GxHoverProvider(fsProvider);

    // Keywords: For, Each, Order, Where, EndFor, Return
    const keywordPositions = [
      new vscode.Position(0, 1), // For
      new vscode.Position(0, 5), // Each
      new vscode.Position(0, 10), // Order
      new vscode.Position(1, 3), // Where
      new vscode.Position(5, 2), // EndFor
      new vscode.Position(6, 2), // Return
    ];
    for (const pos of keywordPositions) {
      assert.strictEqual(await provider.provideHover(doc, pos, NO_TOKEN), undefined);
    }

    // Numeric literal 12345
    assert.strictEqual(
      await provider.provideHover(doc, new vscode.Position(1, doc.lineAt(1).text.indexOf("12345") + 2), NO_TOKEN),
      undefined,
    );

    // String literal 'CustomerName'
    assert.strictEqual(
      await provider.provideHover(doc, new vscode.Position(2, doc.lineAt(2).text.indexOf("CustomerName") + 2), NO_TOKEN),
      undefined,
    );

    // Multi-line block comment lines
    assert.strictEqual(
      await provider.provideHover(doc, new vscode.Position(3, doc.lineAt(3).text.indexOf("MultiLineAttr") + 2), NO_TOKEN),
      undefined,
    );
    assert.strictEqual(
      await provider.provideHover(doc, new vscode.Position(4, doc.lineAt(4).text.indexOf("AnotherCommentedAttr") + 2), NO_TOKEN),
      undefined,
    );

    assert.strictEqual(attrCalls, 0, "keyword/literal/comment hovers must make 0 attribute RPCs");
    assert.strictEqual(queryCalls, 0, "keyword/literal/comment hovers must make 0 query RPCs");
    assert.strictEqual(varCalls, 0, "keyword/literal/comment hovers must make 0 variable RPCs");
  });

  test("caches completed negative misses within TTL and retries after TTL expiration", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "NegativeCache.Source.gx"),
      "UnknownSymbol = 1",
    );

    const fsProvider = new GxFileSystemProvider();
    let attrCalls = 0;
    let queryCalls = 0;
    (fsProvider as any).readAttributeMetadata = async () => {
      attrCalls++;
      return { status: "error", error: { code: "AttributeNotFound", message: "Attribute not found." } };
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      return { results: [] };
    };

    let now = 1000;
    const provider = new GxHoverProvider(fsProvider, 5000, () => now);
    const pos = new vscode.Position(0, 3);

    // First miss runs both lookups (2 RPCs)
    assert.strictEqual(await provider.provideHover(doc, pos, NO_TOKEN), undefined);
    assert.strictEqual(attrCalls, 1);
    assert.strictEqual(queryCalls, 1);

    // Repeated hovers within TTL drop to 0 RPCs
    now = 3000;
    assert.strictEqual(await provider.provideHover(doc, pos, NO_TOKEN), undefined);
    assert.strictEqual(await provider.provideHover(doc, pos, NO_TOKEN), undefined);
    assert.strictEqual(attrCalls, 1);
    assert.strictEqual(queryCalls, 1);

    // After TTL expires, hover re-queries
    now = 7000;
    assert.strictEqual(await provider.provideHover(doc, pos, NO_TOKEN), undefined);
    assert.strictEqual(attrCalls, 2);
    assert.strictEqual(queryCalls, 2);
  });

  test("caches per-object variables across N distinct variable hovers and deduplicates concurrent reads", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "MultiVarProc.Source.gx"),
      "&VarA = &VarB + &VarC + &VarD + &VarE",
    );

    const fsProvider = new GxFileSystemProvider();
    let varCalls = 0;
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    (fsProvider as any).readObjectVariables = async () => {
      varCalls++;
      await readGate;
      return [
        { name: "VarA", type: "Numeric(10)" },
        { name: "VarB", type: "Numeric(10)" },
        { name: "VarC", type: "Character(20)" },
        { name: "VarD", type: "Date" },
        { name: "VarE", type: "Boolean" },
      ];
    };

    const provider = new GxHoverProvider(fsProvider);
    const line = doc.lineAt(0).text;
    const posFor = (name: string) => new vscode.Position(0, line.indexOf(name) + 2);

    // Fire 3 concurrent hovers on distinct variables before the first read resolves
    const pA = provider.provideHover(doc, posFor("&VarA"), NO_TOKEN);
    const pB = provider.provideHover(doc, posFor("&VarB"), NO_TOKEN);
    const pC = provider.provideHover(doc, posFor("&VarC"), NO_TOKEN);
    releaseRead();
    const [hA, hB, hC] = await Promise.all([pA, pB, pC]);

    // Sequential hovers on remaining distinct variables hit _variablesCache
    const hD = await provider.provideHover(doc, posFor("&VarD"), NO_TOKEN);
    const hE = await provider.provideHover(doc, posFor("&VarE"), NO_TOKEN);

    assert.ok(getHoverMarkdown(hA).value.includes("(Variable) **&VarA**"));
    assert.ok(getHoverMarkdown(hB).value.includes("(Variable) **&VarB**"));
    assert.ok(getHoverMarkdown(hC).value.includes("(Variable) **&VarC**"));
    assert.ok(getHoverMarkdown(hD).value.includes("(Variable) **&VarD**"));
    assert.ok(getHoverMarkdown(hE).value.includes("(Variable) **&VarE**"));
    assert.strictEqual(varCalls, 1, "5 distinct variable hovers in one object must issue only 1 readObjectVariables RPC");
  });

  test("propagates CancellationToken as AbortSignal and does not cache cancelled requests", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "CancelHover.Source.gx"),
      "CustomerId = &LocalVar",
    );

    const fsProvider = new GxFileSystemProvider();
    const attrSignals: AbortSignal[] = [];
    const querySignals: AbortSignal[] = [];
    const varSignals: AbortSignal[] = [];
    let attrCalls = 0;

    (fsProvider as any).readAttributeMetadata = async (_name: string, _timeout?: number, signal?: AbortSignal) => {
      attrCalls++;
      if (signal) attrSignals.push(signal);
      if (attrCalls === 1) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const err = new Error("Operation cancelled");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return { name: "CustomerId", type: "Numeric", length: 10, decimals: 0 };
    };
    (fsProvider as any).queryObjects = async (_q: string, _limit?: number, _timeout?: number, _filters?: any, signal?: AbortSignal) => {
      if (signal) querySignals.push(signal);
      if (attrCalls === 1) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const err = new Error("Operation cancelled");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return { results: [] };
    };
    (fsProvider as any).readObjectVariables = async (_name: string, _timeout?: number, signal?: AbortSignal) => {
      if (signal) varSignals.push(signal);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          const err = new Error("Operation cancelled");
          err.name = "AbortError";
          reject(err);
        });
      });
    };

    const provider = new GxHoverProvider(fsProvider);

    // 1. Pre-cancelled token issues 0 RPCs
    const preCancelled = new vscode.CancellationTokenSource();
    preCancelled.cancel();
    assert.strictEqual(
      await provider.provideHover(doc, new vscode.Position(0, 3), preCancelled.token),
      undefined,
    );
    assert.strictEqual(attrCalls, 0);
    preCancelled.dispose();

    // 2. Mid-flight cancellation aborts both attribute & object RPCs and does not cache
    const cts = new vscode.CancellationTokenSource();
    const pendingHover = provider.provideHover(doc, new vscode.Position(0, 3), cts.token);
    cts.cancel();
    assert.strictEqual(await pendingHover, undefined);
    assert.strictEqual(attrSignals.length, 1);
    assert.strictEqual(querySignals.length, 1);
    assert.strictEqual(attrSignals[0].aborted, true);
    assert.strictEqual(querySignals[0].aborted, true);
    cts.dispose();

    // 3. Subsequent hover succeeds (cancelled request was not cached)
    const recovered = await provider.provideHover(doc, new vscode.Position(0, 3), NO_TOKEN);
    assert.ok(getHoverMarkdown(recovered).value.includes("(Attribute) **CustomerId**"));

    // 4. Mid-flight cancellation on variable hover aborts readObjectVariables
    const varCts = new vscode.CancellationTokenSource();
    const varPos = new vscode.Position(0, doc.lineAt(0).text.indexOf("&LocalVar") + 3);
    const pendingVarHover = provider.provideHover(doc, varPos, varCts.token);
    varCts.cancel();
    assert.strictEqual(await pendingVarHover, undefined);
    assert.strictEqual(varSignals.length, 1);
    assert.strictEqual(varSignals[0].aborted, true);
    varCts.dispose();
  });

  test("runs attribute and object lookups in parallel and preserves attribute-over-object precedence", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "ParallelPrecedence.Source.gx"),
      "CustomerId = 1",
    );

    const fsProvider = new GxFileSystemProvider();
    let attrStarted = false;
    let queryStartedBeforeAttrFinished = false;
    let releaseAttr!: () => void;
    const attrGate = new Promise<void>((resolve) => {
      releaseAttr = resolve;
    });

    (fsProvider as any).readAttributeMetadata = async () => {
      attrStarted = true;
      await attrGate;
      return { name: "CustomerId", type: "Numeric", length: 10, decimals: 0, table: "Customer" };
    };
    (fsProvider as any).queryObjects = async () => {
      if (attrStarted) {
        queryStartedBeforeAttrFinished = true;
      }
      releaseAttr();
      return {
        results: [{ name: "CustomerId", type: "Domain", description: "Customer identifier domain" }],
      };
    };

    const provider = new GxHoverProvider(fsProvider);
    const hover = await provider.provideHover(doc, new vscode.Position(0, 3), NO_TOKEN);
    const md = getHoverMarkdown(hover);

    assert.strictEqual(queryStartedBeforeAttrFinished, true, "queryObjects must run concurrently with readAttributeMetadata");
    assert.ok(md.value.includes("(Attribute) **CustomerId**"), "attribute must take precedence over object when both match");
  });

  test("does not cache transient RPC errors and clears cache on clearCache() or cache invalidation", async () => {
    const doc = await openShadowGxDoc(
      shadowRoot,
      path.join("Procedure", "TransientError.Source.gx"),
      "OrderTotal = 1",
    );

    const fsProvider = new GxFileSystemProvider();
    let attrCalls = 0;
    let attrLength = 10;
    (fsProvider as any).readAttributeMetadata = async () => {
      attrCalls++;
      if (attrCalls === 1) {
        throw new Error("Worker timeout");
      }
      return { name: "OrderTotal", type: "Numeric", length: attrLength, decimals: 2 };
    };
    (fsProvider as any).queryObjects = async () => ({ results: [] });

    const provider = new GxHoverProvider(fsProvider);
    const pos = new vscode.Position(0, 3);

    // 1. Transient error returns undefined and is NOT cached
    assert.strictEqual(await provider.provideHover(doc, pos, NO_TOKEN), undefined);
    assert.strictEqual(attrCalls, 1);

    // 2. Next hover retries and succeeds
    const hover1 = await provider.provideHover(doc, pos, NO_TOKEN);
    assert.ok(getHoverMarkdown(hover1).value.includes("`Numeric(10,2)`"));
    assert.strictEqual(attrCalls, 2);

    // 3. clearCache() forces a fresh read
    attrLength = 14;
    provider.clearCache();
    const hover2 = await provider.provideHover(doc, pos, NO_TOKEN);
    assert.ok(getHoverMarkdown(hover2).value.includes("`Numeric(14,2)`"));
    assert.strictEqual(attrCalls, 3);

    // 4. Provider cache invalidation event clears hover cache automatically
    attrLength = 18;
    fsProvider.cache.invalidateSymbols("OrderTotal");
    const hover3 = await provider.provideHover(doc, pos, NO_TOKEN);
    assert.ok(getHoverMarkdown(hover3).value.includes("`Numeric(18,2)`"));
    assert.strictEqual(attrCalls, 4);

    provider.dispose();
  });
});
