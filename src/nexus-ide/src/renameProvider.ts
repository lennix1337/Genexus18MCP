import * as vscode from 'vscode';
import { GxUriParser } from './utils/GxUriParser';
import { GxFileSystemProvider } from './gxFileSystem';
import { GxShadowService, HydrationResult } from './gxShadowService';
import { formatMcpErrorMessage, hasMcpError, throwIfMcpError } from './utils/McpErrorFormatter';
import { unwrapMcpResponsePayload } from './utils/McpResponseEnvelope';
import { isVariableToken, stripVariablePrefix } from './utils/GxVariableToken';
import { createGxScannerState, scanGxLine } from './utils/GxBlockScanner';
import {
    findSubroutineAtPosition,
    getSubroutineIndex,
} from './utils/GxSubroutineIndex';
import {
    GX_LANGUAGE_KEYWORDS as NON_RENAMEABLE_KEYWORDS,
    IDENTIFIER_REGEX,
    isIdentStart,
} from './utils/GxLexicalHelpers';
import { nativeFunctions } from './gxNativeFunctions';
import { validateSubroutineName } from './utils/GxExtractRefactor';

const NATIVE_FUNCTION_NAMES = new Set<string>(
    nativeFunctions.map((fn) => fn.name.toLowerCase()),
);

export const APPLY_RENAME_CONFIRM_LABEL = 'Apply Rename';
const MAX_PREVIEW_OBJECTS = 20;
const MAX_PREVIEW_LOCATIONS = 25;
const MAX_PREVIEW_UNKNOWN_OBJECTS = 10;

export type RenameTargetKind = 'variable' | 'subroutine' | 'symbol';

export type RenameTargetResolution =
    | {
        readonly ok: true;
        readonly kind: RenameTargetKind;
        readonly name: string;
        readonly range: vscode.Range;
        readonly isVariable: boolean;
    }
    | {
        readonly ok: false;
        readonly reason: string;
    };

export interface KbObjectCandidate {
    readonly name: string;
    readonly type: string;
    readonly description?: string;
    readonly path?: string;
}

export type KbRefactorAction = 'RenameVariable' | 'RenameAttribute' | 'RenameObject';

export interface KbRenamePlan {
    readonly action: KbRefactorAction;
    readonly targetKind: string;
    readonly oldName: string;
    readonly newName: string;
    readonly objectName?: string;
    readonly objectType?: string;
}

export interface RenamePreviewReference {
    readonly object: string;
    readonly part?: string;
    readonly source?: string;
    readonly line?: number;
    readonly column?: number;
    readonly location?: string;
}

export interface RenamePreviewSummary {
    readonly action: KbRefactorAction;
    readonly targetKind: string;
    readonly oldName: string;
    readonly newName: string;
    readonly affectedObjects: readonly string[];
    readonly knownLocations: readonly RenamePreviewReference[];
    readonly unknownLocationObjects: readonly string[];
    readonly totalReferences: number;
}

export function normalizeSubroutineNewName(rawNewName: string): string | undefined {
    let trimmed = rawNewName.trim();
    if (
        trimmed.length >= 2 &&
        ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
            (trimmed.startsWith('"') && trimmed.endsWith('"')))
    ) {
        trimmed = trimmed.slice(1, -1).trim();
    }
    if (trimmed.length === 0) {
        return undefined;
    }
    return trimmed;
}

function formatSubroutineReplacement(
    document: vscode.TextDocument,
    range: vscode.Range,
    newName: string,
): string {
    const lineText = document.lineAt(range.start.line).text;
    const quote = lineText[range.start.character - 1];
    if ((quote === "'" || quote === '"') && lineText[range.end.character] === quote) {
        return newName;
    }

    if (!IDENTIFIER_REGEX.test(newName)) {
        return `'${newName}'`;
    }

    return newName;
}

