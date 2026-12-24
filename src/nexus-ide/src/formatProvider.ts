import * as vscode from 'vscode';
import { GxFileSystemProvider } from './gxFileSystem';
import { Logger } from './utils/Logger';

export class GxFormatProvider
    implements
        vscode.DocumentFormattingEditProvider,
        vscode.DocumentRangeFormattingEditProvider
{
    constructor(private readonly provider: GxFileSystemProvider) {}

    private static readonly FORMAT_TIMEOUT_MS = 5000;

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

    private getEol(document: vscode.TextDocument): string {
        return document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    }
}
