import * as vscode from 'vscode';
import { GxFileSystemProvider } from './gxFileSystem';
import { Logger } from './utils/Logger';
import {
    CLOSE_PATTERNS,
    OPEN_PATTERNS,
    ScannedLine,
    createGxScannerState,
    scanGxLine,
} from './utils/GxBlockScanner';

const ELSE_REGEX = /^else\b/i;
const CASE_BRANCH_REGEX = /^(?:case|otherwise)\b/i;
const WHEN_CLAUSE_REGEX = /^when\s+(?:none|duplicate)\b/i;

export class GxFormatProvider
    implements
        vscode.DocumentFormattingEditProvider,
        vscode.DocumentRangeFormattingEditProvider,
        vscode.OnTypeFormattingEditProvider
{
    constructor(private readonly provider: GxFileSystemProvider) {}

    private static readonly FORMAT_TIMEOUT_MS = 5000;

    provideOnTypeFormattingEdits(
        document: vscode.TextDocument,
        position: vscode.Position,
        ch: string,
        options: vscode.FormattingOptions,
        token: vscode.CancellationToken,
    ): vscode.TextEdit[] {
        if (
            ch !== '\n' ||
            token?.isCancellationRequested ||
            document.lineCount === 0 ||
            position.line < 0 ||
            position.line >= document.lineCount
        ) {
            return [];
        }

        const scannerState = createGxScannerState();
        let depth = 0;
        let prevLineDepth = 0;
        let prevLineScanned: ScannedLine | undefined;
        let prevLineInBlockCommentAfter = false;

        for (let lineIndex = 0; lineIndex < position.line; lineIndex++) {
            if (token?.isCancellationRequested) {
                return [];
            }

            const lineText = document.lineAt(lineIndex).text;
            const scanned = scanGxLine(lineText, lineIndex, scannerState);
            const { lineDepth, nextDepth } = this.evaluateLineDepth(
                scanned.trimmedCode,
                depth,
            );

            if (lineIndex === position.line - 1) {
                prevLineDepth = lineDepth;
                prevLineScanned = scanned;
                prevLineInBlockCommentAfter = scannerState.inBlockComment;
            }

            depth = nextDepth;
        }

        if (token?.isCancellationRequested) {
            return [];
        }

        const edits: vscode.TextEdit[] = [];

        if (position.line > 0 && prevLineScanned !== undefined) {
            const prevLineIndex = position.line - 1;
            const prevLineText = document.lineAt(prevLineIndex).text;
            if (
                prevLineText.trim().length > 0 &&
                !this.shouldSkipLineIndentation(
                    prevLineScanned,
                    prevLineInBlockCommentAfter,
                )
            ) {
                const expectedPrevIndent = this.buildIndent(
                    prevLineDepth,
                    options,
                );
                const prevEdit = this.createLeadingWhitespaceEdit(
                    prevLineIndex,
                    prevLineText,
                    expectedPrevIndent,
                );
                if (prevEdit) {
                    edits.push(prevEdit);
                }
            }
        }

        // Skip indenting the new line if we are inside a multi-line block comment
        // or if the completed line ended inside an unclosed string literal.
        if (
            !scannerState.inBlockComment &&
            !(
                prevLineScanned &&
                this.hasUnclosedStringLiteral(prevLineScanned.nonCommentText)
            )
        ) {
            const currentLineText = document.lineAt(position.line).text;
            const currentScanned = scanGxLine(
                currentLineText,
                position.line,
                scannerState,
            );
            const isCurrentCommentOnly =
                currentLineText.trim().length > 0 &&
                this.shouldSkipLineIndentation(
                    currentScanned,
                    scannerState.inBlockComment,
                );

            if (!isCurrentCommentOnly) {
                const { lineDepth: currentLineDepth } = this.evaluateLineDepth(
                    currentScanned.trimmedCode,
                    depth,
                );
                const expectedCurrentIndent = this.buildIndent(
                    currentLineDepth,
                    options,
                );
                const currentEdit = this.createLeadingWhitespaceEdit(
                    position.line,
                    currentLineText,
                    expectedCurrentIndent,
                );
                if (currentEdit) {
                    edits.push(currentEdit);
                }
            }
        }

        return edits;
    }

    async provideDocumentFormattingEdits(
        document: vscode.TextDocument,
        options: vscode.FormattingOptions,
        token: vscode.CancellationToken,
    ): Promise<vscode.TextEdit[]> {
        if (token?.isCancellationRequested) {
            return [];
        }

        const content = document.getText();
        const formatted = await this.requestFormattedText(content, token);
        if (formatted === undefined) {
            return [];
        }

        const formattedText = this.formatLines(
            formatted.split(/\r?\n/),
            options,
            this.getEol(document),
        );
        if (formattedText === content) {
            return [];
        }

        const fullRange = new vscode.Range(
            document.positionAt(0),
            document.positionAt(content.length),
        );
        return [vscode.TextEdit.replace(fullRange, formattedText)];
    }

    async provideDocumentRangeFormattingEdits(
        document: vscode.TextDocument,
        range: vscode.Range,
        options: vscode.FormattingOptions,
        token: vscode.CancellationToken,
    ): Promise<vscode.TextEdit[]> {
        if (token?.isCancellationRequested || document.lineCount === 0) {
            return [];
        }

        let rawEndLine = range.end.line;
        if (range.end.character === 0 && range.end.line > range.start.line) {
            rawEndLine -= 1;
        }

        const startLine = Math.max(0, range.start.line);
        const endLine = Math.min(document.lineCount - 1, rawEndLine);
        if (startLine > endLine) {
            return [];
        }

        const formatted = await this.requestFormattedText(
            document.getText(),
            token,
        );
        if (formatted === undefined) {
            return [];
        }

        const formattedLines = formatted.split(/\r?\n/);
        if (formattedLines.length !== document.lineCount) {
            return [];
        }

        const formattedSlice = this.formatLines(
            formattedLines.slice(startLine, endLine + 1),
            options,
            this.getEol(document),
        );
        const targetRange = new vscode.Range(
            document.lineAt(startLine).range.start,
            document.lineAt(endLine).range.end,
        );
        if (formattedSlice === document.getText(targetRange)) {
            return [];
        }

        return [vscode.TextEdit.replace(targetRange, formattedSlice)];
    }

    private async requestFormattedText(
        content: string,
        token: vscode.CancellationToken,
    ): Promise<string | undefined> {
        if (token?.isCancellationRequested) {
            return undefined;
        }

        try {
            const result = await this.provider.formatCode(
                content,
                GxFormatProvider.FORMAT_TIMEOUT_MS,
            );
            if (token?.isCancellationRequested) {
                return undefined;
            }
            if (result && typeof result.formatted === 'string') {
                return result.formatted;
            }
        } catch (e) {
            if (token?.isCancellationRequested) {
                return undefined;
            }
            Logger.error(`[Nexus IDE] Formatting error: ${e}`);
            vscode.window.setStatusBarMessage(
                "$(warning) GeneXus formatting skipped",
                3000,
            );
        }

        return undefined;
    }

    private formatLines(
        lines: string[],
        options: vscode.FormattingOptions,
        eol: string,
    ): string {
        return lines
            .map((line) => this.applyFormattingOptions(line, options))
            .join(eol);
    }

    private applyFormattingOptions(
        line: string,
        options: vscode.FormattingOptions,
    ): string {
        if (!options?.insertSpaces) {
            return line;
        }
        const tabSize =
            typeof options.tabSize === 'number' && options.tabSize > 0
                ? Math.floor(options.tabSize)
                : 4;
        return line.replace(/^\t+/, (tabs) =>
            ' '.repeat(tabs.length * tabSize),
        );
    }

    private evaluateLineDepth(
        trimmedCode: string,
        currentDepth: number,
    ): { lineDepth: number; nextDepth: number } {
        if (trimmedCode.length === 0) {
            return { lineDepth: currentDepth, nextDepth: currentDepth };
        }

        if (
            ELSE_REGEX.test(trimmedCode) ||
            CASE_BRANCH_REGEX.test(trimmedCode) ||
            WHEN_CLAUSE_REGEX.test(trimmedCode)
        ) {
            const lineDepth = Math.max(0, currentDepth - 1);
            return { lineDepth, nextDepth: lineDepth + 1 };
        }

        for (const pattern of CLOSE_PATTERNS) {
            if (pattern.regex.test(trimmedCode)) {
                const closedDepth = Math.max(0, currentDepth - 1);
                return { lineDepth: closedDepth, nextDepth: closedDepth };
            }
        }

        for (const pattern of OPEN_PATTERNS) {
            if (pattern.regex.test(trimmedCode)) {
                return {
                    lineDepth: currentDepth,
                    nextDepth: currentDepth + 1,
                };
            }
        }

        return { lineDepth: currentDepth, nextDepth: currentDepth };
    }

    private shouldSkipLineIndentation(
        scanned: ScannedLine,
        inBlockCommentAfter: boolean,
    ): boolean {
        return (
            scanned.trimmedCode.length === 0 &&
            (scanned.startedInBlockComment ||
                scanned.sawBlockComment ||
                scanned.sawLineComment ||
                inBlockCommentAfter)
        );
    }

    private hasUnclosedStringLiteral(nonCommentText: string): boolean {
        let quote: '"' | "'" | null = null;
        let i = 0;
        while (i < nonCommentText.length) {
            const ch = nonCommentText[i];
            if (quote !== null) {
                if (ch === '\\' && i + 1 < nonCommentText.length) {
                    i += 2;
                    continue;
                }
                if (ch === quote) {
                    quote = null;
                }
                i += 1;
                continue;
            }
            if (ch === '"' || ch === "'") {
                quote = ch;
            }
            i += 1;
        }
        return quote !== null;
    }

    private buildIndent(
        depth: number,
        options: vscode.FormattingOptions,
    ): string {
        if (depth <= 0) {
            return '';
        }
        if (options?.insertSpaces) {
            const tabSize =
                typeof options.tabSize === 'number' && options.tabSize > 0
                    ? Math.floor(options.tabSize)
                    : 4;
            return ' '.repeat(depth * tabSize);
        }
        return '\t'.repeat(depth);
    }

    private createLeadingWhitespaceEdit(
        lineIndex: number,
        lineText: string,
        expectedIndent: string,
    ): vscode.TextEdit | undefined {
        const leadingMatch = lineText.match(/^[ \t]*/);
        const currentIndent = leadingMatch ? leadingMatch[0] : '';
        if (currentIndent === expectedIndent) {
            return undefined;
        }
        return vscode.TextEdit.replace(
            new vscode.Range(
                new vscode.Position(lineIndex, 0),
                new vscode.Position(lineIndex, currentIndent.length),
            ),
            expectedIndent,
        );
    }

    private getEol(document: vscode.TextDocument): string {
        return document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    }
}