export function buildSubroutineRenameEdit(
    document: vscode.TextDocument,
    oldName: string,
    newName: string,
    token?: vscode.CancellationToken,
): vscode.WorkspaceEdit | undefined {
    const index = getSubroutineIndex(document, token);
    if (!index) {
        return undefined;
    }

    const normalizedOld = oldName.toLowerCase();
    const declarations = index.declarationsByName.get(normalizedOld) ?? [];
    const calls = index.callsByName.get(normalizedOld) ?? [];

    interface Occurrence {
        readonly range: vscode.Range;
        readonly isDeclaration: boolean;
    }

    const occurrences: Occurrence[] = [
        ...declarations.map((decl) => ({ range: decl.selectionRange, isDeclaration: true })),
        ...calls.map((call) => ({ range: call.range, isDeclaration: false })),
    ];

    occurrences.sort((a, b) => {
        const lineDiff = a.range.start.line - b.range.start.line;
        if (lineDiff !== 0) {
            return lineDiff;
        }
        return a.range.start.character - b.range.start.character;
    });

    if (occurrences.length === 0) {
        return undefined;
    }

    const edit = new vscode.WorkspaceEdit();
    for (const occ of occurrences) {
        const replacement = formatSubroutineReplacement(document, occ.range, newName);
        edit.replace(document.uri, occ.range, replacement, {
            needsConfirmation: true,
            label: `Rename subroutine '${oldName}' to '${newName}'`,
            description: occ.isDeclaration ? 'Sub declaration' : 'Do call',
        });
    }

    return edit;
}

export function extractExactKbMatches(
    queryResult: unknown,
    symbolName: string,
): KbObjectCandidate[] {
    if (!queryResult || hasMcpError(queryResult)) {
        return [];
    }

    const rawObj = queryResult as Record<string, unknown>;
    const rawResults = Array.isArray(rawObj.results)
        ? rawObj.results
        : unwrapMcpResponsePayload(queryResult)?.results;

    if (!Array.isArray(rawResults)) {
        return [];
    }

    const targetLower = symbolName.toLowerCase();
    const matches: KbObjectCandidate[] = [];

    for (const item of rawResults) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const entry = item as Record<string, unknown>;
        const name = typeof entry.name === 'string' ? entry.name.trim() : '';
        const type = typeof entry.type === 'string' ? entry.type.trim() : '';
        if (!name || !type || name.toLowerCase() !== targetLower) {
            continue;
        }

        matches.push({
            name,
            type,
            description: typeof entry.description === 'string' && entry.description.trim().length > 0
                ? entry.description.trim()
                : undefined,
            path: typeof entry.path === 'string' && entry.path.trim().length > 0
                ? entry.path.trim()
                : undefined,
        });
    }

    return matches;
}

