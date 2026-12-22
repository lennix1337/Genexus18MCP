import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  MCP_SERVER_LABEL,
  MCP_SERVER_PROVIDER_ID,
  STATE_KEY_MCP_DISCOVERY,
} from "../../constants";
import { GxActionsProvider } from "../../gxActionsProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import {
  buildCopyClaudeMcpConfigSnippet,
  buildCopyMcpConfigSnippet,
  CommandManager,
} from "../../managers/CommandManager";
import {
  buildClaudeDesktopMcpEntry,
  DEFAULT_CLAUDE_MCP_SERVER_NAME,
  DiscoverySnapshot,
  isThirdPartyMcpEntry,
  McpDiscoveryDependencies,
  McpDiscoveryManager,
  RefreshDiscoveryOptions,
} from "../../managers/McpDiscoveryManager";
import { Logger } from "../../utils/Logger";

function createFakeConfig(port?: number): vscode.WorkspaceConfiguration {
  return {
    get: <T>(section: string, defaultValue?: T): T => {
      if (section === "mcpPort" && port !== undefined) {
        return port as unknown as T;
      }
      return defaultValue as T;
    },
    has: (section: string) => section === "mcpPort" && port !== undefined,
    inspect: <T>(section: string) => {
      if (section === "mcpPort" && port !== undefined) {
        return {
          key: "genexus.mcpPort",
          workspaceValue: port as unknown as T,
        };
      }
      return undefined;
    },
    update: async () => undefined,
  };
}

function createFakeContext(
  extensionPath: string,
  extensionMode: vscode.ExtensionMode = vscode.ExtensionMode.Production,
  version = "4.10.0",
): {
  context: vscode.ExtensionContext;
  subscriptions: vscode.Disposable[];
} {
  const subscriptions: vscode.Disposable[] = [];
  const context = {
    extensionPath,
    extensionMode,
    subscriptions,
    extension: {
      packageJSON: { version },
    },
    globalState: {
      get: () => undefined,
      update: async () => undefined,
    },
  } as unknown as vscode.ExtensionContext;
  return { context, subscriptions };
}

function createFakeProvider(): GxFileSystemProvider {
  return {
    baseUrl: "http://127.0.0.1:5000/mcp",
  } as unknown as GxFileSystemProvider;
}

