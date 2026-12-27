import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxCacheManager } from "../../managers/GxCacheManager";
import { ProviderManager } from "../../managers/ProviderManager";
import {
  GX_SEMANTIC_TOKEN_MODIFIERS,
  GX_SEMANTIC_TOKEN_TYPES,
  GX_SEMANTIC_TOKENS_LEGEND,
  GxSemanticTokensProvider,
} from "../../semanticTokensProvider";
import { GxUriParser } from "../../utils/GxUriParser";

interface DecodedToken {
  line: number;
  startChar: number;
  length: number;
  text: string;
  type: string;
  modifiers: string[];
}

function createToken(cancelled = false): vscode.CancellationToken {
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested: () => ({ dispose: () => {} }),
  } as vscode.CancellationToken;
}

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

function createMockDocument(content: string, uri: vscode.Uri): vscode.TextDocument {
  const lines = content.split("\n");
  return {
    uri,
    lineCount: lines.length,
    getText: (range?: vscode.Range) => {
      if (!range) return content;
      if (range.start.line === range.end.line) {
        return lines[range.start.line].slice(
          range.start.character,
          range.end.character,
        );
      }
      const parts: string[] = [];
      for (let l = range.start.line; l <= range.end.line; l++) {
        const line = lines[l] ?? "";
        if (l === range.start.line) {
          parts.push(line.slice(range.start.character));
        } else if (l === range.end.line) {
          parts.push(line.slice(0, range.end.character));
        } else {
          parts.push(line);
        }
      }
      return parts.join("\n");
    },
    lineAt: (lineOrPos: number | vscode.Position) => {
      const idx = typeof lineOrPos === "number" ? lineOrPos : lineOrPos.line;
      const text = lines[idx] ?? "";
      return {
        lineNumber: idx,
        text,
        range: new vscode.Range(idx, 0, idx, text.length),
      } as vscode.TextLine;
    },
  } as unknown as vscode.TextDocument;
}

function decodeSemanticTokens(
  doc: vscode.TextDocument,
  tokens: vscode.SemanticTokens | undefined,
): DecodedToken[] {
  assert.ok(tokens, "expected SemanticTokens payload");
  const data = tokens!.data;
  assert.strictEqual(data.length % 5, 0, "SemanticTokens data length must be a multiple of 5");

  const decoded: DecodedToken[] = [];
  let line = 0;
  let startChar = 0;
  let prevLine = -1;
  let prevEnd = -1;

  for (let i = 0; i < data.length; i += 5) {
    const deltaLine = data[i];
    const deltaStart = data[i + 1];
    const length = data[i + 2];
    const typeIdx = data[i + 3];
    const modBits = data[i + 4];

    assert.ok(deltaLine >= 0, "deltaLine must be non-negative");
    assert.ok(deltaStart >= 0, "deltaStart must be non-negative");
    assert.ok(length > 0, "token length must be positive");

    line += deltaLine;
    startChar = deltaLine === 0 ? startChar + deltaStart : deltaStart;

    if (line === prevLine) {
      assert.ok(
        startChar >= prevEnd,
        `overlapping or unsorted token at line ${line}: start=${startChar} < prevEnd=${prevEnd}`,
      );
    } else {
      assert.ok(line > prevLine, `line order regressed: ${line} <= ${prevLine}`);
    }
    prevLine = line;
    prevEnd = startChar + length;

    const type = GX_SEMANTIC_TOKENS_LEGEND.tokenTypes[typeIdx];
    assert.ok(type, `invalid tokenType index ${typeIdx}`);

    const modifiers: string[] = [];
    for (let bit = 0; bit < GX_SEMANTIC_TOKENS_LEGEND.tokenModifiers.length; bit++) {
      if ((modBits & (1 << bit)) !== 0) {
        modifiers.push(GX_SEMANTIC_TOKENS_LEGEND.tokenModifiers[bit]);
      }
    }

    const lineText = doc.lineAt(line).text;
    const text = lineText.slice(startChar, startChar + length);
    decoded.push({ line, startChar, length, text, type, modifiers });
  }

  return decoded;
}

function createOfflineFsProvider(): GxFileSystemProvider {
  const fsProvider = new GxFileSystemProvider();
  (fsProvider as any).listObjects = async () => {
    throw new Error("MCP gateway offline");
  };
  (fsProvider as any).readObjectVariables = async () => {
    throw new Error("MCP gateway offline");
  };
  (fsProvider as any).getStructure = async () => {
    throw new Error("MCP gateway offline");
  };
  return fsProvider;
}

