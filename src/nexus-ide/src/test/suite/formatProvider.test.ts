import * as assert from "assert";
import * as vscode from "vscode";
import { GxFormatProvider } from "../../formatProvider";
import { GxFileSystemProvider } from "../../gxFileSystem";
import { ProviderManager } from "../../managers/ProviderManager";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

function createToken(cancelled = false): vscode.CancellationToken {
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested: () => ({ dispose: () => {} }),
  } as vscode.CancellationToken;
}

function createMockFsProvider(
  formatImpl: (code: string, timeout?: number) => Promise<any>,
): GxFileSystemProvider {
  const fsProvider = new GxFileSystemProvider();
  (fsProvider as any).formatCode = formatImpl;
  return fsProvider;
}

function createCrlfMockDocument(lines: string[]): vscode.TextDocument {
  const eol = "\r\n";
  const text = lines.join(eol);
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + eol.length;
  }

  return {
    eol: vscode.EndOfLine.CRLF,
    lineCount: lines.length,
    getText: (range?: vscode.Range) => {
      if (!range) {
        return text;
      }
      const startOffset = lineStarts[range.start.line] + range.start.character;
      const endOffset = lineStarts[range.end.line] + range.end.character;
      return text.slice(startOffset, endOffset);
    },
    positionAt: (posOffset: number) => {
      let line = 0;
      for (let i = 0; i < lineStarts.length; i++) {
        if (lineStarts[i] <= posOffset) {
          line = i;
        }
      }
      return new vscode.Position(line, posOffset - lineStarts[line]);
    },
    lineAt: (line: number) =>
      ({
        lineNumber: line,
        text: lines[line],
        range: new vscode.Range(
          new vscode.Position(line, 0),
          new vscode.Position(line, lines[line].length),
        ),
      }) as vscode.TextLine,
  } as unknown as vscode.TextDocument;
}

