import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  DEFAULT_SOURCE_SEARCH_MAX_RESULTS,
  DEFAULT_SOURCE_SEARCH_TIMEOUT_MS,
  GxFileSystemProvider,
  GxSourceSearchHit,
  GxSourceSearchResult,
  normalizeSourceSearchResult,
} from "../../gxFileSystem";
import {
  GxSourceSearchGroupItem,
  GxSourceSearchHitItem,
  GxSourceSearchLoadMoreItem,
  GxSourceSearchProvider,
  GxSourceSearchStatusItem,
  normalizeGxPartName,
} from "../../gxSourceSearchProvider";
import {
  COMMAND_INDEX_KB,
  COMMAND_SEARCH_KB_SOURCE_LOAD_MORE,
  COMMAND_SEARCH_KB_SOURCE_OPEN_HIT,
} from "../../constants";
import { createAbortError } from "../../utils/cancellation";
import { GxUriParser } from "../../utils/GxUriParser";
import { GxMcpToolError } from "../../utils/McpErrorFormatter";

suite("KB Source Search (genexus_search_source)", () => {
  test("GxFileSystemProvider.searchSource forwards all arguments and normalizes canonical envelopes", async () => {
    const provider = new GxFileSystemProvider();
    const recordedCalls: Array<{
      name: string;
      args: any;
      timeout?: number;
      signal?: AbortSignal;
    }> = [];

    (provider as any).callMcpTool = async (
      name: string,
      args?: any,
      customTimeout?: number,
      signal?: AbortSignal,
    ) => {
      recordedCalls.push({ name, args, timeout: customTimeout, signal });
      return {
        status: "ok",
        code: "SourceSearchCompleted",
        result: {
          count: 2,
          truncated: false,
          partial: false,
          scannedObjects: 120,
          totalObjects: 120,
          indexStatus: "Ready",
          pagination: { hasMore: false },
          hits: [
            {
              objectName: "CalcInvoice",
              type: "Procedure",
              part: "source",
              lineNumber: 42,
              lineText: "  &Total = InvoiceAmount + Tax",
              contextBefore: ["For Each Invoice"],
              contextAfter: ["EndFor"],
            },
            {
              objectName: "InvoiceEntry",
              type: "Transaction",
              part: "rules",
              lineNumber: 7,
              lineText: "error('Invalid InvoiceAmount') if InvoiceAmount < 0;",
            },
          ],
        },
      };
    };

    const controller = new AbortController();
    const result = await provider.searchSource(
      {
        pattern: "InvoiceAmount",
        caseSensitive: true,
        includeComments: true,
        typeFilter: "Procedure",
        scope: ["source", "rules"],
        maxResults: 25,
        cursor: "cursor-page-2",
        timeoutMs: 15000,
      },
      undefined,
      controller.signal,
    );

    assert.strictEqual(recordedCalls.length, 1);
    assert.strictEqual(recordedCalls[0].name, "genexus_search_source");
    assert.deepStrictEqual(recordedCalls[0].args, {
      pattern: "InvoiceAmount",
      caseSensitive: true,
      includeComments: true,
      typeFilter: "Procedure",
      scope: ["source", "rules"],
      maxResults: 25,
      cursor: "cursor-page-2",
      timeoutMs: 15000,
    });
    assert.strictEqual(recordedCalls[0].timeout, 35000);
    assert.strictEqual(recordedCalls[0].signal, controller.signal);

    assert.strictEqual(result.status, "ok");
    assert.strictEqual(result.partial, false);
    assert.strictEqual(result.hasMore, false);
    assert.strictEqual(result.count, 2);
    assert.strictEqual(result.hits.length, 2);
    assert.strictEqual(result.hits[0].objectName, "CalcInvoice");
    assert.strictEqual(result.hits[0].lineNumber, 42);
    assert.strictEqual(result.hits[1].part, "rules");
  });

  test("GxFileSystemProvider.searchSource uses bounded defaults and aborts immediately when signal is aborted", async () => {
    const provider = new GxFileSystemProvider();
    let called = false;
    (provider as any).callMcpTool = async (_name: string, args?: any) => {
      called = true;
      return { status: "ok", result: { hits: [], args } };
    };

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => provider.searchSource({ pattern: "Customer" }, undefined, aborted.signal),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.strictEqual(called, false, "must not invoke gateway when signal is already aborted");

    let capturedArgs: any;
    (provider as any).callMcpTool = async (_name: string, args?: any) => {
      capturedArgs = args;
      return { status: "ok", result: { hits: [] } };
    };
    await provider.searchSource({ pattern: "Customer" });
    assert.strictEqual(capturedArgs.maxResults, DEFAULT_SOURCE_SEARCH_MAX_RESULTS);
    assert.strictEqual(capturedArgs.timeoutMs, DEFAULT_SOURCE_SEARCH_TIMEOUT_MS);
    assert.strictEqual(capturedArgs.caseSensitive, false);
    assert.strictEqual(capturedArgs.includeComments, false);
    assert.strictEqual("cursor" in capturedArgs, false);
    assert.strictEqual("scope" in capturedArgs, false);
    assert.strictEqual("typeFilter" in capturedArgs, false);
  });

  test("normalizeSourceSearchResult preserves status=partial, IndexCold/Reindexing, and throws on MCP errors", () => {
    const partial = normalizeSourceSearchResult({
      status: "partial",
      code: "Timeout",
      result: {
        complete: false,
        partial: true,
        truncated: true,
        incompleteReason: "timeout",
        scannedObjects: 400,
        totalObjects: 2000,
        nextCursor: "opaque-cursor-400",
        incompleteHint: "Resume with cursor=nextCursor.",
        hits: [
          {
            objectName: "LoadOrders",
            type: "DataProvider",
            part: "source",
            lineNumber: 12,
            lineText: "OrderId = CustomerId",
          },
        ],
      },
    });
    assert.strictEqual(partial.status, "partial");
    assert.strictEqual(partial.partial, true);
    assert.strictEqual(partial.hasMore, true);
    assert.strictEqual(partial.nextCursor, "opaque-cursor-400");
    assert.strictEqual(partial.scannedObjects, 400);
    assert.strictEqual(partial.totalObjects, 2000);
    assert.strictEqual(partial.incompleteReason, "timeout");
    assert.strictEqual(partial.hits.length, 1);

    const cold = normalizeSourceSearchResult({
      status: "ok",
      code: "IndexCold",
      result: {
        retryAfterMs: 5000,
        recoverable: true,
        hint: "Run index first.",
      },
    });
    assert.strictEqual(cold.code, "IndexCold");
    assert.strictEqual(cold.hint, "Run index first.");
    assert.strictEqual(cold.hits.length, 0);

    assert.throws(
      () =>
        normalizeSourceSearchResult({
          status: "error",
          error: { code: "PatternTimeout", message: "Regex timed out" },
        }),
      (err: unknown) => err instanceof GxMcpToolError,
    );
  });

  test("GxSourceSearchProvider groups hits by object and part with match counts and line previews", async () => {
    const provider = new GxSourceSearchProvider({
      beginInteractiveHydration: () => {},
      endInteractiveHydration: () => {},
      callMcpTool: async () => ({}),
      searchSource: async (): Promise<GxSourceSearchResult> => ({
        status: "ok",
        code: "SourceSearchCompleted",
        count: 3,
        partial: false,
        truncated: false,
        hasMore: false,
        hits: [
          {
            objectName: "CalcInvoice",
            type: "Procedure",
            part: "source",
            lineNumber: 10,
            lineText: "  &Amount = CustomerBalance",
          },
          {
            objectName: "CalcInvoice",
            type: "Procedure",
            part: "source",
            lineNumber: 24,
            lineText: "  CustomerBalance += &Delta",
          },
          {
            objectName: "CustomerPanel",
            type: "WebPanel",
            part: "events",
            lineNumber: 8,
            lineText: "  &Bal = CustomerBalance",
          },
        ],
      }),
    });

    await provider.search("CustomerBalance");

    const roots = provider.getChildren();
    assert.strictEqual(roots.length, 2, "expected 2 grouped object+part parent nodes");

    const firstGroup = roots[0] as GxSourceSearchGroupItem;
    assert.strictEqual(firstGroup.kind, "group");
    assert.strictEqual(firstGroup.label, "CalcInvoice (Source)");
    assert.strictEqual(firstGroup.description, "Procedure · 2 matches");
    assert.strictEqual(
      firstGroup.collapsibleState,
      vscode.TreeItemCollapsibleState.Expanded,
    );

    const firstHits = provider.getChildren(firstGroup) as GxSourceSearchHitItem[];
    assert.strictEqual(firstHits.length, 2);
    assert.strictEqual(firstHits[0].label, "10: &Amount = CustomerBalance");
    assert.strictEqual(firstHits[0].command?.command, COMMAND_SEARCH_KB_SOURCE_OPEN_HIT);
    assert.strictEqual(firstHits[1].label, "24: CustomerBalance += &Delta");

    const secondGroup = roots[1] as GxSourceSearchGroupItem;
    assert.strictEqual(secondGroup.label, "CustomerPanel (Events)");
    assert.strictEqual(secondGroup.description, "WebPanel · 1 match");
    provider.dispose();
  });

  test("GxSourceSearchProvider surfaces partial scan banner and appends nextCursor page on Load More Results", async () => {
    const calls: Array<{ cursor?: string }> = [];
    const provider = new GxSourceSearchProvider({
      beginInteractiveHydration: () => {},
      endInteractiveHydration: () => {},
      callMcpTool: async () => ({}),
      searchSource: async (opts): Promise<GxSourceSearchResult> => {
        calls.push({ cursor: opts.cursor });
        if (!opts.cursor) {
          return {
            status: "partial",
            code: "Timeout",
            count: 1,
            partial: true,
            truncated: true,
            hasMore: true,
            nextCursor: "cursor-page-2",
            scannedObjects: 500,
            totalObjects: 1500,
            incompleteReason: "timeout",
            incompleteHint: "Resume with nextCursor.",
            hits: [
              {
                objectName: "ProcA",
                type: "Procedure",
                part: "source",
                lineNumber: 5,
                lineText: "Call(ProcTarget)",
              },
            ],
          };
        }
        return {
          status: "ok",
          code: "SourceSearchCompleted",
          count: 2,
          partial: false,
          truncated: false,
          hasMore: false,
          scannedObjects: 1500,
          totalObjects: 1500,
          hits: [
            // Duplicate of page 1 hit should be deduplicated
            {
              objectName: "ProcA",
              type: "Procedure",
              part: "source",
              lineNumber: 5,
              lineText: "Call(ProcTarget)",
            },
            {
              objectName: "ProcB",
              type: "Procedure",
              part: "rules",
              lineNumber: 3,
              lineText: "parm(in:&Id);",
            },
          ],
        };
      },
    });

    await provider.search("ProcTarget");
    assert.strictEqual(provider.status, "partial");

    const partialRoots = provider.getChildren();
    assert.strictEqual(partialRoots.length, 3, "expected partial banner, 1 group, and Load More node");
    const banner = partialRoots[0] as GxSourceSearchStatusItem;
    assert.strictEqual(banner.kind, "status");
    assert.ok(String(banner.label).includes("Partial scan"));
    assert.ok(String(banner.description).includes("500 of 1500"));

    const loadMoreNode = partialRoots[2] as GxSourceSearchLoadMoreItem;
    assert.strictEqual(loadMoreNode.kind, "loadMore");
    assert.strictEqual(loadMoreNode.nextCursor, "cursor-page-2");
    assert.strictEqual(loadMoreNode.command?.command, COMMAND_SEARCH_KB_SOURCE_LOAD_MORE);

    await provider.loadMore();
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].cursor, "cursor-page-2");
    assert.strictEqual(provider.status, "completed");
    assert.strictEqual(provider.hits.length, 2, "duplicate hit across pages must be deduplicated");
    assert.strictEqual(provider.groups.length, 2);
    assert.strictEqual(provider.nextCursor, undefined);
    provider.dispose();
  });

  test("GxSourceSearchProvider surfaces IndexCold and Reindexing states instead of silently showing zero results", async () => {
    let response: GxSourceSearchResult = {
      status: "ok",
      code: "IndexCold",
      count: 0,
      partial: false,
      truncated: false,
      hasMore: false,
      hint: "Run Index KB first.",
      hits: [],
    };

    const provider = new GxSourceSearchProvider({
      beginInteractiveHydration: () => {},
      endInteractiveHydration: () => {},
      callMcpTool: async () => ({}),
      searchSource: async () => response,
    });

    await provider.search("OrderTotal");
    assert.strictEqual(provider.status, "indexCold");
    const coldRoots = provider.getChildren();
    assert.strictEqual(coldRoots.length, 1);
    const coldNode = coldRoots[0] as GxSourceSearchStatusItem;
    assert.strictEqual(coldNode.kind, "status");
    assert.ok(String(coldNode.label).toLowerCase().includes("cold"));
    assert.strictEqual(coldNode.command?.command, COMMAND_INDEX_KB);

    response = {
      ...response,
      status: "partial",
      code: undefined,
      partial: true,
      hasMore: true,
      nextCursor: "before-reindexing",
    };
    await provider.search("OrderTotal");
    assert.strictEqual(provider.nextCursor, "before-reindexing");

    response = {
      status: "ok",
      code: "Reindexing",
      count: 0,
      partial: false,
      truncated: false,
      hasMore: false,
      progress: 64,
      hint: "Wait for indexing to finish.",
      hits: [],
    };
    await provider.loadMore();
    assert.strictEqual(provider.status, "reindexing");
    assert.strictEqual(provider.nextCursor, undefined);
    const reindexRoots = provider.getChildren();
    assert.strictEqual(reindexRoots.length, 1);
    const reindexNode = reindexRoots[0] as GxSourceSearchStatusItem;
    assert.ok(String(reindexNode.label).includes("64%"));
    assert.ok(String(reindexNode.label).toLowerCase().includes("reindexing"));
    provider.dispose();
  });

  test("Starting a new search aborts the previous in-flight search and discards stale hits", async () => {
    const signals: AbortSignal[] = [];
    let resolveFirst!: (value: GxSourceSearchResult) => void;

    const provider = new GxSourceSearchProvider({
      beginInteractiveHydration: () => {},
      endInteractiveHydration: () => {},
      callMcpTool: async () => ({}),
      searchSource: async (opts, _timeout, signal): Promise<GxSourceSearchResult> => {
        if (signal) {
          signals.push(signal);
        }
        if (opts.pattern === "firstQuery") {
          return new Promise<GxSourceSearchResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return {
          status: "ok",
          code: "SourceSearchCompleted",
          count: 1,
          partial: false,
          truncated: false,
          hasMore: false,
          hits: [
            {
              objectName: "FreshProc",
              type: "Procedure",
              part: "source",
              lineNumber: 3,
              lineText: "secondQuery()",
            },
          ],
        };
      },
    });

    const firstPromise = provider.search("firstQuery");
    assert.strictEqual(signals.length, 1);
    assert.strictEqual(signals[0].aborted, false);

    const secondPromise = provider.search("secondQuery");
    assert.strictEqual(signals[0].aborted, true, "starting a new search must abort the previous request");

    await secondPromise;
    // Resolve the stale first request late and verify it does not overwrite or append hits.
    resolveFirst({
      status: "ok",
      code: "SourceSearchCompleted",
      count: 1,
      partial: false,
      truncated: false,
      hasMore: false,
      hits: [
        {
          objectName: "StaleProc",
          type: "Procedure",
          part: "source",
          lineNumber: 99,
          lineText: "firstQuery()",
        },
      ],
    });
    await firstPromise;

    assert.strictEqual(provider.query, "secondQuery");
    assert.strictEqual(provider.hits.length, 1);
    assert.strictEqual(provider.hits[0].objectName, "FreshProc");
    provider.dispose();
  });

  test("Filter controls (caseSensitive, scope, typeFilter) re-run active search with updated criteria", async () => {
    const seenOpts: Array<{
      pattern: string;
      caseSensitive?: boolean;
      scope?: readonly string[];
      typeFilter?: string;
    }> = [];

    const provider = new GxSourceSearchProvider({
      beginInteractiveHydration: () => {},
      endInteractiveHydration: () => {},
      callMcpTool: async () => ({}),
      searchSource: async (opts): Promise<GxSourceSearchResult> => {
        seenOpts.push({
          pattern: opts.pattern,
          caseSensitive: opts.caseSensitive,
          scope: opts.scope,
          typeFilter: opts.typeFilter,
        });
        return {
          status: "ok",
          count: 0,
          partial: false,
          truncated: false,
          hasMore: false,
          hits: [],
        };
      },
    });

    await provider.search("CustomerName");
    await provider.toggleCaseSensitive();
    await provider.setScope(["rules", "events"]);
    await provider.setTypeFilter("WebPanel");

    assert.strictEqual(seenOpts.length, 4);
    assert.strictEqual(seenOpts[0].caseSensitive, false);
    assert.strictEqual(seenOpts[1].caseSensitive, true);
    assert.deepStrictEqual(seenOpts[2].scope, ["rules", "events"]);
    assert.strictEqual(seenOpts[3].typeFilter, "WebPanel");
    provider.dispose();
  });

  test("openHit hydrates an unopened placeholder mirror file before opening and reveals the exact lineNumber", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gx-source-search-test-"));
    const mirrorFile = path.join(tempDir, "UnopenedProc.prc.gx");
    fs.writeFileSync(
      mirrorFile,
      "// GXMCP_PLACEHOLDER: Procedure:UnopenedProc (Source)\n",
      "utf8",
    );

    const origToEditorUri = GxUriParser.toEditorUri;
    const origOpenTextDocument = vscode.workspace.openTextDocument;
    const origShowTextDocument = vscode.window.showTextDocument;

    const events: string[] = [];
    let revealedLine = -1;
    let selectionLine = -1;

    try {
      (GxUriParser as any).toEditorUri = (type: string, name: string, part?: string) => {
        events.push(`toEditorUri:${type}:${name}:${part}`);
        return vscode.Uri.file(mirrorFile);
      };

      const expectedMirrorFsPath = vscode.Uri.file(mirrorFile).fsPath.toLowerCase();
      let hydratedOnDisk = false;
      const fakeShadowService = {
        isPlaceholder: (fsPath: string) =>
          fsPath.toLowerCase() === expectedMirrorFsPath && !hydratedOnDisk,
        hydrateOpenedFile: async (uri: vscode.Uri) => {
          events.push(`hydrate:${path.basename(uri.fsPath)}`);
          const realLines = Array.from({ length: 30 }, (_, idx) => `// line ${idx + 1}`);
          realLines[14] = "  &Result = TargetValue";
          fs.writeFileSync(uri.fsPath, realLines.join("\n"), "utf8");
          hydratedOnDisk = true;
          return true;
        },
      };

      (vscode.workspace as any).openTextDocument = async (uri: vscode.Uri) => {
        events.push(`openTextDocument:${path.basename(uri.fsPath)}`);
        const text = fs.readFileSync(uri.fsPath, "utf8");
        const lines = text.split("\n");
        return {
          uri,
          isDirty: false,
          lineCount: lines.length,
          getText: () => text,
        } as unknown as vscode.TextDocument;
      };

      (vscode.window as any).showTextDocument = async (
        doc: vscode.TextDocument,
        options?: vscode.TextDocumentShowOptions,
      ) => {
        events.push(`showTextDocument:lines=${doc.lineCount}`);
        selectionLine = options?.selection?.start.line ?? -1;
        return {
          document: doc,
          revealRange: (range: vscode.Range) => {
            revealedLine = range.start.line;
          },
        } as unknown as vscode.TextEditor;
      };

      const provider = new GxSourceSearchProvider(
        {
          beginInteractiveHydration: () => events.push("beginHydration"),
          endInteractiveHydration: () => events.push("endHydration"),
          callMcpTool: async () => ({}),
          searchSource: async () => ({
            status: "ok",
            count: 0,
            partial: false,
            truncated: false,
            hasMore: false,
            hits: [],
          }),
        },
        fakeShadowService,
      );

      // Searching itself must NEVER hydrate placeholder files.
      await provider.search("TargetValue");
      assert.strictEqual(hydratedOnDisk, false, "search must not hydrate mirror files");

      const hit: GxSourceSearchHit = {
        objectName: "UnopenedProc",
        type: "Procedure",
        part: "source",
        lineNumber: 15,
        lineText: "  &Result = TargetValue",
      };
      await provider.openHit(hit);

      assert.strictEqual(hydratedOnDisk, true, "openHit must hydrate placeholder file");
      assert.deepStrictEqual(events, [
        "toEditorUri:Procedure:UnopenedProc:Source",
        "beginHydration",
        "hydrate:UnopenedProc.prc.gx",
        "endHydration",
        "openTextDocument:UnopenedProc.prc.gx",
        "showTextDocument:lines=30",
      ]);
      assert.strictEqual(selectionLine, 14, "expected 0-based selection line 14 for 1-based lineNumber 15");
      assert.strictEqual(revealedLine, 14, "expected revealed line 14 for 1-based lineNumber 15");
      provider.dispose();
    } finally {
      (GxUriParser as any).toEditorUri = origToEditorUri;
      (vscode.workspace as any).openTextDocument = origOpenTextDocument;
      (vscode.window as any).showTextDocument = origShowTextDocument;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("cancelSearch aborts an active request cleanly and sets cancelled status", async () => {
    let aborted = false;
    const provider = new GxSourceSearchProvider({
      beginInteractiveHydration: () => {},
      endInteractiveHydration: () => {},
      callMcpTool: async () => ({}),
      searchSource: async (_opts, _timeout, signal) =>
        new Promise<GxSourceSearchResult>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(createAbortError("cancelled"));
          });
        }),
    });

    const pending = provider.search("SlowPattern");
    assert.strictEqual(provider.isRunning, true);
    provider.cancelSearch();
    await pending;

    assert.strictEqual(aborted, true);
    assert.strictEqual(provider.isRunning, false);
    assert.strictEqual(provider.status, "cancelled");
    provider.dispose();
  });

  test("normalizeGxPartName normalizes worker part names to canonical GeneXus part names", () => {
    assert.strictEqual(normalizeGxPartName("source"), "Source");
    assert.strictEqual(normalizeGxPartName("rules"), "Rules");
    assert.strictEqual(normalizeGxPartName("conditions"), "Conditions");
    assert.strictEqual(normalizeGxPartName("events"), "Events");
    assert.strictEqual(normalizeGxPartName("webForm"), "WebForm");
    assert.strictEqual(normalizeGxPartName("webform"), "WebForm");
    assert.strictEqual(normalizeGxPartName("layout"), "Layout");
    assert.strictEqual(normalizeGxPartName(""), "Source");
  });
});
