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
import { hasMcpFailureFlag } from './utils/McpResponseStatus';

export const GX_BUILD_DIAGNOSTIC_COLLECTION_NAME = 'genexus-build';

export interface BuildErrorDetail {
    code?: string;
    raw?: string;
    rewritten?: string;
    phase?: string;
    gxObject?: string;
    category?: string;
}

export interface BuildDiagnosticUpdateSummary {
    errorCount: number;
    warningCount: number;
}

const RX_DIAGNOSTIC_CODE =
    /\b((?:spc|gen|src|qry|CS|MSB|NU|gtm|mtd|pmm|rgz|rgo)\d+)\b/i;
const RX_ENV_ERROR =
    /\b(CS2001|CS0006|MSB3245|MSB3027|MSB3021|MSB4018|MSB4062|NU\d{3,4}|gtm\d+|mtd\d+|pmm\d+|rgz\d+|rgo\d+)\b/i;
const RX_SPEC_ERROR = /\b(?:error\s+)?(spc|gen|src|qry)\d+\b/i;
const RX_TEMP_MSBUILD_LOC = /GxBuild_[A-Za-z0-9]+\.msbuild\(\d+,\d+\)/gi;
const RX_BRACKET_OBJ_LINE = /\[([^,\]]+?),\s*line\s+(\d+)\]/i;
const RX_BRACKET_LINE = /\[(?:[^,\]]+,\s*)?line\s+(\d+)\]/i;
const RX_MSBUILD_LINE_COL = /\((\d+)(?:,(\d+))?\)/;
const RX_WORD_LINE = /\bline\s+(\d+)\b/i;
const RX_GX_OBJECT_TAG = /\[gx-object=([^\s\]]+)/i;
const RX_QUOTED_OBJECT_HINT =
    /(?:in\s+object|object|on|in)\s+['"]([A-Za-z_][A-Za-z0-9_.]*)['"]/i;
const RX_FILE_LOCATION_NAME =
    /(?:^|[\s\\/])([A-Za-z_][A-Za-z0-9_.-]*?)\.(?:gx|cs)\(\d+(?:,\d+)?\)/i;

function unwrapBuildStatusPayload(rawPayload: unknown): Record<string, unknown> | undefined {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
        return undefined;
    }
    const obj = rawPayload as Record<string, unknown>;
    if (obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)) {
        return obj.result as Record<string, unknown>;
    }
    return obj;
}

function readStringField(
    obj: Record<string, unknown>,
    ...keys: string[]
): string | undefined {
    for (const key of keys) {
        const value = obj[key];
        if (typeof value === 'string' && value.trim().length > 0) {
            return value.trim();
        }
    }
    return undefined;
}

function readArrayField(
    obj: Record<string, unknown>,
    ...keys: string[]
): unknown[] {
    for (const key of keys) {
        const value = obj[key];
        if (Array.isArray(value)) {
            return value;
        }
    }
    return [];
}

function extractDiagnosticCode(text: string): string | undefined {
    const match = RX_DIAGNOSTIC_CODE.exec(text);
    return match ? match[1] : undefined;
}

function classifyBuildErrorCategory(text: string): string {
    if (!text) return 'code';
    if (RX_ENV_ERROR.test(text)) return 'environment';
    if (RX_SPEC_ERROR.test(text)) return 'spec';
    return 'code';
}

function extractLineAndColumn(text: string): { line: number; column: number } {
    const bracketMatch = RX_BRACKET_LINE.exec(text);
    if (bracketMatch) {
        return { line: Math.max(1, Number(bracketMatch[1]) || 1), column: 1 };
    }

    const sanitized = text.replace(RX_TEMP_MSBUILD_LOC, '');
    const msbuildMatch = RX_MSBUILD_LINE_COL.exec(sanitized);
    if (msbuildMatch) {
        return {
            line: Math.max(1, Number(msbuildMatch[1]) || 1),
            column: Math.max(1, Number(msbuildMatch[2]) || 1),
        };
    }

    const wordLineMatch = RX_WORD_LINE.exec(sanitized);
    if (wordLineMatch) {
        return { line: Math.max(1, Number(wordLineMatch[1]) || 1), column: 1 };
    }

    return { line: 1, column: 1 };
}

function extractObjectNameFromLine(text: string): string | undefined {
    const tagMatch = RX_GX_OBJECT_TAG.exec(text);
    if (tagMatch) {
        return tagMatch[1].trim();
    }

    const bracketMatch = RX_BRACKET_OBJ_LINE.exec(text);
    if (bracketMatch) {
        const candidate = bracketMatch[1].trim();
        if (candidate.length > 0 && !/^line\s+\d+$/i.test(candidate)) {
            return candidate;
        }
    }

    const quotedMatch = RX_QUOTED_OBJECT_HINT.exec(text);
    if (quotedMatch) {
        return quotedMatch[1].trim();
    }

    const fileMatch = RX_FILE_LOCATION_NAME.exec(text);
    if (fileMatch) {
        const bare = fileMatch[1].trim();
        if (!/^GxBuild_/i.test(bare)) {
            return bare.replace(/\.(?:Source|Rules|Events|Variables|Structure|Layout|Indexes)$/i, '')
                .replace(/\.(?:prc|trn|wp|sdp|dp|sdt|tab|dom|dso)$/i, '');
        }
    }

    return undefined;
}

