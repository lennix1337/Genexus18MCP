import * as assert from "assert";
import * as vscode from "vscode";
import { GxSelectionRangeProvider } from "../../selectionRangeProvider";

async function openDoc(content: string): Promise<vscode.TextDocument> {
  return vscode.workspace.openTextDocument({ content, language: "genexus" });
}

function createToken(cancelled = false): vscode.CancellationToken {
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested: () => ({ dispose: () => {} }),
  } as vscode.CancellationToken;
}

function flattenChain(
  doc: vscode.TextDocument,
  selectionRange: vscode.SelectionRange,
  position: vscode.Position,
): string[] {
  assert.ok(
    selectionRange.range.contains(position),
    `expected innermost range ${JSON.stringify(selectionRange.range)} to contain cursor ${position.line}:${position.character}`,
  );

  const texts: string[] = [];
  let current: vscode.SelectionRange | undefined = selectionRange;
  while (current) {
    texts.push(doc.getText(current.range));
    if (current.parent) {
      assert.ok(
        current.parent.range.contains(current.range),
        `expected parent range ${JSON.stringify(current.parent.range)} to contain child range ${JSON.stringify(current.range)}`,
      );
      assert.ok(
        !current.parent.range.isEqual(current.range),
        `expected parent range ${JSON.stringify(current.parent.range)} to be strictly larger than child range`,
      );
    }
    current = current.parent;
  }
  return texts;
}

function assertOrderedSubsequence(
  actual: readonly string[],
  expectedSteps: readonly string[],
  label: string,
): void {
  let cursor = 0;
  for (const step of expectedSteps) {
    const found = actual.indexOf(step, cursor);
    assert.ok(
      found !== -1,
      `${label}: expected step ${JSON.stringify(step)} after index ${cursor} in chain:\n${JSON.stringify(actual, null, 2)}`,
    );
    cursor = found + 1;
  }
}

