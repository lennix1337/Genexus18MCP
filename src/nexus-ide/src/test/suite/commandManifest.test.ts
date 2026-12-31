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

interface PackageManifest {
  contributes: {
    commands: ManifestCommand[];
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
    };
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
});
