import * as vscode from 'vscode';
import { GxFileSystemProvider } from './gxFileSystem';
import { GxUriParser } from './utils/GxUriParser';
import { Logger } from './utils/Logger';
import {
    formatMcpErrorMessage,
    hasMcpError,
    throwIfMcpError,
} from './utils/McpErrorFormatter';
import { unwrapMcpResponsePayload } from './utils/McpResponseEnvelope';

export class GxDiagnosticProvider {
    private diagnosticCollection: vscode.DiagnosticCollection;
    private readonly pendingRefreshes = new Map<string, Promise<void>>();

    constructor(
        private readonly fsProvider: GxFileSystemProvider
    ) {
        this.diagnosticCollection = vscode.languages.createDiagnosticCollection('genexus');
    }

    public async refreshDiagnostics(document: vscode.TextDocument): Promise<void> {
        if (document.languageId !== 'genexus') return;
        if (this.fsProvider.isWorkspaceHydrating || this.fsProvider.hasInteractiveHydration) {
            return;
        }
        if (document.getText().startsWith("// GXMCP_PLACEHOLDER:")) {
            this.clear(document);
            return;
        }

        const docKey = document.uri.toString();
        const existing = this.pendingRefreshes.get(docKey);
        if (existing) {
            return existing;
        }

        const refresh = (async () => {
            try {
                const objName = this.getObjName(document);
                const result = await this.fsProvider.analyzeObject(
                    objName,
                    'linter',
                    30000,
                );

                if (hasMcpError(result)) {
                    Logger.error(
                        `[Nexus IDE] Diagnostic error for ${objName}: ${formatMcpErrorMessage('Linter failed', result)}`,
                    );
                    return;
                }

                const payload = unwrapMcpResponsePayload(result);
                if (!Array.isArray(payload?.issues)) {
                    Logger.warn(
                        `[Nexus IDE] Malformed diagnostic response for ${objName}: missing issues array.`,
                    );
                    return;
                }

                this.setDiagnostics(document, payload.issues);
            } catch (e) {
                Logger.error(`[Nexus IDE] Diagnostic error: ${e}`);
            } finally {
                this.pendingRefreshes.delete(docKey);
            }
        })();

        this.pendingRefreshes.set(docKey, refresh);
        return refresh;
    }

    public async lintObject(objName: string, targetUri?: vscode.Uri): Promise<number> {
        const trimmedName = objName.trim();
        const result = await this.fsProvider.analyzeObject(
            trimmedName,
            'linter',
            30000,
        );

        throwIfMcpError(result, `Performance Linter failed for ${trimmedName}`);

        const payload = unwrapMcpResponsePayload(result);
        if (!Array.isArray(payload?.issues)) {
            throw new Error(
                `Performance Linter returned a malformed response for ${trimmedName}: missing issues array.`,
            );
        }

        const issues = payload.issues;
        const normalizedTarget = trimmedName.toLowerCase();
        const matchingDocs = vscode.workspace.textDocuments.filter(
            (doc) =>
                doc.languageId === 'genexus' &&
                !doc.getText().startsWith('// GXMCP_PLACEHOLDER:') &&
                this.getObjName(doc).toLowerCase() === normalizedTarget,
        );

        if (matchingDocs.length > 0) {
            for (const doc of matchingDocs) {
                this.setDiagnostics(doc, issues);
            }
        } else {
            const resolvedUri =
                targetUri ?? this.resolveFallbackUri(trimmedName, payload);
            const diagnostics = issues.map((issue) =>
                this.buildDiagnostic(issue, this.buildUnopenedRange(issue)),
            );
            this.diagnosticCollection.set(resolvedUri, diagnostics);
        }

        return issues.length;
    }

