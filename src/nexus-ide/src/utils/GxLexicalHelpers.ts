/**
 * Shared GeneXus lexical predicates and composable keyword groups.
 *
 * Pure utility module with zero `vscode` runtime dependency so unit tests
 * can import and validate it directly without an extension host.
 */

export const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

export function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

// ---------------------------------------------------------------------------
// Composable GeneXus keyword domain groups (all lowercase, duplicate-free)
// ---------------------------------------------------------------------------

export const GX_CONTROL_FLOW_CORE_KEYWORDS: readonly string[] = [
  "event",
  "sub",
  "for",
  "each",
  "if",
  "elseif",
  "else",
  "do",
  "case",
  "while",
  "new",
  "where",
  "when",
  "return",
];

export const GX_LOOP_RANGE_KEYWORDS: readonly string[] = ["to", "step"];

export const GX_BLOCK_CLOSE_CORE_KEYWORDS: readonly string[] = [
  "endevent",
  "endsub",
  "endfor",
  "endif",
  "otherwise",
  "endcase",
  "enddo",
  "endnew",
];

export const GX_BLOCK_CLOSE_EXTRA_KEYWORDS: readonly string[] = ["endwhile"];

export const GX_QUERY_CLAUSE_CORE_KEYWORDS: readonly string[] = [
  "defined",
  "by",
  "order",
];

export const GX_QUERY_CLAUSE_EXTRA_KEYWORDS: readonly string[] = [
  "unique",
  "using",
];

export const GX_WHEN_CLAUSE_TARGET_KEYWORDS: readonly string[] = [
  "none",
  "duplicate",
];

export const GX_PARM_CORE_KEYWORDS: readonly string[] = ["parm", "in"];

export const GX_PARM_DIRECTION_EXTRA_KEYWORDS: readonly string[] = [
  "out",
  "inout",
];

export const GX_LOGICAL_OPERATOR_KEYWORDS: readonly string[] = [
  "and",
  "or",
  "not",
];

export const GX_COMPARISON_OPERATOR_KEYWORDS: readonly string[] = ["like"];

export const GX_TRANSACTION_KEYWORDS: readonly string[] = [
  "delete",
  "commit",
  "rollback",
];

export const GX_LITERAL_CORE_KEYWORDS: readonly string[] = [
  "true",
  "false",
  "null",
];

export const GX_LITERAL_EXTRA_KEYWORDS: readonly string[] = [
  "empty",
  "unknown",
];

export const GX_NAVIGATION_EXTRA_KEYWORDS: readonly string[] = ["nullvalue"];

export const GX_CALL_CORE_KEYWORDS: readonly string[] = ["call", "udp"];

export const GX_CALL_NAVIGATION_KEYWORDS: readonly string[] = [
  "link",
  "submit",
];

export const GX_CALL_UI_KEYWORDS: readonly string[] = ["popup", "webform"];

export const GX_FLOW_EXIT_KEYWORDS: readonly string[] = ["exit"];

export const GX_CORE_DATA_TYPE_KEYWORDS: readonly string[] = [
  "numeric",
  "character",
  "varchar",
  "longvarchar",
  "date",
  "datetime",
  "boolean",
];

export const GX_EXTENDED_DATA_TYPE_KEYWORDS: readonly string[] = [
  "guid",
  "image",
  "blob",
  "audio",
  "video",
  "collection",
];

export const GX_RULE_CORE_KEYWORDS: readonly string[] = [
  "default",
  "error",
  "noaccept",
  "ref",
  "prompt",
  "hidden",
  "color",
  "add",
  "subtract",
  "serial",
];

export const GX_RULE_MESSAGE_KEYWORDS: readonly string[] = ["msg"];

export const GX_PRINT_CORE_KEYWORDS: readonly string[] = ["print"];

export const GX_PRINT_SECTION_KEYWORDS: readonly string[] = [
  "header",
  "footer",
  "blocking",
];

export const GX_PRINT_LAYOUT_KEYWORDS: readonly string[] = [
  "eject",
  "noskip",
  "skip",
  "lineno",
  "pl",
  "mb",
  "mt",
];

