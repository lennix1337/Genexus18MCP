import * as vscode from "vscode";
import { GxFileSystemProvider, TYPE_SUFFIX } from "./gxFileSystem";
import { GxUriParser } from "./utils/GxUriParser";
import { Logger } from "./utils/Logger";
import { isVariableToken } from "./utils/GxVariableToken";
import { isAbortError } from "./utils/cancellation";

// Cap on how many direct callers we deep-scan for call-site `fromRanges`.
// Callers beyond the cap still appear in the tree with object-level `(0, 0)` range.
const MAX_DEEP_SCAN = 50;

// Keep each batched `genexus_read` at or below the Gateway's `results.Count > 10`
// array-trimming threshold (matching referenceProvider.ts).
const BATCH_READ_CHUNK_SIZE = 10;

// Timeout aligned with fetching up to 10 object sources in one batched MCP call.
const BATCH_READ_TIMEOUT_MS = 30000;

// Timeout for single-hop `genexus_impact` and `queryObjects` lookups.
const IMPACT_TIMEOUT_MS = 15000;

const LOCAL_SUB_DETAIL = "Sub";
const LOCAL_EVENT_DETAIL = "Event";
const GENERIC_OBJECT_DETAIL = "Object";
const GENERIC_SOURCE_DETAIL = "Source";

const SUB_DECL_REGEX = /^\s*Sub\s+(?:['"]([^'"]+)['"]|([a-zA-Z0-9_]+)\b)/i;
const END_SUB_REGEX = /^\s*Endsub\b/i;
const EVENT_DECL_REGEX = /^\s*Event\s+(?:['"]([^'"]+)['"]|([a-zA-Z0-9_.]+)\b)/i;
const END_EVENT_REGEX = /^\s*Endevent\b/i;
const DO_CALL_REGEX = /\bdo\s+(?:['"]([^'"]+)['"]|([a-zA-Z0-9_]+)\b)/gi;

interface LocalBlock {
  kind: "Sub" | "Event";
  name: string;
  startLine: number;
  endLine: number;
  range: vscode.Range;
  selectionRange: vscode.Range;
}

interface ImpactAffectedNode {
  name: string;
  type: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLineComment(lineText: string): string {
  const commentIndex = lineText.indexOf("//");
  return commentIndex >= 0 ? lineText.slice(0, commentIndex) : lineText;
}

function mapObjectTypeToSymbolKind(objectType?: string): vscode.SymbolKind {
  switch ((objectType || "").toLowerCase()) {
    case "procedure":
      return vscode.SymbolKind.Method;
    case "transaction":
      return vscode.SymbolKind.Class;
    case "webpanel":
    case "sdpanel":
      return vscode.SymbolKind.Interface;
    case "dataprovider":
    case "dataview":
      return vscode.SymbolKind.Module;
    case "table":
    case "sdt":
    case "structureddatatype":
      return vscode.SymbolKind.Struct;
    case "attribute":
    case "domain":
      return vscode.SymbolKind.Field;
    default:
      return vscode.SymbolKind.Object;
  }
}

function zeroRange(): vscode.Range {
  return new vscode.Range(0, 0, 0, 0);
}

function linkCancellationToken(token?: vscode.CancellationToken): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const sub =
    typeof token?.onCancellationRequested === "function"
      ? token.onCancellationRequested(() => controller.abort())
      : undefined;
  if (token?.isCancellationRequested) {
    controller.abort();
  }
  return {
    signal: controller.signal,
    dispose: () => sub?.dispose(),
  };
}

export class GxCallHierarchyProvider implements vscode.CallHierarchyProvider {
  constructor(
    private readonly provider: GxFileSystemProvider,
    private readonly notifyWarning: (message: string) => void = (message) => {
      void vscode.window.showWarningMessage(message);
    },
  ) {}

