import * as fs from "fs";
import * as vscode from "vscode";
import {
  CONFIG_INSTALL_PATH,
  CONFIG_KB_PATH,
  CONFIG_SECTION,
} from "../constants";
import { Logger } from "../utils/Logger";
import {
  BackendPreflightResult,
  BackendStartFailure,
} from "./BackendManager";

export const ACTION_MANAGE_TRUST = "Manage Workspace Trust";
export const ACTION_SELECT_FOLDER = "Select Folder";
export const ACTION_OPEN_SETTINGS = "Open Settings";
export const ACTION_OPEN_OUTPUT_LOG = "Open Output Log";
export const ACTION_USE_FOLDER_ANYWAY = "Use Folder Anyway";
export const ACTION_CHOOSE_ANOTHER_FOLDER = "Choose Another Folder";

const MAX_PREFLIGHT_ATTEMPTS = 5;

export class BackendStartError extends Error {
  constructor(
    public readonly failure: BackendStartFailure,
    public readonly reason: string,
  ) {
    super(failure.message);
    this.name = "BackendStartError";
  }
}

export type KbPreflightOutcome =
  | { ok: true }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled: false; failure: BackendStartFailure };

export interface KbPreflightDependencies {
  checkPreflight: () => Promise<BackendPreflightResult>;
  showOpenDialog: (
    options: vscode.OpenDialogOptions,
  ) => Thenable<vscode.Uri[] | undefined>;
  showWarningMessage: (
    message: string,
    ...items: string[]
  ) => Thenable<string | undefined>;
  showErrorMessage: (
    message: string,
    ...items: string[]
  ) => Thenable<string | undefined>;
  executeCommand: (
    command: string,
    ...rest: unknown[]
  ) => Thenable<unknown>;
  updateSetting: (
    key: string,
    value: string,
    defaultTarget: vscode.ConfigurationTarget,
  ) => Promise<void>;
  hasGxwFile: (dirPath: string) => boolean;
  showOutputLog: () => void;
}

export function hasGxwFile(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries.some(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".gxw"),
    );
  } catch (e) {
    Logger.debug(`[KbPreflight] Failed to inspect directory '${dirPath}' for .gxw files: ${e}`);
    return false;
  }
}

export async function updateGenexusSetting(
  key: string,
  value: string,
  defaultTarget: vscode.ConfigurationTarget,
): Promise<void> {
  const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const inspected = config.inspect<string>(key);
  const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;

  if (hasWorkspace && inspected?.workspaceValue !== undefined) {
    await config.update(key, value, vscode.ConfigurationTarget.Workspace);
    return;
  }

  const target =
    defaultTarget === vscode.ConfigurationTarget.Workspace && !hasWorkspace
      ? vscode.ConfigurationTarget.Global
      : defaultTarget;
  await config.update(key, value, target);
}

export function createDefaultPreflightDependencies(
  checkPreflight: () => Promise<BackendPreflightResult>,
): KbPreflightDependencies {
  return {
    checkPreflight,
    showOpenDialog: (options) => vscode.window.showOpenDialog(options),
    showWarningMessage: (message, ...items) =>
      vscode.window.showWarningMessage(message, ...items),
    showErrorMessage: (message, ...items) =>
      vscode.window.showErrorMessage(message, ...items),
    executeCommand: (command, ...rest) =>
      vscode.commands.executeCommand(command, ...rest),
    updateSetting: updateGenexusSetting,
    hasGxwFile,
    showOutputLog: () => Logger.show(),
  };
}