export function extractRenamePreview(
    rawResponse: unknown,
    plan: KbRenamePlan,
): RenamePreviewSummary {
    const payload =
        unwrapMcpResponsePayload(rawResponse) ??
        (rawResponse && typeof rawResponse === 'object' && !Array.isArray(rawResponse)
            ? (rawResponse as Record<string, unknown>)
            : undefined);
    const preview =
        payload?.preview && typeof payload.preview === 'object' && !Array.isArray(payload.preview)
            ? (payload.preview as Record<string, unknown>)
            : payload;

    if (plan.action === 'RenameVariable') {
        const previewObjName =
            typeof preview?.objectName === 'string' && preview.objectName.trim().length > 0
                ? preview.objectName.trim()
                : plan.objectName;
        const affectedObjects = previewObjName ? [previewObjName] : [];
        return {
            action: plan.action,
            targetKind: 'Variable',
            oldName: plan.oldName,
            newName: plan.newName,
            affectedObjects,
            knownLocations: [],
            unknownLocationObjects: [],
            totalReferences: affectedObjects.length,
        };
    }

    const rawRefs = Array.isArray(preview?.references) ? preview.references : [];
    const affectedSet = new Set<string>();
    const affectedObjects: string[] = [];
    const knownLocations: RenamePreviewReference[] = [];
    const unknownSet = new Set<string>();
    const unknownLocationObjects: string[] = [];

    for (const rawRef of rawRefs) {
        if (!rawRef || typeof rawRef !== 'object') {
            continue;
        }
        const ref = rawRef as Record<string, unknown>;
        const obj = typeof ref.object === 'string' ? ref.object.trim() : '';
        if (!obj) {
            continue;
        }

        const objKey = obj.toLowerCase();
        if (!affectedSet.has(objKey)) {
            affectedSet.add(objKey);
            affectedObjects.push(obj);
        }

        const part = typeof ref.part === 'string' ? ref.part : undefined;
        const source = typeof ref.source === 'string' ? ref.source : undefined;
        const location = typeof ref.location === 'string' ? ref.location : undefined;
        const line = typeof ref.line === 'number' ? ref.line : undefined;
        const column = typeof ref.column === 'number' ? ref.column : undefined;

        if (line !== undefined || location === 'known') {
            knownLocations.push({
                object: obj,
                part,
                source,
                line,
                column,
                location: location ?? 'known',
            });
        } else if (location === 'unknown' || source === 'sdk') {
            if (!unknownSet.has(objKey)) {
                unknownSet.add(objKey);
                unknownLocationObjects.push(obj);
            }
        }
    }

    const previewType =
        typeof preview?.type === 'string' && preview.type.trim().length > 0
            ? preview.type.trim()
            : undefined;
    const targetKind =
        plan.action === 'RenameAttribute'
            ? 'Attribute'
            : (previewType ?? plan.objectType ?? plan.targetKind);
    const totalReferences =
        typeof preview?.referenceCount === 'number' ? preview.referenceCount : rawRefs.length;

    return {
        action: plan.action,
        targetKind,
        oldName: plan.oldName,
        newName: plan.newName,
        affectedObjects,
        knownLocations,
        unknownLocationObjects,
        totalReferences,
    };
}

export function formatRenamePreviewMessage(
    summary: RenamePreviewSummary,
): { readonly message: string; readonly detail: string } {
    const message = `Rename ${summary.targetKind} '${summary.oldName}' to '${summary.newName}'?`;
    const lines: string[] = [
        `Target: ${summary.targetKind} (${summary.oldName} -> ${summary.newName})`,
        `Affected objects (${summary.affectedObjects.length}):`,
    ];

    if (summary.affectedObjects.length === 0) {
        lines.push('  (none detected in index)');
    } else {
        const shownObjects = summary.affectedObjects.slice(0, MAX_PREVIEW_OBJECTS);
        for (const obj of shownObjects) {
            lines.push(`  - ${obj}`);
        }
        if (summary.affectedObjects.length > MAX_PREVIEW_OBJECTS) {
            lines.push(`  ... and ${summary.affectedObjects.length - MAX_PREVIEW_OBJECTS} more`);
        }
    }

    if (summary.knownLocations.length > 0) {
        lines.push('');
        lines.push(`Known locations (${summary.knownLocations.length}):`);
        const shownLocations = summary.knownLocations.slice(0, MAX_PREVIEW_LOCATIONS);
        for (const loc of shownLocations) {
            const partSuffix = loc.part ? ` (${loc.part})` : '';
            const lineLabel = loc.line !== undefined ? `line ${loc.line}` : 'line ?';
            const colLabel = loc.column !== undefined ? `, col ${loc.column}` : '';
            lines.push(`  - ${loc.object}${partSuffix}: ${lineLabel}${colLabel}`);
        }
        if (summary.knownLocations.length > MAX_PREVIEW_LOCATIONS) {
            lines.push(`  ... and ${summary.knownLocations.length - MAX_PREVIEW_LOCATIONS} more`);
        }
    }

    if (summary.unknownLocationObjects.length > 0) {
        const shownUnknown = summary.unknownLocationObjects.slice(0, MAX_PREVIEW_UNKNOWN_OBJECTS);
        const overflow =
            summary.unknownLocationObjects.length > MAX_PREVIEW_UNKNOWN_OBJECTS
                ? `, ... (+${summary.unknownLocationObjects.length - MAX_PREVIEW_UNKNOWN_OBJECTS} more)`
                : '';
        lines.push('');
        lines.push(
            `Warning: ${summary.unknownLocationObjects.length} SDK caller(s) reported unknown line locations (${shownUnknown.join(', ')}${overflow}). All caller parts will still be scanned and patched atomically.`,
        );
    }

    return {
        message,
        detail: lines.join('\n'),
    };
}

