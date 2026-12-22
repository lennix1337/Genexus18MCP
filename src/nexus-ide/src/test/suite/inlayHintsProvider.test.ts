import * as assert from "assert";
import * as vscode from "vscode";
import { GxFileSystemProvider } from "../../gxFileSystem";
import {
  GxInlayHintsProvider,
  doesArgumentMatchParameter,
  formatParameterHintLabel,
  isLiteralArgument,
  normalizeInspectSignature,
  parseNativeFunctionParameters,
  resolveNativeSignature,
  scanCallSitesInText,
} from "../../inlayHintsProvider";
import {
  GxCacheManager,
  GxCachedSignature,
} from "../../managers/GxCacheManager";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

function fullRange(doc: vscode.TextDocument): vscode.Range {
  const lastLine = Math.max(0, doc.lineCount - 1);
  return new vscode.Range(
    new vscode.Position(0, 0),
    new vscode.Position(lastLine, doc.lineAt(lastLine).text.length),
  );
}

function createToken(cancelled = false): vscode.CancellationToken {
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested: () => ({ dispose: () => {} }),
  } as vscode.CancellationToken;
}

function hintLabels(hints: vscode.InlayHint[]): string[] {
  return hints.map((h) =>
    typeof h.label === "string"
      ? h.label
      : h.label.map((p) => p.value).join(""),
  );
}

function tooltipText(hint: vscode.InlayHint): string {
  if (!hint.tooltip) return "";
  return typeof hint.tooltip === "string" ? hint.tooltip : hint.tooltip.value;
}

const INLAY_SETTINGS = [
  "inlayHints.enabled",
  "inlayHints.forLiteralParameters",
  "inlayHints.forOtherParameters",
  "inlayHints.showInDirection",
  "inlayHints.suppressForMatchingArgumentName",
] as const;

async function resetInlaySettings(): Promise<void> {
  const cfg = vscode.workspace.getConfiguration("genexus");
  for (const key of INLAY_SETTINGS) {
    await cfg.update(key, undefined, vscode.ConfigurationTarget.Global);
  }
}

async function setInlaySetting(
  key: (typeof INLAY_SETTINGS)[number],
  value: boolean,
): Promise<void> {
  await vscode.workspace
    .getConfiguration("genexus")
    .update(key, value, vscode.ConfigurationTarget.Global);
}

suite("GxInlayHintsProvider - call-site scanning", () => {
  test("scans direct calls, .Call(...) calls, and nested calls", () => {
    const source = [
      'MyProc(&CustomerId, Substr(&Name, 1, 5), Iif(&Active, "Yes", "No"))',
      "Billing.CalculateTax.Call(&Amount, &TaxOut)",
    ].join("\n");

    const sites = scanCallSitesInText(source);
    const byCallee = new Map(sites.map((s) => [s.callee, s]));

    assert.ok(byCallee.has("MyProc"), "expected direct call MyProc");
    assert.deepStrictEqual(
      byCallee.get("MyProc")!.arguments.map((a) => a.text),
      ["&CustomerId", "Substr(&Name, 1, 5)", 'Iif(&Active, "Yes", "No")'],
    );

    assert.ok(byCallee.has("Substr"), "expected nested native call Substr");
    assert.deepStrictEqual(
      byCallee.get("Substr")!.arguments.map((a) => a.text),
      ["&Name", "1", "5"],
    );

    assert.ok(byCallee.has("Iif"), "expected nested native call Iif");
    assert.deepStrictEqual(
      byCallee.get("Iif")!.arguments.map((a) => a.text),
      ["&Active", '"Yes"', '"No"'],
    );

    assert.ok(
      byCallee.has("Billing.CalculateTax"),
      "expected .Call() target Billing.CalculateTax",
    );
    assert.deepStrictEqual(
      byCallee.get("Billing.CalculateTax")!.arguments.map((a) => a.text),
      ["&Amount", "&TaxOut"],
    );
  });

  test("ignores comments, string literals, parm(...) declarations, keywords, and &var.Method(...)", () => {
    const source = [
      "parm(in:&CustomerId, out:&ErrorMessage);",
      "// IgnoredInLineComment(&a, &b)",
      "/* IgnoredInBlockComment(&c, &d) */",
      '&msg = "NotACall(1, 2)"',
      "&msg2 = 'AlsoNotACall(3, 4)'",
      "If (&CustomerId > 0)",
      "    Do While (&Count < 10)",
      "        For Each",
      "            Where (CustomerActive = true)",
      "            &Text.Replace('a', 'b')",
      "            RealProc(/* inline */ &CustomerId, &ErrorMessage)",
      "        EndFor",
      "    EndDo",
      "EndIf",
    ].join("\n");

    const sites = scanCallSitesInText(source);
    assert.strictEqual(sites.length, 1);
    assert.strictEqual(sites[0].callee, "RealProc");
    assert.deepStrictEqual(
      sites[0].arguments.map((a) => a.text),
      ["&CustomerId", "&ErrorMessage"],
    );
  });

  test("respects CancellationToken during scanning", () => {
    const sites = scanCallSitesInText("MyProc(&a, &b)", createToken(true));
    assert.deepStrictEqual(sites, []);
  });
});

