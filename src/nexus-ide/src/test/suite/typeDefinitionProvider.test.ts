import * as assert from "assert";
import * as vscode from "vscode";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { ProviderManager } from "../../managers/ProviderManager";
import {
  GxTypeDefinitionProvider,
  normalizeTypeName,
  resolveVariableTypeCandidate,
  selectBestTypeObject,
} from "../../typeDefinitionProvider";
import { GxPartMapper, VALID_TYPES } from "../../utils/GxPartMapper";
import { GxUriParser } from "../../utils/GxUriParser";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

const NO_TOKEN = { isCancellationRequested: false } as vscode.CancellationToken;

suite("GxTypeDefinitionProvider - pure helpers", () => {
  test("normalizeTypeName strips Collection wrappers/suffixes, dimensions, and dotted SDT level paths", () => {
    assert.strictEqual(normalizeTypeName("OrderSDT"), "OrderSDT");
    assert.strictEqual(normalizeTypeName("OrderSDTCollection"), "OrderSDT");
    assert.strictEqual(normalizeTypeName("OrderSDT Collection"), "OrderSDT");
    assert.strictEqual(normalizeTypeName("Collection(OrderSDT)"), "OrderSDT");
    assert.strictEqual(normalizeTypeName("SdtOrder.Item"), "SdtOrder");
    assert.strictEqual(normalizeTypeName("SdtOrder.Level1.Item"), "SdtOrder");
    assert.strictEqual(normalizeTypeName("SdtOrder.ItemCollection"), "SdtOrder");
    assert.strictEqual(normalizeTypeName("SdtOrderCollection.Item"), "SdtOrder");
  });

  test("normalizeTypeName rejects GeneXus primitive types and primitive collections", () => {
    for (const primitive of [
      "Character",
      "Character(20)",
      "Numeric",
      "Numeric(10,2)",
      "Date",
      "DateTime",
      "Boolean",
      "VarChar",
      "VarChar(100)",
      "LongVarChar(2000)",
      "Collection",
      "Character Collection",
      "NumericCollection",
      "",
    ]) {
      assert.strictEqual(
        normalizeTypeName(primitive),
        undefined,
        `expected '${primitive}' to be filtered as primitive`,
      );
    }
  });

  test("resolveVariableTypeCandidate follows priority: basedOnDomain > basedOnAttribute > type", () => {
    const allThree = resolveVariableTypeCandidate({
      name: "OrderStatus",
      basedOnDomain: "OrderStatusDomain",
      basedOnAttribute: "OrderStatusAttr",
      type: "OrderSDT",
    });
    assert.strictEqual(allThree?.typeName, "OrderStatusDomain");
    assert.strictEqual(allThree?.preferredKinds[0], "Domain");

    const attrAndType = resolveVariableTypeCandidate({
      name: "CustomerId",
      basedOnAttribute: "CustomerId",
      type: "Numeric(10)",
    });
    assert.strictEqual(attrAndType?.typeName, "CustomerId");
    assert.strictEqual(attrAndType?.preferredKinds[0], "Attribute");

    const typeOnly = resolveVariableTypeCandidate({
      name: "OrderSDT",
      type: "OrderSDTCollection",
    });
    assert.strictEqual(typeOnly?.typeName, "OrderSDT");
    assert.strictEqual(typeOnly?.preferredKinds[0], "SDT");
  });

  test("selectBestTypeObject prefers type-defining KB objects over non-type objects", () => {
    const picked = selectBestTypeObject(
      [
        { name: "Order", type: "Procedure" },
        { name: "Order", type: "Transaction" },
      ],
      "Order",
    );
    assert.deepStrictEqual(picked, { name: "Order", type: "Transaction" });

    const procOnly = selectBestTypeObject(
      [{ name: "CalcOrder", type: "Procedure" }],
      "CalcOrder",
    );
    assert.strictEqual(procOnly, undefined);
  });
});