  async prepareCallHierarchy(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyItem | undefined> {
    if (token?.isCancellationRequested) return undefined;

    // 1. Check for local Sub declaration or `do 'SubName'` call on the current line (no network I/O).
    const localSubItem = this.tryPrepareLocalSub(document, position);
    if (localSubItem) {
      return localSubItem;
    }

    const wordRange = document.getWordRangeAtPosition(position);
    if (!wordRange) {
      // If the cursor is not on a symbol (e.g. blank line) inside a GeneXus object document,
      // prepare the call hierarchy for the active document's own KB object.
      if (GxUriParser.isGeneXusUri(document.uri)) {
        const parsed = GxUriParser.parse(document.uri);
        if (parsed?.name) {
          const objectType = parsed.type || GENERIC_OBJECT_DETAIL;
          return new vscode.CallHierarchyItem(
            mapObjectTypeToSymbolKind(objectType),
            parsed.name,
            objectType,
            document.uri,
            zeroRange(),
            zeroRange(),
          );
        }
      }
      return undefined;
    }

    const word = document.getText(wordRange);
    if (isVariableToken(document, wordRange, word)) {
      return undefined;
    }

    if (token?.isCancellationRequested) return undefined;

    // 2. Resolve remote KB object via queryObjects.
    const { signal, dispose } = linkCancellationToken(token);
    try {
      const result = await this.provider.queryObjects(
        word,
        10,
        IMPACT_TIMEOUT_MS,
        undefined,
        signal,
      );
      if (token?.isCancellationRequested) return undefined;

      const entries: any[] = Array.isArray(result?.results) ? result.results : [];
      const exactMatch = entries.find(
        (obj: any) =>
          typeof obj?.name === "string" &&
          obj.name.toLowerCase() === word.toLowerCase(),
      );
      if (!exactMatch) {
        return undefined;
      }

      const objectType =
        typeof exactMatch.type === "string" && exactMatch.type.trim().length > 0
          ? exactMatch.type.trim()
          : GENERIC_OBJECT_DETAIL;
      const targetUri = GxUriParser.toEditorUri(objectType, exactMatch.name);
      const isSameDocument = targetUri.toString() === document.uri.toString();
      const itemRange = isSameDocument ? wordRange : zeroRange();

      return new vscode.CallHierarchyItem(
        mapObjectTypeToSymbolKind(objectType),
        exactMatch.name,
        objectType,
        targetUri,
        itemRange,
        itemRange,
      );
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        return undefined;
      }
      Logger.error(`[Nexus IDE] Call Hierarchy prepare error for '${word}': ${e}`);
      return undefined;
    } finally {
      dispose();
    }
  }

  async provideCallHierarchyIncomingCalls(
    item: vscode.CallHierarchyItem,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyIncomingCall[]> {
    if (token?.isCancellationRequested) return [];

    if (this.isLocalSubItem(item)) {
      return this.provideLocalSubIncomingCalls(item, token);
    }
    if (this.isLocalEventItem(item)) {
      return [];
    }

    const { signal, dispose } = linkCancellationToken(token);
    try {
      const impactArgs = this.buildImpactArgs(item, "up");
      const response = await this.provider.callMcpTool(
        "genexus_impact",
        impactArgs,
        IMPACT_TIMEOUT_MS,
        signal,
      );
      if (token?.isCancellationRequested) return [];

      const payload = this.unwrapImpactPayload(response, item.name, "incoming");
      if (!payload) return [];

      this.maybeNotifyPartialCoverage(payload, item.name, "incoming");

      const callers = this.extractAffectedNodes(payload);
      if (callers.length === 0) return [];

      const toScan = callers.slice(0, MAX_DEEP_SCAN);
      const overflow = callers.slice(MAX_DEEP_SCAN);

      if (overflow.length > 0) {
        Logger.info(
          `[Nexus IDE] Call Hierarchy incoming for '${item.name}': ${callers.length} caller(s) found, deep-scanning only the first ${MAX_DEEP_SCAN}. ${overflow.length} caller(s) reported at object-level range only.`,
        );
      }

      const incomingCalls: vscode.CallHierarchyIncomingCall[] = [];

      for (let offset = 0; offset < toScan.length; offset += BATCH_READ_CHUNK_SIZE) {
        if (token?.isCancellationRequested) return [];
        const chunk = toScan.slice(offset, offset + BATCH_READ_CHUNK_SIZE);
        const chunkCalls = await this.resolveIncomingChunk(
          chunk,
          item.name,
          signal,
          token,
        );
        if (token?.isCancellationRequested) return [];
        incomingCalls.push(...chunkCalls);
      }

      if (token?.isCancellationRequested) return [];

      for (const caller of overflow) {
        incomingCalls.push(
          new vscode.CallHierarchyIncomingCall(
            this.toKbCallHierarchyItem(caller),
            [zeroRange()],
          ),
        );
      }

      return incomingCalls;
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        return [];
      }
      Logger.error(
        `[Nexus IDE] Call Hierarchy incoming calls error for '${item.name}': ${e}`,
      );
      return [];
    } finally {
      dispose();
    }
  }

