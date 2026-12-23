import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { GxFoldingRangeProvider } from "../../foldingRangeProvider";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

const NO_CONTEXT = {} as vscode.FoldingContext;

function createToken(cancelled = false): vscode.CancellationToken {
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested: () => ({ dispose: () => {} }),
  } as vscode.CancellationToken;
}

interface SimpleRange {
  start: number;
  end: number;
  kind?: vscode.FoldingRangeKind;
}

function toSimple(ranges: vscode.FoldingRange[]): SimpleRange[] {
  return ranges
    .map((r) => ({ start: r.start, end: r.end, kind: r.kind }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

suite("GxFoldingRangeProvider", () => {
  test("folds unindented GeneXus control blocks for all supported block pairs", async () => {
    const source = [
      "Event 'Start'", // 0
      "&a = 1", // 1
      "EndEvent", // 2
      "Sub 'Helper'", // 3
      "&b = 2", // 4
      "EndSub", // 5
      "For Each", // 6
      "&c = Attr1", // 7
      "EndFor", // 8
      "For &i = 1 to 10", // 9
      "&sum += &i", // 10
      "EndFor", // 11
      "If &sum > 0", // 12
      "&ok = true", // 13
      "EndIf", // 14
      "Do While &sum > 0", // 15
      "&sum -= 1", // 16
      "EndWhile", // 17
      "New", // 18
      "Attr1 = 1", // 19
      "EndNew", // 20
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxFoldingRangeProvider();
    const ranges = toSimple(
      provider.provideFoldingRanges(doc, NO_CONTEXT, createToken()),
    );

    assert.deepStrictEqual(ranges, [
      { start: 0, end: 1, kind: undefined },
      { start: 3, end: 4, kind: undefined },
      { start: 6, end: 7, kind: undefined },
      { start: 9, end: 10, kind: undefined },
      { start: 12, end: 13, kind: undefined },
      { start: 15, end: 16, kind: undefined },
      { start: 18, end: 19, kind: undefined },
    ]);
  });

  test("matches block keywords case-insensitively and folds nested blocks", async () => {
    const source = [
      "EVENT 'Load'", // 0
      "for each", // 1
      "IF &active = true", // 2
      "&count += 1", // 3
      "endif", // 4
      "ENDFOR", // 5
      "endevent", // 6
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxFoldingRangeProvider();
    const ranges = toSimple(
      provider.provideFoldingRanges(doc, NO_CONTEXT, createToken()),
    );

    assert.deepStrictEqual(ranges, [
      { start: 0, end: 5, kind: undefined },
      { start: 1, end: 4, kind: undefined },
      { start: 2, end: 3, kind: undefined },
    ]);
  });

  test("folds Else, Case, and Otherwise branch ranges", async () => {
    const source = [
      "If &x = 1", // 0
      "&y = 10", // 1
      "&z = 20", // 2
      "Else", // 3
      "&y = 30", // 4
      "&z = 40", // 5
      "EndIf", // 6
      "Do Case", // 7
      "Case &y = 10", // 8
      "&label = 'Ten'", // 9
      "&flag = 1", // 10
      "Case &y = 30", // 11
      "&label = 'Thirty'", // 12
      "Otherwise", // 13
      "&label = 'Other'", // 14
      "EndCase", // 15
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxFoldingRangeProvider();
    const ranges = toSimple(
      provider.provideFoldingRanges(doc, NO_CONTEXT, createToken()),
    );

    assert.deepStrictEqual(ranges, [
      { start: 0, end: 2, kind: undefined },
      { start: 3, end: 5, kind: undefined },
      { start: 7, end: 14, kind: undefined },
      { start: 8, end: 10, kind: undefined },
      { start: 11, end: 12, kind: undefined },
      { start: 13, end: 14, kind: undefined },
    ]);
  });

  test("folds multi-line block comments and consecutive line comments", async () => {
    const source = [
      "/* Header comment", // 0
      "   second line", // 1
      "*/", // 2
      "/* single-line comment */", // 3
      "// line comment 1", // 4
      "// line comment 2", // 5
      "// line comment 3", // 6
      "&x = 1 // trailing inline comment", // 7
      "&y = 2 // another trailing comment", // 8
      "// standalone single comment", // 9
      "&z = 3", // 10
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxFoldingRangeProvider();
    const ranges = toSimple(
      provider.provideFoldingRanges(doc, NO_CONTEXT, createToken()),
    );

    assert.deepStrictEqual(ranges, [
      { start: 0, end: 2, kind: vscode.FoldingRangeKind.Comment },
      { start: 4, end: 6, kind: vscode.FoldingRangeKind.Comment },
    ]);
  });

  test("folds paired and nested #region markers without merging into // comment runs", async () => {
    const source = [
      "// comment before 1", // 0
      "// comment before 2", // 1
      "// #region Outer", // 2
      "// #region Inner", // 3
      "&x = 1", // 4
      "// #endregion Inner", // 5
      "// #endregion Outer", // 6
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxFoldingRangeProvider();
    const ranges = toSimple(
      provider.provideFoldingRanges(doc, NO_CONTEXT, createToken()),
    );

    assert.deepStrictEqual(ranges, [
      { start: 0, end: 1, kind: vscode.FoldingRangeKind.Comment },
      { start: 2, end: 6, kind: vscode.FoldingRangeKind.Region },
      { start: 3, end: 5, kind: vscode.FoldingRangeKind.Region },
    ]);
  });

  test("ignores keywords inside strings, comments, Do calls, and new() expressions", async () => {
    const source = [
      '&msg = "If For Each Sub Event New"', // 0
      "&single = 'Do Case Do While EndIf \\'If\\''", // 1
      "// If &fake = 1", // 2
      "/* Sub 'NotASub'", // 3
      "   For Each", // 4
      "*/", // 5
      "Do 'MySub'", // 6
      "&obj = new()", // 7
      "Sub 'RealSub'", // 8
      '&s = "EndSub"', // 9
      "EndSub", // 10
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxFoldingRangeProvider();
    const ranges = toSimple(
      provider.provideFoldingRanges(doc, NO_CONTEXT, createToken()),
    );

    assert.deepStrictEqual(ranges, [
      { start: 3, end: 5, kind: vscode.FoldingRangeKind.Comment },
      { start: 8, end: 9, kind: undefined },
    ]);
  });

  test("handles unclosed blocks, mismatched end keywords, and empty blocks safely", async () => {
    const source = [
      "EndIf", // 0 - stray closer
      "Sub 'Empty'", // 1
      "EndSub", // 2 - empty 0-line body (start >= end)
      "Sub 'WithMismatch'", // 3
      "If &a = 1", // 4
      "EndFor", // 5 - mismatched closer should not pop If
      "&b = 2", // 6
      "EndIf", // 7
      "For Each", // 8 - unclosed inner block
      "&c = 3", // 9
      "EndSub", // 10 - closes Sub cleanly despite unclosed For Each
      "If &unclosed = true", // 11 - unclosed at EOF
      "&d = 4", // 12
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxFoldingRangeProvider();
    const ranges = toSimple(
      provider.provideFoldingRanges(doc, NO_CONTEXT, createToken()),
    );

    assert.deepStrictEqual(ranges, [
      { start: 3, end: 9, kind: undefined },
      { start: 4, end: 6, kind: undefined },
    ]);
  });

  test("returns empty array immediately when cancellation is requested", async () => {
    const source = ["Sub 'Cancelled'", "&x = 1", "EndSub"].join("\n");
    const doc = await openDoc(source);
    const provider = new GxFoldingRangeProvider();

    const ranges = provider.provideFoldingRanges(
      doc,
      NO_CONTEXT,
      createToken(true),
    );
    assert.deepStrictEqual(ranges, []);
  });

  test("declares region folding markers in language-configuration.json", () => {
    const configPath = path.resolve(
      __dirname,
      "../../../language-configuration.json",
    );
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      folding?: { markers?: { start?: string; end?: string } };
    };

    assert.ok(config.folding?.markers, "expected folding.markers to be defined");
    const startRe = new RegExp(config.folding.markers.start ?? "");
    const endRe = new RegExp(config.folding.markers.end ?? "");

    assert.ok(startRe.test("  // #region Helpers"));
    assert.ok(startRe.test("// region Helpers"));
    assert.ok(!startRe.test("// #endregion Helpers"));
    assert.ok(endRe.test("  // #endregion Helpers"));
    assert.ok(endRe.test("// endregion"));
  });

  test("is registered for genexus documents via ProviderManager", async () => {
    const extension = vscode.extensions.getExtension("lennix1337.nexus-ide");
    if (extension && !extension.isActive) {
      await extension.activate();
    }

    const doc = await openDoc(["Sub 'Registered'", "&x = 1", "EndSub"].join("\n"));
    const ranges = await vscode.commands.executeCommand<vscode.FoldingRange[]>(
      "vscode.executeFoldingRangeProvider",
      doc.uri,
    );

    assert.ok(Array.isArray(ranges), "expected folding ranges from VS Code");
    assert.ok(
      ranges.some((r) => r.start === 0 && r.end === 1),
      `expected registered provider to fold unindented Sub block, got ${JSON.stringify(ranges)}`,
    );
  });
});
