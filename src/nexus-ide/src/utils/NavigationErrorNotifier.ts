import * as vscode from "vscode";
import { isAbortError } from "./cancellation";
import { Logger } from "./Logger";
import { extractMcpError, formatMcpErrorMessage } from "./McpErrorFormatter";

export const ACTION_OPEN_OUTPUT_LOG = "Open Output Log";
export const ACTION_REBUILD_KB_INDEX = "Rebuild KB Index";
export const INDEX_KB_COMMAND = "nexus-ide.indexKb";
export const DEFAULT_NAVIGATION_ERROR_COOLDOWN_MS = 10_000;

export type NavigationOperation =
  | "call-hierarchy-prepare"
  | "call-hierarchy-incoming"
  | "call-hierarchy-outgoing"
  | "find-references";

export type NavigationFailureKind = "exception" | "mcp-error" | "malformed";

export interface NavigationPayloadFailure {
  kind: Exclude<NavigationFailureKind, "exception">;
  raw: unknown;
  indexNotReady: boolean;
  detail: string;
}

export interface NavigationErrorNotifierDeps {
  showWarningMessage: (
    message: string,
    ...items: string[]
  ) => Thenable<string | undefined> | Promise<string | undefined>;
  showOutputLog: () => void;
  executeCommand: (
    command: string,
    ...args: unknown[]
  ) => Thenable<unknown> | Promise<unknown>;
  now: () => number;
  logError: (message: string) => void;
  logWarn: (message: string) => void;
}

export interface NavigationErrorNotifierOptions {
  cooldownMs?: number;
}

const MAX_COOLDOWN_ENTRIES = 200;

const OPERATION_LABELS: Record<NavigationOperation, string> = {
  "call-hierarchy-prepare": "Call Hierarchy",
  "call-hierarchy-incoming": "Call Hierarchy (incoming)",
  "call-hierarchy-outgoing": "Call Hierarchy (outgoing)",
  "find-references": "Find All References",
};

const DEFAULT_DEPS: NavigationErrorNotifierDeps = {
  showWarningMessage: (message, ...items) =>
    vscode.window.showWarningMessage(message, ...items),
  showOutputLog: () => Logger.show(),
  executeCommand: (command, ...args) =>
    vscode.commands.executeCommand(command, ...args),
  now: () => Date.now(),
  logError: (message) => Logger.error(message),
  logWarn: (message) => Logger.warn(message),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isIndexingStatus(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "indexing" || normalized === "reindexing";
}

function isIndexNotReadyCode(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim().toLowerCase() === "indexnotready"
  );
}

function hasIndexNotReadyFields(record: Record<string, unknown>): boolean {
  if (
    isIndexNotReadyCode(record.code) ||
    isIndexingStatus(record.status) ||
    isIndexingStatus(record.indexStatus)
  ) {
    return true;
  }

  if (isRecord(record.error) && hasIndexNotReadyFields(record.error)) {
    return true;
  }

  if (isRecord(record.result) && hasIndexNotReadyFields(record.result)) {
    return true;
  }

  return false;
}

export function isIndexNotReadyFailure(raw: unknown): boolean {
  if (isRecord(raw) && hasIndexNotReadyFields(raw)) {
    return true;
  }

  const parsed = extractMcpError(raw);
  if (
    isIndexNotReadyCode(parsed.code) ||
    isIndexingStatus(parsed.status)
  ) {
    return true;
  }

  const textCandidates = [
    parsed.error,
    parsed.details,
    raw instanceof Error ? raw.message : typeof raw === "string" ? raw : undefined,
  ];
  return textCandidates.some(
    (text) =>
      typeof text === "string" && /\bindexnotready\b/i.test(text),
  );
}

function isMcpErrorRecord(record: Record<string, unknown>): boolean {
  const status =
    typeof record.status === "string"
      ? record.status.trim().toLowerCase()
      : "";
  return (
    status === "error" ||
    Boolean(record.error) ||
    hasIndexNotReadyFields(record)
  );
}

function extractRecordErrorText(
  record: Record<string, unknown>,
  fallback: string,
): string {
  if (typeof record.error === "string" && record.error.trim().length > 0) {
    return record.error.trim();
  }
  if (isRecord(record.error)) {
    if (
      typeof record.error.message === "string" &&
      record.error.message.trim().length > 0
    ) {
      return record.error.message.trim();
    }
    if (
      typeof record.error.error === "string" &&
      record.error.error.trim().length > 0
    ) {
      return record.error.error.trim();
    }
    try {
      return JSON.stringify(record.error);
    } catch {
      return fallback;
    }
  }
  if (typeof record.message === "string" && record.message.trim().length > 0) {
    return record.message.trim();
  }
  if (typeof record.details === "string" && record.details.trim().length > 0) {
    return record.details.trim();
  }
  return fallback;
}

function normalizeForFormatter(raw: unknown, fallbackDetail: string): unknown {
  if (raw instanceof Error || typeof raw === "string") {
    return raw;
  }
  if (isRecord(raw)) {
    const errorSource =
      isRecord(raw.result) && isMcpErrorRecord(raw.result) ? raw.result : raw;
    const errorText = extractRecordErrorText(errorSource, fallbackDetail);
    return {
      ...errorSource,
      error: errorText,
    };
  }
  return { error: fallbackDetail };
}

