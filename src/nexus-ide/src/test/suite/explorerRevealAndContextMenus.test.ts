import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { revealUriInExplorer } from "../../extension";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxTreeItem, GxTreeProvider } from "../../gxTreeProvider";
import { CommandManager } from "../../managers/CommandManager";
import { GxReferenceProvider } from "../../referenceProvider";
import { GxUriParser } from "../../utils/GxUriParser";
import { HistoryView } from "../../webviews/HistoryView";
import { PropertiesView } from "../../webviews/PropertiesView";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  GxUriParser.configureShadowRoot(undefined);
  GxUriParser.clearMirrorIndex();
}

suite("KB Explorer - getParent, URI Lookup, Auto-Reveal, and Context Menus", () => {
  test("GxTreeProvider.getParent traverses flat roots and nested folders deterministically", async () => {
    const tempRoot = makeTempDir("nexus-ide-parent-flat-");
    try {
      const subDir = path.join(tempRoot, "FolderA", "SubB");
      fs.mkdirSync(subDir, { recursive: true });
      const rootFile = path.join(tempRoot, "RootProc.gx");
      const nestedFile = path.join(subDir, "Proc1.gx");
      fs.writeFileSync(rootFile, "// root proc");
      fs.writeFileSync(nestedFile, "// nested proc");
      GxUriParser.configureShadowRoot(tempRoot);

      const provider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      const rootItems = await provider.getChildren();
      const folderA = rootItems.find((item) => item.label === "FolderA");
      const rootProc = rootItems.find((item) => item.label === "RootProc.gx");
      assert.ok(folderA, "expected FolderA at root");
      assert.ok(rootProc, "expected RootProc.gx at root");

      assert.strictEqual(await provider.getParent(folderA!), undefined);
      assert.strictEqual(await provider.getParent(rootProc!), undefined);

      const folderAChildren = await provider.getChildren(folderA);
      const subB = folderAChildren.find((item) => item.label === "SubB");
      assert.ok(subB, "expected SubB under FolderA");

      const subBChildren = await provider.getChildren(subB);
      const proc1 = subBChildren.find((item) => item.label === "Proc1.gx");
      assert.ok(proc1, "expected Proc1.gx under SubB");

      const parentOfProc1 = await provider.getParent(proc1!);
      assert.strictEqual(parentOfProc1, subB, "getParent(Proc1) must return exact cached SubB node");

      const parentOfSubB = await provider.getParent(parentOfProc1!);
      assert.strictEqual(parentOfSubB, folderA, "getParent(SubB) must return exact cached FolderA node");

      const parentOfFolderA = await provider.getParent(parentOfSubB!);
      assert.strictEqual(parentOfFolderA, undefined);
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("GxTreeProvider.getParent traverses virtual root groups (main-programs and root-modules) and nested modules", async () => {
    const tempRoot = makeTempDir("nexus-ide-parent-grouped-");
    try {
      fs.mkdirSync(path.join(tempRoot, "ModuloA", "SubA"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "ApiPix"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "CAU"), { recursive: true });
      fs.mkdirSync(path.join(tempRoot, "CAU [Module]"), { recursive: true });
      const nestedProc = path.join(tempRoot, "ModuloA", "SubA", "ProcA.gx");
      const rootProc = path.join(tempRoot, "RootProc.gx");
      const cauModuleProc = path.join(tempRoot, "CAU [Module]", "CauModProc.gx");
      fs.writeFileSync(nestedProc, "// nested");
      fs.writeFileSync(rootProc, "// root");
      fs.writeFileSync(cauModuleProc, "// cau mod");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_containers.json"),
        JSON.stringify(
          [
            { type: "Module", name: "ModuloA", path: "ModuloA", parentPath: "" },
            { type: "Folder", name: "SubA", path: "ModuloA/SubA", parentPath: "ModuloA" },
            { type: "Folder", name: "ApiPix", path: "ApiPix", parentPath: "" },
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

      const rootGroups = await provider.getChildren();
      assert.strictEqual(rootGroups.length, 2);
      const mainPrograms = rootGroups.find((g) => g.groupId === "main-programs");
      const rootModules = rootGroups.find((g) => g.groupId === "root-modules");
      assert.ok(mainPrograms);
      assert.ok(rootModules);

      assert.strictEqual(await provider.getParent(mainPrograms!), undefined);
      assert.strictEqual(await provider.getParent(rootModules!), undefined);

      // Lookup deep item before expanding children manually
      const procAItem = await provider.findItemForUri(vscode.Uri.file(nestedProc));
      assert.ok(procAItem, "expected findItemForUri to locate nested ProcA.gx");

      const subAItem = await provider.getParent(procAItem!);
      assert.ok(subAItem);
      assert.strictEqual(subAItem!.label, "SubA");
      assert.strictEqual(provider.getRelativePath(subAItem!), "ModuloA/SubA");

      const moduloAItem = await provider.getParent(subAItem!);
      assert.ok(moduloAItem);
      assert.strictEqual(moduloAItem!.label, "ModuloA");
      assert.strictEqual(moduloAItem!.gxType, "Module");

      const groupOfModuloA = await provider.getParent(moduloAItem!);
      assert.strictEqual(groupOfModuloA, rootModules);

      // Main Programs children (folder + root object) resolve to main-programs group
      const rootProcItem = await provider.findItemForUri(vscode.Uri.file(rootProc));
      assert.ok(rootProcItem);
      assert.strictEqual(await provider.getParent(rootProcItem!), mainPrograms);

      const apiPixItem = await provider.findItemForUri(
        vscode.Uri.file(path.join(tempRoot, "ApiPix")),
      );
      assert.ok(apiPixItem);
      assert.strictEqual(await provider.getParent(apiPixItem!), mainPrograms);

      // Duplicate display name disambiguation (CAU Folder vs CAU [Module])
      const cauModProcItem = await provider.findItemForUri(vscode.Uri.file(cauModuleProc));
      assert.ok(cauModProcItem);
      const cauModItem = await provider.getParent(cauModProcItem!);
      assert.ok(cauModItem);
      assert.strictEqual(cauModItem!.gxType, "Module");
      assert.strictEqual(await provider.getParent(cauModItem!), rootModules);

      const cauFolderItem = await provider.findItemForUri(
        vscode.Uri.file(path.join(tempRoot, "CAU")),
      );
      assert.ok(cauFolderItem);
      assert.strictEqual(cauFolderItem!.gxType, "Folder");
      assert.strictEqual(await provider.getParent(cauFolderItem!), mainPrograms);
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("GxTreeProvider.findItemForUri resolves shadow URIs and gxkb18 URIs and ignores non-GeneXus or missing URIs", async () => {
    const tempRoot = makeTempDir("nexus-ide-find-uri-");
    try {
      const procPath = path.join(tempRoot, "Sales", "CalcTotal.gx");
      fs.mkdirSync(path.dirname(procPath), { recursive: true });
      fs.writeFileSync(procPath, "// calc");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify(
          [
            {
              type: "Procedure",
              name: "CalcTotal",
              part: "Source",
              path: "Sales/CalcTotal.gx",
              parentPath: "Sales",
            },
          ],
          null,
          2,
        ),
      );

      GxUriParser.configureShadowRoot(tempRoot);
      GxUriParser.loadMirrorIndex(tempRoot);

      const provider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      const byFileUri = await provider.findItemForUri(vscode.Uri.file(procPath));
      assert.ok(byFileUri);
      assert.strictEqual(byFileUri!.resourceUri.fsPath.toLowerCase(), procPath.toLowerCase());

      const byGxUri = await provider.findItemForUri(
        vscode.Uri.parse("gxkb18:/Procedure/CalcTotal.gx"),
      );
      assert.strictEqual(byGxUri, byFileUri);

      // Secondary part (Rules) falls back to the indexed Source mirror node
      const byRulesGxUri = await provider.findItemForUri(
        vscode.Uri.parse("gxkb18:/Procedure/CalcTotal.Rules.gx"),
      );
      assert.strictEqual(byRulesGxUri, byFileUri);

      // Missing mirror and non-GeneXus URIs resolve to undefined silently
      assert.strictEqual(
        await provider.findItemForUri(vscode.Uri.parse("gxkb18:/Procedure/DoesNotExist.gx")),
        undefined,
      );
      assert.strictEqual(
        await provider.findItemForUri(vscode.Uri.file(path.join(os.tmpdir(), "other.ts"))),
        undefined,
      );
      assert.strictEqual(
        await provider.findItemForUri(vscode.Uri.file(path.join(tempRoot, ".gx_index.json"))),
        undefined,
      );
    } finally {
      cleanupTempDir(tempRoot);
    }
  });

  test("revealUriInExplorer respects visibility, autoReveal setting, non-GeneXus editors, and silent error handling", async () => {
    const tempRoot = makeTempDir("nexus-ide-reveal-");
    const origGetConfiguration = vscode.workspace.getConfiguration;
    const origShowError = vscode.window.showErrorMessage;
    const errorToasts: string[] = [];

    try {
      const procPath = path.join(tempRoot, "Orders", "CreateOrder.gx");
      fs.mkdirSync(path.dirname(procPath), { recursive: true });
      fs.writeFileSync(procPath, "// order");
      GxUriParser.configureShadowRoot(tempRoot);

      const treeProvider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      let autoRevealEnabled = true;
      (vscode.workspace as any).getConfiguration = () => ({
        get: (key: string, defaultValue?: unknown) =>
          key === "explorer.autoReveal" ? autoRevealEnabled : defaultValue,
      });
      (vscode.window as any).showErrorMessage = async (msg: string) => {
        errorToasts.push(msg);
        return undefined;
      };

      const reveals: Array<{ item: GxTreeItem; options: any }> = [];
      let isVisible = true;
      const fakeTreeView = {
        get visible() {
          return isVisible;
        },
        reveal: async (item: GxTreeItem, options?: any) => {
          reveals.push({ item, options });
        },
      };

      const procUri = vscode.Uri.file(procPath);

      // 1. Visible + autoReveal=true -> reveals with focus: false
      const ok = await revealUriInExplorer(fakeTreeView, treeProvider, procUri, {
        automatic: true,
        focus: false,
      });
      assert.strictEqual(ok, true);
      assert.strictEqual(reveals.length, 1);
      assert.strictEqual(reveals[0].options.focus, false);
      assert.strictEqual(reveals[0].options.select, true);

      // 2. Hidden view + automatic=true -> skipped (never opens sidebar)
      isVisible = false;
      const skippedHidden = await revealUriInExplorer(fakeTreeView, treeProvider, procUri, {
        automatic: true,
        focus: false,
      });
      assert.strictEqual(skippedHidden, false);
      assert.strictEqual(reveals.length, 1);

      // 3. Visible + autoReveal=false + automatic=true -> skipped
      isVisible = true;
      autoRevealEnabled = false;
      const skippedDisabled = await revealUriInExplorer(fakeTreeView, treeProvider, procUri, {
        automatic: true,
        focus: false,
      });
      assert.strictEqual(skippedDisabled, false);
      assert.strictEqual(reveals.length, 1);

      // 4. Manual reveal (automatic=false) STILL reveals even when autoReveal=false and view hidden
      isVisible = false;
      const manualOk = await revealUriInExplorer(fakeTreeView, treeProvider, procUri, {
        automatic: false,
        focus: true,
      });
      assert.strictEqual(manualOk, true);
      assert.strictEqual(reveals.length, 2);
      assert.strictEqual(reveals[1].options.focus, true);

      // 5. Non-GeneXus editor -> ignored silently
      isVisible = true;
      autoRevealEnabled = true;
      const nonGx = await revealUriInExplorer(
        fakeTreeView,
        treeProvider,
        vscode.Uri.file(path.join(os.tmpdir(), "readme.md")),
        { automatic: true, focus: false },
      );
      assert.strictEqual(nonGx, false);
      assert.strictEqual(reveals.length, 2);

      // 6. Missing mirror / throwing reveal -> swallowed silently with zero error toasts
      const throwingView = {
        visible: true,
        reveal: async () => {
          throw new Error("boom");
        },
      };
      const swallowed = await revealUriInExplorer(throwingView, treeProvider, procUri, {
        automatic: true,
        focus: false,
      });
      assert.strictEqual(swallowed, false);
      assert.strictEqual(errorToasts.length, 0);
    } finally {
      (vscode.workspace as any).getConfiguration = origGetConfiguration;
      (vscode.window as any).showErrorMessage = origShowError;
      cleanupTempDir(tempRoot);
    }
  });

  test("HistoryView.show targets clicked GxTreeItem instead of active editor", async () => {
    const tempRoot = makeTempDir("nexus-ide-history-item-");
    const origCreatePanel = vscode.window.createWebviewPanel;
    const origActiveEditorDesc = Object.getOwnPropertyDescriptor(
      vscode.window,
      "activeTextEditor",
    );

    try {
      const activePath = path.join(tempRoot, "ProcA.gx");
      const clickedPath = path.join(tempRoot, "ProcB.gx");
      fs.writeFileSync(activePath, "// A");
      fs.writeFileSync(clickedPath, "// B");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify([
          { type: "Procedure", name: "ProcA", part: "Source", path: "ProcA.gx" },
          { type: "Procedure", name: "ProcB", part: "Source", path: "ProcB.gx" },
        ]),
      );
      GxUriParser.configureShadowRoot(tempRoot);
      GxUriParser.loadMirrorIndex(tempRoot);

      Object.defineProperty(vscode.window, "activeTextEditor", {
        configurable: true,
        get: () => ({ document: { uri: vscode.Uri.file(activePath) } }),
      });

      const createdTitles: string[] = [];
      const disposeHandlers: Array<() => void> = [];
      (vscode.window as any).createWebviewPanel = (
        _viewType: string,
        title: string,
      ) => {
        createdTitles.push(title);
        return {
          webview: {
            html: "",
            cspSource: "vscode-resource:",
            onDidReceiveMessage: () => ({ dispose: () => {} }),
          },
          reveal: () => {},
          onDidDispose: (cb: () => void) => {
            disposeHandlers.push(cb);
            return { dispose: () => {} };
          },
        };
      };

      const historyCalls: Array<{ tool: string; args: any }> = [];
      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).callMcpTool = async (tool: string, args: any) => {
        historyCalls.push({ tool, args });
        return { status: "ok", result: { history: [] } };
      };

      const clickedItem = new GxTreeItem(
        vscode.Uri.file(clickedPath),
        vscode.TreeItemCollapsibleState.None,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );

      await HistoryView.show(clickedItem, fsProvider, { clear: () => {} });

      assert.strictEqual(createdTitles.length, 1);
      assert.strictEqual(createdTitles[0], "History: ProcB");
      assert.strictEqual(historyCalls.length, 1);
      assert.strictEqual(historyCalls[0].tool, "genexus_history");
      assert.strictEqual(historyCalls[0].args.name, "ProcB");

      // Clean up static panel registry
      for (const dispose of disposeHandlers) {
        dispose();
      }
    } finally {
      (vscode.window as any).createWebviewPanel = origCreatePanel;
      if (origActiveEditorDesc) {
        Object.defineProperty(vscode.window, "activeTextEditor", origActiveEditorDesc);
      }
      cleanupTempDir(tempRoot);
    }
  });

  test("CommandManager showProperties, newObject, and refreshTree handle GxTreeItem arguments", async () => {
    const tempRoot = makeTempDir("nexus-ide-cmd-treeitem-");
    const commands = new Map<string, (...args: any[]) => any>();
    const origRegisterCommand = vscode.commands.registerCommand;
    const origExecuteCommand = vscode.commands.executeCommand;
    const origWithProgress = vscode.window.withProgress;
    const origShowQuickPick = vscode.window.showQuickPick;
    const origShowInputBox = vscode.window.showInputBox;
    const origShowInfo = vscode.window.showInformationMessage;
    const origPropsShow = PropertiesView.show;
    const origActiveEditorDesc = Object.getOwnPropertyDescriptor(
      vscode.window,
      "activeTextEditor",
    );

    try {
      const folderPath = path.join(tempRoot, "ModuloA", "SubA");
      fs.mkdirSync(folderPath, { recursive: true });
      const activePath = path.join(tempRoot, "ProcA.gx");
      const clickedPath = path.join(folderPath, "ProcB.gx");
      fs.writeFileSync(activePath, "// A");
      fs.writeFileSync(clickedPath, "// B");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify([
          { type: "Procedure", name: "ProcA", part: "Source", path: "ProcA.gx" },
          {
            type: "Procedure",
            name: "ProcB",
            part: "Source",
            path: "ModuloA/SubA/ProcB.gx",
            parentPath: "ModuloA/SubA",
          },
        ]),
      );
      GxUriParser.configureShadowRoot(tempRoot);
      GxUriParser.loadMirrorIndex(tempRoot);

      Object.defineProperty(vscode.window, "activeTextEditor", {
        configurable: true,
        get: () => ({ document: { uri: vscode.Uri.file(activePath) } }),
      });

      (vscode.commands as any).registerCommand = (
        id: string,
        cb: (...args: any[]) => any,
      ) => {
        commands.set(id, cb);
        return { dispose: () => {} };
      };
      (vscode.commands as any).executeCommand = async () => undefined;
      (vscode.window as any).withProgress = async (
        _opts: any,
        task: (progress: any, token: any) => Promise<any>,
      ) => task({ report: () => {} }, { isCancellationRequested: false });
      (vscode.window as any).showQuickPick = async () => "Procedure";
      (vscode.window as any).showInputBox = async () => "NewChildProc";
      (vscode.window as any).showInformationMessage = async () => undefined;

      const propertiesCalls: Array<{ target: string; controlName: string | null }> = [];
      (PropertiesView as any).show = async (
        target: string,
        controlName: string | null,
      ) => {
        propertiesCalls.push({ target, controlName });
      };

      const fsProvider = new GxFileSystemProvider();
      const mcpCalls: Array<{ tool: string; args: any }> = [];
      (fsProvider as any).callMcpTool = async (tool: string, args: any) => {
        mcpCalls.push({ tool, args });
        return { status: "ok", result: { name: args.name } };
      };

      const treeProvider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );
      const refreshedNodes: GxTreeItem[] = [];
      let fullRefreshCount = 0;
      const origRefreshNode = treeProvider.refreshNode.bind(treeProvider);
      treeProvider.refreshNode = (item: GxTreeItem) => {
        refreshedNodes.push(item);
        origRefreshNode(item);
      };
      const origRefresh = treeProvider.refresh.bind(treeProvider);
      treeProvider.refresh = () => {
        fullRefreshCount += 1;
        origRefresh();
      };

      const revealedUris: vscode.Uri[] = [];
      const fakeContext = {
        subscriptions: [] as vscode.Disposable[],
        extensionPath: "",
        extensionUri: vscode.Uri.file(path.join(tempRoot, "extension")),
        globalState: { get: () => undefined, update: async () => {} },
      } as unknown as vscode.ExtensionContext;

      const manager = new CommandManager(
        fakeContext,
        fsProvider,
        treeProvider,
        { refreshAll: async () => {}, lintObject: async () => 0 } as any,
        { setStatusBarMessage: () => {}, updateActiveContext: () => {} } as any,
        {} as any,
        undefined,
        new GxReferenceProvider(fsProvider),
        undefined,
        undefined,
        undefined,
        undefined,
        async (uri) => {
          if (uri) {
            revealedUris.push(uri);
          }
          return true;
        },
      );
      manager.register();

      // 1. showProperties with GxTreeItem (and array 2nd arg from VS Code tree context menu)
      const clickedProcItem = new GxTreeItem(
        vscode.Uri.file(clickedPath),
        vscode.TreeItemCollapsibleState.None,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );
      await commands.get("nexus-ide.showProperties")!(clickedProcItem, [clickedProcItem]);
      assert.strictEqual(propertiesCalls.length, 1);
      assert.strictEqual(propertiesCalls[0].target, "Procedure:ProcB");
      assert.strictEqual(propertiesCalls[0].controlName, null);

      // 2. showProperties with explicit vscode.Uri and controlName
      await commands.get("nexus-ide.showProperties")!(
        vscode.Uri.file(activePath),
        "BtnSave",
      );
      assert.strictEqual(propertiesCalls.length, 2);
      assert.strictEqual(propertiesCalls[1].target, "Procedure:ProcA");
      assert.strictEqual(propertiesCalls[1].controlName, "BtnSave");

      // 3. newObject invoked on a folder container sends relative parentPath
      const folderItem = new GxTreeItem(
        vscode.Uri.file(folderPath),
        vscode.TreeItemCollapsibleState.Collapsed,
        vscode.Uri.file(path.join(tempRoot, "extension")),
        { gxTypeOverride: "Folder", label: "SubA", isDirectory: true },
      );
      await commands.get("nexus-ide.newObject")!(folderItem);
      assert.strictEqual(mcpCalls.length, 1);
      assert.strictEqual(mcpCalls[0].tool, "genexus_create_object");
      assert.strictEqual(mcpCalls[0].args.type, "Procedure");
      assert.strictEqual(mcpCalls[0].args.name, "NewChildProc");
      assert.strictEqual(mcpCalls[0].args.folder, "Root Module/ModuloA/SubA");
      assert.strictEqual(refreshedNodes.length, 1);
      assert.strictEqual(refreshedNodes[0], folderItem);
      assert.strictEqual(revealedUris.length, 1);

      // 4. newObject without container omits parentPath and runs full tree refresh
      await commands.get("nexus-ide.newObject")!();
      assert.strictEqual(mcpCalls.length, 2);
      assert.strictEqual(mcpCalls[1].args.parentPath, undefined);
      assert.strictEqual(fullRefreshCount, 1);

      // 5. refreshTree invoked on a folder node calls refreshNode(item) only
      await commands.get("nexus-ide.refreshTree")!(folderItem);
      assert.strictEqual(refreshedNodes.length, 2);
      assert.strictEqual(refreshedNodes[1], folderItem);
      assert.strictEqual(fullRefreshCount, 1);
    } finally {
      (vscode.commands as any).registerCommand = origRegisterCommand;
      (vscode.commands as any).executeCommand = origExecuteCommand;
      (vscode.window as any).withProgress = origWithProgress;
      (vscode.window as any).showQuickPick = origShowQuickPick;
      (vscode.window as any).showInputBox = origShowInputBox;
      (vscode.window as any).showInformationMessage = origShowInfo;
      (PropertiesView as any).show = origPropsShow;
      if (origActiveEditorDesc) {
        Object.defineProperty(vscode.window, "activeTextEditor", origActiveEditorDesc);
      }
      cleanupTempDir(tempRoot);
    }
  });

  test("CommandManager buildObject and getSQL resolve clicked vscode.Uri even when another editor tab is active", async () => {
    const tempRoot = makeTempDir("nexus-ide-tab-uri-");
    const commands = new Map<string, (...args: any[]) => any>();
    const origRegisterCommand = vscode.commands.registerCommand;
    const origExecuteTask = vscode.tasks.executeTask;
    const origWithProgress = vscode.window.withProgress;
    const origCreateOutputChannel = vscode.window.createOutputChannel;
    const origShowError = vscode.window.showErrorMessage;
    const origOpenTextDocument = vscode.workspace.openTextDocument;
    const origShowTextDocument = vscode.window.showTextDocument;
    const origActiveEditorDesc = Object.getOwnPropertyDescriptor(
      vscode.window,
      "activeTextEditor",
    );

    try {
      const activePath = path.join(tempRoot, "ActiveProc.gx");
      const bgProcPath = path.join(tempRoot, "BackgroundProc.gx");
      const bgTrnPath = path.join(tempRoot, "Customer.trn.gx");
      fs.writeFileSync(activePath, "// active");
      fs.writeFileSync(bgProcPath, "// background proc");
      fs.writeFileSync(bgTrnPath, "// background trn");
      fs.writeFileSync(
        path.join(tempRoot, ".gx_index.json"),
        JSON.stringify([
          { type: "Procedure", name: "ActiveProc", part: "Source", path: "ActiveProc.gx" },
          { type: "Procedure", name: "BackgroundProc", part: "Source", path: "BackgroundProc.gx" },
          { type: "Transaction", name: "Customer", part: "Structure", path: "Customer.trn.gx" },
        ]),
      );
      GxUriParser.configureShadowRoot(tempRoot);
      GxUriParser.loadMirrorIndex(tempRoot);

      Object.defineProperty(vscode.window, "activeTextEditor", {
        configurable: true,
        get: () => ({ document: { uri: vscode.Uri.file(activePath) } }),
      });

      const executedTasks: vscode.Task[] = [];
      const sqlCalls: Array<{ tool: string; args: any }> = [];
      const errorMessages: string[] = [];

      (vscode.commands as any).registerCommand = (
        id: string,
        cb: (...args: any[]) => any,
      ) => {
        commands.set(id, cb);
        return { dispose: () => {} };
      };
      (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
        executedTasks.push(task);
        return undefined;
      };
      (vscode.window as any).withProgress = async (
        _opts: any,
        task: (progress: any, token: any) => Promise<any>,
      ) => task({ report: () => {} }, { isCancellationRequested: false });
      (vscode.window as any).createOutputChannel = () => ({
        show: () => {},
        appendLine: () => {},
        append: () => {},
        clear: () => {},
        dispose: () => {},
      });
      (vscode.window as any).showErrorMessage = async (msg: string) => {
        errorMessages.push(msg);
        return undefined;
      };
      (vscode.workspace as any).openTextDocument = async () => ({});
      (vscode.window as any).showTextDocument = async () => ({});

      const fsProvider = new GxFileSystemProvider();
      (fsProvider as any).callMcpTool = async (tool: string, args: any) => {
        sqlCalls.push({ tool, args });
        return { status: "ok", result: { ddl: `CREATE TABLE ${args.name} (Id INT);` } };
      };

      const treeProvider = new GxTreeProvider(
        tempRoot,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );
      const fakeContext = {
        subscriptions: [] as vscode.Disposable[],
        extensionPath: "",
        extensionUri: vscode.Uri.file(path.join(tempRoot, "extension")),
        globalState: { get: () => undefined, update: async () => {} },
      } as unknown as vscode.ExtensionContext;

      const manager = new CommandManager(
        fakeContext,
        fsProvider,
        treeProvider,
        { refreshAll: async () => {}, lintObject: async () => 0 } as any,
        { setStatusBarMessage: () => {}, updateActiveContext: () => {} } as any,
        {} as any,
        undefined,
        new GxReferenceProvider(fsProvider),
      );
      manager.register();

      // 1. buildObject with background shadow file URI targets BackgroundProc instead of ActiveProc
      await commands.get("nexus-ide.buildObject")!(vscode.Uri.file(bgProcPath));
      assert.strictEqual(executedTasks.length, 1);
      assert.strictEqual(executedTasks[0].definition.action, "build");
      assert.strictEqual(executedTasks[0].definition.target, "BackgroundProc");

      // 2. buildObject with virtual gxkb18 URI targets VirtualBgProc instead of ActiveProc
      await commands.get("nexus-ide.buildObject")!(
        vscode.Uri.parse("gxkb18:/Procedure/VirtualBgProc.gx"),
      );
      assert.strictEqual(executedTasks.length, 2);
      assert.strictEqual(executedTasks[1].definition.target, "VirtualBgProc");

      // 3. buildObject with GxTreeItem targets tree item gxName
      const bgItem = new GxTreeItem(
        vscode.Uri.file(bgProcPath),
        vscode.TreeItemCollapsibleState.None,
        vscode.Uri.file(path.join(tempRoot, "extension")),
      );
      await commands.get("nexus-ide.buildObject")!(bgItem);
      assert.strictEqual(executedTasks.length, 3);
      assert.strictEqual(executedTasks[2].definition.target, "BackgroundProc");

      // 4. buildObject with no args (Command Palette) falls back to active editor ActiveProc
      await commands.get("nexus-ide.buildObject")!();
      assert.strictEqual(executedTasks.length, 4);
      assert.strictEqual(executedTasks[3].definition.target, "ActiveProc");

      // 5. buildObject with non-GeneXus URI does not fall back to active editor
      await commands.get("nexus-ide.buildObject")!(
        vscode.Uri.file(path.join(os.tmpdir(), "unrelated.ts")),
      );
      assert.strictEqual(executedTasks.length, 4);
      assert.ok(errorMessages.includes("Select an object to build."));

      // 6. getSQL with background shadow Transaction URI targets Customer instead of ActiveProc
      await commands.get("nexus-ide.getSQL")!(vscode.Uri.file(bgTrnPath));
      assert.strictEqual(sqlCalls.length, 1);
      assert.strictEqual(sqlCalls[0].tool, "genexus_db");
      assert.strictEqual(sqlCalls[0].args.action, "sql_ddl");
      assert.strictEqual(sqlCalls[0].args.name, "Customer");

      // 7. getSQL with virtual gxkb18 URI targets Invoice instead of ActiveProc
      await commands.get("nexus-ide.getSQL")!(
        vscode.Uri.parse("gxkb18:/Transaction/Invoice.gx"),
      );
      assert.strictEqual(sqlCalls.length, 2);
      assert.strictEqual(sqlCalls[1].args.name, "Invoice");

      // 8. getSQL with no args falls back to active editor ActiveProc
      await commands.get("nexus-ide.getSQL")!();
      assert.strictEqual(sqlCalls.length, 3);
      assert.strictEqual(sqlCalls[2].args.name, "ActiveProc");
    } finally {
      (vscode.commands as any).registerCommand = origRegisterCommand;
      (vscode.tasks as any).executeTask = origExecuteTask;
      (vscode.window as any).withProgress = origWithProgress;
      (vscode.window as any).createOutputChannel = origCreateOutputChannel;
      (vscode.window as any).showErrorMessage = origShowError;
      (vscode.workspace as any).openTextDocument = origOpenTextDocument;
      (vscode.window as any).showTextDocument = origShowTextDocument;
      if (origActiveEditorDesc) {
        Object.defineProperty(vscode.window, "activeTextEditor", origActiveEditorDesc);
      }
      cleanupTempDir(tempRoot);
    }
  });
});