suite("GxSemanticTokensProvider - core classification & column offsets", () => {
  teardown(() => {
    GxUriParser.clearMirrorIndex();
  });

  test("classifies parameters with direction modifiers, local variables, subroutines, events, built-ins, and KB symbols", async () => {
    const fsProvider = createOfflineFsProvider();
    fsProvider.cache.setSymbols([
      { name: "CustomerId", kind: "attribute", objectType: "Attribute" },
      { name: "CustomerName", kind: "attribute", objectType: "Attribute" },
      { name: "OrderCalc", kind: "kbObject", objectType: "Procedure" },
      { name: "Billing", kind: "namespace", objectType: "Module" },
      { name: "OrderStatus", kind: "class", objectType: "Domain" },
    ]);

    const source = [
      "parm(in:&CustomerId, out:&ErrorMessage, inout:&Total);", // 0
      "For Each Customer", // 1
      "    where CustomerId = &CustomerId", // 2
      "    &Name = Trim(CustomerName)", // 3
      "    &Status = OrderStatus.Active", // 4
      "    &Total = &Total + 1", // 5
      "    &ErrorMessage = ''", // 6
      "    Do 'LoadData'", // 7
      "    OrderCalc.Call(&CustomerId)", // 8
      "    Billing.OrderCalc.Call(&CustomerId)", // 9
      "EndFor", // 10
      "Sub 'LoadData'", // 11
      "    &LocalVar = 42", // 12
      "EndSub", // 13
      "Event 'Enter'", // 14
      "    Do 'LoadData'", // 15
      "EndEvent", // 16
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 0,
    });

    try {
      const tokens = await provider.provideDocumentSemanticTokens(doc, createToken());
      const decoded = decodeSemanticTokens(doc, tokens);

      const findToken = (line: number, text: string) =>
        decoded.find((t) => t.line === line && t.text === text);

      // Line 0: parm declarations with direction modifiers
      const declIn = findToken(0, "&CustomerId");
      assert.ok(declIn);
      assert.strictEqual(declIn!.type, "parameter");
      assert.deepStrictEqual(declIn!.modifiers, ["declaration", "readonly"]);

      const declOut = findToken(0, "&ErrorMessage");
      assert.ok(declOut);
      assert.strictEqual(declOut!.type, "parameter");
      assert.deepStrictEqual(declOut!.modifiers, ["declaration"]);

      const declInOut = findToken(0, "&Total");
      assert.ok(declInOut);
      assert.strictEqual(declInOut!.type, "parameter");
      assert.deepStrictEqual(declInOut!.modifiers, ["declaration"]);

      // Line 2: KB attribute vs in: parameter usage
      const attrId = findToken(2, "CustomerId");
      assert.ok(attrId);
      assert.strictEqual(attrId!.type, "attribute");

      const usageIn = findToken(2, "&CustomerId");
      assert.ok(usageIn);
      assert.strictEqual(usageIn!.type, "parameter");
      assert.deepStrictEqual(usageIn!.modifiers, ["readonly"]);

      // Line 3: local variable, built-in function, KB attribute
      assert.strictEqual(findToken(3, "&Name")?.type, "variable");
      const trimTok = findToken(3, "Trim");
      assert.ok(trimTok);
      assert.strictEqual(trimTok!.type, "function");
      assert.deepStrictEqual(trimTok!.modifiers, ["defaultLibrary"]);
      assert.strictEqual(findToken(3, "CustomerName")?.type, "attribute");

      // Line 4: Domain class + enumMember
      assert.strictEqual(findToken(4, "OrderStatus")?.type, "class");
      assert.strictEqual(findToken(4, "Active")?.type, "enumMember");

      // Lines 5-6: inout and out parameter usages (not readonly)
      const totalUsage = findToken(5, "&Total");
      assert.strictEqual(totalUsage?.type, "parameter");
      assert.deepStrictEqual(totalUsage?.modifiers, []);

      const errUsage = findToken(6, "&ErrorMessage");
      assert.strictEqual(errUsage?.type, "parameter");
      assert.deepStrictEqual(errUsage?.modifiers, []);

      // Line 7: Do 'LoadData' subroutine call
      const doSub = findToken(7, "'LoadData'");
      assert.ok(doSub);
      assert.strictEqual(doSub!.type, "subroutine");
      assert.deepStrictEqual(doSub!.modifiers, []);

      // Line 8: OrderCalc.Call(&CustomerId)
      assert.strictEqual(findToken(8, "OrderCalc")?.type, "kbObject");
      const callMethod = findToken(8, "Call");
      assert.strictEqual(callMethod?.type, "method");
      assert.deepStrictEqual(callMethod?.modifiers, ["defaultLibrary"]);

      // Line 9: Billing.OrderCalc.Call(&CustomerId)
      assert.strictEqual(findToken(9, "Billing")?.type, "namespace");
      assert.strictEqual(findToken(9, "OrderCalc")?.type, "kbObject");

      // Line 11: Sub 'LoadData' declaration
      const subDecl = findToken(11, "'LoadData'");
      assert.ok(subDecl);
      assert.strictEqual(subDecl!.type, "subroutine");
      assert.deepStrictEqual(subDecl!.modifiers, ["declaration"]);

      // Line 12: local variable
      assert.strictEqual(findToken(12, "&LocalVar")?.type, "variable");

      // Line 14: Event 'Enter' declaration
      const evDecl = findToken(14, "'Enter'");
      assert.ok(evDecl);
      assert.strictEqual(evDecl!.type, "method");
      assert.deepStrictEqual(evDecl!.modifiers, ["declaration"]);
    } finally {
      provider.dispose();
    }
  });

  test("preserves exact 1:1 column offsets across inline comments, multi-line comments, and string literals", async () => {
    const fsProvider = createOfflineFsProvider();
    fsProvider.cache.setSymbols([
      { name: "CustomerId", kind: "attribute", objectType: "Attribute" },
    ]);

    const source = [
      "// &IgnoredVar Trim(1) CustomerId Do 'IgnoredSub'", // 0
      "/* Block comment start", // 1
      "&AlsoIgnored = CustomerId", // 2
      "*/ /* lead */ &RealVar = \"&StringVar Do 'NotSub'\" // &TrailingComment", // 3
      "Do Case", // 4
      "    Case &RealVar = 'Trim(1)'", // 5
      "        Do While &RealVar <> ''", // 6
      "            /* mid */ CustomerId = 1", // 7
      "        EndDo", // 8
      "EndCase", // 9
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 0,
    });

    try {
      const tokens = await provider.provideDocumentSemanticTokens(doc, createToken());
      const decoded = decodeSemanticTokens(doc, tokens);

      // Nothing emitted on lines 0, 1, 2
      assert.strictEqual(
        decoded.filter((t) => t.line <= 2).length,
        0,
        "commented lines must not emit semantic tokens",
      );

      // Line 3: only &RealVar at exact column after `*/ /* lead */ `
      const line3 = decoded.filter((t) => t.line === 3);
      assert.strictEqual(line3.length, 1);
      assert.strictEqual(line3[0].text, "&RealVar");
      assert.strictEqual(line3[0].startChar, source.split("\n")[3].indexOf("&RealVar"));
      assert.strictEqual(line3[0].type, "variable");

      // Line 4 & 6: Do Case / Do While must NOT emit subroutine tokens
      assert.strictEqual(
        decoded.filter((t) => t.type === "subroutine").length,
        0,
        "Do Case and Do While must not be classified as subroutines",
      );

      // Line 7: CustomerId at exact column after `/* mid */ `
      const line7 = decoded.filter((t) => t.line === 7);
      assert.strictEqual(line7.length, 1);
      assert.strictEqual(line7[0].text, "CustomerId");
      assert.strictEqual(line7[0].startChar, source.split("\n")[7].indexOf("CustomerId"));
      assert.strictEqual(line7[0].type, "attribute");
    } finally {
      provider.dispose();
    }
  });

  test("disambiguates SDT/BC properties vs type methods via gxMemberResolver and degrades cleanly offline", async () => {
    const fsProvider = new GxFileSystemProvider();
    let varReads = 0;
    let structReads = 0;

    (fsProvider as any).listObjects = async () => [];
    (fsProvider as any).readObjectVariables = async () => {
      varReads += 1;
      return [{ name: "Sdt", type: "CustomerSDT" }];
    };
    (fsProvider as any).getStructure = async () => {
      structReads += 1;
      return {
        children: [
          { name: "Field", type: "Character" },
          { name: "Status", type: "Numeric" },
        ],
      };
    };

    const source = [
      "&Sdt.Field = 'hello'", // 0
      "&Json = &Sdt.ToJson()", // 1
      "&Empty = &Sdt.IsEmpty()", // 2
    ].join("\n");

    const uri = vscode.Uri.parse("gxkb18:/Procedure/TestProc.prc.gx");
    const doc = createMockDocument(source, uri);
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 50,
    });

    try {
      const first = await provider.provideDocumentSemanticTokens(doc, createToken());
      const decoded = decodeSemanticTokens(doc, first);

      const fieldTok = decoded.find((t) => t.line === 0 && t.text === "Field");
      assert.strictEqual(fieldTok?.type, "property");

      const toJsonTok = decoded.find((t) => t.line === 1 && t.text === "ToJson");
      assert.strictEqual(toJsonTok?.type, "method");

      const isEmptyTok = decoded.find((t) => t.line === 2 && t.text === "IsEmpty");
      assert.strictEqual(isEmptyTok?.type, "method");

      assert.strictEqual(varReads, 1, "expected single cached variable read");
      assert.strictEqual(structReads, 1, "expected single cached structure read");

      // Second call uses warm 30s TTL cache without additional RPCs
      await provider.provideDocumentSemanticTokens(doc, createToken());
      assert.strictEqual(varReads, 1, "warm cache must not re-fetch variables");
      assert.strictEqual(structReads, 1, "warm cache must not re-fetch structure");
    } finally {
      provider.dispose();
    }

    // Offline fallback test
    const offlineFs = createOfflineFsProvider();
    const offlineProvider = new GxSemanticTokensProvider(offlineFs, {
      metadataWaitBudgetMs: 0,
    });
    try {
      const offlineTokens = await offlineProvider.provideDocumentSemanticTokens(
        doc,
        createToken(),
      );
      const offlineDecoded = decodeSemanticTokens(doc, offlineTokens);
      assert.strictEqual(
        offlineDecoded.find((t) => t.line === 0 && t.text === "Field")?.type,
        "property",
      );
      assert.strictEqual(
        offlineDecoded.find((t) => t.line === 1 && t.text === "ToJson")?.type,
        "method",
      );
    } finally {
      offlineProvider.dispose();
    }
  });

  test("supports range semantic tokens while preserving earlier parm(...) and block comment context", async () => {
    const fsProvider = createOfflineFsProvider();
    const source = [
      "parm(in:&CustomerId);", // 0
      "/* start block comment", // 1
      "&Commented = 1", // 2
      "still commented &CustomerId */", // 3
      "&x = &CustomerId", // 4
      "&y = Trim(&x)", // 5
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 0,
    });

    try {
      const range = new vscode.Range(2, 0, 4, doc.lineAt(4).text.length);
      const tokens = await provider.provideDocumentRangeSemanticTokens(
        doc,
        range,
        createToken(),
      );
      const decoded = decodeSemanticTokens(doc, tokens);

      // Lines 2 and 3 are inside block comment, line 5 is outside range -> only line 4 tokens!
      assert.ok(decoded.every((t) => t.line === 4));
      const xTok = decoded.find((t) => t.text === "&x");
      const paramTok = decoded.find((t) => t.text === "&CustomerId");
      assert.strictEqual(xTok?.type, "variable");
      assert.strictEqual(paramTok?.type, "parameter");
      assert.deepStrictEqual(paramTok?.modifiers, ["readonly"]);
    } finally {
      provider.dispose();
    }
  });

  test("refreshes KB metadata asynchronously via listObjects and fires onDidChangeSemanticTokens on invalidation", async () => {
    const fsProvider = new GxFileSystemProvider();
    let listCalls = 0;
    (fsProvider as any).listObjects = async (opts?: { typeFilter?: string }) => {
      listCalls += 1;
      if (opts?.typeFilter === "Attribute") {
        return [{ name: "InvoiceId", type: "Attribute" }];
      }
      return [{ name: "CalcInvoice", type: "Procedure" }];
    };

    const doc = await openDoc("InvoiceId = CalcInvoice.Udp(&Id)");
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 50,
    });

    let changeEvents = 0;
    const sub = provider.onDidChangeSemanticTokens(() => {
      changeEvents += 1;
    });

    try {
      const tokens = await provider.provideDocumentSemanticTokens(doc, createToken());
      const decoded = decodeSemanticTokens(doc, tokens);

      assert.strictEqual(
        decoded.find((t) => t.text === "InvoiceId")?.type,
        "attribute",
      );
      assert.strictEqual(
        decoded.find((t) => t.text === "CalcInvoice")?.type,
        "kbObject",
      );
      assert.strictEqual(listCalls, 2);

      // Warm cache should not trigger additional listObjects calls
      await provider.provideDocumentSemanticTokens(doc, createToken());
      assert.strictEqual(listCalls, 2);

      // Invalidating signatures fires onDidChangeSemanticTokens
      const beforeInvalidation = changeEvents;
      fsProvider.cache.invalidateSignature("CalcInvoice");
      assert.ok(
        changeEvents > beforeInvalidation,
        "expected onDidChangeSemanticTokens to fire on onDidInvalidateSignatures",
      );

      // commitWrite invalidates both signature and symbol caches and fires change event
      const beforeCommit = changeEvents;
      fsProvider.cache.commitWrite(
        vscode.Uri.parse("gxkb18:/Procedure/CalcInvoice.prc.gx"),
        "Source",
      );
      assert.ok(
        changeEvents > beforeCommit,
        "expected onDidChangeSemanticTokens to fire on commitWrite",
      );
    } finally {
      sub.dispose();
      provider.dispose();
    }
  });

  test("respects CancellationToken without throwing", async () => {
    const fsProvider = createOfflineFsProvider();
    const doc = await openDoc("&a = Trim(&b)");
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 0,
    });

    try {
      const tokens = await provider.provideDocumentSemanticTokens(
        doc,
        createToken(true),
      );
      assert.ok(tokens);
      assert.strictEqual(tokens!.data.length, 0);
    } finally {
      provider.dispose();
    }
  });

  test("enforces bounded LRU and TTL eviction in GxCacheManager symbol cache", () => {
    const cache = new GxCacheManager();
    try {
      cache.configureSymbolCache({ maxEntries: 2, ttlMs: 100 });
      cache.setSymbol("AttrA", { name: "AttrA", kind: "attribute" }, 1000);
      cache.setSymbol("AttrB", { name: "AttrB", kind: "attribute" }, 1000);
      assert.strictEqual(cache.symbolCacheSize, 2);

      // Touch AttrA so AttrB becomes LRU
      assert.strictEqual(cache.getSymbol("AttrA", 1010).hit, true);

      cache.setSymbol("AttrC", { name: "AttrC", kind: "attribute" }, 1020);
      assert.strictEqual(cache.symbolCacheSize, 2);
      assert.strictEqual(cache.getSymbol("AttrB", 1030).hit, false);
      assert.strictEqual(cache.getSymbol("AttrA", 1030).hit, true);
      assert.strictEqual(cache.getSymbol("AttrC", 1030).hit, true);

      // Expired after TTL
      assert.strictEqual(cache.getSymbol("AttrA", 1200).hit, false);
    } finally {
      cache.dispose();
    }
  });

  test("tokenizes a 200-line document with warm local cache well within 50 ms", async () => {
    const fsProvider = createOfflineFsProvider();
    fsProvider.cache.setSymbols([
      { name: "CustomerId", kind: "attribute", objectType: "Attribute" },
      { name: "CustomerName", kind: "attribute", objectType: "Attribute" },
      { name: "OrderCalc", kind: "kbObject", objectType: "Procedure" },
    ]);

    const lines = ["parm(in:&CustomerId, out:&Result);"];
    for (let i = 0; i < 199; i++) {
      lines.push(
        `&Name = Trim(CustomerName) // line ${i} &ignored`,
      );
    }
    const doc = await openDoc(lines.join("\n"));
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 0,
    });

    try {
      // Warm once
      await provider.provideDocumentSemanticTokens(doc, createToken());

      const start = Date.now();
      const tokens = await provider.provideDocumentSemanticTokens(doc, createToken());
      const elapsedMs = Date.now() - start;

      assert.ok(tokens && tokens.data.length > 0);
      assert.ok(
        elapsedMs < 50,
        `expected warm tokenization < 50ms, got ${elapsedMs}ms`,
      );
    } finally {
      provider.dispose();
    }
  });

  test("bounds initial tokenization to metadataWaitBudgetMs and fires onDidChangeSemanticTokens once background resolution populates cache", async () => {
    const fsProvider = new GxFileSystemProvider();
    let varReads = 0;
    let structReads = 0;
    let releaseStructure!: () => void;
    const structureGate = new Promise<void>((resolve) => {
      releaseStructure = resolve;
    });

    (fsProvider as any).listObjects = async () => [];
    (fsProvider as any).readObjectVariables = async () => {
      varReads += 1;
      return [{ name: "Sdt", type: "SlowCustomerSDT" }];
    };
    (fsProvider as any).getStructure = async () => {
      structReads += 1;
      await structureGate;
      return {
        children: [{ name: "Field", type: "Character" }],
      };
    };

    // `&Sdt.Field()` uses parens so heuristic fallback classifies `Field` as `method`,
    // while resolved SDT metadata disambiguates `Field` as `property`.
    const source = "&x = &Sdt.Field()";
    const uri = vscode.Uri.parse("gxkb18:/Procedure/SlowProc.prc.gx");
    const doc = createMockDocument(source, uri);
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 20,
    });

    let changeEvents = 0;
    let resolveChange!: () => void;
    const changeFired = new Promise<void>((resolve) => {
      resolveChange = resolve;
    });
    const sub = provider.onDidChangeSemanticTokens(() => {
      changeEvents += 1;
      resolveChange();
    });

    try {
      const start = Date.now();
      const first = await provider.provideDocumentSemanticTokens(doc, createToken());
      const elapsedMs = Date.now() - start;

      assert.ok(
        elapsedMs < 150,
        `expected bounded return near 20ms budget, got ${elapsedMs}ms`,
      );
      const firstDecoded = decodeSemanticTokens(doc, first);
      assert.strictEqual(
        firstDecoded.find((t) => t.text === "Field")?.type,
        "method",
        "expected heuristic fallback before structure resolution completes",
      );
      assert.strictEqual(changeEvents, 0, "no refresh should fire before resolution completes");

      // Release the slow structure RPC and await the single background refresh.
      releaseStructure();
      await changeFired;
      assert.strictEqual(changeEvents, 1, "expected a single refresh event after background population");

      // Subsequent request reads warm cache with zero extra RPCs and returns disambiguated tokens.
      const second = await provider.provideDocumentSemanticTokens(doc, createToken());
      const secondDecoded = decodeSemanticTokens(doc, second);
      assert.strictEqual(
        secondDecoded.find((t) => t.text === "Field")?.type,
        "property",
        "expected resolved SDT field classification after background refresh",
      );
      assert.strictEqual(varReads, 1);
      assert.strictEqual(structReads, 1);
    } finally {
      sub.dispose();
      provider.dispose();
    }
  });

  test("does not fire onDidChangeSemanticTokens when structure fetch fails or provider is disposed", async () => {
    // 1. Failed structure RPC must not fire change events and must recover on next request
    const failingFs = new GxFileSystemProvider();
    let shouldFail = true;
    (failingFs as any).listObjects = async () => [];
    (failingFs as any).readObjectVariables = async () => [
      { name: "Sdt", type: "FlakySDT" },
    ];
    (failingFs as any).getStructure = async () => {
      if (shouldFail) {
        throw new Error("transient gateway timeout");
      }
      return { children: [{ name: "Field", type: "Character" }] };
    };

    const doc = createMockDocument(
      "&x = &Sdt.Field()",
      vscode.Uri.parse("gxkb18:/Procedure/FlakyProc.prc.gx"),
    );
    const provider = new GxSemanticTokensProvider(failingFs, {
      metadataWaitBudgetMs: 0,
    });
    let changeEvents = 0;
    const sub = provider.onDidChangeSemanticTokens(() => {
      changeEvents += 1;
    });

    try {
      await provider.provideDocumentSemanticTokens(doc, createToken());
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(
        changeEvents,
        0,
        "failed structure fetch must not fire onDidChangeSemanticTokens",
      );

      // Next request recovers once gateway succeeds
      shouldFail = false;
      const recovered = new Promise<void>((resolve) => {
        const once = provider.onDidChangeSemanticTokens(() => {
          once.dispose();
          resolve();
        });
      });
      await provider.provideDocumentSemanticTokens(doc, createToken());
      await recovered;
      assert.strictEqual(changeEvents, 1);
    } finally {
      sub.dispose();
      provider.dispose();
    }

    // 2. Disposing while in-flight must suppress onDidChangeSemanticTokens
    const slowFs = new GxFileSystemProvider();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    (slowFs as any).listObjects = async () => [];
    (slowFs as any).readObjectVariables = async () => [
      { name: "Sdt", type: "DisposeSDT" },
    ];
    (slowFs as any).getStructure = async () => {
      await slowGate;
      return { children: [{ name: "Field", type: "Character" }] };
    };

    const disposedProvider = new GxSemanticTokensProvider(slowFs, {
      metadataWaitBudgetMs: 0,
    });
    let disposedEvents = 0;
    disposedProvider.onDidChangeSemanticTokens(() => {
      disposedEvents += 1;
    });

    await disposedProvider.provideDocumentSemanticTokens(doc, createToken());
    disposedProvider.dispose();
    releaseSlow();
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(
      disposedEvents,
      0,
      "disposed provider must not fire onDidChangeSemanticTokens",
    );
  });

  test("deduplicates shared SDT types and resolves distinct structure types in parallel with a concurrency cap", async () => {
    const fsProvider = new GxFileSystemProvider();
    const structCallsByType = new Map<string, number>();
    let activeCalls = 0;
    let maxConcurrentCalls = 0;

    (fsProvider as any).listObjects = async () => [];
    (fsProvider as any).readObjectVariables = async () => [
      { name: "SdtA1", type: "SharedSDT" },
      { name: "SdtA2", type: "SharedSDT" },
      { name: "SdtA3", type: "sharedsdt" },
      { name: "SdtB", type: "UniqueSDT1" },
      { name: "SdtC", type: "UniqueSDT2" },
      { name: "SdtD", type: "UniqueSDT3" },
      { name: "SdtE", type: "UniqueSDT4" },
      { name: "SdtF", type: "UniqueSDT5" },
    ];
    (fsProvider as any).getStructure = async (typeName: string) => {
      const key = typeName.toLowerCase();
      structCallsByType.set(key, (structCallsByType.get(key) ?? 0) + 1);
      activeCalls += 1;
      maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
      await new Promise((r) => setTimeout(r, 15));
      activeCalls -= 1;
      return {
        children: [{ name: "Prop", type: "Character" }],
      };
    };

    const source = [
      "&a = &SdtA1.Prop()",
      "&b = &SdtA2.Prop()",
      "&c = &SdtA3.Prop()",
      "&d = &SdtB.Prop()",
      "&e = &SdtC.Prop()",
      "&f = &SdtD.Prop()",
      "&g = &SdtE.Prop()",
      "&h = &SdtF.Prop()",
    ].join("\n");
    const doc = createMockDocument(
      source,
      vscode.Uri.parse("gxkb18:/Procedure/SharedTypesProc.prc.gx"),
    );
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 500,
    });

    try {
      const tokens = await provider.provideDocumentSemanticTokens(doc, createToken());
      const decoded = decodeSemanticTokens(doc, tokens);

      const propTokens = decoded.filter((t) => t.text === "Prop");
      assert.strictEqual(propTokens.length, 8);
      for (const tok of propTokens) {
        assert.strictEqual(tok.type, "property");
      }

      assert.strictEqual(
        structCallsByType.get("sharedsdt"),
        1,
        "shared SDT variables must trigger only one getStructure call",
      );
      assert.strictEqual(
        structCallsByType.size,
        6,
        "expected one getStructure call per unique SDT type",
      );
      assert.ok(
        maxConcurrentCalls > 1 && maxConcurrentCalls <= 4,
        `expected parallel concurrency in (1..4], got ${maxConcurrentCalls}`,
      );
    } finally {
      provider.dispose();
    }
  });

  test("deduplicates concurrent full-document and range semantic token requests", async () => {
    const fsProvider = new GxFileSystemProvider();
    let varReads = 0;
    let structReads = 0;

    (fsProvider as any).listObjects = async () => [];
    (fsProvider as any).readObjectVariables = async () => {
      varReads += 1;
      await new Promise((r) => setTimeout(r, 15));
      return [{ name: "Sdt", type: "ConcurrentSDT" }];
    };
    (fsProvider as any).getStructure = async () => {
      structReads += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { children: [{ name: "Field", type: "Character" }] };
    };

    const source = [
      "&a = &Sdt.Field()",
      "&b = &Sdt.ToJson()",
    ].join("\n");
    const doc = createMockDocument(
      source,
      vscode.Uri.parse("gxkb18:/Procedure/ConcurrentProc.prc.gx"),
    );
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 200,
    });

    try {
      const range = new vscode.Range(0, 0, 0, doc.lineAt(0).text.length);
      const [fullTokens, rangeTokens] = await Promise.all([
        provider.provideDocumentSemanticTokens(doc, createToken()),
        provider.provideDocumentRangeSemanticTokens(doc, range, createToken()),
      ]);

      assert.strictEqual(
        decodeSemanticTokens(doc, fullTokens).find((t) => t.text === "Field")?.type,
        "property",
      );
      assert.strictEqual(
        decodeSemanticTokens(doc, rangeTokens).find((t) => t.text === "Field")?.type,
        "property",
      );
      assert.strictEqual(
        varReads,
        1,
        "concurrent full and range requests must share one readObjectVariables RPC",
      );
      assert.strictEqual(
        structReads,
        1,
        "concurrent full and range requests must share one getStructure RPC",
      );
    } finally {
      provider.dispose();
    }
  });

  test("scopes cache invalidation to the changed object while preserving unrelated editors", async () => {
    const fsProvider = new GxFileSystemProvider();
    const varReads = new Map<string, number>();
    const structReads = new Map<string, number>();

    (fsProvider as any).listObjects = async () => [];
    (fsProvider as any).readObjectVariables = async (objName: string) => {
      varReads.set(objName, (varReads.get(objName) ?? 0) + 1);
      if (objName === "ProcA") {
        return [{ name: "SdtA", type: "SdtTypeA" }];
      }
      return [{ name: "SdtB", type: "SdtTypeB" }];
    };
    (fsProvider as any).getStructure = async (typeName: string) => {
      structReads.set(typeName, (structReads.get(typeName) ?? 0) + 1);
      return { children: [{ name: "Field", type: "Character" }] };
    };

    const docA = createMockDocument(
      "&x = &SdtA.Field()",
      vscode.Uri.parse("gxkb18:/Procedure/ProcA.prc.gx"),
    );
    const docB = createMockDocument(
      "&y = &SdtB.Field()",
      vscode.Uri.parse("gxkb18:/Procedure/ProcB.prc.gx"),
    );
    const provider = new GxSemanticTokensProvider(fsProvider, {
      metadataWaitBudgetMs: 100,
    });

    try {
      // Warm both objects
      await provider.provideDocumentSemanticTokens(docA, createToken());
      await provider.provideDocumentSemanticTokens(docB, createToken());
      assert.strictEqual(varReads.get("ProcA"), 1);
      assert.strictEqual(varReads.get("ProcB"), 1);
      assert.strictEqual(structReads.get("SdtTypeA"), 1);
      assert.strictEqual(structReads.get("SdtTypeB"), 1);

      // Invalidate only ProcA: ProcB must remain warm; ProcA refetches vars (reusing SdtTypeA cache)
      fsProvider.cache.invalidateSignature("ProcA");
      await provider.provideDocumentSemanticTokens(docB, createToken());
      assert.strictEqual(varReads.get("ProcB"), 1, "unrelated ProcB var cache must stay warm");
      assert.strictEqual(structReads.get("SdtTypeB"), 1, "unrelated SdtTypeB cache must stay warm");

      await provider.provideDocumentSemanticTokens(docA, createToken());
      assert.strictEqual(varReads.get("ProcA"), 2, "invalidated ProcA must refetch variables");
      assert.strictEqual(structReads.get("SdtTypeA"), 1, "unchanged SdtTypeA structure cache must stay warm");

      // Invalidate SdtTypeA: evicts SdtTypeA structure cache and ProcA's member entry, leaving ProcB warm
      fsProvider.cache.invalidateSymbols("SdtTypeA");
      await provider.provideDocumentSemanticTokens(docB, createToken());
      assert.strictEqual(varReads.get("ProcB"), 1);
      assert.strictEqual(structReads.get("SdtTypeB"), 1);

      await provider.provideDocumentSemanticTokens(docA, createToken());
      assert.strictEqual(structReads.get("SdtTypeA"), 2, "invalidated SdtTypeA must refetch structure");

      // Global refresh() clears all caches
      provider.refresh();
      await provider.provideDocumentSemanticTokens(docA, createToken());
      await provider.provideDocumentSemanticTokens(docB, createToken());
      assert.strictEqual(varReads.get("ProcA"), 3);
      assert.strictEqual(varReads.get("ProcB"), 2);
      assert.strictEqual(structReads.get("SdtTypeA"), 3);
      assert.strictEqual(structReads.get("SdtTypeB"), 2);
    } finally {
      provider.dispose();
    }
  });
});