suite("GxFormatProvider", () => {
  test("full-document formatting replaces document and preserves tabs when insertSpaces is false", async () => {
    const source = ["sub 'Test'", "if &x = 1", "&y = 2", "endif", "endsub"].join(
      "\n",
    );
    const formatted = [
      "Sub 'Test'",
      "\tIf &x = 1",
      "\t\t&y = 2",
      "\tEndIf",
      "EndSub",
    ].join("\n");

    let sentCode = "";
    let sentTimeout: number | undefined;
    const provider = new GxFormatProvider(
      createMockFsProvider(async (code, timeout) => {
        sentCode = code;
        sentTimeout = timeout;
        return { formatted };
      }),
    );

    const doc = await openDoc(source);
    const edits = await provider.provideDocumentFormattingEdits(
      doc,
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );

    assert.strictEqual(sentCode, source);
    assert.strictEqual(sentTimeout, 5000);
    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].newText, formatted);
    assert.strictEqual(edits[0].range.start.line, 0);
    assert.strictEqual(edits[0].range.start.character, 0);
    assert.strictEqual(edits[0].range.end.line, 4);
    assert.strictEqual(edits[0].range.end.character, "endsub".length);
  });

  test("full-document formatting returns empty array when document is already formatted", async () => {
    const formatted = ["Sub 'Test'", "\t&x = 1", "EndSub"].join("\n");
    const provider = new GxFormatProvider(
      createMockFsProvider(async () => ({ formatted })),
    );

    const doc = await openDoc(formatted);
    const edits = await provider.provideDocumentFormattingEdits(
      doc,
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );

    assert.deepStrictEqual(edits, []);
  });

  test("range formatting sends full document to preserve enclosing block indentation and replaces only selected lines", async () => {
    const source = [
      "Sub 'Outer'", // 0
      "\tIf &flag = true", // 1
      "for each", // 2 (selected start)
      "&total += Attr1", // 3 (selected end)
      "endfor", // 4 (unselected - stays unformatted)
      "\tEndIf", // 5
      "EndSub", // 6
    ].join("\n");

    const workerFormatted = [
      "Sub 'Outer'", // 0
      "\tIf &flag = true", // 1
      "\t\tFor Each", // 2
      "\t\t\t&total += Attr1", // 3
      "\t\tEndFor", // 4
      "\tEndIf", // 5
      "EndSub", // 6
    ].join("\n");

    let sentCode = "";
    const provider = new GxFormatProvider(
      createMockFsProvider(async (code) => {
        sentCode = code;
        return { formatted: workerFormatted };
      }),
    );

    const doc = await openDoc(source);
    // Partial column selection inside lines 2..3 should expand to full lines 2..3
    const selection = new vscode.Range(
      new vscode.Position(2, 3),
      new vscode.Position(3, 6),
    );
    const edits = await provider.provideDocumentRangeFormattingEdits(
      doc,
      selection,
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );

    assert.strictEqual(
      sentCode,
      source,
      "full document must be sent so FormatService tracks enclosing indentLevel from line 0",
    );
    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].range.start.line, 2);
    assert.strictEqual(edits[0].range.start.character, 0);
    assert.strictEqual(edits[0].range.end.line, 3);
    assert.strictEqual(
      edits[0].range.end.character,
      doc.lineAt(3).text.length,
    );
    assert.strictEqual(
      edits[0].newText,
      ["\t\tFor Each", "\t\t\t&total += Attr1"].join("\n"),
    );
  });

  test("range formatting decrements endLine when range.end.character is 0 on a multi-line selection", async () => {
    const source = [
      "Sub 'Test'", // 0
      "if &a = 1", // 1
      "&b = 2", // 2
      "endif", // 3 - should NOT be included when selection ends at (3, 0)
      "EndSub", // 4
    ].join("\n");

    const workerFormatted = [
      "Sub 'Test'",
      "\tIf &a = 1",
      "\t\t&b = 2",
      "\tEndIf",
      "EndSub",
    ].join("\n");

    const provider = new GxFormatProvider(
      createMockFsProvider(async () => ({ formatted: workerFormatted })),
    );

    const doc = await openDoc(source);
    const trailingNewlineRange = new vscode.Range(
      new vscode.Position(1, 0),
      new vscode.Position(3, 0),
    );
    const edits = await provider.provideDocumentRangeFormattingEdits(
      doc,
      trailingNewlineRange,
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );

    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].range.start.line, 1);
    assert.strictEqual(edits[0].range.end.line, 2);
    assert.strictEqual(
      edits[0].range.end.character,
      doc.lineAt(2).text.length,
    );
    assert.strictEqual(edits[0].newText, ["\tIf &a = 1", "\t\t&b = 2"].join("\n"));
  });

  test("range formatting does not decrement endLine for a single-line selection at column 0", async () => {
    const source = ["Sub 'Test'", "if &a = 1", "EndSub"].join("\n");
    const workerFormatted = ["Sub 'Test'", "\tIf &a = 1", "EndSub"].join("\n");

    const provider = new GxFormatProvider(
      createMockFsProvider(async () => ({ formatted: workerFormatted })),
    );

    const doc = await openDoc(source);
    const singleLineRange = new vscode.Range(
      new vscode.Position(1, 0),
      new vscode.Position(1, 0),
    );
    const edits = await provider.provideDocumentRangeFormattingEdits(
      doc,
      singleLineRange,
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );

    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].range.start.line, 1);
    assert.strictEqual(edits[0].range.end.line, 1);
    assert.strictEqual(edits[0].newText, "\tIf &a = 1");
  });

  test("converts leading tabs to spaces using tabSize when insertSpaces is true and preserves interior tabs", async () => {
    const source = [
      "Sub 'Test'",
      "if &a = 1",
      '&msg = "a\tb"',
      "endif",
      "EndSub",
    ].join("\n");
    const workerFormatted = [
      "Sub 'Test'",
      "\tIf &a = 1",
      '\t\t&msg = "a\tb"',
      "\tEndIf",
      "EndSub",
    ].join("\n");

    const provider = new GxFormatProvider(
      createMockFsProvider(async () => ({ formatted: workerFormatted })),
    );

    const doc = await openDoc(source);

    const twoSpaceEdits = await provider.provideDocumentRangeFormattingEdits(
      doc,
      new vscode.Range(new vscode.Position(1, 0), new vscode.Position(3, 5)),
      { insertSpaces: true, tabSize: 2 },
      createToken(),
    );
    assert.strictEqual(twoSpaceEdits.length, 1);
    assert.strictEqual(
      twoSpaceEdits[0].newText,
      ['  If &a = 1', '    &msg = "a\tb"', '  EndIf'].join("\n"),
    );

    const fourSpaceEdits = await provider.provideDocumentFormattingEdits(
      doc,
      { insertSpaces: true, tabSize: 4 },
      createToken(),
    );
    assert.strictEqual(fourSpaceEdits.length, 1);
    assert.strictEqual(
      fourSpaceEdits[0].newText,
      [
        "Sub 'Test'",
        "    If &a = 1",
        '        &msg = "a\tb"',
        "    EndIf",
        "EndSub",
      ].join("\n"),
    );
  });

  test("preserves CRLF document line endings in both full-document and range formatting", async () => {
    const crlfDoc = createCrlfMockDocument([
      "Sub 'Test'",
      "if &x = 1",
      "&y = 2",
      "endif",
      "EndSub",
    ]);
    const workerFormatted = [
      "Sub 'Test'",
      "\tIf &x = 1",
      "\t\t&y = 2",
      "\tEndIf",
      "EndSub",
    ].join("\n");

    const provider = new GxFormatProvider(
      createMockFsProvider(async () => ({ formatted: workerFormatted })),
    );

    const rangeEdits = await provider.provideDocumentRangeFormattingEdits(
      crlfDoc,
      new vscode.Range(new vscode.Position(1, 0), new vscode.Position(2, 6)),
      { insertSpaces: true, tabSize: 2 },
      createToken(),
    );
    assert.strictEqual(rangeEdits.length, 1);
    assert.strictEqual(rangeEdits[0].newText, "  If &x = 1\r\n    &y = 2");

    const fullEdits = await provider.provideDocumentFormattingEdits(
      crlfDoc,
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );
    assert.strictEqual(fullEdits.length, 1);
    assert.strictEqual(
      fullEdits[0].newText,
      [
        "Sub 'Test'",
        "\tIf &x = 1",
        "\t\t&y = 2",
        "\tEndIf",
        "EndSub",
      ].join("\r\n"),
    );
  });

  test("honors cancellation before and during formatCode", async () => {
    let calls = 0;
    const preCancelledProvider = new GxFormatProvider(
      createMockFsProvider(async () => {
        calls += 1;
        return { formatted: "Sub 'Test'\n\t&x = 1\nEndSub" };
      }),
    );

    const doc = await openDoc("Sub 'Test'\n&x = 1\nEndSub");
    const preRangeEdits =
      await preCancelledProvider.provideDocumentRangeFormattingEdits(
        doc,
        new vscode.Range(new vscode.Position(1, 0), new vscode.Position(1, 6)),
        { insertSpaces: false, tabSize: 4 },
        createToken(true),
      );
    const preFullEdits =
      await preCancelledProvider.provideDocumentFormattingEdits(
        doc,
        { insertSpaces: false, tabSize: 4 },
        createToken(true),
      );

    assert.deepStrictEqual(preRangeEdits, []);
    assert.deepStrictEqual(preFullEdits, []);
    assert.strictEqual(
      calls,
      0,
      "pre-cancelled requests should not invoke formatCode",
    );

    const cts = new vscode.CancellationTokenSource();
    try {
      const inFlightProvider = new GxFormatProvider(
        createMockFsProvider(async () => {
          cts.cancel();
          return { formatted: "Sub 'Test'\n\t&x = 1\nEndSub" };
        }),
      );
      const inFlightEdits =
        await inFlightProvider.provideDocumentRangeFormattingEdits(
          doc,
          new vscode.Range(
            new vscode.Position(1, 0),
            new vscode.Position(1, 6),
          ),
          { insertSpaces: false, tabSize: 4 },
          cts.token,
        );
      assert.deepStrictEqual(inFlightEdits, []);
    } finally {
      cts.dispose();
    }
  });

  test("range formatting returns empty array on line-count mismatch", async () => {
    const doc = await openDoc(["Sub 'Test'", "&x = 1", "EndSub"].join("\n"));
    const provider = new GxFormatProvider(
      createMockFsProvider(async () => ({
        formatted: ["Sub 'Test'", "\t&x = 1"].join("\n"),
      })),
    );

    const edits = await provider.provideDocumentRangeFormattingEdits(
      doc,
      new vscode.Range(new vscode.Position(1, 0), new vscode.Position(1, 6)),
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );

    assert.deepStrictEqual(edits, []);
  });

  test("range formatting returns empty array when sliced range is already formatted", async () => {
    const source = [
      "Sub 'Test'",
      "\t&x = 1",
      "if &y = 2", // unformatted line outside selected range
      "EndSub",
    ].join("\n");
    const workerFormatted = [
      "Sub 'Test'",
      "\t&x = 1",
      "\tIf &y = 2",
      "EndSub",
    ].join("\n");

    const provider = new GxFormatProvider(
      createMockFsProvider(async () => ({ formatted: workerFormatted })),
    );

    const doc = await openDoc(source);
    const edits = await provider.provideDocumentRangeFormattingEdits(
      doc,
      new vscode.Range(new vscode.Position(1, 0), new vscode.Position(1, 7)),
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );

    assert.deepStrictEqual(edits, []);
  });

  test("range formatting catches formatCode errors and returns empty array", async () => {
    const doc = await openDoc(["Sub 'Test'", "&x = 1", "EndSub"].join("\n"));
    const provider = new GxFormatProvider(
      createMockFsProvider(async () => {
        throw new Error("gateway unavailable");
      }),
    );

    const edits = await provider.provideDocumentRangeFormattingEdits(
      doc,
      new vscode.Range(new vscode.Position(1, 0), new vscode.Position(1, 6)),
      { insertSpaces: false, tabSize: 4 },
      createToken(),
    );

    assert.deepStrictEqual(edits, []);
  });

  test("ProviderManager registers one GxFormatProvider for both document and range formatting", () => {
    const origDocReg = vscode.languages.registerDocumentFormattingEditProvider;
    const origRangeReg =
      vscode.languages.registerDocumentRangeFormattingEditProvider;
    const docRegistrations: Array<{ selector: unknown; provider: unknown }> =
      [];
    const rangeRegistrations: Array<{ selector: unknown; provider: unknown }> =
      [];
    const subscriptions: vscode.Disposable[] = [];

    try {
      (vscode.languages as any).registerDocumentFormattingEditProvider = (
        selector: unknown,
        provider: unknown,
      ) => {
        docRegistrations.push({ selector, provider });
        return { dispose: () => {} };
      };
      (vscode.languages as any).registerDocumentRangeFormattingEditProvider = (
        selector: unknown,
        provider: unknown,
      ) => {
        rangeRegistrations.push({ selector, provider });
        return { dispose: () => {} };
      };

      const manager = new ProviderManager(
        { subscriptions } as unknown as vscode.ExtensionContext,
        new GxFileSystemProvider(),
      );
      manager.register();

      assert.strictEqual(docRegistrations.length, 1);
      assert.strictEqual(rangeRegistrations.length, 1);
      assert.strictEqual(docRegistrations[0].selector, "genexus");
      assert.strictEqual(rangeRegistrations[0].selector, "genexus");
      assert.ok(docRegistrations[0].provider instanceof GxFormatProvider);
      assert.strictEqual(
        docRegistrations[0].provider,
        rangeRegistrations[0].provider,
        "document and range formatting should share a single GxFormatProvider instance",
      );
    } finally {
      (vscode.languages as any).registerDocumentFormattingEditProvider =
        origDocReg;
      (vscode.languages as any).registerDocumentRangeFormattingEditProvider =
        origRangeReg;
      for (const disposable of subscriptions) {
        disposable.dispose();
      }
    }
  });
});
