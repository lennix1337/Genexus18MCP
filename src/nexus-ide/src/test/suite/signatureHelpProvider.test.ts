import * as assert from "assert";
import * as vscode from "vscode";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { GxInlayHintsProvider } from "../../inlayHintsProvider";
import { GxSignatureHelpProvider } from "../../signatureHelpProvider";
import { normalizeInspectSignature } from "../../utils/GxSignatureResolver";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

function createContext(): vscode.SignatureHelpContext {
  return {
    triggerKind: vscode.SignatureHelpTriggerKind.Invoke,
    triggerCharacter: undefined,
    isRetrigger: false,
    activeSignatureHelp: undefined,
  };
}

function docText(doc: string | vscode.MarkdownString | undefined): string {
  if (!doc) return "";
  return typeof doc === "string" ? doc : doc.value;
}

function sliceParameterLabel(
  signatureLabel: string,
  param: vscode.ParameterInformation,
): string {
  assert.ok(
    Array.isArray(param.label),
    `expected [start, end] tuple for ParameterInformation.label, got ${typeof param.label}`,
  );
  const [start, end] = param.label;
  return signatureLabel.slice(start, end);
}

suite("GxSignatureHelpProvider - shared normalization, ranges, caching & edge cases", () => {
  test("renders real AnalyzeService.cs Worker payload with parameter labels, ranges, and Markdown tooltips", async () => {
    const doc = await openDoc("CalcOrder(&CustomerId, ");
    const fsProvider = new GxFileSystemProvider();
    const calls: Array<{ name: string; include?: string[] }> = [];

    (fsProvider as any).inspectObject = async (
      name: string,
      include?: string[],
    ) => {
      calls.push({ name, include });
      return {
        name: "CalcOrder",
        type: "Procedure",
        parmRule:
          "parm(in:&CustomerId, inout:&Total, out:&ErrorMessage);",
        parameters: [
          { name: "CustomerId", accessor: "in", type: "Numeric(10.0)" },
          { name: "Total", accessor: "inout", type: "Numeric(12.2)" },
          { name: "ErrorMessage", accessor: "out", type: "VarChar(200)" },
        ],
      };
    };

    const provider = new GxSignatureHelpProvider(fsProvider);
    const cts = new vscode.CancellationTokenSource();
    try {
      const pos = new vscode.Position(0, doc.lineAt(0).text.length);
      const help = await provider.provideSignatureHelp(
        doc,
        pos,
        cts.token,
        createContext(),
      );

      assert.ok(help, "expected SignatureHelp for KB Procedure");
      assert.strictEqual(calls.length, 1);
      assert.deepStrictEqual(calls[0], {
        name: "CalcOrder",
        include: ["signature"],
      });

      assert.strictEqual(help!.activeSignature, 0);
      assert.strictEqual(help!.activeParameter, 1);
      assert.strictEqual(help!.signatures.length, 1);

      const sig = help!.signatures[0];
      assert.strictEqual(
        sig.label,
        "CalcOrder(in:CustomerId: Numeric(10.0), inout:Total: Numeric(12.2), out:ErrorMessage: VarChar(200))",
      );
      assert.ok(docText(sig.documentation).includes("Procedure"));
      assert.ok(
        docText(sig.documentation).includes(
          "parm(in:&CustomerId, inout:&Total, out:&ErrorMessage);",
        ),
      );

      assert.strictEqual(sig.parameters.length, 3);
      assert.strictEqual(
        sliceParameterLabel(sig.label, sig.parameters[0]),
        "in:CustomerId: Numeric(10.0)",
      );
      assert.strictEqual(
        sliceParameterLabel(sig.label, sig.parameters[1]),
        "inout:Total: Numeric(12.2)",
      );
      assert.strictEqual(
        sliceParameterLabel(sig.label, sig.parameters[2]),
        "out:ErrorMessage: VarChar(200)",
      );

      const param1Doc = docText(sig.parameters[1].documentation);
      assert.ok(param1Doc.includes("inout"), "tooltip must include direction");
      assert.ok(
        param1Doc.includes("Numeric(12.2)"),
        "tooltip must include resolved type",
      );
      assert.ok(
        param1Doc.includes("Procedure"),
        "tooltip must include object type",
      );
      assert.ok(
        param1Doc.includes(
          "parm(in:&CustomerId, inout:&Total, out:&ErrorMessage);",
        ),
        "tooltip must include parmRule",
      );
    } finally {
      cts.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("assigns distinct [start, end] offsets when multiple parameters share the same direction", async () => {
    const doc = await openDoc("ApplyDiscount(&CustomerId, ");
    const fsProvider = new GxFileSystemProvider();

    (fsProvider as any).inspectObject = async () => ({
      name: "ApplyDiscount",
      type: "Procedure",
      parmRule: "parm(in:&CustomerId, in:&DiscountPct, out:&FinalAmount);",
      parameters: [
        { name: "CustomerId", accessor: "in", type: "Numeric(10.0)" },
        { name: "DiscountPct", accessor: "in", type: "Numeric(5.2)" },
        { name: "FinalAmount", accessor: "out", type: "Numeric(12.2)" },
      ],
    });

    const provider = new GxSignatureHelpProvider(fsProvider);
    const cts = new vscode.CancellationTokenSource();
    try {
      const pos = new vscode.Position(0, doc.lineAt(0).text.length);
      const help = await provider.provideSignatureHelp(
        doc,
        pos,
        cts.token,
        createContext(),
      );

      assert.ok(help);
      assert.strictEqual(help!.activeParameter, 1);

      const sig = help!.signatures[0];
      assert.strictEqual(sig.parameters.length, 3);

      const p0Label = sig.parameters[0].label;
      const p1Label = sig.parameters[1].label;
      assert.ok(Array.isArray(p0Label) && Array.isArray(p1Label));
      assert.ok(
        p1Label[0] > p0Label[1],
        "second 'in' parameter range must start after first 'in' parameter range",
      );
      assert.strictEqual(
        sliceParameterLabel(sig.label, sig.parameters[0]),
        "in:CustomerId: Numeric(10.0)",
      );
      assert.strictEqual(
        sliceParameterLabel(sig.label, sig.parameters[1]),
        "in:DiscountPct: Numeric(5.2)",
      );
    } finally {
      cts.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("reuses GxCacheManager across repeated triggers, shares cache with Inlay Hints, and refreshes on commitWrite", async () => {
    const doc = await openDoc("CalcOrder(&CustomerId, &Total)");
    const fsProvider = new GxFileSystemProvider();
    let inspectCalls = 0;
    let version = 1;

    (fsProvider as any).inspectObject = async () => {
      inspectCalls++;
      return {
        name: "CalcOrder",
        type: "Procedure",
        parmRule:
          version === 1
            ? "parm(in:&CustomerId, out:&Total);"
            : "parm(in:&CustomerId, inout:&Total);",
        parameters: [
          { name: "CustomerId", accessor: "in", type: "Numeric(10.0)" },
          {
            name: "Total",
            accessor: version === 1 ? "out" : "inout",
            type: "Numeric(12.2)",
          },
        ],
      };
    };

    const inlayProvider = new GxInlayHintsProvider(fsProvider);
    const sigProvider = new GxSignatureHelpProvider(fsProvider);
    const cts = new vscode.CancellationTokenSource();
    try {
      // 1. Prime cache via Inlay Hints
      const fullRange = new vscode.Range(
        new vscode.Position(0, 0),
        new vscode.Position(0, doc.lineAt(0).text.length),
      );
      const hints = await inlayProvider.provideInlayHints(
        doc,
        fullRange,
        cts.token,
      );
      assert.strictEqual(hints.length, 2);
      assert.strictEqual(inspectCalls, 1);

      // 2. Signature Help reuses the exact cached GxCachedSignature (0 extra calls)
      const help1 = await sigProvider.provideSignatureHelp(
        doc,
        new vscode.Position(0, "CalcOrder(".length),
        cts.token,
        createContext(),
      );
      assert.ok(help1);
      assert.strictEqual(help1!.activeParameter, 0);
      assert.strictEqual(inspectCalls, 1);

      // 3. Subsequent comma trigger also hits cache (0 extra calls)
      const help2 = await sigProvider.provideSignatureHelp(
        doc,
        new vscode.Position(0, "CalcOrder(&CustomerId, ".length),
        cts.token,
        createContext(),
      );
      assert.ok(help2);
      assert.strictEqual(help2!.activeParameter, 1);
      assert.strictEqual(
        sliceParameterLabel(help2!.signatures[0].label, help2!.signatures[0].parameters[1]),
        "out:Total: Numeric(12.2)",
      );
      assert.strictEqual(inspectCalls, 1);

      // 4. Saving the object invalidates cache and refreshes parmRule on next trigger
      version = 2;
      fsProvider.cache.commitWrite(
        vscode.Uri.parse("gxkb18:/Procedure/CalcOrder.prc.gx"),
        "Rules",
      );

      const help3 = await sigProvider.provideSignatureHelp(
        doc,
        new vscode.Position(0, "CalcOrder(&CustomerId, ".length),
        cts.token,
        createContext(),
      );
      assert.ok(help3);
      assert.strictEqual(inspectCalls, 2);
      assert.strictEqual(
        sliceParameterLabel(help3!.signatures[0].label, help3!.signatures[0].parameters[1]),
        "inout:Total: Numeric(12.2)",
      );
    } finally {
      cts.dispose();
      inlayProvider.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("honors CancellationToken before and during an in-flight inspectObject request", async () => {
    const doc = await openDoc("SlowProc(");
    const fsProvider = new GxFileSystemProvider();
    let inspectCalls = 0;
    let resolveInspect!: (value: any) => void;

    (fsProvider as any).inspectObject = async () => {
      inspectCalls++;
      return new Promise((resolve) => {
        resolveInspect = resolve;
      });
    };

    const provider = new GxSignatureHelpProvider(fsProvider);
    const pos = new vscode.Position(0, doc.lineAt(0).text.length);

    // 1. Pre-cancelled token skips inspectObject completely
    const preCancelled = new vscode.CancellationTokenSource();
    preCancelled.cancel();
    try {
      const result = await provider.provideSignatureHelp(
        doc,
        pos,
        preCancelled.token,
        createContext(),
      );
      assert.strictEqual(result, undefined);
      assert.strictEqual(inspectCalls, 0);
    } finally {
      preCancelled.dispose();
    }

    // 2. Cancelling mid-flight resolves promptly without waiting for inspectObject
    const inFlightCts = new vscode.CancellationTokenSource();
    try {
      const pending = provider.provideSignatureHelp(
        doc,
        pos,
        inFlightCts.token,
        createContext(),
      );
      assert.strictEqual(inspectCalls, 1);

      inFlightCts.cancel();
      const result = await pending;
      assert.strictEqual(result, undefined);

      // Resolve the background promise afterward so nothing leaks
      resolveInspect({
        name: "SlowProc",
        type: "Procedure",
        parameters: [{ name: "Id", accessor: "in", type: "Numeric(4.0)" }],
      });
    } finally {
      inFlightCts.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("suppresses Signature Help cleanly on error, empty, or rejected Worker responses", async () => {
    const doc = await openDoc("UnknownObj(");
    const pos = new vscode.Position(0, doc.lineAt(0).text.length);
    const cts = new vscode.CancellationTokenSource();

    // 1. Worker error response (negative-cached)
    const fsError = new GxFileSystemProvider();
    let errorCalls = 0;
    (fsError as any).inspectObject = async () => {
      errorCalls++;
      return { error: "Object 'UnknownObj' not found" };
    };
    const errorProvider = new GxSignatureHelpProvider(fsError);

    // 2. Empty object response
    const fsEmpty = new GxFileSystemProvider();
    (fsEmpty as any).inspectObject = async () => ({});
    const emptyProvider = new GxSignatureHelpProvider(fsEmpty);

    // 3. Rejected promise (transient error must not crash or poison cache)
    const fsReject = new GxFileSystemProvider();
    let rejectCalls = 0;
    (fsReject as any).inspectObject = async () => {
      rejectCalls++;
      throw new Error("gateway timeout");
    };
    const rejectProvider = new GxSignatureHelpProvider(fsReject);

    try {
      assert.strictEqual(
        await errorProvider.provideSignatureHelp(doc, pos, cts.token, createContext()),
        undefined,
      );
      assert.strictEqual(
        await errorProvider.provideSignatureHelp(doc, pos, cts.token, createContext()),
        undefined,
      );
      assert.strictEqual(
        errorCalls,
        1,
        "negative cache should prevent redundant Worker lookup on error response",
      );

      assert.strictEqual(
        await emptyProvider.provideSignatureHelp(doc, pos, cts.token, createContext()),
        undefined,
      );

      assert.strictEqual(
        await rejectProvider.provideSignatureHelp(doc, pos, cts.token, createContext()),
        undefined,
      );
      assert.strictEqual(fsReject.cache.getSignature("UnknownObj").hit, false);
      assert.strictEqual(rejectCalls, 1);
    } finally {
      cts.dispose();
      fsError.cache.dispose();
      fsEmpty.cache.dispose();
      fsReject.cache.dispose();
    }
  });

  test("handles zero-parameter KB objects with activeParameter clamped to 0", async () => {
    const doc = await openDoc("RefreshCache(");
    const fsProvider = new GxFileSystemProvider();

    (fsProvider as any).inspectObject = async () => ({
      name: "RefreshCache",
      type: "Procedure",
      parameters: [],
    });

    const provider = new GxSignatureHelpProvider(fsProvider);
    const cts = new vscode.CancellationTokenSource();
    try {
      const pos = new vscode.Position(0, doc.lineAt(0).text.length);
      const help = await provider.provideSignatureHelp(
        doc,
        pos,
        cts.token,
        createContext(),
      );

      assert.ok(help, "expected SignatureHelp for zero-parameter KB object");
      assert.strictEqual(help!.activeSignature, 0);
      assert.strictEqual(help!.activeParameter, 0);
      assert.strictEqual(help!.signatures.length, 1);
      assert.strictEqual(help!.signatures[0].label, "RefreshCache()");
      assert.deepStrictEqual(help!.signatures[0].parameters, []);
      assert.ok(docText(help!.signatures[0].documentation).includes("Procedure"));
    } finally {
      cts.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("resolves native GeneXus functions locally with zero Worker requests and clamps zero-param activeParameter", async () => {
    const doc = await openDoc("ServerNow(");
    const fsProvider = new GxFileSystemProvider();
    let inspectCalls = 0;

    (fsProvider as any).inspectObject = async () => {
      inspectCalls++;
      throw new Error("inspectObject must not be called for native functions");
    };

    const provider = new GxSignatureHelpProvider(fsProvider);
    const cts = new vscode.CancellationTokenSource();
    try {
      const pos = new vscode.Position(0, doc.lineAt(0).text.length);
      const help = await provider.provideSignatureHelp(
        doc,
        pos,
        cts.token,
        createContext(),
      );

      assert.ok(help);
      assert.strictEqual(inspectCalls, 0);
      assert.strictEqual(help!.activeSignature, 0);
      assert.strictEqual(help!.activeParameter, 0);
      assert.strictEqual(help!.signatures[0].label, "ServerNow()");
    } finally {
      cts.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("preserves legacy fallback fields (signature, direction, typeName, length) in normalizeInspectSignature", () => {
    const normalized = normalizeInspectSignature("LegacyProc", {
      name: "LegacyProc",
      type: "Procedure",
      signature: "LegacyProc(in:&Id)",
      parameters: [
        { accessor: "&Id", direction: "in", typeName: "Numeric", length: 10 },
      ],
    });

    assert.ok(normalized);
    assert.strictEqual(normalized!.parmRule, "LegacyProc(in:&Id)");
    assert.deepStrictEqual(normalized!.parameters, [
      { name: "Id", accessor: "in", type: "Numeric(10)" },
    ]);
  });
});
