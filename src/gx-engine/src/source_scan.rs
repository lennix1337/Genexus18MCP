//! Shared crate-private comment and string scanners for GeneXus DSL parsers.
//!
//! Provides two scanning modes:
//! - [`strip_comments_lenient`]: Strips `//` and `/* */` comments while preserving
//!   newlines and backslash-escaped single/double-quoted string literals. Unclosed
//!   block comments are consumed cleanly through end of input.
//! - [`strip_comments_strict`] / [`split_statements_strict`]: Strictly scans `//`
//!   and `/* */` comments alongside `''`-escaped single-quoted strings and
//!   `\`-escaped double-quoted strings, returning errors for unclosed comments,
//!   unclosed strings, or policy violations.

pub(crate) const MAX_SOURCE_BYTES: usize = 1024 * 1024;

/// How a single-line `//` comment is represented in the strict scanner output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LineCommentReplacement {
    /// Emit nothing (any following `\n` or `\r` is preserved on the next iteration).
    None,
    /// Emit a single ASCII space `' '`.
    Space,
}

/// How an empty `;`-delimited statement is handled during strict statement splitting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EmptyStatementPolicy {
    /// Silently skip empty statements.
    Skip,
    /// Return an error with the configured message.
    Error(&'static str),
}

/// How non-empty trailing text after the last `;` is handled during strict statement splitting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrailingTextPolicy {
    /// Split remaining non-empty text by lines and emit each non-empty trimmed line.
    SplitLines,
    /// Return an error formatted as `"{prefix}: {remaining}"`.
    ErrorPrefix(&'static str),
}

/// Error message labels used by the strict scanner.
#[derive(Debug, Clone, Copy)]
pub(crate) struct StrictScanErrorLabels {
    pub size_limit: Option<&'static str>,
    pub unclosed_block_comment: &'static str,
    pub unclosed_single_quote: &'static str,
    pub unclosed_double_quote: &'static str,
}

/// Policy options for strict comment and string scanning.
#[derive(Debug, Clone, Copy)]
pub(crate) struct StrictScanOptions {
    pub max_bytes: Option<usize>,
    pub line_comment: LineCommentReplacement,
    pub errors: StrictScanErrorLabels,
}

/// Policy options for strict `;`-delimited statement splitting.
#[derive(Debug, Clone, Copy)]
pub(crate) struct StrictSplitOptions {
    pub scan: StrictScanOptions,
    pub empty_statement: EmptyStatementPolicy,
    pub trailing_text: TrailingTextPolicy,
}

/// Strips `//` single-line and `/* */` block comments from source text while preserving
/// newlines and string literals (with backslash escapes in both single and double quotes).
/// Unclosed block comments are consumed cleanly through end of input.
pub(crate) fn strip_comments_lenient(source: &str) -> String {
    let mut result = String::with_capacity(source.len());
    let chars: Vec<char> = source.chars().collect();
    let len = chars.len();
    let mut i = 0;
    let mut in_single_quote = false;
    let mut in_double_quote = false;
    let mut escape = false;

    while i < len {
        let c = chars[i];
        let next = if i + 1 < len {
            Some(chars[i + 1])
        } else {
            None
        };

        if in_single_quote {
            result.push(c);
            if escape {
                escape = false;
            } else if c == '\\' {
                escape = true;
            } else if c == '\'' {
                in_single_quote = false;
            }
            i += 1;
            continue;
        }

        if in_double_quote {
            result.push(c);
            if escape {
                escape = false;
            } else if c == '\\' {
                escape = true;
            } else if c == '"' {
                in_double_quote = false;
            }
            i += 1;
            continue;
        }

        if c == '\'' {
            in_single_quote = true;
            result.push(c);
            i += 1;
            continue;
        }

        if c == '"' {
            in_double_quote = true;
            result.push(c);
            i += 1;
            continue;
        }

        if c == '/' && next == Some('/') {
            i += 2;
            while i < len && chars[i] != '\n' {
                i += 1;
            }
            if i < len && chars[i] == '\n' {
                result.push('\n');
                i += 1;
            }
            continue;
        }

        if c == '/' && next == Some('*') {
            i += 2;
            while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                if chars[i] == '\n' {
                    result.push('\n');
                }
                i += 1;
            }
            if i + 1 < len {
                i += 2;
            } else {
                i = len;
            }
            continue;
        }

        result.push(c);
        i += 1;
    }

    result
}