suite("GxSemanticTokensProvider - registration, manifest & themes", () => {
  test("ProviderManager registers both full and range semantic token providers and disposes cleanly", () => {
    const subscriptions: vscode.Disposable[] = [];
    const mockContext = {
      subscriptions,
    } as unknown as vscode.ExtensionContext;
    const fsProvider = createOfflineFsProvider();

    const manager = new ProviderManager(mockContext, fsProvider);
    manager.register();

    assert.ok(
      manager.semanticTokensProvider instanceof GxSemanticTokensProvider,
      "expected ProviderManager to expose semanticTokensProvider",
    );
    assert.ok(
      subscriptions.includes(manager.semanticTokensProvider),
      "expected semanticTokensProvider to be registered in context.subscriptions for disposal",
    );

    // Cleanly dispose all registered disposables
    for (const d of subscriptions) {
      d.dispose();
    }
    fsProvider.cache.dispose();
  });

  test("package.json declares semanticTokenTypes, semanticTokenScopes, and [genexus] configurationDefaults", () => {
    const extensionRoot = path.resolve(__dirname, "../../..");
    const pkg = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"),
    );
    const contributes = pkg.contributes;

    const customTypes = (contributes.semanticTokenTypes || []).map(
      (t: { id: string }) => t.id,
    );
    assert.ok(customTypes.includes("attribute"));
    assert.ok(customTypes.includes("kbObject"));
    assert.ok(customTypes.includes("subroutine"));

    const scopeEntries = contributes.semanticTokenScopes || [];
    const gxScopes = scopeEntries.find(
      (entry: { language?: string }) => entry.language === "genexus",
    );
    assert.ok(gxScopes, "expected semanticTokenScopes entry for language genexus");
    assert.ok(gxScopes.scopes.attribute);
    assert.ok(gxScopes.scopes.kbObject);
    assert.ok(gxScopes.scopes.subroutine);

    assert.strictEqual(
      contributes.configurationDefaults?.["[genexus]"]?.[
        "editor.semanticHighlighting.enabled"
      ],
      true,
    );
  });

  test("both bundled themes enable semanticHighlighting and color every legend token type", () => {
    const extensionRoot = path.resolve(__dirname, "../../..");
    const themeFiles = [
      path.join(extensionRoot, "themes", "genexus-classic.json"),
      path.join(extensionRoot, "themes", "genexus-dark.json"),
    ];

    for (const themePath of themeFiles) {
      const theme = JSON.parse(fs.readFileSync(themePath, "utf8"));
      assert.strictEqual(
        theme.semanticHighlighting,
        true,
        `${path.basename(themePath)} must set semanticHighlighting: true`,
      );
      assert.ok(
        theme.semanticTokenColors && typeof theme.semanticTokenColors === "object",
        `${path.basename(themePath)} must define semanticTokenColors`,
      );

      for (const tokenType of GX_SEMANTIC_TOKEN_TYPES) {
        assert.ok(
          theme.semanticTokenColors[tokenType],
          `${path.basename(themePath)} is missing semanticTokenColors.${tokenType}`,
        );
      }
    }

    // Verify legend exposes all required modifiers
    assert.deepStrictEqual(
      [...GX_SEMANTIC_TOKEN_MODIFIERS],
      ["declaration", "readonly", "defaultLibrary"],
    );
  });
});
