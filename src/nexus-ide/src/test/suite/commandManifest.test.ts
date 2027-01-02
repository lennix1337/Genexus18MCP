import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { GxActionsProvider } from "../../gxActionsProvider";

interface ManifestCommand {
  command: string;
  title: string;
  category?: string;
  icon?: string;
}

interface ManifestMenuItem {
  command: string;
  when?: string;
  group?: string;
}

interface ManifestKeybinding {
  command: string;
  key: string;
  mac?: string;
  when?: string;
}

interface ManifestWalkthroughStep {
  id: string;
  title: string;
  description: string;
  media?: {
    markdown?: string;
    svg?: string;
    image?: string | { dark: string; light: string; hc: string };
    altText?: string;
  };
  completionEvents?: string[];
}

interface ManifestWalkthrough {
  id: string;
  title: string;
  description: string;
  steps: ManifestWalkthroughStep[];
}

interface ManifestViewWelcome {
  view: string;
  contents: string;
  when?: string;
}

interface PackageManifest {
  contributes: {
    views?: Record<string, Array<{ id: string; name: string; icon?: string }>>;
    commands: ManifestCommand[];
    viewsWelcome?: ManifestViewWelcome[];
    walkthroughs?: ManifestWalkthrough[];
    taskDefinitions?: Array<{
      type: string;
      required?: string[];
      properties?: Record<
        string,
        { type?: string; enum?: string[]; description?: string }
      >;
    }>;
    problemMatchers?: Array<{
      name: string;
      owner?: string;
      source?: string;
      fileLocation?: string | string[];
      pattern?: {
        regexp?: string;
        file?: number;
        line?: number;
        column?: number;
        severity?: number;
        code?: number;
        message?: number;
      };
    }>;
    configuration?: {
      properties?: Record<
        string,
        { type?: string; default?: unknown; description?: string }
      >;
    };
    menus: {
      commandPalette?: ManifestMenuItem[];
      "editor/title"?: ManifestMenuItem[];
      "editor/context"?: ManifestMenuItem[];
      "editor/title/context"?: ManifestMenuItem[];
      "view/item/context"?: ManifestMenuItem[];
      "view/title"?: ManifestMenuItem[];
    };
    keybindings?: ManifestKeybinding[];
  };
}

function loadPackageManifest(): PackageManifest {
  const manifestPath = path.resolve(__dirname, "..", "..", "..", "package.json");
  return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as PackageManifest;
}

