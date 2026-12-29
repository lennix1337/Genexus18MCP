import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import {
  COMMAND_SHOW_OUTPUT,
  CONTEXT_ACTIVE_PART,
  DEFAULT_STATUS_BAR_TIMEOUT,
} from "../constants";
import { GxUriParser } from "../utils/GxUriParser";
import { ActiveGxContext } from "./LanguageStatusManager";

export type ContextChangeListener = (activeContext: ActiveGxContext | undefined) => void;

export class ContextManager {
  private statusBarItem: vscode.StatusBarItem;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly provider: GxFileSystemProvider,
    private contextChangeListener?: ContextChangeListener,
  ) {
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBarItem.command = COMMAND_SHOW_OUTPUT;
    this.statusBarItem.tooltip = "Click to open GeneXus Nexus IDE output log";
    this.context.subscriptions.push(this.statusBarItem);
  }

  setContextChangeListener(listener: ContextChangeListener | undefined): void {
    this.contextChangeListener = listener;
  }

  register() {
    this.context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.updateActiveContext(editor?.document.uri);
      })
    );

    // Initial update
    this.updateActiveContext(vscode.window.activeTextEditor?.document.uri);
  }

  updateActiveContext(uri?: vscode.Uri) {
    if (uri && GxUriParser.isGeneXusUri(uri)) {
      const part = this.provider.getPart(uri);
      const objName = GxUriParser.getObjectName(uri);

      vscode.commands.executeCommand("setContext", CONTEXT_ACTIVE_PART, part);

      this.statusBarItem.text = `$(file-code) GX: ${objName} > ${part}`;
      this.statusBarItem.tooltip = `GeneXus ${objName} (${part}) — Click to open output log`;
      this.statusBarItem.command = COMMAND_SHOW_OUTPUT;
      this.statusBarItem.show();
      this.contextChangeListener?.({ objectName: objName, part, uri });
    } else {
      vscode.commands.executeCommand("setContext", CONTEXT_ACTIVE_PART, null);
      this.statusBarItem.hide();
      this.contextChangeListener?.(undefined);
    }
  }

  setStatusBarMessage(message: string, timeout: number = DEFAULT_STATUS_BAR_TIMEOUT) {
    vscode.window.setStatusBarMessage(message, timeout);
  }
}
