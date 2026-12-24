import * as assert from "assert";
import * as fs from "fs";
import { createRequire } from "module";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { performance } from "perf_hooks";
import { isMirrorReadyForMountAsync } from "../../extension";
import { GxFileSystemProvider } from "../../gxFileSystem";
import {
  CURRENT_MIRROR_FORMAT_VERSION,
  GxShadowService,
  MIRROR_FORMAT_MARKER_FILE,
} from "../../gxShadowService";
import { GxUriParser, MirrorIndexEntry } from "../../utils/GxUriParser";
import { Logger } from "../../utils/Logger";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  GxUriParser.configureShadowRoot(undefined);
  GxUriParser.clearMirrorIndex();
}

function buildSyntheticMirror(
  rootDir: string,
  fileCount: number,
  options?: { includeFormatMarker?: boolean; includeContainerIndex?: boolean },
): MirrorIndexEntry[] {
  const folderCount = 50;
  const entries: MirrorIndexEntry[] = [];
  const containers: Array<{ type: string; name: string; path: string; parentPath: string }> = [];

  for (let f = 0; f < folderCount; f++) {
    const folderName = `Module_${String(f).padStart(2, "0")}`;
    fs.mkdirSync(path.join(rootDir, folderName), { recursive: true });
    containers.push({
      type: "Module",
      name: folderName,
      path: folderName,
      parentPath: "",
    });
  }

  for (let i = 0; i < fileCount; i++) {
    const folderName = `Module_${String(i % folderCount).padStart(2, "0")}`;
    const name = `Proc_${String(i).padStart(5, "0")}`;
    const relPath = `${folderName}/${name}.gx`;
    fs.writeFileSync(
      path.join(rootDir, folderName, `${name}.gx`),
      `// GXMCP_PLACEHOLDER:Procedure:${name}:Source\n`,
      "utf8",
    );
    entries.push({
      type: "Procedure",
      name,
      part: "Source",
      path: relPath,
      parentPath: folderName,
      containerPath: `${folderName}/${name}`,
    });
  }

  fs.writeFileSync(
    path.join(rootDir, ".gx_index.json"),
    JSON.stringify(entries, null, 2),
    "utf8",
  );

  if (options?.includeContainerIndex !== false) {
    fs.writeFileSync(
      path.join(rootDir, ".gx_containers.json"),
      JSON.stringify(containers, null, 2),
      "utf8",
    );
  }

  if (options?.includeFormatMarker !== false) {
    fs.writeFileSync(
      path.join(rootDir, MIRROR_FORMAT_MARKER_FILE),
      `${JSON.stringify({ version: CURRENT_MIRROR_FORMAT_VERSION })}\n`,
      "utf8",
    );
  }

  return entries;
}