suite("GxInlayHintsProvider - native parameter parsing & formatting helpers", () => {
  test("parses native functions with paramDetails (Iif, Substr) and parameters string (Str, ServerNow)", () => {
    const iif = resolveNativeSignature("iif");
    assert.ok(iif);
    assert.deepStrictEqual(
      iif!.parameters.map((p) => p.name),
      ["condition", "value_if_true", "value_if_false"],
    );
    assert.ok(iif!.parameters[0].description?.includes("logical expression"));

    const substr = resolveNativeSignature("Substr");
    assert.ok(substr);
    assert.deepStrictEqual(
      substr!.parameters.map((p) => p.name),
      ["string", "start", "length"],
    );

    const str = resolveNativeSignature("Str");
    assert.ok(str);
    assert.deepStrictEqual(
      str!.parameters.map((p) => p.name),
      ["number", "length", "decimals"],
    );

    const serverNow = resolveNativeSignature("ServerNow");
    assert.ok(serverNow);
    assert.deepStrictEqual(serverNow!.parameters, []);

    const custom = parseNativeFunctionParameters({
      parameters: "(alpha, beta, ...)",
    });
    assert.deepStrictEqual(
      custom.map((p) => p.name),
      ["alpha", "beta"],
    );
  });

  test("identifies literal arguments, matching argument names, and formats direction labels", () => {
    assert.strictEqual(isLiteralArgument('"hello"'), true);
    assert.strictEqual(isLiteralArgument("'world'"), true);
    assert.strictEqual(isLiteralArgument("42"), true);
    assert.strictEqual(isLiteralArgument("-3.14"), true);
    assert.strictEqual(isLiteralArgument("true"), true);
    assert.strictEqual(isLiteralArgument("#2026-01-01#"), true);
    assert.strictEqual(isLiteralArgument("&CustomerId"), false);
    assert.strictEqual(isLiteralArgument("CustomerId"), false);
    assert.strictEqual(isLiteralArgument("&a + 1"), false);

    assert.strictEqual(doesArgumentMatchParameter("&CustomerId", "CustomerId"), true);
    assert.strictEqual(doesArgumentMatchParameter("&customerid", "CustomerId"), true);
    assert.strictEqual(doesArgumentMatchParameter("CustomerId", "CustomerId"), true);
    assert.strictEqual(doesArgumentMatchParameter("&OtherId", "CustomerId"), false);
    assert.strictEqual(doesArgumentMatchParameter("&CustomerId + 1", "CustomerId"), false);

    assert.strictEqual(formatParameterHintLabel("CustomerId", "in", true), "in:CustomerId:");
    assert.strictEqual(formatParameterHintLabel("CustomerId", "in", false), "CustomerId:");
    assert.strictEqual(formatParameterHintLabel("ErrorMessage", "out", false), "out:ErrorMessage:");
    assert.strictEqual(formatParameterHintLabel("Balance", "inout", false), "inout:Balance:");
    assert.strictEqual(formatParameterHintLabel("condition", undefined, true), "condition:");
  });

  test("normalizes genexus_inspect signature payloads", () => {
    const sig = normalizeInspectSignature("CalcOrder", {
      name: "CalcOrder",
      type: "Procedure",
      parmRule: "parm(in:&CustomerId, inout:&Total, out:&ErrorMessage);",
      parameters: [
        { name: "CustomerId", accessor: "in", type: "Numeric(10.0)" },
        { name: "Total", accessor: "inout", type: "Numeric(12.2)" },
        { name: "ErrorMessage", accessor: "out", type: "VarChar(200)" },
      ],
    });
    assert.ok(sig);
    assert.strictEqual(sig!.name, "CalcOrder");
    assert.strictEqual(sig!.objectType, "Procedure");
    assert.strictEqual(
      sig!.parmRule,
      "parm(in:&CustomerId, inout:&Total, out:&ErrorMessage);",
    );
    assert.strictEqual(sig!.parameters.length, 3);
    assert.deepStrictEqual(sig!.parameters[0], {
      name: "CustomerId",
      accessor: "in",
      type: "Numeric(10.0)",
    });
    assert.deepStrictEqual(sig!.parameters[2], {
      name: "ErrorMessage",
      accessor: "out",
      type: "VarChar(200)",
    });
    assert.strictEqual(normalizeInspectSignature("Missing", { error: "Not found" }), null);
  });
});

