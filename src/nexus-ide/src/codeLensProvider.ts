import * as vscode from "vscode";
import { GxFileSystemProvider } from "./gxFileSystem";
import { GxUriParser } from "./utils/GxUriParser";
import {
  getCachedSubroutineIndex,
  getSubroutineIndex,
  invalidateSubroutineIndex,
} from "./utils/GxSubroutineIndex";

const REF_CACHE_TTL_MS = 300000;
const DEFAULT_REFRESH_DEBOUNCE_MS = 150;

export type GxCodeLensKind = "object" | "subroutine";

export class GxCodeLens extends vscode.CodeLens {
  constructor(
    range: vscode.Range,
    public readonly documentUri: vscode.Uri,
    public readonly kind: GxCodeLensKind,
    public readonly symbolName: string,
    public readonly anchorPosition: vscode.Position,
    public readonly normalizedName?: string,
    public readonly documentVersion?: number,
  ) {
    super(range);
  }
}

export function formatReferenceCount(count: number): string {
  return count === 1 ? "1 reference" : `${count} references`;
}

export class GxCodeLensProvider
  implements vscode.CodeLensProvider, vscode.Disposable
{
  private readonly _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses: vscode.Event<void> =
    this._onDidChangeCodeLenses.event;

  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _debounceMs: number;
  private _refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private _disposed = false;
  private refCache = new Map<string, { count: number; time: number }>();

  constructor(
    private readonly provider: GxFileSystemProvider,
    options?: { debounceMs?: number },
  ) {
    this._debounceMs = Math.max(
      0,
      options?.debounceMs ?? DEFAULT_REFRESH_DEBOUNCE_MS,
    );

    this._disposables.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (this._disposed || event.contentChanges.length === 0) {
          return;
        }
        if (
          event.document.languageId === "genexus" ||
          GxUriParser.isGeneXusUri(event.document.uri)
        ) {
          this.scheduleRefresh();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        invalidateSubroutineIndex(document.uri);
      }),
    );
  }

  public refresh(): void {
    if (this._disposed) {
      return;
    }
    if (this._refreshTimer !== undefined) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = undefined;
    }
    this._onDidChangeCodeLenses.fire();
  }

  private scheduleRefresh(): void {
    if (this._disposed) {
      return;
    }
    if (this._refreshTimer !== undefined) {
      clearTimeout(this._refreshTimer);
    }
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = undefined;
      if (!this._disposed) {
        this._onDidChangeCodeLenses.fire();
      }
    }, this._debounceMs);
  }

  async provideCodeLenses(
    document: vscode.TextDocument,
    token: vscode.CancellationToken,
  ): Promise<vscode.CodeLens[]> {
    if (token?.isCancellationRequested) {
      return [];
    }

    const lenses: vscode.CodeLens[] = [];
    const objName = GxUriParser.getObjectName(document.uri);
    if (objName) {
      const topPos = new vscode.Position(0, 0);
      lenses.push(
        new GxCodeLens(
          new vscode.Range(topPos, topPos),
          document.uri,
          "object",
          objName,
          topPos,
          undefined,
          document.version,
        ),
      );
    }

    const index = getSubroutineIndex(document, token);
    if (!index || token?.isCancellationRequested) {
      return lenses;
    }

    for (const decl of index.declarations) {
      lenses.push(
        new GxCodeLens(
          decl.selectionRange,
          document.uri,
          "subroutine",
          decl.name,
          decl.selectionRange.start,
          decl.normalizedName,
          document.version,
        ),
      );
    }

    return lenses;
  }

  async resolveCodeLens(
    codeLens: vscode.CodeLens,
    token: vscode.CancellationToken,
  ): Promise<vscode.CodeLens> {
    if (token?.isCancellationRequested || !(codeLens instanceof GxCodeLens)) {
      return codeLens;
    }

    if (codeLens.kind === "subroutine") {
      return this.resolveSubroutineCodeLens(codeLens, token);
    }

    return this.resolveObjectCodeLens(codeLens, token);
  }

  private resolveSubroutineCodeLens(
    codeLens: GxCodeLens,
    token: vscode.CancellationToken,
  ): vscode.CodeLens {
    const uriKey = codeLens.documentUri.toString();
    const openDoc = vscode.workspace.textDocuments.find(
      (doc) => doc.uri.toString() === uriKey,
    );
    const index = openDoc
      ? getSubroutineIndex(openDoc, token)
      : getCachedSubroutineIndex(codeLens.documentUri, codeLens.documentVersion);

    if (token?.isCancellationRequested) {
      return codeLens;
    }

    const key = codeLens.normalizedName ?? codeLens.symbolName.toLowerCase();
    const calls = index?.callsByName.get(key) ?? [];
    const locations = calls.map((call) => call.location);

    codeLens.command = {
      title: formatReferenceCount(locations.length),
      command: "gx.showReferences",
      arguments: [
        codeLens.symbolName,
        codeLens.documentUri,
        codeLens.anchorPosition,
        locations,
      ],
    };

    return codeLens;
  }

  private async resolveObjectCodeLens(
    codeLens: GxCodeLens,
    token: vscode.CancellationToken,
  ): Promise<vscode.CodeLens> {
    const objName = codeLens.symbolName;
    if (!objName) {
      return codeLens;
    }

    // Use cache (5 minute ttl) to avoid hammering during scrolling/typing
    const cached = this.refCache.get(objName);
    if (cached && Date.now() - cached.time < REF_CACHE_TTL_MS) {
      codeLens.command = {
        title: formatReferenceCount(cached.count),
        command: "gx.showReferences",
        arguments: [objName, codeLens.documentUri, codeLens.anchorPosition],
      };
      return codeLens;
    }

    try {
      const results = await this.provider.queryObjects(
        `usedby:${objName}`,
        1,
        15000,
      );
      if (token?.isCancellationRequested) {
        return codeLens;
      }

      const count =
        results && results.count !== undefined
          ? results.count
          : results?.results?.length || 0;
      this.refCache.set(objName, { count, time: Date.now() });

      codeLens.command = {
        title: formatReferenceCount(count),
        command: "gx.showReferences",
        arguments: [objName, codeLens.documentUri, codeLens.anchorPosition],
      };
    } catch {
      codeLens.command = {
        title: "0 references",
        command: "",
      };
    }

    return codeLens;
  }

  public dispose(): void {
    this._disposed = true;
    if (this._refreshTimer !== undefined) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = undefined;
    }
    for (const d of this._disposables) {
      d.dispose();
    }
    this._onDidChangeCodeLenses.dispose();
  }
}
