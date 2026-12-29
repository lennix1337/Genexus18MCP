import * as assert from "assert";
import {
  GX_BLOCK_CLOSE_CORE_KEYWORDS,
  GX_BLOCK_CLOSE_EXTRA_KEYWORDS,
  GX_CALL_CORE_KEYWORDS,
  GX_CALL_NAVIGATION_KEYWORDS,
  GX_CALL_UI_KEYWORDS,
  GX_COMPARISON_OPERATOR_KEYWORDS,
  GX_CONTROL_FLOW_CORE_KEYWORDS,
  GX_CORE_DATA_TYPE_KEYWORDS,
  GX_EXTENDED_DATA_TYPE_KEYWORDS,
  GX_FLOW_EXIT_KEYWORDS,
  GX_INLAY_IGNORED_KEYWORDS,
  GX_LANGUAGE_KEYWORDS,
  GX_LITERAL_CORE_KEYWORDS,
  GX_LITERAL_EXTRA_KEYWORDS,
  GX_LOGICAL_OPERATOR_KEYWORDS,
  GX_LOOP_RANGE_KEYWORDS,
  GX_NAVIGATION_EXTRA_KEYWORDS,
  GX_NAVIGATION_KEYWORDS,
  GX_NON_ATTRIBUTE_KEYWORDS,
  GX_NON_CALL_KEYWORDS,
  GX_PARM_CORE_KEYWORDS,
  GX_PARM_DIRECTION_EXTRA_KEYWORDS,
  GX_PRINT_CORE_KEYWORDS,
  GX_PRINT_LAYOUT_KEYWORDS,
  GX_PRINT_SECTION_KEYWORDS,
  GX_QUERY_CLAUSE_CORE_KEYWORDS,
  GX_QUERY_CLAUSE_EXTRA_KEYWORDS,
  GX_RULE_CORE_KEYWORDS,
  GX_RULE_MESSAGE_KEYWORDS,
  GX_TRANSACTION_KEYWORDS,
  GX_WHEN_CLAUSE_TARGET_KEYWORDS,
  IDENTIFIER_REGEX,
  isIdentPart,
  isIdentStart,
} from "../../utils/GxLexicalHelpers";

const EXPECTED_NAVIGATION_KEYWORDS = [
  "and",
  "by",
  "call",
  "case",
  "commit",
  "defined",
  "delete",
  "do",
  "each",
  "else",
  "elseif",
  "endcase",
  "enddo",
  "endevent",
  "endfor",
  "endif",
  "endnew",
  "endsub",
  "endwhile",
  "event",
  "exit",
  "false",
  "for",
  "if",
  "in",
  "inout",
  "link",
  "msg",
  "new",
  "none",
  "not",
  "null",
  "nullvalue",
  "or",
  "order",
  "otherwise",
  "out",
  "parm",
  "return",
  "rollback",
  "sub",
  "submit",
  "to",
  "true",
  "udp",
  "when",
  "where",
  "while",
];

const EXPECTED_LANGUAGE_KEYWORDS = [
  "add",
  "and",
  "audio",
  "blob",
  "blocking",
  "boolean",
  "by",
  "call",
  "case",
  "character",
  "collection",
  "color",
  "commit",
  "date",
  "datetime",
  "default",
  "defined",
  "delete",
  "do",
  "duplicate",
  "each",
  "eject",
  "else",
  "elseif",
  "empty",
  "endcase",
  "enddo",
  "endevent",
  "endfor",
  "endif",
  "endnew",
  "endsub",
  "endwhile",
  "error",
  "event",
  "exit",
  "false",
  "footer",
  "for",
  "guid",
  "header",
  "hidden",
  "if",
  "image",
  "in",
  "inout",
  "like",
  "lineno",
  "longvarchar",
  "mb",
  "msg",
  "mt",
  "new",
  "noaccept",
  "none",
  "noskip",
  "not",
  "null",
  "numeric",
  "or",
  "order",
  "otherwise",
  "out",
  "parm",
  "pl",
  "print",
  "prompt",
  "ref",
  "return",
  "rollback",
  "serial",
  "skip",
  "step",
  "sub",
  "subtract",
  "to",
  "true",
  "udp",
  "unique",
  "unknown",
  "using",
  "varchar",
  "video",
  "when",
  "where",
  "while",
];

const EXPECTED_NON_ATTRIBUTE_KEYWORDS = [
  "and",
  "blocking",
  "by",
  "case",
  "commit",
  "defined",
  "delete",
  "do",
  "duplicate",
  "each",
  "else",
  "elseif",
  "endcase",
  "enddo",
  "endevent",
  "endfor",
  "endif",
  "endnew",
  "endsub",
  "endwhile",
  "event",
  "exit",
  "false",
  "footer",
  "for",
  "header",
  "if",
  "in",
  "inout",
  "like",
  "new",
  "none",
  "not",
  "null",
  "or",
  "order",
  "otherwise",
  "out",
  "parm",
  "print",
  "return",
  "rollback",
  "step",
  "sub",
  "to",
  "true",
  "unique",
  "using",
  "when",
  "where",
  "while",
];

