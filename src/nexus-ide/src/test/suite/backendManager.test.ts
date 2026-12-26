import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  BackendHealthMonitor,
  BackendManager,
  BackendStartFailure,
  BackendStartResult,
} from "../../managers/BackendManager";
import {
  ACTION_CHOOSE_ANOTHER_FOLDER,
  ACTION_MANAGE_TRUST,
  ACTION_OPEN_OUTPUT_LOG,
  ACTION_OPEN_SETTINGS,
  ACTION_SELECT_FOLDER,
  ACTION_USE_FOLDER_ANYWAY,
  BackendStartError,
  hasGxwFile,
  KbPreflightDependencies,
  notifyKbStartupFailure,
  runInteractiveKbPreflight,
} from "../../managers/KbPreflight";
import { GxFileSystemProvider } from "../../gxFileSystem";
import {
  CONFIG_AUTO_START,
  CONFIG_INSTALL_PATH,
  CONFIG_KB_PATH,
} from "../../constants";
import {
  buildGatewayIdentity,
  readGatewayLease,
  resolveGatewayConfigPath,
} from "../../utils/GatewayConfig";

/**
 * Characterization tests for the path-resolution + lease logic BackendManager
 * relies on before it ever spawns a process. The actual `cp.spawn` / process
 * lifecycle is NOT exercised here (per plan 051 scope: pure-ish parts only).
 */
