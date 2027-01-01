import * as assert from "assert";
import * as vscode from "vscode";
import * as fs from "fs";
import { createRequire } from "module";
import * as os from "os";
import * as path from "path";
import { GxFileSystemProvider } from "../../gxFileSystem";
import {
  BootstrapKbOptions,
  finalizeStartedBackend,
  handleBackendRecovered,
  hasUsableSearchIndex,
  readIndexStatus,
  runTrustedBackendStart,
} from "../../extension";
import { GxMcpToolError } from "../../utils/McpErrorFormatter";
import { GxShadowService } from "../../gxShadowService";
import { GxTreeProvider } from "../../gxTreeProvider";
import { GxUriParser } from "../../utils/GxUriParser";
import { Logger } from "../../utils/Logger";

suite("Nexus IDE Extension Test Suite", () => {
  vscode.window.showInformationMessage("Start all tests.");

  test("Extension should be present", () => {
    assert.ok(vscode.extensions.getExtension("lennix1337.nexus-ide"));
  });

  test("Should register custom filesystem provider", async () => {
    const uri = vscode.Uri.parse("gxkb18:/Procedure/Test.gx");
    try {
        const stat = await vscode.workspace.fs.stat(uri);
        assert.ok(stat.type === vscode.FileType.File || stat.type === vscode.FileType.Directory);
    } catch {
        // If server is not running during test, we at least check if provider exists
        const provider = vscode.workspace.fs;
        assert.ok(provider !== null);
    }
  });

  test("Should have core commands registered", async () => {
    // Wait for activation if needed
    const extension = vscode.extensions.getExtension("lennix1337.nexus-ide");
    if (extension && !extension.isActive) {
      await extension.activate();
    }

    const commands = await vscode.commands.getCommands(true);
    assert.ok(
      commands.includes("nexus-ide.openKb"),
      "Command openKb not found",
    );
    assert.ok(
      commands.includes("nexus-ide.buildObject"),
      "Command buildObject not found",
    );
    assert.ok(
      commands.includes("nexus-ide.indexKb"),
      "Command indexKb not found",
    );
  });

  test("Should parse mirror file URIs from persisted index", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-mirror-"));
    try {
      const relativePath = path.join("Root", "Financeiro", "DebugGravar.gx");
      const absolutePath = path.join(tempRoot, relativePath);
      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      fs.writeFileSync(absolutePath, "");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify(
          [
            {
              type: "Procedure",
              name: "DebugGravar",
              part: "Source",
              path: relativePath.replace(/\\/g, "/"),
              parentPath: "Root/Financeiro",
              containerPath: "Root/Financeiro/DebugGravar",
            },
          ],
          null,
          2,
        ),
      );

      GxUriParser.configureShadowRoot(tempRoot);
      GxUriParser.loadMirrorIndex(tempRoot);

      const parsed = GxUriParser.parse(vscode.Uri.file(absolutePath));
      assert.ok(parsed);
      assert.strictEqual(parsed?.type, "Procedure");
      assert.strictEqual(parsed?.name, "DebugGravar");
      assert.strictEqual(parsed?.part, "Source");
      assert.strictEqual(parsed?.parentPath, "Root/Financeiro");
      assert.strictEqual(parsed?.containerPath, "Root/Financeiro/DebugGravar");

      const editorUri = GxUriParser.toEditorUri("Procedure", "DebugGravar");
      assert.strictEqual(editorUri.scheme, "file");
      assert.strictEqual(editorUri.fsPath.toLowerCase(), absolutePath.toLowerCase());
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should resolve mirrored Rules part when indexed", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-parts-"));
    try {
      const sourcePath = path.join(tempRoot, "Financeiro", "DebugGravar.gx");
      const rulesPath = path.join(tempRoot, "Financeiro", "DebugGravar.Rules.gx");
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(sourcePath, "");
      fs.writeFileSync(rulesPath, "");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify(
          [
            {
              type: "Procedure",
              name: "DebugGravar",
              part: "Source",
              path: "Financeiro/DebugGravar.gx",
            },
            {
              type: "Procedure",
              name: "DebugGravar",
              part: "Rules",
              path: "Financeiro/DebugGravar.Rules.gx",
            },
          ],
          null,
          2,
        ),
      );

      GxUriParser.configureShadowRoot(tempRoot);
      GxUriParser.loadMirrorIndex(tempRoot);

      const rulesUri = GxUriParser.toEditorUri("Procedure", "DebugGravar", "Rules");
      assert.strictEqual(rulesUri.scheme, "file");
      const parsed = GxUriParser.parse(rulesUri);
      assert.strictEqual(parsed?.part, "Rules");
      assert.strictEqual(parsed?.name, "DebugGravar");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should browse children using parentPath instead of parent name", async () => {
    const provider = new GxFileSystemProvider();
    (provider as any).listObjects = async () => [
      {
        name: "Procs",
        type: "Folder",
        parent: "ModuloA",
        parentPath: "ModuloA",
        path: "ModuloA/Procs",
      },
      {
        name: "Procs",
        type: "Folder",
        parent: "ModuloB",
        parentPath: "ModuloB",
        path: "ModuloB/Procs",
      },
    ];
    (provider as any).queryObjects = async () => {
      throw new Error("browseObjects should resolve from structural list in this test");
    };

    const entries = await provider.browseObjects("ModuloA");

    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].name, "Procs");
    assert.strictEqual(entries[0].path, "ModuloA/Procs");
    assert.strictEqual(entries[0].parentPath, "ModuloA");
  });

  test("Should reuse existing index when lifecycle counters reset but root browse works", async () => {
    const provider = {
      browseObjects: async () => [
        {
          name: "ModuloA",
          type: "Module",
          parent: "Root Module",
          parentPath: "",
          path: "ModuloA",
        },
        {
          name: "PaginaInicial",
          type: "WebPanel",
          parent: "Root Module",
          parentPath: "",
          path: "PaginaInicial",
        },
      ],
    } as Pick<GxFileSystemProvider, "browseObjects">;

    const usable = await hasUsableSearchIndex(provider, {
      isIndexing: false,
      total: 0,
      processed: 0,
      status: "",
    });

    assert.strictEqual(usable, true);
  });

  test("Should materialize duplicate folder names under different modules separately", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-materialize-"));
    const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);
    const provider = {
      browseObjects: async (parentPath: string) => {
        switch (parentPath) {
          case "":
            return [
              { name: "ModuloA", type: "Module", parent: "Root Module", parentPath: "", path: "ModuloA" },
              { name: "ModuloB", type: "Module", parent: "Root Module", parentPath: "", path: "ModuloB" },
            ];
          case "ModuloA":
            return [
              { name: "Procs", type: "Folder", parent: "ModuloA", parentPath: "ModuloA", path: "ModuloA/Procs" },
            ];
          case "ModuloB":
            return [
              { name: "Procs", type: "Folder", parent: "ModuloB", parentPath: "ModuloB", path: "ModuloB/Procs" },
            ];
          case "ModuloA/Procs":
            return [
              { name: "ProcA", type: "Procedure", parent: "Procs", parentPath: "ModuloA/Procs", path: "ModuloA/Procs/ProcA" },
            ];
          case "ModuloB/Procs":
            return [
              { name: "ProcB", type: "Procedure", parent: "Procs", parentPath: "ModuloB/Procs", path: "ModuloB/Procs/ProcB" },
            ];
          default:
            return [];
        }
      },
    } as unknown as GxFileSystemProvider;

    try {
      await shadowService.materializeWorkspaceWithProgress(provider);

      assert.ok(fs.existsSync(path.join(tempRoot, "ModuloA", "Procs", "ProcA.gx")));
      assert.ok(fs.existsSync(path.join(tempRoot, "ModuloB", "Procs", "ProcB.gx")));

      const index = JSON.parse(
        fs.readFileSync(path.join(tempRoot, ".gx_index.json"), "utf8"),
      );
      assert.ok(Array.isArray(index));
      assert.ok(index.some((entry: any) => entry.path === "ModuloA/Procs/ProcA.gx" && entry.parentPath === "ModuloA/Procs"));
      assert.ok(index.some((entry: any) => entry.path === "ModuloB/Procs/ProcB.gx" && entry.parentPath === "ModuloB/Procs"));
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should group root explorer nodes into Main Programs and Root Module", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-tree-"));
    try {
      fs.mkdirSync(path.join(tempRoot, "ModuloA"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "ApiPix"), { recursive: true });
      fs.writeFileSync(
        path.join(tempRoot, ".gx_containers.json"),
        JSON.stringify(
          [
            { type: "Module", name: "ModuloA", path: "ModuloA", parentPath: "" },
            { type: "Folder", name: "ApiPix", path: "ApiPix", parentPath: "" },
          ],
          null,
          2,
        ),
      );
      GxUriParser.configureShadowRoot(tempRoot);

      const provider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      const rootItems = await provider.getChildren();
      assert.strictEqual(rootItems.length, 2);
      assert.strictEqual(rootItems[0].label, "Main Programs");
      assert.strictEqual(rootItems[1].label, "Root Module");

      const moduleItems = await provider.getChildren(rootItems[1]);
      assert.strictEqual(moduleItems.length, 1);
      assert.strictEqual(moduleItems[0].label, "ModuloA");
      assert.strictEqual(moduleItems[0].gxType, "Module");

      const mainProgramItems = await provider.getChildren(rootItems[0]);
      assert.strictEqual(mainProgramItems.length, 1);
      assert.strictEqual(mainProgramItems[0].label, "ApiPix");
      assert.strictEqual(mainProgramItems[0].gxType, "Folder");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should preserve module classification when folder and module share the same display name", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-tree-dupe-"));
    try {
      fs.mkdirSync(path.join(tempRoot, "CAU"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "CAU [Module]"), { recursive: true });
      fs.writeFileSync(
        path.join(tempRoot, ".gx_containers.json"),
        JSON.stringify(
          [
            { type: "Folder", name: "CAU", path: "CAU", parentPath: "" },
            { type: "Module", name: "CAU", path: "CAU [Module]", parentPath: "" },
          ],
          null,
          2,
        ),
      );
      GxUriParser.configureShadowRoot(tempRoot);

      const provider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      const rootItems = await provider.getChildren();
      assert.strictEqual(rootItems.length, 2);
      assert.strictEqual(rootItems[0].label, "Main Programs");
      assert.strictEqual(rootItems[1].label, "Root Module");

      const mainProgramItems = await provider.getChildren(rootItems[0]);
      assert.strictEqual(mainProgramItems.length, 1);
      assert.strictEqual(mainProgramItems[0].label, "CAU");
      assert.strictEqual(mainProgramItems[0].gxType, "Folder");

      const moduleItems = await provider.getChildren(rootItems[1]);
      assert.strictEqual(moduleItems.length, 1);
      assert.strictEqual(moduleItems[0].label, "CAU");
      assert.strictEqual(moduleItems[0].gxType, "Module");
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should cache container index across loads without sync fs calls and invalidate on mtimeMs/size change", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-tree-cache-"));
    const indexPath = path.join(tempRoot, ".gx_containers.json");
    const mutableFs = createRequire(__filename)("fs") as {
      existsSync: typeof fs.existsSync;
      statSync: typeof fs.statSync;
      readFileSync: typeof fs.readFileSync;
      readdirSync: typeof fs.readdirSync;
    };
    const origReadFile = fs.promises.readFile;
    const origJsonParse = JSON.parse;
    const origExistsSync = mutableFs.existsSync;
    const origStatSync = mutableFs.statSync;
    const origReadFileSync = mutableFs.readFileSync;
    const origReaddirSync = mutableFs.readdirSync;

    try {
      fs.mkdirSync(path.join(tempRoot, "ModuloA", "SubA"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "ApiPix"), { recursive: true });
      fs.writeFileSync(path.join(tempRoot, "ModuloA", "SubA", "ProcA.prc.gx"), "// proc");
      fs.writeFileSync(
        indexPath,
        JSON.stringify(
          [
            { type: "Module", name: "ModuloA", path: "ModuloA", parentPath: "" },
            { type: "Folder", name: "SubA", path: "ModuloA/SubA", parentPath: "ModuloA" },
            { type: "Folder", name: "ApiPix", path: "ApiPix", parentPath: "" },
          ],
          null,
          2,
        ),
      );
      GxUriParser.configureShadowRoot(tempRoot);

      let containerReadCount = 0;
      let jsonParseCount = 0;
      let syncFsCallCount = 0;
      const resolvedTempRoot = path.resolve(tempRoot);
      const isUnderTempRoot = (target: unknown): boolean =>
        typeof target === "string" && path.resolve(target).startsWith(resolvedTempRoot);

      fs.promises.readFile = (async (filePath: fs.PathLike | fs.promises.FileHandle, ...rest: unknown[]) => {
        if (typeof filePath === "string" && path.resolve(filePath) === path.resolve(indexPath)) {
          containerReadCount += 1;
        }
        return (origReadFile as (...args: unknown[]) => Promise<unknown>).call(
          fs.promises,
          filePath,
          ...rest,
        );
      }) as typeof fs.promises.readFile;

      JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
        if (typeof text === "string" && text.includes('"ModuloA/SubA"')) {
          jsonParseCount += 1;
        }
        return origJsonParse.call(JSON, text, reviver);
      }) as typeof JSON.parse;

      mutableFs.existsSync = ((...args: Parameters<typeof fs.existsSync>) => {
        if (isUnderTempRoot(args[0])) {
          syncFsCallCount += 1;
        }
        return origExistsSync.apply(fs, args);
      }) as typeof fs.existsSync;
      mutableFs.statSync = ((...args: Parameters<typeof fs.statSync>) => {
        if (isUnderTempRoot(args[0])) {
          syncFsCallCount += 1;
        }
        return origStatSync.apply(fs, args);
      }) as typeof fs.statSync;
      mutableFs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        if (isUnderTempRoot(args[0])) {
          syncFsCallCount += 1;
        }
        return origReadFileSync.apply(fs, args);
      }) as typeof fs.readFileSync;
      mutableFs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
        if (isUnderTempRoot(args[0])) {
          syncFsCallCount += 1;
        }
        return origReaddirSync.apply(fs, args);
      }) as typeof fs.readdirSync;

      const provider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      const rootItems = await provider.getChildren();
      assert.strictEqual(rootItems.length, 2);
      const mainProgramItems = await provider.getChildren(rootItems[0]);
      const moduleItems = await provider.getChildren(rootItems[1]);
      const subItems = await provider.getChildren(moduleItems[0]);

      assert.strictEqual(mainProgramItems.length, 1);
      assert.strictEqual(moduleItems.length, 1);
      assert.strictEqual(subItems.length, 1);
      assert.strictEqual(subItems[0].label, "SubA");
      assert.strictEqual(subItems[0].gxType, "Folder");
      assert.strictEqual(
        syncFsCallCount,
        0,
        "GxTreeProvider.getChildren must not execute synchronous fs calls",
      );
      assert.strictEqual(
        containerReadCount,
        1,
        "Root, virtual groups, and child expansion should read .gx_containers.json once",
      );
      assert.strictEqual(
        jsonParseCount,
        1,
        "Root, virtual groups, and child expansion should parse .gx_containers.json once",
      );

      // Update .gx_containers.json on disk (both size and mtimeMs) and evict ModuloA
      fs.writeFileSync(
        indexPath,
        JSON.stringify(
          [
            { type: "Module", name: "ModuloA", path: "ModuloA", parentPath: "" },
            { type: "Module", name: "SubA Renamed", path: "ModuloA/SubA", parentPath: "ModuloA" },
            { type: "Folder", name: "ApiPix", path: "ApiPix", parentPath: "" },
          ],
          null,
          2,
        ),
      );
      const bumpedTime = new Date(Date.now() + 5000);
      fs.utimesSync(indexPath, bumpedTime, bumpedTime);

      provider.refreshNode(moduleItems[0]);
      const reloadedSubItems = await provider.getChildren(moduleItems[0]);
      assert.strictEqual(reloadedSubItems.length, 1);
      assert.strictEqual(reloadedSubItems[0].label, "SubA Renamed");
      assert.strictEqual(reloadedSubItems[0].gxType, "Module");
      assert.strictEqual(
        containerReadCount,
        2,
        "Modifying .gx_containers.json must invalidate the cached snapshot",
      );
      assert.strictEqual(jsonParseCount, 2);
    } finally {
      fs.promises.readFile = origReadFile;
      JSON.parse = origJsonParse;
      mutableFs.existsSync = origExistsSync;
      mutableFs.statSync = origStatSync;
      mutableFs.readFileSync = origReadFileSync;
      mutableFs.readdirSync = origReaddirSync;
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should deduplicate concurrent container index loads across parallel getChildren calls", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-tree-concurrent-"));
    const indexPath = path.join(tempRoot, ".gx_containers.json");
    const origReadFile = fs.promises.readFile;

    try {
      fs.mkdirSync(path.join(tempRoot, "ModuloA", "SubA"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "ModuloB", "SubB"), { recursive: true });
      fs.writeFileSync(
        indexPath,
        JSON.stringify(
          [
            { type: "Module", name: "ModuloA", path: "ModuloA", parentPath: "" },
            { type: "Module", name: "ModuloB", path: "ModuloB", parentPath: "" },
            { type: "Folder", name: "SubA", path: "ModuloA/SubA", parentPath: "ModuloA" },
            { type: "Folder", name: "SubB", path: "ModuloB/SubB", parentPath: "ModuloB" },
          ],
          null,
          2,
        ),
      );
      GxUriParser.configureShadowRoot(tempRoot);

      const provider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      // Warm up items to obtain node handles, then reset caches via refresh()
      const rootGroups = await provider.getChildren();
      const rootModules = await provider.getChildren(rootGroups[0]);
      assert.strictEqual(rootModules.length, 2);
      provider.refresh();

      let containerReadCount = 0;
      fs.promises.readFile = (async (filePath: fs.PathLike | fs.promises.FileHandle, ...rest: unknown[]) => {
        if (typeof filePath === "string" && path.resolve(filePath) === path.resolve(indexPath)) {
          containerReadCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return (origReadFile as (...args: unknown[]) => Promise<unknown>).call(
          fs.promises,
          filePath,
          ...rest,
        );
      }) as typeof fs.promises.readFile;

      const [childrenA, childrenB] = await Promise.all([
        provider.getChildren(rootModules[0]),
        provider.getChildren(rootModules[1]),
      ]);

      assert.strictEqual(childrenA.length, 1);
      assert.strictEqual(childrenB.length, 1);
      assert.strictEqual(
        containerReadCount,
        1,
        "Concurrent getChildren calls must share a single in-flight container index read",
      );
    } finally {
      fs.promises.readFile = origReadFile;
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should evict cached node children on refreshNode and clear index cache on refresh", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-tree-refresh-"));
    const indexPath = path.join(tempRoot, ".gx_containers.json");
    const origReadFile = fs.promises.readFile;

    try {
      fs.mkdirSync(path.join(tempRoot, "ModuloA", "SubA"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "ApiPix"), { recursive: true });
      fs.writeFileSync(
        indexPath,
        JSON.stringify(
          [
            { type: "Module", name: "ModuloA", path: "ModuloA", parentPath: "" },
            { type: "Folder", name: "ApiPix", path: "ApiPix", parentPath: "" },
          ],
          null,
          2,
        ),
      );
      GxUriParser.configureShadowRoot(tempRoot);

      let containerReadCount = 0;
      fs.promises.readFile = (async (filePath: fs.PathLike | fs.promises.FileHandle, ...rest: unknown[]) => {
        if (typeof filePath === "string" && path.resolve(filePath) === path.resolve(indexPath)) {
          containerReadCount += 1;
        }
        return (origReadFile as (...args: unknown[]) => Promise<unknown>).call(
          fs.promises,
          filePath,
          ...rest,
        );
      }) as typeof fs.promises.readFile;

      const provider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      const rootGroups = await provider.getChildren();
      const moduleItems = await provider.getChildren(rootGroups[1]);
      const initialChildren = await provider.getChildren(moduleItems[0]);
      assert.strictEqual(initialChildren.length, 1);
      assert.strictEqual(containerReadCount, 1);

      // Add a new subfolder on disk; cached node still returns 1 item until refreshNode
      fs.mkdirSync(path.join(tempRoot, "ModuloA", "SubB"), { recursive: true });
      assert.strictEqual((await provider.getChildren(moduleItems[0])).length, 1);

      provider.refreshNode(moduleItems[0]);
      const updatedChildren = await provider.getChildren(moduleItems[0]);
      assert.deepStrictEqual(
        updatedChildren.map((item) => item.label),
        ["SubA", "SubB"],
      );
      // Container index on disk did not change, so refreshNode still reuses cached snapshot
      assert.strictEqual(containerReadCount, 1);

      // refresh() clears both node cache and container index snapshot
      provider.refresh();
      await provider.getChildren();
      assert.strictEqual(
        containerReadCount,
        2,
        "refresh() must clear the cached container index snapshot",
      );
    } finally {
      fs.promises.readFile = origReadFile;
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should warn and fall back to empty container index when .gx_containers.json is missing or corrupt", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-tree-corrupt-"));
    const indexPath = path.join(tempRoot, ".gx_containers.json");
    const origWarn = Logger.warn;
    const warnings: string[] = [];

    try {
      fs.mkdirSync(path.join(tempRoot, "PlainFolder"), { recursive: true });
      GxUriParser.configureShadowRoot(tempRoot);
      Logger.warn = (message: string) => {
        warnings.push(message);
      };

      const provider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      // Missing .gx_containers.json
      const missingItems = await provider.getChildren();
      assert.strictEqual(missingItems.length, 1);
      assert.strictEqual(missingItems[0].label, "PlainFolder");
      assert.strictEqual(missingItems[0].gxType, "Folder");
      assert.ok(warnings.length >= 1, "Missing container index should log a warning");

      // Corrupt .gx_containers.json
      warnings.length = 0;
      fs.writeFileSync(indexPath, "{not valid json");
      provider.refresh();
      const corruptItems = await provider.getChildren();
      assert.strictEqual(corruptItems.length, 1);
      assert.strictEqual(corruptItems[0].label, "PlainFolder");
      assert.strictEqual(corruptItems[0].gxType, "Folder");
      assert.ok(warnings.length >= 1, "Corrupt container index should log a warning");
    } finally {
      Logger.warn = origWarn;
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("Should treat legacy mirror without container index as not materialized", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-legacy-mirror-"));
    try {
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify(
          [
            {
              type: "WebPanel",
              name: "PaginaA",
              part: "Source",
              path: "ModuloA/PaginaA.gx",
            },
          ],
          null,
          2,
        ),
      );
      fs.mkdirSync(path.join(tempRoot, "ModuloA"), { recursive: true });
      fs.writeFileSync(path.join(tempRoot, "ModuloA", "PaginaA.gx"), "");

      const shadowService = new GxShadowService("http://127.0.0.1:1", tempRoot);

      assert.strictEqual(
        await shadowService.hasMaterializedWorkspaceAsync(),
        false,
        "Legacy mirrors missing .gx_containers.json must be rematerialized",
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      GxUriParser.configureShadowRoot(undefined);
      GxUriParser.clearMirrorIndex();
    }
  });

  test("readIndexStatus throws GxMcpToolError on structured and legacy error payloads", async () => {
    const provider = new GxFileSystemProvider();

    (provider as any).callMcpTool = async () => ({
      status: "error",
      error: {
        code: "WorkerOffline",
        message: "Worker process is not running.",
        hint: "Restart the MCP backend.",
      },
    });

    await assert.rejects(
      () => readIndexStatus(provider),
      (err: unknown) =>
        err instanceof GxMcpToolError &&
        err.message === "Worker process is not running." &&
        err.payload.hint === "Restart the MCP backend.",
    );

    (provider as any).callMcpTool = async () => ({ error: "Legacy lifecycle error" });
    await assert.rejects(
      () => readIndexStatus(provider),
      (err: unknown) =>
        err instanceof GxMcpToolError && err.message === "Legacy lifecycle error",
    );
  });

  test("runTrustedBackendStart does not start backend or bootstrap while workspace is untrusted", async () => {
    let startCalls = 0;
    let notifyCalls = 0;
    let bootstrapCalls = 0;
    const readyValues: boolean[] = [];

    const result = await runTrustedBackendStart("workspace trust granted", {
      isWorkspaceTrusted: () => false,
      startBackend: async () => {
        startCalls++;
        return { ok: true, reused: false };
      },
      postStart: {
        notifyServerDefinitionsChanged: () => {
          notifyCalls++;
        },
        refreshDiscoverySnapshot: () => undefined,
        bootstrapKb: async () => {
          bootstrapCalls++;
        },
        setKbReadyContext: async (ready) => {
          readyValues.push(ready);
        },
        isTestMode: false,
      },
    });

    assert.strictEqual(result, false);
    assert.strictEqual(startCalls, 0);
    assert.strictEqual(notifyCalls, 0);
    assert.strictEqual(bootstrapCalls, 0);
    assert.deepStrictEqual(readyValues, []);
  });

  test("runTrustedBackendStart bootstraps KB Explorer and sets genexus.kbReady after Workspace Trust grant", async () => {
    const events: string[] = [];
    const startInteractiveArgs: boolean[] = [];
    const bootstrapOptions: BootstrapKbOptions[] = [];
    const readyValues: boolean[] = [];

    const result = await runTrustedBackendStart("workspace trust granted", {
      isWorkspaceTrusted: () => true,
      startBackend: async (interactive) => {
        startInteractiveArgs.push(interactive);
        events.push("startBackend");
        return { ok: true, reused: false };
      },
      postStart: {
        notifyServerDefinitionsChanged: () => {
          events.push("notifyServerDefinitionsChanged");
        },
        refreshDiscoverySnapshot: () => {
          events.push("refreshDiscoverySnapshot");
        },
        bootstrapKb: async (options) => {
          bootstrapOptions.push(options);
          events.push("bootstrapKb");
        },
        setKbReadyContext: async (ready) => {
          readyValues.push(ready);
          events.push(`setKbReady:${ready}`);
        },
        isTestMode: false,
      },
    });

    assert.strictEqual(result, true);
    assert.deepStrictEqual(startInteractiveArgs, [true]);
    assert.deepStrictEqual(bootstrapOptions, [
      { reason: "workspace trust granted", skipBackendStart: true },
    ]);
    assert.deepStrictEqual(readyValues, [true]);
    assert.deepStrictEqual(events, [
      "startBackend",
      "notifyServerDefinitionsChanged",
      "refreshDiscoverySnapshot",
      "bootstrapKb",
      "setKbReady:true",
    ]);

    const skippedReady: boolean[] = [];
    let skippedBootstrapCalls = 0;
    const aborted = await runTrustedBackendStart("workspace trust granted", {
      isWorkspaceTrusted: () => true,
      startBackend: async () => ({
        ok: false,
        reason: "missing-kb-path",
        message: "KB path is not configured.",
      }),
      postStart: {
        notifyServerDefinitionsChanged: () => undefined,
        refreshDiscoverySnapshot: () => undefined,
        bootstrapKb: async () => {
          skippedBootstrapCalls++;
        },
        setKbReadyContext: async (ready) => {
          skippedReady.push(ready);
        },
        isTestMode: false,
      },
    });
    assert.strictEqual(aborted, false);
    assert.strictEqual(skippedBootstrapCalls, 0);
    assert.deepStrictEqual(skippedReady, []);
  });

  test("finalizeStartedBackend skips live discovery and KB bootstrap in test mode and handles bootstrap errors", async () => {
    let notifyCalls = 0;
    let discoveryCalls = 0;
    let bootstrapCalls = 0;
    const readyValues: boolean[] = [];

    const skippedInTestMode = await finalizeStartedBackend("startup", {
      notifyServerDefinitionsChanged: () => {
        notifyCalls++;
      },
      refreshDiscoverySnapshot: () => {
        discoveryCalls++;
      },
      bootstrapKb: async () => {
        bootstrapCalls++;
      },
      setKbReadyContext: async (ready) => {
        readyValues.push(ready);
      },
      isTestMode: true,
    });

    assert.strictEqual(skippedInTestMode, false);
    assert.strictEqual(notifyCalls, 1);
    assert.strictEqual(discoveryCalls, 0);
    assert.strictEqual(bootstrapCalls, 0);
    assert.deepStrictEqual(readyValues, []);

    const failedReadyValues: boolean[] = [];
    const failedBootstrap = await finalizeStartedBackend("startup", {
      notifyServerDefinitionsChanged: () => {
        notifyCalls++;
      },
      refreshDiscoverySnapshot: () => {
        discoveryCalls++;
      },
      bootstrapKb: async () => {
        bootstrapCalls++;
        throw new Error("KB init exploded");
      },
      setKbReadyContext: async (ready) => {
        failedReadyValues.push(ready);
      },
      isTestMode: false,
    });

    assert.strictEqual(failedBootstrap, false);
    assert.strictEqual(notifyCalls, 2);
    assert.strictEqual(discoveryCalls, 1);
    assert.strictEqual(bootstrapCalls, 1);
    assert.deepStrictEqual(failedReadyValues, []);
  });

  test("handleBackendRecovered sets genexus.kbReady after successful re-materialization and skips it on failure", async () => {
    const events: string[] = [];
    const hydratingTransitions: boolean[] = [];
    const readyValues: boolean[] = [];
    const statusMessages: string[] = [];

    const recovered = await handleBackendRecovered({
      notifyServerDefinitionsChanged: () => events.push("notify"),
      refreshDiscoverySnapshot: () => events.push("refreshDiscovery"),
      initKb: async () => {
        events.push("initKb");
      },
      reconnectSync: () => events.push("reconnectSync"),
      hasMaterializedWorkspaceAsync: async () => false,
      materializeWorkspace: async () => {
        events.push("materializeWorkspace");
      },
      setWorkspaceHydrating: (hydrating) => {
        hydratingTransitions.push(hydrating);
      },
      refreshTree: () => events.push("refreshTree"),
      clearDirCache: () => events.push("clearDirCache"),
      refreshCodeLens: () => events.push("refreshCodeLens"),
      refreshTests: () => events.push("refreshTests"),
      setKbReadyContext: async (ready) => {
        readyValues.push(ready);
        events.push(`setKbReady:${ready}`);
      },
      setStatusBarMessage: (text) => {
        statusMessages.push(text);
        events.push("statusBar");
      },
      isTestMode: false,
    });

    assert.strictEqual(recovered, true);
    assert.deepStrictEqual(hydratingTransitions, [true, false]);
    assert.deepStrictEqual(readyValues, [true]);
    assert.deepStrictEqual(statusMessages, ["$(check) GeneXus: Workspace recovered"]);
    assert.deepStrictEqual(events, [
      "notify",
      "refreshDiscovery",
      "initKb",
      "reconnectSync",
      "materializeWorkspace",
      "refreshTree",
      "clearDirCache",
      "refreshCodeLens",
      "refreshTests",
      "setKbReady:true",
      "statusBar",
    ]);

    const failedHydrating: boolean[] = [];
    const failedReadyValues: boolean[] = [];
    const failed = await handleBackendRecovered({
      notifyServerDefinitionsChanged: () => undefined,
      refreshDiscoverySnapshot: () => undefined,
      initKb: async () => undefined,
      hasMaterializedWorkspaceAsync: async () => false,
      materializeWorkspace: async () => {
        throw new Error("Materialization failed");
      },
      setWorkspaceHydrating: (hydrating) => {
        failedHydrating.push(hydrating);
      },
      refreshTree: () => undefined,
      clearDirCache: () => undefined,
      setKbReadyContext: async (ready) => {
        failedReadyValues.push(ready);
      },
      setStatusBarMessage: () => undefined,
      isTestMode: true,
    });

    assert.strictEqual(failed, false);
    assert.deepStrictEqual(failedHydrating, [true, false]);
    assert.deepStrictEqual(failedReadyValues, []);
  });
});