export function resolveRenameTarget(
    document: vscode.TextDocument,
    position: vscode.Position,
): RenameTargetResolution {
    if (position.line < 0 || position.line >= document.lineCount) {
        return { ok: false, reason: 'No renameable GeneXus variable, subroutine, attribute, or object at cursor.' };
    }

    // Check for local subroutine declaration (`Sub ...`) or call (`Do ...`) first,
    // since subroutine names are frequently quoted (`Sub 'CalcTotal'`, `Do "CalcTotal"`).
    const subIndex = getSubroutineIndex(document);
    if (subIndex) {
        const subMatch = findSubroutineAtPosition(subIndex, position);
        if (subMatch) {
            return {
                ok: true,
                kind: 'subroutine',
                name: subMatch.name,
                range: subMatch.range,
                isVariable: false,
            };
        }
    }

    const state = createGxScannerState();
    let codeText = '';
    for (let line = 0; line <= position.line; line++) {
        codeText = scanGxLine(document.lineAt(line).text, line, state).codeText;
    }

    const col = position.character;
    let wordRange = document.getWordRangeAtPosition(position);

    // Handle cursor positioned directly on '&' before a variable name (e.g., `|&Total`).
    if (
        !wordRange &&
        col < codeText.length &&
        codeText[col] === '&' &&
        col + 1 < codeText.length &&
        isIdentStart(codeText[col + 1])
    ) {
        wordRange = document.getWordRangeAtPosition(position.translate(0, 1));
    }

    if (!wordRange) {
        return { ok: false, reason: 'No renameable GeneXus variable, subroutine, attribute, or object at cursor.' };
    }

    const rawWord = document.getText(wordRange);
    if (!rawWord) {
        return { ok: false, reason: 'No renameable GeneXus variable, subroutine, attribute, or object at cursor.' };
    }

    // Ensure the matched token is actual code (not inside a comment or string literal).
    const codeSlice = codeText.slice(
        wordRange.start.character,
        wordRange.end.character,
    );
    if (codeSlice !== rawWord) {
        return { ok: false, reason: 'Cannot rename inside a comment or string literal.' };
    }

    const isVariable = isVariableToken(document, wordRange, rawWord);
    const name = stripVariablePrefix(rawWord);

    if (!IDENTIFIER_REGEX.test(name)) {
        return { ok: false, reason: `Cannot rename '${rawWord}': not a valid GeneXus identifier.` };
    }

    if (isVariable) {
        // Ensure the leading '&' itself is also in code (not inside a comment/string).
        const ampIndex = rawWord.startsWith('&')
            ? wordRange.start.character
            : wordRange.start.character - 1;
        if (ampIndex < 0 || codeText[ampIndex] !== '&') {
            return { ok: false, reason: 'Cannot rename inside a comment or string literal.' };
        }
        const range = rawWord.startsWith('&')
            ? new vscode.Range(wordRange.start.translate(0, 1), wordRange.end)
            : wordRange;
        return { ok: true, kind: 'variable', name, range, isVariable: true };
    }

    // Reject dot-qualified member accesses (e.g., `&var.Member`).
    if (
        wordRange.start.character > 0 &&
        codeText[wordRange.start.character - 1] === '.'
    ) {
        return { ok: false, reason: `Cannot rename member access '${name}'.` };
    }

    const lower = name.toLowerCase();
    if (NON_RENAMEABLE_KEYWORDS.has(lower)) {
        return { ok: false, reason: `Cannot rename GeneXus keyword '${name}'.` };
    }

    if (NATIVE_FUNCTION_NAMES.has(lower)) {
        return { ok: false, reason: `Cannot rename built-in GeneXus function '${name}'.` };
    }

    return { ok: true, kind: 'symbol', name, range: wordRange, isVariable: false };
}