suite("McpDiscoveryManager - Native VS Code MCP Provider", () => {
  test("package.json declares engines.vscode ^1.101.0 and mcpServerDefinitionProviders", () => {
    const manifestPath = path.resolve(__dirname, "../../../package.json");
    const pkg = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

    assert.strictEqual(pkg.engines?.vscode, "^1.101.0");
    assert.strictEqual(pkg.devDependencies?.["@types/vscode"], "^1.101.0");
    assert.ok(Array.isArray(pkg.contributes?.mcpServerDefinitionProviders));
    const entry = pkg.contributes.mcpServerDefinitionProviders.find(
      (item: { id?: string; label?: string }) =>
        item.id === MCP_SERVER_PROVIDER_ID,
    );
    assert.ok(entry, "Expected mcpServerDefinitionProviders entry for genexus-mcp");
    assert.strictEqual(entry.label, MCP_SERVER_LABEL);
  });

  test("registers native HTTP server definition provider in Production and Development modes without creating .mcp_config.json", () => {
    for (const mode of [
      vscode.ExtensionMode.Production,
      vscode.ExtensionMode.Development,
    ]) {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "nexus-ide-mcp-reg-"),
      );
      try {
        const { context, subscriptions } = createFakeContext(tempDir, mode);
        const provider = createFakeProvider();
        let registeredId: string | undefined;
        let registeredProvider:
          | vscode.McpServerDefinitionProvider<vscode.McpHttpServerDefinition>
          | undefined;
        let providerDisposed = false;

        const manager = new McpDiscoveryManager(context, provider, {
          isWorkspaceTrusted: () => true,
          getConfiguration: () => createFakeConfig(5123),
          registerMcpServerDefinitionProvider: (id, mcpProvider) => {
            registeredId = id;
            registeredProvider = mcpProvider;
            return {
              dispose: () => {
                providerDisposed = true;
              },
            };
          },
          registerCommand: () => ({ dispose: () => undefined }),
          onDidChangeConfiguration: new vscode.EventEmitter<vscode.ConfigurationChangeEvent>()
            .event,
          onDidGrantWorkspaceTrust: new vscode.EventEmitter<void>().event,
        });

        manager.register();

        assert.strictEqual(registeredId, MCP_SERVER_PROVIDER_ID);
        assert.ok(registeredProvider);

        const definitions = registeredProvider!.provideMcpServerDefinitions(
          new vscode.CancellationTokenSource().token,
        ) as vscode.McpHttpServerDefinition[];
        assert.strictEqual(definitions.length, 1);
        assert.ok(definitions[0] instanceof vscode.McpHttpServerDefinition);
        assert.strictEqual(definitions[0].label, MCP_SERVER_LABEL);
        assert.strictEqual(
          definitions[0].uri.toString(),
          "http://127.0.0.1:5123/mcp",
        );
        assert.strictEqual(definitions[0].version, "4.10.0");

        assert.strictEqual(
          fs.existsSync(path.join(tempDir, ".mcp_config.json")),
          false,
          "Registration must never create .mcp_config.json",
        );

        for (const sub of subscriptions) {
          sub.dispose();
        }
        assert.strictEqual(
          providerDisposed,
          true,
          "Provider registration must be disposed through context.subscriptions",
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  test("emits onDidChangeMcpServerDefinitions on genexus.mcpPort change, trust grant, and backend recovery", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexus-ide-mcp-events-"),
    );
    try {
      const { context, subscriptions } = createFakeContext(tempDir);
      const provider = createFakeProvider();
      let activePort = 5000;
      let trusted = false;
      const configEmitter =
        new vscode.EventEmitter<vscode.ConfigurationChangeEvent>();
      const trustEmitter = new vscode.EventEmitter<void>();

      let registeredProvider:
        | vscode.McpServerDefinitionProvider<vscode.McpHttpServerDefinition>
        | undefined;

      const manager = new McpDiscoveryManager(context, provider, {
        isWorkspaceTrusted: () => trusted,
        getConfiguration: () => createFakeConfig(activePort),
        registerMcpServerDefinitionProvider: (_id, mcpProvider) => {
          registeredProvider = mcpProvider;
          return { dispose: () => undefined };
        },
        registerCommand: () => ({ dispose: () => undefined }),
        onDidChangeConfiguration: configEmitter.event,
        onDidGrantWorkspaceTrust: trustEmitter.event,
      });

      manager.register();

      let changeCount = 0;
      const listener = registeredProvider!.onDidChangeMcpServerDefinitions!(
        () => {
          changeCount += 1;
        },
      );
      subscriptions.push(listener, configEmitter, trustEmitter);

      // Untrusted initially: no definitions returned
      assert.deepStrictEqual(
        registeredProvider!.provideMcpServerDefinitions(
          new vscode.CancellationTokenSource().token,
        ),
        [],
      );

      // Trust granted -> fires change event and exposes server definition
      trusted = true;
      trustEmitter.fire();
      assert.strictEqual(changeCount, 1);

      let defs = registeredProvider!.provideMcpServerDefinitions(
        new vscode.CancellationTokenSource().token,
      ) as vscode.McpHttpServerDefinition[];
      assert.strictEqual(defs.length, 1);
      assert.strictEqual(defs[0].uri.toString(), "http://127.0.0.1:5000/mcp");

      // Unrelated config change -> does not fire
      configEmitter.fire({
        affectsConfiguration: (section: string) =>
          section === "genexus.logLevel",
      });
      assert.strictEqual(changeCount, 1);

      // genexus.mcpPort change -> fires and updates URL + provider.baseUrl
      activePort = 5288;
      configEmitter.fire({
        affectsConfiguration: (section: string) =>
          section === "genexus.mcpPort",
      });
      assert.strictEqual(changeCount, 2);
      assert.strictEqual(provider.baseUrl, "http://127.0.0.1:5288/mcp");

      defs = registeredProvider!.provideMcpServerDefinitions(
        new vscode.CancellationTokenSource().token,
      ) as vscode.McpHttpServerDefinition[];
      assert.strictEqual(defs[0].uri.toString(), "http://127.0.0.1:5288/mcp");

      // Backend start/recovery notification -> fires change event
      manager.notifyServerDefinitionsChanged();
      assert.strictEqual(changeCount, 3);

      for (const sub of subscriptions) {
        sub.dispose();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("resolveMcpServerDefinition ensures gateway is running in trusted workspaces and blocks untrusted workspaces", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexus-ide-mcp-resolve-"),
    );
    try {
      const { context } = createFakeContext(tempDir);
      const provider = createFakeProvider();
      let trusted = false;
      let ensureCalls = 0;
      let gatewayReady = true;

      const deps: McpDiscoveryDependencies = {
        isWorkspaceTrusted: () => trusted,
        getConfiguration: () => createFakeConfig(5300),
        ensureGatewayRunning: async () => {
          ensureCalls += 1;
          return gatewayReady;
        },
      };

      const manager = new McpDiscoveryManager(context, provider, deps);
      const candidate = new vscode.McpHttpServerDefinition(
        MCP_SERVER_LABEL,
        vscode.Uri.parse("http://127.0.0.1:5000/mcp"),
      );

      // Untrusted workspace: must not call ensureGatewayRunning
      const untrustedResult = await manager.resolveMcpServerDefinition(
        candidate,
        new vscode.CancellationTokenSource().token,
      );
      assert.strictEqual(untrustedResult, undefined);
      assert.strictEqual(ensureCalls, 0);

      // Trusted workspace + gateway ready: starts/reuses gateway and updates URI
      trusted = true;
      const resolved = await manager.resolveMcpServerDefinition(
        candidate,
        new vscode.CancellationTokenSource().token,
      );
      assert.strictEqual(ensureCalls, 1);
      assert.ok(resolved);
      assert.strictEqual(resolved!.uri.toString(), "http://127.0.0.1:5300/mcp");
      assert.strictEqual(provider.baseUrl, "http://127.0.0.1:5300/mcp");

      // Trusted workspace + gateway fails to start: returns undefined
      gatewayReady = false;
      const failedResult = await manager.resolveMcpServerDefinition(
        candidate,
        new vscode.CancellationTokenSource().token,
      );
      assert.strictEqual(ensureCalls, 2);
      assert.strictEqual(failedResult, undefined);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("package.json declares registerMcpGlobally and refreshMcpDiscovery and GxActionsProvider exposes Claude registration", () => {
    const manifestPath = path.resolve(__dirname, "../../../package.json");
    const pkg = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const commands: Array<{ command?: string; title?: string }> =
      pkg.contributes?.commands ?? [];

    assert.ok(
      commands.some((c) => c.command === "nexus-ide.registerMcpGlobally"),
      "Expected package.json to declare nexus-ide.registerMcpGlobally",
    );
    assert.ok(
      commands.some((c) => c.command === "nexus-ide.refreshMcpDiscovery"),
      "Expected package.json to declare nexus-ide.refreshMcpDiscovery",
    );

    const actionsProvider = new GxActionsProvider();
    const roots = actionsProvider.getChildren();
    const aiGroup = roots.find((item) => item.contextValue === "ai");
    assert.ok(aiGroup, "Expected AI Intelligence group in GxActionsProvider");

    const aiActions = actionsProvider.getChildren(aiGroup);
    assert.ok(
      aiActions.some((item) => item.command?.command === "nexus-ide.copyMcpConfig"),
      "Expected Copy MCP Config action in AI Intelligence group",
    );
    assert.ok(
      aiActions.some(
        (item) => item.command?.command === "nexus-ide.registerMcpGlobally",
      ),
      "Expected Register MCP in Claude Desktop action in AI Intelligence group",
    );
  });

  test("updateClaudeConfig uses npx launcher under genexus18mcp, cleans owned legacy keys, and refuses untrusted workspaces", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexus-ide-claude-cfg-"),
    );
    try {
      const claudePath = path.join(
        tempDir,
        "Claude",
        "claude_desktop_config.json",
      );
      const { context } = createFakeContext(tempDir);
      const provider = createFakeProvider();
      let trusted = false;

      const manager = new McpDiscoveryManager(context, provider, {
        isWorkspaceTrusted: () => trusted,
        platform: () => "win32",
        claudeConfigPath: () => claudePath,
      });

      // Untrusted workspace must not write config file
      const untrustedOk = await manager.updateClaudeConfig();
      assert.strictEqual(untrustedOk, false);
      assert.strictEqual(fs.existsSync(claudePath), false);

      // Trusted workspace writes npx launcher under genexus18mcp, removes owned legacy genexus/genexus18, and preserves other servers
      fs.mkdirSync(path.dirname(claudePath), { recursive: true });
      fs.writeFileSync(
        claudePath,
        JSON.stringify({
          mcpServers: {
            genexus: { command: "genexus-mcp", args: [] },
            genexus18: { command: "C:\\tools\\GxMcp.Gateway.exe", args: [] },
            other: { command: "other-cli" },
          },
        }),
      );

      trusted = true;
      const trustedOk = await manager.updateClaudeConfig();
      assert.strictEqual(trustedOk, true);

      const written = JSON.parse(fs.readFileSync(claudePath, "utf8"));
      assert.deepStrictEqual(
        written.mcpServers[DEFAULT_CLAUDE_MCP_SERVER_NAME],
        buildClaudeDesktopMcpEntry("win32"),
      );
      assert.strictEqual(
        written.mcpServers[DEFAULT_CLAUDE_MCP_SERVER_NAME].command,
        "npx.cmd",
      );
      assert.deepStrictEqual(
        written.mcpServers[DEFAULT_CLAUDE_MCP_SERVER_NAME].args,
        ["-y", "genexus-mcp@latest"],
      );
      assert.strictEqual(written.mcpServers.genexus, undefined);
      assert.strictEqual(written.mcpServers.genexus18, undefined);
      assert.strictEqual(
        JSON.stringify(written).includes("@modelcontextprotocol/server-http"),
        false,
      );
      assert.deepStrictEqual(written.mcpServers.other, {
        command: "other-cli",
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("updateClaudeConfig refuses to overwrite third-party HTTP genexus18mcp and preserves third-party HTTP legacy genexus", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexus-ide-claude-collision-"),
    );
    const warnings: string[] = [];
    const origShowWarning = vscode.window.showWarningMessage;
    (vscode.window as any).showWarningMessage = async (msg: string) => {
      warnings.push(msg);
      return undefined;
    };
    try {
      const claudePath = path.join(
        tempDir,
        "Claude",
        "claude_desktop_config.json",
      );
      fs.mkdirSync(path.dirname(claudePath), { recursive: true });

      const { context } = createFakeContext(tempDir);
      const provider = createFakeProvider();
      const manager = new McpDiscoveryManager(context, provider, {
        isWorkspaceTrusted: () => true,
        platform: () => "win32",
        claudeConfigPath: () => claudePath,
      });

      // 1. Third-party HTTP entry occupying genexus18mcp -> refuse and warn
      const collisionConfig = {
        mcpServers: {
          genexus18mcp: {
            type: "http",
            url: "https://official.genexus.example/mcp",
          },
          other: { command: "other-cli" },
        },
      };
      fs.writeFileSync(claudePath, JSON.stringify(collisionConfig, null, 2));

      const collisionOk = await manager.updateClaudeConfig();
      assert.strictEqual(collisionOk, false);
      assert.ok(
        warnings.some((w) => w.includes(DEFAULT_CLAUDE_MCP_SERVER_NAME)),
        "Expected collision warning mentioning genexus18mcp",
      );
      assert.deepStrictEqual(
        JSON.parse(fs.readFileSync(claudePath, "utf8")),
        collisionConfig,
      );

      // 2. Third-party HTTP entry under legacy genexus -> preserved while genexus18mcp is written
      const thirdPartyLegacy = {
        mcpServers: {
          genexus: {
            type: "http",
            url: "https://official.genexus.example/mcp",
          },
          other: { command: "other-cli" },
        },
      };
      fs.writeFileSync(claudePath, JSON.stringify(thirdPartyLegacy, null, 2));

      const safeOk = await manager.updateClaudeConfig();
      assert.strictEqual(safeOk, true);
      const afterSafe = JSON.parse(fs.readFileSync(claudePath, "utf8"));
      assert.deepStrictEqual(
        afterSafe.mcpServers.genexus,
        thirdPartyLegacy.mcpServers.genexus,
      );
      assert.deepStrictEqual(
        afterSafe.mcpServers[DEFAULT_CLAUDE_MCP_SERVER_NAME],
        buildClaudeDesktopMcpEntry("win32"),
      );
      assert.deepStrictEqual(afterSafe.mcpServers.other, {
        command: "other-cli",
      });

      // Helper assertions mirroring cli/lib/config.js
      assert.strictEqual(
        isThirdPartyMcpEntry({ type: "http", url: "http://127.0.0.1:5000/mcp" }),
        true,
      );
      assert.strictEqual(
        isThirdPartyMcpEntry({ command: "custom-mcp", args: ["--serve"] }),
        true,
      );
      assert.strictEqual(
        isThirdPartyMcpEntry({
          command: "npx.cmd",
          args: ["-y", "genexus-mcp@latest"],
        }),
        false,
      );
      assert.strictEqual(
        isThirdPartyMcpEntry({ command: "genexus-mcp", args: [] }),
        false,
      );
      assert.strictEqual(
        isThirdPartyMcpEntry({
          command: "node",
          env: { GX_CONFIG_PATH: "C:\\kb\\config.json" },
        }),
        false,
      );
    } finally {
      (vscode.window as any).showWarningMessage = origShowWarning;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("buildCopyMcpConfigSnippet and buildCopyClaudeMcpConfigSnippet generate valid VS Code HTTP and Claude Desktop stdio JSON", () => {
    const vscodeSnippet = buildCopyMcpConfigSnippet(5432);
    assert.strictEqual(vscodeSnippet.includes("start_mcp.bat"), false);
    assert.deepStrictEqual(JSON.parse(vscodeSnippet), {
      servers: {
        genexus: {
          type: "http",
          url: "http://127.0.0.1:5432/mcp",
        },
      },
    });

    const claudeWin = JSON.parse(buildCopyClaudeMcpConfigSnippet("win32"));
    assert.deepStrictEqual(claudeWin, {
      mcpServers: {
        genexus18mcp: {
          command: "npx.cmd",
          args: ["-y", "genexus-mcp@latest"],
        },
      },
    });

    const claudePosix = JSON.parse(buildCopyClaudeMcpConfigSnippet("linux"));
    assert.deepStrictEqual(claudePosix, {
      mcpServers: {
        genexus18mcp: {
          command: "npx",
          args: ["-y", "genexus-mcp@latest"],
        },
      },
    });
  });

  test("copyMcpConfig prompts for VS Code or Claude Desktop target and copies the matching schema", async () => {
    const extension = vscode.extensions.getExtension("lennix1337.nexus-ide");
    if (extension && !extension.isActive) {
      await extension.activate();
    }

    const origShowQuickPick = vscode.window.showQuickPick;
    let pickTarget: "vscode" | "claude" | "cancel" = "vscode";
    let capturedItems: Array<{ label: string; target?: string }> = [];

    (vscode.window as any).showQuickPick = async (items: any[]) => {
      capturedItems = items;
      if (pickTarget === "cancel") {
        return undefined;
      }
      return items.find((item) => item.target === pickTarget);
    };

    try {
      // 1. VS Code / GitHub Copilot selection
      pickTarget = "vscode";
      await vscode.commands.executeCommand("nexus-ide.copyMcpConfig");
      assert.strictEqual(capturedItems.length, 2);
      const copiedVscode = JSON.parse(await vscode.env.clipboard.readText());
      assert.strictEqual(copiedVscode.servers?.genexus?.type, "http");
      assert.match(
        copiedVscode.servers?.genexus?.url,
        /^http:\/\/127\.0\.0\.1:\d+\/mcp$/,
      );

      // 2. Claude Desktop selection
      pickTarget = "claude";
      await vscode.commands.executeCommand("nexus-ide.copyMcpConfig");
      const copiedClaude = JSON.parse(await vscode.env.clipboard.readText());
      assert.deepStrictEqual(copiedClaude, {
        mcpServers: {
          genexus18mcp: buildClaudeDesktopMcpEntry(process.platform),
        },
      });

      // 3. Cancelled QuickPick leaves clipboard untouched
      await vscode.env.clipboard.writeText("unchanged-sentinel");
      pickTarget = "cancel";
      await vscode.commands.executeCommand("nexus-ide.copyMcpConfig");
      assert.strictEqual(
        await vscode.env.clipboard.readText(),
        "unchanged-sentinel",
      );
    } finally {
      (vscode.window as any).showQuickPick = origShowQuickPick;
    }
  });

  test("discovery commands refresh snapshot on demand when missing and offer Retry Discovery / Open Output Log on failure", async () => {
    const commands = new Map<string, (...args: any[]) => any>();
    const subscriptions: vscode.Disposable[] = [];
    const state = new Map<string, unknown>();
    const openedDocs: Array<{ language?: string; content?: string }> = [];
    const infoMessages: string[] = [];
    const errorCalls: Array<{ message: string; actions: string[] }> = [];
    const progressTitles: string[] = [];
    let loggerShown = 0;

    const origRegisterCommand = vscode.commands.registerCommand;
    const origWithProgress = vscode.window.withProgress;
    const origShowError = vscode.window.showErrorMessage;
    const origShowInfo = vscode.window.showInformationMessage;
    const origShowQuickPick = vscode.window.showQuickPick;
    const origOpenTextDocument = vscode.workspace.openTextDocument;
    const origShowTextDocument = vscode.window.showTextDocument;
    const origLoggerShow = Logger.show;

    let errorActionsQueue: Array<string | undefined> = [];

    (vscode.commands as any).registerCommand = (
      id: string,
      cb: (...args: any[]) => any,
    ) => {
      commands.set(id, cb);
      return { dispose: () => undefined };
    };
    (vscode.window as any).withProgress = async (
      opts: { title?: string },
      task: (progress: any, token: any) => Promise<any>,
    ) => {
      if (opts?.title) {
        progressTitles.push(opts.title);
      }
      return task({ report: () => undefined }, { isCancellationRequested: false });
    };
    (vscode.window as any).showErrorMessage = async (
      message: string,
      ...actions: string[]
    ) => {
      errorCalls.push({ message, actions });
      return errorActionsQueue.shift();
    };
    (vscode.window as any).showInformationMessage = async (message: string) => {
      infoMessages.push(message);
      return undefined;
    };
    (vscode.window as any).showQuickPick = async () => undefined;
    (vscode.workspace as any).openTextDocument = async (opts: {
      language?: string;
      content?: string;
    }) => {
      openedDocs.push(opts);
      return opts as unknown as vscode.TextDocument;
    };
    (vscode.window as any).showTextDocument = async () => undefined;
    (Logger as any).show = () => {
      loggerShown += 1;
    };

    try {
      const sampleSnapshot: DiscoverySnapshot = {
        tools: [{ name: "genexus_whoami" }],
        resources: [{ name: "KB Status", uri: "genexus://status" }],
        resourceTemplates: [],
        prompts: [{ name: "review_object", description: "Review object" }],
        fetchedAt: "2026-12-22T00:00:00.000Z",
      };

      const refreshCalls: Array<RefreshDiscoveryOptions | undefined> = [];
      let refreshResults: Array<DiscoverySnapshot | null> = [];

      const fakeContext = {
        subscriptions,
        extensionPath: "",
        extensionUri: vscode.Uri.file("/"),
        globalState: {
          get: <T>(key: string) => state.get(key) as T | undefined,
          update: async (key: string, value: unknown) => {
            state.set(key, value);
          },
        },
      } as unknown as vscode.ExtensionContext;

      const manager = new CommandManager(
        fakeContext,
        createFakeProvider(),
        {} as any,
        { refreshAll: async () => undefined } as any,
        { setStatusBarMessage: () => undefined, updateActiveContext: () => undefined } as any,
        {} as any,
        undefined,
        undefined,
        async (options?: RefreshDiscoveryOptions) => {
          refreshCalls.push(options);
          const next = refreshResults.shift() ?? null;
          if (next) {
            state.set(STATE_KEY_MCP_DISCOVERY, next);
          }
          return next;
        },
      );
      manager.register();

      // 1. showMcpDiscovery with empty globalState: fails once, user clicks Retry Discovery, succeeds on retry
      refreshResults = [null, sampleSnapshot];
      errorActionsQueue = ["Retry Discovery"];
      await commands.get("nexus-ide.showMcpDiscovery")!();

      assert.strictEqual(refreshCalls.length, 2);
      assert.strictEqual(errorCalls.length, 1);
      assert.deepStrictEqual(errorCalls[0].actions, [
        "Retry Discovery",
        "Open Output Log",
      ]);
      assert.strictEqual(progressTitles.length, 2);
      assert.strictEqual(openedDocs.length, 1);
      assert.strictEqual(openedDocs[0].language, "json");
      assert.deepStrictEqual(
        JSON.parse(openedDocs[0].content!),
        sampleSnapshot,
      );

      // 2. openMcpResource with empty globalState triggers on-demand refresh and opens QuickPick
      state.delete(STATE_KEY_MCP_DISCOVERY);
      refreshResults = [sampleSnapshot];
      let resourcePickCount = 0;
      (vscode.window as any).showQuickPick = async (items: any[]) => {
        resourcePickCount = items.length;
        return undefined;
      };
      await commands.get("nexus-ide.openMcpResource")!();
      assert.strictEqual(refreshCalls.length, 3);
      assert.strictEqual(resourcePickCount, 1);

      // 3. runMcpPrompt with empty globalState fails and user clicks Open Output Log
      state.delete(STATE_KEY_MCP_DISCOVERY);
      refreshResults = [null];
      errorActionsQueue = ["Open Output Log"];
      await commands.get("nexus-ide.runMcpPrompt")!();
      assert.strictEqual(refreshCalls.length, 4);
      assert.strictEqual(loggerShown, 1);

      // 4. Manual refreshMcpDiscovery forces refresh with fallbackToCache: false even when cached
      state.set(STATE_KEY_MCP_DISCOVERY, sampleSnapshot);
      refreshResults = [sampleSnapshot];
      await commands.get("nexus-ide.refreshMcpDiscovery")!();
      assert.strictEqual(refreshCalls.length, 5);
      assert.deepStrictEqual(refreshCalls[4], { fallbackToCache: false });
      assert.ok(
        infoMessages.some((m) => m.includes("MCP discovery refreshed")),
        "Expected confirmation message after manual refresh",
      );
    } finally {
      (vscode.commands as any).registerCommand = origRegisterCommand;
      (vscode.window as any).withProgress = origWithProgress;
      (vscode.window as any).showErrorMessage = origShowError;
      (vscode.window as any).showInformationMessage = origShowInfo;
      (vscode.window as any).showQuickPick = origShowQuickPick;
      (vscode.workspace as any).openTextDocument = origOpenTextDocument;
      (vscode.window as any).showTextDocument = origShowTextDocument;
      (Logger as any).show = origLoggerShow;
    }
  });
});
