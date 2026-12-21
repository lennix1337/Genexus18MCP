import * as vscode from "vscode";
import { GxFileSystemProvider, TYPE_SUFFIX } from "./gxFileSystem";
import { GxUriParser } from "./utils/GxUriParser";
import { Logger } from "./utils/Logger";
import { isVariableToken, stripVariablePrefix } from "./utils/GxVariableToken";

// Cap on how many `usedby:` hits we deep-scan for a real Range. Objects beyond the cap
// still get a Location (object-level, (0,0)) so they aren't lost, but their source isn't
// fetched/scanned — that would mean fetching potentially hundreds of objects' source.
const MAX_DEEP_SCAN = 50;

// Keep each batched `genexus_read` at or below the Gateway's `results.Count > 10`
// array-trimming threshold (the Gateway tool payload `ResultsTrimBudget = 78000`).
const BATCH_READ_CHUNK_SIZE = 10;

// Timeout aligned with fetching up to 10 object sources in one batched MCP call.
const BATCH_READ_TIMEOUT_MS = 30000;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "ABORT_ERR")
  );
}

export class GxReferenceProvider implements vscode.ReferenceProvider {
  constructor(private readonly provider: GxFileSystemProvider) {}

  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location[]> {
    if (!GxUriParser.isGeneXusUri(document.uri)) return [];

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
      if (!results || !results.results) return [];

      const objects: any[] = results.results;
      const toScan = objects.slice(0, MAX_DEEP_SCAN);
      const overflow = objects.slice(MAX_DEEP_SCAN);

      if (overflow.length > 0) {
        Logger.info(
          `[Nexus IDE] References for '${targetName}': ${objects.length} object(s) found via usedby, deep-scanning only the first ${MAX_DEEP_SCAN}. ${overflow.length} object(s) reported at object-level location only.`,
        );
      }

      const locations: vscode.Location[] = [];
      const controller = new AbortController();
      const cancelSub = token?.onCancellationRequested?.(() => controller.abort());
      if (token?.isCancellationRequested) {
        controller.abort();
      }

      try {
        for (let offset = 0; offset < toScan.length; offset += BATCH_READ_CHUNK_SIZE) {
          if (token?.isCancellationRequested) return [];
          const chunk = toScan.slice(offset, offset + BATCH_READ_CHUNK_SIZE);
          const chunkLocations = await this.locateInObjectChunk(
            chunk,
            targetName,
            controller.signal,
            token,
          );
          if (token?.isCancellationRequested) return [];
          locations.push(...chunkLocations);
        }
      } finally {
        cancelSub?.dispose();
      }

      if (token?.isCancellationRequested) return [];

      for (const obj of overflow) {
        locations.push(
          new vscode.Location(
            GxUriParser.toEditorUri(obj.type, obj.name),
            new vscode.Position(0, 0),
          ),
        );
      }

      return locations;
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        return [];
      }
      Logger.error(`[Nexus IDE] Reference Provider error for '${targetName}': ${e}`);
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

  private toTargetName(obj: any): string {
    return obj.type && TYPE_SUFFIX[obj.type] ? `${obj.type}:${obj.name}` : obj.name;
  }

  private scanSourceLocations(
    uri: vscode.Uri,
    item: any,
    targetName: string,
  ): vscode.Location[] {
    const fallback = [new vscode.Location(uri, new vscode.Position(0, 0))];
    if (!item || item.error || typeof item.source !== "string") {
      return fallback;
    }

    const source = item.isBase64
      ? Buffer.from(item.source, "base64").toString("utf8")
      : item.source;
    const lines = source.split(/\r?\n/);
    const lineRegex = new RegExp(`\\b${escapeRegExp(targetName)}\\b`, "gi");
    const locations: vscode.Location[] = [];

    lines.forEach((lineText: string, lineIndex: number) => {
      lineRegex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = lineRegex.exec(lineText)) !== null) {
        const start = new vscode.Position(lineIndex, match.index);
        const end = new vscode.Position(lineIndex, match.index + match[0].length);
        locations.push(new vscode.Location(uri, new vscode.Range(start, end)));
      }
    });

    return locations.length > 0 ? locations : fallback;
  }

  private async locateInObjectChunk(
    chunk: any[],
    targetName: string,
    signal: AbortSignal,
    token?: vscode.CancellationToken,
  ): Promise<vscode.Location[]> {
    const entries = chunk.map((obj) => ({
      obj,
      target: this.toTargetName(obj),
      uri: GxUriParser.toEditorUri(obj.type, obj.name),
    }));
    const targets = entries.map((entry) => entry.target);

    try {
      const response = await this.provider.callMcpTool(
        "genexus_read",
        { targets, part: "Source" },
        BATCH_READ_TIMEOUT_MS,
        signal,
      );

      if (token?.isCancellationRequested) return [];

      const resultsByObject = new Map<string, any>();
      if (response && Array.isArray(response.results)) {
        for (const item of response.results) {
          if (item && typeof item.object === "string" && !resultsByObject.has(item.object)) {
            resultsByObject.set(item.object, item);
          }
        }
      }

      const locations: vscode.Location[] = [];
      for (const entry of entries) {
        const item = resultsByObject.get(entry.target);
        locations.push(...this.scanSourceLocations(entry.uri, item, targetName));
      }

      return locations;
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        throw e;
      }
      Logger.warn(
        `[Nexus IDE] Failed to fetch batch source for ${targets.length} object(s) while resolving references to '${targetName}': ${e}`,
      );
      return entries.map(
        (entry) => new vscode.Location(entry.uri, new vscode.Position(0, 0)),
      );
    }
  }
}