suite("Command Manifest, Palette Guards, and Action Center Parity", () => {
  test("no categorized command repeats its category prefix in title and forceSave uses English copy", () => {
    const manifest = loadPackageManifest();
    const categorized = manifest.contributes.commands.filter(
      (entry) => typeof entry.category === "string" && entry.category.length > 0,
    );

    assert.ok(categorized.length >= 25, "expected categorized commands in package.json");

    for (const entry of categorized) {
      const prefix = `${entry.category}:`.toLowerCase();
      assert.strictEqual(
        entry.title.toLowerCase().startsWith(prefix),
        false,
        `command '${entry.command}' must not repeat category '${entry.category}:' in title '${entry.title}'`,
      );
    }

    const forceSave = manifest.contributes.commands.find(
      (entry) => entry.command === "nexus-ide.forceSave",
    );
    assert.ok(forceSave, "expected nexus-ide.forceSave in contributes.commands");
    assert.strictEqual(forceSave!.category, "GeneXus");
    assert.strictEqual(forceSave!.title, "Force Save (Ignore Locks)");

    const syncWithKb = manifest.contributes.commands.find(
      (entry) => entry.command === "nexus-ide.syncWithKb",
    );
    assert.ok(syncWithKb, "expected nexus-ide.syncWithKb in contributes.commands");
    assert.strictEqual(syncWithKb!.category, "GeneXus");
    assert.strictEqual(syncWithKb!.title, "Sync Object with KB");
    const syncPaletteRule = (manifest.contributes.menus.commandPalette ?? []).find(
      (rule) => rule.command === "nexus-ide.syncWithKb" && rule.when === "false",
    );
    assert.strictEqual(
      syncPaletteRule,
      undefined,
      "nexus-ide.syncWithKb must remain discoverable in the Command Palette",
    );

    const runReorg = manifest.contributes.commands.find(
      (entry) => entry.command === "nexus-ide.runReorg",
    );
    assert.ok(runReorg, "expected nexus-ide.runReorg in contributes.commands");
    assert.strictEqual(runReorg!.category, "GeneXus");
    assert.strictEqual(runReorg!.title, "Run Reorg");
    const runReorgHiddenRule = (manifest.contributes.menus.commandPalette ?? []).find(
      (rule) => rule.command === "nexus-ide.runReorg" && rule.when === "false",
    );
    assert.strictEqual(
      runReorgHiddenRule,
      undefined,
      "nexus-ide.runReorg must remain discoverable in the Command Palette",
    );
  });

  test("all switchPart commands are hidden from Command Palette while preserved in editor/title", () => {
    const manifest = loadPackageManifest();
    const switchPartCommands = manifest.contributes.commands.filter((entry) =>
      entry.command.startsWith("nexus-ide.switchPart."),
    );

    assert.strictEqual(
      switchPartCommands.length,
      14,
      "expected 14 switchPart commands (7 parts + 7 active variants)",
    );

    const paletteRules = manifest.contributes.menus.commandPalette ?? [];
    const editorTitleRules = manifest.contributes.menus["editor/title"] ?? [];

    for (const entry of switchPartCommands) {
      const paletteRule = paletteRules.find(
        (rule) => rule.command === entry.command,
      );
      assert.ok(
        paletteRule,
        `expected commandPalette guard for '${entry.command}'`,
      );
      assert.strictEqual(
        paletteRule!.when,
        "false",
        `commandPalette guard for '${entry.command}' must set when: "false"`,
      );

      const editorRule = editorTitleRules.find(
        (rule) => rule.command === entry.command,
      );
      assert.ok(
        editorRule,
        `expected editor/title rule to remain for '${entry.command}'`,
      );
    }
  });

  test("switchPart QuickPick, cycling commands, palette guards, and keybindings are properly contributed", () => {
    const manifest = loadPackageManifest();
    const declaredById = new Map(
      manifest.contributes.commands.map((entry) => [entry.command, entry]),
    );
    const paletteRules = manifest.contributes.menus.commandPalette ?? [];
    const keybindings = manifest.contributes.keybindings ?? [];

    const palettePartCommands = [
      "nexus-ide.switchPart",
      "nexus-ide.switchPartNext",
      "nexus-ide.switchPartPrevious",
    ];

    for (const commandId of palettePartCommands) {
      const decl = declaredById.get(commandId);
      assert.ok(decl, `expected '${commandId}' in contributes.commands`);
      assert.strictEqual(
        decl!.category,
        "GeneXus",
        `'${commandId}' must use category 'GeneXus'`,
      );

      const paletteRule = paletteRules.find((rule) => rule.command === commandId);
      assert.ok(paletteRule, `expected commandPalette rule for '${commandId}'`);
      assert.strictEqual(
        paletteRule!.when,
        "resourceLangId == genexus",
        `commandPalette rule for '${commandId}' must be scoped to resourceLangId == genexus`,
      );
    }

    const expectedKeyboundCommands = [
      ...palettePartCommands,
      "nexus-ide.switchPart.Source",
      "nexus-ide.switchPart.Rules",
      "nexus-ide.switchPart.Events",
      "nexus-ide.switchPart.Variables",
      "nexus-ide.switchPart.Structure",
      "nexus-ide.switchPart.Layout",
      "nexus-ide.switchPart.Indexes",
    ];

    const seenKeys = new Set<string>();
    const seenMacKeys = new Set<string>();
    const reservedAltDigit = /^alt\+[1-9]$/i;

    for (const commandId of expectedKeyboundCommands) {
      const binding = keybindings.find((entry) => entry.command === commandId);
      assert.ok(binding, `expected keybinding for '${commandId}'`);
      assert.strictEqual(
        binding!.when,
        "editorTextFocus && resourceLangId == genexus",
        `keybinding for '${commandId}' must be scoped to editorTextFocus && resourceLangId == genexus`,
      );
      assert.ok(binding!.key.trim().length > 0, `keybinding for '${commandId}' must define key`);
      assert.strictEqual(
        reservedAltDigit.test(binding!.key.trim()),
        false,
        `keybinding '${binding!.key}' for '${commandId}' must avoid built-in Alt+1..9 shortcuts`,
      );
      const normalizedKey = binding!.key.trim().toLowerCase();
      assert.strictEqual(
        seenKeys.has(normalizedKey),
        false,
        `duplicate keybinding '${binding!.key}' on '${commandId}'`,
      );
      seenKeys.add(normalizedKey);

      if (binding!.mac) {
        const normalizedMac = binding!.mac.trim().toLowerCase();
        assert.strictEqual(
          seenMacKeys.has(normalizedMac),
          false,
          `duplicate mac keybinding '${binding!.mac}' on '${commandId}'`,
        );
        seenMacKeys.add(normalizedMac);
      }
    }
  });

  test("autoFix apply and dismiss commands are scoped to gx-autofix in Command Palette", () => {
    const manifest = loadPackageManifest();
    const paletteRules = manifest.contributes.menus.commandPalette ?? [];

    for (const commandId of [
      "nexus-ide.autoFix.apply",
      "nexus-ide.autoFix.dismiss",
    ]) {
      const rule = paletteRules.find((item) => item.command === commandId);
      assert.ok(rule, `expected commandPalette rule for '${commandId}'`);
      assert.strictEqual(
        rule!.when,
        "resourceScheme == gx-autofix",
        `commandPalette rule for '${commandId}' must be scoped to resourceScheme == gx-autofix`,
      );
    }
  });

  test("every Action Center command ID is declared in package.json under category GeneXus", () => {
    const manifest = loadPackageManifest();
    const declaredById = new Map(
      manifest.contributes.commands.map((entry) => [entry.command, entry]),
    );

    const actionsProvider = new GxActionsProvider();
    const roots = actionsProvider.getChildren();
    const actionCommandIds: string[] = [];

    for (const root of roots) {
      for (const child of actionsProvider.getChildren(root)) {
        if (child.command?.command) {
          actionCommandIds.push(child.command.command);
        }
      }
    }

    assert.ok(
      actionCommandIds.length >= 12,
      "expected Action Center to expose at least 12 commands",
    );

    for (const requiredId of [
      "nexus-ide.buildKb",
      "nexus-ide.searchKbSource",
      "nexus-ide.runTest",
      "nexus-ide.runLinter",
      "nexus-ide.extractProcedure",
      "nexus-ide.viewHistory",
    ]) {
      assert.ok(
        actionCommandIds.includes(requiredId),
        `expected Action Center to expose '${requiredId}'`,
      );
    }

    const devopsRoot = roots.find((item) => item.contextValue === "devops");
    assert.ok(devopsRoot, "expected DevOps category in Action Center");
    const buildKbItem = actionsProvider
      .getChildren(devopsRoot!)
      .find((item) => item.label === "Build KB");
    assert.ok(buildKbItem, "expected 'Build KB' item under DevOps");
    assert.strictEqual(
      buildKbItem!.command?.command,
      "nexus-ide.buildKb",
      "'Build KB' in Action Center must invoke nexus-ide.buildKb",
    );

    const buildObjectDecl = declaredById.get("nexus-ide.buildObject");
    assert.ok(buildObjectDecl, "expected nexus-ide.buildObject to remain declared");
    assert.strictEqual(buildObjectDecl!.title, "Build with this only");

    for (const commandId of actionCommandIds) {
      const declared = declaredById.get(commandId);
      assert.ok(
        declared,
        `Action Center command '${commandId}' must be declared in package.json contributes.commands`,
      );
      assert.strictEqual(
        declared!.category,
        "GeneXus",
        `Action Center command '${commandId}' must use category 'GeneXus'`,
      );
    }
  });

  test("KB Explorer autoReveal setting, revealInExplorer menus, and view/item/context rules are properly configured", () => {
    const manifest = loadPackageManifest();
    const props = manifest.contributes.configuration?.properties ?? {};
    assert.ok(props["genexus.explorer.autoReveal"], "expected genexus.explorer.autoReveal setting");
    assert.strictEqual(props["genexus.explorer.autoReveal"].type, "boolean");
    assert.strictEqual(props["genexus.explorer.autoReveal"].default, true);

    const declaredIds = new Set(manifest.contributes.commands.map((c) => c.command));
    assert.ok(declaredIds.has("nexus-ide.revealInExplorer"));
    assert.ok(declaredIds.has("nexus-ide.showProperties"));

    for (const menuKey of [
      "commandPalette",
      "editor/context",
      "editor/title/context",
    ] as const) {
      const rules = manifest.contributes.menus[menuKey] ?? [];
      const revealRule = rules.find((r) => r.command === "nexus-ide.revealInExplorer");
      assert.ok(revealRule, `expected nexus-ide.revealInExplorer in ${menuKey}`);
      assert.strictEqual(revealRule!.when, "resourceLangId == genexus");
    }

    const itemContext = manifest.contributes.menus["view/item/context"] ?? [];
    const expectedObjectCommands = [
      "nexus-ide.buildObject",
      "nexus-ide.getSQL",
      "nexus-ide.runTest",
      "nexus-ide.runLinter",
      "nexus-ide.generateDiagram",
      "nexus-ide.viewHistory",
      "nexus-ide.showProperties",
    ];
    for (const cmd of expectedObjectCommands) {
      const rule = itemContext.find((r) => r.command === cmd);
      assert.ok(rule, `expected ${cmd} in view/item/context`);
      assert.ok(
        rule!.when?.includes("view == genexusExplorer"),
        `${cmd} must be scoped to genexusExplorer`,
      );
      assert.ok(
        rule!.when?.includes("gx_"),
        `${cmd} must match gx_ object viewItems and exclude virtual root groups`,
      );
    }

    for (const cmd of ["nexus-ide.newObject", "nexus-ide.refreshTree"]) {
      const rule = itemContext.find((r) => r.command === cmd);
      assert.ok(rule, `expected container command ${cmd} in view/item/context`);
      assert.strictEqual(
        rule!.when,
        "view == genexusExplorer && viewItem =~ /^gx_(folder|module)$/",
      );
    }
  });

  test("taskDefinitions (genexus) and problemMatchers ($gx-build) are properly contributed", () => {
    const manifest = loadPackageManifest();
    const taskDef = manifest.contributes.taskDefinitions?.find(
      (entry) => entry.type === "genexus",
    );
    assert.ok(taskDef, "expected genexus entry in contributes.taskDefinitions");
    assert.deepStrictEqual(taskDef!.required, ["action"]);
    assert.deepStrictEqual(taskDef!.properties?.action?.enum, [
      "build_all",
      "build",
      "rebuild",
      "reorg",
      "specify",
    ]);
    assert.strictEqual(taskDef!.properties?.target?.type, "string");
    assert.deepStrictEqual(taskDef!.properties?.mode?.enum, ["compile_check"]);
    assert.strictEqual(taskDef!.properties?.environment?.type, "string");
    assert.strictEqual(taskDef!.properties?.force?.type, "boolean");

    const matcher = manifest.contributes.problemMatchers?.find(
      (entry) => entry.name === "gx-build",
    );
    assert.ok(matcher, "expected gx-build entry in contributes.problemMatchers");
    assert.strictEqual(matcher!.owner, "genexus-build");
    assert.ok(matcher!.pattern?.regexp, "expected regexp on gx-build pattern");
  });

  test("contributes.walkthroughs defines nexus-ide.gettingStarted with valid media assets and completionEvents", () => {
    const manifest = loadPackageManifest();
    const extensionRoot = path.resolve(__dirname, "..", "..", "..");
    const walkthroughs = manifest.contributes.walkthroughs ?? [];

    assert.ok(
      walkthroughs.length >= 1,
      "expected at least one walkthrough in contributes.walkthroughs",
    );

    const gettingStarted = walkthroughs.find(
      (entry) => entry.id === "nexus-ide.gettingStarted",
    );
    assert.ok(
      gettingStarted,
      "expected 'nexus-ide.gettingStarted' walkthrough in contributes.walkthroughs",
    );
    assert.ok(gettingStarted!.title.trim().length > 0, "walkthrough title must be non-empty");
    assert.ok(
      gettingStarted!.description.trim().length > 0,
      "walkthrough description must be non-empty",
    );
    assert.strictEqual(
      gettingStarted!.steps.length,
      4,
      "expected 4 guided onboarding steps in nexus-ide.gettingStarted",
    );

    const declaredCommands = new Set(
      manifest.contributes.commands.map((entry) => entry.command),
    );
    const declaredSettings = new Set(
      Object.keys(manifest.contributes.configuration?.properties ?? {}),
    );

    for (const walkthrough of walkthroughs) {
      for (const step of walkthrough.steps) {
        assert.ok(step.id.trim().length > 0, "walkthrough step id must be non-empty");
        assert.ok(step.title.trim().length > 0, `step '${step.id}' title must be non-empty`);
        assert.ok(
          step.description.trim().length > 0,
          `step '${step.id}' description must be non-empty`,
        );

        const markdownRelPath = step.media?.markdown;
        assert.ok(
          typeof markdownRelPath === "string" && markdownRelPath.trim().length > 0,
          `step '${step.id}' must declare media.markdown`,
        );
        const markdownAbsPath = path.resolve(extensionRoot, markdownRelPath!);
        assert.ok(
          fs.existsSync(markdownAbsPath),
          `walkthrough media file '${markdownRelPath}' referenced by step '${step.id}' must exist on disk`,
        );
        assert.ok(
          fs.readFileSync(markdownAbsPath, "utf8").trim().length > 0,
          `walkthrough media file '${markdownRelPath}' must not be empty`,
        );

        const completionEvents = step.completionEvents ?? [];
        assert.ok(
          completionEvents.length > 0,
          `step '${step.id}' must define at least one completionEvent`,
        );
        for (const event of completionEvents) {
          if (event.startsWith("onCommand:")) {
            const commandId = event.slice("onCommand:".length);
            assert.ok(
              declaredCommands.has(commandId),
              `walkthrough completionEvent '${event}' in step '${step.id}' must match a command in contributes.commands`,
            );
          } else if (event.startsWith("onSettingChanged:")) {
            const settingKey = event.slice("onSettingChanged:".length);
            assert.ok(
              declaredSettings.has(settingKey),
              `walkthrough completionEvent '${event}' in step '${step.id}' must match a setting in contributes.configuration.properties`,
            );
          }
        }
      }
    }

    const [step1, step2, step3, step4] = gettingStarted!.steps;
    assert.ok(
      step1.completionEvents?.includes("onSettingChanged:genexus.installationPath"),
      "step 1 must complete on genexus.installationPath change",
    );
    assert.ok(
      step1.completionEvents?.includes("onContext:genexus.kbReady"),
      "step 1 must also complete on genexus.kbReady for users keeping the default SDK path",
    );
    assert.ok(
      step2.completionEvents?.includes("onContext:genexus.kbReady"),
      "step 2 must complete on genexus.kbReady",
    );
    assert.ok(
      step3.completionEvents?.includes("onCommand:nexus-ide.indexKb"),
      "step 3 must complete on nexus-ide.indexKb",
    );
    assert.ok(
      step4.completionEvents?.includes("onCommand:nexus-ide.copyMcpConfig") &&
        step4.completionEvents?.includes("onCommand:nexus-ide.buildKb"),
      "step 4 must complete on nexus-ide.copyMcpConfig or nexus-ide.buildKb",
    );

    const explorerWelcome = manifest.contributes.viewsWelcome?.find(
      (entry) => entry.view === "genexusExplorer",
    );
    assert.ok(explorerWelcome, "expected viewsWelcome entry for genexusExplorer");
    assert.ok(
      explorerWelcome!.contents.includes("[Open KB](command:nexus-ide.openKb)"),
      "viewsWelcome must preserve the existing Open KB button",
    );
    assert.ok(
      explorerWelcome!.contents.includes("nexus-ide.gettingStarted"),
      "viewsWelcome must link to the Getting Started walkthrough",
    );

    const connectMcpMd = fs.readFileSync(
      path.resolve(extensionRoot, "resources", "walkthroughs", "connect-mcp.md"),
      "utf8",
    );
    assert.strictEqual(
      /\*\*GeneXus Build\*\*|output channel/i.test(connectMcpMd),
      false,
      "connect-mcp.md must not reference the removed 'GeneXus Build' output channel",
    );
    assert.ok(
      connectMcpMd.includes("VS Code Task terminal"),
      "connect-mcp.md must mention the VS Code Task terminal",
    );
    assert.ok(
      connectMcpMd.includes("Problems"),
      "connect-mcp.md must mention the Problems panel",
    );

    const openKbMd = fs.readFileSync(
      path.resolve(extensionRoot, "resources", "walkthroughs", "open-kb.md"),
      "utf8",
    );
    assert.ok(
      openKbMd.includes("genexus.kbPath") &&
        /unset/i.test(openKbMd) &&
        /already configured/i.test(openKbMd),
      "open-kb.md must explain Open KB behavior for both unset and configured genexus.kbPath",
    );
    assert.ok(
      step2.description.includes("genexus.kbPath") &&
        /unset/i.test(step2.description) &&
        /configured/i.test(step2.description),
      "openKb walkthrough step description must clarify unset vs configured genexus.kbPath behavior",
    );
  });

  test("CommandManager, extension, and SyncManager contain no mixed Portuguese UI copy", () => {
    const srcRoot = path.resolve(__dirname, "..", "..", "..", "src");
    const filesToCheck = [
      path.join(srcRoot, "managers", "CommandManager.ts"),
      path.join(srcRoot, "extension.ts"),
      path.join(srcRoot, "managers", "SyncManager.ts"),
    ];

    const forbiddenPortuguesePatterns = [
      /Selecione\s+um/i,
      /Selecione\s+uma/i,
      /Falha\s+ao\s+obter/i,
      /Falha\s+no\s+Build/i,
      /conclu[ií]do!/i,
      /Nenhum\s+snapshot\s+MCP/i,
      /Nenhum\s+erro\s+ou\s+aviso/i,
      /Erro\s+ao\s+salvar/i,
      /Erro\s+no\s+Auto-Fix/i,
      /Informe\s+o\s+valor/i,
      /Nome\s+do\s+novo\s+Procedimento/i,
      /Abra\s+um\s+objeto\s+GeneXus/i,
      /Nao\s+foi\s+possivel\s+resolver/i,
      /Indexando/i,
      /Reconstruindo\s+indice/i,
      /Construindo\s+[ií]ndice/i,
      /aguardando\s+materializacao/i,
      /KB\s+montada\s+no\s+Explorer/i,
      /KB\s+pronta\s+no\s+Explorer/i,
      /Workspace\s+espelho\s+pronto/i,
      /Workspace\s+recuperado/i,
      /Objeto\s+sincronizado/i,
      /KB\s+Atualizada/i,
    ];

    for (const filePath of filesToCheck) {
      const content = fs.readFileSync(filePath, "utf8");
      for (const pattern of forbiddenPortuguesePatterns) {
        assert.strictEqual(
          pattern.test(content),
          false,
          `found Portuguese UI string matching ${pattern} in ${path.basename(filePath)}`,
        );
      }
    }
  });

  test("KB Source Search view, welcome content, commands, and view/title actions are properly contributed", () => {
    const manifest = loadPackageManifest();
    const genexusViews = manifest.contributes.views?.genexus ?? [];
    const searchView = genexusViews.find((v) => v.id === "genexusSourceSearch");
    assert.ok(searchView, "expected genexusSourceSearch view under contributes.views.genexus");
    assert.strictEqual(searchView!.name, "KB Source Search");

    const searchWelcome = manifest.contributes.viewsWelcome?.find(
      (w) => w.view === "genexusSourceSearch",
    );
    assert.ok(searchWelcome, "expected viewsWelcome entry for genexusSourceSearch");
    assert.ok(
      searchWelcome!.contents.includes("command:nexus-ide.searchKbSource"),
      "genexusSourceSearch viewsWelcome must link to nexus-ide.searchKbSource",
    );

    const declaredById = new Map(
      manifest.contributes.commands.map((entry) => [entry.command, entry]),
    );
    for (const cmdId of [
      "nexus-ide.searchKbSource",
      "nexus-ide.searchKbSource.toggleCaseSensitive",
      "nexus-ide.searchKbSource.selectScope",
      "nexus-ide.searchKbSource.selectTypeFilter",
      "nexus-ide.searchKbSource.cancel",
      "nexus-ide.searchKbSource.clear",
    ]) {
      const decl = declaredById.get(cmdId);
      assert.ok(decl, `expected '${cmdId}' in contributes.commands`);
      assert.strictEqual(decl!.category, "GeneXus");
    }

    const viewTitleMenus = manifest.contributes.menus["view/title"] ?? [];
    assert.ok(
      viewTitleMenus.some(
        (rule) =>
          rule.command === "nexus-ide.searchKbSource" &&
          rule.when === "view == genexusExplorer",
      ),
      "expected nexus-ide.searchKbSource in KB Explorer view/title",
    );
    assert.ok(
      viewTitleMenus.some(
        (rule) =>
          rule.command === "nexus-ide.searchKbSource" &&
          rule.when === "view == genexusSourceSearch",
      ),
      "expected nexus-ide.searchKbSource in KB Source Search view/title",
    );
    assert.ok(
      viewTitleMenus.some(
        (rule) =>
          rule.command === "nexus-ide.searchKbSource.cancel" &&
          rule.when === "view == genexusSourceSearch && genexus.sourceSearchRunning",
      ),
      "expected cancel button gated on genexus.sourceSearchRunning",
    );
  });
});