function cleanBuildMessage(text: string): string {
    const trimmed = text.trim();
    const stripped = trimmed
        .replace(/^\[gx-object=[^\]]+\]\s*:\s*/i, '')
        .replace(/^(?:[A-Za-z]:)?[^:\r\n]+?(?:\(\d+(?:,\d+)?\))?\s*:\s*(?=(?:error|warning)\b)/i, '')
        .replace(/^(?:error|warning)\s*(?:[A-Za-z]{2,4}\d+)?\s*:\s*/i, '')
        .trim();
    return stripped.length > 0 ? stripped : trimmed;
}

function isFailedBuildStatus(payload: Record<string, unknown>): boolean {
    const status = readStringField(payload, 'Status', 'status')?.toLowerCase() ?? '';
    if (status === 'reorgrequired') {
        return false;
    }
    if (hasMcpFailureFlag(payload)) {
        return true;
    }
    return (
        status === 'failed' ||
        status === 'failure' ||
        status === 'error' ||
        status === 'aborted' ||
        status === 'timeout' ||
        status === 'stalled'
    );
}

export class GxBuildDiagnosticProvider implements vscode.Disposable {
    private readonly diagnosticCollection: vscode.DiagnosticCollection;

    constructor() {
        this.diagnosticCollection = vscode.languages.createDiagnosticCollection(
            GX_BUILD_DIAGNOSTIC_COLLECTION_NAME,
        );
    }

    public clear(): void {
        this.diagnosticCollection.clear();
    }

    public publishFallbackError(
        message: string,
        category = 'environment',
        code?: string,
    ): void {
        const uri = this.getWorkspaceFallbackUri();
        const diagnostic = new vscode.Diagnostic(
            new vscode.Range(0, 0, 0, 1),
            message.trim() || 'GeneXus build failed.',
            vscode.DiagnosticSeverity.Error,
        );
        if (code) {
            diagnostic.code = code;
        }
        diagnostic.source = `GeneXus Build (${category})`;
        this.diagnosticCollection.set(uri, [diagnostic]);
    }

    public updateFromBuildStatus(
        rawPayload: unknown,
        fallbackTarget?: string,
    ): BuildDiagnosticUpdateSummary {
        this.diagnosticCollection.clear();

        const payload = unwrapBuildStatusPayload(rawPayload);
        if (!payload) {
            return { errorCount: 0, warningCount: 0 };
        }

        const grouped = new Map<string, { uri: vscode.Uri; diagnostics: vscode.Diagnostic[] }>();
        const addDiagnostic = (uri: vscode.Uri, diagnostic: vscode.Diagnostic): void => {
            const key = uri.toString();
            let bucket = grouped.get(key);
            if (!bucket) {
                bucket = { uri, diagnostics: [] };
                grouped.set(key, bucket);
            }
            bucket.diagnostics.push(diagnostic);
        };

        const payloadTarget =
            readStringField(payload, 'Target', 'target') ??
            readStringField(payload, 'CurrentObject', 'currentObject') ??
            fallbackTarget;

        const rawDetailed = readArrayField(
            payload,
            'ErrorsDetailed',
            'errorsDetailed',
            'errorsDetailedHead',
        );
        const rawErrors = readArrayField(payload, 'Errors', 'errors');
        const rawWarnings = readArrayField(payload, 'Warnings', 'warnings');

        let errorCount = 0;
        let warningCount = 0;

        const errorDetails: BuildErrorDetail[] = [];
        if (rawDetailed.length > 0) {
            for (const entry of rawDetailed) {
                if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                    errorDetails.push(entry as BuildErrorDetail);
                }
            }
        } else if (rawErrors.length > 0) {
            for (const entry of rawErrors) {
                if (typeof entry === 'string' && entry.trim().length > 0) {
                    errorDetails.push({ raw: entry.trim() });
                }
            }
        }

