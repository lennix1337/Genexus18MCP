import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { COMMAND_RESTART_BACKEND, COMMAND_SHOW_OUTPUT } from "../constants";
import { GxFileSystemProvider } from "../gxFileSystem";
import { GxShadowService, HydrationResult } from "../gxShadowService";
import { GxUriParser } from "../utils/GxUriParser";
import { Logger } from "../utils/Logger";
import { HydrationStatusReporter } from "./LanguageStatusManager";

const PLACEHOLDER_PREFIX = "// GXMCP_PLACEHOLDER:";

export interface HydrateMirrorDocumentOptions {
  force?: boolean;
  allowRevertDirty?: boolean;
}

export interface HydrationControllerDependencies {
  provider: Pick<
    GxFileSystemProvider,
    "beginInteractiveHydration" | "endInteractiveHydration" | "fireFileChange"
  >;
  shadowService: Pick<
    GxShadowService,
    "getHydrationState" | "isPlaceholder" | "hydrateOpenedFile"
  >;
  languageStatusManager?: HydrationStatusReporter;
  recoverBackend?: (reason: string) => Promise<boolean>;
  scheduleDiagnosticRefresh?: (uri: vscode.Uri) => void;
  readFileText?: (fsPath: string) => string;
  withProgress?: typeof vscode.window.withProgress;
  showErrorMessage?: typeof vscode.window.showErrorMessage;
  executeCommand?: typeof vscode.commands.executeCommand;
  openTextDocument?: typeof vscode.workspace.openTextDocument;
  getActiveTextEditor?: () => vscode.TextEditor | undefined;
  getTextDocuments?: () => readonly vscode.TextDocument[];
}

function containsReplacementCharacter(text: string): boolean {
  return text.includes("\uFFFD");
}

function formatDocumentLabel(uri: vscode.Uri, result?: HydrationResult): string {
  if (result?.objectName) {
    const part = result.part && result.part !== "Source" ? ` (${result.part})` : "";
    return `${result.objectName}${part}`;
  }
  const parsed = GxUriParser.parse(uri);
  if (parsed?.name) {
    const part = parsed.part && parsed.part !== "Source" ? ` (${parsed.part})` : "";
    return `${parsed.name}${part}`;
  }
  return path.basename(uri.fsPath);
}

export class HydrationController {
  private readonly pendingMirrorHydrations = new Map<string, Promise<boolean>>();
  private readonly notifiedFailureUris = new Set<string>();

  constructor(private readonly deps: HydrationControllerDependencies) {}

  public clearFailureNotification(uri: vscode.Uri): void {
    this.notifiedFailureUris.delete(uri.toString());
    this.deps.languageStatusManager?.clearHydrationStatus(uri);
  }

  public async retryHydration(targetUri?: vscode.Uri): Promise<boolean> {
    const getActiveEditor =
      this.deps.getActiveTextEditor ?? (() => vscode.window.activeTextEditor);
    const getDocs =
      this.deps.getTextDocuments ?? (() => vscode.workspace.textDocuments);
    const openDoc =
      this.deps.openTextDocument ?? ((uri: vscode.Uri) => vscode.workspace.openTextDocument(uri));

    const uri = targetUri ?? getActiveEditor()?.document.uri ?? GxUriParser.getActiveGxUri();
    if (!uri || uri.scheme !== "file" || !GxUriParser.isGeneXusUri(uri)) {
      return false;
    }

    this.notifiedFailureUris.delete(uri.toString());

    let doc = getDocs().find((candidate) => candidate.uri.toString() === uri.toString());
    if (!doc) {
      try {
        doc = await openDoc(uri);
      } catch (error) {
        Logger.error(`[Nexus IDE] Failed to open mirror file for retry (${uri.fsPath}): ${error}`);
        return false;
      }
    }

    return this.hydrateMirrorDocument(doc, {
      force: true,
      allowRevertDirty: true,
    });
  }