suite("GxCacheManager - LRU signature cache, TTL, deduplication & commitWrite invalidation", () => {
  const makeSig = (name: string): GxCachedSignature => ({
    name,
    objectType: "Procedure",
    parmRule: `parm(in:&${name}Id);`,
    parameters: [{ name: `${name}Id`, accessor: "in", type: "Numeric(10.0)" }],
  });

  test("evicts least-recently-used entries when maxEntries is exceeded", () => {
    const cache = new GxCacheManager({ maxEntries: 2, ttlMs: 60_000 });
    try {
      cache.setSignature("ProcA", makeSig("ProcA"), 1000);
      cache.setSignature("ProcB", makeSig("ProcB"), 1000);
      // Touch ProcA so ProcB becomes the LRU entry
      const hitA = cache.getSignature("proca", 1001);
      assert.strictEqual(hitA.hit, true);

      cache.setSignature("ProcC", makeSig("ProcC"), 1002);
      assert.strictEqual(cache.signatureCacheSize, 2);
      assert.strictEqual(cache.getSignature("ProcA", 1003).hit, true);
      assert.strictEqual(cache.getSignature("ProcC", 1003).hit, true);
      assert.strictEqual(cache.getSignature("ProcB", 1003).hit, false);
    } finally {
      cache.dispose();
    }
  });

  test("expires positive and negative entries according to TTL", () => {
    const cache = new GxCacheManager({
      maxEntries: 10,
      ttlMs: 5000,
      negativeTtlMs: 1000,
    });
    try {
      cache.setSignature("ProcA", makeSig("ProcA"), 1000);
      cache.setSignature("MissingProc", null, 1000);

      assert.strictEqual(cache.getSignature("ProcA", 5999).hit, true);
      assert.strictEqual(cache.getSignature("ProcA", 6000).hit, false);

      const negHit = cache.getSignature("MissingProc", 1999);
      assert.strictEqual(negHit.hit, true);
      if (negHit.hit) {
        assert.strictEqual(negHit.value, null);
      }
      assert.strictEqual(cache.getSignature("MissingProc", 2000).hit, false);
    } finally {
      cache.dispose();
    }
  });

  test("deduplicates concurrent in-flight requests and caches negative misses without caching transient errors", async () => {
    const cache = new GxCacheManager({ maxEntries: 10, ttlMs: 60_000, negativeTtlMs: 60_000 });
    try {
      let fetchCount = 0;
      let resolveFetch!: (val: GxCachedSignature | null) => void;
      const fetcher = () => {
        fetchCount++;
        return new Promise<GxCachedSignature | null>((resolve) => {
          resolveFetch = resolve;
        });
      };

      const p1 = cache.getOrFetchSignature("MyProc", fetcher);
      const p2 = cache.getOrFetchSignature("myproc", fetcher);
      assert.strictEqual(fetchCount, 1, "concurrent callers must share one in-flight fetch");

      resolveFetch(makeSig("MyProc"));
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.strictEqual(r1?.name, "MyProc");
      assert.strictEqual(r2?.name, "MyProc");

      // Negative cache hit avoids second call
      let missFetches = 0;
      const m1 = await cache.getOrFetchSignature("UnknownObj", async () => {
        missFetches++;
        return null;
      });
      const m2 = await cache.getOrFetchSignature("UnknownObj", async () => {
        missFetches++;
        return null;
      });
      assert.strictEqual(m1, null);
      assert.strictEqual(m2, null);
      assert.strictEqual(missFetches, 1, "negative cache should prevent redundant fetch");

      // Transient error is NOT cached
      let errFetches = 0;
      await assert.rejects(
        cache.getOrFetchSignature("FlakyObj", async () => {
          errFetches++;
          throw new Error("gateway timeout");
        }),
      );
      assert.strictEqual(cache.getSignature("FlakyObj").hit, false);
      assert.strictEqual(errFetches, 1);
    } finally {
      cache.dispose();
    }
  });

  test("commitWrite invalidates the saved object signature and emits onDidInvalidateSignatures", () => {
    const cache = new GxCacheManager();
    const invalidated: Array<string | undefined> = [];
    const sub = cache.onDidInvalidateSignatures((name) => invalidated.push(name));
    try {
      cache.setSignature("SaveCustomer", makeSig("SaveCustomer"));
      cache.setSignature("OtherProc", makeSig("OtherProc"));

      cache.commitWrite(vscode.Uri.parse("gxkb18:/Procedure/SaveCustomer.prc.gx"), "Rules");

      assert.strictEqual(cache.getSignature("SaveCustomer").hit, false);
      assert.strictEqual(cache.getSignature("OtherProc").hit, true);
      assert.deepStrictEqual(invalidated, ["savecustomer"]);
    } finally {
      sub.dispose();
      cache.dispose();
    }
  });
});