export class GxRenameProvider implements vscode.RenameProvider {
    constructor(
        private readonly provider: GxFileSystemProvider,
        private readonly shadowService?: GxShadowService,
    ) {}

    prepareRename(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken,
    ): { range: vscode.Range; placeholder: string } {
        if (token?.isCancellationRequested) {
            throw new Error('Rename cancelled.');
        }

        const target = resolveRenameTarget(document, position);
        if (!target.ok) {
            throw new Error(target.reason);
        }

        return {
            range: target.range,
            placeholder: target.name,
        };
    }

    async provideRenameEdits(
        document: vscode.TextDocument,
        position: vscode.Position,
        newName: string,
        token: vscode.CancellationToken,
    ): Promise<vscode.WorkspaceEdit | undefined> {
        if (token?.isCancellationRequested) {
            return undefined;
        }

        const target = resolveRenameTarget(document, position);
        if (!target.ok) {
            return undefined;
        }

        // Local subroutine rename: strictly scoped to the active document via native
        // WorkspaceEdit with confirmation metadata so VS Code shows Refactor Preview.
        if (target.kind === 'subroutine') {
            const normalizedSubName = normalizeSubroutineNewName(newName);
            if (!normalizedSubName) {
                vscode.window.showErrorMessage('Rename failed: subroutine name cannot be empty.');
                return undefined;
            }
            if (normalizedSubName === target.name) {
                return undefined;
            }
            const index = getSubroutineIndex(document, token);
            if (!index) {
                return undefined;
            }
            const existingNames = new Set(index.declarationsByName.keys());
            existingNames.delete(target.name.toLowerCase());
            const nameError = validateSubroutineName(normalizedSubName, existingNames);
            if (nameError) {
                void vscode.window.showErrorMessage(nameError);
                return undefined;
            }
            return buildSubroutineRenameEdit(document, target.name, normalizedSubName, token);
        }

        const oldName = target.name;
        const objName = this.getObjName(document);
        const isVariable = target.kind === 'variable';
        const normalizedNewName = isVariable ? stripVariablePrefix(newName).trim() : newName.trim();

        if (!normalizedNewName || normalizedNewName === oldName) {
            return undefined;
        }

        if (document.isDirty) {
            const choice = await vscode.window.showWarningMessage(
                `'${document.fileName.split(/[\\/]/).pop()}' has unsaved changes. The rename runs against the saved Knowledge Base, so it would miss unsaved edits. Save and rename?`,
                { modal: true },
                'Save and Rename',
            );
            if (choice !== 'Save and Rename') {
                return undefined; // user cancelled — no rename issued
            }
            const saved = await document.save();
            if (!saved) {
                vscode.window.showErrorMessage('Nexus IDE: could not save the document; rename aborted.');
                return undefined;
            }
        }

        if (token?.isCancellationRequested) {
            return undefined;
        }

        try {
            const plan = await this.resolveKbRenamePlan(
                oldName,
                normalizedNewName,
                objName,
                isVariable,
                token,
            );
            if (!plan || token?.isCancellationRequested) {
                return undefined;
            }

            const baseRefactorArgs = this.buildRefactorArgs(plan);

            const dryRunResult = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Previewing rename of ${plan.targetKind} ${oldName}...`,
                    cancellable: false,
                },
                async () => {
                    const result = await this.provider.refactor(
                        { ...baseRefactorArgs, dryRun: true },
                        300000,
                    );
                    throwIfMcpError(result, 'Rename preview failed');
                    return result;
                },
            );

            if (token?.isCancellationRequested) {
                return undefined;
            }

            const previewSummary = extractRenamePreview(dryRunResult, plan);
            const { message, detail } = formatRenamePreviewMessage(previewSummary);
            const confirmation = await vscode.window.showInformationMessage(
                message,
                { modal: true, detail },
                APPLY_RENAME_CONFIRM_LABEL,
            );
            if (confirmation !== APPLY_RENAME_CONFIRM_LABEL || token?.isCancellationRequested) {
                return undefined;
            }

            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Renaming ${plan.targetKind} ${oldName}...`,
                    cancellable: false,
                },
                async () => {
                    const result = await this.provider.refactor(
                        { ...baseRefactorArgs, dryRun: false },
                        300000,
                    );

                    throwIfMcpError(result, 'Rename failed');

                    if (result && result.message) {
                        vscode.window.showInformationMessage(result.message);
                    }
                },
            );