    public setDiagnostics(document: vscode.TextDocument, issues: any[]): void {
        const diagnostics: vscode.Diagnostic[] = [];
        const currentPart = this.getPartName(document.uri);

        for (const issue of issues) {
            // Re-apply the part filter logic
            if (currentPart === 'Variables') {
                if (issue.part !== 'Variables') continue;
            } else {
                if (issue.part === 'Variables') continue;
                if (issue.part !== currentPart && issue.part !== 'Logic') {
                    if (!(currentPart === 'Source' && issue.part === 'Procedure') &&
                        !(currentPart === 'Procedure' && issue.part === 'Source')) {
                        continue;
                    }
                }
            }

            const maxLine = Math.max(0, document.lineCount - 1);
            const line = Math.min(maxLine, Math.max(0, (issue.line || 1) - 1));
            let col = Math.max(0, (issue.column || 1) - 1);

            let range: vscode.Range;
            if (issue.snippet && issue.snippet.length > 0) {
                try {
                    const lineText = document.lineAt(line).text;
                    const snippetIndex = lineText.indexOf(issue.snippet);
                    if (snippetIndex >= 0) col = snippetIndex;
                } catch (e) {
                    Logger.debug(`[Nexus IDE] Diagnostic snippet-range lookup failed: ${e}`);
                }
                range = new vscode.Range(line, col, line, col + issue.snippet.length);
            } else {
                try {
                    const wordRange = document.getWordRangeAtPosition(new vscode.Position(line, col));
                    if (wordRange) {
                        range = wordRange;
                    } else {
                        range = new vscode.Range(line, col, line, col + 1);
                    }
                } catch {
                    range = new vscode.Range(line, col, line, col + 1);
                }
            }

            diagnostics.push(this.buildDiagnostic(issue, range));
        }
        this.diagnosticCollection.set(document.uri, diagnostics);
    }

    public async refreshAll(): Promise<void> {
        for (const editor of vscode.window.visibleTextEditors) {
            if (editor.document.languageId === 'genexus') {
                await this.refreshDiagnostics(editor.document);
            }
        }
    }

    public clear(document: vscode.TextDocument): void {
        this.diagnosticCollection.delete(document.uri);
    }

    public dispose(): void {
        this.diagnosticCollection.dispose();
    }

    private buildUnopenedRange(issue: any): vscode.Range {
        const line = Math.max(0, (issue.line || 1) - 1);
        const col = Math.max(0, (issue.column || 1) - 1);
        const length =
            typeof issue.snippet === 'string' && issue.snippet.length > 0
                ? issue.snippet.length
                : 1;
        return new vscode.Range(line, col, line, col + length);
    }

    private mapIssueSeverity(severity?: string): vscode.DiagnosticSeverity {
        if (severity === 'Critical' || severity === 'Error') {
            return vscode.DiagnosticSeverity.Error;
        }
        if (severity === 'Warning') {
            return vscode.DiagnosticSeverity.Warning;
        }
        return vscode.DiagnosticSeverity.Information;
    }

    private buildDiagnostic(issue: any, range: vscode.Range): vscode.Diagnostic {
        const message =
            issue.description || issue.message || 'GeneXus linter issue';
        const diagnostic = new vscode.Diagnostic(
            range,
            message,
            this.mapIssueSeverity(issue.severity),
        );
        diagnostic.code = issue.code;
        diagnostic.source = 'GeneXus LSP (Elite)';
        return diagnostic;
    }

    private resolveFallbackUri(
        objName: string,
        payload: Record<string, unknown>,
    ): vscode.Uri {
        const normalizedTarget = objName.toLowerCase();
        const payloadType =
            typeof payload.objectType === 'string' && payload.objectType.trim().length > 0
                ? payload.objectType.trim()
                : undefined;
        const indexedType =
            payloadType ??
            GxUriParser.getMirrorIndexSnapshot().find(
                (entry) => entry.name.toLowerCase() === normalizedTarget,
            )?.type;

        return GxUriParser.toEditorUri(indexedType || 'Object', objName);
    }

    private getObjName(document: vscode.TextDocument): string {
        return GxUriParser.getObjectName(document.uri);
    }

    private getPartName(uri: vscode.Uri): string {
        return this.fsProvider.getPart(uri);
    }

    public subscribeToEvents(context: vscode.ExtensionContext): void {
        context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(doc => this.refreshDiagnostics(doc)));
        context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(doc => this.refreshDiagnostics(doc)));

        // Debounced refresh for on-type diagnostics (Phase 1.1)
        let timeout: NodeJS.Timeout | undefined;
        context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e => {
            if (timeout) clearTimeout(timeout);
            timeout = setTimeout(() => this.refreshDiagnostics(e.document), 1500);
        }));

        context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(doc => this.clear(doc)));
    }
}
