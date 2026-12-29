import * as assert from "assert";
import {
  BRANCH_PATTERNS,
  CASE_BRANCH_REGEX,
  ELSE_REGEX,
  GxLineReadable,
  REGION_END_REGEX,
  REGION_START_REGEX,
  checkTokenInCodeLine,
} from "../../utils/GxBlockScanner";

suite("utils/GxBlockScanner", () => {
  test("BRANCH_PATTERNS matches intermediate branches for if, for, docase, and new blocks", () => {
    const matchKind = (line: string) =>
      BRANCH_PATTERNS.find((pattern) => pattern.regex.test(line))?.kind;

    assert.strictEqual(matchKind("Else"), "if");
    assert.strictEqual(matchKind("ElseIf &x > 0"), "if");
    assert.strictEqual(matchKind("When None"), "for");
    assert.strictEqual(matchKind("case &status = 1"), "docase");
    assert.strictEqual(matchKind("Otherwise"), "docase");
    assert.strictEqual(matchKind("When Duplicate"), "new");

    assert.strictEqual(matchKind("EndIf"), undefined);
    assert.strictEqual(matchKind("When &flag = True"), undefined);
    assert.strictEqual(matchKind("For Each"), undefined);
  });

  test("REGION_START_REGEX and REGION_END_REGEX match region comment markers", () => {
    assert.strictEqual(REGION_START_REGEX.test("// #region Helpers"), true);
    assert.strictEqual(REGION_START_REGEX.test("  // region Validation"), true);
    assert.strictEqual(REGION_START_REGEX.test("//REGION"), true);
    assert.strictEqual(REGION_START_REGEX.test("// #endregion"), false);
    assert.strictEqual(REGION_START_REGEX.test("region"), false);

    assert.strictEqual(REGION_END_REGEX.test("// #endregion"), true);
    assert.strictEqual(REGION_END_REGEX.test("  // endregion Helpers"), true);
    assert.strictEqual(REGION_END_REGEX.test("//ENDREGION"), true);
    assert.strictEqual(REGION_END_REGEX.test("// #region"), false);
    assert.strictEqual(REGION_END_REGEX.test("endregion"), false);
  });

  test("ELSE_REGEX and CASE_BRANCH_REGEX match exact branch keywords with word boundaries", () => {
    assert.strictEqual(ELSE_REGEX.test("Else"), true);
    assert.strictEqual(ELSE_REGEX.test("else // fallback"), true);
    assert.strictEqual(ELSE_REGEX.test("ElseIf &a = 1"), false);
    assert.strictEqual(ELSE_REGEX.test("elsewhere"), false);

    assert.strictEqual(CASE_BRANCH_REGEX.test("Case &x = 1"), true);
    assert.strictEqual(CASE_BRANCH_REGEX.test("Otherwise"), true);
    assert.strictEqual(CASE_BRANCH_REGEX.test("caseSensitive"), false);
    assert.strictEqual(CASE_BRANCH_REGEX.test("EndCase"), false);
  });

  test("checkTokenInCodeLine detects code tokens vs comments and string literals", () => {
    const lines = [
      "/* start block comment",
      "   CustomerId // still in block comment",
      "*/ CustomerName = 'CustomerId' // TrailingComment",
      "&Total = CustomerId + 1",
    ];

    // Inside multi-line block comment (line 1)
    const inBlockComment = checkTokenInCodeLine(lines, 1, 3, 13);
    assert.strictEqual(inBlockComment.inCode, false);

    // Code right after closing '*/' on line 2: 'CustomerName' at cols 3..15
    const afterBlockComment = checkTokenInCodeLine(lines, 2, 3, 15);
    assert.strictEqual(afterBlockComment.inCode, true);
    assert.strictEqual(afterBlockComment.codeLine.slice(3, 15), "CustomerName");

    // String literal on line 2: 'CustomerId' at cols 19..29
    const inString = checkTokenInCodeLine(lines, 2, 19, 29);
    assert.strictEqual(inString.inCode, false);

    // Single-line '//' comment on line 2: 'TrailingComment' at cols 34..49
    const inLineComment = checkTokenInCodeLine(lines, 2, 34, 49);
    assert.strictEqual(inLineComment.inCode, false);

    // Executable code on line 3 via GxLineReadable adapter
    const readable: GxLineReadable = {
      lineAt(line: number) {
        return { text: lines[line] };
      },
    };
    const inCode = checkTokenInCodeLine(readable, 3, 9, 19);
    assert.strictEqual(inCode.inCode, true);
    assert.strictEqual(inCode.codeLine.slice(9, 19), "CustomerId");

    // Negative targetLine safely returns false and empty codeLine
    const negativeLine = checkTokenInCodeLine(lines, -1, 0, 5);
    assert.strictEqual(negativeLine.inCode, false);
    assert.strictEqual(negativeLine.codeLine, "");
  });
});
