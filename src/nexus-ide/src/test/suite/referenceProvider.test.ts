import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { GxReferenceProvider } from "../../referenceProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxUriParser } from "../../utils/GxUriParser";
import { Logger } from "../../utils/Logger";
import {
  ACTION_OPEN_OUTPUT_LOG,
  ACTION_REBUILD_KB_INDEX,
  NavigationErrorNotifier,
} from "../../utils/NavigationErrorNotifier";

const NO_TOKEN = {} as vscode.CancellationToken;
const NO_CONTEXT = {} as vscode.ReferenceContext;

let openDocCounter = 0;

// GxReferenceProvider requires GxUriParser.isGeneXusUri(document.uri) to be true, which
// only recognizes 'file' scheme docs living under the configured shadow root (or the
// virtual gxkb18 scheme). A plain openTextDocument({content}) is 'untitled' scheme and
// would be rejected before any provider logic runs, so tests open a real file under a
// configured shadow root instead.
async function openDoc(content: string): Promise<vscode.TextDocument> {
  const shadowRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-reference-doc-"));
  GxUriParser.configureShadowRoot(shadowRoot);
  const filePath = path.join(shadowRoot, `Doc${openDocCounter++}.gx`);
  fs.writeFileSync(filePath, content);
  return vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
}

suite("GxReferenceProvider - real reference locations", () => {
  test("emits a real Range for each occurrence found in the deep-scanned objects' source", async () => {
    const doc = await openDoc("&x = AttributeBlue");
    const fsProvider = new GxFileSystemProvider();

    (fsProvider as any).queryObjects = async () => ({
      results: [
        { type: "Transaction", name: "Customer" },
        { type: "WebPanel", name: "CustomerList" },
      ],
    });

    const sources: Record<string, string> = {
      "Transaction:Customer": ["Att1", "AttributeBlue = 1", "&x = AttributeBlue"].join("\n"),
      "WebPanel:CustomerList": ["// no reference here", "&y = 2"].join("\n"),
    };
    (fsProvider as any).callMcpTool = async (_name: string, args: any) => ({
      results: (args.targets as string[]).map((target) => ({
        object: target,
        source: sources[target] ?? "",
      })),
    });

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("AttributeBlue");
    const position = new vscode.Position(0, wordStart + 1);

    const locations = await provider.provideReferences(doc, position, NO_CONTEXT, NO_TOKEN);

    const customerLocations = locations.filter((l) => l.uri.toString().includes("Customer.gx") && !l.uri.toString().includes("CustomerList"));
    assert.strictEqual(customerLocations.length, 2, "expected 2 real occurrences in the Customer transaction source");
    assert.strictEqual(customerLocations[0].range.start.line, 1);
    assert.strictEqual(customerLocations[1].range.start.line, 2);
    assert.ok(
      !customerLocations.some((l) => l.range.start.line === 0 && l.range.start.character === 0 && l.range.end.line === 0 && l.range.end.character === 0),
      "expected real ranges, not the old (0,0)-(0,0) placeholder",
    );

    const customerListLocations = locations.filter((l) => l.uri.toString().includes("CustomerList"));
    assert.strictEqual(
      customerListLocations.length,
      1,
      "object with no textual match falls back to a single object-level location",
    );
    assert.strictEqual(customerListLocations[0].range.start.line, 0);
    assert.strictEqual(customerListLocations[0].range.start.character, 0);
  });

  test("falls back to the object-level (0,0) location when source fetch fails for one object", async () => {
    const doc = await openDoc("&x = AttributeBlue");
    const fsProvider = new GxFileSystemProvider();

    (fsProvider as any).queryObjects = async () => ({
      results: [{ type: "Transaction", name: "Broken" }],
    });
    (fsProvider as any).callMcpTool = async () => {
      throw new Error("gateway unreachable");
    };

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("AttributeBlue");
    const position = new vscode.Position(0, wordStart + 1);

    const locations = await provider.provideReferences(doc, position, NO_CONTEXT, NO_TOKEN);

    assert.strictEqual(locations.length, 1, "the object must not be lost when its source can't be fetched");
    assert.strictEqual(locations[0].range.start.line, 0);
    assert.strictEqual(locations[0].range.start.character, 0);
  });

  test("caps deep-scanning at the first 50 objects and still returns an object-level location for the rest", async () => {
    const doc = await openDoc("&x = AttributeBlue");
    const fsProvider = new GxFileSystemProvider();

    const totalObjects = 55;
    const results = Array.from({ length: totalObjects }, (_, i) => ({
      type: "Transaction",
      name: `Obj${i}`,
    }));
    (fsProvider as any).queryObjects = async () => ({ results });

    let scannedCount = 0;
    (fsProvider as any).callMcpTool = async (_name: string, args: any) => {
      const targets: string[] = args.targets;
      scannedCount += targets.length;
      return {
        results: targets.map((target) => ({
          object: target,
          source: "AttributeBlue",
        })),
      };
    };

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("AttributeBlue");
    const position = new vscode.Position(0, wordStart + 1);

    const locations = await provider.provideReferences(doc, position, NO_CONTEXT, NO_TOKEN);

    assert.strictEqual(scannedCount, 50, "expected only the first 50 objects to be deep-scanned");
    assert.strictEqual(locations.length, totalObjects, "no object should be dropped: 50 real + 5 object-level fallback");
  });

  test("supports within-object variable references by scanning the open document instead of an unconditional skip", async () => {
    const doc = await openDoc(["&Total = 0", "&Total = &Total + 1", "&Other = 2"].join("\n"));
    const fsProvider = new GxFileSystemProvider();

    let queryObjectsCalled = false;
    (fsProvider as any).queryObjects = async () => {
      queryObjectsCalled = true;
      return { results: [] };
    };

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const locations = await provider.provideReferences(doc, position, NO_CONTEXT, NO_TOKEN);

    assert.strictEqual(queryObjectsCalled, false, "variable references must not go through the KB-wide usedby: query");
    assert.strictEqual(locations.length, 3, "expected all 3 occurrences of &Total in the open document");
    assert.ok(locations.every((l) => l.uri.toString() === doc.uri.toString()));
  });

  test("includeDeclaration: true returns all occurrences of a variable", async () => {
    const doc = await openDoc(["&Total = 0", "&Total = &Total + 1", "&Other = 2"].join("\n"));
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).queryObjects = async () => ({ results: [] });

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const locations = await provider.provideReferences(
      doc, position, { includeDeclaration: true } as vscode.ReferenceContext, NO_TOKEN,
    );

    assert.strictEqual(locations.length, 3);
  });

  test("includeDeclaration: false drops the first (declaration) occurrence of a variable", async () => {
    const doc = await openDoc(["&Total = 0", "&Total = &Total + 1", "&Other = 2"].join("\n"));
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).queryObjects = async () => ({ results: [] });

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("Total");
    const position = new vscode.Position(0, wordStart + 1);

    const locations = await provider.provideReferences(
      doc, position, { includeDeclaration: false } as vscode.ReferenceContext, NO_TOKEN,
    );

    assert.strictEqual(locations.length, 2, "expected the first occurrence (the declaration) dropped");
  });

  test("includeDeclaration: false on a variable with zero occurrences returns [] (no negative slice)", async () => {
    const doc = await openDoc("&Unrelated = 1");
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).queryObjects = async () => ({ results: [] });

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("Unrelated");
    const position = new vscode.Position(0, wordStart + 1);

    const locationsInclude = await provider.provideReferences(
      doc, position, { includeDeclaration: true } as vscode.ReferenceContext, NO_TOKEN,
    );
    const locationsExclude = await provider.provideReferences(
      doc, position, { includeDeclaration: false } as vscode.ReferenceContext, NO_TOKEN,
    );

    assert.strictEqual(locationsInclude.length, 1);
    assert.strictEqual(locationsExclude.length, 0);
  });

  test("batches 50 referencing objects into 5 genexus_read calls (<= 10 targets each) instead of 50 serial calls", async () => {
    const doc = await openDoc("&x = AttributeBlue");
    const fsProvider = new GxFileSystemProvider();

    const totalObjects = 50;
    const objects = Array.from({ length: totalObjects }, (_, i) => ({
      type: "Procedure",
      name: `Proc${String(i).padStart(2, "0")}`,
    }));

    let queryCalls = 0;
    (fsProvider as any).queryObjects = async () => {
      queryCalls++;
      return { results: objects };
    };

    const readCalls: { tool: string; args: any; timeout?: number; signal?: AbortSignal }[] = [];
    (fsProvider as any).callMcpTool = async (
      tool: string,
      args: any,
      timeout?: number,
      signal?: AbortSignal,
    ) => {
      readCalls.push({ tool, args, timeout, signal });
      assert.strictEqual(tool, "genexus_read");
      assert.strictEqual(args.part, "Source");
      assert.strictEqual(
        args.name,
        undefined,
        "serial single-object genexus_read calls (args.name) must not be used",
      );
      assert.ok(Array.isArray(args.targets), "expected batched targets[] array");
      assert.ok(
        args.targets.length > 0 && args.targets.length <= 10,
        `expected chunk size between 1 and 10, got ${args.targets.length}`,
      );
      assert.ok(signal instanceof AbortSignal, "expected an AbortSignal to be passed to callMcpTool");

      return {
        results: (args.targets as string[]).map((target) => ({
          object: target,
          source: `// header\n&v = AttributeBlue // in ${target}`,
        })),
      };
    };

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("AttributeBlue");
    const position = new vscode.Position(0, wordStart + 1);

    const locations = await provider.provideReferences(doc, position, NO_CONTEXT, NO_TOKEN);

    const serialBaselineReads = totalObjects;
    const batchedReads = readCalls.length;
    assert.strictEqual(queryCalls, 1, "expected exactly 1 queryObjects call");
    assert.strictEqual(
      batchedReads,
      5,
      `expected 5 batched genexus_read calls (down from ${serialBaselineReads} serial reads), got ${batchedReads}`,
    );
    assert.ok(batchedReads < serialBaselineReads, "batched reads must strictly beat serial baseline");
    assert.strictEqual(locations.length, totalObjects);

    // Verify deterministic toScan order and exact line/column range on every object.
    locations.forEach((loc, i) => {
      const expectedName = `Proc${String(i).padStart(2, "0")}`;
      assert.ok(
        loc.uri.toString().includes(expectedName),
        `expected location ${i} to belong to ${expectedName}, got ${loc.uri.toString()}`,
      );
      assert.strictEqual(loc.range.start.line, 1);
      assert.strictEqual(loc.range.start.character, 5);
      assert.strictEqual(loc.range.end.character, 5 + "AttributeBlue".length);
    });
  });

  test("handles base64 payloads, per-item errors, non-string source, truncated results, and zero matches in deterministic order", async () => {
    const doc = await openDoc("&x = AttributeBlue");
    const fsProvider = new GxFileSystemProvider();

    (fsProvider as any).queryObjects = async () => ({
      results: [
        { type: "Procedure", name: "PlainHit" },
        { type: "Procedure", name: "Base64Hit" },
        { type: "Procedure", name: "ItemError" },
        { type: "Procedure", name: "MissingSource" },
        { type: "Procedure", name: "TruncatedOut" },
        { type: "Procedure", name: "NoMatch" },
      ],
    });

    (fsProvider as any).callMcpTool = async (_tool: string, args: any) => {
      assert.deepStrictEqual(args.targets, [
        "Procedure:PlainHit",
        "Procedure:Base64Hit",
        "Procedure:ItemError",
        "Procedure:MissingSource",
        "Procedure:TruncatedOut",
        "Procedure:NoMatch",
      ]);

      // Deliberately return results out of order and omit Procedure:TruncatedOut.
      return {
        results: [
          { object: "Procedure:NoMatch", source: "// nothing here" },
          { object: "Procedure:ItemError", error: "Object locked", source: "AttributeBlue" },
          {
            object: "Procedure:Base64Hit",
            isBase64: true,
            source: Buffer.from("line0\nline1\n&b = AttributeBlue", "utf8").toString("base64"),
          },
          { object: "Procedure:MissingSource", source: null },
          { object: "Procedure:PlainHit", source: "&a = AttributeBlue" },
        ],
      };
    };

    const provider = new GxReferenceProvider(fsProvider);
    const wordStart = doc.getText().indexOf("AttributeBlue");
    const position = new vscode.Position(0, wordStart + 1);

    const locations = await provider.provideReferences(doc, position, NO_CONTEXT, NO_TOKEN);

    assert.strictEqual(locations.length, 6, "all 6 referencing objects must be preserved");
    assert.ok(locations[0].uri.toString().includes("PlainHit"));
    assert.strictEqual(locations[0].range.start.line, 0);
    assert.strictEqual(locations[0].range.start.character, 5);

    assert.ok(locations[1].uri.toString().includes("Base64Hit"));
    assert.strictEqual(locations[1].range.start.line, 2);
    assert.strictEqual(locations[1].range.start.character, 5);

    for (const [idx, name] of [
      [2, "ItemError"],
      [3, "MissingSource"],
      [4, "TruncatedOut"],
      [5, "NoMatch"],
    ] as const) {
      assert.ok(
        locations[idx].uri.toString().includes(name),
        `expected fallback location at index ${idx} for ${name}`,
      );
      assert.strictEqual(locations[idx].range.start.line, 0);
      assert.strictEqual(locations[idx].range.start.character, 0);
      assert.strictEqual(locations[idx].range.end.line, 0);
      assert.strictEqual(locations[idx].range.end.character, 0);
    }
  });

  test("returns [] immediately when token is already cancelled before queryObjects", async () => {
    const doc = await openDoc("&x = AttributeBlue");
    const fsProvider = new GxFileSystemProvider();

    let queryCalled = false;
    let readCalled = false;
    (fsProvider as any).queryObjects = async () => {
      queryCalled = true;
      return { results: [{ type: "Procedure", name: "ProcA" }] };
    };
    (fsProvider as any).callMcpTool = async () => {
      readCalled = true;
      return { results: [] };
    };

    const tokenSource = new vscode.CancellationTokenSource();
    tokenSource.cancel();
    try {
      const provider = new GxReferenceProvider(fsProvider);
      const wordStart = doc.getText().indexOf("AttributeBlue");
      const position = new vscode.Position(0, wordStart + 1);

      const locations = await provider.provideReferences(
        doc,
        position,
        NO_CONTEXT,
        tokenSource.token,
      );

      assert.deepStrictEqual(locations, []);
      assert.strictEqual(queryCalled, false, "must not call queryObjects when already cancelled");
      assert.strictEqual(readCalled, false, "must not call genexus_read when already cancelled");
    } finally {
      tokenSource.dispose();
    }
  });

  test("skips all genexus_read calls when cancelled during queryObjects", async () => {
    const doc = await openDoc("&x = AttributeBlue");
    const fsProvider = new GxFileSystemProvider();
    const tokenSource = new vscode.CancellationTokenSource();

    let readCalled = false;
    (fsProvider as any).queryObjects = async () => {
      tokenSource.cancel();
      return { results: [{ type: "Procedure", name: "ProcA" }] };
    };
    (fsProvider as any).callMcpTool = async () => {
      readCalled = true;
      return { results: [] };
    };

    try {
      const provider = new GxReferenceProvider(fsProvider);
      const wordStart = doc.getText().indexOf("AttributeBlue");
      const position = new vscode.Position(0, wordStart + 1);

      const locations = await provider.provideReferences(
        doc,
        position,
        NO_CONTEXT,
        tokenSource.token,
      );

      assert.deepStrictEqual(locations, []);
      assert.strictEqual(readCalled, false, "must not start batch reads after cancellation during queryObjects");
    } finally {
      tokenSource.dispose();
    }
  });

  test("aborts the active genexus_read AbortSignal and skips remaining chunks on mid-scan cancellation without error logs", async () => {
    const doc = await openDoc("&x = AttributeBlue");
    const fsProvider = new GxFileSystemProvider();

    const objects = Array.from({ length: 30 }, (_, i) => ({
      type: "Procedure",
      name: `Proc${i}`,
    }));
    (fsProvider as any).queryObjects = async () => ({ results: objects });

    const tokenSource = new vscode.CancellationTokenSource();
    let readCallCount = 0;
    let observedSignalAborted = false;

    const origWarn = Logger.warn;
    const origError = Logger.error;
    const loggedWarnings: string[] = [];
    const loggedErrors: string[] = [];
    (Logger as any).warn = (msg: string) => loggedWarnings.push(msg);
    (Logger as any).error = (msg: string) => loggedErrors.push(msg);

    (fsProvider as any).callMcpTool = async (
      _tool: string,
      _args: any,
      _timeout?: number,
      signal?: AbortSignal,
    ) => {
      readCallCount++;
      assert.ok(signal, "expected AbortSignal on genexus_read call");
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            observedSignalAborted = true;
            const err = new Error("MCP request aborted.");
            err.name = "AbortError";
            (err as { code?: string }).code = "ABORT_ERR";
            reject(err);
          },
          { once: true },
        );
        // Simulate user cancelling Find All References while chunk 1 is in flight.
        tokenSource.cancel();
      });
    };

    try {
      const provider = new GxReferenceProvider(fsProvider);
      const wordStart = doc.getText().indexOf("AttributeBlue");
      const position = new vscode.Position(0, wordStart + 1);

      const locations = await provider.provideReferences(
        doc,
        position,
        NO_CONTEXT,
        tokenSource.token,
      );

      assert.deepStrictEqual(locations, [], "cancelled lookup must resolve to []");
      assert.strictEqual(observedSignalAborted, true, "active request AbortSignal must be aborted");
      assert.strictEqual(
        readCallCount,
        1,
        "must issue zero additional genexus_read chunks after cancellation",
      );
      assert.deepStrictEqual(loggedWarnings, [], "cancellation must not log warnings");
      assert.deepStrictEqual(loggedErrors, [], "cancellation must not log errors");
    } finally {
      (Logger as any).warn = origWarn;
      (Logger as any).error = origError;
      tokenSource.dispose();
    }
  });

  test("logs and notifies user when queryObjects throws, returns an MCP error payload, signals IndexNotReady, or omits results", async () => {
    const fsProvider = new GxFileSystemProvider();
    const shownWarnings: Array<{ message: string; actions: string[] }> = [];
    const loggedErrors: string[] = [];
    const loggedWarns: string[] = [];

    const notifier = new NavigationErrorNotifier(
      {
        showWarningMessage: (message, ...actions) => {
          shownWarnings.push({ message, actions });
          // Never resolves to confirm findReferencesByName does not block on toast interaction.
          return new Promise<string | undefined>(() => {});
        },
        logError: (msg) => loggedErrors.push(msg),
        logWarn: (msg) => loggedWarns.push(msg),
      },
      { cooldownMs: 0 },
    );

    const provider = new GxReferenceProvider(fsProvider, notifier);

    // 1. Non-abort exception
    (fsProvider as any).queryObjects = async () => {
      throw new Error("Gateway connection refused");
    };
    assert.deepStrictEqual(await provider.findReferencesByName("CustomerId", NO_TOKEN), []);

    // 2. MCP error payload
    (fsProvider as any).queryObjects = async () => ({
      status: "error",
      error: "Query worker unavailable",
    });
    assert.deepStrictEqual(await provider.findReferencesByName("CustomerId", NO_TOKEN), []);

    // 3. IndexNotReady payload
    (fsProvider as any).queryObjects = async () => ({
      status: "Indexing",
      code: "IndexNotReady",
      message: "KB search index is still warming up",
    });
    assert.deepStrictEqual(await provider.findReferencesByName("CustomerId", NO_TOKEN), []);

    // 4. Malformed response missing results array
    (fsProvider as any).queryObjects = async () => ({ status: "ok" });
    assert.deepStrictEqual(await provider.findReferencesByName("CustomerId", NO_TOKEN), []);

    assert.strictEqual(loggedErrors.length, 1);
    assert.strictEqual(loggedWarns.length, 3);
    assert.strictEqual(shownWarnings.length, 4);
    assert.ok(shownWarnings[0].message.includes("Gateway connection refused"));
    assert.deepStrictEqual(shownWarnings[0].actions, [ACTION_OPEN_OUTPUT_LOG]);
    assert.ok(shownWarnings[1].message.includes("Query worker unavailable"));
    assert.deepStrictEqual(shownWarnings[2].actions, [
      ACTION_OPEN_OUTPUT_LOG,
      ACTION_REBUILD_KB_INDEX,
    ]);
    assert.ok(shownWarnings[3].message.includes("'results'"));
  });

  test("stays silent with zero warnings and zero logs when queryObjects rejects with AbortError", async () => {
    const fsProvider = new GxFileSystemProvider();
    const shownWarnings: string[] = [];
    const loggedErrors: string[] = [];
    const loggedWarns: string[] = [];

    const notifier = new NavigationErrorNotifier({
      showWarningMessage: async (message) => {
        shownWarnings.push(message);
        return undefined;
      },
      logError: (msg) => loggedErrors.push(msg),
      logWarn: (msg) => loggedWarns.push(msg),
    });

    (fsProvider as any).queryObjects = async () => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    };

    const provider = new GxReferenceProvider(fsProvider, notifier);
    const locations = await provider.findReferencesByName("CustomerId", NO_TOKEN);

    assert.deepStrictEqual(locations, []);
    assert.deepStrictEqual(shownWarnings, []);
    assert.deepStrictEqual(loggedErrors, []);
    assert.deepStrictEqual(loggedWarns, []);
  });

  test("resolves local Sub and Do references from the shared subroutine index without calling queryObjects", async () => {
    const doc = await openDoc(
      [
        "Do 'ValidateOrder'", // 0
        "Do \"validateorder\"", // 1
        "// Do 'ValidateOrder'", // 2
        "&s = \"Do 'ValidateOrder'\"", // 3
        "Sub 'ValidateOrder'", // 4
        "    &ok = True", // 5
        "EndSub", // 6
      ].join("\n"),
    );
    const fsProvider = new GxFileSystemProvider();

    let queryObjectsCalled = false;
    (fsProvider as any).queryObjects = async () => {
      queryObjectsCalled = true;
      return { results: [] };
    };

    const provider = new GxReferenceProvider(fsProvider);

    // Cursor on `Sub 'ValidateOrder'` name with includeDeclaration: true
    const subPos = new vscode.Position(4, doc.lineAt(4).text.indexOf("ValidateOrder") + 2);
    const withDecl = await provider.provideReferences(
      doc,
      subPos,
      { includeDeclaration: true } as vscode.ReferenceContext,
      NO_TOKEN,
    );
    assert.strictEqual(queryObjectsCalled, false, "subroutine references must not invoke queryObjects");
    assert.deepStrictEqual(
      withDecl.map((l) => l.range.start.line),
      [0, 1, 4],
    );
    assert.ok(withDecl.every((l) => l.uri.toString() === doc.uri.toString()));

    // Cursor on `Sub 'ValidateOrder'` name with includeDeclaration: false
    const withoutDecl = await provider.provideReferences(
      doc,
      subPos,
      { includeDeclaration: false } as vscode.ReferenceContext,
      NO_TOKEN,
    );
    assert.strictEqual(queryObjectsCalled, false);
    assert.deepStrictEqual(
      withoutDecl.map((l) => l.range.start.line),
      [0, 1],
    );

    // Cursor on `Do "validateorder"` call site name
    const doPos = new vscode.Position(1, doc.lineAt(1).text.indexOf("validateorder") + 3);
    const fromCall = await provider.provideReferences(
      doc,
      doPos,
      { includeDeclaration: false } as vscode.ReferenceContext,
      NO_TOKEN,
    );
    assert.strictEqual(queryObjectsCalled, false);
    assert.deepStrictEqual(
      fromCall.map((l) => l.range.start.line),
      [0, 1],
    );
  });
});