function composeKeywordSet(
  ...groups: ReadonlyArray<Iterable<string>>
): ReadonlySet<string> {
  const result = new Set<string>();
  for (const group of groups) {
    for (const kw of group) {
      result.add(kw);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Provider keyword views (read-only sets composed from shared domain groups)
// ---------------------------------------------------------------------------

/** Keywords that cannot introduce a call expression (`selectionRangeProvider`). */
export const GX_NON_CALL_KEYWORDS: ReadonlySet<string> = composeKeywordSet(
  GX_CONTROL_FLOW_CORE_KEYWORDS,
  GX_LOOP_RANGE_KEYWORDS,
  GX_LOGICAL_OPERATOR_KEYWORDS,
);

/** Keywords excluded from bare attribute matching (`documentHighlightProvider`). */
export const GX_NON_ATTRIBUTE_KEYWORDS: ReadonlySet<string> = composeKeywordSet(
  GX_NON_CALL_KEYWORDS,
  GX_BLOCK_CLOSE_CORE_KEYWORDS,
  GX_BLOCK_CLOSE_EXTRA_KEYWORDS,
  GX_QUERY_CLAUSE_CORE_KEYWORDS,
  GX_QUERY_CLAUSE_EXTRA_KEYWORDS,
  GX_WHEN_CLAUSE_TARGET_KEYWORDS,
  GX_PARM_CORE_KEYWORDS,
  GX_PARM_DIRECTION_EXTRA_KEYWORDS,
  GX_COMPARISON_OPERATOR_KEYWORDS,
  GX_TRANSACTION_KEYWORDS,
  GX_LITERAL_CORE_KEYWORDS,
  GX_FLOW_EXIT_KEYWORDS,
  GX_PRINT_CORE_KEYWORDS,
  GX_PRINT_SECTION_KEYWORDS,
);

/** Full language keyword set (`semanticTokensProvider` and `renameProvider`). */
export const GX_LANGUAGE_KEYWORDS: ReadonlySet<string> = composeKeywordSet(
  GX_NON_ATTRIBUTE_KEYWORDS,
  GX_CALL_CORE_KEYWORDS,
  GX_LITERAL_EXTRA_KEYWORDS,
  GX_CORE_DATA_TYPE_KEYWORDS,
  GX_EXTENDED_DATA_TYPE_KEYWORDS,
  GX_RULE_CORE_KEYWORDS,
  GX_RULE_MESSAGE_KEYWORDS,
  GX_PRINT_LAYOUT_KEYWORDS,
);

/** Navigation exclusion keyword set (`hoverProvider` and `typeDefinitionProvider`). */
export const GX_NAVIGATION_KEYWORDS: ReadonlySet<string> = composeKeywordSet(
  GX_CONTROL_FLOW_CORE_KEYWORDS,
  ["to"],
  GX_LOGICAL_OPERATOR_KEYWORDS,
  GX_BLOCK_CLOSE_CORE_KEYWORDS,
  GX_BLOCK_CLOSE_EXTRA_KEYWORDS,
  GX_QUERY_CLAUSE_CORE_KEYWORDS,
  ["none"],
  GX_PARM_CORE_KEYWORDS,
  GX_PARM_DIRECTION_EXTRA_KEYWORDS,
  GX_TRANSACTION_KEYWORDS,
  GX_LITERAL_CORE_KEYWORDS,
  GX_NAVIGATION_EXTRA_KEYWORDS,
  GX_CALL_CORE_KEYWORDS,
  GX_CALL_NAVIGATION_KEYWORDS,
  GX_FLOW_EXIT_KEYWORDS,
  GX_RULE_MESSAGE_KEYWORDS,
);

/** Keywords ignored as callee names for parameter inlay hints (`inlayHintsProvider`). */
export const GX_INLAY_IGNORED_KEYWORDS: ReadonlySet<string> = composeKeywordSet(
  GX_CONTROL_FLOW_CORE_KEYWORDS,
  GX_LOGICAL_OPERATOR_KEYWORDS,
  GX_COMPARISON_OPERATOR_KEYWORDS,
  GX_BLOCK_CLOSE_CORE_KEYWORDS,
  GX_QUERY_CLAUSE_CORE_KEYWORDS,
  GX_QUERY_CLAUSE_EXTRA_KEYWORDS,
  GX_PARM_CORE_KEYWORDS,
  GX_PRINT_CORE_KEYWORDS,
  GX_RULE_CORE_KEYWORDS,
  GX_CALL_CORE_KEYWORDS,
  GX_CALL_NAVIGATION_KEYWORDS,
  GX_CALL_UI_KEYWORDS,
  GX_CORE_DATA_TYPE_KEYWORDS,
);
