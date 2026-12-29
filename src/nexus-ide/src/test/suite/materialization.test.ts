import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  DEFAULT_TYPED_QUERY_CONCURRENCY,
  GxFileSystemProvider,
  runBoundedTypedQueries,
} from "../../gxFileSystem";
import {
  DEFAULT_MATERIALIZATION_CONCURRENCY,
  GxShadowService,
} from "../../gxShadowService";
import { GxUriParser } from "../../utils/GxUriParser";
import { GxMcpToolError } from "../../utils/McpErrorFormatter";
import { isAbortError } from "../../utils/cancellation";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  GxUriParser.configureShadowRoot(undefined);
  GxUriParser.clearMirrorIndex();
}

suite("Bulk full-KB catalog materialization & bounded fallback", () => {
  test("materializes nested duplicate folder names from paginated unfiltered listObjects in fewer calls than containers with identical index files", async () => {
    const bulkRoot = makeTempDir("nexus-ide-bulk-catalog-");
    const browseRoot = makeTempDir("nexus-ide-browse-baseline-");

    // Deliberately emit children before parents across multiple pages to prove
    // topological parent-before-child reconstruction works regardless of page order.
    const allObjects = [
      { name: "ProcB", type: "Procedure", parent: "Procs", parentPath: "ModuloB/Procs", path: "ModuloB/Procs/ProcB" },
      { name: "ProcA", type: "Procedure", parent: "Procs", parentPath: "ModuloA/Procs", path: "ModuloA/Procs/ProcA" },
      { name: "Procs", type: "Folder", parent: "ModuloB", parentPath: "ModuloB", path: "ModuloB/Procs" },
      { name: "Procs", type: "Folder", parent: "ModuloA", parentPath: "ModuloA", path: "ModuloA/Procs" },
      { name: "ModuloB", type: "Module", parent: "Root Module", parentPath: "", path: "ModuloB" },
      { name: "ModuloA", type: "Module", parent: "Root Module", parentPath: "", path: "ModuloA" },
    ];

    const listCalls: Array<{ limit?: number; offset?: number; parent?: string; parentPath?: string }> = [];
    const progressEvents: Array<{ currentParent: string; directoriesCreated: number; filesPrepared: number }> = [];

    const bulkProvider = new GxFileSystemProvider();
    (bulkProvider as any).callMcpTool = async (toolName: string, args: any) => {
      assert.strictEqual(toolName, "genexus_list_objects");
      listCalls.push({
        limit: args?.limit,
        offset: args?.offset,
        parent: args?.parent,
        parentPath: args?.parentPath,
      });
      assert.strictEqual(args?.parent, undefined, "unfiltered catalog sweep must omit parent");
      assert.strictEqual(args?.parentPath, undefined, "unfiltered catalog sweep must omit parentPath");

      // Paginate in slices of 3 so 6 objects require 2 MCP calls (< 4 containers + root = 5 calls).
      const offset = args?.offset ?? 0;
      const slice = allObjects.slice(offset, offset + 3);
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < allObjects.length;
      return {
        results: slice,
        count: slice.length,
        total: allObjects.length,
        offset,
        hasMore,
        ...(hasMore ? { nextOffset } : {}),
        pagination: {
          offset,
          limit: args?.limit ?? 500,
          returned: slice.length,
          total: allObjects.length,
          hasMore,
          nextOffset: hasMore ? nextOffset : null,
        },
      };
    };
    (bulkProvider as any).browseObjects = async () => {
      throw new Error("browseObjects must not be called when full-KB catalog succeeds");
    };

    const browseProvider = {
      browseObjects: async (parentPath: string) => {
        return allObjects.filter((entry) => entry.parentPath === parentPath);
      },
    } as unknown as GxFileSystemProvider;

    try {
      const bulkShadow = new GxShadowService("http://127.0.0.1:1", bulkRoot);
      await bulkShadow.materializeWorkspaceWithProgress(bulkProvider, (state) => {
        progressEvents.push({ ...state });
      });

      const browseShadow = new GxShadowService("http://127.0.0.1:1", browseRoot);
      await browseShadow.materializeWorkspaceWithProgress(browseProvider);

      // 4 containers (ModuloA, ModuloB, ModuloA/Procs, ModuloB/Procs) -> only 2 MCP calls
      assert.strictEqual(listCalls.length, 2);
      assert.ok(listCalls.length < 4, "catalog sweep must issue fewer MCP calls than total containers");

      assert.ok(fs.existsSync(path.join(bulkRoot, "ModuloA", "Procs", "ProcA.gx")));
      assert.ok(fs.existsSync(path.join(bulkRoot, "ModuloB", "Procs", "ProcB.gx")));

      const bulkIndexRaw = fs.readFileSync(path.join(bulkRoot, ".gx_index.json"), "utf8");
      const browseIndexRaw = fs.readFileSync(path.join(browseRoot, ".gx_index.json"), "utf8");
      assert.strictEqual(bulkIndexRaw, browseIndexRaw, ".gx_index.json must be byte-identical");
      assert.deepStrictEqual(JSON.parse(bulkIndexRaw), JSON.parse(browseIndexRaw));

      const bulkContainersRaw = fs.readFileSync(path.join(bulkRoot, ".gx_containers.json"), "utf8");
      const browseContainersRaw = fs.readFileSync(path.join(browseRoot, ".gx_containers.json"), "utf8");
      assert.strictEqual(bulkContainersRaw, browseContainersRaw, ".gx_containers.json must be byte-identical");
      assert.deepStrictEqual(JSON.parse(bulkContainersRaw), JSON.parse(browseContainersRaw));

      assert.ok(progressEvents.length > 0);
      assert.strictEqual(progressEvents[progressEvents.length - 1].currentParent, "Complete");
      assert.strictEqual(progressEvents[progressEvents.length - 1].directoriesCreated, 4);
      assert.strictEqual(progressEvents[progressEvents.length - 1].filesPrepared, 2);
    } finally {
      cleanupTempDir(bulkRoot);
      cleanupTempDir(browseRoot);
    }
  });

  test("falls back to browseObjects when unfiltered listObjects is unavailable, throws, or signals partial/IndexNotReady", async () => {
    const scenarios: Array<{
      name: string;
      makeProvider: (onBrowse: (parentPath: string) => void) => GxFileSystemProvider;
    }> = [
      {
        name: "missing listObjects",
        makeProvider: (onBrowse) =>
          ({
            browseObjects: async (parentPath: string) => {
              onBrowse(parentPath);
              return parentPath === ""
                ? [{ name: "RootProc", type: "Procedure", parent: "Root Module", parentPath: "", path: "RootProc" }]
                : [];
            },
          }) as unknown as GxFileSystemProvider,
      },
      {
        name: "throwing listObjects",
        makeProvider: (onBrowse) =>
          ({
            listObjects: async () => {
              throw new Error("unfiltered list unavailable");
            },
            browseObjects: async (parentPath: string) => {
              onBrowse(parentPath);
              return parentPath === ""
                ? [{ name: "RootProc", type: "Procedure", parent: "Root Module", parentPath: "", path: "RootProc" }]
                : [];
            },
          }) as unknown as GxFileSystemProvider,
      },
      {
        name: "IndexNotReady envelope",
        makeProvider: (onBrowse) => {
          const provider = new GxFileSystemProvider();
          (provider as any).callMcpTool = async () => ({
            status: "Indexing",
            code: "IndexNotReady",
            retryAfterMs: 1000,
          });
          (provider as any).browseObjects = async (parentPath: string) => {
            onBrowse(parentPath);
            return parentPath === ""
              ? [{ name: "RootProc", type: "Procedure", parent: "Root Module", parentPath: "", path: "RootProc" }]
              : [];
          };
          return provider;
        },
      },
      {
        name: "partial / totalIsPartial envelope",
        makeProvider: (onBrowse) => {
          const provider = new GxFileSystemProvider();
          (provider as any).callMcpTool = async () => ({
            results: [{ name: "PartialProc", type: "Procedure", parent: "Root Module", parentPath: "", path: "PartialProc" }],
            partial: true,
            totalIsPartial: true,
            hasMore: true,
            indexStatus: "UltraLiteReady",
          });
          (provider as any).browseObjects = async (parentPath: string) => {
            onBrowse(parentPath);
            return parentPath === ""
              ? [{ name: "RootProc", type: "Procedure", parent: "Root Module", parentPath: "", path: "RootProc" }]
              : [];
          };
          return provider;
        },
      },
    ];

    for (const scenario of scenarios) {
      const tempRoot = makeTempDir("nexus-ide-fallback-");
      const browseCalls: string[] = [];
      try {
        const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);
        await shadowService.materializeWorkspaceWithProgress(
          scenario.makeProvider((parentPath) => browseCalls.push(parentPath)),
        );
        assert.deepStrictEqual(browseCalls, [""], `expected browseObjects fallback for ${scenario.name}`);
        assert.ok(fs.existsSync(path.join(tempRoot, "RootProc.gx")), `expected RootProc.gx for ${scenario.name}`);
        assert.ok(fs.existsSync(path.join(tempRoot, ".gx_index.json")), `expected .gx_index.json for ${scenario.name}`);
      } finally {
        cleanupTempDir(tempRoot);
      }
    }
  });

  test("adapts catalog page size downward when ResponseSizeGuard rejects an oversized page", async () => {
    const tempRoot = makeTempDir("nexus-ide-oversize-");
    const requestedLimits: number[] = [];

    const provider = new GxFileSystemProvider();
    (provider as any).callMcpTool = async (toolName: string, args: any) => {
      assert.strictEqual(toolName, "genexus_list_objects");
      const limit = args?.limit ?? 500;
      requestedLimits.push(limit);

      if (limit > 250) {
        return {
          _meta: {
            truncated: {
              reason: "response_exceeded_cap",
              original_size: 300000,
              cap_bytes: 220000,
              follow_up: {
                tool: "genexus_list_objects",
                args: { offset: args?.offset ?? 0, limit: 250 },
                hint: "Response too large.",
              },
            },
          },
        };
      }

      return {
        results: [
          { name: "Sales", type: "Module", parent: "Root Module", path: "Sales" },
          { name: "Invoice", type: "Transaction", parent: "Sales", parentPath: "Sales", path: "Sales/Invoice" },
        ],
        hasMore: false,
      };
    };
    (provider as any).browseObjects = async () => {
      throw new Error("should not fall back to browseObjects after adaptive page size succeeds");
    };

    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);
      await shadowService.materializeWorkspaceWithProgress(provider);

      assert.deepStrictEqual(requestedLimits, [500, 250]);
      assert.ok(fs.existsSync(path.join(tempRoot, "Sales", "Invoice.gx")));
      assert.ok(fs.existsSync(path.join(tempRoot, ".gx_index.json")));
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("truncated empty root browse in browseObjects invokes loadRootFallback at most once (<= 17 typed queries)", async () => {
    const provider = new GxFileSystemProvider();
    let typedQueryCount = 0;
    let unscopedQueryCount = 0;

    (provider as any).listObjects = async () => [];
    (provider as any).queryObjects = async (
      _query: string,
      _limit?: number,
      _timeout?: number,
      filters?: { typeFilter?: string },
    ) => {
      if (filters?.typeFilter) {
        typedQueryCount++;
        return { results: [] };
      }
      unscopedQueryCount++;
      return { results: [], isTruncated: true };
    };

    const entries = await provider.browseObjects("");
    assert.deepStrictEqual(entries, []);
    assert.strictEqual(unscopedQueryCount, 1);
    assert.strictEqual(
      typedQueryCount,
      17,
      `expected loadRootFallback to execute once (17 typed queries), got ${typedQueryCount}`,
    );
  });

  test("bounded typed fallback runs concurrently up to cap 4, respects stopOnFirstMatch, and returns sorted deduplicated entries", async () => {
    const typeFilters = [
      "Procedure",
      "Transaction",
      "WebPanel",
      "DataProvider",
      "SDT",
      "Domain",
      "Table",
      "Attribute",
      "Menu",
    ];

    // 1. Concurrency cap (4), continueOnError, and deterministic dedupe + sort
    let inFlight = 0;
    let maxInFlight = 0;
    const allResults = await runBoundedTypedQueries(
      typeFilters,
      async (typeFilter) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight--;

        if (typeFilter === "Domain") {
          throw new Error("simulated transient type failure");
        }
        if (typeFilter === "Procedure") {
          return {
            results: [
              { name: "Zeta", type: "Procedure", path: "Zeta" },
              { name: "Alpha", type: "Procedure", path: "Alpha" },
            ],
          };
        }
        if (typeFilter === "WebPanel") {
          return {
            results: [
              { name: "Alpha", type: "Procedure", path: "Alpha" }, // duplicate
              { name: "Beta", type: "WebPanel", path: "Beta" },
            ],
          };
        }
        return { results: [] };
      },
      { continueOnError: true },
    );

    assert.strictEqual(DEFAULT_TYPED_QUERY_CONCURRENCY, 4);
    assert.ok(maxInFlight <= 4, `max in-flight queries (${maxInFlight}) exceeded cap of 4`);
    assert.ok(maxInFlight > 1, `expected concurrent execution, observed maxInFlight=${maxInFlight}`);
    assert.deepStrictEqual(
      allResults.map((entry) => `${entry.type}:${entry.name}`),
      ["Procedure:Alpha", "WebPanel:Beta", "Procedure:Zeta"],
    );

    // 2. stopOnFirstMatch halts dispatch of remaining filters
    let dispatched = 0;
    const matched = await runBoundedTypedQueries(
      typeFilters,
      async (typeFilter) => {
        dispatched++;
        if (typeFilter === "Procedure") {
          return { results: [{ name: "FirstProc", type: "Procedure", path: "FirstProc" }] };
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { results: [] };
      },
      { stopOnFirstMatch: true, concurrency: 4 },
    );

    assert.ok(
      dispatched <= 4,
      `stopOnFirstMatch should not dispatch more than one wave (4), got ${dispatched}`,
    );
    assert.deepStrictEqual(
      matched.map((entry) => entry.name),
      ["FirstProc"],
    );
  });

  test("cancellation via AbortSignal and vscode.CancellationToken aborts further requests and leaves no .gx_index.json", async () => {
    // 1. AbortSignal during paginated full-KB catalog fetch
    const abortRoot = makeTempDir("nexus-ide-cancel-abort-");
    const controller = new AbortController();
    let pagesRequested = 0;
    let browseCalled = false;

    const catalogProvider = {
      listObjects: async (options?: { offset?: number; limit?: number }) => {
        pagesRequested++;
        if (pagesRequested === 1) {
          controller.abort();
          return {
            results: [
              { name: "Proc1", type: "Procedure", parent: "Root Module", parentPath: "", path: "Proc1" },
            ],
            hasMore: true,
            nextOffset: (options?.offset ?? 0) + 1,
          };
        }
        throw new Error("second page must never be requested after abort");
      },
      browseObjects: async () => {
        browseCalled = true;
        return [];
      },
    } as unknown as GxFileSystemProvider;

    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", abortRoot);
      let caught: unknown;
      try {
        await shadowService.materializeWorkspaceWithProgress(
          catalogProvider,
          undefined,
          controller.signal,
        );
      } catch (error) {
        caught = error;
      }

      assert.ok(isAbortError(caught), `expected AbortError, got ${String(caught)}`);
      assert.strictEqual(pagesRequested, 1, "must not fetch page 2 after cancellation");
      assert.strictEqual(browseCalled, false, "must not fall back to browseObjects after cancellation");
      assert.strictEqual(
        fs.existsSync(path.join(abortRoot, ".gx_index.json")),
        false,
        ".gx_index.json must not be written when canceled",
      );
      assert.strictEqual(
        fs.existsSync(path.join(abortRoot, ".gx_containers.json")),
        false,
        ".gx_containers.json must not be written when canceled",
      );
    } finally {
      cleanupTempDir(abortRoot);
    }

    // 2. vscode.CancellationToken during browseObjects fallback traversal
    const tokenRoot = makeTempDir("nexus-ide-cancel-token-");
    const tokenSource = new vscode.CancellationTokenSource();
    let browseCalls = 0;

    const fallbackProvider = {
      browseObjects: async (parentPath: string) => {
        browseCalls++;
        if (parentPath === "") {
          tokenSource.cancel();
          return [
            { name: "ModuloA", type: "Module", parent: "Root Module", parentPath: "", path: "ModuloA" },
          ];
        }
        throw new Error("child container browse must not run after CancellationToken fires");
      },
    } as unknown as GxFileSystemProvider;

    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tokenRoot);
      let caught: unknown;
      try {
        await shadowService.materializeWorkspaceWithProgress(
          fallbackProvider,
          undefined,
          tokenSource.token,
        );
      } catch (error) {
        caught = error;
      }

      assert.ok(isAbortError(caught), `expected AbortError, got ${String(caught)}`);
      assert.strictEqual(browseCalls, 1);
      assert.strictEqual(fs.existsSync(path.join(tokenRoot, ".gx_index.json")), false);
      assert.strictEqual(fs.existsSync(path.join(tokenRoot, ".gx_containers.json")), false);
    } finally {
      tokenSource.dispose();
      cleanupTempDir(tokenRoot);
    }
  });

  test("materializes asynchronously with cooperative event-loop yielding and zero placeholder hashing", async function () {
    // Writes 630 real files; Mocha's 2 s default measures the disk, not the yielding asserted here.
    this.timeout(15000);
    assert.strictEqual(DEFAULT_MATERIALIZATION_CONCURRENCY, 32);

    const tempRoot = makeTempDir("nexus-ide-async-yield-");
    const catalogEntries: Array<{
      name: string;
      type: string;
      parent: string;
      parentPath: string;
      path: string;
    }> = [];

    for (let f = 0; f < 30; f++) {
      const folderName = `Folder_${String(f).padStart(2, "0")}`;
      catalogEntries.push({
        name: folderName,
        type: f % 2 === 0 ? "Module" : "Folder",
        parent: "Root Module",
        parentPath: "",
        path: folderName,
      });
      for (let o = 0; o < 20; o++) {
        const objName = `Proc_${String(f).padStart(2, "0")}_${String(o).padStart(2, "0")}`;
        catalogEntries.push({
          name: objName,
          type: "Procedure",
          parent: folderName,
          parentPath: folderName,
          path: `${folderName}/${objName}`,
        });
      }
    }

    let rememberFileCalls = 0;
    let textDecoderCalls = 0;
    const shadowProto = GxShadowService.prototype as unknown as {
      rememberFile: (...args: unknown[]) => void;
    };
    const origRememberFile = shadowProto.rememberFile;
    const origDecode = TextDecoder.prototype.decode;
    shadowProto.rememberFile = function (...args: unknown[]) {
      rememberFileCalls++;
      return origRememberFile.apply(this, args);
    };
    TextDecoder.prototype.decode = function (...args: Parameters<TextDecoder["decode"]>) {
      textDecoderCalls++;
      return origDecode.apply(this, args);
    };

    let heartbeatTicks = 0;
    let intervalHandle: NodeJS.Timeout | undefined;

    const provider = {
      listObjects: async () => {
        // Start heartbeat right as catalog materialization is about to begin so
        // synchronous materialization would record 0 ticks.
        intervalHandle = setInterval(() => {
          heartbeatTicks++;
        }, 5);
        return { results: catalogEntries, hasMore: false };
      },
      browseObjects: async () => {
        throw new Error("browseObjects must not be called when full-KB catalog succeeds");
      },
    } as unknown as GxFileSystemProvider;

    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        materializationConcurrency: 16,
      });
      await shadowService.materializeWorkspaceWithProgress(provider);
      if (intervalHandle) {
        clearInterval(intervalHandle);
        intervalHandle = undefined;
      }

      assert.ok(
        heartbeatTicks >= 2,
        `expected multiple event-loop heartbeat ticks during async materialization, got ${heartbeatTicks}`,
      );
      assert.strictEqual(
        rememberFileCalls,
        0,
        `placeholder materialization must not call rememberFile (SHA-256 hashing), got ${rememberFileCalls}`,
      );
      assert.strictEqual(
        textDecoderCalls,
        0,
        `placeholder materialization must perform zero TextDecoder.decode calls, got ${textDecoderCalls}`,
      );
      assert.strictEqual(
        ((shadowService as unknown as { _fileHashes: Map<string, string> })._fileHashes).size,
        0,
        "_fileHashes must remain reserved for hydrated files",
      );
      assert.strictEqual(
        ((shadowService as unknown as { _fileContentCache: Map<string, string> })._fileContentCache).size,
        0,
        "_fileContentCache must remain reserved for hydrated files",
      );

      const index = JSON.parse(fs.readFileSync(path.join(tempRoot, ".gx_index.json"), "utf8"));
      assert.strictEqual(index.length, 600);
      assert.ok(fs.existsSync(path.join(tempRoot, "Folder_00", "Proc_00_00.gx")));
      assert.ok(fs.existsSync(path.join(tempRoot, "Folder_29", "Proc_29_19.gx")));
    } finally {
      if (intervalHandle) {
        clearInterval(intervalHandle);
      }
      shadowProto.rememberFile = origRememberFile;
      TextDecoder.prototype.decode = origDecode;
      cleanupTempDir(tempRoot);
    }
  });

  test("preserves existing hydrated files via EEXIST and migrates legacy files asynchronously", async () => {
    const tempRoot = makeTempDir("nexus-ide-eexist-");
    const hydratedDir = path.join(tempRoot, "ModuloA", "Procs");
    const hydratedFile = path.join(hydratedDir, "ProcA.gx");
    const legacyFile = path.join(hydratedDir, "ProcLegacy.prc.gx");
    const hydratedContent = "// real hydrated procedure\nMsg('keep me')\n";
    const legacyContent = "// legacy hydrated procedure\nMsg('migrated')\n";

    fs.mkdirSync(hydratedDir, { recursive: true });
    fs.writeFileSync(hydratedFile, hydratedContent, "utf8");
    fs.writeFileSync(legacyFile, legacyContent, "utf8");

    const catalogEntries = [
      { name: "ModuloA", type: "Module", parent: "Root Module", parentPath: "", path: "ModuloA" },
      { name: "Procs", type: "Folder", parent: "ModuloA", parentPath: "ModuloA", path: "ModuloA/Procs" },
      { name: "ProcA", type: "Procedure", parent: "Procs", parentPath: "ModuloA/Procs", path: "ModuloA/Procs/ProcA" },
      { name: "ProcLegacy", type: "Procedure", parent: "Procs", parentPath: "ModuloA/Procs", path: "ModuloA/Procs/ProcLegacy" },
      { name: "ProcNew", type: "Procedure", parent: "Procs", parentPath: "ModuloA/Procs", path: "ModuloA/Procs/ProcNew" },
    ];

    const provider = {
      listObjects: async () => ({ results: catalogEntries, hasMore: false }),
      browseObjects: async () => {
        throw new Error("browseObjects must not be called");
      },
    } as unknown as GxFileSystemProvider;

    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);
      await shadowService.materializeWorkspaceWithProgress(provider);

      assert.strictEqual(
        fs.readFileSync(hydratedFile, "utf8"),
        hydratedContent,
        "existing hydrated file must not be overwritten by placeholder",
      );
      assert.strictEqual(
        fs.existsSync(legacyFile),
        false,
        "legacy suffixed file must be migrated to canonical name",
      );
      assert.strictEqual(
        fs.readFileSync(path.join(hydratedDir, "ProcLegacy.gx"), "utf8"),
        legacyContent,
        "migrated legacy file must preserve its hydrated content",
      );
      assert.strictEqual(
        fs.readFileSync(path.join(hydratedDir, "ProcNew.gx"), "utf8"),
        "// GXMCP_PLACEHOLDER:Procedure:ProcNew:Source\n",
        "new object must receive placeholder header",
      );
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("mid-materialization AbortController.abort() halts file writes promptly and writes no index files", async () => {
    const tempRoot = makeTempDir("nexus-ide-mid-abort-");
    const totalObjects = 1200;
    const catalogEntries: Array<{
      name: string;
      type: string;
      parent: string;
      parentPath: string;
      path: string;
    }> = [];

    for (let f = 0; f < 40; f++) {
      const folderName = `Folder_${String(f).padStart(2, "0")}`;
      catalogEntries.push({
        name: folderName,
        type: "Folder",
        parent: "Root Module",
        parentPath: "",
        path: folderName,
      });
      for (let o = 0; o < 30; o++) {
        const objName = `Proc_${String(f).padStart(2, "0")}_${String(o).padStart(2, "0")}`;
        catalogEntries.push({
          name: objName,
          type: "Procedure",
          parent: folderName,
          parentPath: folderName,
          path: `${folderName}/${objName}`,
        });
      }
    }

    const controller = new AbortController();
    let abortTimer: NodeJS.Timeout | undefined;
    const provider = {
      listObjects: async () => {
        abortTimer = setTimeout(() => {
          controller.abort();
        }, 10);
        return { results: catalogEntries, hasMore: false };
      },
      browseObjects: async () => {
        throw new Error("browseObjects must not be called");
      },
    } as unknown as GxFileSystemProvider;

    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        materializationConcurrency: 8,
      });
      let caught: unknown;
      try {
        await shadowService.materializeWorkspaceWithProgress(
          provider,
          undefined,
          controller.signal,
        );
      } catch (error) {
        caught = error;
      } finally {
        if (abortTimer) {
          clearTimeout(abortTimer);
        }
      }

      assert.ok(isAbortError(caught), `expected AbortError, got ${String(caught)}`);
      assert.strictEqual(fs.existsSync(path.join(tempRoot, ".gx_index.json")), false);
      assert.strictEqual(fs.existsSync(path.join(tempRoot, ".gx_containers.json")), false);

      let createdGxCount = 0;
      for (const entry of fs.readdirSync(tempRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          createdGxCount += fs
            .readdirSync(path.join(tempRoot, entry.name))
            .filter((name) => name.endsWith(".gx")).length;
        }
      }
      assert.ok(
        createdGxCount < totalObjects,
        `expected mid-materialization abort to stop before creating all ${totalObjects} files, created ${createdGxCount}`,
      );
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("syncToKB formats canonical McpResponse.Err with message, hint, object, and file path without [object Object]", async () => {
    const tempRoot = makeTempDir("nexus-ide-shadow-sync-err-");
    const filePath = path.join(tempRoot, "CalcOrder.gx");
    fs.writeFileSync(filePath, "Msg('hello')", "utf8");
    fs.writeFileSync(
      path.join(tempRoot, ".gx_index.json"),
      JSON.stringify([
        {
          type: "Procedure",
          name: "CalcOrder",
          part: "Source",
          path: "CalcOrder.gx",
        },
      ]),
      "utf8",
    );

    const shownErrors: string[] = [];
    const origShowError = vscode.window.showErrorMessage;
    (vscode.window as any).showErrorMessage = async (msg: string) => {
      shownErrors.push(msg);
      return undefined;
    };

    try {
      GxUriParser.configureShadowRoot(tempRoot);
      GxUriParser.loadMirrorIndex(tempRoot);
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);
      (shadowService as any)._gateway = {
        callMcpTool: async () => ({
          status: "error",
          target: "Procedure:CalcOrder",
          error: {
            code: "SaveRejected",
            message: "Object is checked out by another user.",
            hint: "Release the lock or use Force Save.",
          },
        }),
      };

      await shadowService.syncToKB(filePath);

      assert.strictEqual(shownErrors.length, 1);
      assert.ok(shownErrors[0].includes("Object is checked out by another user."));
      assert.ok(shownErrors[0].includes("Hint: Release the lock or use Force Save."));
      assert.ok(shownErrors[0].includes("Object: Procedure:CalcOrder"));
      assert.ok(shownErrors[0].includes(`File: ${filePath}`));
      assert.ok(!shownErrors[0].includes("[object Object]"));
    } finally {
      (vscode.window as any).showErrorMessage = origShowError;
      cleanupTempDir(tempRoot);
    }
  });

  test("normalizeCatalogPage throws GxMcpToolError on structured and legacy error responses", () => {
    const tempRoot = makeTempDir("nexus-ide-catalog-err-");
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);

      assert.throws(
        () =>
          (shadowService as any).normalizeCatalogPage({
            status: "error",
            error: {
              code: "IndexUnavailable",
              message: "Catalog index unavailable.",
              hint: "Rebuild the KB index.",
            },
          }),
        (err: unknown) =>
          err instanceof GxMcpToolError &&
          err.message === "Catalog index unavailable." &&
          err.payload.hint === "Rebuild the KB index.",
      );

      assert.throws(
        () => (shadowService as any).normalizeCatalogPage({ error: "Legacy catalog failure" }),
        (err: unknown) =>
          err instanceof GxMcpToolError && err.message === "Legacy catalog failure",
      );

      assert.throws(
        () =>
          (shadowService as any).normalizeCatalogPage({
            status: "error",
            message: "Top-level catalog failure",
          }),
        (err: unknown) =>
          err instanceof GxMcpToolError && err.message === "Top-level catalog failure",
      );
    } finally {
      cleanupTempDir(tempRoot);
    }
  });
});
