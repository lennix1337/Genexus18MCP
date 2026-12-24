import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { performance } from "perf_hooks";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxShadowService } from "../../gxShadowService";
import { GxUriParser, MirrorIndexEntry } from "../../utils/GxUriParser";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  GxUriParser.configureShadowRoot(undefined);
  GxUriParser.clearMirrorIndex();
}

function buildSeedEntries(count: number): MirrorIndexEntry[] {
  const entries: MirrorIndexEntry[] = [];
  for (let i = 0; i < count; i++) {
    const moduleName = `Module_${String(i % 25).padStart(2, "0")}`;
    const name = `Proc_${String(i).padStart(5, "0")}`;
    entries.push({
      type: "Procedure",
      name,
      part: "Source",
      path: `${moduleName}/${name}.gx`,
      parentPath: moduleName,
      containerPath: `${moduleName}/${name}`,
    });
  }
  return entries;
}

suite("GxShadowService in-memory mirror index & debounced async flush", () => {
  test("syncToDisk on an already indexed object skips all .gx_index.json I/O, uses writeTrackedFileAsync, and preserves shouldIgnore", async () => {
    const tempRoot = makeTempDir("nexus-ide-indexed-sync-");
    try {
      const relativePath = "Finance/InvoiceCalc.gx";
      const absolutePath = path.join(tempRoot, relativePath);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, "// initial\n", "utf8");

      const indexPath = path.join(tempRoot, ".gx_index.json");
      const initialIndex: MirrorIndexEntry[] = [
        {
          type: "Procedure",
          name: "InvoiceCalc",
          part: "Source",
          path: relativePath,
          parentPath: "Finance",
          containerPath: "Finance/InvoiceCalc",
        },
      ];
      const initialIndexRaw = JSON.stringify(initialIndex, null, 2);
      fs.writeFileSync(indexPath, initialIndexRaw, "utf8");

      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 25,
      });
      await GxUriParser.loadMirrorIndexAsync(tempRoot);

      let readIndexCalls = 0;
      let syncWriteIndexCalls = 0;
      let asyncWriteIndexCalls = 0;
      let syncTrackedWriteCalls = 0;
      let asyncTrackedWriteCalls = 0;
      let loadMirrorIndexCalls = 0;

      const svc = shadowService as any;
      const origReadCurrent = svc.readCurrentMirrorIndex;
      const origWriteIndex = svc.writeMirrorIndex;
      const origWriteIndexAsync = svc.writeMirrorIndexAsync;
      const origWriteTracked = svc.writeTrackedFile;
      const origWriteTrackedAsync = svc.writeTrackedFileAsync;
      const origLoadMirrorIndex = GxUriParser.loadMirrorIndex;

      svc.readCurrentMirrorIndex = function (...args: unknown[]) {
        readIndexCalls++;
        return origReadCurrent.apply(this, args);
      };
      svc.writeMirrorIndex = function (...args: unknown[]) {
        syncWriteIndexCalls++;
        return origWriteIndex.apply(this, args);
      };
      svc.writeMirrorIndexAsync = function (...args: unknown[]) {
        asyncWriteIndexCalls++;
        return origWriteIndexAsync.apply(this, args);
      };
      svc.writeTrackedFile = function (...args: unknown[]) {
        syncTrackedWriteCalls++;
        return origWriteTracked.apply(this, args);
      };
      svc.writeTrackedFileAsync = function (...args: unknown[]) {
        asyncTrackedWriteCalls++;
        return origWriteTrackedAsync.apply(this, args);
      };
      GxUriParser.loadMirrorIndex = function (...args: Parameters<typeof GxUriParser.loadMirrorIndex>) {
        loadMirrorIndexCalls++;
        return origLoadMirrorIndex.apply(this, args);
      };

      try {
        const uri = vscode.Uri.parse("gxkb18:/Procedure/InvoiceCalc.gx");
        const updatedContent = Buffer.from("// updated body\nMsg('ok')\n", "utf8");
        const writtenPath = await shadowService.syncToDisk(uri, updatedContent, "Source");
        await shadowService.flushMirrorIndex();

        assert.strictEqual(writtenPath, absolutePath);
        assert.strictEqual(fs.readFileSync(absolutePath, "utf8"), "// updated body\nMsg('ok')\n");
        assert.strictEqual(asyncTrackedWriteCalls, 1, "must write .gx file via writeTrackedFileAsync");
        assert.strictEqual(syncTrackedWriteCalls, 0, "must not call synchronous writeTrackedFile");
        assert.strictEqual(readIndexCalls, 0, "must not read .gx_index.json for already indexed object");
        assert.strictEqual(syncWriteIndexCalls, 0, "must not synchronously write .gx_index.json");
        assert.strictEqual(asyncWriteIndexCalls, 0, "must not asynchronously rewrite unchanged .gx_index.json");
        assert.strictEqual(loadMirrorIndexCalls, 0, "must not reload .gx_index.json from disk");
        assert.strictEqual(fs.readFileSync(indexPath, "utf8"), initialIndexRaw);

        // Fallback directory Procedure/ must not be created when indexedPath exists.
        assert.strictEqual(
          fs.existsSync(path.join(tempRoot, "Procedure")),
          false,
          "must not create fallbackDir when indexedPath is present",
        );

        // Self-written .gx file must still be ignored by file watcher, and .gx_index.json must never be hashed/cached.
        assert.strictEqual(shadowService.shouldIgnore(absolutePath), true);
        assert.strictEqual(svc._fileHashes.has(indexPath), false);
        assert.strictEqual(svc._fileContentCache.has(indexPath), false);
      } finally {
        GxUriParser.loadMirrorIndex = origLoadMirrorIndex;
      }
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("adding new entries via syncToDisk and ensureMirrorPartFile updates in-memory index immediately and coalesces burst writes", async () => {
    const tempRoot = makeTempDir("nexus-ide-burst-coalesce-");
    try {
      const sourceRelPath = "Sales/OrderSave.gx";
      const sourceAbsPath = path.join(tempRoot, sourceRelPath);
      fs.mkdirSync(path.dirname(sourceAbsPath), { recursive: true });
      fs.writeFileSync(sourceAbsPath, "// source\n", "utf8");

      const indexPath = path.join(tempRoot, ".gx_index.json");
      fs.writeFileSync(
        indexPath,
        JSON.stringify(
          [
            {
              type: "Procedure",
              name: "OrderSave",
              part: "Source",
              path: sourceRelPath,
              parentPath: "Sales",
              containerPath: "Sales/OrderSave",
            },
          ],
          null,
          2,
        ),
        "utf8",
      );

      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 60,
      });
      await GxUriParser.loadMirrorIndexAsync(tempRoot);

      let readIndexCalls = 0;
      let syncWriteIndexCalls = 0;
      let asyncWriteIndexCalls = 0;
      let loadMirrorIndexCalls = 0;

      const svc = shadowService as any;
      const origReadCurrent = svc.readCurrentMirrorIndex;
      const origWriteIndex = svc.writeMirrorIndex;
      const origWriteIndexAsync = svc.writeMirrorIndexAsync;
      const origLoadMirrorIndex = GxUriParser.loadMirrorIndex;

      svc.readCurrentMirrorIndex = function (...args: unknown[]) {
        readIndexCalls++;
        return origReadCurrent.apply(this, args);
      };
      svc.writeMirrorIndex = function (...args: unknown[]) {
        syncWriteIndexCalls++;
        return origWriteIndex.apply(this, args);
      };
      svc.writeMirrorIndexAsync = function (...args: unknown[]) {
        asyncWriteIndexCalls++;
        return origWriteIndexAsync.apply(this, args);
      };
      GxUriParser.loadMirrorIndex = function (...args: Parameters<typeof GxUriParser.loadMirrorIndex>) {
        loadMirrorIndexCalls++;
        return origLoadMirrorIndex.apply(this, args);
      };

      try {
        // 1. Part switch via ensureMirrorPartFile (synchronous return, no .gx_index.json disk read/write)
        const rulesPath = shadowService.ensureMirrorPartFile(
          { type: "Procedure", name: "OrderSave" },
          "Rules",
        );
        assert.strictEqual(rulesPath, path.join(tempRoot, "Sales", "OrderSave.Rules.gx"));
        assert.strictEqual(
          GxUriParser.findMirrorPath("Procedure", "OrderSave", "Rules"),
          rulesPath,
          "ensureMirrorPartFile entry must be immediately visible in GxUriParser.findMirrorPath",
        );
        const parsedRules = GxUriParser.parse(vscode.Uri.file(rulesPath!));
        assert.strictEqual(parsedRules?.type, "Procedure");
        assert.strictEqual(parsedRules?.name, "OrderSave");
        assert.strictEqual(parsedRules?.part, "Rules");

        // 2. Rapid burst of new entries via syncToDisk within the debounce window
        const newUris = [
          vscode.Uri.parse("gxkb18:/Procedure/ZetaNew.gx"),
          vscode.Uri.parse("gxkb18:/Procedure/AlphaNew.gx"),
          vscode.Uri.parse("gxkb18:/Procedure/MiddleNew.gx"),
        ];
        const syncedPaths = await Promise.all(
          newUris.map((uri) =>
            shadowService.syncToDisk(uri, Buffer.from("// new proc\n", "utf8"), "Source"),
          ),
        );

        for (let i = 0; i < newUris.length; i++) {
          assert.ok(syncedPaths[i]);
          const parsed = GxUriParser.parse(vscode.Uri.file(syncedPaths[i]!));
          assert.ok(parsed);
          assert.strictEqual(
            GxUriParser.findMirrorPath(parsed!.type, parsed!.name, parsed!.part),
            syncedPaths[i],
            "syncToDisk entry must be immediately visible before disk flush",
          );
        }

        // Before debounce expires, zero writes have run yet.
        assert.strictEqual(asyncWriteIndexCalls, 0);
        assert.strictEqual(readIndexCalls, 0);
        assert.strictEqual(syncWriteIndexCalls, 0);
        assert.strictEqual(loadMirrorIndexCalls, 0);

        // Wait for debounce window + flush completion.
        await new Promise((resolve) => setTimeout(resolve, 140));
        await shadowService.flushMirrorIndex();

        assert.strictEqual(
          asyncWriteIndexCalls,
          1,
          `rapid burst must coalesce into a single writeMirrorIndexAsync call, got ${asyncWriteIndexCalls}`,
        );
        assert.strictEqual(readIndexCalls, 0);
        assert.strictEqual(syncWriteIndexCalls, 0);
        assert.strictEqual(loadMirrorIndexCalls, 0);

        const persisted = JSON.parse(fs.readFileSync(indexPath, "utf8")) as MirrorIndexEntry[];
        const collator = new Intl.Collator(undefined, { sensitivity: "base" });
        const persistedPaths = persisted.map((entry) => entry.path);
        const expectedSortedPaths = persistedPaths.slice().sort((a, b) => collator.compare(a, b));
        assert.deepStrictEqual(persistedPaths, expectedSortedPaths, "persisted index must preserve Intl.Collator sort order");
        assert.strictEqual(persisted.length, 5);
        assert.ok(persistedPaths.includes("Sales/OrderSave.Rules.gx"));
        assert.ok(persistedPaths.includes("Procedure/AlphaNew.gx"));
        assert.ok(persistedPaths.includes("Procedure/MiddleNew.gx"));
        assert.ok(persistedPaths.includes("Procedure/ZetaNew.gx"));

        // .gx_index.json must never enter _fileHashes or _fileContentCache.
        assert.strictEqual(svc._fileHashes.has(indexPath), false);
        assert.strictEqual(svc._fileContentCache.has(indexPath), false);
      } finally {
        GxUriParser.loadMirrorIndex = origLoadMirrorIndex;
      }
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("flushMirrorIndex immediately persists pending entries without waiting for debounce timer", async () => {
    const tempRoot = makeTempDir("nexus-ide-explicit-flush-");
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
        indexFlushDebounceMs: 10000,
      });

      const uri = vscode.Uri.parse("gxkb18:/Procedure/FlushNow.gx");
      await shadowService.syncToDisk(uri, Buffer.from("// flush me\n", "utf8"), "Source");

      const indexPath = path.join(tempRoot, ".gx_index.json");
      assert.strictEqual(
        fs.existsSync(indexPath),
        false,
        "debounced write should not have flushed immediately with 10s debounce",
      );

      await shadowService.flushMirrorIndex();

      assert.strictEqual(fs.existsSync(indexPath), true, "flushMirrorIndex must persist pending entries");
      const persisted = JSON.parse(fs.readFileSync(indexPath, "utf8")) as MirrorIndexEntry[];
      assert.strictEqual(persisted.length, 1);
      assert.strictEqual(persisted[0].name, "FlushNow");
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("resetMirrorWorkspace and materializeWorkspaceWithProgress cancel pending debounced flushes", async () => {
    // 1. resetMirrorWorkspace cancels pending flush so stale snapshot does not recreate .gx_index.json
    const resetRoot = makeTempDir("nexus-ide-reset-cancel-");
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", resetRoot, {
        indexFlushDebounceMs: 40,
      });
      await shadowService.syncToDisk(
        vscode.Uri.parse("gxkb18:/Procedure/StaleBeforeReset.gx"),
        Buffer.from("// stale\n", "utf8"),
        "Source",
      );

      shadowService.resetMirrorWorkspace();
      assert.strictEqual(GxUriParser.getMirrorIndexSnapshot().length, 0);

      await new Promise((resolve) => setTimeout(resolve, 100));
      await shadowService.flushMirrorIndex();

      assert.strictEqual(
        fs.existsSync(path.join(resetRoot, ".gx_index.json")),
        false,
        "cancelled pending flush must not recreate .gx_index.json after resetMirrorWorkspace",
      );
    } finally {
      cleanupTempDir(resetRoot);
    }

    // 2. materializeWorkspaceWithProgress cancels pending flush so stale snapshot does not overwrite fresh materialization
    const matRoot = makeTempDir("nexus-ide-mat-cancel-");
    try {
      const shadowService = new GxShadowService("http://127.0.0.1:1", matRoot, {
        indexFlushDebounceMs: 40,
      });
      await shadowService.syncToDisk(
        vscode.Uri.parse("gxkb18:/Procedure/StaleBeforeMaterialize.gx"),
        Buffer.from("// stale\n", "utf8"),
        "Source",
      );

      const provider = {
        listObjects: async () => ({
          results: [
            {
              name: "FreshProc",
              type: "Procedure",
              parent: "Root Module",
              parentPath: "",
              path: "FreshProc",
            },
          ],
          hasMore: false,
        }),
        browseObjects: async () => [],
      } as unknown as GxFileSystemProvider;

      await shadowService.materializeWorkspaceWithProgress(provider);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await shadowService.flushMirrorIndex();

      const persisted = JSON.parse(
        fs.readFileSync(path.join(matRoot, ".gx_index.json"), "utf8"),
      ) as MirrorIndexEntry[];
      assert.deepStrictEqual(
        persisted.map((e) => e.name),
        ["FreshProc"],
        "stale pending flush must not overwrite fresh materialization index",
      );
    } finally {
      cleanupTempDir(matRoot);
    }
  });

  test("regression benchmark: syncToDisk on already indexed objects stays non-blocking across 1,000, 5,000, and 15,000 entries", async function () {
    this.timeout(30000);

    for (const entryCount of [1000, 5000, 15000]) {
      const tempRoot = makeTempDir(`nexus-ide-bench-${entryCount}-`);
      try {
        const entries = buildSeedEntries(entryCount);
        const target = entries[Math.floor(entryCount / 2)];
        const targetAbsPath = path.join(tempRoot, target.path);
        fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
        fs.writeFileSync(targetAbsPath, "// seed\n", "utf8");
        fs.writeFileSync(path.join(tempRoot, ".gx_index.json"), JSON.stringify(entries, null, 2), "utf8");

        const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot, {
          indexFlushDebounceMs: 50,
        });
        await GxUriParser.loadMirrorIndexAsync(tempRoot);

        const uri = vscode.Uri.parse(`gxkb18:/Procedure/${target.name}.gx`);
        const payload = Buffer.from("// benchmark save\nMsg('fast')\n", "utf8");

        // Warmup
        await shadowService.syncToDisk(uri, payload, "Source");

        const blockingSamplesMs: number[] = [];
        for (let iter = 0; iter < 15; iter++) {
          const startedAt = performance.now();
          const pending = shadowService.syncToDisk(uri, payload, "Source");
          const syncBlockingMs = performance.now() - startedAt;
          blockingSamplesMs.push(syncBlockingMs);
          await pending;
        }

        blockingSamplesMs.sort((a, b) => a - b);
        const medianMs = blockingSamplesMs[Math.floor(blockingSamplesMs.length / 2)];
        assert.ok(
          medianMs < 1.0,
          `expected median syncToDisk event-loop blocking < 1 ms at ${entryCount} entries, got ${medianMs.toFixed(3)} ms`,
        );
      } finally {
        cleanupTempDir(tempRoot);
      }
    }
  });
});
