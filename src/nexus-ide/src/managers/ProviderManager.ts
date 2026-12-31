import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxShadowService } from "../gxShadowService";
import { GxDocumentSymbolProvider } from "../symbolProvider";
import { GxDefinitionProvider } from "../definitionProvider";
import { GxTypeDefinitionProvider } from "../typeDefinitionProvider";
import { GxHoverProvider } from "../hoverProvider";
import { GxCompletionItemProvider } from "../completionProvider";
import { GxInlineCompletionItemProvider } from "../inlineCompletionProvider";
import { GxSignatureHelpProvider } from "../signatureHelpProvider";
import { GxCodeActionProvider } from "../codeActionProvider";
import { GxRenameProvider } from "../renameProvider";
import { GxFormatProvider } from "../formatProvider";
import { GxWorkspaceSymbolProvider } from "../workspaceSymbolProvider";
import { GxCodeLensProvider } from "../codeLensProvider";
import { GxReferenceProvider } from "../referenceProvider";
import { GxCallHierarchyProvider } from "../callHierarchyProvider";
import { GxInlayHintsProvider } from "../inlayHintsProvider";
import { GxFoldingRangeProvider } from "../foldingRangeProvider";
import { GxDocumentHighlightProvider } from "../documentHighlightProvider";
import { GxSelectionRangeProvider } from "../selectionRangeProvider";
import {
  GX_SEMANTIC_TOKENS_LEGEND,
  GxSemanticTokensProvider,
} from "../semanticTokensProvider";
import { NavigationErrorNotifier } from "../utils/NavigationErrorNotifier";
import {
  AUTO_FIX_PREVIEW_SCHEME,
  AiAutoFixPreviewProvider,
} from "../aiAutoFixService";
import { GxBuildDiagnosticProvider } from "../diagnosticProvider";
import { GX_TASK_TYPE, GxTaskProvider } from "../gxTaskProvider";