suite("GxTypeDefinitionProvider - variable and attribute navigation", () => {
  test("resolves SDT, Transaction (BC), ExternalObject, Collection, and dotted SDT variables", async () => {
    const doc = await openDoc(
      [
        "&OrderSDT.Id = 1",
        "&OrderBC.Load(1)",
        "&ExtClient.Execute()",
        "&OrderItems.Add(&OrderItem)",
      ].join("\n"),
    );

    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [
      { name: "OrderSDT", type: "OrderSDT" },
      { name: "OrderBC", type: "Order" },
      { name: "ExtClient", type: "PaymentGateway" },
      { name: "OrderItems", type: "OrderSDTCollection" },
      { name: "OrderItem", type: "OrderSDT.Item" },
    ];
    const catalog: Record<string, Array<{ name: string; type: string }>> = {
      ordersdt: [{ name: "OrderSDT", type: "SDT" }],
      order: [
        { name: "Order", type: "Procedure" },
        { name: "Order", type: "Transaction" },
      ],
      paymentgateway: [{ name: "PaymentGateway", type: "ExternalObject" }],
    };
    (fsProvider as any).queryObjects = async (query: string) => ({
      results: catalog[query.toLowerCase()] ?? [],
    });

    const provider = new GxTypeDefinitionProvider(fsProvider);

    // Cursor inside "&OrderSDT" (after '&', where VS Code word range excludes '&')
    const sdtLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );
    assert.strictEqual(sdtLoc?.uri.toString(), "gxkb18:/SDT/OrderSDT.gx");

    const bcLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(1, 3),
      NO_TOKEN,
    );
    assert.strictEqual(bcLoc?.uri.toString(), "gxkb18:/Transaction/Order.gx");

    const extLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(2, 4),
      NO_TOKEN,
    );
    assert.strictEqual(
      extLoc?.uri.toString(),
      "gxkb18:/ExternalObject/PaymentGateway.gx",
    );

    const collLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(3, 4),
      NO_TOKEN,
    );
    assert.strictEqual(collLoc?.uri.toString(), "gxkb18:/SDT/OrderSDT.gx");

    const itemIdx = doc.lineAt(3).text.indexOf("OrderItem");
    const dottedLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(3, itemIdx + 2),
      NO_TOKEN,
    );
    assert.strictEqual(dottedLoc?.uri.toString(), "gxkb18:/SDT/OrderSDT.gx");
  });

  test("resolves Domain-based and Attribute-based variables", async () => {
    const doc = await openDoc("&OrderStatus = 'A'\n&CustomerId = 42");
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readObjectVariables = async () => [
      {
        name: "OrderStatus",
        type: "Character",
        basedOnDomain: "OrderStatusDomain",
      },
      {
        name: "CustomerId",
        type: "Numeric",
        basedOnAttribute: "CustomerId",
      },
    ];
    (fsProvider as any).queryObjects = async (query: string) => {
      if (query === "OrderStatusDomain") {
        return { results: [{ name: "OrderStatusDomain", type: "Domain" }] };
      }
      if (query === "CustomerId") {
        return { results: [{ name: "CustomerId", type: "Attribute" }] };
      }
      return { results: [] };
    };

    const provider = new GxTypeDefinitionProvider(fsProvider);

    const domainLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(0, 4),
      NO_TOKEN,
    );
    assert.strictEqual(
      domainLoc?.uri.toString(),
      "gxkb18:/Domain/OrderStatusDomain.gx",
    );

    const attrLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(1, 4),
      NO_TOKEN,
    );
    assert.strictEqual(
      attrLoc?.uri.toString(),
      "gxkb18:/Attribute/CustomerId.gx",
    );
  });

  test("resolves Domain-based attributes and returns undefined for non-Domain attributes", async () => {
    const doc = await openDoc("OrderStatus = 'A'\nOrderTotal = 10");
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).readAttributeMetadata = async (name: string) => {
      if (name === "OrderStatus") {
        return {
          name: "OrderStatus",
          type: "CHARACTER",
          length: 1,
          decimals: 0,
          domain: "OrderStatusDomain",
        };
      }
      if (name === "OrderTotal") {
        return {
          name: "OrderTotal",
          type: "NUMERIC",
          length: 12,
          decimals: 2,
        };
      }
      return { status: "error", error: "AttributeNotFound" };
    };
    (fsProvider as any).queryObjects = async (query: string) => {
      if (query === "OrderStatusDomain") {
        return { results: [{ name: "OrderStatusDomain", type: "Domain" }] };
      }
      return { results: [] };
    };

    const provider = new GxTypeDefinitionProvider(fsProvider);

    const domainLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );
    assert.strictEqual(
      domainLoc?.uri.toString(),
      "gxkb18:/Domain/OrderStatusDomain.gx",
    );

    const noDomainLoc = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(1, 3),
      NO_TOKEN,
    );
    assert.strictEqual(noDomainLoc, undefined);
  });

  test("returns undefined silently for primitives, keywords, comments, strings, subroutines, and errors", async () => {
    const doc = await openDoc(
      [
        "&Count = 1",
        "If &Flag = True",
        "    // &OrderSDT comment",
        "    /* OrderStatus block comment */",
        "    &Msg = 'OrderStatus'",
        "    Do 'CalcTotal'",
        "    Do CalcTotal",
        "EndIf",
      ].join("\n"),
    );

    const fsProvider = new GxFileSystemProvider();
    let attrCalls = 0;
    let queryCalls = 0;
    (fsProvider as any).readObjectVariables = async () => [
      { name: "Count", type: "Numeric" },
      { name: "Flag", type: "Boolean" },
      { name: "Msg", type: "VarChar(100)" },
    ];
    (fsProvider as any).readAttributeMetadata = async () => {
      attrCalls++;
      return { status: "error", error: "AttributeNotFound" };
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      return { results: [] };
    };

    const provider = new GxTypeDefinitionProvider(fsProvider);

    // Primitive variable &Count
    assert.strictEqual(
      await provider.provideTypeDefinition(doc, new vscode.Position(0, 2), NO_TOKEN),
      undefined,
    );
    // Keyword "If"
    assert.strictEqual(
      await provider.provideTypeDefinition(doc, new vscode.Position(1, 0), NO_TOKEN),
      undefined,
    );
    // Line comment
    assert.strictEqual(
      await provider.provideTypeDefinition(doc, new vscode.Position(2, 10), NO_TOKEN),
      undefined,
    );
    // Block comment
    assert.strictEqual(
      await provider.provideTypeDefinition(doc, new vscode.Position(3, 10), NO_TOKEN),
      undefined,
    );
    // String literal
    assert.strictEqual(
      await provider.provideTypeDefinition(doc, new vscode.Position(4, 15), NO_TOKEN),
      undefined,
    );
    // Subroutine call Do 'CalcTotal'
    assert.strictEqual(
      await provider.provideTypeDefinition(doc, new vscode.Position(5, 10), NO_TOKEN),
      undefined,
    );
    // Subroutine call Do CalcTotal
    assert.strictEqual(
      await provider.provideTypeDefinition(doc, new vscode.Position(6, 10), NO_TOKEN),
      undefined,
    );

    assert.strictEqual(attrCalls, 0, "should not query attributes for primitives/comments/strings/keywords/subs");
    assert.strictEqual(queryCalls, 0, "should not query KB objects for primitives");

    // Error resilience: worker throws -> returns undefined silently
    (fsProvider as any).readObjectVariables = async () => {
      throw new Error("worker unavailable");
    };
    const errorProvider = new GxTypeDefinitionProvider(fsProvider);
    assert.strictEqual(
      await errorProvider.provideTypeDefinition(doc, new vscode.Position(0, 2), NO_TOKEN),
      undefined,
    );
  });

  test("honors CancellationToken before and during async MCP calls without caching cancelled results", async () => {
    const doc = await openDoc("&OrderSDT.Id = 1");
    const fsProvider = new GxFileSystemProvider();
    let varCalls = 0;
    let queryCalls = 0;

    const preCancelled = new vscode.CancellationTokenSource();
    preCancelled.cancel();

    const midCancel = new vscode.CancellationTokenSource();
    (fsProvider as any).readObjectVariables = async () => {
      varCalls++;
      midCancel.cancel();
      return [{ name: "OrderSDT", type: "OrderSDT" }];
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      return { results: [{ name: "OrderSDT", type: "SDT" }] };
    };

    const provider = new GxTypeDefinitionProvider(fsProvider);

    try {
      const preResult = await provider.provideTypeDefinition(
        doc,
        new vscode.Position(0, 3),
        preCancelled.token,
      );
      assert.strictEqual(preResult, undefined);
      assert.strictEqual(varCalls, 0, "pre-cancelled request should not call worker");

      const midResult = await provider.provideTypeDefinition(
        doc,
        new vscode.Position(0, 3),
        midCancel.token,
      );
      assert.strictEqual(midResult, undefined);
      assert.strictEqual(varCalls, 1);
      assert.strictEqual(queryCalls, 0, "cancelled request should stop before queryObjects");

      // Subsequent non-cancelled request should succeed (cancelled result was not cached)
      const okResult = await provider.provideTypeDefinition(
        doc,
        new vscode.Position(0, 3),
        NO_TOKEN,
      );
      assert.strictEqual(okResult?.uri.toString(), "gxkb18:/SDT/OrderSDT.gx");
      assert.strictEqual(queryCalls, 1);
    } finally {
      preCancelled.dispose();
      midCancel.dispose();
    }
  });

  test("caches resolved locations within TTL and refetches after TTL expiry", async () => {
    const doc = await openDoc("&OrderSDT.Id = 1");
    const fsProvider = new GxFileSystemProvider();
    let varCalls = 0;
    let queryCalls = 0;

    (fsProvider as any).readObjectVariables = async () => {
      varCalls++;
      return [{ name: "OrderSDT", type: "OrderSDT" }];
    };
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      return { results: [{ name: "OrderSDT", type: "SDT" }] };
    };

    let fakeNow = 1000;
    const provider = new GxTypeDefinitionProvider(fsProvider, 5000, () => fakeNow);

    const first = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );
    const second = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );

    assert.strictEqual(first?.uri.toString(), "gxkb18:/SDT/OrderSDT.gx");
    assert.strictEqual(second?.uri.toString(), "gxkb18:/SDT/OrderSDT.gx");
    assert.strictEqual(varCalls, 1);
    assert.strictEqual(queryCalls, 1);

    // Advance past TTL -> refetches
    fakeNow += 6000;
    const third = await provider.provideTypeDefinition(
      doc,
      new vscode.Position(0, 3),
      NO_TOKEN,
    );
    assert.strictEqual(third?.uri.toString(), "gxkb18:/SDT/OrderSDT.gx");
    assert.strictEqual(varCalls, 2);
    assert.strictEqual(queryCalls, 2);
  });
});

