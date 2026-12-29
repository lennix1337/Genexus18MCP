import * as vscode from "vscode";
import { Logger } from "../utils/Logger";
import { formatMcpErrorMessage } from "../utils/McpErrorFormatter";
import { hasMcpFailureFlag } from "../utils/McpResponseStatus";

export interface LifecycleCommandOptions {
  title: string;
  failurePrefix: string;
  successMessage: string;
  outputChannel: vscode.OutputChannel;
  startLogLine?: string;
  defaultSuccessLogLine?: string;
  showOutputChannel?: boolean;
  execute: () => Promise<any>;
}

export interface LifecycleCommandResult {
  ok: boolean;
  result?: any;
  error?: unknown;
  errorMessage?: string;
}

export interface McpCommandOptions<T = any> {
  title: string;
  failurePrefix: string;
  outputChannel?: vscode.OutputChannel;
  execute: () => Promise<T>;
}

export type McpCommandResult<T = any> =
  | { ok: true; value: T }
  | { ok: false; error?: unknown; errorMessage: string };

function isFailureStatus(status: string): boolean {
  return (
    status === "error" ||
    status === "failed" ||
    status === "failure" ||
    status === "aborted" ||
    status === "cancelled" ||
    status === "canceled" ||
    status === "timeout" ||
    status === "stalled" ||
    status.startsWith("fail") ||
    status.startsWith("err")
  );
}

function tryParseJsonObject(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Plain text that happens to start/end with braces is not a JSON error payload.
  }
  return undefined;
}

export function getGatewayFailureMessage(
  prefix: string,
  result: unknown,
): string | undefined {
  if (result === null || result === undefined) {
    return `${prefix}: Empty response from Gateway.`;
  }

  let payload: Record<string, unknown> | undefined;
  if (typeof result === "string") {
    payload = tryParseJsonObject(result);
    if (!payload) {
      return undefined;
    }
  } else if (typeof result === "object" && !Array.isArray(result)) {
    payload = result as Record<string, unknown>;
  } else {
    return undefined;
  }

  const status =
    typeof payload.status === "string"
      ? payload.status.trim().toLowerCase()
      : "";

  if (hasMcpFailureFlag(payload) || isFailureStatus(status)) {
    if (
      (typeof payload.error === "string" && payload.error.trim().length > 0) ||
      (payload.error && typeof payload.error === "object")
    ) {
      return formatMcpErrorMessage(prefix, payload);
    }
    const detail =
      (typeof payload.message === "string" && payload.message.trim()) ||
      (typeof payload.output === "string" && payload.output.trim()) ||
      (typeof payload.details === "string" && payload.details.trim()) ||
      (typeof payload.summary === "string" && payload.summary.trim()) ||
      (status ? `Status: ${String(payload.status)}` : "Unknown failure");
    return `${prefix}: ${detail}`;
  }

  return undefined;
}

export function stringifyGatewayResult(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.message === "string" && obj.message.length > 0) {
      return obj.message;
    }
    if (typeof obj.output === "string" && obj.output.length > 0) {
      return obj.output;
    }
    if (typeof obj.error === "string" && obj.error.length > 0) {
      return obj.error;
    }

    try {
      return JSON.stringify(obj, null, 2);
    } catch (e) {
      Logger.debug(`[Nexus IDE] Failed to stringify gateway result: ${e}`);
      return String(value);
    }
  }

  return String(value);
}

export async function runLifecycleCommand(
  options: LifecycleCommandOptions,
): Promise<LifecycleCommandResult> {
  const {
    title,
    failurePrefix,
    successMessage,
    outputChannel,
    startLogLine,
    defaultSuccessLogLine,
    showOutputChannel = true,
    execute,
  } = options;

  if (showOutputChannel) {
    outputChannel.show(true);
  }
  if (startLogLine) {
    outputChannel.appendLine(startLogLine);
  }

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title,
      cancellable: false,
    },
    async () => {
      try {
        const result = await execute();
        const failureMessage = getGatewayFailureMessage(failurePrefix, result);
        if (failureMessage) {
          outputChannel.appendLine(`[Error] ${failureMessage}`);
          const detail = stringifyGatewayResult(
            result?.output || result?.error || result?.summary || result,
          );
          if (detail && !failureMessage.includes(detail)) {
            outputChannel.appendLine(detail);
          }
          Logger.error(`[Nexus IDE] ${failureMessage}`);
          vscode.window.showErrorMessage(failureMessage);
          return { ok: false, result, errorMessage: failureMessage };
        }

        const outputText = stringifyGatewayResult(
          result?.output || result?.message || result?.summary,
        );
        outputChannel.appendLine(
          outputText || defaultSuccessLogLine || successMessage,
        );
        vscode.window.showInformationMessage(successMessage);
        return { ok: true, result };
      } catch (e) {
        const errorMessage = formatMcpErrorMessage(failurePrefix, e);
        outputChannel.appendLine(`[Error] ${errorMessage}`);
        Logger.error(`[Nexus IDE] ${errorMessage}`);
        vscode.window.showErrorMessage(errorMessage);
        return { ok: false, error: e, errorMessage };
      }
    },
  );
}

export async function runMcpCommand<T>(
  options: McpCommandOptions<T>,
): Promise<McpCommandResult<T>> {
  const { title, failurePrefix, outputChannel, execute } = options;

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title,
      cancellable: false,
    },
    async () => {
      try {
        const result = await execute();
        const failureMessage = getGatewayFailureMessage(failurePrefix, result);
        if (failureMessage) {
          outputChannel?.appendLine(`[Error] ${failureMessage}`);
          Logger.error(`[Nexus IDE] ${failureMessage}`);
          vscode.window.showErrorMessage(failureMessage);
          return { ok: false, errorMessage: failureMessage };
        }
        return { ok: true, value: result };
      } catch (e) {
        const errorMessage = formatMcpErrorMessage(failurePrefix, e);
        outputChannel?.appendLine(`[Error] ${errorMessage}`);
        Logger.error(`[Nexus IDE] ${errorMessage}`);
        vscode.window.showErrorMessage(errorMessage);
        return { ok: false, error: e, errorMessage };
      }
    },
  );
}
