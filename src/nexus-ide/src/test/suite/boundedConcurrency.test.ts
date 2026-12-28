import * as assert from "assert";
import { runBoundedTasks } from "../../utils/boundedConcurrency";
import { isAbortError } from "../../utils/cancellation";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

suite("utils/boundedConcurrency", () => {
  test("returns immediately for empty input without invoking worker", async () => {
    let calls = 0;
    await runBoundedTasks([], 4, async () => {
      calls++;
    });
    assert.strictEqual(calls, 0);
  });

  test("throws AbortError for empty input when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      () =>
        runBoundedTasks(
          [],
          4,
          async () => {
            assert.fail("worker should not be called");
          },
          { signal: controller.signal },
        ),
      (err: unknown) => isAbortError(err),
    );
  });

  test("forwards item and index for indexed result storage", async () => {
    const items = ["alpha", "beta", "gamma", "delta"];
    const results: Array<string | undefined> = new Array(items.length);

    await runBoundedTasks(items, 2, async (item, index) => {
      await delay((items.length - index) * 5);
      results[index] = `${index}:${item}`;
    });

    assert.deepStrictEqual(results, [
      "0:alpha",
      "1:beta",
      "2:gamma",
      "3:delta",
    ]);
  });

  test("clamps non-positive, fractional, NaN, and oversized concurrency values safely", async () => {
    const measurePeak = async (
      itemCount: number,
      concurrency: number,
    ): Promise<{ peak: number; visited: number[] }> => {
      const items = Array.from({ length: itemCount }, (_, i) => i);
      let active = 0;
      let peak = 0;
      const visited: number[] = [];

      await runBoundedTasks(items, concurrency, async (item) => {
        active++;
        if (active > peak) {
          peak = active;
        }
        await delay(10);
        visited.push(item);
        active--;
      });

      return { peak, visited: visited.sort((a, b) => a - b) };
    };

    const zero = await measurePeak(3, 0);
    assert.strictEqual(zero.peak, 1);
    assert.deepStrictEqual(zero.visited, [0, 1, 2]);

    const negative = await measurePeak(3, -5);
    assert.strictEqual(negative.peak, 1);
    assert.deepStrictEqual(negative.visited, [0, 1, 2]);

    const nanVal = await measurePeak(3, Number.NaN);
    assert.strictEqual(nanVal.peak, 1);
    assert.deepStrictEqual(nanVal.visited, [0, 1, 2]);

    const fractional = await measurePeak(5, 2.9);
    assert.strictEqual(fractional.peak, 2);
    assert.deepStrictEqual(fractional.visited, [0, 1, 2, 3, 4]);

    const oversized = await measurePeak(3, 100);
    assert.strictEqual(oversized.peak, 3);
    assert.deepStrictEqual(oversized.visited, [0, 1, 2]);

    const infinite = await measurePeak(3, Number.POSITIVE_INFINITY);
    assert.strictEqual(infinite.peak, 3);
    assert.deepStrictEqual(infinite.visited, [0, 1, 2]);
  });

  test("rejects with AbortError when signal is aborted before or during execution", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let preCalls = 0;

    await assert.rejects(
      () =>
        runBoundedTasks(
          [1, 2, 3],
          2,
          async () => {
            preCalls++;
          },
          { signal: preAborted.signal },
        ),
      (err: unknown) => isAbortError(err),
    );
    assert.strictEqual(preCalls, 0);

    const midAbort = new AbortController();
    const started: number[] = [];

    await assert.rejects(
      () =>
        runBoundedTasks(
          [1, 2, 3, 4, 5],
          1,
          async (item) => {
            started.push(item);
            if (item === 2) {
              midAbort.abort();
            }
          },
          { signal: midAbort.signal },
        ),
      (err: unknown) => isAbortError(err),
    );
    assert.deepStrictEqual(started, [1, 2]);
  });

  test("exits quietly without throwing when shouldStop returns true", async () => {
    let preCalls = 0;
    await runBoundedTasks(
      [1, 2, 3],
      2,
      async () => {
        preCalls++;
      },
      { shouldStop: () => true },
    );
    assert.strictEqual(preCalls, 0);

    let stop = false;
    const processed: number[] = [];
    await runBoundedTasks(
      [1, 2, 3, 4, 5],
      1,
      async (item) => {
        processed.push(item);
        if (item === 2) {
          stop = true;
        }
      },
      { shouldStop: () => stop },
    );
    assert.deepStrictEqual(processed, [1, 2]);
  });

  test("propagates worker exceptions", async () => {
    const boom = new Error("worker failure");

    await assert.rejects(
      () =>
        runBoundedTasks([1, 2, 3], 2, async (item) => {
          if (item === 2) {
            throw boom;
          }
          await delay(5);
        }),
      (err: unknown) => err === boom,
    );
  });
});
