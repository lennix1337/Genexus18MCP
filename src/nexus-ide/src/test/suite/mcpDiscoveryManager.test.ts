import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  MCP_SERVER_LABEL,
  MCP_SERVER_PROVIDER_ID,
} from "../../constants";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { buildCopyMcpConfigSnippet } from "../../managers/CommandManager";
import {
  buildClaudeDesktopMcpEntry,
  McpDiscoveryDependencies,
  McpDiscoveryManager,
} from "../../managers/McpDiscoveryManager";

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

  test("updateClaudeConfig uses genexus-mcp launcher and refuses untrusted workspaces", async () => {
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

      // Trusted workspace writes genexus-mcp launcher and preserves other servers
      fs.mkdirSync(path.dirname(claudePath), { recursive: true });
      fs.writeFileSync(
        claudePath,
        JSON.stringify({ mcpServers: { other: { command: "other-cli" } } }),
      );

      trusted = true;
      const trustedOk = await manager.updateClaudeConfig();
      assert.strictEqual(trustedOk, true);

      const written = JSON.parse(fs.readFileSync(claudePath, "utf8"));
      assert.deepStrictEqual(
        written.mcpServers.genexus,
        buildClaudeDesktopMcpEntry(),
      );
      assert.strictEqual(written.mcpServers.genexus.command, "genexus-mcp");
      assert.deepStrictEqual(written.mcpServers.genexus.args, []);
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

  test("copyMcpConfig generates valid VS Code servers HTTP JSON without start_mcp.bat", async () => {
    const snippet = buildCopyMcpConfigSnippet(5432);
    assert.strictEqual(snippet.includes("start_mcp.bat"), false);

    const parsed = JSON.parse(snippet);
    assert.deepStrictEqual(parsed, {
      servers: {
        genexus: {
          type: "http",
          url: "http://127.0.0.1:5432/mcp",
        },
      },
    });

    // Execute the registered command in the live extension host
    const extension = vscode.extensions.getExtension("lennix1337.nexus-ide");
    if (extension && !extension.isActive) {
      await extension.activate();
    }
    await vscode.commands.executeCommand("nexus-ide.copyMcpConfig");
    const copied = await vscode.env.clipboard.readText();
    assert.strictEqual(copied.includes("start_mcp.bat"), false);
    const copiedJson = JSON.parse(copied);
    assert.strictEqual(copiedJson.servers?.genexus?.type, "http");
    assert.match(
      copiedJson.servers?.genexus?.url,
      /^http:\/\/127\.0\.0\.1:\d+\/mcp$/,
    );
  });
});