  async provideCallHierarchyOutgoingCalls(
    item: vscode.CallHierarchyItem,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyOutgoingCall[]> {
    if (token?.isCancellationRequested) return [];

    if (this.isLocalSubItem(item) || this.isLocalEventItem(item)) {
      return this.provideLocalBlockOutgoingCalls(item, token);
    }

    const { signal, dispose } = linkCancellationToken(token);
    try {
      const impactArgs = this.buildImpactArgs(item, "down");
      const response = await this.provider.callMcpTool(
        "genexus_impact",
        impactArgs,
        IMPACT_TIMEOUT_MS,
        signal,
      );
      if (token?.isCancellationRequested) return [];

      const payload = this.unwrapImpactPayload(response, item.name, "outgoing");
      if (!payload) return [];

      this.maybeNotifyPartialCoverage(payload, item.name, "outgoing");

      const callees = this.extractAffectedNodes(payload);
      if (callees.length === 0) return [];

      const callerSource = await this.loadItemSourceText(item, signal, token);
      if (token?.isCancellationRequested) return [];

      return callees.map((callee) => {
        const fromRanges = callerSource
          ? this.scanSourceRanges(callerSource, callee.name)
          : [zeroRange()];
        return new vscode.CallHierarchyOutgoingCall(
          this.toKbCallHierarchyItem(callee),
          fromRanges,
        );
      });
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        return [];
      }
      Logger.error(
        `[Nexus IDE] Call Hierarchy outgoing calls error for '${item.name}': ${e}`,
      );
      return [];
    } finally {
      dispose();
    }
  }

  private isLocalSubItem(item: vscode.CallHierarchyItem): boolean {
    return item.detail === LOCAL_SUB_DETAIL;
  }

  private isLocalEventItem(item: vscode.CallHierarchyItem): boolean {
    return item.detail === LOCAL_EVENT_DETAIL;
  }

