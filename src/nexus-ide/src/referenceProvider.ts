import * as vscode from "vscode";
import { GxFileSystemProvider } from "./gxFileSystem";
import { GxUriParser } from "./utils/GxUriParser";
import { Logger } from "./utils/Logger";
import { isVariableToken, stripVariablePrefix } from "./utils/GxVariableToken";
import { isAbortError, linkCancellationToken } from "./utils/cancellation";
import {
  inspectNavigationPayload,
  NavigationErrorNotifier,
} from "./utils/NavigationErrorNotifier";
import {
  escapeRegExp,
  scanGxObjectSourcesInBatches,
} from "./utils/GxSourceBatchScanner";
import {
  findSubroutineAtPosition,
  getSubroutineIndex,
  getSubroutineReferences,
} from "./utils/GxSubroutineIndex";

export class GxReferenceProvider implements vscode.ReferenceProvider {
  constructor(
    private readonly provider: GxFileSystemProvider,
    private readonly errorNotifier: NavigationErrorNotifier = new NavigationErrorNotifier(),
  ) {}

  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location[]> {
    if (!GxUriParser.isGeneXusUri(document.uri)) return [];
    if (token?.isCancellationRequested) return [];

    const subroutineIndex = getSubroutineIndex(document, token);
    if (token?.isCancellationRequested) return [];
    if (subroutineIndex) {
      const subroutineTarget = findSubroutineAtPosition(
        subroutineIndex,
        position,
      );
      if (subroutineTarget) {
        return getSubroutineReferences(
          subroutineIndex,
          subroutineTarget.normalizedName,
          context?.includeDeclaration !== false,
        );
      }
    }

    const range = document.getWordRangeAtPosition(position);
    if (!range) return [];

    const word = document.getText(range);
    const isVariable = isVariableToken(document, range, word);

    // Variables are local to the object; we don't have a cross-KB variable search yet, so
    // scan the currently open document's text for real occurrences instead of the (wrong)
    // KB-wide `usedby:` lookup the old code ran against the stripped name.
    if (isVariable) {
      return this.findVariableReferencesInDocument(
        document, stripVariablePrefix(word), context.includeDeclaration,
      );
    }

    if (token?.isCancellationRequested) return [];

    return this.findReferencesByName(word, token);
  }

  async findReferencesByName(
    targetName: string,
    token?: vscode.CancellationToken,
  ): Promise<vscode.Location[]> {
    if (!targetName || token?.isCancellationRequested) return [];

    // The attribute `usedby:` path has no single provider-known declaration site (results
    // span the whole KB), so `context.includeDeclaration` isn't actionable here.
    try {
      // Do not pass an AbortSignal to queryObjects: GxFileSystemProvider deduplicates
      // concurrent queries in _pendingQueryRequests, so aborting it would cancel other callers.
      const results = await this.provider.queryObjects(`usedby:${targetName}`, 100, 15000);
      if (token?.isCancellationRequested) return [];
      const payloadFailure = inspectNavigationPayload(results, "results");
      if (payloadFailure) {
        this.errorNotifier.notifyPayloadFailure(
          "find-references",
          targetName,
          payloadFailure,
          token,
        );
        return [];
      }

      const objects: any[] = results.results;
      const { signal, dispose } = linkCancellationToken(token);

      let scanned: Array<{ item: any; ranges: vscode.Range[] }>;
      try {
        scanned = await scanGxObjectSourcesInBatches({
          provider: this.provider,
          items: objects,
          targetName,
          signal,
          token,
          onOverflow: (totalCount, overflowCount, maxDeepScan) => {
            Logger.info(
              `[Nexus IDE] References for '${targetName}': ${totalCount} object(s) found via usedby, deep-scanning only the first ${maxDeepScan}. ${overflowCount} object(s) reported at object-level location only.`,
            );
          },
          onChunkError: (chunkSize, error) => {
            Logger.warn(
              `[Nexus IDE] Failed to fetch batch source for ${chunkSize} object(s) while resolving references to '${targetName}': ${error}`,
            );
          },
        });
      } finally {
        dispose();
      }

      if (token?.isCancellationRequested) return [];

      const locations: vscode.Location[] = [];
      for (const { item, ranges } of scanned) {
        const uri = GxUriParser.toEditorUri(item.type, item.name);
        for (const range of ranges) {
          locations.push(new vscode.Location(uri, range));
        }
      }

      return locations;
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        return [];
      }
      this.errorNotifier.notifyException("find-references", targetName, e, token);
    }

    return [];
  }

  private findVariableReferencesInDocument(
    document: vscode.TextDocument,
    varName: string,
    includeDeclaration: boolean,
  ): vscode.Location[] {
    const text = document.getText();
    const regex = new RegExp(`&${escapeRegExp(varName)}\\b`, "gi");
    const locations: vscode.Location[] = [];

    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const start = document.positionAt(match.index);
      const end = document.positionAt(match.index + match[0].length);
      locations.push(new vscode.Location(document.uri, new vscode.Range(start, end)));
    }

    // The first occurrence in document order is treated as the declaration site (there's
    // no separate Variables-part declaration lookup here — see plan 067 maintenance notes).
    // Only exclude on an explicit `false`; an unset flag defaults to VS Code's own
    // "include declaration" behavior.
    if (includeDeclaration === false && locations.length > 0) {
      return locations.slice(1);
    }

    return locations;
  }
}
