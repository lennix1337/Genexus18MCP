import * as vscode from 'vscode';
import { isValidExtractSelection } from './utils/GxExtractRefactor';

/**
 * Diagnostic codes emitted by GxDiagnosticProvider (via genexus_analyze mode=linter,
 * see src/GxMcp.Worker/Services/LinterService.cs) that have a clearly safe, mechanical
 * fix wireable from this extension alone.
 *
 * Note: the linter has no "undeclared/unknown variable" rule (its codes are GX001-GX013,
 * GX020-GX022 - commit-in-loop, N+1, direct table access, blocking/dynamic call, missing
 * when-none/when-duplicate/parm, unused subroutine, gxButton event mismatch, missing gx-
 * prefix, out: parm disabled). So the previous "Create Variable" quick-fix on any `&word`
 * had no diagnostic to key off - it was pure blanket behavior, which this plan removes.
 * The one code with an obvious, safe, mechanical fix is GX008 (unused variable): delete
 * its declaration line. Every other code needs either a restructure the linter can't
 * safely automate, or a resolver call this provider doesn't have access to (it's
 * constructed with no service - see managers/ProviderManager.ts) - left as follow-up.
 */
const UNUSED_VARIABLE_CODE = 'GX008';
const UNUSED_VARIABLE_MESSAGE = /^Variable '(&\w+)' is never used\.$/;
const AUTO_FIX_COMMAND = 'nexus-ide.autoFix';
const EXTRACT_SUBROUTINE_COMMAND = 'nexus-ide.extractSubroutine';
const EXTRACT_PROCEDURE_COMMAND = 'nexus-ide.extractProcedure';

export class GxCodeActionProvider implements vscode.CodeActionProvider {
    public static readonly kind = vscode.CodeActionKind.QuickFix;
    public static readonly providedCodeActionKinds = [
        vscode.CodeActionKind.QuickFix,
        vscode.CodeActionKind.RefactorExtract,
    ];

    constructor(private readonly getPart?: (uri: vscode.Uri) => string) {}

    public async provideCodeActions(
        document: vscode.TextDocument,
        range: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        _token: vscode.CancellationToken
    ): Promise<vscode.CodeAction[]> {
        const actions: vscode.CodeAction[] = [];

        const wantsQuickFix =
            !context.only || context.only.intersects(vscode.CodeActionKind.QuickFix);
        const wantsRefactorExtract =
            !context.only || context.only.intersects(vscode.CodeActionKind.RefactorExtract);

        if (wantsQuickFix) {
            for (const diagnostic of context.diagnostics) {
                if (!diagnostic.range.intersection(range) && !diagnostic.range.contains(range)) {
                    continue;
                }

                const action = this.buildActionFor(document, diagnostic);
                if (action) actions.push(action);
            }
        }

        const isSelectionOrExplicitRefactor =
            range instanceof vscode.Selection ||
            (context.only !== undefined && wantsRefactorExtract);

        if (
            wantsRefactorExtract &&
            isSelectionOrExplicitRefactor &&
            isValidExtractSelection(document, range, this.getPart)
        ) {
            actions.push(
                this.buildExtractSubroutineAction(document, range),
                this.buildExtractProcedureAction(document, range),
            );
        }

        return actions;
    }

    private buildExtractSubroutineAction(
        document: vscode.TextDocument,
        range: vscode.Range,
    ): vscode.CodeAction {
        const title = 'Extract to Subroutine';
        const action = new vscode.CodeAction(title, vscode.CodeActionKind.RefactorExtract);
        action.command = {
            command: EXTRACT_SUBROUTINE_COMMAND,
            title,
            arguments: [document.uri, range],
        };
        return action;
    }

    private buildExtractProcedureAction(
        document: vscode.TextDocument,
        range: vscode.Range,
    ): vscode.CodeAction {
        const title = 'Extract to Procedure...';
        const action = new vscode.CodeAction(title, vscode.CodeActionKind.RefactorExtract);
        action.command = {
            command: EXTRACT_PROCEDURE_COMMAND,
            title,
            arguments: [document.uri, range],
        };
        return action;
    }

    private buildActionFor(document: vscode.TextDocument, diagnostic: vscode.Diagnostic): vscode.CodeAction | undefined {
        // Key off the stable code; fall back to message match per the plan's STOP-condition
        // guidance in case a caller constructs a Diagnostic without setting `code`.
        const codeValue = this.extractDiagnosticCode(diagnostic);
        const isUnusedVariable =
            codeValue === UNUSED_VARIABLE_CODE ||
            UNUSED_VARIABLE_MESSAGE.test(diagnostic.message);
        if (isUnusedVariable) {
            const varName = this.extractVariableName(document, diagnostic);
            if (!varName) return undefined;

            const action = new vscode.CodeAction(`Remove unused variable ${varName}`, GxCodeActionProvider.kind);
            action.diagnostics = [diagnostic];
            action.isPreferred = true;

            const line = diagnostic.range.start.line;
            const edit = new vscode.WorkspaceEdit();
            edit.delete(document.uri, document.lineAt(line).rangeIncludingLineBreak);
            action.edit = edit;

            return action;
        }

        if (
            diagnostic.severity !== vscode.DiagnosticSeverity.Error &&
            diagnostic.severity !== vscode.DiagnosticSeverity.Warning
        ) {
            return undefined;
        }

        const title = codeValue ? `Fix with AI (${codeValue})` : 'Fix with AI';
        const aiAction = new vscode.CodeAction(title, GxCodeActionProvider.kind);
        aiAction.diagnostics = [diagnostic];
        aiAction.isPreferred = false;
        aiAction.command = {
            command: AUTO_FIX_COMMAND,
            title,
            arguments: [document.uri, diagnostic],
        };

        return aiAction;
    }

    private extractDiagnosticCode(diagnostic: vscode.Diagnostic): string {
        const raw = diagnostic.code;
        if (raw === undefined || raw === null) return '';
        if (typeof raw === 'object' && 'value' in raw) {
            return String(raw.value ?? '');
        }
        return String(raw);
    }

    private extractVariableName(document: vscode.TextDocument, diagnostic: vscode.Diagnostic): string | undefined {
        const fromRange = document.getText(diagnostic.range);
        if (fromRange.startsWith('&')) return fromRange;

        const match = UNUSED_VARIABLE_MESSAGE.exec(diagnostic.message);
        return match ? match[1] : undefined;
    }
}
