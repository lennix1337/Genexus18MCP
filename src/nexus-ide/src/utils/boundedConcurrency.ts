import { throwIfCancelled } from "./cancellation";

export interface RunBoundedTasksOptions {
  signal?: AbortSignal;
  shouldStop?: () => boolean;
}

export async function runBoundedTasks<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  options?: RunBoundedTasksOptions,
): Promise<void> {
  const signal = options?.signal;
  const shouldStop = options?.shouldStop;

  if (items.length === 0) {
    throwIfCancelled(signal);
    return;
  }

  const normalizedConcurrency = Number.isNaN(concurrency) ? 1 : concurrency;
  const workerCount = Math.min(
    Math.max(1, Math.floor(normalizedConcurrency)),
    items.length,
  );
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      throwIfCancelled(signal);
      if (shouldStop?.()) {
        return;
      }
      const currentIndex = nextIndex++;
      if (currentIndex >= items.length) {
        return;
      }
      await worker(items[currentIndex], currentIndex);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}