suite("BackendManager path resolution + lease logic", () => {
  test("workspace trust blocks side effects only when VS Code explicitly reports false", () => {
    assert.strictEqual(BackendManager.canStartWorkspace(false), false);
    assert.strictEqual(BackendManager.canStartWorkspace(true), true);
    assert.strictEqual(BackendManager.canStartWorkspace(undefined), true);
  });

  test("runtime config is persisted only for an explicitly authorized start", () => {
    assert.strictEqual(BackendManager.shouldPersistRuntimeConfig(false, false), false);
    assert.strictEqual(BackendManager.shouldPersistRuntimeConfig(false, undefined), false);
    assert.strictEqual(BackendManager.shouldPersistRuntimeConfig(true, false), true);
    assert.strictEqual(BackendManager.shouldPersistRuntimeConfig(false, true), true);
  });

  function makeContext(
    extensionPath: string,
    extensionMode: vscode.ExtensionMode = vscode.ExtensionMode.Production,
  ): vscode.ExtensionContext {
    return { extensionPath, extensionMode } as unknown as vscode.ExtensionContext;
  }

  test("resolveBackendDirectory prefers a dev gateway build when present in Development mode", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-backend-dev-"));
    try {
      const extensionDir = path.join(tempRoot, "extension");
      fs.mkdirSync(extensionDir, { recursive: true });

      const devGatewayDir = path.join(tempRoot, "GxMcp.Gateway", "bin", "Debug", "net10.0-windows");
      fs.mkdirSync(devGatewayDir, { recursive: true });
      fs.writeFileSync(path.join(devGatewayDir, "GxMcp.Gateway.exe"), "");

      const manager = new BackendManager(
        makeContext(extensionDir, vscode.ExtensionMode.Development),
      ) as any;
      const resolved = manager.resolveBackendDirectory();

      assert.strictEqual(resolved.backendDir, devGatewayDir);
      assert.strictEqual(resolved.gatewayExe, path.join(devGatewayDir, "GxMcp.Gateway.exe"));
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("resolveBackendDirectory falls back to the packaged backend dir when nothing else exists", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-backend-none-"));
    try {
      const extensionDir = path.join(tempRoot, "extension");
      fs.mkdirSync(extensionDir, { recursive: true });

      const manager = new BackendManager(
        makeContext(extensionDir, vscode.ExtensionMode.Development),
      ) as any;
      const resolved = manager.resolveBackendDirectory();

      assert.strictEqual(resolved.backendDir, path.join(extensionDir, "backend"));
      assert.strictEqual(
        resolved.gatewayExe,
        path.join(extensionDir, "backend", "GxMcp.Gateway.exe"),
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("resolveBackendDirectory anchors to the packaged backend dir in Production mode, even when dev paths exist", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-backend-packaged-"));
    try {
      const extensionDir = path.join(tempRoot, "extension");
      fs.mkdirSync(extensionDir, { recursive: true });

      // A dev gateway build AND a publish dir both exist alongside the
      // packaged extension - a packaged (Production-mode) install must
      // never resolve to either of these dev-tree paths.
      const devGatewayDir = path.join(tempRoot, "GxMcp.Gateway", "bin", "Debug", "net10.0-windows");
      fs.mkdirSync(devGatewayDir, { recursive: true });
      fs.writeFileSync(path.join(devGatewayDir, "GxMcp.Gateway.exe"), "");

      const publishDir = path.join(tempRoot, "publish");
      fs.mkdirSync(publishDir, { recursive: true });
      fs.writeFileSync(path.join(publishDir, "GxMcp.Gateway.exe"), "");

      const packagedBackendDir = path.join(extensionDir, "backend");
      fs.mkdirSync(packagedBackendDir, { recursive: true });
      fs.writeFileSync(path.join(packagedBackendDir, "GxMcp.Gateway.exe"), "");

      const manager = new BackendManager(
        makeContext(extensionDir, vscode.ExtensionMode.Production),
      ) as any;
      const resolved = manager.resolveBackendDirectory();

      assert.strictEqual(resolved.backendDir, packagedBackendDir);
      assert.strictEqual(
        resolved.gatewayExe,
        path.join(packagedBackendDir, "GxMcp.Gateway.exe"),
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("resolveBackendDirectory falls back to the publish dir in Development mode when only it exists", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-backend-publish-"));
    try {
      const extensionDir = path.join(tempRoot, "src", "extension");
      fs.mkdirSync(extensionDir, { recursive: true });

      const publishDir = path.join(tempRoot, "publish");
      fs.mkdirSync(publishDir, { recursive: true });
      fs.writeFileSync(path.join(publishDir, "GxMcp.Gateway.exe"), "");

      const manager = new BackendManager(
        makeContext(extensionDir, vscode.ExtensionMode.Development),
      ) as any;
      const resolved = manager.resolveBackendDirectory();

      assert.strictEqual(resolved.backendDir, publishDir);
      assert.strictEqual(resolved.gatewayExe, path.join(publishDir, "GxMcp.Gateway.exe"));
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("resolveLaunchSpec runs the exe directly when present", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-launch-exe-"));
    try {
      fs.writeFileSync(path.join(tempRoot, "GxMcp.Gateway.exe"), "");
      const manager = new BackendManager(makeContext(tempRoot)) as any;
      const spec = manager.resolveLaunchSpec(tempRoot);

      assert.strictEqual(spec.command, path.join(tempRoot, "GxMcp.Gateway.exe"));
      assert.deepStrictEqual(spec.args, []);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("resolveLaunchSpec falls back to 'dotnet <dll>' when only the dll is present", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-launch-dll-"));
    try {
      fs.writeFileSync(path.join(tempRoot, "GxMcp.Gateway.dll"), "");
      const manager = new BackendManager(makeContext(tempRoot)) as any;
      const spec = manager.resolveLaunchSpec(tempRoot);

      assert.strictEqual(spec.command, "dotnet");
      assert.deepStrictEqual(spec.args, [path.join(tempRoot, "GxMcp.Gateway.dll")]);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("isProcessAlive rejects non-positive / non-integer pids without calling process.kill", () => {
    const manager = new BackendManager(makeContext(os.tmpdir())) as any;
    assert.strictEqual(manager.isProcessAlive(0), false);
    assert.strictEqual(manager.isProcessAlive(-5), false);
    assert.strictEqual(manager.isProcessAlive(1.5), false);
    assert.strictEqual(manager.isProcessAlive(Number.NaN), false);
  });

  test("isProcessAlive reports the current process as alive", () => {
    const manager = new BackendManager(makeContext(os.tmpdir())) as any;
    assert.strictEqual(manager.isProcessAlive(process.pid), true);
  });

  test("isProcessAlive reports an implausible pid as not alive", () => {
    const manager = new BackendManager(makeContext(os.tmpdir())) as any;
    // PID space on Windows/most OSes won't have a live process this high.
    assert.strictEqual(manager.isProcessAlive(999_999_999), false);
  });
});

suite("GatewayConfig lease + identity helpers", () => {
  test("resolveGatewayConfigPath prefers the workspace-root config.json over backend/config.json", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-cfgpath-"));
    try {
      const extensionDir = path.join(tempRoot, "src", "nexus-ide");
      fs.mkdirSync(extensionDir, { recursive: true });
      const rootConfig = path.join(tempRoot, "config.json");
      fs.writeFileSync(rootConfig, "{}");

      const resolved = resolveGatewayConfigPath(extensionDir);
      assert.strictEqual(resolved, rootConfig);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("resolveGatewayConfigPath falls back to backend/config.json when the root one is absent", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-cfgpath-fallback-"));
    try {
      const extensionDir = path.join(tempRoot, "extension");
      const backendConfig = path.join(extensionDir, "backend", "config.json");
      fs.mkdirSync(path.dirname(backendConfig), { recursive: true });
      fs.writeFileSync(backendConfig, "{}");

      const resolved = resolveGatewayConfigPath(extensionDir);
      assert.strictEqual(resolved, backendConfig);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("buildGatewayIdentity normalizes paths and derives a stable instance key", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-identity-"));
    try {
      const extensionDir = path.join(tempRoot, "extension");
      fs.mkdirSync(extensionDir, { recursive: true });

      const kbPath = path.join(tempRoot, "MyKB") + path.sep;
      const installPath = path.join(tempRoot, "GeneXus18");

      const identityA = buildGatewayIdentity(extensionDir, undefined, kbPath, installPath);
      const identityB = buildGatewayIdentity(
        extensionDir,
        undefined,
        kbPath.toUpperCase(),
        installPath.toUpperCase(),
      );

      // Trailing separators and casing must not change the derived identity key
      // (this is what lets the manager recognize "the same" running instance).
      assert.strictEqual(identityA.instanceKey, identityB.instanceKey);
      assert.strictEqual(identityA.kbPath, path.resolve(kbPath).replace(/[\\/]+$/, "").toLowerCase());
      assert.ok(identityA.leasePath.endsWith(".json"));
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("buildGatewayIdentity changes the instance key when the KB path differs", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-identity-diff-"));
    try {
      const extensionDir = path.join(tempRoot, "extension");
      fs.mkdirSync(extensionDir, { recursive: true });
      const installPath = path.join(tempRoot, "GeneXus18");

      const identityA = buildGatewayIdentity(
        extensionDir,
        undefined,
        path.join(tempRoot, "KB_A"),
        installPath,
      );
      const identityB = buildGatewayIdentity(
        extensionDir,
        undefined,
        path.join(tempRoot, "KB_B"),
        installPath,
      );

      assert.notStrictEqual(identityA.instanceKey, identityB.instanceKey);
      assert.notStrictEqual(identityA.leasePath, identityB.leasePath);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("readGatewayLease returns undefined for a missing lease file and parses one that exists", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-lease-"));
    try {
      const missingPath = path.join(tempRoot, "missing.json");
      assert.strictEqual(readGatewayLease(missingPath), undefined);

      const leasePath = path.join(tempRoot, "lease.json");
      const record = {
        instanceKey: "key-1",
        processId: process.pid,
        httpPort: 5000,
        kbPath: "c:\\kb",
        programDir: "c:\\gx",
        shadowPath: "c:\\kb\\.gx_mirror",
        updatedUtc: new Date().toISOString(),
      };
      fs.writeFileSync(leasePath, JSON.stringify(record));

      const parsed = readGatewayLease(leasePath);
      assert.deepStrictEqual(parsed, record);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("readGatewayLease returns undefined for a corrupt lease file instead of throwing", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-lease-corrupt-"));
    try {
      const leasePath = path.join(tempRoot, "lease.json");
      fs.writeFileSync(leasePath, "{ not valid json");

      assert.strictEqual(readGatewayLease(leasePath), undefined);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

suite("BackendManager structured preflight & installationPath validation", () => {
  function makeContext(
    extensionPath: string,
    extensionMode: vscode.ExtensionMode = vscode.ExtensionMode.Production,
  ): vscode.ExtensionContext {
    return { extensionPath, extensionMode } as unknown as vscode.ExtensionContext;
  }

  function makeFakeConfig(values: Record<string, unknown>, explicitKeys: string[] = []): vscode.WorkspaceConfiguration {
    const explicitSet = new Set(explicitKeys);
    return {
      get<T>(section: string, defaultValue?: T): T {
        return (section in values ? values[section] : defaultValue) as T;
      },
      inspect<T>(section: string) {
        if (!explicitSet.has(section)) {
          return { key: section };
        }
        return {
          key: section,
          globalValue: values[section] as T,
        };
      },
      has(section: string) {
        return section in values;
      },
      update: async () => undefined,
    } as unknown as vscode.WorkspaceConfiguration;
  }

  test("findBestInstallationPath validates directory existence on disk", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-install-check-"));
    try {
      const existingDir = path.join(tempRoot, "GeneXus18");
      fs.mkdirSync(existingDir, { recursive: true });
      const fileNotDir = path.join(tempRoot, "not-a-dir.txt");
      fs.writeFileSync(fileNotDir, "hello");
      const missingDir = path.join(tempRoot, "DoesNotExist");

      const manager = new BackendManager(makeContext(tempRoot));

      assert.strictEqual(
        manager.findBestInstallationPath(makeFakeConfig({ [CONFIG_INSTALL_PATH]: existingDir })),
        existingDir,
      );
      assert.strictEqual(
        manager.findBestInstallationPath(makeFakeConfig({ [CONFIG_INSTALL_PATH]: missingDir })),
        "",
      );
      assert.strictEqual(
        manager.findBestInstallationPath(makeFakeConfig({ [CONFIG_INSTALL_PATH]: fileNotDir })),
        "",
      );
      assert.strictEqual(
        manager.findBestInstallationPath(makeFakeConfig({ [CONFIG_INSTALL_PATH]: "   " })),
        "",
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("checkPreflight returns untrusted-workspace when workspace trust is false", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-untrusted-"));
    const originalIsTrusted = BackendManager.isWorkspaceTrusted;
    try {
      BackendManager.isWorkspaceTrusted = () => false;
      const manager = new BackendManager(makeContext(tempRoot));

      const result = await manager.checkPreflight(
        makeFakeConfig({ [CONFIG_KB_PATH]: tempRoot, [CONFIG_INSTALL_PATH]: tempRoot }),
      );

      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.strictEqual(result.reason, "untrusted-workspace");
      }
    } finally {
      BackendManager.isWorkspaceTrusted = originalIsTrusted;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("checkPreflight returns missing-kb-path when kbPath is empty or nonexistent", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-missing-kb-"));
    const originalIsTrusted = BackendManager.isWorkspaceTrusted;
    try {
      BackendManager.isWorkspaceTrusted = () => true;
      const manager = new BackendManager(makeContext(tempRoot));

      const missingKb = path.join(tempRoot, "MissingKB");
      const result = await manager.checkPreflight(
        makeFakeConfig(
          { [CONFIG_KB_PATH]: missingKb, [CONFIG_INSTALL_PATH]: tempRoot },
          [CONFIG_KB_PATH],
        ),
      );

      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.strictEqual(result.reason, "missing-kb-path");
        assert.strictEqual(result.path, missingKb);
      }
    } finally {
      BackendManager.isWorkspaceTrusted = originalIsTrusted;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("checkPreflight returns invalid-installation-path immediately when installationPath does not exist", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-bad-install-"));
    const originalIsTrusted = BackendManager.isWorkspaceTrusted;
    try {
      BackendManager.isWorkspaceTrusted = () => true;
      const kbDir = path.join(tempRoot, "MyKB");
      fs.mkdirSync(kbDir, { recursive: true });
      const missingInstallDir = path.join(tempRoot, "MissingGeneXus18");

      const backendDir = path.join(tempRoot, "backend");
      fs.mkdirSync(backendDir, { recursive: true });
      fs.writeFileSync(path.join(backendDir, "GxMcp.Gateway.exe"), "");

      const manager = new BackendManager(makeContext(tempRoot));
      const result = await manager.checkPreflight(
        makeFakeConfig(
          { [CONFIG_KB_PATH]: kbDir, [CONFIG_INSTALL_PATH]: missingInstallDir },
          [CONFIG_KB_PATH, CONFIG_INSTALL_PATH],
        ),
      );

      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.strictEqual(result.reason, "invalid-installation-path");
        assert.strictEqual(result.path, missingInstallDir);
      }
    } finally {
      BackendManager.isWorkspaceTrusted = originalIsTrusted;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("checkPreflight returns missing-gateway-binary when directories exist but gateway exe is absent", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-missing-gw-"));
    const originalIsTrusted = BackendManager.isWorkspaceTrusted;
    try {
      BackendManager.isWorkspaceTrusted = () => true;
      const kbDir = path.join(tempRoot, "MyKB");
      const installDir = path.join(tempRoot, "GeneXus18");
      fs.mkdirSync(kbDir, { recursive: true });
      fs.mkdirSync(installDir, { recursive: true });

      const manager = new BackendManager(makeContext(tempRoot));
      const result = await manager.checkPreflight(
        makeFakeConfig(
          { [CONFIG_KB_PATH]: kbDir, [CONFIG_INSTALL_PATH]: installDir },
          [CONFIG_KB_PATH, CONFIG_INSTALL_PATH],
        ),
      );

      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.strictEqual(result.reason, "missing-gateway-binary");
        assert.strictEqual(
          result.path,
          path.join(tempRoot, "backend", "GxMcp.Gateway.exe"),
        );
      }
    } finally {
      BackendManager.isWorkspaceTrusted = originalIsTrusted;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("start returns auto-start-disabled without persisting config when autoStart is false", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-autostart-off-"));
    const originalIsTrusted = BackendManager.isWorkspaceTrusted;
    try {
      BackendManager.isWorkspaceTrusted = () => true;
      const kbDir = path.join(tempRoot, "MyKB");
      const installDir = path.join(tempRoot, "GeneXus18");
      const backendDir = path.join(tempRoot, "backend");
      fs.mkdirSync(kbDir, { recursive: true });
      fs.mkdirSync(installDir, { recursive: true });
      fs.mkdirSync(backendDir, { recursive: true });
      fs.writeFileSync(path.join(backendDir, "GxMcp.Gateway.exe"), "");

      const configPath = path.join(backendDir, "config.json");
      const originalConfig = JSON.stringify({ Environment: { KBPath: "original" } });
      fs.writeFileSync(configPath, originalConfig);

      const manager = new BackendManager(makeContext(tempRoot));
      const fakeConfig = makeFakeConfig(
        {
          [CONFIG_KB_PATH]: kbDir,
          [CONFIG_INSTALL_PATH]: installDir,
          [CONFIG_AUTO_START]: false,
        },
        [CONFIG_KB_PATH, CONFIG_INSTALL_PATH],
      );
      manager.checkPreflight = async () => ({
        ok: true,
        config: fakeConfig,
        configFile: configPath,
        persistedConfig: JSON.parse(originalConfig),
        backendDir,
        gatewayExe: path.join(backendDir, "GxMcp.Gateway.exe"),
        kbPath: kbDir,
        installationPath: installDir,
      });

      const fakeProvider = {
        callMcpMethod: async () => {
          throw new Error("ECONNREFUSED");
        },
      } as unknown as GxFileSystemProvider;

      const result = await manager.start(fakeProvider, false);
      assert.strictEqual(result.ok, false);
      if (!result.ok) {
        assert.strictEqual(result.reason, "auto-start-disabled");
      }
      assert.strictEqual(fs.readFileSync(configPath, "utf8"), originalConfig);
    } finally {
      BackendManager.isWorkspaceTrusted = originalIsTrusted;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

suite("KbPreflight interactive setup flow & failure notifications", () => {
  function makeDeps(
    overrides: Partial<KbPreflightDependencies>,
  ): KbPreflightDependencies {
    return {
      checkPreflight: async () => ({ ok: true } as any),
      showOpenDialog: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      executeCommand: async () => undefined,
      updateSetting: async () => undefined,
      hasGxwFile: () => true,
      showOutputLog: () => undefined,
      ...overrides,
    };
  }

  test("hasGxwFile detects .gxw files case-insensitively", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ide-gxw-"));
    try {
      assert.strictEqual(hasGxwFile(tempRoot), false);
      fs.writeFileSync(path.join(tempRoot, "SampleKB.GXW"), "");
      assert.strictEqual(hasGxwFile(tempRoot), true);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("untrusted workspace shows warning with Manage Workspace Trust and runs workbench.trust.manage", async () => {
    const commandsRun: string[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];

    const outcome = await runInteractiveKbPreflight(
      makeDeps({
        checkPreflight: async () => ({
          ok: false,
          reason: "untrusted-workspace",
          message: "Workspace trust is required.",
        }),
        showWarningMessage: async (msg, ...items) => {
          warnings.push(msg);
          assert.ok(items.includes(ACTION_MANAGE_TRUST));
          return ACTION_MANAGE_TRUST;
        },
        showErrorMessage: async (msg) => {
          errors.push(msg);
          return undefined;
        },
        executeCommand: async (cmd) => {
          commandsRun.push(cmd);
        },
      }),
    );

    assert.deepStrictEqual(outcome, { ok: false, cancelled: true });
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(errors.length, 0);
    assert.deepStrictEqual(commandsRun, ["workbench.trust.manage"]);
  });

  test("empty kbPath opens folder picker, saves selected folder, and succeeds in one flow", async () => {
    const saved: Array<{ key: string; value: string }> = [];
    let calls = 0;

    const outcome = await runInteractiveKbPreflight(
      makeDeps({
        checkPreflight: async () => {
          calls++;
          if (calls === 1) {
            return {
              ok: false,
              reason: "missing-kb-path",
              message: "KB path missing.",
            };
          }
          return { ok: true } as any;
        },
        showOpenDialog: async () => [vscode.Uri.file("/tmp/MyKB")],
        hasGxwFile: () => true,
        updateSetting: async (key, value) => {
          saved.push({ key, value });
        },
      }),
    );

    assert.deepStrictEqual(outcome, { ok: true });
    assert.strictEqual(calls, 2);
    assert.deepStrictEqual(saved, [
      { key: CONFIG_KB_PATH, value: vscode.Uri.file("/tmp/MyKB").fsPath },
    ]);
  });

  test("missing .gxw file warns user and supports re-picking or using folder anyway", async () => {
    const saved: Array<{ key: string; value: string }> = [];
    const warnings: string[] = [];
    let dialogCall = 0;
    let preflightCall = 0;

    const outcome = await runInteractiveKbPreflight(
      makeDeps({
        checkPreflight: async () => {
          preflightCall++;
          if (preflightCall <= 2) {
            return {
              ok: false,
              reason: "missing-kb-path",
              message: "KB path missing.",
            };
          }
          return { ok: true } as any;
        },
        showOpenDialog: async () => {
          dialogCall++;
          return dialogCall === 1
            ? [vscode.Uri.file("/tmp/WrongDir")]
            : [vscode.Uri.file("/tmp/CustomKB")];
        },
        hasGxwFile: () => false,
        showWarningMessage: async (msg) => {
          warnings.push(msg);
          return warnings.length === 1
            ? ACTION_CHOOSE_ANOTHER_FOLDER
            : ACTION_USE_FOLDER_ANYWAY;
        },
        updateSetting: async (key, value) => {
          saved.push({ key, value });
        },
      }),
    );

    assert.deepStrictEqual(outcome, { ok: true });
    assert.strictEqual(warnings.length, 2);
    assert.deepStrictEqual(saved, [
      { key: CONFIG_KB_PATH, value: vscode.Uri.file("/tmp/CustomKB").fsPath },
    ]);
  });

  test("canceling KB folder picker exits cleanly without error toast", async () => {
    const errors: string[] = [];
    const saved: string[] = [];

    const outcome = await runInteractiveKbPreflight(
      makeDeps({
        checkPreflight: async () => ({
          ok: false,
          reason: "missing-kb-path",
          message: "KB path missing.",
        }),
        showOpenDialog: async () => undefined,
        showErrorMessage: async (msg) => {
          errors.push(msg);
          return undefined;
        },
        updateSetting: async (key) => {
          saved.push(key);
        },
      }),
    );

    assert.deepStrictEqual(outcome, { ok: false, cancelled: true });
    assert.strictEqual(errors.length, 0);
    assert.strictEqual(saved.length, 0);
  });

  test("invalid installationPath prompts for folder or settings and saves chosen folder", async () => {
    const saved: Array<{ key: string; value: string }> = [];
    let calls = 0;

    const outcome = await runInteractiveKbPreflight(
      makeDeps({
        checkPreflight: async () => {
          calls++;
          if (calls === 1) {
            return {
              ok: false,
              reason: "invalid-installation-path",
              message: "Install path not found.",
              path: "C:\\Missing\\GeneXus18",
            };
          }
          return { ok: true } as any;
        },
        showWarningMessage: async (_msg, ...items) => {
          assert.ok(items.includes(ACTION_SELECT_FOLDER));
          assert.ok(items.includes(ACTION_OPEN_SETTINGS));
          return ACTION_SELECT_FOLDER;
        },
        showOpenDialog: async () => [vscode.Uri.file("/tmp/GeneXus18")],
        updateSetting: async (key, value) => {
          saved.push({ key, value });
        },
      }),
    );

    assert.deepStrictEqual(outcome, { ok: true });
    assert.deepStrictEqual(saved, [
      { key: CONFIG_INSTALL_PATH, value: vscode.Uri.file("/tmp/GeneXus18").fsPath },
    ]);
  });

  test("invalid installationPath Open Settings action opens genexus.installationPath setting", async () => {
    const commands: Array<{ cmd: string; args: unknown[] }> = [];

    const outcome = await runInteractiveKbPreflight(
      makeDeps({
        checkPreflight: async () => ({
          ok: false,
          reason: "invalid-installation-path",
          message: "Install path not found.",
        }),
        showWarningMessage: async () => ACTION_OPEN_SETTINGS,
        executeCommand: async (cmd, ...args) => {
          commands.push({ cmd, args });
        },
      }),
    );

    assert.deepStrictEqual(outcome, { ok: false, cancelled: true });
    assert.deepStrictEqual(commands, [
      { cmd: "workbench.action.openSettings", args: ["genexus.installationPath"] },
    ]);
  });

  test("notifyKbStartupFailure translates BackendStartError into actionable Settings and Output Log actions", async () => {
    let outputShown = false;
    const commands: Array<{ cmd: string; args: unknown[] }> = [];
    const failure: BackendStartFailure = {
      ok: false,
      reason: "gateway-startup-error",
      message: "Gateway timed out.",
      detail: "ECONNREFUSED",
    };

    await notifyKbStartupFailure("Open KB", new BackendStartError(failure, "Open KB"), {
      showErrorMessage: async (msg, ...items) => {
        assert.ok(msg.includes("Open KB"));
        assert.ok(items.includes(ACTION_OPEN_SETTINGS));
        assert.ok(items.includes(ACTION_OPEN_OUTPUT_LOG));
        return ACTION_OPEN_OUTPUT_LOG;
      },
      executeCommand: async (cmd, ...args) => {
        commands.push({ cmd, args });
      },
      showOutputLog: () => {
        outputShown = true;
      },
    });

    assert.strictEqual(outputShown, true);
    assert.strictEqual(commands.length, 0);

    await notifyKbStartupFailure("Refresh Tree", failure, {
      showErrorMessage: async () => ACTION_OPEN_SETTINGS,
      executeCommand: async (cmd, ...args) => {
        commands.push({ cmd, args });
      },
      showOutputLog: () => undefined,
    });

    assert.deepStrictEqual(commands, [
      { cmd: "workbench.action.openSettings", args: ["genexus"] },
    ]);
  });
});

suite("BackendHealthMonitor recovery hardening", () => {
  function makeContext(extensionPath = os.tmpdir()): vscode.ExtensionContext {
    return {
      extensionPath,
      extensionMode: vscode.ExtensionMode.Production,
    } as unknown as vscode.ExtensionContext;
  }

  test("repeated failures while a warning is visible open only one English warning and reset consecutive failures immediately", async () => {
    const origShowWarning = vscode.window.showWarningMessage;
    const warnings: Array<{ message: string; items: string[] }> = [];
    let resolveWarning!: (choice: string | undefined) => void;

    (vscode.window as any).showWarningMessage = (
      message: string,
      ...items: string[]
    ) => {
      warnings.push({ message, items });
      return new Promise<string | undefined>((resolve) => {
        resolveWarning = resolve;
      });
    };

    try {
      let pingCalls = 0;
      const fakeProvider = {
        isBulkIndexing: false,
        callMcpMethod: async () => {
          pingCalls++;
          throw new Error("ECONNREFUSED");
        },
      } as unknown as GxFileSystemProvider;

      const fakeManager = {
        restart: async (): Promise<BackendStartResult> => ({ ok: true, reused: false }),
      } as unknown as BackendManager;

      const monitor = new BackendHealthMonitor(fakeProvider, makeContext(), fakeManager);

      await monitor.check();
      await monitor.check();
      assert.strictEqual(warnings.length, 0);

      // Third failure triggers the warning and resets _consecutiveFailures immediately
      await monitor.check();
      assert.strictEqual(warnings.length, 1);
      assert.strictEqual(warnings[0].message, "GeneXus MCP Server stopped responding.");
      assert.deepStrictEqual(warnings[0].items, ["Restart Services", "Wait"]);
      assert.strictEqual((monitor as any)._consecutiveFailures, 0);

      // Additional health checks while the warning is still open must be ignored
      await monitor.check();
      await monitor.check();
      await monitor.check();
      assert.strictEqual(warnings.length, 1);
      assert.strictEqual(pingCalls, 3);

      // Dismissing with "Wait" clears the guard so 3 new failures are required
      resolveWarning("Wait");
      await new Promise((resolve) => setImmediate(resolve));

      await monitor.check();
      await monitor.check();
      assert.strictEqual(warnings.length, 1);
      await monitor.check();
      assert.strictEqual(warnings.length, 2);
      resolveWarning(undefined);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      (vscode.window as any).showWarningMessage = origShowWarning;
    }
  });

  test("clicking Restart Services passes forceStart=true and routes restart failures to notifyKbStartupFailure", async () => {
    const origShowWarning = vscode.window.showWarningMessage;
    const origShowError = vscode.window.showErrorMessage;
    const origExecuteCommand = vscode.commands.executeCommand;

    const restartCalls: Array<{ provider: unknown; forceStart: boolean }> = [];
    const errorNotifications: Array<{ message: string; items: string[] }> = [];
    const executedCommands: Array<{ command: string; args: unknown[] }> = [];

    (vscode.window as any).showWarningMessage = async () => "Restart Services";
    (vscode.window as any).showErrorMessage = async (
      message: string,
      ...items: string[]
    ) => {
      errorNotifications.push({ message, items });
      return ACTION_OPEN_SETTINGS;
    };
    (vscode.commands as any).executeCommand = async (
      command: string,
      ...args: unknown[]
    ) => {
      executedCommands.push({ command, args });
      return undefined;
    };

    try {
      const fakeProvider = {
        isBulkIndexing: false,
        callMcpMethod: async () => {
          throw new Error("timeout");
        },
      } as unknown as GxFileSystemProvider;

      const fakeManager = {
        restart: async (
          provider: GxFileSystemProvider,
          forceStart = false,
        ): Promise<BackendStartResult> => {
          restartCalls.push({ provider, forceStart });
          return {
            ok: false,
            reason: "gateway-startup-error",
            message: "GeneXus MCP Gateway did not become ready in time.",
          };
        },
      } as unknown as BackendManager;

      const monitor = new BackendHealthMonitor(fakeProvider, makeContext(), fakeManager);

      await monitor.check();
      await monitor.check();
      await monitor.check();
      await new Promise((resolve) => setImmediate(resolve));

      assert.strictEqual(restartCalls.length, 1);
      assert.strictEqual(restartCalls[0].provider, fakeProvider);
      assert.strictEqual(restartCalls[0].forceStart, true);

      assert.strictEqual(errorNotifications.length, 1);
      assert.ok(errorNotifications[0].message.includes("Backend Restart"));
      assert.ok(errorNotifications[0].items.includes(ACTION_OPEN_SETTINGS));
      assert.ok(errorNotifications[0].items.includes(ACTION_OPEN_OUTPUT_LOG));
      assert.deepStrictEqual(executedCommands, [
        { command: "workbench.action.openSettings", args: ["genexus"] },
      ]);
      assert.strictEqual((monitor as any)._isRestarting, false);
    } finally {
      (vscode.window as any).showWarningMessage = origShowWarning;
      (vscode.window as any).showErrorMessage = origShowError;
      (vscode.commands as any).executeCommand = origExecuteCommand;
    }
  });

  test("stop clears the active interval reference so start can safely resume", () => {
    const fakeProvider = {
      isBulkIndexing: false,
      callMcpMethod: async () => ({ ok: true }),
    } as unknown as GxFileSystemProvider;
    const fakeManager = {} as unknown as BackendManager;

    const monitor = new BackendHealthMonitor(fakeProvider, makeContext(), fakeManager);
    try {
      monitor.start();
      assert.ok((monitor as any)._interval !== undefined);

      monitor.stop();
      assert.strictEqual((monitor as any)._interval, undefined);

      // Restarting after stop should create a new interval cleanly
      monitor.start();
      assert.ok((monitor as any)._interval !== undefined);
    } finally {
      monitor.stop();
    }
  });
});