        for (const detail of errorDetails) {
            const rawText = (detail.raw ?? detail.rewritten ?? '').trim();
            const displayText = (detail.rewritten ?? detail.raw ?? '').trim();
            if (!rawText && !displayText) {
                continue;
            }

            const code =
                (typeof detail.code === 'string' && detail.code.trim().length > 0
                    ? detail.code.trim()
                    : undefined) ??
                extractDiagnosticCode(rawText) ??
                extractDiagnosticCode(displayText);

            const category =
                (typeof detail.category === 'string' && detail.category.trim().length > 0
                    ? detail.category.trim()
                    : undefined) ?? classifyBuildErrorCategory(rawText || displayText);

            const { line, column } = extractLineAndColumn(rawText || displayText);
            const lineIdx = Math.max(0, line - 1);
            const colIdx = Math.max(0, column - 1);

            const explicitObject =
                (typeof detail.gxObject === 'string' && detail.gxObject.trim().length > 0
                    ? detail.gxObject.trim()
                    : undefined) ??
                extractObjectNameFromLine(displayText) ??
                extractObjectNameFromLine(rawText);

            const targetObject =
                explicitObject ??
                (category !== 'environment' ? payloadTarget : undefined);

            const uri = this.resolveObjectUri(targetObject);
            const diagnostic = new vscode.Diagnostic(
                new vscode.Range(lineIdx, colIdx, lineIdx, colIdx + 1),
                cleanBuildMessage(displayText || rawText),
                vscode.DiagnosticSeverity.Error,
            );
            if (code) {
                diagnostic.code = code;
            }
            diagnostic.source = `GeneXus Build (${category})`;

            addDiagnostic(uri, diagnostic);
            errorCount += 1;
        }

        for (const entry of rawWarnings) {
            if (typeof entry !== 'string' || entry.trim().length === 0) {
                continue;
            }
            const text = entry.trim();
            const code = extractDiagnosticCode(text);
            const { line, column } = extractLineAndColumn(text);
            const lineIdx = Math.max(0, line - 1);
            const colIdx = Math.max(0, column - 1);

            const targetObject = extractObjectNameFromLine(text) ?? payloadTarget;
            const uri = this.resolveObjectUri(targetObject);

            const diagnostic = new vscode.Diagnostic(
                new vscode.Range(lineIdx, colIdx, lineIdx, colIdx + 1),
                cleanBuildMessage(text),
                vscode.DiagnosticSeverity.Warning,
            );
            if (code) {
                diagnostic.code = code;
            }
            diagnostic.source = 'GeneXus Build';

            addDiagnostic(uri, diagnostic);
            warningCount += 1;
        }

        if (errorCount === 0 && isFailedBuildStatus(payload)) {
            const topError =
                readStringField(payload, 'Error', 'error', 'Message', 'message', 'summary') ??
                formatMcpErrorMessage('GeneXus build failed', payload);
            const code = extractDiagnosticCode(topError);
            const category = classifyBuildErrorCategory(topError);
            const uri = this.resolveObjectUri(
                category !== 'environment' ? payloadTarget : undefined,
            );
            const diagnostic = new vscode.Diagnostic(
                new vscode.Range(0, 0, 0, 1),
                cleanBuildMessage(topError),
                vscode.DiagnosticSeverity.Error,
            );
            if (code) {
                diagnostic.code = code;
            }
            diagnostic.source = `GeneXus Build (${category})`;
            addDiagnostic(uri, diagnostic);
            errorCount += 1;
        }

        for (const { uri, diagnostics } of grouped.values()) {
            this.diagnosticCollection.set(uri, diagnostics);
        }

        return { errorCount, warningCount };
    }

    public resolveObjectUri(gxObject?: string): vscode.Uri {
        const trimmed = gxObject?.trim();
        if (!trimmed) {
            return this.getWorkspaceFallbackUri();
        }

        let objectType: string | undefined;
        let objectName = trimmed;

        const colonIndex = trimmed.indexOf(':');
        if (colonIndex > 0 && colonIndex < trimmed.length - 1) {
            objectType = trimmed.slice(0, colonIndex).trim();
            objectName = trimmed.slice(colonIndex + 1).trim();
        }

        const normalizedName = objectName.toLowerCase();
        if (!objectType) {
            const mirrorEntry = GxUriParser.getMirrorIndexSnapshot().find(
                (entry) => entry.name.toLowerCase() === normalizedName,
            );
            if (mirrorEntry) {
                objectType = mirrorEntry.type;
                objectName = mirrorEntry.name;
            }
        }

        if (!objectType) {
            for (const doc of vscode.workspace.textDocuments) {
                if (doc.languageId !== 'genexus') {
                    continue;
                }
                const info = GxUriParser.parse(doc.uri);
                if (info && info.name.toLowerCase() === normalizedName) {
                    objectType = info.type;
                    objectName = info.name;
                    break;
                }
            }
        }

        return GxUriParser.toEditorUri(objectType || 'Object', objectName);
    }

    public getWorkspaceFallbackUri(): vscode.Uri {
        const folder = vscode.workspace.workspaceFolders?.[0];
        if (folder) {
            return folder.uri;
        }
        return vscode.Uri.parse('gxkb18:/Build/Environment.gx');
    }

    public dispose(): void {
        this.diagnosticCollection.dispose();
    }
}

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