export async function runInteractiveKbPreflight(
  deps: KbPreflightDependencies,
): Promise<KbPreflightOutcome> {
  for (let attempt = 0; attempt < MAX_PREFLIGHT_ATTEMPTS; attempt++) {
    const preflight = await deps.checkPreflight();
    if (preflight.ok) {
      return { ok: true };
    }

    switch (preflight.reason) {
      case "untrusted-workspace": {
        const action = await deps.showWarningMessage(
          "Workspace trust is required to start the local GeneXus MCP backend and open a Knowledge Base.",
          ACTION_MANAGE_TRUST,
        );
        if (action === ACTION_MANAGE_TRUST) {
          await deps.executeCommand("workbench.trust.manage");
        }
        return { ok: false, cancelled: true };
      }

      case "missing-kb-path": {
        const picked = await deps.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: "Select GeneXus KB Folder",
          title: "Select GeneXus Knowledge Base Folder",
        });
        if (!picked || picked.length === 0) {
          return { ok: false, cancelled: true };
        }

        const chosenPath = picked[0].fsPath;
        if (!deps.hasGxwFile(chosenPath)) {
          const warningChoice = await deps.showWarningMessage(
            `No .gxw file was found in "${chosenPath}". This folder may not be a GeneXus Knowledge Base.`,
            ACTION_USE_FOLDER_ANYWAY,
            ACTION_CHOOSE_ANOTHER_FOLDER,
          );
          if (warningChoice === ACTION_CHOOSE_ANOTHER_FOLDER) {
            continue;
          }
          if (warningChoice !== ACTION_USE_FOLDER_ANYWAY) {
            return { ok: false, cancelled: true };
          }
        }

        await deps.updateSetting(
          CONFIG_KB_PATH,
          chosenPath,
          vscode.ConfigurationTarget.Workspace,
        );
        continue;
      }

      case "invalid-installation-path": {
        const prefix = preflight.path
          ? `GeneXus 18 installation directory was not found at "${preflight.path}".`
          : "GeneXus 18 installation directory is not configured.";
        const action = await deps.showWarningMessage(
          `${prefix} Select your GeneXus 18 installation folder to continue.`,
          ACTION_SELECT_FOLDER,
          ACTION_OPEN_SETTINGS,
        );

        if (action === ACTION_SELECT_FOLDER) {
          const picked = await deps.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: "Select GeneXus 18 Folder",
            title: "Select GeneXus 18 Installation Directory",
          });
          if (!picked || picked.length === 0) {
            return { ok: false, cancelled: true };
          }

          await deps.updateSetting(
            CONFIG_INSTALL_PATH,
            picked[0].fsPath,
            vscode.ConfigurationTarget.Global,
          );
          continue;
        }

        if (action === ACTION_OPEN_SETTINGS) {
          await deps.executeCommand(
            "workbench.action.openSettings",
            `${CONFIG_SECTION}.${CONFIG_INSTALL_PATH}`,
          );
        }

        return { ok: false, cancelled: true };
      }

      case "missing-gateway-binary":
      case "auto-start-disabled":
      case "gateway-startup-error":
        return { ok: false, cancelled: false, failure: preflight };
    }
  }

  return { ok: false, cancelled: true };
}

export async function notifyKbStartupFailure(
  reason: string,
  error: unknown,
  deps?: Pick<
    KbPreflightDependencies,
    "showErrorMessage" | "executeCommand" | "showOutputLog"
  >,
): Promise<void> {
  const effectiveDeps = deps ?? {
    showErrorMessage: (message: string, ...items: string[]) =>
      vscode.window.showErrorMessage(message, ...items),
    executeCommand: (command: string, ...rest: unknown[]) =>
      vscode.commands.executeCommand(command, ...rest),
    showOutputLog: () => Logger.show(),
  };

  let summary: string;
  let settingsQuery = CONFIG_SECTION;

  if (error instanceof BackendStartError) {
    summary = formatFailureMessage(reason, error.failure);
    settingsQuery = resolveSettingsQuery(error.failure);
    Logger.error(
      `[Nexus IDE] ${reason} failed (${error.failure.reason}): ${error.failure.message}${error.failure.detail ? ` | ${error.failure.detail}` : ""}`,
    );
  } else if (isBackendStartFailure(error)) {
    summary = formatFailureMessage(reason, error);
    settingsQuery = resolveSettingsQuery(error);
    Logger.error(
      `[Nexus IDE] ${reason} failed (${error.reason}): ${error.message}${error.detail ? ` | ${error.detail}` : ""}`,
    );
  } else {
    const rawMessage = error instanceof Error ? error.message : String(error ?? "Unknown error");
    summary = `GeneXus ${reason} failed: ${rawMessage}`;
    Logger.error(`[Nexus IDE] ${reason} failed: ${rawMessage}`);
  }

  const selection = await effectiveDeps.showErrorMessage(
    summary,
    ACTION_OPEN_SETTINGS,
    ACTION_OPEN_OUTPUT_LOG,
  );
  if (selection === ACTION_OPEN_SETTINGS) {
    await effectiveDeps.executeCommand(
      "workbench.action.openSettings",
      settingsQuery,
    );
  } else if (selection === ACTION_OPEN_OUTPUT_LOG) {
    effectiveDeps.showOutputLog();
  }
}

function isBackendStartFailure(value: unknown): value is BackendStartFailure {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { reason?: unknown }).reason === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

function formatFailureMessage(reason: string, failure: BackendStartFailure): string {
  switch (failure.reason) {
    case "missing-gateway-binary":
      return `GeneXus ${reason} failed: MCP Gateway executable was not found. Build or reinstall the extension, or check the Output Log for details.`;
    case "invalid-installation-path":
      return `GeneXus ${reason} failed: ${failure.message}`;
    case "missing-kb-path":
      return `GeneXus ${reason} failed: ${failure.message}`;
    case "gateway-startup-error":
      return `GeneXus ${reason} failed: ${failure.message} Check Settings or the Output Log for details.`;
    default:
      return `GeneXus ${reason} failed: ${failure.message}`;
  }
}

function resolveSettingsQuery(failure: BackendStartFailure): string {
  switch (failure.reason) {
    case "missing-kb-path":
      return `${CONFIG_SECTION}.${CONFIG_KB_PATH}`;
    case "invalid-installation-path":
      return `${CONFIG_SECTION}.${CONFIG_INSTALL_PATH}`;
    default:
      return CONFIG_SECTION;
  }
}