  private tryPrepareLocalSub(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CallHierarchyItem | undefined {
    const lineText = stripLineComment(document.lineAt(position.line).text);

    // Case A: Cursor on a `Sub 'SubName'` or `Sub SubName` declaration line.
    const subDeclMatch = SUB_DECL_REGEX.exec(lineText);
    if (subDeclMatch) {
      const subName = subDeclMatch[1] ?? subDeclMatch[2];
      const matchStart = subDeclMatch.index;
      const matchEnd = matchStart + subDeclMatch[0].length;
      if (position.character >= matchStart && position.character <= matchEnd) {
        return this.buildLocalSubItem(document, subName, position.line);
      }
    }

    // Case B: Cursor on a `do 'SubName'` or `do SubName` call expression.
    DO_CALL_REGEX.lastIndex = 0;
    let doMatch: RegExpExecArray | null;
    while ((doMatch = DO_CALL_REGEX.exec(lineText)) !== null) {
      const matchStart = doMatch.index;
      const matchEnd = matchStart + doMatch[0].length;
      if (position.character >= matchStart && position.character <= matchEnd) {
        const subName = doMatch[1] ?? doMatch[2];
        return this.buildLocalSubItem(document, subName);
      }
    }

    return undefined;
  }

  private buildLocalSubItem(
    document: vscode.TextDocument,
    subName: string,
    preferredLine?: number,
  ): vscode.CallHierarchyItem {
    const blocks = this.parseLocalBlocks(document);
    const matched =
      blocks.find(
        (b) =>
          b.kind === "Sub" &&
          b.name.toLowerCase() === subName.toLowerCase() &&
          (preferredLine === undefined || b.startLine === preferredLine),
      ) ??
      blocks.find(
        (b) => b.kind === "Sub" && b.name.toLowerCase() === subName.toLowerCase(),
      );

    if (matched) {
      return new vscode.CallHierarchyItem(
        vscode.SymbolKind.Function,
        matched.name,
        LOCAL_SUB_DETAIL,
        document.uri,
        matched.range,
        matched.selectionRange,
      );
    }

    return new vscode.CallHierarchyItem(
      vscode.SymbolKind.Function,
      subName,
      LOCAL_SUB_DETAIL,
      document.uri,
      zeroRange(),
      zeroRange(),
    );
  }

  private parseLocalBlocks(document: vscode.TextDocument): LocalBlock[] {
    const blocks: LocalBlock[] = [];
    let openBlock: {
      kind: "Sub" | "Event";
      name: string;
      startLine: number;
      selectionRange: vscode.Range;
    } | null = null;

    const closeOpenBlock = (endLine: number): void => {
      if (!openBlock) return;
      const clampedEnd = Math.max(openBlock.startLine, endLine);
      const endChar = document.lineAt(clampedEnd).text.length;
      blocks.push({
        kind: openBlock.kind,
        name: openBlock.name,
        startLine: openBlock.startLine,
        endLine: clampedEnd,
        range: new vscode.Range(openBlock.startLine, 0, clampedEnd, endChar),
        selectionRange: openBlock.selectionRange,
      });
      openBlock = null;
    };

    for (let lineIndex = 0; lineIndex < document.lineCount; lineIndex++) {
      const rawLine = document.lineAt(lineIndex).text;
      const codeLine = stripLineComment(rawLine);

      const subMatch = SUB_DECL_REGEX.exec(codeLine);
      if (subMatch) {
        if (openBlock) {
          closeOpenBlock(lineIndex - 1);
        }
        const name = subMatch[1] ?? subMatch[2];
        const nameOffset = rawLine.indexOf(name, subMatch.index);
        const selStart = nameOffset >= 0 ? nameOffset : subMatch.index;
        openBlock = {
          kind: "Sub",
          name,
          startLine: lineIndex,
          selectionRange: new vscode.Range(
            lineIndex,
            selStart,
            lineIndex,
            selStart + name.length,
          ),
        };
        continue;
      }

      if (openBlock?.kind === "Sub" && END_SUB_REGEX.test(codeLine)) {
        closeOpenBlock(lineIndex);
        continue;
      }

      const eventMatch = EVENT_DECL_REGEX.exec(codeLine);
      if (eventMatch) {
        if (openBlock) {
          closeOpenBlock(lineIndex - 1);
        }
        const name = eventMatch[1] ?? eventMatch[2];
        const nameOffset = rawLine.indexOf(name, eventMatch.index);
        const selStart = nameOffset >= 0 ? nameOffset : eventMatch.index;
        openBlock = {
          kind: "Event",
          name,
          startLine: lineIndex,
          selectionRange: new vscode.Range(
            lineIndex,
            selStart,
            lineIndex,
            selStart + name.length,
          ),
        };
        continue;
      }

      if (openBlock?.kind === "Event" && END_EVENT_REGEX.test(codeLine)) {
        closeOpenBlock(lineIndex);
      }
    }

    if (openBlock) {
      closeOpenBlock(document.lineCount - 1);
    }

    return blocks;
  }

  private async resolveLocalDocument(
    uri: vscode.Uri,
  ): Promise<vscode.TextDocument | undefined> {
    const existing = vscode.workspace.textDocuments.find(
      (doc) => doc.uri.toString() === uri.toString(),
    );
    if (existing) return existing;

    try {
      return await vscode.workspace.openTextDocument(uri);
    } catch {
      return undefined;
    }
  }

  private async provideLocalSubIncomingCalls(
    item: vscode.CallHierarchyItem,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyIncomingCall[]> {
    const document = await this.resolveLocalDocument(item.uri);
    if (!document || token?.isCancellationRequested) return [];

    const blocks = this.parseLocalBlocks(document);
    const targetLower = item.name.toLowerCase();

    const grouped = new Map<
      string,
      { caller: vscode.CallHierarchyItem; ranges: vscode.Range[] }
    >();

    const topLevelCaller = (): vscode.CallHierarchyItem => {
      const parsed = GxUriParser.parse(document.uri);
      const name =
        parsed?.name ||
        document.uri.path.split("/").pop()?.replace(/\.gx$/i, "") ||
        "Source";
      const detail = parsed?.type || GENERIC_SOURCE_DETAIL;
      return new vscode.CallHierarchyItem(
        mapObjectTypeToSymbolKind(detail),
        name,
        detail,
        document.uri,
        zeroRange(),
        zeroRange(),
      );
    };

    for (let lineIndex = 0; lineIndex < document.lineCount; lineIndex++) {
      const codeLine = stripLineComment(document.lineAt(lineIndex).text);
      DO_CALL_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = DO_CALL_REGEX.exec(codeLine)) !== null) {
        const calledName = match[1] ?? match[2];
        if (calledName.toLowerCase() !== targetLower) continue;

        const callRange = new vscode.Range(
          lineIndex,
          match.index,
          lineIndex,
          match.index + match[0].length,
        );
        const enclosing = blocks.find(
          (b) => lineIndex >= b.startLine && lineIndex <= b.endLine,
        );

        let key: string;
        let callerItem: vscode.CallHierarchyItem;
        if (enclosing) {
          key = `${enclosing.kind}:${enclosing.name.toLowerCase()}:${enclosing.startLine}`;
          callerItem = new vscode.CallHierarchyItem(
            enclosing.kind === "Sub"
              ? vscode.SymbolKind.Function
              : vscode.SymbolKind.Event,
            enclosing.name,
            enclosing.kind === "Sub" ? LOCAL_SUB_DETAIL : LOCAL_EVENT_DETAIL,
            document.uri,
            enclosing.range,
            enclosing.selectionRange,
          );
        } else {
          key = "top-level";
          callerItem = topLevelCaller();
        }

        const bucket = grouped.get(key);
        if (bucket) {
          bucket.ranges.push(callRange);
        } else {
          grouped.set(key, { caller: callerItem, ranges: [callRange] });
        }
      }
    }

    return Array.from(grouped.values()).map(
      ({ caller, ranges }) => new vscode.CallHierarchyIncomingCall(caller, ranges),
    );
  }