  public async hydrateMirrorDocument(
    doc: vscode.TextDocument,
    options: HydrateMirrorDocumentOptions = {},
  ): Promise<boolean> {
    const hydrateKey = doc.uri.toString();
    const existingHydration = this.pendingMirrorHydrations.get(hydrateKey);
    if (existingHydration) {
      return existingHydration;
    }

    let pendingNotification:
      | { uri: vscode.Uri; message: string; backendUnreachable: boolean }
      | undefined;

    const runHydration = async (): Promise<boolean> => {
      if (!GxUriParser.isGeneXusUri(doc.uri) || doc.uri.scheme !== "file") {
        return false;
      }

      const force = Boolean(options.force);
      const currentState = this.deps.shadowService.getHydrationState(doc.uri.fsPath);

      if (!force && currentState === "failed" && this.notifiedFailureUris.has(hydrateKey)) {
        return false;
      }

      const docText = doc.getText();
      const shouldHydrate =
        force ||
        currentState === "unhydrated" ||
        currentState === "failed" ||
        docText.startsWith(PLACEHOLDER_PREFIX) ||
        this.deps.shadowService.isPlaceholder(doc.uri.fsPath) ||
        containsReplacementCharacter(docText);

      if (!shouldHydrate) {
        return false;
      }

      if (force) {
        this.notifiedFailureUris.delete(hydrateKey);
      }

      const initialLabel = formatDocumentLabel(doc.uri);
      Logger.info(`[Nexus IDE] Hydrating mirror file: ${doc.uri.fsPath}`);

      const withProgress =
        this.deps.withProgress ?? vscode.window.withProgress.bind(vscode.window);

      this.deps.provider.beginInteractiveHydration();
      this.deps.languageStatusManager?.reportHydrationStarted(initialLabel, doc.uri);

      let result: HydrationResult;
      try {
        result = await withProgress(
          {
            location: vscode.ProgressLocation.Window,
            title: `Loading ${initialLabel} from GeneXus KB...`,
          },
          async () => {
            let attempt = await this.deps.shadowService.hydrateOpenedFile(
              doc.uri,
              this.deps.provider as GxFileSystemProvider,
              docText,
            );

            if (
              attempt.status === "failed" &&
              attempt.isBackendUnreachable &&
              this.deps.recoverBackend
            ) {
              try {
                const recovered = await this.deps.recoverBackend("file hydration");
                if (recovered) {
                  attempt = await this.deps.shadowService.hydrateOpenedFile(
                    doc.uri,
                    this.deps.provider as GxFileSystemProvider,
                    docText,
                  );
                }
              } catch (recoveryError) {
                Logger.error(
                  `[Nexus IDE] Backend recovery failed for ${doc.uri.fsPath}: ${recoveryError}`,
                );
              }
            }

            return attempt;
          },
        );
      } finally {
        this.deps.provider.endInteractiveHydration();
      }

      const displayLabel = formatDocumentLabel(doc.uri, result);

      if (result.status !== "hydrated") {
        const errorMessage =
          result.errorMessage || `Failed to load ${displayLabel} from GeneXus KB.`;
        Logger.error(`[Nexus IDE] Hydration failed for ${doc.uri.fsPath}: ${errorMessage}`);
        this.deps.languageStatusManager?.reportHydrationFailed(
          displayLabel,
          errorMessage,
          doc.uri,
        );
        pendingNotification = {
          uri: doc.uri,
          message: errorMessage,
          backendUnreachable: Boolean(result.isBackendUnreachable),
        };
        return false;
      }

      this.notifiedFailureUris.delete(hydrateKey);
      this.deps.languageStatusManager?.reportHydrationCompleted(doc.uri);

      if (doc.isDirty && !options.allowRevertDirty) {
        const conflictMessage = `Loaded ${displayLabel} from GeneXus KB, but the editor has unsaved changes. Click Retry to reload the KB source into the editor.`;
        Logger.warn(`[Nexus IDE] Dirty-buffer conflict after hydrating ${doc.uri.fsPath}`);
        pendingNotification = {
          uri: doc.uri,
          message: conflictMessage,
          backendUnreachable: false,
        };
        return false;
      }

      const readFileText =
        this.deps.readFileText ?? ((fsPath: string) => fs.readFileSync(fsPath, "utf8"));
      let hydratedText: string;
      try {
        hydratedText = readFileText(doc.uri.fsPath);
      } catch (error) {
        Logger.error(`[Nexus IDE] Failed to read hydrated mirror file: ${error}`);
        return false;
      }

      if (
        !hydratedText ||
        hydratedText.startsWith(PLACEHOLDER_PREFIX) ||
        (!doc.isDirty && hydratedText === doc.getText())
      ) {
        return true;
      }

      this.deps.provider.fireFileChange(doc.uri);
      const getActiveEditor =
        this.deps.getActiveTextEditor ?? (() => vscode.window.activeTextEditor);
      const executeCommand =
        this.deps.executeCommand ?? vscode.commands.executeCommand.bind(vscode.commands);
      const activeEditor = getActiveEditor();
      if (activeEditor?.document.uri.toString() === doc.uri.toString()) {
        try {
          await executeCommand("workbench.action.files.revert");
        } catch (error) {
          Logger.error(
            `[Nexus IDE] Failed to revert hydrated mirror file ${doc.uri.fsPath}: ${error}`,
          );
        }
      }

      this.deps.scheduleDiagnosticRefresh?.(doc.uri);
      return true;
    };

    const hydrationPromise = runHydration().finally(() => {
      this.pendingMirrorHydrations.delete(hydrateKey);
    });
    this.pendingMirrorHydrations.set(hydrateKey, hydrationPromise);
    const hydrated = await hydrationPromise;

    if (pendingNotification) {
      return this.notifyFailureOnce(
        pendingNotification.uri,
        pendingNotification.message,
        pendingNotification.backendUnreachable,
      );
    }

    return hydrated;
  }

  private async notifyFailureOnce(
    uri: vscode.Uri,
    message: string,
    backendUnreachable: boolean,
  ): Promise<boolean> {
    const key = uri.toString();
    if (this.notifiedFailureUris.has(key)) {
      return false;
    }
    this.notifiedFailureUris.add(key);

    const showErrorMessage =
      this.deps.showErrorMessage ?? vscode.window.showErrorMessage.bind(vscode.window);
    const executeCommand =
      this.deps.executeCommand ?? vscode.commands.executeCommand.bind(vscode.commands);

    const actions = backendUnreachable
      ? ["Retry", "Restart Backend", "Show Output"]
      : ["Retry", "Show Output"];

    const selection = await showErrorMessage(message, ...actions);
    if (selection === "Retry") {
      return this.retryHydration(uri);
    }
    if (selection === "Restart Backend") {
      await executeCommand(COMMAND_RESTART_BACKEND);
    } else if (selection === "Show Output") {
      await executeCommand(COMMAND_SHOW_OUTPUT);
    }
    return false;
  }
}