suite("GxInlayHintsProvider - end-to-end provider, caching, concurrency & settings", function () {
  this.timeout(10000);

  suiteSetup(async () => {
    await resetInlaySettings();
  });

  teardown(async () => {
    await resetInlaySettings();
  });

  test("declares expected default values for all genexus.inlayHints.* settings in package.json", () => {
    const cfg = vscode.workspace.getConfiguration("genexus");
    assert.strictEqual(cfg.inspect<boolean>("inlayHints.enabled")?.defaultValue, true);
    assert.strictEqual(cfg.inspect<boolean>("inlayHints.forLiteralParameters")?.defaultValue, true);
    assert.strictEqual(cfg.inspect<boolean>("inlayHints.forOtherParameters")?.defaultValue, true);
    assert.strictEqual(cfg.inspect<boolean>("inlayHints.showInDirection")?.defaultValue, true);
    assert.strictEqual(
      cfg.inspect<boolean>("inlayHints.suppressForMatchingArgumentName")?.defaultValue,
      false,
    );
  });

  test("resolves native functions locally with zero inspectObject calls", async () => {
    const doc = await openDoc('&res = Iif(&Amount > 100, "High", "Low")\n&s = Str(&Num, 10, 2)');
    const fsProvider = new GxFileSystemProvider();
    let inspectCalls = 0;
    (fsProvider as any).inspectObject = async () => {
      inspectCalls++;
      throw new Error("inspectObject should not be called for native functions");
    };

    const provider = new GxInlayHintsProvider(fsProvider);
    try {
      const hints = await provider.provideInlayHints(doc, fullRange(doc), createToken());
      assert.strictEqual(inspectCalls, 0);
      assert.deepStrictEqual(hintLabels(hints), [
        "condition:",
        "value_if_true:",
        "value_if_false:",
        "number:",
        "length:",
        "decimals:",
      ]);
      assert.ok(tooltipText(hints[0]).includes("Iif(condition, value_if_true, value_if_false)"));
    } finally {
      provider.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("resolves KB object signatures with direction prefixes, tooltips, range scoping, and LRU cache reuse", async () => {
    const doc = await openDoc(
      [
        "OutsideRangeProc(&x)",
        "UpdateCustomer(&Id, &Total, &Err)",
        "UpdateCustomer.Call(42, &Total, &Err)",
      ].join("\n"),
    );

    const fsProvider = new GxFileSystemProvider();
    const inspectedNames: string[] = [];
    (fsProvider as any).inspectObject = async (name: string, include?: string[]) => {
      inspectedNames.push(`${name}:${(include || []).join(",")}`);
      if (name === "UpdateCustomer") {
        return {
          name: "UpdateCustomer",
          type: "Procedure",
          parmRule: "parm(in:&CustomerId, inout:&Total, out:&ErrorMessage);",
          parameters: [
            { name: "CustomerId", accessor: "in", type: "Numeric(10.0)" },
            { name: "Total", accessor: "inout", type: "Numeric(12.2)" },
            { name: "ErrorMessage", accessor: "out", type: "VarChar(200)" },
          ],
        };
      }
      return null;
    };

    const provider = new GxInlayHintsProvider(fsProvider);
    try {
      // Only request lines 1..2 (excluding line 0 OutsideRangeProc)
      const visibleRange = new vscode.Range(
        new vscode.Position(1, 0),
        new vscode.Position(2, doc.lineAt(2).text.length),
      );

      const hints1 = await provider.provideInlayHints(doc, visibleRange, createToken());
      assert.deepStrictEqual(inspectedNames, ["UpdateCustomer:signature"]);
      assert.deepStrictEqual(hintLabels(hints1), [
        "in:CustomerId:",
        "inout:Total:",
        "out:ErrorMessage:",
        "in:CustomerId:",
        "inout:Total:",
        "out:ErrorMessage:",
      ]);
      assert.strictEqual(hints1[0].kind, vscode.InlayHintKind.Parameter);
      assert.ok(tooltipText(hints1[2]).includes("VarChar(200)"));
      assert.ok(
        tooltipText(hints1[2]).includes(
          "parm(in:&CustomerId, inout:&Total, out:&ErrorMessage);",
        ),
      );

      // Scrolling away and returning to the same range reuses cached signature (zero extra calls)
      const hints2 = await provider.provideInlayHints(doc, visibleRange, createToken());
      assert.strictEqual(inspectedNames.length, 1);
      assert.strictEqual(hints2.length, hints1.length);

      // Saving the callee via commitWrite invalidates its cache entry and fires onDidChangeInlayHints
      let changeEvents = 0;
      const sub = provider.onDidChangeInlayHints(() => changeEvents++);
      fsProvider.cache.commitWrite(
        vscode.Uri.parse("gxkb18:/Procedure/UpdateCustomer.prc.gx"),
        "Rules",
      );
      sub.dispose();
      assert.strictEqual(changeEvents, 1);

      await provider.provideInlayHints(doc, visibleRange, createToken());
      assert.strictEqual(inspectedNames.length, 2);
    } finally {
      provider.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("respects suppression, literal/non-literal, showInDirection, and master enabled settings", async () => {
    const doc = await openDoc('UpdateCustomer(&CustomerId, "Active", &ErrorMessage)');
    const fsProvider = new GxFileSystemProvider();
    (fsProvider as any).inspectObject = async () => ({
      name: "UpdateCustomer",
      type: "Procedure",
      parmRule: "parm(in:&CustomerId, in:&Status, out:&ErrorMessage);",
      parameters: [
        { name: "CustomerId", accessor: "in", type: "Numeric(10.0)" },
        { name: "Status", accessor: "in", type: "VarChar(20)" },
        { name: "ErrorMessage", accessor: "out", type: "VarChar(200)" },
      ],
    });

    const provider = new GxInlayHintsProvider(fsProvider);
    try {
      // 1. Enable matching-argument-name suppression -> hides &CustomerId and &ErrorMessage, keeps "Active"
      await setInlaySetting("inlayHints.suppressForMatchingArgumentName", true);
      const suppressed = await provider.provideInlayHints(doc, fullRange(doc), createToken());
      assert.deepStrictEqual(hintLabels(suppressed), ["in:Status:"]);

      // 2. Hide 'in:' direction prefix while keeping 'out:' prefix
      await setInlaySetting("inlayHints.suppressForMatchingArgumentName", false);
      await setInlaySetting("inlayHints.showInDirection", false);
      const noInPrefix = await provider.provideInlayHints(doc, fullRange(doc), createToken());
      assert.deepStrictEqual(hintLabels(noInPrefix), [
        "CustomerId:",
        "Status:",
        "out:ErrorMessage:",
      ]);

      // 3. Disable literal parameter hints -> hides "Active" (Status)
      await setInlaySetting("inlayHints.forLiteralParameters", false);
      const noLiterals = await provider.provideInlayHints(doc, fullRange(doc), createToken());
      assert.deepStrictEqual(hintLabels(noLiterals), [
        "CustomerId:",
        "out:ErrorMessage:",
      ]);

      // 4. Disable non-literal parameter hints, re-enable literals -> keeps only "Active" (Status)
      await setInlaySetting("inlayHints.forLiteralParameters", true);
      await setInlaySetting("inlayHints.forOtherParameters", false);
      const onlyLiterals = await provider.provideInlayHints(doc, fullRange(doc), createToken());
      assert.deepStrictEqual(hintLabels(onlyLiterals), ["Status:"]);

      // 5. Master disable -> returns empty array
      await setInlaySetting("inlayHints.enabled", false);
      const disabled = await provider.provideInlayHints(doc, fullRange(doc), createToken());
      assert.deepStrictEqual(disabled, []);
    } finally {
      provider.dispose();
      fsProvider.cache.dispose();
    }
  });

  test("bounds concurrent inspectObject requests per viewport", async () => {
    const lines = Array.from({ length: 10 }, (_, idx) => `Proc${idx}(&arg${idx})`);
    const doc = await openDoc(lines.join("\n"));

    const fsProvider = new GxFileSystemProvider();
    let inFlight = 0;
    let maxInFlight = 0;

    (fsProvider as any).inspectObject = async (name: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      return {
        name,
        type: "Procedure",
        parameters: [{ name: "Param1", accessor: "in", type: "Numeric(4.0)" }],
      };
    };

    const provider = new GxInlayHintsProvider(fsProvider, { maxConcurrency: 3 });
    try {
      const hints = await provider.provideInlayHints(doc, fullRange(doc), createToken());
      assert.strictEqual(hints.length, 10);
      assert.ok(
        maxInFlight <= 3,
        `expected max concurrent inspectObject calls <= 3, observed ${maxInFlight}`,
      );
      assert.ok(maxInFlight >= 2, "expected bounded parallel execution");
    } finally {
      provider.dispose();
      fsProvider.cache.dispose();
    }
  });
});
