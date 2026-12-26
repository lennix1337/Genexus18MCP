import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { isAbortError, toAbortSignal } from "../utils/cancellation";

export const DEFAULT_INDEXING_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_INDEXING_POLL_INTERVAL_MS = 1000;
export const INDEX_START_TIMEOUT_MS = 300000;
export const INDEX_STATUS_TIMEOUT_MS = 60000;

export type KbIndexingProvider = Pick<GxFileSystemProvider, "callMcpTool"> & {
  isBulkIndexing: boolean;
};

export interface KbIndexProgress {
  processed: number;
  total: number;
  statusText: string;
  isIndexing: boolean;
}

export type KbIndexingResult =
  | { status: "completed"; processed: number; total: number }
  | { status: "cancelled" };

export interface KbIndexingOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  startTimeoutMs?: number;
  statusTimeoutMs?: number;
  token?: vscode.CancellationToken;
  onProgress?: (progress: KbIndexProgress) => void;
  includeTimestamp?: boolean;
  delay?: (ms: number, token?: vscode.CancellationToken) => Promise<void>;
  now?: () => number;
}

function defaultDelay(ms: number, token?: vscode.CancellationToken): Promise<void> {
  if (ms <= 0 || token?.isCancellationRequested) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let subscription: vscode.Disposable | undefined;

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      subscription?.dispose();
      resolve();
    };

    const timer = setTimeout(finish, ms);
    if (token && typeof token.onCancellationRequested === "function") {
      subscription = token.onCancellationRequested(finish);
      if (token.isCancellationRequested) {
        finish();
      }
    }
  });
}

function extractPayloadError(payload: unknown, fallbackMessage: string): string | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }

  const record = payload as Record<string, unknown>;
  if (typeof record.error === "string" && record.error.trim().length > 0) {
    return record.error.trim();
  }
  if (
    record.error !== undefined &&
    record.error !== null &&
    record.error !== false
  ) {
    const nested = record.error as { message?: unknown; code?: unknown };
    return String(nested.message || nested.code || record.error);
  }

  const statusText = typeof record.status === "string" ? record.status.trim() : "";
  if (record.isError === true || statusText.toLowerCase() === "error") {
    const detail =
      (typeof record.message === "string" && record.message.trim()) ||
      (typeof record.details === "string" && record.details.trim()) ||
      (typeof record.summary === "string" && record.summary.trim()) ||
      fallbackMessage;
    return detail;
  }

  return undefined;
}

function isIndexComplete(
  status: unknown,
  processed: number,
  total: number,
  statusText: string,
  isIndexing: boolean,
): boolean {
  if (!status || isIndexing) {
    return false;
  }

  const normalized = statusText.toLowerCase();
  if (normalized === "complete") {
    return true;
  }

  if (normalized === "indexing") {
    return false;
  }

  return total > 0 && (processed >= total || processed > 0);
}

export async function runKbIndexing(
  provider: KbIndexingProvider,
  options: KbIndexingOptions = {},
): Promise<KbIndexingResult> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_INDEXING_POLL_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_INDEXING_TIMEOUT_MS;
  const startTimeoutMs = options.startTimeoutMs ?? INDEX_START_TIMEOUT_MS;
  const statusTimeoutMs = options.statusTimeoutMs ?? INDEX_STATUS_TIMEOUT_MS;
  const includeTimestamp = options.includeTimestamp ?? false;
  const delayFn = options.delay ?? defaultDelay;
  const now = options.now ?? (() => Date.now());
  const token = options.token;

  if (token?.isCancellationRequested) {
    return { status: "cancelled" };
  }

  const { signal, dispose } = toAbortSignal(token);
  provider.isBulkIndexing = true;

  try {
    const startArgs: Record<string, unknown> = { action: "index" };
    if (includeTimestamp) {
      startArgs._ts = now();
    }

    const startResult = await provider.callMcpTool(
      "genexus_lifecycle",
      startArgs,
      startTimeoutMs,
      signal,
    );

    if (token?.isCancellationRequested) {
      return { status: "cancelled" };
    }

    const startError = extractPayloadError(startResult, "Failed to start KB indexing.");
    if (startError) {
      throw new Error(startError);
    }

    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      if (token?.isCancellationRequested) {
        return { status: "cancelled" };
      }

      const remainingMs = Math.max(0, deadline - now());
      await delayFn(Math.min(pollIntervalMs, remainingMs), token);

      if (token?.isCancellationRequested) {
        return { status: "cancelled" };
      }

      if (now() >= deadline) {
        break;
      }

      const statusArgs: Record<string, unknown> = { action: "status" };
      if (includeTimestamp) {
        statusArgs._ts = now();
      }

      const status = await provider.callMcpTool(
        "genexus_lifecycle",
        statusArgs,
        statusTimeoutMs,
        signal,
      );

      if (token?.isCancellationRequested) {
        return { status: "cancelled" };
      }

      const statusError = extractPayloadError(status, "KB indexing failed with error status.");
      if (statusError) {
        throw new Error(statusError);
      }

      const processed = Number(status?.processed ?? 0);
      const total = Number(status?.total ?? 0);
      const statusText = typeof status?.status === "string" ? status.status.trim() : "";
      const isIndexing = status?.isIndexing === true;

      options.onProgress?.({
        processed,
        total,
        statusText,
        isIndexing,
      });

      if (isIndexComplete(status, processed, total, statusText, isIndexing)) {
        return { status: "completed", processed, total };
      }
    }

    throw new Error("Timed out waiting for KB indexing.");
  } catch (error) {
    if (token?.isCancellationRequested || isAbortError(error)) {
      return { status: "cancelled" };
    }
    throw error;
  } finally {
    dispose();
    provider.isBulkIndexing = false;
  }
}
