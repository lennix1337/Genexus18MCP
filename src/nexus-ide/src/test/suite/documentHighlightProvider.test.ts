import * as assert from "assert";
import * as vscode from "vscode";
import { GxDocumentHighlightProvider } from "../../documentHighlightProvider";
import {
  clearSubroutineIndexCache,
  getCachedSubroutineIndex,
} from "../../utils/GxSubroutineIndex";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

function createToken(cancelled = false): vscode.CancellationToken {
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested: () => ({ dispose: () => {} }),
  } as vscode.CancellationToken;
}

interface SimpleHighlight {
  line: number;
  start: number;
  end: number;
  text: string;
  kind: vscode.DocumentHighlightKind | undefined;
}

function toSimple(
  doc: vscode.TextDocument,
  highlights: vscode.DocumentHighlight[],
): SimpleHighlight[] {
  return highlights
    .map((h) => ({
      line: h.range.start.line,
      start: h.range.start.character,
      end: h.range.end.character,
      text: doc.getText(h.range),
      kind: h.kind,
    }))
    .sort((a, b) => a.line - b.line || a.start - b.start || a.end - b.end);
}

suite("GxDocumentHighlightProvider", () => {
  test("highlights &Variable occurrences case-insensitively with Read/Write kinds and excludes bare attributes, comments, and strings", async () => {
    const source = [
      "parm(in:&Input, out:&Total, inout:&Other);", // 0
      "// &Total = 999 in line comment", // 1
      "/* &Total = 888", // 2
      "   &Total in block comment */", // 3
      "&msg = '&Total in single string'", // 4
      '&msg2 = "&Total in double string"', // 5
      "Total = 10", // 6 - bare attribute, must NOT match &Total
      "&total = 0", // 7 - Write (=)
      "&TOTAL += Total", // 8 - Write (+=)
      "&Total -= 1", // 9 - Write (-=)
      "&Total *= 2", // 10 - Write (*=)
      "&Total /= 2", // 11 - Write (/=)
      "&Total = &total + 1", // 12 - first Write, second Read
      "MyProc.Call(out:&Total)", // 13 - external call-site defaults to Read
      "&Other = &Total", // 14 - Read
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxDocumentHighlightProvider();

    // Cursor inside &total on line 7
    const highlights = toSimple(
      doc,
      provider.provideDocumentHighlights(
        doc,
        new vscode.Position(7, 3),
        createToken(),
      ),
    );

    assert.deepStrictEqual(highlights, [
      {
        line: 0,
        start: 20,
        end: 26,
        text: "&Total",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 7,
        start: 0,
        end: 6,
        text: "&total",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 8,
        start: 0,
        end: 6,
        text: "&TOTAL",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 9,
        start: 0,
        end: 6,
        text: "&Total",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 10,
        start: 0,
        end: 6,
        text: "&Total",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 11,
        start: 0,
        end: 6,
        text: "&Total",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 12,
        start: 0,
        end: 6,
        text: "&Total",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 12,
        start: 9,
        end: 15,
        text: "&total",
        kind: vscode.DocumentHighlightKind.Read,
      },
      {
        line: 13,
        start: 16,
        end: 22,
        text: "&Total",
        kind: vscode.DocumentHighlightKind.Read,
      },
      {
        line: 14,
        start: 9,
        end: 15,
        text: "&Total",
        kind: vscode.DocumentHighlightKind.Read,
      },
    ]);

    // Cursor directly on leading '&' produces identical results
    const onAmpHighlights = toSimple(
      doc,
      provider.provideDocumentHighlights(
        doc,
        new vscode.Position(7, 0),
        createToken(),
      ),
    );
    assert.deepStrictEqual(onAmpHighlights, highlights);
  });

  test("highlights bare attributes case-insensitively with Read/Write kinds and excludes &Variables, member access, comments, and strings", async () => {
    const source = [
      "// Total in comment", // 0
      '&s = "Total"', // 1
      "&Total = 1", // 2 - variable, must NOT match bare Total
      "&Obj.Total = 2", // 3 - member access, must NOT match bare Total
      "Total = 100", // 4 - Write
      "total += 50", // 5 - Write
      "&x = TOTAL + 1", // 6 - Read
      "Where Total = &Total", // 7 - Read (comparison guard)
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxDocumentHighlightProvider();

    const highlights = toSimple(
      doc,
      provider.provideDocumentHighlights(
        doc,
        new vscode.Position(4, 2),
        createToken(),
      ),
    );

    assert.deepStrictEqual(highlights, [
      {
        line: 4,
        start: 0,
        end: 5,
        text: "Total",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 5,
        start: 0,
        end: 5,
        text: "total",
        kind: vscode.DocumentHighlightKind.Write,
      },
      {
        line: 6,
        start: 5,
        end: 10,
        text: "TOTAL",
        kind: vscode.DocumentHighlightKind.Read,
      },
      {
        line: 7,
        start: 6,
        end: 11,
        text: "Total",
        kind: vscode.DocumentHighlightKind.Read,
      },
    ]);
  });

  test("classifies For loop counters and multi-line parm out:/inout: as Write while guarding comparison = in conditions", async () => {
    const source = [
      "parm(", // 0
      "    in:&Idx,", // 1 - Read
      "    inout:&Idx,", // 2 - Write
      "    out:&Idx", // 3 - Write
      ");", // 4
      "For &Idx = 1 to 10", // 5 - Write
      "    If &Idx = 5", // 6 - Read
      "        &ok = true", // 7
      "    ElseIf &Idx = 6", // 8 - Read
      "        &ok = false", // 9
      "    EndIf", // 10
      "    Where &Idx = 7", // 11 - Read
      "    When &Idx = 8", // 12 - Read
      "    Do Case", // 13
      "        Case &Idx = 9", // 14 - Read
      "            &ok = true", // 15
      "    EndCase", // 16
      "    Do While &Idx = 10", // 17 - Read
      "        &Idx += 1", // 18 - Write
      "    EndDo", // 19
      "EndFor", // 20
      "If &ok = true and", // 21
      "    &Idx = 11", // 22 - Read (multi-line condition continuation)
      "EndIf", // 23
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxDocumentHighlightProvider();

    const highlights = toSimple(
      doc,
      provider.provideDocumentHighlights(
        doc,
        new vscode.Position(5, 5),
        createToken(),
      ),
    );

    assert.deepStrictEqual(highlights, [
      { line: 1, start: 7, end: 11, text: "&Idx", kind: vscode.DocumentHighlightKind.Read },
      { line: 2, start: 10, end: 14, text: "&Idx", kind: vscode.DocumentHighlightKind.Write },
      { line: 3, start: 8, end: 12, text: "&Idx", kind: vscode.DocumentHighlightKind.Write },
      { line: 5, start: 4, end: 8, text: "&Idx", kind: vscode.DocumentHighlightKind.Write },
      { line: 6, start: 7, end: 11, text: "&Idx", kind: vscode.DocumentHighlightKind.Read },
      { line: 8, start: 11, end: 15, text: "&Idx", kind: vscode.DocumentHighlightKind.Read },
      { line: 11, start: 10, end: 14, text: "&Idx", kind: vscode.DocumentHighlightKind.Read },
      { line: 12, start: 9, end: 13, text: "&Idx", kind: vscode.DocumentHighlightKind.Read },
      { line: 14, start: 13, end: 17, text: "&Idx", kind: vscode.DocumentHighlightKind.Read },
      { line: 17, start: 13, end: 17, text: "&Idx", kind: vscode.DocumentHighlightKind.Read },
      { line: 18, start: 8, end: 12, text: "&Idx", kind: vscode.DocumentHighlightKind.Write },
      { line: 22, start: 4, end: 8, text: "&Idx", kind: vscode.DocumentHighlightKind.Read },
    ]);
  });

  test("highlights Sub declarations and Do invocations without matching plain strings or comments", async () => {
    const source = [
      "Do 'Calc'", // 0
      '&label = "Calc"', // 1 - plain string, must NOT match
      "&other = 'Calc'", // 2 - plain string, must NOT match
      "// Do 'Calc'", // 3 - comment, must NOT match
      "/* Sub 'Calc' */", // 4 - block comment, must NOT match
      'Do "CALC"', // 5 - case-insensitive match
      "Do Calc", // 6 - unquoted match
      "Sub 'Calc'", // 7 - declaration
      "    &x = 1", // 8
      "EndSub", // 9
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxDocumentHighlightProvider();

    // Cursor on subroutine name in `Sub 'Calc'`
    const fromSub = toSimple(
      doc,
      provider.provideDocumentHighlights(
        doc,
        new vscode.Position(7, 6),
        createToken(),
      ),
    );

    const expected: SimpleHighlight[] = [
      { line: 0, start: 4, end: 8, text: "Calc", kind: vscode.DocumentHighlightKind.Text },
      { line: 5, start: 4, end: 8, text: "CALC", kind: vscode.DocumentHighlightKind.Text },
      { line: 6, start: 3, end: 7, text: "Calc", kind: vscode.DocumentHighlightKind.Text },
      { line: 7, start: 5, end: 9, text: "Calc", kind: vscode.DocumentHighlightKind.Text },
    ];
    assert.deepStrictEqual(fromSub, expected);

    // Cursor on subroutine name in `Do 'Calc'`
    const fromDo = toSimple(
      doc,
      provider.provideDocumentHighlights(
        doc,
        new vscode.Position(0, 5),
        createToken(),
      ),
    );
    assert.deepStrictEqual(fromDo, expected);

    // Cursor on unrelated `'Calc'` string literal returns []
    const fromPlainString = provider.provideDocumentHighlights(
      doc,
      new vscode.Position(2, 11),
      createToken(),
    );
    assert.deepStrictEqual(fromPlainString, []);
  });

  test("reuses cached GxSubroutineIndex on the same document version and refreshes after edits", () => {
    clearSubroutineIndexCache();
    try {
      const uri = vscode.Uri.parse("gxkb18:/Procedure/HighlightCacheProc.gx");
      const createCountingDoc = (content: string, version: number) => {
        const lines = content.split("\n");
        let lineAtCalls = 0;
        const doc = {
          uri,
          version,
          languageId: "genexus",
          lineCount: lines.length,
          getText: (range?: vscode.Range) => {
            if (!range) {
              return content;
            }
            return (lines[range.start.line] ?? "").slice(
              range.start.character,
              range.end.character,
            );
          },
          lineAt: (lineOrPos: number | vscode.Position) => {
            lineAtCalls += 1;
            const lineNumber =
              typeof lineOrPos === "number" ? lineOrPos : lineOrPos.line;
            const text = lines[lineNumber] ?? "";
            return {
              lineNumber,
              text,
              range: new vscode.Range(lineNumber, 0, lineNumber, text.length),
            } as vscode.TextLine;
          },
        } as unknown as vscode.TextDocument;
        return { doc, getLineAtCalls: () => lineAtCalls };
      };

      const provider = new GxDocumentHighlightProvider();
      const v1 = createCountingDoc(
        ["Do 'Calc'", "Sub 'Calc'", "    &x = 1", "EndSub"].join("\n"),
        1,
      );

      // First call scans the document once and populates the shared subroutine index cache.
      const firstHighlights = toSimple(
        v1.doc,
        provider.provideDocumentHighlights(
          v1.doc,
          new vscode.Position(1, 6),
          createToken(),
        ),
      );
      assert.deepStrictEqual(firstHighlights, [
        { line: 0, start: 4, end: 8, text: "Calc", kind: vscode.DocumentHighlightKind.Text },
        { line: 1, start: 5, end: 9, text: "Calc", kind: vscode.DocumentHighlightKind.Text },
      ]);
      const cachedV1 = getCachedSubroutineIndex(uri, 1);
      assert.ok(cachedV1, "expected shared GxSubroutineIndex cache entry for version 1");
      assert.strictEqual(v1.getLineAtCalls(), 4);

      // Second call on the same document version reuses the cached index with zero rescanning.
      const secondHighlights = toSimple(
        v1.doc,
        provider.provideDocumentHighlights(
          v1.doc,
          new vscode.Position(0, 5),
          createToken(),
        ),
      );
      assert.deepStrictEqual(secondHighlights, firstHighlights);
      assert.strictEqual(
        getCachedSubroutineIndex(uri, 1),
        cachedV1,
        "expected identical cached index instance on unchanged version",
      );
      assert.strictEqual(
        v1.getLineAtCalls(),
        4,
        "expected no additional lineAt scans on cache hit",
      );

      // After an edit (version increments), the index refreshes and reflects the new Do call.
      const v2 = createCountingDoc(
        ["Do 'Calc'", "Do 'CALC'", "Sub 'Calc'", "    &x = 1", "EndSub"].join(
          "\n",
        ),
        2,
      );
      const updatedHighlights = toSimple(
        v2.doc,
        provider.provideDocumentHighlights(
          v2.doc,
          new vscode.Position(2, 6),
          createToken(),
        ),
      );
      assert.deepStrictEqual(updatedHighlights, [
        { line: 0, start: 4, end: 8, text: "Calc", kind: vscode.DocumentHighlightKind.Text },
        { line: 1, start: 4, end: 8, text: "CALC", kind: vscode.DocumentHighlightKind.Text },
        { line: 2, start: 5, end: 9, text: "Calc", kind: vscode.DocumentHighlightKind.Text },
      ]);
      const cachedV2 = getCachedSubroutineIndex(uri, 2);
      assert.ok(cachedV2, "expected refreshed GxSubroutineIndex cache entry for version 2");
      assert.notStrictEqual(cachedV2, cachedV1);
      assert.strictEqual(v2.getLineAtCalls(), 5);
    } finally {
      clearSubroutineIndexCache();
    }
  });

  test("highlights paired control-flow block keywords only at the matching nesting level", async () => {
    const source = [
      "Event 'Start'", // 0
      "    If &a = 1", // 1
      "        If &b = 2", // 2
      "            &x = 1", // 3
      "        Else", // 4
      "            &x = 2", // 5
      "        EndIf", // 6
      "    ElseIf &a = 2", // 7
      "        &x = 3", // 8
      "    Else", // 9
      "        &x = 4", // 10
      "    EndIf", // 11
      "    For Each", // 12
      "        &x = Attr1", // 13
      "    When None", // 14
      "        &x = 0", // 15
      "    EndFor", // 16
      "    Do Case", // 17
      "        Case &x = 1", // 18
      "            &y = 1", // 19
      "        Otherwise", // 20
      "            &y = 2", // 21
      "    EndCase", // 22
      "    Do While &y > 0", // 23
      "        &y -= 1", // 24
      "    EndWhile", // 25
      "    New", // 26
      "        Attr1 = 1", // 27
      "    When Duplicate", // 28
      "        &dup = true", // 29
      "    EndNew", // 30
      "EndEvent", // 31
      "Sub 'Helper'", // 32
      "    &obj = new()", // 33 - new() call is not a New block
      "EndSub", // 34
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxDocumentHighlightProvider();

    // Outer If (line 1) pairs with ElseIf (line 7), Else (line 9), EndIf (line 11) — NOT inner If/Else/EndIf
    const outerIf = toSimple(
      doc,
      provider.provideDocumentHighlights(doc, new vscode.Position(1, 5), createToken()),
    );
    assert.deepStrictEqual(outerIf, [
      { line: 1, start: 4, end: 6, text: "If", kind: vscode.DocumentHighlightKind.Text },
      { line: 7, start: 4, end: 10, text: "ElseIf", kind: vscode.DocumentHighlightKind.Text },
      { line: 9, start: 4, end: 8, text: "Else", kind: vscode.DocumentHighlightKind.Text },
      { line: 11, start: 4, end: 9, text: "EndIf", kind: vscode.DocumentHighlightKind.Text },
    ]);

    // Inner Else (line 4) pairs only with inner If (line 2) and inner EndIf (line 6)
    const innerIf = toSimple(
      doc,
      provider.provideDocumentHighlights(doc, new vscode.Position(4, 10), createToken()),
    );
    assert.deepStrictEqual(innerIf, [
      { line: 2, start: 8, end: 10, text: "If", kind: vscode.DocumentHighlightKind.Text },
      { line: 4, start: 8, end: 12, text: "Else", kind: vscode.DocumentHighlightKind.Text },
      { line: 6, start: 8, end: 13, text: "EndIf", kind: vscode.DocumentHighlightKind.Text },
    ]);

    // For Each / When None / EndFor
    const forEach = toSimple(
      doc,
      provider.provideDocumentHighlights(doc, new vscode.Position(14, 6), createToken()),
    );
    assert.deepStrictEqual(forEach, [
      { line: 12, start: 4, end: 12, text: "For Each", kind: vscode.DocumentHighlightKind.Text },
      { line: 14, start: 4, end: 13, text: "When None", kind: vscode.DocumentHighlightKind.Text },
      { line: 16, start: 4, end: 10, text: "EndFor", kind: vscode.DocumentHighlightKind.Text },
    ]);

    // Do Case / Case / Otherwise / EndCase
    const doCase = toSimple(
      doc,
      provider.provideDocumentHighlights(doc, new vscode.Position(17, 6), createToken()),
    );
    assert.deepStrictEqual(doCase, [
      { line: 17, start: 4, end: 11, text: "Do Case", kind: vscode.DocumentHighlightKind.Text },
      { line: 18, start: 8, end: 12, text: "Case", kind: vscode.DocumentHighlightKind.Text },
      { line: 20, start: 8, end: 17, text: "Otherwise", kind: vscode.DocumentHighlightKind.Text },
      { line: 22, start: 4, end: 11, text: "EndCase", kind: vscode.DocumentHighlightKind.Text },
    ]);

    // Do While / EndWhile
    const doWhile = toSimple(
      doc,
      provider.provideDocumentHighlights(doc, new vscode.Position(25, 6), createToken()),
    );
    assert.deepStrictEqual(doWhile, [
      { line: 23, start: 4, end: 12, text: "Do While", kind: vscode.DocumentHighlightKind.Text },
      { line: 25, start: 4, end: 12, text: "EndWhile", kind: vscode.DocumentHighlightKind.Text },
    ]);

    // New / When Duplicate / EndNew
    const newBlock = toSimple(
      doc,
      provider.provideDocumentHighlights(doc, new vscode.Position(28, 8), createToken()),
    );
    assert.deepStrictEqual(newBlock, [
      { line: 26, start: 4, end: 7, text: "New", kind: vscode.DocumentHighlightKind.Text },
      { line: 28, start: 4, end: 18, text: "When Duplicate", kind: vscode.DocumentHighlightKind.Text },
      { line: 30, start: 4, end: 10, text: "EndNew", kind: vscode.DocumentHighlightKind.Text },
    ]);

    // Event / EndEvent
    const eventBlock = toSimple(
      doc,
      provider.provideDocumentHighlights(doc, new vscode.Position(0, 2), createToken()),
    );
    assert.deepStrictEqual(eventBlock, [
      { line: 0, start: 0, end: 5, text: "Event", kind: vscode.DocumentHighlightKind.Text },
      { line: 31, start: 0, end: 8, text: "EndEvent", kind: vscode.DocumentHighlightKind.Text },
    ]);

    // Sub / EndSub (clicking on Sub keyword, not subroutine name)
    const subBlock = toSimple(
      doc,
      provider.provideDocumentHighlights(doc, new vscode.Position(32, 1), createToken()),
    );
    assert.deepStrictEqual(subBlock, [
      { line: 32, start: 0, end: 3, text: "Sub", kind: vscode.DocumentHighlightKind.Text },
      { line: 34, start: 0, end: 6, text: "EndSub", kind: vscode.DocumentHighlightKind.Text },
    ]);
  });

  test("returns empty array in comments, non-subroutine strings, punctuation, and when cancelled", async () => {
    const source = [
      "// &Total comment", // 0
      "/* &Total", // 1
      "   block comment */", // 2
      '&msg = "&Total"', // 3
      "&Total = 1 + 2", // 4
    ].join("\n");

    const doc = await openDoc(source);
    const provider = new GxDocumentHighlightProvider();

    // Line comment
    assert.deepStrictEqual(
      provider.provideDocumentHighlights(doc, new vscode.Position(0, 5), createToken()),
      [],
    );
    // Multi-line block comment
    assert.deepStrictEqual(
      provider.provideDocumentHighlights(doc, new vscode.Position(1, 5), createToken()),
      [],
    );
    // Non-subroutine string literal
    assert.deepStrictEqual(
      provider.provideDocumentHighlights(doc, new vscode.Position(3, 10), createToken()),
      [],
    );
    // Punctuation (`+`)
    assert.deepStrictEqual(
      provider.provideDocumentHighlights(doc, new vscode.Position(4, 11), createToken()),
      [],
    );
    // Cancelled token
    assert.deepStrictEqual(
      provider.provideDocumentHighlights(doc, new vscode.Position(4, 2), createToken(true)),
      [],
    );
  });

  test("is registered for genexus documents via ProviderManager", async () => {
    const extension = vscode.extensions.getExtension("lennix1337.nexus-ide");
    if (extension && !extension.isActive) {
      await extension.activate();
    }

    const doc = await openDoc(
      ["&Total = 1", "Total = 2", "&Other = &Total"].join("\n"),
    );

    const highlights = await vscode.commands.executeCommand<
      vscode.DocumentHighlight[]
    >(
      "vscode.executeDocumentHighlights",
      doc.uri,
      new vscode.Position(0, 2),
    );

    assert.ok(Array.isArray(highlights), "expected highlights array from VS Code");
    assert.strictEqual(highlights.length, 2);
    assert.strictEqual(highlights[0].range.start.line, 0);
    assert.strictEqual(highlights[0].kind, vscode.DocumentHighlightKind.Write);
    assert.strictEqual(highlights[1].range.start.line, 2);
    assert.strictEqual(highlights[1].kind, vscode.DocumentHighlightKind.Read);
  });
});