  private async provideLocalBlockOutgoingCalls(
    item: vscode.CallHierarchyItem,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyOutgoingCall[]> {
    const document = await this.resolveLocalDocument(item.uri);
    if (!document || token?.isCancellationRequested) return [];

    const blocks = this.parseLocalBlocks(document);
    const wantedKind = this.isLocalEventItem(item) ? "Event" : "Sub";
    const activeBlock = blocks.find(
      (b) =>
        b.kind === wantedKind &&
        b.name.toLowerCase() === item.name.toLowerCase(),
    );
    if (!activeBlock) return [];

    const grouped = new Map<
      string,
      { name: string; ranges: vscode.Range[] }
    >();

    for (
      let lineIndex = activeBlock.startLine + 1;
      lineIndex <= activeBlock.endLine;
      lineIndex++
    ) {
      const codeLine = stripLineComment(document.lineAt(lineIndex).text);
      DO_CALL_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = DO_CALL_REGEX.exec(codeLine)) !== null) {
        const calleeName = match[1] ?? match[2];
        const key = calleeName.toLowerCase();
        const callRange = new vscode.Range(
          lineIndex,
          match.index,
          lineIndex,
          match.index + match[0].length,
        );
        const existing = grouped.get(key);
        if (existing) {
          existing.ranges.push(callRange);
        } else {
          grouped.set(key, { name: calleeName, ranges: [callRange] });
        }
      }
    }

