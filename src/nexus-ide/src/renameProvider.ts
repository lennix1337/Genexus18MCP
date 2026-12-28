import * as vscode from 'vscode';
import { GxUriParser } from './utils/GxUriParser';
import { GxFileSystemProvider } from './gxFileSystem';
import { GxShadowService } from './gxShadowService';
import { formatMcpErrorMessage, throwIfMcpError } from './utils/McpErrorFormatter';
import { isVariableToken, stripVariablePrefix } from './utils/GxVariableToken';
import { createGxScannerState, scanGxLine } from './utils/GxBlockScanner';
import { nativeFunctions } from './gxNativeFunctions';

const IDENTIFIER_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

// Union of NON_ATTRIBUTE_KEYWORDS (documentHighlightProvider.ts) and GX_KEYWORDS (semanticTokensProvider.ts).
const NON_RENAMEABLE_KEYWORDS = new Set<string>([
    'event', 'endevent',
    'for', 'each', 'endfor',
    'where', 'when', 'defined', 'by', 'unique', 'order',
    'if', 'elseif', 'else', 'endif',
    'do', 'case', 'otherwise', 'endcase',
    'while', 'enddo', 'endwhile',
    'sub', 'endsub',
    'new', 'duplicate', 'endnew',
    'delete', 'commit', 'rollback',
    'call', 'udp', 'return', 'exit',
    'print', 'using',
    'in', 'out', 'inout', 'parm',
    'and', 'or', 'not', 'like',
    'default', 'none', 'null', 'empty', 'true', 'false', 'unknown',
    'numeric', 'character', 'varchar', 'longvarchar', 'date', 'datetime',
    'boolean', 'guid', 'image', 'blob', 'audio', 'video', 'collection',
    'error', 'msg', 'noaccept', 'ref', 'prompt', 'hidden', 'color',
    'add', 'subtract', 'serial',
    'header', 'footer', 'eject', 'noskip', 'skip', 'lineno',
    'pl', 'mb', 'mt', 'to', 'step', 'blocking',
]);

const NATIVE_FUNCTION_NAMES = new Set<string>(
    nativeFunctions.map((fn) => fn.name.toLowerCase()),
);

function isIdentStart(ch: string): boolean {
    const code = ch.charCodeAt(0);
    return (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 95
    );
}

export type RenameTargetResolution =
    | {
        readonly ok: true;
        readonly name: string;
        readonly range: vscode.Range;
        readonly isVariable: boolean;
    }
    | {
        readonly ok: false;
        readonly reason: string;
    };

export function resolveRenameTarget(
    document: vscode.TextDocument,
    position: vscode.Position,
): RenameTargetResolution {
    if (position.line < 0 || position.line >= document.lineCount) {
        return { ok: false, reason: 'No renameable GeneXus variable or attribute at cursor.' };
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
        return { ok: false, reason: 'No renameable GeneXus variable or attribute at cursor.' };
    }

    const rawWord = document.getText(wordRange);
    if (!rawWord) {
        return { ok: false, reason: 'No renameable GeneXus variable or attribute at cursor.' };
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
        return { ok: true, name, range, isVariable: true };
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

    return { ok: true, name, range: wordRange, isVariable: false };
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
        token: vscode.CancellationToken
    ): Promise<vscode.WorkspaceEdit | undefined> {
        if (token?.isCancellationRequested) {
            return undefined;
        }

        const target = resolveRenameTarget(document, position);
        if (!target.ok) {
            return undefined;
        }

        const oldName = target.name;
        const objName = this.getObjName(document);
        const isVariable = target.isVariable;
        const normalizedNewName = isVariable ? stripVariablePrefix(newName) : newName;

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

        try {
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `Renaming ${isVariable ? 'Variable' : 'Attribute'} ${oldName}...`,
                cancellable: false
            }, async () => {
                const result = await this.provider.refactor(
                    isVariable
                        ? {
                            action: 'RenameVariable',
                            objectName: objName,
                            target: oldName,
                            newName: normalizedNewName,
                        }
                        : {
                            action: 'RenameAttribute',
                            target: oldName,
                            newName: normalizedNewName,
                        },
                    300000,
                );

                throwIfMcpError(result, 'Rename failed');

                if (result && result.message) {
                    vscode.window.showInformationMessage(result.message);
                }
            });

            // Since the worker modifies the actual GeneXus object,
            // the safest way to show changes in the IDE is to tell the user that the object was saved.
            // VS Code expects a WorkspaceEdit to be returned to update the current editor live, but we
            // don't have a full multi-part editor sync yet. Instead, re-hydrate the affected open
            // editor(s) from the KB (same mechanism SyncManager uses) so the content is fresh, then
            // return an empty edit so VS Code doesn't attempt a naive local text replace.
            await this.refreshAffectedEditors(objName, isVariable);

            if (!isVariable) {
                const reorg = await vscode.window.showWarningMessage(
                    `Attribute renamed. Would you like to check for database impact (Run Reorg)?`, 
                    'Yes', 'No'
                );
                if (reorg === 'Yes') {
                    vscode.commands.executeCommand('nexus-ide.runReorg');
                }
            } else {
                vscode.window.showInformationMessage(`Variable renamed successfully. Please reload all parts to see changes.`);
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

    private getObjName(document: vscode.TextDocument): string {
        return GxUriParser.getObjectName(document.uri);
    }

    /**
     * Re-hydrates the open editor(s) affected by a successful rename so the user sees the
     * change, instead of a silently stale editor. Variable renames only touch the current
     * object; attribute renames can touch any open object, so we refresh every open
     * GeneXus document. Mirrors SyncManager.handleUpdateNotification's dirty-doc guard.
     */
    private async refreshAffectedEditors(objectName: string, isVariable: boolean): Promise<void> {
        const docs = vscode.workspace.textDocuments.filter((doc) => {
            if (!GxUriParser.isGeneXusUri(doc.uri)) return false;
            if (!isVariable) return true;
            return GxUriParser.getObjectName(doc.uri).toLowerCase() === objectName.toLowerCase();
        });

        for (const doc of docs) {
            if (doc.isDirty) {
                vscode.window.showWarningMessage(
                    `Nexus IDE: skipped refreshing '${doc.uri.fsPath}' after rename — it has unsaved changes. Reload it manually to see the change.`,
                );
                continue;
            }

            if (doc.uri.scheme === 'file' && this.shadowService) {
                await this.shadowService.hydrateOpenedFile(doc.uri, this.provider);
            }

            this.provider.fireFileChange(doc.uri);
        }
    }
}