/// Strictly strips `//` single-line and `/* */` block comments from source text,
/// preserving string literals (`''`-escaped single quotes and `\`-escaped double quotes)
/// and returning an error on unclosed comments or strings.
pub(crate) fn strip_comments_strict(
    source: &str,
    options: &StrictScanOptions,
) -> Result<String, String> {
    scan_strict_core(source, options, None)
}

/// Strictly strips comments and splits `;`-terminated statements according to `options`.
pub(crate) fn split_statements_strict(
    source: &str,
    options: &StrictSplitOptions,
) -> Result<Vec<String>, String> {
    let mut statements = Vec::new();
    let remaining_buf = scan_strict_core(
        source,
        &options.scan,
        Some((&mut statements, options.empty_statement)),
    )?;
    let remaining = remaining_buf.trim();
    if !remaining.is_empty() {
        match options.trailing_text {
            TrailingTextPolicy::SplitLines => {
                for line in remaining.lines() {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        statements.push(trimmed.to_string());
                    }
                }
            }
            TrailingTextPolicy::ErrorPrefix(prefix) => {
                return Err(format!("{prefix}: {remaining}"));
            }
        }
    }

    Ok(statements)
}

fn scan_strict_core(
    source: &str,
    options: &StrictScanOptions,
    mut split: Option<(&mut Vec<String>, EmptyStatementPolicy)>,
) -> Result<String, String> {
    if let Some(limit) = options.max_bytes {
        if source.len() > limit {
            let msg = options
                .errors
                .size_limit
                .unwrap_or("source exceeds size limit");
            return Err(msg.into());
        }
    }

    let chars: Vec<char> = source.chars().collect();
    let len = chars.len();
    let mut i = 0;
    let mut current = if split.is_none() {
        String::with_capacity(source.len())
    } else {
        String::new()
    };

    while i < len {
        let ch = chars[i];

        // Single-line comment //
        if ch == '/' && i + 1 < len && chars[i + 1] == '/' {
            i += 2;
            while i < len && chars[i] != '\n' && chars[i] != '\r' {
                i += 1;
            }
            if options.line_comment == LineCommentReplacement::Space {
                current.push(' ');
            }
            continue;
        }

        // Multi-line comment /* */
        if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
            i += 2;
            let mut closed = false;
            while i + 1 < len {
                if chars[i] == '*' && chars[i + 1] == '/' {
                    closed = true;
                    i += 2;
                    break;
                }
                i += 1;
            }
            if !closed {
                return Err(options.errors.unclosed_block_comment.into());
            }
            current.push(' ');
            continue;
        }

        // Single-quoted string literal '...' with GeneXus '' escape
        if ch == '\'' {
            current.push('\'');
            i += 1;
            let mut closed = false;
            while i < len {
                let c = chars[i];
                if c == '\'' {
                    if i + 1 < len && chars[i + 1] == '\'' {
                        current.push('\'');
                        current.push('\'');
                        i += 2;
                        continue;
                    }
                    current.push('\'');
                    closed = true;
                    i += 1;
                    break;
                }
                current.push(c);
                i += 1;
            }
            if !closed {
                return Err(options.errors.unclosed_single_quote.into());
            }
            continue;
        }

        // Double-quoted string literal "..." with backslash escape
        if ch == '"' {
            current.push('"');
            i += 1;
            let mut closed = false;
            while i < len {
                let c = chars[i];
                if c == '\\' && i + 1 < len {
                    current.push('\\');
                    current.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if c == '"' {
                    current.push('"');
                    closed = true;
                    i += 1;
                    break;
                }
                current.push(c);
                i += 1;
            }
            if !closed {
                return Err(options.errors.unclosed_double_quote.into());
            }
            continue;
        }

        if ch == ';' {
            if let Some((ref mut statements, empty_policy)) = split {
                let trimmed = current.trim();
                if trimmed.is_empty() {
                    match empty_policy {
                        EmptyStatementPolicy::Skip => {}
                        EmptyStatementPolicy::Error(msg) => return Err(msg.into()),
                    }
                } else {
                    statements.push(trimmed.to_string());
                }
                current.clear();
                i += 1;
                continue;
            }
        }

        current.push(ch);
        i += 1;
    }

    Ok(current)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lenient_strips_line_and_block_comments_preserving_newlines_and_quotes() {
        let input = "a // line\nb /* multi\nline */ c\n'/* keep \\' */' \"// keep \\\" \"";
        let out = strip_comments_lenient(input);
        assert_eq!(out, "a \nb \n c\n'/* keep \\' */' \"// keep \\\" \"");
    }

    #[test]
    fn lenient_consumes_unclosed_block_comment_without_leaking_last_char() {
        assert_eq!(strip_comments_lenient("prefix /* unclosed"), "prefix ");
        assert_eq!(strip_comments_lenient("/*"), "");
        assert_eq!(strip_comments_lenient("/*x"), "");
        assert_eq!(strip_comments_lenient("a /* line1\nline2"), "a \n");
    }

    #[test]
    fn dataview_and_design_system_strip_comments_match_on_closed_and_unclosed_comments() {
        let cases = [
            "a // comment\nb /* block */ c",
            "x /* unclosed trailing",
            "/*x",
            "/* multi\nline\nunclosed",
            "val = '/* not comment \\' */'; url = \"https://a//b\";",
        ];
        for case in cases {
            assert_eq!(
                crate::dataview::strip_comments(case),
                crate::design_system::strip_comments(case),
                "mismatch on input: {case:?}"
            );
        }
    }

    #[test]
    fn strict_strip_preserves_dataprovider_semantics_and_errors() {
        let input = "A = 1 // comment\nB = 'it''s /* not comment */' /* block */ + \"a\\\"b\"";
        let out = crate::dataprovider::strip_comments(input).unwrap();
        assert_eq!(out, "A = 1 \nB = 'it''s /* not comment */'   + \"a\\\"b\"");

        // No extra space inserted on line comments in DataProvider
        assert_eq!(
            crate::dataprovider::strip_comments("x//c\ny").unwrap(),
            "x\ny"
        );

        assert_eq!(
            crate::dataprovider::strip_comments("/* unclosed").unwrap_err(),
            "unclosed block comment in DataProvider source"
        );
        assert_eq!(
            crate::dataprovider::strip_comments("'unclosed").unwrap_err(),
            "unclosed single-quoted string literal in DataProvider source"
        );
        assert_eq!(
            crate::dataprovider::strip_comments("\"unclosed").unwrap_err(),
            "unclosed double-quoted string literal in DataProvider source"
        );
    }

    #[test]
    fn strict_split_enforces_size_limit_and_policies() {
        let oversized = "a".repeat(MAX_SOURCE_BYTES + 1);
        assert_eq!(
            crate::rules::tokenize_statements(&oversized).unwrap_err(),
            "Rules source exceeds 1 MiB"
        );

        // Exact 1 MiB boundary is allowed (if valid statements)
        let exact = format!("{};", " ".repeat(MAX_SOURCE_BYTES - 2) + "A");
        assert_eq!(exact.len(), MAX_SOURCE_BYTES);
        assert_eq!(
            crate::rules::tokenize_statements(&exact).unwrap(),
            vec!["A"]
        );

        // Rules rejects empty statements and missing trailing semicolons
        assert_eq!(
            crate::rules::tokenize_statements("Parm(&A);;").unwrap_err(),
            "empty rule statement"
        );
        assert_eq!(
            crate::rules::tokenize_statements("Parm(&A)").unwrap_err(),
            "Rule statement must terminate with a semicolon ';': Parm(&A)"
        );
        assert_eq!(
            crate::rules::tokenize_statements("/* unclosed").unwrap_err(),
            "unclosed block comment in Rules"
        );
        assert_eq!(
            crate::rules::tokenize_statements("Msg('unclosed").unwrap_err(),
            "unclosed string literal in Rules"
        );
        assert_eq!(
            crate::rules::tokenize_statements("Msg(\"unclosed\\\"").unwrap_err(),
            "unclosed string literal in Rules"
        );

        // SplitLines + Skip policy (conditions)
        let opts = StrictSplitOptions {
            scan: StrictScanOptions {
                max_bytes: Some(MAX_SOURCE_BYTES),
                line_comment: LineCommentReplacement::Space,
                errors: StrictScanErrorLabels {
                    size_limit: Some("Conditions source exceeds 1 MiB"),
                    unclosed_block_comment: "unclosed block comment in conditions",
                    unclosed_single_quote: "unclosed string literal in conditions",
                    unclosed_double_quote: "unclosed string literal in conditions",
                },
            },
            empty_statement: EmptyStatementPolicy::Skip,
            trailing_text: TrailingTextPolicy::SplitLines,
        };
        assert_eq!(
            split_statements_strict(";; A = 'x;y'; // c\nB = 2\n\nC = 3", &opts).unwrap(),
            vec!["A = 'x;y'", "B = 2", "C = 3"]
        );
        assert_eq!(
            split_statements_strict(&oversized, &opts).unwrap_err(),
            "Conditions source exceeds 1 MiB"
        );
    }
}