    return Array.from(grouped.values()).map(({ name, ranges }) => {
      const calleeBlock = blocks.find(
        (b) => b.kind === "Sub" && b.name.toLowerCase() === name.toLowerCase(),
      );
      const toItem = new vscode.CallHierarchyItem(
        vscode.SymbolKind.Function,
        calleeBlock?.name ?? name,
        LOCAL_SUB_DETAIL,
        document.uri,
        calleeBlock?.range ?? zeroRange(),
        calleeBlock?.selectionRange ?? zeroRange(),
      );
      return new vscode.CallHierarchyOutgoingCall(toItem, ranges);
    });
  }

  private buildImpactArgs(
    item: vscode.CallHierarchyItem,
    direction: "up" | "down",
  ): Record<string, unknown> {
    const args: Record<string, unknown> = {
      name: item.name,
      direction,
      maxDepth: 1,
    };
    const detail = item.detail?.trim();
    if (
      detail &&
      detail !== GENERIC_OBJECT_DETAIL &&
      detail !== GENERIC_SOURCE_DETAIL &&
      detail !== LOCAL_SUB_DETAIL &&
      detail !== LOCAL_EVENT_DETAIL
    ) {
      args.type = detail;
    }
    return args;
  }

  private unwrapImpactPayload(
    response: any,
    targetName: string,
    directionLabel: string,
  ): any | undefined {
    if (!response || typeof response !== "object") {
      return undefined;
    }
    if (response.status === "error" || response.error) {
      const errorDetail =
        typeof response.error === "string"
          ? response.error
          : response.error?.message ?? JSON.stringify(response.error);
      Logger.warn(
        `[Nexus IDE] Call Hierarchy ${directionLabel} impact failed for '${targetName}': ${errorDetail}`,
      );
      return undefined;
    }
    if (response.result && typeof response.result === "object") {
      return response.result;
    }
    return response;
  }

  private maybeNotifyPartialCoverage(
    payload: any,
    targetName: string,
    directionLabel: string,
  ): void {
    const fieldTrust =
      typeof payload?.fieldTrust === "string" ? payload.fieldTrust.trim() : "";
    if (!fieldTrust || fieldTrust === "complete") {
      return;
    }

    const coverageNote =
      typeof payload?.coverageNote === "string" && payload.coverageNote.trim().length > 0
        ? payload.coverageNote.trim()
        : "";
    const message = coverageNote
      ? `GeneXus Call Hierarchy (${directionLabel}) for '${targetName}' has partial coverage (${fieldTrust}): ${coverageNote}`
      : `GeneXus Call Hierarchy (${directionLabel}) for '${targetName}' has partial coverage (${fieldTrust}).`;

    Logger.warn(`[Nexus IDE] ${message}`);
    this.notifyWarning(message);
  }

  private extractAffectedNodes(payload: any): ImpactAffectedNode[] {
    if (!Array.isArray(payload?.affected)) {
      return [];
    }

    const seen = new Set<string>();
    const nodes: ImpactAffectedNode[] = [];

    for (const raw of payload.affected) {
      if (!raw || typeof raw.name !== "string") continue;
      const name = raw.name.trim();
      if (!name) continue;
      if (typeof raw.depth === "number" && raw.depth !== 1) continue;

      const type =
        typeof raw.type === "string" && raw.type.trim().length > 0
          ? raw.type.trim()
          : GENERIC_OBJECT_DETAIL;
      const key = `${type.toLowerCase()}:${name.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      nodes.push({ name, type });
    }

    return nodes;
  }

  private toKbCallHierarchyItem(node: ImpactAffectedNode): vscode.CallHierarchyItem {
    return new vscode.CallHierarchyItem(
      mapObjectTypeToSymbolKind(node.type),
      node.name,
      node.type,
      GxUriParser.toEditorUri(node.type, node.name),
      zeroRange(),
      zeroRange(),
    );
  }

  private toTargetName(type: string | undefined, name: string): string {
    return type && TYPE_SUFFIX[type] ? `${type}:${name}` : name;
  }

  private decodeSource(item: any): string | undefined {
    if (!item || item.error || typeof item.source !== "string") {
      return undefined;
    }
    return item.isBase64
      ? Buffer.from(item.source, "base64").toString("utf8")
      : item.source;
  }

  private scanSourceRanges(source: string, targetName: string): vscode.Range[] {
    const lines = source.split(/\r?\n/);
    const lineRegex = new RegExp(`\\b${escapeRegExp(targetName)}\\b`, "gi");
    const ranges: vscode.Range[] = [];

    lines.forEach((lineText: string, lineIndex: number) => {
      lineRegex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = lineRegex.exec(lineText)) !== null) {
        const start = new vscode.Position(lineIndex, match.index);
        const end = new vscode.Position(lineIndex, match.index + match[0].length);
        ranges.push(new vscode.Range(start, end));
      }
    });

    return ranges.length > 0 ? ranges : [zeroRange()];
  }

  private async resolveIncomingChunk(
    chunk: ImpactAffectedNode[],
    calleeName: string,
    signal: AbortSignal | undefined,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyIncomingCall[]> {
    const entries = chunk.map((caller) => ({
      caller,
      target: this.toTargetName(caller.type, caller.name),
      item: this.toKbCallHierarchyItem(caller),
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
        for (const resultItem of response.results) {
          if (resultItem && typeof resultItem.object === "string") {
            const key = resultItem.object.toLowerCase();
            if (!resultsByObject.has(key)) {
              resultsByObject.set(key, resultItem);
            }
          }
        }
      }

      return entries.map((entry) => {
        const readItem =
          resultsByObject.get(entry.target.toLowerCase()) ??
          resultsByObject.get(entry.caller.name.toLowerCase());
        const source = this.decodeSource(readItem);
        const fromRanges = source
          ? this.scanSourceRanges(source, calleeName)
          : [zeroRange()];
        return new vscode.CallHierarchyIncomingCall(entry.item, fromRanges);
      });
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        throw e;
      }
      Logger.warn(
        `[Nexus IDE] Failed to fetch batch source for ${targets.length} object(s) while resolving Call Hierarchy callers of '${calleeName}': ${e}`,
      );
      return entries.map(
        (entry) => new vscode.CallHierarchyIncomingCall(entry.item, [zeroRange()]),
      );
    }
  }

  private async loadItemSourceText(
    item: vscode.CallHierarchyItem,
    signal: AbortSignal | undefined,
    token: vscode.CancellationToken,
  ): Promise<string | undefined> {
    const openDoc = vscode.workspace.textDocuments.find(
      (doc) => doc.uri.toString() === item.uri.toString(),
    );
    if (openDoc) {
      return openDoc.getText();
    }

    if (token?.isCancellationRequested) return undefined;

    const target = this.toTargetName(item.detail, item.name);
    try {
      const response = await this.provider.callMcpTool(
        "genexus_read",
        { targets: [target], part: "Source" },
        BATCH_READ_TIMEOUT_MS,
        signal,
      );
      if (token?.isCancellationRequested) return undefined;

      if (response && Array.isArray(response.results) && response.results.length > 0) {
        return this.decodeSource(response.results[0]);
      }
      return this.decodeSource(response);
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        throw e;
      }
      Logger.warn(
        `[Nexus IDE] Failed to fetch source for '${target}' while resolving outgoing Call Hierarchy calls: ${e}`,
      );
      return undefined;
    }
  }
}