export function inspectNavigationPayload(
  response: unknown,
  expectedArrayField: string,
  unwrapResult = false,
): NavigationPayloadFailure | undefined {
  if (!isRecord(response)) {
    return {
      kind: "malformed",
      raw: response,
      indexNotReady: false,
      detail: `Unexpected empty or non-object response (missing '${expectedArrayField}' array).`,
    };
  }

  if (isMcpErrorRecord(response)) {
    const indexNotReady = isIndexNotReadyFailure(response);
    const fallback = indexNotReady
      ? "KB search index is not ready."
      : "MCP tool returned an error payload.";
    return {
      kind: "mcp-error",
      raw: response,
      indexNotReady,
      detail: extractRecordErrorText(response, fallback),
    };
  }

  const target =
    unwrapResult && isRecord(response.result) ? response.result : response;
  if (target !== response && isMcpErrorRecord(target)) {
    const indexNotReady = isIndexNotReadyFailure(target);
    const fallback = indexNotReady
      ? "KB search index is not ready."
      : "MCP tool returned an error payload.";
    return {
      kind: "mcp-error",
      raw: target,
      indexNotReady,
      detail: extractRecordErrorText(target, fallback),
    };
  }

  if (!Array.isArray(target[expectedArrayField])) {
    return {
      kind: "malformed",
      raw: response,
      indexNotReady: isIndexNotReadyFailure(response),
      detail: `Unexpected response missing '${expectedArrayField}' array.`,
    };
  }

  return undefined;
}

export class NavigationErrorNotifier {
  private readonly deps: NavigationErrorNotifierDeps;
  private readonly cooldownMs: number;
  private readonly lastNotifiedAt = new Map<string, number>();

  constructor(
    deps?: Partial<NavigationErrorNotifierDeps>,
    options?: NavigationErrorNotifierOptions,
  ) {
    this.deps = { ...DEFAULT_DEPS, ...deps };
    this.cooldownMs =
      options?.cooldownMs !== undefined && options.cooldownMs >= 0
        ? options.cooldownMs
        : DEFAULT_NAVIGATION_ERROR_COOLDOWN_MS;
  }

  notifyException(
    operation: NavigationOperation,
    targetName: string,
    error: unknown,
    token?: vscode.CancellationToken,
  ): void {
    if (isAbortError(error) || token?.isCancellationRequested) {
      return;
    }

    const label = OPERATION_LABELS[operation];
    this.deps.logError(
      `[Nexus IDE] ${label} error for '${targetName}': ${error}`,
    );

    const indexNotReady = isIndexNotReadyFailure(error);
    const fallback = indexNotReady
      ? "KB search index is not ready."
      : "Navigation lookup failed.";
    this.emitWarningIfAllowed(
      operation,
      targetName,
      normalizeForFormatter(error, fallback),
      indexNotReady,
    );
  }

  notifyPayloadFailure(
    operation: NavigationOperation,
    targetName: string,
    failure: NavigationPayloadFailure,
    token?: vscode.CancellationToken,
  ): void {
    if (token?.isCancellationRequested) {
      return;
    }

    const label = OPERATION_LABELS[operation];
    this.deps.logWarn(
      `[Nexus IDE] ${label} failed for '${targetName}': ${failure.detail}`,
    );

    this.emitWarningIfAllowed(
      operation,
      targetName,
      normalizeForFormatter(failure.raw, failure.detail),
      failure.indexNotReady,
    );
  }

  private emitWarningIfAllowed(
    operation: NavigationOperation,
    targetName: string,
    normalizedError: unknown,
    indexNotReady: boolean,
  ): void {
    const now = this.deps.now();
    const key = `${operation}:${targetName.toLowerCase()}`;
    const lastTime = this.lastNotifiedAt.get(key);
    if (lastTime !== undefined && now - lastTime < this.cooldownMs) {
      return;
    }

    this.lastNotifiedAt.set(key, now);
    this.pruneStaleEntries(now);

    const label = OPERATION_LABELS[operation];
    const formatted = formatMcpErrorMessage(
      `GeneXus ${label} failed for '${targetName}'`,
      normalizedError,
    );
    const message = `${formatted}. Results are unavailable; zero results do not mean '${targetName}' is unused.`;
    const actions = indexNotReady
      ? [ACTION_OPEN_OUTPUT_LOG, ACTION_REBUILD_KB_INDEX]
      : [ACTION_OPEN_OUTPUT_LOG];

    void Promise.resolve(this.deps.showWarningMessage(message, ...actions))
      .then((selection) => {
        if (selection === ACTION_OPEN_OUTPUT_LOG) {
          this.deps.showOutputLog();
        } else if (selection === ACTION_REBUILD_KB_INDEX) {
          return Promise.resolve(this.deps.executeCommand(INDEX_KB_COMMAND));
        }
        return undefined;
      })
      .catch((actionError) => {
        this.deps.logWarn(
          `[Nexus IDE] Navigation error recovery action failed: ${actionError}`,
        );
      });
  }

  private pruneStaleEntries(now: number): void {
    if (this.lastNotifiedAt.size <= MAX_COOLDOWN_ENTRIES) {
      return;
    }
    for (const [entryKey, timestamp] of this.lastNotifiedAt.entries()) {
      if (now - timestamp >= this.cooldownMs) {
        this.lastNotifiedAt.delete(entryKey);
      }
    }
  }
}
