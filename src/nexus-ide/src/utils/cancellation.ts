import * as vscode from "vscode";

export type CancellationInput = AbortSignal | vscode.CancellationToken;

export function createAbortError(message = "Operation cancelled"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return (
    error.name === "AbortError" ||
    (error as NodeJS.ErrnoException).code === "ABORT_ERR"
  );
}

export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

export function toAbortSignal(cancellation?: CancellationInput): {
  signal?: AbortSignal;
  dispose: () => void;
} {
  if (!cancellation) {
    return { signal: undefined, dispose: () => {} };
  }

  if ("aborted" in cancellation) {
    return { signal: cancellation, dispose: () => {} };
  }

  const controller = new AbortController();
  if (cancellation.isCancellationRequested) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }

  const subscription = cancellation.onCancellationRequested(() => {
    controller.abort();
  });

  return {
    signal: controller.signal,
    dispose: () => {
      subscription.dispose();
    },
  };
}