const EXPECTED_INLAY_IGNORED_KEYWORDS = [
  "add",
  "and",
  "boolean",
  "by",
  "call",
  "case",
  "character",
  "color",
  "date",
  "datetime",
  "default",
  "defined",
  "do",
  "each",
  "else",
  "elseif",
  "endcase",
  "enddo",
  "endevent",
  "endfor",
  "endif",
  "endnew",
  "endsub",
  "error",
  "event",
  "for",
  "hidden",
  "if",
  "in",
  "like",
  "link",
  "longvarchar",
  "new",
  "noaccept",
  "not",
  "numeric",
  "or",
  "order",
  "otherwise",
  "parm",
  "popup",
  "print",
  "prompt",
  "ref",
  "return",
  "serial",
  "sub",
  "submit",
  "subtract",
  "udp",
  "unique",
  "using",
  "varchar",
  "webform",
  "when",
  "where",
  "while",
];

const EXPECTED_NON_CALL_KEYWORDS = [
  "and",
  "case",
  "do",
  "each",
  "else",
  "elseif",
  "event",
  "for",
  "if",
  "new",
  "not",
  "or",
  "return",
  "step",
  "sub",
  "to",
  "when",
  "where",
  "while",
];

suite("utils/GxLexicalHelpers", () => {
  test("isIdentStart accepts ASCII letters and underscore only", () => {
    for (const ch of ["a", "z", "A", "Z", "_"]) {
      assert.strictEqual(isIdentStart(ch), true, `expected '${ch}' to be ident start`);
    }
    for (const ch of ["0", "9", "&", ".", " ", "-", "", "á"]) {
      assert.strictEqual(isIdentStart(ch), false, `expected '${ch}' not to be ident start`);
    }
  });

  test("isIdentPart accepts ASCII letters, digits, and underscore only", () => {
    for (const ch of ["a", "z", "A", "Z", "0", "9", "_"]) {
      assert.strictEqual(isIdentPart(ch), true, `expected '${ch}' to be ident part`);
    }
    for (const ch of ["&", ".", " ", "-", "", "á"]) {
      assert.strictEqual(isIdentPart(ch), false, `expected '${ch}' not to be ident part`);
    }
  });

  test("IDENTIFIER_REGEX validates GeneXus bare identifiers", () => {
    assert.strictEqual(IDENTIFIER_REGEX.test("CustomerId"), true);
    assert.strictEqual(IDENTIFIER_REGEX.test("_internal_1"), true);
    assert.strictEqual(IDENTIFIER_REGEX.test("A"), true);
    assert.strictEqual(IDENTIFIER_REGEX.test(""), false);
    assert.strictEqual(IDENTIFIER_REGEX.test("123abc"), false);
    assert.strictEqual(IDENTIFIER_REGEX.test("&CustomerId"), false);
    assert.strictEqual(IDENTIFIER_REGEX.test("Customer.Id"), false);
  });

  test("domain keyword groups are lowercase, non-empty, and duplicate-free", () => {
    const groups: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["GX_CONTROL_FLOW_CORE_KEYWORDS", GX_CONTROL_FLOW_CORE_KEYWORDS],
      ["GX_LOOP_RANGE_KEYWORDS", GX_LOOP_RANGE_KEYWORDS],
      ["GX_BLOCK_CLOSE_CORE_KEYWORDS", GX_BLOCK_CLOSE_CORE_KEYWORDS],
      ["GX_BLOCK_CLOSE_EXTRA_KEYWORDS", GX_BLOCK_CLOSE_EXTRA_KEYWORDS],
      ["GX_QUERY_CLAUSE_CORE_KEYWORDS", GX_QUERY_CLAUSE_CORE_KEYWORDS],
      ["GX_QUERY_CLAUSE_EXTRA_KEYWORDS", GX_QUERY_CLAUSE_EXTRA_KEYWORDS],
      ["GX_WHEN_CLAUSE_TARGET_KEYWORDS", GX_WHEN_CLAUSE_TARGET_KEYWORDS],
      ["GX_PARM_CORE_KEYWORDS", GX_PARM_CORE_KEYWORDS],
      ["GX_PARM_DIRECTION_EXTRA_KEYWORDS", GX_PARM_DIRECTION_EXTRA_KEYWORDS],
      ["GX_LOGICAL_OPERATOR_KEYWORDS", GX_LOGICAL_OPERATOR_KEYWORDS],
      ["GX_COMPARISON_OPERATOR_KEYWORDS", GX_COMPARISON_OPERATOR_KEYWORDS],
      ["GX_TRANSACTION_KEYWORDS", GX_TRANSACTION_KEYWORDS],
      ["GX_LITERAL_CORE_KEYWORDS", GX_LITERAL_CORE_KEYWORDS],
      ["GX_LITERAL_EXTRA_KEYWORDS", GX_LITERAL_EXTRA_KEYWORDS],
      ["GX_NAVIGATION_EXTRA_KEYWORDS", GX_NAVIGATION_EXTRA_KEYWORDS],
      ["GX_CALL_CORE_KEYWORDS", GX_CALL_CORE_KEYWORDS],
      ["GX_CALL_NAVIGATION_KEYWORDS", GX_CALL_NAVIGATION_KEYWORDS],
      ["GX_CALL_UI_KEYWORDS", GX_CALL_UI_KEYWORDS],
      ["GX_FLOW_EXIT_KEYWORDS", GX_FLOW_EXIT_KEYWORDS],
      ["GX_CORE_DATA_TYPE_KEYWORDS", GX_CORE_DATA_TYPE_KEYWORDS],
      ["GX_EXTENDED_DATA_TYPE_KEYWORDS", GX_EXTENDED_DATA_TYPE_KEYWORDS],
      ["GX_RULE_CORE_KEYWORDS", GX_RULE_CORE_KEYWORDS],
      ["GX_RULE_MESSAGE_KEYWORDS", GX_RULE_MESSAGE_KEYWORDS],
      ["GX_PRINT_CORE_KEYWORDS", GX_PRINT_CORE_KEYWORDS],
      ["GX_PRINT_SECTION_KEYWORDS", GX_PRINT_SECTION_KEYWORDS],
      ["GX_PRINT_LAYOUT_KEYWORDS", GX_PRINT_LAYOUT_KEYWORDS],
    ];

    const seenAcrossGroups = new Map<string, string>();
    for (const [groupName, entries] of groups) {
      assert.ok(entries.length > 0, `${groupName} should be non-empty`);
      const localSeen = new Set<string>();
      for (const entry of entries) {
        assert.strictEqual(
          entry,
          entry.toLowerCase(),
          `${groupName} entry '${entry}' must be lowercase`,
        );
        assert.strictEqual(
          localSeen.has(entry),
          false,
          `duplicate entry '${entry}' in ${groupName}`,
        );
        localSeen.add(entry);
        assert.strictEqual(
          seenAcrossGroups.has(entry),
          false,
          `entry '${entry}' duplicated across ${seenAcrossGroups.get(entry)} and ${groupName}`,
        );
        seenAcrossGroups.set(entry, groupName);
      }
    }
  });

  test("GX_NAVIGATION_KEYWORDS matches the exact 48-entry navigation keyword set", () => {
    assert.strictEqual(GX_NAVIGATION_KEYWORDS.size, 48);
    assert.deepStrictEqual([...GX_NAVIGATION_KEYWORDS].sort(), EXPECTED_NAVIGATION_KEYWORDS);
  });

  test("GX_LANGUAGE_KEYWORDS matches the exact 86-entry language keyword set with a single 'none'", () => {
    assert.strictEqual(GX_LANGUAGE_KEYWORDS.size, 86);
    assert.deepStrictEqual([...GX_LANGUAGE_KEYWORDS].sort(), EXPECTED_LANGUAGE_KEYWORDS);
    const noneCount = [...GX_LANGUAGE_KEYWORDS].filter((kw) => kw === "none").length;
    assert.strictEqual(noneCount, 1);
  });

  test("GX_NON_ATTRIBUTE_KEYWORDS matches the exact 51-entry highlight exclusion set", () => {
    assert.strictEqual(GX_NON_ATTRIBUTE_KEYWORDS.size, 51);
    assert.deepStrictEqual(
      [...GX_NON_ATTRIBUTE_KEYWORDS].sort(),
      EXPECTED_NON_ATTRIBUTE_KEYWORDS,
    );
  });

  test("GX_INLAY_IGNORED_KEYWORDS matches the exact 57-entry inlay hint exclusion set", () => {
    assert.strictEqual(GX_INLAY_IGNORED_KEYWORDS.size, 57);
    assert.deepStrictEqual(
      [...GX_INLAY_IGNORED_KEYWORDS].sort(),
      EXPECTED_INLAY_IGNORED_KEYWORDS,
    );
  });

  test("GX_NON_CALL_KEYWORDS matches the exact 19-entry selection range exclusion set", () => {
    assert.strictEqual(GX_NON_CALL_KEYWORDS.size, 19);
    assert.deepStrictEqual([...GX_NON_CALL_KEYWORDS].sort(), EXPECTED_NON_CALL_KEYWORDS);
  });
});