suite("GxSelectionRangeProvider", () => {
  test("expands &Variable from bare identifier to full variable token, and handles cursor directly on &", async () => {
    const source = "&Total = Total + 1";
    const doc = await openDoc(source);
    const provider = new GxSelectionRangeProvider();

    // Cursor inside `Total` of `&Total`
    const insideVarPos = new vscode.Position(0, 3);
    const [insideVar] = provider.provideSelectionRanges(
      doc,
      [insideVarPos],
      createToken(),
    );
    const insideVarChain = flattenChain(doc, insideVar, insideVarPos);
    assert.strictEqual(insideVarChain[0], "Total");
    assert.strictEqual(insideVarChain[1], "&Total");
    assert.strictEqual(insideVarChain[insideVarChain.length - 1], source);

    // Cursor directly on `&` of `&Total`
    const onAmpPos = new vscode.Position(0, 0);
    const [onAmp] = provider.provideSelectionRanges(
      doc,
      [onAmpPos],
      createToken(),
    );
    const onAmpChain = flattenChain(doc, onAmp, onAmpPos);
    assert.strictEqual(onAmpChain[0], "&Total");
    assert.strictEqual(onAmpChain[onAmpChain.length - 1], source);

    // Cursor on bare attribute `Total` (no leading `&`)
    const attrPos = new vscode.Position(0, 11);
    const [attrRange] = provider.provideSelectionRanges(
      doc,
      [attrPos],
      createToken(),
    );
    const attrChain = flattenChain(doc, attrRange, attrPos);
    assert.strictEqual(attrChain[0], "Total");
    assert.ok(
      !attrChain.includes("&Total"),
      "bare attribute must not expand to &Total",
    );
  });

  test("expands quoted subroutine names and string literals from inner text to quotes to statement to block", async () => {
    const source = [
      "Sub 'ValidateOrder'",
      "    Do 'CheckStock'",
      "    &msg = \"Hello World\"",
      "    &esc = 'It\\'s ok'",
      "EndSub",
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxSelectionRangeProvider();

    // Cursor inside `'ValidateOrder'` on Sub header
    const subNamePos = new vscode.Position(0, 8);
    const [subNameRange] = provider.provideSelectionRanges(
      doc,
      [subNamePos],
      createToken(),
    );
    const subNameChain = flattenChain(doc, subNameRange, subNamePos);
    assertOrderedSubsequence(
      subNameChain,
      ["ValidateOrder", "'ValidateOrder'", "Sub 'ValidateOrder'", source],
      "Sub header quoted name",
    );

    // Cursor inside `'CheckStock'` on Do statement
    const doNamePos = new vscode.Position(1, 10);
    const [doNameRange] = provider.provideSelectionRanges(
      doc,
      [doNamePos],
      createToken(),
    );
    const doNameChain = flattenChain(doc, doNameRange, doNamePos);
    assertOrderedSubsequence(
      doNameChain,
      [
        "CheckStock",
        "'CheckStock'",
        "Do 'CheckStock'",
        "    Do 'CheckStock'\n    &msg = \"Hello World\"\n    &esc = 'It\\'s ok'",
        source,
      ],
      "Do statement quoted name",
    );

    // Cursor inside multi-word double-quoted string
    const strPos = new vscode.Position(2, 14);
    const [strRange] = provider.provideSelectionRanges(
      doc,
      [strPos],
      createToken(),
    );
    const strChain = flattenChain(doc, strRange, strPos);
    assertOrderedSubsequence(
      strChain,
      ["Hello", "Hello World", '"Hello World"', '&msg = "Hello World"'],
      "multi-word double-quoted string",
    );

    // Cursor inside string with escaped single quote
    const escPos = new vscode.Position(3, 13);
    const [escRange] = provider.provideSelectionRanges(
      doc,
      [escPos],
      createToken(),
    );
    const escChain = flattenChain(doc, escRange, escPos);
    assertOrderedSubsequence(
      escChain,
      ["It\\'s ok", "'It\\'s ok'"],
      "escaped single-quoted string",
    );
  });

  test("expands dotted member chains, call arguments, delimited groups, calls, and nested blocks in order", async () => {
    const source = [
      "Sub 'ProcessOrder'", // 0
      "    If &Active = true", // 1
      "        &Result = &Order.Customer.Format(&Total.ToString(), 'USD')", // 2
      "        &Count += 1", // 3
      "    Else", // 4
      "        &Result = ''", // 5
      "    EndIf", // 6
      "EndSub", // 7
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxSelectionRangeProvider();

    const colTotal = doc.lineAt(2).text.indexOf("Total") + 2;
    const pos = new vscode.Position(2, colTotal);
    const [selRange] = provider.provideSelectionRanges(doc, [pos], createToken());
    const chain = flattenChain(doc, selRange, pos);

    const ifBranchBody = [
      "        &Result = &Order.Customer.Format(&Total.ToString(), 'USD')",
      "        &Count += 1",
    ].join("\n");
    const ifBody = [
      "        &Result = &Order.Customer.Format(&Total.ToString(), 'USD')",
      "        &Count += 1",
      "    Else",
      "        &Result = ''",
    ].join("\n");
    const fullIf = [
      "    If &Active = true",
      "        &Result = &Order.Customer.Format(&Total.ToString(), 'USD')",
      "        &Count += 1",
      "    Else",
      "        &Result = ''",
      "    EndIf",
    ].join("\n");

    assertOrderedSubsequence(
      chain,
      [
        "Total",
        "&Total",
        "&Total.ToString",
        "&Total.ToString()",
        "&Total.ToString(), 'USD'",
        "(&Total.ToString(), 'USD')",
        "&Order.Customer.Format(&Total.ToString(), 'USD')",
        "&Result = &Order.Customer.Format(&Total.ToString(), 'USD')",
        ifBranchBody,
        ifBody,
        fullIf,
        source,
      ],
      "variable inside nested call and If/Sub blocks",
    );
  });

  test("expands bracketed indexing, multi-line calls, semicolons, and trailing comments", async () => {
    const source = [
      "&val = &Matrix[&Row, &Col]", // 0
      "MyProc.Call(", // 1
      "    in:&Input,", // 2
      "    out:&Total", // 3
      ");", // 4
      "    &a = 1; &b = 2 // trailing note", // 5
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxSelectionRangeProvider();

    // Bracketed indexing
    const rowPos = new vscode.Position(0, doc.lineAt(0).text.indexOf("Row") + 1);
    const [rowRange] = provider.provideSelectionRanges(doc, [rowPos], createToken());
    assertOrderedSubsequence(
      flattenChain(doc, rowRange, rowPos),
      ["Row", "&Row", "&Row, &Col", "[&Row, &Col]", "&Matrix[&Row, &Col]"],
      "bracketed index expression",
    );

    // Multi-line call with direction prefix
    const totalPos = new vscode.Position(3, doc.lineAt(3).text.indexOf("Total") + 1);
    const [totalRange] = provider.provideSelectionRanges(doc, [totalPos], createToken());
    assertOrderedSubsequence(
      flattenChain(doc, totalRange, totalPos),
      [
        "Total",
        "&Total",
        "out:&Total",
        "in:&Input,\n    out:&Total",
        "(\n    in:&Input,\n    out:&Total\n)",
        "MyProc.Call(\n    in:&Input,\n    out:&Total\n)",
        "MyProc.Call(\n    in:&Input,\n    out:&Total\n);",
      ],
      "multi-line call expression",
    );

    // Semicolon-separated statements and trailing comment
    const aPos = new vscode.Position(5, doc.lineAt(5).text.indexOf("a"));
    const [aRange] = provider.provideSelectionRanges(doc, [aPos], createToken());
    assertOrderedSubsequence(
      flattenChain(doc, aRange, aPos),
      [
        "a",
        "&a",
        "&a = 1",
        "&a = 1;",
        "&a = 1; &b = 2",
        "&a = 1; &b = 2 // trailing note",
        "    &a = 1; &b = 2 // trailing note",
      ],
      "semicolon statement with trailing comment",
    );

    // Cursor inside trailing comment
    const notePos = new vscode.Position(5, doc.lineAt(5).text.indexOf("note") + 1);
    const [noteRange] = provider.provideSelectionRanges(doc, [notePos], createToken());
    assertOrderedSubsequence(
      flattenChain(doc, noteRange, notePos),
      [
        "note",
        "trailing note",
        "// trailing note",
        "&a = 1; &b = 2 // trailing note",
      ],
      "trailing line comment",
    );
  });

  test("expands across all GeneXus control blocks and branch clauses", async () => {
    const source = [
      "Event 'Load'", // 0
      "    For Each", // 1
      "        Do Case", // 2
      "            Case &x = 1", // 3
      "                &y = 1", // 4
      "                &z = 2", // 5
      "            Otherwise", // 6
      "                &y = 0", // 7
      "        EndCase", // 8
      "    When None", // 9
      "        Do While &retry > 0", // 10
      "            New", // 11
      "                Attr = 1", // 12
      "            When Duplicate", // 13
      "                Attr = 2", // 14
      "                &dup = true", // 15
      "            EndNew", // 16
      "            &retry -= 1", // 17
      "        EndDo", // 18
      "    EndFor", // 19
      "EndEvent", // 20
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxSelectionRangeProvider();

    // Cursor inside Case branch (`&y = 1`)
    const casePos = new vscode.Position(4, doc.lineAt(4).text.indexOf("y"));
    const [caseRange] = provider.provideSelectionRanges(doc, [casePos], createToken());
    const caseChain = flattenChain(doc, caseRange, casePos);
    assertOrderedSubsequence(
      caseChain,
      [
        "y",
        "&y",
        "&y = 1",
        doc.getText(new vscode.Range(4, 0, 5, doc.lineAt(5).text.length)), // Case body
        doc.getText(new vscode.Range(3, 0, 5, doc.lineAt(5).text.length)), // Full Case branch
        doc.getText(new vscode.Range(3, 0, 7, doc.lineAt(7).text.length)), // Do Case body
        doc.getText(new vscode.Range(2, 0, 8, doc.lineAt(8).text.length)), // Full Do Case / first For Each branch body
        doc.getText(new vscode.Range(2, 0, 18, doc.lineAt(18).text.length)), // For Each body
        doc.getText(new vscode.Range(1, 0, 19, doc.lineAt(19).text.length)), // Full For Each
        doc.getText(new vscode.Range(0, 0, 20, doc.lineAt(20).text.length)), // Full Event / Document
      ],
      "Do Case inside For Each inside Event",
    );

    // Cursor inside When Duplicate branch of New inside Do While inside When None
    const dupPos = new vscode.Position(15, doc.lineAt(15).text.indexOf("dup") + 1);
    const [dupRange] = provider.provideSelectionRanges(doc, [dupPos], createToken());
    const dupChain = flattenChain(doc, dupRange, dupPos);
    assertOrderedSubsequence(
      dupChain,
      [
        "dup",
        "&dup",
        "&dup = true",
        doc.getText(new vscode.Range(14, 0, 15, doc.lineAt(15).text.length)), // When Duplicate body
        doc.getText(new vscode.Range(13, 0, 15, doc.lineAt(15).text.length)), // Full When Duplicate branch
        doc.getText(new vscode.Range(12, 0, 15, doc.lineAt(15).text.length)), // New body
        doc.getText(new vscode.Range(11, 0, 16, doc.lineAt(16).text.length)), // Full New
        doc.getText(new vscode.Range(11, 0, 17, doc.lineAt(17).text.length)), // Do While body
        doc.getText(new vscode.Range(10, 0, 18, doc.lineAt(18).text.length)), // Full Do While
        doc.getText(new vscode.Range(9, 0, 18, doc.lineAt(18).text.length)), // Full When None branch
        doc.getText(new vscode.Range(2, 0, 18, doc.lineAt(18).text.length)), // For Each body
        doc.getText(new vscode.Range(1, 0, 19, doc.lineAt(19).text.length)), // Full For Each
        source,
      ],
      "When Duplicate inside New / Do While / When None / For Each / Event",
    );
  });

  test("expands multi-line block comments, contiguous line-comment groups, and #region blocks", async () => {
    const source = [
      "// #region Helpers", // 0
      "// First note", // 1
      "// Second note", // 2
      "/* Block comment", // 3
      "   second line */", // 4
      "&x = 1", // 5
      "// #endregion Helpers", // 6
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxSelectionRangeProvider();

    // Contiguous line comment group inside #region
    const lineCommentPos = new vscode.Position(1, 5);
    const [lineCommentRange] = provider.provideSelectionRanges(
      doc,
      [lineCommentPos],
      createToken(),
    );
    assertOrderedSubsequence(
      flattenChain(doc, lineCommentRange, lineCommentPos),
      [
        "First",
        "First note",
        "// First note",
        "// First note\n// Second note",
        doc.getText(new vscode.Range(1, 0, 5, doc.lineAt(5).text.length)),
        source,
      ],
      "line comment group inside region",
    );

    // Multi-line block comment inside #region
    const blockCommentPos = new vscode.Position(3, 5);
    const [blockCommentRange] = provider.provideSelectionRanges(
      doc,
      [blockCommentPos],
      createToken(),
    );
    assertOrderedSubsequence(
      flattenChain(doc, blockCommentRange, blockCommentPos),
      [
        "Block",
        "Block comment\n   second line",
        "/* Block comment\n   second line */",
        doc.getText(new vscode.Range(1, 0, 5, doc.lineAt(5).text.length)),
        source,
      ],
      "multi-line block comment inside region",
    );
  });

  test("handles multi-cursor requests independently in a single pass", async () => {
    const source = [
      "Sub 'First'", // 0
      "    &alpha = 1", // 1
      "EndSub", // 2
      "Sub 'Second'", // 3
      "    &beta = 2", // 4
      "EndSub", // 5
    ].join("\n");
    const doc = await openDoc(source);
    const provider = new GxSelectionRangeProvider();

    const pos1 = new vscode.Position(1, 6);
    const pos2 = new vscode.Position(4, 6);
    const ranges = provider.provideSelectionRanges(
      doc,
      [pos1, pos2],
      createToken(),
    );

    assert.strictEqual(ranges.length, 2);
    const chain1 = flattenChain(doc, ranges[0], pos1);
    const chain2 = flattenChain(doc, ranges[1], pos2);

    assertOrderedSubsequence(
      chain1,
      ["alpha", "&alpha", "&alpha = 1", "Sub 'First'\n    &alpha = 1\nEndSub", source],
      "first cursor",
    );
    assertOrderedSubsequence(
      chain2,
      ["beta", "&beta", "&beta = 2", "Sub 'Second'\n    &beta = 2\nEndSub", source],
      "second cursor",
    );
  });

  test("handles unclosed blocks, unclosed strings, unclosed parens, and cancellation gracefully", async () => {
    const malformed = [
      "Sub 'Broken'",
      "    If &flag = true",
      "        &x = Func(&unclosed, 'unterminated",
    ].join("\n");
    const doc = await openDoc(malformed);
    const provider = new GxSelectionRangeProvider();

    const varPos = new vscode.Position(2, malformed.split("\n")[2].indexOf("unclosed") + 2);
    const strPos = new vscode.Position(2, malformed.split("\n")[2].indexOf("unterminated") + 2);

    const ranges = provider.provideSelectionRanges(
      doc,
      [varPos, strPos],
      createToken(),
    );
    assert.strictEqual(ranges.length, 2);

    const varChain = flattenChain(doc, ranges[0], varPos);
    assertOrderedSubsequence(varChain, ["unclosed", "&unclosed", malformed], "unclosed syntax var");

    const strChain = flattenChain(doc, ranges[1], strPos);
    assertOrderedSubsequence(strChain, ["unterminated", "'unterminated", malformed], "unclosed string");

    // Cancellation token returns empty array immediately
    assert.deepStrictEqual(
      provider.provideSelectionRanges(doc, [varPos], createToken(true)),
      [],
    );

    // Empty document handled gracefully
    const emptyDoc = await openDoc("");
    const emptyPos = new vscode.Position(0, 0);
    const emptyRanges = provider.provideSelectionRanges(
      emptyDoc,
      [emptyPos],
      createToken(),
    );
    assert.strictEqual(emptyRanges.length, 1);
    flattenChain(emptyDoc, emptyRanges[0], emptyPos);
  });

  test("is registered for genexus documents via ProviderManager", async () => {
    const extension = vscode.extensions.getExtension("lennix1337.nexus-ide");
    if (extension && !extension.isActive) {
      await extension.activate();
    }

    const source = [
      "Sub 'Registered'",
      "    &Total = 42",
      "EndSub",
    ].join("\n");
    const doc = await openDoc(source);
    const pos = new vscode.Position(1, 7);

    const ranges = await vscode.commands.executeCommand<vscode.SelectionRange[]>(
      "vscode.executeSelectionRangeProvider",
      doc.uri,
      [pos],
    );

    assert.ok(Array.isArray(ranges) && ranges.length === 1, "expected selection range from VS Code");

    // VS Code's executeSelectionRangeProvider merges built-in providers with registered
    // providers, so walk the returned chain and verify GxSelectionRangeProvider's &Total
    // and Sub block steps are present in order.
    const chain: string[] = [];
    let current: vscode.SelectionRange | undefined = ranges[0];
    while (current) {
      chain.push(doc.getText(current.range));
      current = current.parent;
    }

    assertOrderedSubsequence(
      chain,
      ["Total", "&Total", "&Total = 42", source],
      "registered provider via VS Code command",
    );
  });
});