            // Since the worker modifies the actual GeneXus object,
            // the safest way to show changes in the IDE is to tell the user that the object was saved.
            // VS Code expects a WorkspaceEdit to be returned to update the current editor live, but we
            // don't have a full multi-part editor sync yet. Instead, re-hydrate the affected open
            // editor(s) from the KB (same mechanism SyncManager uses) so the content is fresh, then
            // return an empty edit so VS Code doesn't attempt a naive local text replace.
            await this.refreshAffectedEditors(objName, plan.action === 'RenameVariable');

            if (plan.action === 'RenameAttribute') {
                const reorg = await vscode.window.showWarningMessage(
                    `Attribute renamed. Would you like to check for database impact (Run Reorg)?`,
                    'Yes',
                    'No',
                );
                if (reorg === 'Yes') {
                    vscode.commands.executeCommand('nexus-ide.runReorg');
                }
            } else if (plan.action === 'RenameVariable') {
                vscode.window.showInformationMessage(
                    `Variable renamed successfully. Please reload all parts to see changes.`,
                );
            }

            // Trigger a refresh of diagnostics and references
            vscode.commands.executeCommand('nexus-ide.refreshDiagnostics');

            // return empty edit to avoid VS Code trying to do a local simple text replace which might be out of sync
            return new vscode.WorkspaceEdit();
        } catch (e: any) {
            vscode.window.showErrorMessage(formatMcpErrorMessage('Rename failed:', e));
            return undefined;
        }
    }

    private async resolveKbRenamePlan(
        oldName: string,
        newName: string,
        objName: string,
        isVariable: boolean,
        token: vscode.CancellationToken,
    ): Promise<KbRenamePlan | undefined> {
        if (isVariable) {
            return {
                action: 'RenameVariable',
                targetKind: 'Variable',
                oldName,
                newName,
                objectName: objName,
            };
        }

        const queryResult = await this.provider.queryObjects(oldName, 20, 15000, { exactMatch: true });
        if (token?.isCancellationRequested) {
            return undefined;
        }
        throwIfMcpError(queryResult, 'Could not look up the rename target');
        const payload = unwrapMcpResponsePayload(queryResult);
        if (!Array.isArray(payload?.results) || payload.hasMore === true
            || (payload._meta as { partial?: boolean } | undefined)?.partial === true) {
            throw new Error('The Knowledge Base returned incomplete results for the rename target.');
        }
        const exactMatches = extractExactKbMatches(payload, oldName);
        const types = new Set(exactMatches.map(({ type }) => type.toLowerCase()));
        if (types.size !== exactMatches.length) {
            throw new Error(`Multiple Knowledge Base objects share the name and type of '${oldName}'. Rename it from GeneXus instead.`);
        }

        if (exactMatches.length === 0) {
            return {
                action: 'RenameAttribute',
                targetKind: 'Attribute',
                oldName,
                newName,
            };
        }

        let chosen: KbObjectCandidate;
        if (exactMatches.length === 1) {
            chosen = exactMatches[0];
        } else {
            const pickItems = exactMatches.map((candidate) => ({
                label: candidate.type,
                description: candidate.name,
                detail: candidate.description ?? candidate.path,
                candidate,
            }));
            const picked = await vscode.window.showQuickPick(pickItems, {
                placeHolder: `Multiple Knowledge Base symbols match '${oldName}'. Select which one to rename:`,
                ignoreFocusOut: true,
            });
            if (!picked || token?.isCancellationRequested) {
                return undefined;
            }
            chosen = picked.candidate;
        }

        if (chosen.type.toLowerCase() === 'attribute') {
            return {
                action: 'RenameAttribute',
                targetKind: 'Attribute',
                oldName,
                newName,
            };
        }

        return {
            action: 'RenameObject',
            targetKind: chosen.type,
            oldName,
            newName,
            objectType: chosen.type,
        };
    }

    private buildRefactorArgs(plan: KbRenamePlan): {
        action: KbRefactorAction;
        target: string;
        newName: string;
        objectName?: string;
        type?: string;
    } {
        if (plan.action === 'RenameVariable') {
            return {
                action: 'RenameVariable',
                objectName: plan.objectName,
                target: plan.oldName,
                newName: plan.newName,
            };
        }
        if (plan.action === 'RenameObject') {
            return {
                action: 'RenameObject',
                target: plan.oldName,
                newName: plan.newName,
                ...(plan.objectType ? { type: plan.objectType } : {}),
            };
        }
        return {
            action: 'RenameAttribute',
            target: plan.oldName,
            newName: plan.newName,
        };
    }

    private getObjName(document: vscode.TextDocument): string {
        return GxUriParser.getObjectName(document.uri);
    }

    /**
     * Re-hydrates the open editor(s) affected by a successful rename so the user sees the
     * change, instead of a silently stale editor. Variable renames only touch the current
     * object; attribute/object renames can touch any open object, so we refresh every open
     * GeneXus document. Mirrors SyncManager.handleUpdateNotification's dirty-doc guard.
     */
    private async refreshAffectedEditors(objectName: string, isVariable: boolean): Promise<void> {
        const docs = vscode.workspace.textDocuments.filter((doc) => {
            if (!GxUriParser.isGeneXusUri(doc.uri)) return false;
            if (!isVariable) return true;
            return GxUriParser.getObjectName(doc.uri).toLowerCase() === objectName.toLowerCase();
        });

        let refreshErrorMessage: string | undefined;
        for (const doc of docs) {
            if (doc.isDirty) {
                vscode.window.showWarningMessage(
                    `Nexus IDE: skipped refreshing '${doc.uri.fsPath}' after rename — it has unsaved changes. Reload it manually to see the change.`,
                );
                continue;
            }

            let refreshed = true;
            if (doc.uri.scheme === 'file' && this.shadowService) {
                const result: HydrationResult | boolean =
                    await this.shadowService.hydrateOpenedFile(doc.uri, this.provider);
                if (typeof result === 'boolean') {
                    refreshed = result;
                    if (!refreshed && !refreshErrorMessage) {
                        refreshErrorMessage = `Failed to refresh '${doc.uri.fsPath}' after rename.`;
                    }
                } else {
                    refreshed = result.status === 'hydrated';
                    if (!refreshed && !refreshErrorMessage) {
                        refreshErrorMessage =
                            result.errorMessage || `Failed to refresh '${doc.uri.fsPath}' after rename.`;
                    }
                }
            }

            if (refreshed) {
                this.provider.fireFileChange(doc.uri);
            }
        }

        if (refreshErrorMessage) {
            vscode.window.showErrorMessage(refreshErrorMessage);
        }
    }
}