suite("Async KB bootstrap, single-read index, migration marker, and async reset", () => {
  test("GxUriParser.loadMirrorIndexAsync hydrates valid index and handles missing or corrupt index", async () => {
    const tempRoot = makeTempDir("nexus-ide-async-uri-index-");
    const origWarn = Logger.warn;
    const warnings: string[] = [];

    try {
      Logger.warn = (message: string) => {
        warnings.push(message);
      };

      GxUriParser.configureShadowRoot(tempRoot);

      // Missing .gx_index.json -> empty without warning
      const missing = await GxUriParser.loadMirrorIndexAsync(tempRoot);
      assert.deepStrictEqual(missing, []);
      assert.strictEqual(warnings.length, 0);

      // Valid .gx_index.json -> hydrates in memory and returns entries
      const indexPath = path.join(tempRoot, ".gx_index.json");
      fs.writeFileSync(
        indexPath,
        JSON.stringify(
          [
            {
              type: "Procedure",
              name: "CalcAsync",
              part: "Source",
              path: "Finance/CalcAsync.gx",
              parentPath: "Finance",
              containerPath: "Finance/CalcAsync",
            },
          ],
          null,
          2,
        ),
        "utf8",
      );

      const loaded = await GxUriParser.loadMirrorIndexAsync(tempRoot);
      assert.strictEqual(loaded.length, 1);
      assert.strictEqual(loaded[0].name, "CalcAsync");
      assert.strictEqual(
        GxUriParser.getMirrorEntry("Procedure", "CalcAsync", "Source")?.path,
        "Finance/CalcAsync.gx",
      );

      // Corrupt .gx_index.json -> logs warning, clears in-memory index, returns []
      fs.writeFileSync(indexPath, "{ invalid json", "utf8");
      const corrupt = await GxUriParser.loadMirrorIndexAsync(tempRoot);
      assert.deepStrictEqual(corrupt, []);
      assert.strictEqual(GxUriParser.getMirrorEntry("Procedure", "CalcAsync", "Source"), null);
      assert.ok(
        warnings.some((line) => line.includes(indexPath)),
        "expected warning mentioning corrupt index path",
      );
    } finally {
      Logger.warn = origWarn;
      cleanupTempDir(tempRoot);
    }
  });

  test("GxShadowService constructor does not call synchronous GxUriParser.loadMirrorIndex", () => {
    const tempRoot = makeTempDir("nexus-ide-ctor-no-sync-load-");
    const origLoadMirrorIndex = GxUriParser.loadMirrorIndex;
    let syncLoadCalls = 0;

    try {
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify([
          {
            type: "Procedure",
            name: "NoSyncLoad",
            part: "Source",
            path: "NoSyncLoad.gx",
          },
        ]),
        "utf8",
      );

      GxUriParser.loadMirrorIndex = function (...args: Parameters<typeof GxUriParser.loadMirrorIndex>) {
        syncLoadCalls++;
        return origLoadMirrorIndex.apply(this, args);
      };

      new GxShadowService("http://127.0.0.1:1", tempRoot);
      assert.strictEqual(
        syncLoadCalls,
        0,
        "GxShadowService constructor must not call synchronous GxUriParser.loadMirrorIndex",
      );
    } finally {
      GxUriParser.loadMirrorIndex = origLoadMirrorIndex;
      cleanupTempDir(tempRoot);
    }
  });

  test("migrates legacy mirror without format marker asynchronously, resolves conflicts, writes marker, and takes O(1) fast path next bootstrap", async () => {
    const tempRoot = makeTempDir("nexus-ide-legacy-migration-");
    const moduleDir = path.join(tempRoot, "Sales");
    fs.mkdirSync(moduleDir, { recursive: true });

    // 1. Legacy-only file referenced in .gx_index.json
    const legacyOnlyPath = path.join(moduleDir, "OrderCalc.prc.gx");
    fs.writeFileSync(legacyOnlyPath, "// legacy only body\n", "utf8");

    // 2. Conflict: canonical is placeholder, legacy has real content -> prefer legacy content
    const conflictPlaceholderCanonical = path.join(moduleDir, "PreferReal.gx");
    const conflictPlaceholderLegacy = path.join(moduleDir, "PreferReal.prc.gx");
    fs.writeFileSync(
      conflictPlaceholderCanonical,
      "// GXMCP_PLACEHOLDER:Procedure:PreferReal:Source\n",
      "utf8",
    );
    fs.writeFileSync(conflictPlaceholderLegacy, "// real hydrated legacy body\n", "utf8");

    // 3. Conflict: both non-placeholder, legacy has newer mtimeMs -> prefer newer mtimeMs
    const conflictNewerCanonical = path.join(moduleDir, "PreferNewer.gx");
    const conflictNewerLegacy = path.join(moduleDir, "PreferNewer.prc.gx");
    fs.writeFileSync(conflictNewerCanonical, "// older canonical body\n", "utf8");
    fs.writeFileSync(conflictNewerLegacy, "// newer legacy body\n", "utf8");
    const olderTime = new Date(Date.now() - 10_000);
    const newerTime = new Date(Date.now() + 10_000);
    fs.utimesSync(conflictNewerCanonical, olderTime, olderTime);
    fs.utimesSync(conflictNewerLegacy, newerTime, newerTime);

    fs.writeFileSync(
      path.join(tempRoot, ".gx_index.json"),
      JSON.stringify(
        [
          {
            type: "Procedure",
            name: "OrderCalc",
            part: "Source",
            path: "Sales/OrderCalc.prc.gx",
            parentPath: "Sales",
            containerPath: "Sales/OrderCalc",
          },
          {
            type: "Procedure",
            name: "PreferReal",
            part: "Source",
            path: "Sales/PreferReal.gx",
            parentPath: "Sales",
            containerPath: "Sales/PreferReal",
          },
          {
            type: "Procedure",
            name: "PreferNewer",
            part: "Source",
            path: "Sales/PreferNewer.gx",
            parentPath: "Sales",
            containerPath: "Sales/PreferNewer",
          },
        ],
        null,
        2,
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempRoot, ".gx_containers.json"),
      JSON.stringify([{ type: "Module", name: "Sales", path: "Sales", parentPath: "" }], null, 2),
      "utf8",
    );

    const origReaddir = fs.promises.readdir;
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);

      // First bootstrap: marker is absent -> migrates legacy files and writes marker
      const firstIndex = await shadowService.consolidateLegacyMirrorFilesAsync();
      assert.strictEqual(firstIndex.length, 3);
      assert.strictEqual(fs.existsSync(legacyOnlyPath), false);
      assert.strictEqual(
        fs.readFileSync(path.join(moduleDir, "OrderCalc.gx"), "utf8"),
        "// legacy only body\n",
      );
      assert.strictEqual(fs.existsSync(conflictPlaceholderLegacy), false);
      assert.strictEqual(
        fs.readFileSync(conflictPlaceholderCanonical, "utf8"),
        "// real hydrated legacy body\n",
      );
      assert.strictEqual(fs.existsSync(conflictNewerLegacy), false);
      assert.strictEqual(
        fs.readFileSync(conflictNewerCanonical, "utf8"),
        "// newer legacy body\n",
      );

      // Marker file must now exist with current version
      const markerPath = path.join(tempRoot, MIRROR_FORMAT_MARKER_FILE);
      assert.strictEqual(fs.existsSync(markerPath), true);
      const markerPayload = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      assert.strictEqual(markerPayload.version, CURRENT_MIRROR_FORMAT_VERSION);

      // Persisted .gx_index.json must reflect canonical paths
      const persistedIndex = JSON.parse(
        fs.readFileSync(path.join(tempRoot, ".gx_index.json"), "utf8"),
      ) as MirrorIndexEntry[];
      assert.ok(persistedIndex.some((entry) => entry.path === "Sales/OrderCalc.gx"));
      assert.ok(!persistedIndex.some((entry) => entry.path.endsWith(".prc.gx")));

      // Second bootstrap: marker is present -> O(1) fast path with zero readdir calls
      let readdirCalls = 0;
      fs.promises.readdir = (async (...args: unknown[]) => {
        readdirCalls++;
        return (origReaddir as (...a: unknown[]) => Promise<unknown>).apply(fs.promises, args);
      }) as typeof fs.promises.readdir;

      const secondIndex = await shadowService.consolidateLegacyMirrorFilesAsync();
      assert.strictEqual(secondIndex.length, 3);
      assert.strictEqual(
        readdirCalls,
        0,
        "warm bootstrap with current format marker must perform zero directory walks",
      );
    } finally {
      fs.promises.readdir = origReaddir;
      cleanupTempDir(tempRoot);
    }
  });

  test("hasMaterializedWorkspaceAsync returns false when .gx_containers.json is missing or corrupt and reuses provided snapshot", async () => {
    const tempRoot = makeTempDir("nexus-ide-has-mat-async-");
    const origReadFile = fs.promises.readFile;

    try {
      const moduleDir = path.join(tempRoot, "ModuloA");
      fs.mkdirSync(moduleDir, { recursive: true });
      fs.writeFileSync(path.join(moduleDir, "PaginaA.gx"), "// source\n", "utf8");
      const snapshot: MirrorIndexEntry[] = [
        {
          type: "WebPanel",
          name: "PaginaA",
          part: "Source",
          path: "ModuloA/PaginaA.gx",
        },
      ];
      fs.writeFileSync(path.join(tempRoot, ".gx_index.json"), JSON.stringify(snapshot), "utf8");

      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);

      // Missing .gx_containers.json -> false
      assert.strictEqual(
        await shadowService.hasMaterializedWorkspaceAsync(snapshot),
        false,
        "legacy mirror missing .gx_containers.json must return false",
      );

      // Corrupt .gx_containers.json -> false
      fs.writeFileSync(path.join(tempRoot, ".gx_containers.json"), "{corrupt", "utf8");
      assert.strictEqual(
        await shadowService.hasMaterializedWorkspaceAsync(snapshot),
        false,
        "corrupt .gx_containers.json must return false",
      );

      // Valid .gx_containers.json + reused snapshot -> true with zero .gx_index.json reads
      fs.writeFileSync(
        path.join(tempRoot, ".gx_containers.json"),
        JSON.stringify([{ type: "Module", name: "ModuloA", path: "ModuloA", parentPath: "" }]),
        "utf8",
      );

      const indexPath = path.resolve(path.join(tempRoot, ".gx_index.json"));
      let indexReads = 0;
      fs.promises.readFile = (async (filePath: fs.PathLike | fs.promises.FileHandle, ...rest: unknown[]) => {
        if (typeof filePath === "string" && path.resolve(filePath) === indexPath) {
          indexReads++;
        }
        return (origReadFile as (...args: unknown[]) => Promise<unknown>).call(
          fs.promises,
          filePath,
          ...rest,
        );
      }) as typeof fs.promises.readFile;

      assert.strictEqual(await shadowService.hasMaterializedWorkspaceAsync(snapshot), true);
      assert.strictEqual(
        indexReads,
        0,
        "hasMaterializedWorkspaceAsync must not re-read .gx_index.json when snapshot is supplied",
      );

      // isMirrorReadyForMountAsync with snapshot also performs zero disk reads
      assert.strictEqual(await isMirrorReadyForMountAsync(tempRoot, snapshot), true);
      assert.strictEqual(await isMirrorReadyForMountAsync(tempRoot, []), false);
      assert.strictEqual(indexReads, 0);
    } finally {
      fs.promises.readFile = origReadFile;
      cleanupTempDir(tempRoot);
    }
  });

  test("resetMirrorWorkspaceAsync deletes mirror files and marker asynchronously, preserves .mcp_config.json, and cancels pending flushes", async () => {
    const tempRoot = makeTempDir("nexus-ide-reset-async-");
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 40,
      });

      const mcpConfigPath = path.join(tempRoot, ".mcp_config.json");
      const mcpConfigContent = JSON.stringify({ port: 5000 });
      fs.writeFileSync(mcpConfigPath, mcpConfigContent, "utf8");
      fs.writeFileSync(
        path.join(tempRoot, MIRROR_FORMAT_MARKER_FILE),
        `${JSON.stringify({ version: CURRENT_MIRROR_FORMAT_VERSION })}\n`,
        "utf8",
      );
      fs.writeFileSync(path.join(tempRoot, ".gx_containers.json"), "[]", "utf8");
      fs.mkdirSync(path.join(tempRoot, "ModuloA"), { recursive: true });
      fs.writeFileSync(path.join(tempRoot, "ModuloA", "ProcA.gx"), "// body\n", "utf8");

      // Schedule a pending debounced index flush
      await shadowService.syncToDisk(
        vscode.Uri.parse("gxkb18:/Procedure/PendingBeforeReset.gx"),
        Buffer.from("// stale\n", "utf8"),
        "Source",
      );

      await shadowService.resetMirrorWorkspaceAsync();
      assert.strictEqual(GxUriParser.getMirrorIndexSnapshot().length, 0);

      // Wait past debounce window and ensure flush was cancelled
      await new Promise((resolve) => setTimeout(resolve, 100));
      await shadowService.flushMirrorIndex();

      assert.strictEqual(fs.existsSync(mcpConfigPath), true, ".mcp_config.json must be preserved");
      assert.strictEqual(fs.readFileSync(mcpConfigPath, "utf8"), mcpConfigContent);
      assert.strictEqual(
        fs.existsSync(path.join(tempRoot, ".gx_index.json")),
        false,
        "cancelled pending flush must not recreate .gx_index.json",
      );
      assert.strictEqual(
        fs.existsSync(path.join(tempRoot, ".gx_containers.json")),
        false,
        ".gx_containers.json must be deleted",
      );
      assert.strictEqual(
        fs.existsSync(path.join(tempRoot, MIRROR_FORMAT_MARKER_FILE)),
        false,
        "migration marker must be removed on reset",
      );
      assert.strictEqual(
        fs.existsSync(path.join(tempRoot, "ModuloA")),
        false,
        "mirror subdirectories must be deleted",
      );

      // Materializing after reset stamps the migration marker again
      const provider = {
        listObjects: async () => ({
          results: [
            {
              name: "RebuiltProc",
              type: "Procedure",
              parent: "Root Module",
              parentPath: "",
              path: "RebuiltProc",
            },
          ],
          hasMore: false,
        }),
        browseObjects: async () => [],
      } as unknown as GxFileSystemProvider;

      await shadowService.materializeWorkspaceWithProgress(provider);
      assert.strictEqual(
        fs.existsSync(path.join(tempRoot, MIRROR_FORMAT_MARKER_FILE)),
        true,
        "materializeWorkspaceWithProgress must stamp migration marker on completion",
      );
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("regression benchmark: 5,000-file warm bootstrap reads .gx_index.json once asynchronously with zero sync calls, zero directory walks, and lower event-loop blocking than baseline", async function () {
    this.timeout(30000);

    const tempRoot = makeTempDir("nexus-ide-warm-bench-5000-");
    const mutableFs = createRequire(__filename)("fs") as {
      existsSync: typeof fs.existsSync;
      readFileSync: typeof fs.readFileSync;
      readdirSync: typeof fs.readdirSync;
      rmSync: typeof fs.rmSync;
    };
    const origExistsSync = mutableFs.existsSync;
    const origReadFileSync = mutableFs.readFileSync;
    const origReaddirSync = mutableFs.readdirSync;
    const origRmSync = mutableFs.rmSync;
    const origAsyncReadFile = fs.promises.readFile;
    const origAsyncReaddir = fs.promises.readdir;

    try {
      buildSyntheticMirror(tempRoot, 5000, {
        includeFormatMarker: true,
        includeContainerIndex: true,
      });

      const resolvedRoot = path.resolve(tempRoot);
      const indexPath = path.resolve(path.join(tempRoot, ".gx_index.json"));
      const isUnderRoot = (target: unknown): boolean =>
        typeof target === "string" && path.resolve(target).startsWith(resolvedRoot);

      // Measure synchronous baseline blocking time first (consolidateLegacyMirrorFiles + hasMaterializedWorkspace)
      const baselineService = new GxShadowService("http://127.0.0.1:1", tempRoot);
      const baselineStart = performance.now();
      baselineService.consolidateLegacyMirrorFiles();
      const baselineReady = baselineService.hasMaterializedWorkspace();
      const baselineBlockingMs = performance.now() - baselineStart;
      assert.strictEqual(baselineReady, true);

      // Now instrument sync and async fs calls for the new async warm bootstrap path
      let syncExistsCalls = 0;
      let syncReadFileCalls = 0;
      let syncReaddirCalls = 0;
      let syncRmCalls = 0;
      let asyncIndexReadCalls = 0;
      let asyncReaddirCalls = 0;

      mutableFs.existsSync = ((...args: Parameters<typeof fs.existsSync>) => {
        if (isUnderRoot(args[0])) {
          syncExistsCalls++;
        }
        return origExistsSync.apply(fs, args);
      }) as typeof fs.existsSync;
      mutableFs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        if (isUnderRoot(args[0])) {
          syncReadFileCalls++;
        }
        return origReadFileSync.apply(fs, args);
      }) as typeof fs.readFileSync;
      mutableFs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
        if (isUnderRoot(args[0])) {
          syncReaddirCalls++;
        }
        return origReaddirSync.apply(fs, args);
      }) as typeof fs.readdirSync;
      mutableFs.rmSync = ((...args: Parameters<typeof fs.rmSync>) => {
        if (isUnderRoot(args[0])) {
          syncRmCalls++;
        }
        return origRmSync.apply(fs, args);
      }) as typeof fs.rmSync;
      fs.promises.readFile = (async (
        filePath: fs.PathLike | fs.promises.FileHandle,
        ...rest: unknown[]
      ) => {
        if (typeof filePath === "string" && path.resolve(filePath) === indexPath) {
          asyncIndexReadCalls++;
        }
        return (origAsyncReadFile as (...args: unknown[]) => Promise<unknown>).call(
          fs.promises,
          filePath,
          ...rest,
        );
      }) as typeof fs.promises.readFile;
      fs.promises.readdir = (async (dirPath: fs.PathLike, ...rest: unknown[]) => {
        if (typeof dirPath === "string" && isUnderRoot(dirPath)) {
          asyncReaddirCalls++;
        }
        return (origAsyncReaddir as (...args: unknown[]) => Promise<unknown>).call(
          fs.promises,
          dirPath,
          ...rest,
        );
      }) as typeof fs.promises.readdir;

      const asyncService = new GxShadowService("http://127.0.0.1:1", tempRoot);
      // Reset counters after constructor (which only checks shadowRoot existence once)
      syncExistsCalls = 0;
      syncReadFileCalls = 0;
      syncReaddirCalls = 0;
      syncRmCalls = 0;

      // Measure max single-turn event-loop stall during async warm bootstrap
      let maxEventLoopLagMs = 0;
      let lastTickAt = performance.now();
      const lagTimer = setInterval(() => {
        const now = performance.now();
        const lag = Math.max(0, now - lastTickAt - 5);
        if (lag > maxEventLoopLagMs) {
          maxEventLoopLagMs = lag;
        }
        lastTickAt = now;
      }, 5);

      const asyncBootstrapStart = performance.now();
      const mirrorIndex = await asyncService.consolidateLegacyMirrorFilesAsync();
      const mirrorReady = await asyncService.hasMaterializedWorkspaceAsync(mirrorIndex);
      const mountReady = await isMirrorReadyForMountAsync(tempRoot, mirrorIndex);
      const asyncTotalMs = performance.now() - asyncBootstrapStart;
      clearInterval(lagTimer);

      assert.strictEqual(mirrorIndex.length, 5000);
      assert.strictEqual(mirrorReady, true);
      assert.strictEqual(mountReady, true);
      assert.strictEqual(
        asyncIndexReadCalls,
        1,
        `warm bootstrap must read .gx_index.json exactly once asynchronously, got ${asyncIndexReadCalls}`,
      );
      assert.strictEqual(
        asyncReaddirCalls,
        0,
        `warm bootstrap with migration marker must perform zero async readdir calls, got ${asyncReaddirCalls}`,
      );
      assert.strictEqual(
        syncExistsCalls,
        0,
        `warm bootstrap must perform zero synchronous fs.existsSync calls, got ${syncExistsCalls}`,
      );
      assert.strictEqual(
        syncReadFileCalls,
        0,
        `warm bootstrap must perform zero synchronous fs.readFileSync calls, got ${syncReadFileCalls}`,
      );
      assert.strictEqual(
        syncReaddirCalls,
        0,
        `warm bootstrap must perform zero synchronous fs.readdirSync calls, got ${syncReaddirCalls}`,
      );
      assert.ok(
        asyncTotalMs < baselineBlockingMs,
        `expected async warm bootstrap (${asyncTotalMs.toFixed(1)} ms) to be faster than synchronous baseline (${baselineBlockingMs.toFixed(1)} ms)`,
      );
      assert.ok(
        maxEventLoopLagMs < baselineBlockingMs,
        `expected async warm bootstrap max event-loop lag (${maxEventLoopLagMs.toFixed(1)} ms) to be lower than synchronous baseline (${baselineBlockingMs.toFixed(1)} ms)`,
      );

      // Also verify resetMirrorWorkspaceAsync uses zero synchronous rm/readdir calls
      await asyncService.resetMirrorWorkspaceAsync();
      assert.strictEqual(syncReaddirCalls, 0, "resetMirrorWorkspaceAsync must not call fs.readdirSync");
      assert.strictEqual(syncRmCalls, 0, "resetMirrorWorkspaceAsync must not call fs.rmSync");
    } finally {
      mutableFs.existsSync = origExistsSync;
      mutableFs.readFileSync = origReadFileSync;
      mutableFs.readdirSync = origReaddirSync;
      mutableFs.rmSync = origRmSync;
      fs.promises.readFile = origAsyncReadFile;
      fs.promises.readdir = origAsyncReaddir;
      cleanupTempDir(tempRoot);
    }
  });
});
