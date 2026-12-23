import * as assert from "assert";
import * as vscode from "vscode";
import {
  BATCH_READ_CHUNK_SIZE,
  BATCH_READ_TIMEOUT_MS,
  MAX_DEEP_SCAN,
  decodeGxSource,
  escapeRegExp,
  scanGxObjectSourcesInBatches,
  scanSourceRanges,
  toGxTargetName,
} from "../../utils/GxSourceBatchScanner";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { isAbortError } from "../../utils/cancellation";

suite("utils/GxSourceBatchScanner", () => {
  test("exports expected batch scanning constants", () => {
    assert.strictEqual(MAX_DEEP_SCAN, 50);
    assert.strictEqual(BATCH_READ_CHUNK_SIZE, 10);
    assert.strictEqual(BATCH_READ_TIMEOUT_MS, 30000);
  });

  test("escapeRegExp escapes all regular expression metacharacters", () => {
    const raw = "a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o";
    const escaped = escapeRegExp(raw);
    assert.strictEqual(new RegExp(`^${escaped}$`).test(raw), true);
    assert.strictEqual(new RegExp(`^${escaped}$`).test(raw.replace(".", "X")), false);
  });

  test("toGxTargetName prefixes known GeneXus types and leaves unknown or missing types bare", () => {
    assert.strictEqual(toGxTargetName("Procedure", "CalcInvoice"), "Procedure:CalcInvoice");
    assert.strictEqual(toGxTargetName("Transaction", "Customer"), "Transaction:Customer");
    assert.strictEqual(toGxTargetName("WebPanel", "Home"), "WebPanel:Home");
    assert.strictEqual(toGxTargetName("UnknownType", "Foo"), "Foo");
    assert.strictEqual(toGxTargetName(undefined, "Foo"), "Foo");
  });

  test("decodeGxSource decodes plain and base64 sources and rejects error or non-string payloads", () => {
    assert.strictEqual(decodeGxSource({ source: "plain code" }), "plain code");
    assert.strictEqual(
      decodeGxSource({
        isBase64: true,
        source: Buffer.from("line1\nline2", "utf8").toString("base64"),
      }),
      "line1\nline2",
    );
    assert.strictEqual(decodeGxSource({ error: "locked", source: "plain" }), undefined);
    assert.strictEqual(decodeGxSource({ source: null }), undefined);
    assert.strictEqual(decodeGxSource(undefined), undefined);
  });

  test("scanSourceRanges finds case-insensitive word-boundary matches and falls back to (0, 0)", () => {
    const source = [
      "CalcInvoiceOther.Call()",
      "  calcinvoice.Call(&a) + CalcInvoice(&b)",
      "// no hit",
    ].join("\r\n");

    const ranges = scanSourceRanges(source, "CalcInvoice");
    assert.strictEqual(ranges.length, 2);
    assert.strictEqual(ranges[0].start.line, 1);
    assert.strictEqual(ranges[0].start.character, 2);
    assert.strictEqual(ranges[0].end.character, 2 + "CalcInvoice".length);
    assert.strictEqual(ranges[1].start.line, 1);
    assert.strictEqual(ranges[1].start.character, 25);

    const fallback = scanSourceRanges("// nothing matches", "CalcInvoice");
    assert.strictEqual(fallback.length, 1);
    assert.strictEqual(fallback[0].start.line, 0);
    assert.strictEqual(fallback[0].start.character, 0);
    assert.strictEqual(fallback[0].end.line, 0);
    assert.strictEqual(fallback[0].end.character, 0);
  });

  test("scanGxObjectSourcesInBatches indexes results case-insensitively with target then name fallback", async () => {
    const items = [
      { type: "Procedure", name: "CallerByTarget" },
      { type: "WebPanel", name: "CallerByName" },
      { type: "Procedure", name: "CallerMissing" },
    ];

    const provider = {
      callMcpTool: async (tool: string, args: any, timeout?: number) => {
        assert.strictEqual(tool, "genexus_read");
        assert.strictEqual(args.part, "Source");
        assert.strictEqual(timeout, BATCH_READ_TIMEOUT_MS);
        return {
          results: [
            { object: "procedure:callerbytarget", source: "line0\nTargetSym.Call()" },
            { object: "CALLERBYNAME", source: "line0\nline1\nTargetSym(&x)" },
          ],
        };
      },
    } as unknown as Pick<GxFileSystemProvider, "callMcpTool">;

    const results = await scanGxObjectSourcesInBatches({
      provider,
      items,
      targetName: "TargetSym",
    });

    assert.strictEqual(results.length, 3);
    assert.strictEqual(results[0].item.name, "CallerByTarget");
    assert.strictEqual(results[0].ranges[0].start.line, 1);
    assert.strictEqual(results[1].item.name, "CallerByName");
    assert.strictEqual(results[1].ranges[0].start.line, 2);
    assert.strictEqual(results[2].item.name, "CallerMissing");
    assert.strictEqual(results[2].ranges[0].start.line, 0);
    assert.strictEqual(results[2].ranges[0].start.character, 0);
  });

  test("scanGxObjectSourcesInBatches caps at MAX_DEEP_SCAN, invokes onOverflow, and maps chunk errors to (0, 0)", async () => {
    const items = Array.from({ length: 53 }, (_, i) => ({
      type: "Procedure",
      name: `Proc${i}`,
    }));

    const overflowReports: Array<[number, number, number]> = [];
    const chunkErrors: Array<[number, unknown]> = [];
    let callCount = 0;

    const provider = {
      callMcpTool: async (_tool: string, args: any) => {
        callCount++;
        if (callCount === 2) {
          throw new Error("transient chunk failure");
        }
        return {
          results: (args.targets as string[]).map((target) => ({
            object: target,
            source: "// header\nTargetSym()",
          })),
        };
      },
    } as unknown as Pick<GxFileSystemProvider, "callMcpTool">;

    const results = await scanGxObjectSourcesInBatches({
      provider,
      items,
      targetName: "TargetSym",
      onOverflow: (total, overflow, cap) => overflowReports.push([total, overflow, cap]),
      onChunkError: (size, err) => chunkErrors.push([size, err]),
    });

    assert.strictEqual(callCount, 5);
    assert.deepStrictEqual(overflowReports, [[53, 3, 50]]);
    assert.strictEqual(chunkErrors.length, 1);
    assert.strictEqual(chunkErrors[0][0], 10);
    assert.strictEqual(results.length, 53);

    // Chunk 1 (indices 0..9): real line 1
    assert.strictEqual(results[0].ranges[0].start.line, 1);
    // Chunk 2 (indices 10..19): failed chunk -> (0, 0) fallback
    assert.strictEqual(results[10].ranges[0].start.line, 0);
    assert.strictEqual(results[10].ranges[0].start.character, 0);
    // Chunk 3 (indices 20..29): real line 1
    assert.strictEqual(results[20].ranges[0].start.line, 1);
    // Overflow (indices 50..52): (0, 0) fallback
    assert.strictEqual(results[50].ranges[0].start.line, 0);
    assert.strictEqual(results[52].ranges[0].start.line, 0);
  });

  test("scanGxObjectSourcesInBatches rethrows plain { code: 'ABORT_ERR' } without calling onChunkError", async () => {
    let chunkErrorCalled = false;
    const provider = {
      callMcpTool: async () => {
        throw { code: "ABORT_ERR" };
      },
    } as unknown as Pick<GxFileSystemProvider, "callMcpTool">;

    await assert.rejects(
      () =>
        scanGxObjectSourcesInBatches({
          provider,
          items: [{ type: "Procedure", name: "ProcA" }],
          targetName: "TargetSym",
          onChunkError: () => {
            chunkErrorCalled = true;
          },
        }),
      (err: unknown) => isAbortError(err),
    );
    assert.strictEqual(chunkErrorCalled, false);
  });

  test("scanGxObjectSourcesInBatches stops before starting next chunk when token is cancelled", async () => {
    const tokenSource = new vscode.CancellationTokenSource();
    let calls = 0;

    const provider = {
      callMcpTool: async (_tool: string, args: any) => {
        calls++;
        tokenSource.cancel();
        return {
          results: (args.targets as string[]).map((target) => ({
            object: target,
            source: "TargetSym()",
          })),
        };
      },
    } as unknown as Pick<GxFileSystemProvider, "callMcpTool">;

    try {
      const items = Array.from({ length: 20 }, (_, i) => ({
        type: "Procedure",
        name: `Proc${i}`,
      }));
      const results = await scanGxObjectSourcesInBatches({
        provider,
        items,
        targetName: "TargetSym",
        token: tokenSource.token,
      });

      assert.deepStrictEqual(results, []);
      assert.strictEqual(calls, 1);
    } finally {
      tokenSource.dispose();
    }
  });
});