export class ProviderManager {
  public historyProvider: any;
  public autoFixPreviewProvider: AiAutoFixPreviewProvider;
  public referenceProvider: GxReferenceProvider;
  public codeLensProvider: GxCodeLensProvider;
  public callHierarchyProvider: GxCallHierarchyProvider;
  public inlayHintsProvider: GxInlayHintsProvider;
  public semanticTokensProvider: GxSemanticTokensProvider;
  public typeDefinitionProvider: GxTypeDefinitionProvider;
  public hoverProvider: GxHoverProvider;
  public completionProvider: GxCompletionItemProvider;
  public buildDiagnosticProvider: GxBuildDiagnosticProvider;
  public taskProvider: GxTaskProvider;
  private readonly ownsBuildDiagnosticProvider: boolean;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly provider: GxFileSystemProvider,
    private readonly shadowService?: GxShadowService,
    private readonly navigationErrorNotifier: NavigationErrorNotifier = new NavigationErrorNotifier(),
    buildDiagnosticProvider?: GxBuildDiagnosticProvider,
  ) {
    this.autoFixPreviewProvider = new AiAutoFixPreviewProvider();
    this.referenceProvider = new GxReferenceProvider(
      this.provider,
      this.navigationErrorNotifier,
    );
    this.codeLensProvider = new GxCodeLensProvider(this.provider);
    this.callHierarchyProvider = new GxCallHierarchyProvider(
      this.provider,
      undefined,
      this.navigationErrorNotifier,
    );
    this.inlayHintsProvider = new GxInlayHintsProvider(this.provider);
    this.semanticTokensProvider = new GxSemanticTokensProvider(this.provider);
    this.typeDefinitionProvider = new GxTypeDefinitionProvider(this.provider);
    this.hoverProvider = new GxHoverProvider(this.provider);
    this.completionProvider = new GxCompletionItemProvider(
      this.provider,
      (uri) => this.provider.getPart(uri),
    );
    this.ownsBuildDiagnosticProvider = !buildDiagnosticProvider;
    this.buildDiagnosticProvider =
      buildDiagnosticProvider ?? new GxBuildDiagnosticProvider();
    this.taskProvider = new GxTaskProvider(
      this.provider,
      this.buildDiagnosticProvider,
    );
  }

  register() {
    const formatProvider = new GxFormatProvider(this.provider);
    this.context.subscriptions.push(
      vscode.languages.registerDocumentSymbolProvider(
        "genexus",
        new GxDocumentSymbolProvider(),
      ),
      vscode.languages.registerDefinitionProvider(
        "genexus",
        new GxDefinitionProvider(this.provider),
      ),
      vscode.languages.registerTypeDefinitionProvider(
        "genexus",
        this.typeDefinitionProvider,
      ),
      vscode.languages.registerHoverProvider(
        "genexus",
        this.hoverProvider,
      ),
      this.hoverProvider,
      vscode.languages.registerCompletionItemProvider(
        "genexus",
        this.completionProvider,
        ".",
        "&",
        ":",
      ),
      this.completionProvider,
      vscode.languages.registerInlineCompletionItemProvider(
        "genexus",
        new GxInlineCompletionItemProvider(this.provider),
      ),
      vscode.languages.registerSignatureHelpProvider(
        "genexus",
        new GxSignatureHelpProvider(this.provider),
        "(",
        ",",
      ),
      vscode.languages.registerCodeActionsProvider(
        "genexus",
        new GxCodeActionProvider((uri) => this.provider.getPart(uri)),
        {
          providedCodeActionKinds: GxCodeActionProvider.providedCodeActionKinds,
        },
      ),
      vscode.languages.registerRenameProvider(
        "genexus",
        new GxRenameProvider(this.provider, this.shadowService),
      ),
      vscode.languages.registerDocumentFormattingEditProvider(
        "genexus",
        formatProvider,
      ),
      vscode.languages.registerDocumentRangeFormattingEditProvider(
        "genexus",
        formatProvider,
      ),
      vscode.languages.registerOnTypeFormattingEditProvider(
        "genexus",
        formatProvider,
        "\n",
      ),
      vscode.languages.registerWorkspaceSymbolProvider(
        new GxWorkspaceSymbolProvider(this.provider),
      ),
      vscode.languages.registerCodeLensProvider(
        "genexus",
        this.codeLensProvider,
      ),
      this.codeLensProvider,
      vscode.languages.registerReferenceProvider(
        "genexus",
        this.referenceProvider,
      ),
      vscode.languages.registerCallHierarchyProvider(
        "genexus",
        this.callHierarchyProvider,
      ),
      vscode.languages.registerInlayHintsProvider(
        "genexus",
        this.inlayHintsProvider,
      ),
      this.inlayHintsProvider,
      vscode.languages.registerFoldingRangeProvider(
        "genexus",
        new GxFoldingRangeProvider(),
      ),
      vscode.languages.registerDocumentHighlightProvider(
        "genexus",
        new GxDocumentHighlightProvider(),
      ),
      vscode.languages.registerSelectionRangeProvider(
        "genexus",
        new GxSelectionRangeProvider(),
      ),
      vscode.languages.registerDocumentSemanticTokensProvider(
        "genexus",
        this.semanticTokensProvider,
        GX_SEMANTIC_TOKENS_LEGEND,
      ),
      vscode.languages.registerDocumentRangeSemanticTokensProvider(
        "genexus",
        this.semanticTokensProvider,
        GX_SEMANTIC_TOKENS_LEGEND,
      ),
      this.semanticTokensProvider,
    );

    this.registerHistoryProvider();
    this.context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(
        AUTO_FIX_PREVIEW_SCHEME,
        this.autoFixPreviewProvider,
      ),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (doc.uri.scheme === AUTO_FIX_PREVIEW_SCHEME) {
          this.autoFixPreviewProvider.delete(doc.uri);
        }
      }),
      vscode.tasks.registerTaskProvider(GX_TASK_TYPE, this.taskProvider),
    );
    if (this.ownsBuildDiagnosticProvider) {
      this.context.subscriptions.push(this.buildDiagnosticProvider);
    }
  }

  private registerHistoryProvider() {
    this.historyProvider = new (class
      implements vscode.TextDocumentContentProvider
    {
      private _data = new Map<string, string>();
      private _onDidChange = new vscode.EventEmitter<vscode.Uri>();
      readonly onDidChange = this._onDidChange.event;
      provideTextDocumentContent(uri: vscode.Uri): string {
        return this._data.get(uri.toString()) || "";
      }
      update(uri: vscode.Uri, content: string) {
        this._data.set(uri.toString(), content);
        this._onDidChange.fire(uri);
      }
      clear(uriPrefix: string) {
        for (const key of this._data.keys()) {
          if (key.includes(uriPrefix)) this._data.delete(key);
        }
      }
    })();
    this.context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(
        "gx-history",
        this.historyProvider,
      ),
    );
  }
}