suite("GxFileSystemProvider.readObjectVariables & ExternalObject URI support", () => {
  test("readObjectVariables unwraps array, { variables }, and McpResponse.Ok payloads", async () => {
    const fsProvider = new GxFileSystemProvider();
    const expected = [{ name: "OrderSDT", type: "OrderSDT" }];

    (fsProvider as any).readMcpResource = async () => expected;
    assert.deepStrictEqual(await fsProvider.readObjectVariables("MyProc"), expected);

    (fsProvider as any).readMcpResource = async () => ({
      variables: expected,
      source: "&OrderSDT : OrderSDT",
    });
    assert.deepStrictEqual(await fsProvider.readObjectVariables("MyProc"), expected);

    (fsProvider as any).readMcpResource = async () => ({
      status: "ok",
      code: "VariablesRead",
      result: {
        variables: expected,
        source: "&OrderSDT : OrderSDT",
      },
    });
    assert.deepStrictEqual(await fsProvider.readObjectVariables("MyProc"), expected);

    (fsProvider as any).readMcpResource = async () => ({
      status: "error",
      error: "VariablesPartNotFound",
    });
    assert.deepStrictEqual(await fsProvider.readObjectVariables("MyProc"), []);
  });

  test("ExternalObject is in VALID_TYPES and round-trips through GxUriParser and GxPartMapper", () => {
    assert.ok(VALID_TYPES.has("ExternalObject"));
    const uri = GxUriParser.toEditorUri("ExternalObject", "PaymentGateway");
    assert.strictEqual(uri.toString(), "gxkb18:/ExternalObject/PaymentGateway.gx");

    const parsed = GxUriParser.parse(uri);
    assert.ok(parsed);
    assert.strictEqual(parsed!.type, "ExternalObject");
    assert.strictEqual(parsed!.name, "PaymentGateway");

    assert.strictEqual(
      GxPartMapper.getObjectTarget(uri.path),
      "ExternalObject:PaymentGateway",
    );
  });

  test("ProviderManager.register registers GxTypeDefinitionProvider for genexus documents", () => {
    const originalRegister = vscode.languages.registerTypeDefinitionProvider;
    const registered: Array<{ selector: vscode.DocumentSelector; provider: vscode.TypeDefinitionProvider }> = [];
    const subscriptions: vscode.Disposable[] = [];

    (vscode.languages as any).registerTypeDefinitionProvider = (
      selector: vscode.DocumentSelector,
      provider: vscode.TypeDefinitionProvider,
    ) => {
      registered.push({ selector, provider });
      return { dispose: () => {} };
    };

    try {
      const fakeContext = { subscriptions } as unknown as vscode.ExtensionContext;
      const fsProvider = new GxFileSystemProvider();
      const manager = new ProviderManager(fakeContext, fsProvider);
      manager.register();

      assert.strictEqual(registered.length, 1);
      assert.strictEqual(registered[0].selector, "genexus");
      assert.strictEqual(registered[0].provider, manager.typeDefinitionProvider);
      assert.ok(manager.typeDefinitionProvider instanceof GxTypeDefinitionProvider);
    } finally {
      (vscode.languages as any).registerTypeDefinitionProvider = originalRegister;
      for (const sub of subscriptions) {
        try {
          sub.dispose();
        } catch {
          // ignore disposable cleanup in test harness
        }
      }
    }
  });
});
