import * as vscode from "vscode";
import { Logger } from "./utils/Logger";
import {
  nativeFunctions,
  keywords,
  dataTypes,
  ruleKeywords,
} from "./gxNativeFunctions";
import { GxFileSystemProvider } from "./gxFileSystem";
import { GxUriParser } from "./utils/GxUriParser";
import {
  getObjectVariables,
  resolveVariableMembers,
  getStructureFields,
  invalidateStructureCache,
} from "./gxMemberResolver";
import { isAbortError, toAbortSignal } from "./utils/cancellation";
import {
  hasMcpFailureFlag,
  isMcpSuccessResponse,
} from "./utils/McpResponseStatus";

interface CachedQueryEntry {
  readonly response: any;
  readonly expiresAt: number;
}

export class GxCompletionItemProvider
  implements vscode.CompletionItemProvider, vscode.Disposable
{
  public static readonly QUERY_CACHE_TTL_MS = 30000;
  public static readonly QUERY_CACHE_MAX_ENTRIES = 100;

  private varCache = new Map<string, any[]>();
  private queryCache = new Map<string, CachedQueryEntry>();
  private readonly _disposables: vscode.Disposable[] = [];
  private _cacheGeneration = 0;

  constructor(
    private readonly provider: GxFileSystemProvider,
    private readonly getPart?: (uri: vscode.Uri) => string,
  ) {
    const cacheManager = this.provider?.cache;
    if (cacheManager) {
      if (typeof cacheManager.onDidInvalidateSignatures === "function") {
        this._disposables.push(
          cacheManager.onDidInvalidateSignatures(() => {
            this.clearCache();
          }),
        );
      }
      if (typeof cacheManager.onDidInvalidateSymbols === "function") {
        this._disposables.push(
          cacheManager.onDidInvalidateSymbols(() => {
            this.clearCache();
          }),
        );
      }
    }
  }

  public clearCache(): void {
    this._cacheGeneration++;
    this.varCache.clear();
    this.queryCache.clear();
    if (this.provider) {
      invalidateStructureCache(undefined, this.provider);
    }
  }

  public dispose(): void {
    while (this._disposables.length > 0) {
      this._disposables.pop()?.dispose();
    }
    this.clearCache();
  }

  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    _context: vscode.CompletionContext,
  ): Promise<vscode.CompletionItem[] | vscode.CompletionList> {
    if (token?.isCancellationRequested) {
      return [];
    }

    const { signal, dispose } = toAbortSignal(token);
    try {
      const part = this.getPart ? this.getPart(document.uri) : "Source";
      const lineText = document.lineAt(position).text;
      const lineUntilCursor = lineText.substring(0, position.character);

      Logger.info(`[GxCompletion] Part: ${part}, Line: "${lineText}"`);

      // 1. Check for Member Access (e.g., &var. or &var.pa) before part-level items
      const memberMatch = lineUntilCursor.match(
        /&([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]*)$/,
      );
      if (memberMatch) {
        return await this.provideMemberCompletion(
          document,
          memberMatch[1],
          memberMatch[2],
          token,
        );
      }

      // 2. Explicit part-scoped non-member completion dispatch
      if (part === "Variables") {
        return await this.provideVariablesPartCompletion(
          document,
          position,
          lineUntilCursor,
          token,
          signal,
        );
      }

      if (part === "Rules") {
        return await this.provideRulesPartCompletion(
          document,
          position,
          token,
          signal,
        );
      }

      return await this.provideSourcePartCompletion(
        document,
        position,
        token,
        signal,
      );
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested) {
        return [];
      }
      throw e;
    } finally {
      dispose();
    }
  }

  private async provideMemberCompletion(
    document: vscode.TextDocument,
    varName: string,
    partial: string,
    token: vscode.CancellationToken,
  ): Promise<vscode.CompletionItem[]> {
    const items: vscode.CompletionItem[] = [];
    const objName = this.getObjName(document);
    const resolved = await resolveVariableMembers(
      this.provider,
      objName,
      varName,
      partial,
      this.varCache,
    );
    if (token?.isCancellationRequested) {
      return [];
    }

    if (resolved) {
      // SDT / Transaction Structure Completion (fields first)
      for (const field of resolved.fields) {
        const item = new vscode.CompletionItem(
          field.name,
          vscode.CompletionItemKind.Field,
        );
        item.detail = `(Field) ${field.type}${field.isCollection ? " Collection" : ""}`;
        item.sortText = `000_${field.name}`; // Fields first
        items.push(item);
      }

      // Standard Methods
      for (const m of resolved.methods) {
        const item = new vscode.CompletionItem(
          m.name,
          vscode.CompletionItemKind.Method,
        );
        item.detail = `${m.name}${m.parameters}: ${m.returnType}`;
        item.documentation = new vscode.MarkdownString(m.description);
        item.insertText = new vscode.SnippetString(m.snippet || m.name);
        item.sortText = `002_${m.name}`; // Methods after fields
        items.push(item);
      }
    }
    return items;
  }

  private async provideVariablesPartCompletion(
    document: vscode.TextDocument,
    position: vscode.Position,
    lineUntilCursor: string,
    token: vscode.CancellationToken,
    signal: AbortSignal | undefined,
  ): Promise<vscode.CompletionItem[]> {
    const items: vscode.CompletionItem[] = [];
    const isAfterColon = lineUntilCursor.includes(":");
    if (isAfterColon) {
      // Suggest Data Types
      for (const type of dataTypes) {
        const item = new vscode.CompletionItem(
          type.name,
          vscode.CompletionItemKind.Struct,
        );
        item.detail = type.description;
        item.insertText = new vscode.SnippetString(type.snippet || type.name);
        item.sortText = `000_${type.name}`;
        items.push(item);
      }

      // Suggest SDTs/Transactions (fetch via Search if word at position is long enough)
      const wordRange = document.getWordRangeAtPosition(position);
      const word = wordRange ? document.getText(wordRange) : "";
      if (word && word.length >= 2) {
        if (token?.isCancellationRequested) {
          return [];
        }
        try {
          const sdtResults = await this.queryObjectsCached(
            `(type:SDT or type:Transaction or type:Domain) ${word}`,
            15,
            signal,
          );
          if (token?.isCancellationRequested) {
            return [];
          }
          if (sdtResults && sdtResults.results) {
            for (const res of sdtResults.results) {
              const item = new vscode.CompletionItem(
                res.name,
                vscode.CompletionItemKind.Class,
              );
              item.detail = `(External Type) ${res.type}`;
              item.sortText = `005_${res.name}`;
              items.push(item);
            }
          }
        } catch (e) {
          if (isAbortError(e) || token?.isCancellationRequested) {
            return [];
          }
          Logger.debug(
            `[Nexus IDE] SDT/Transaction/Domain lookup failed for "${word}": ${e}`,
          );
        }
      }
    }
    return items;
  }

  private async provideRulesPartCompletion(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    signal: AbortSignal | undefined,
  ): Promise<vscode.CompletionItem[]> {
    const items: vscode.CompletionItem[] = [];

    // 1. Rule keywords (top priority)
    for (const rule of ruleKeywords) {
      const item = new vscode.CompletionItem(
        rule.name,
        vscode.CompletionItemKind.Keyword,
      );
      item.detail = rule.description;
      item.insertText = new vscode.SnippetString(rule.snippet || rule.name);
      item.sortText = `000_${rule.name}`;
      items.push(item);
    }

    // 2. Native functions
    this.appendNativeFunctions(items);

    // 3. Local variables and KB attributes (fetched concurrently, once)
    const objName = this.getObjName(document);
    const range = document.getWordRangeAtPosition(position);
    const word = range ? document.getText(range) : "";
    const shouldQueryAttributes = Boolean(
      range && word.length >= 2 && !word.startsWith("&"),
    );

    const variablesPromise = this.getVariables(objName);
    const attrResultsPromise = shouldQueryAttributes
      ? this.queryObjectsCached(`type:Attribute ${word}`, 15, signal)
      : Promise.resolve(undefined);

    const [variables, attrResults] = await Promise.all([
      variablesPromise,
      attrResultsPromise,
    ]);

    if (token?.isCancellationRequested) {
      return [];
    }

    this.appendVariables(items, variables);

    if (shouldQueryAttributes) {
      this.appendAttributeItems(items, attrResults, false, undefined);
    }

    return items;
  }

  private async provideSourcePartCompletion(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    signal: AbortSignal | undefined,
  ): Promise<vscode.CompletionItem[]> {
    const items: vscode.CompletionItem[] = [];

    // 1. Context Detection: Are we inside a For Each? Detection of Base Table.
    let isInsideForEach = false;
    let baseTable: string | undefined;
    for (let i = position.line; i >= 0; i--) {
      const line = document.lineAt(i).text;
      const forEachMatch = line.match(/for each\s+([a-zA-Z0-9_]+)/i);
      if (forEachMatch) {
        isInsideForEach = true;
        baseTable = forEachMatch[1];
        break;
      }
      if (line.toLowerCase().includes("for each")) {
        isInsideForEach = true;
        break;
      }
      if (line.toLowerCase().includes("endfor") && i !== position.line) break;
    }

    // 2. Native Functions and Procedural Keywords
    this.appendNativeFunctions(items);

    for (const kw of keywords) {
      const item = new vscode.CompletionItem(
        kw.name,
        vscode.CompletionItemKind.Snippet,
      );
      item.insertText = new vscode.SnippetString(kw.snippet);
      items.push(item);
    }

    // 3. Local Variables and Attributes (run independent lookups concurrently)
    const objName = this.getObjName(document);
    const range = document.getWordRangeAtPosition(position);
    const word = range ? document.getText(range) : "";
    const shouldQueryAttributes =
      Boolean(range || isInsideForEach) &&
      (isInsideForEach || (word.length >= 2 && !word.startsWith("&")));

    const variablesPromise = this.getVariables(objName);
    const attrResultsPromise = shouldQueryAttributes
      ? this.queryObjectsCached(
          `type:Attribute ${word}`,
          isInsideForEach ? 30 : 15,
          signal,
        )
      : Promise.resolve(undefined);

    const [variables, attrResults] = await Promise.all([
      variablesPromise,
      attrResultsPromise,
    ]);

    if (token?.isCancellationRequested) {
      return [];
    }

    this.appendVariables(items, variables);

    if (shouldQueryAttributes) {
      this.appendAttributeItems(items, attrResults, isInsideForEach, baseTable);

      // Extra: Fetch attributes directly from base table if search didn't catch them
      if (
        baseTable &&
        items.filter((it) => it.detail?.includes("(Base Attribute)")).length ===
          0
      ) {
        if (token?.isCancellationRequested) {
          return [];
        }
        try {
          const { fields } = await getStructureFields(this.provider, baseTable);
          if (token?.isCancellationRequested) {
            return [];
          }
          for (const attr of fields) {
            if (
              word &&
              !attr.name.toLowerCase().startsWith(word.toLowerCase())
            ) {
              continue;
            }
            const item = new vscode.CompletionItem(
              attr.name,
              vscode.CompletionItemKind.Property,
            );
            item.detail = `(Base Attribute) ${attr.type}`;
            item.sortText = `000_000_${attr.name}`;
            item.preselect = true;
            items.push(item);
          }
        } catch (e) {
          if (isAbortError(e) || token?.isCancellationRequested) {
            return [];
          }
          Logger.debug(
            `[Nexus IDE] Base table attribute lookup failed for "${baseTable}": ${e}`,
          );
        }
      }
    }

    return items;
  }

  private appendNativeFunctions(items: vscode.CompletionItem[]): void {
    for (const func of nativeFunctions) {
      const item = new vscode.CompletionItem(
        func.name,
        vscode.CompletionItemKind.Function,
      );
      item.detail = `(Native) ${func.name}${func.parameters}`;
      item.documentation = new vscode.MarkdownString(
        `${func.description}\n\n**Example:** \`${func.example}\``,
      );
      item.insertText = new vscode.SnippetString(func.snippet || func.name);
      item.sortText = `003_${func.name}`;
      items.push(item);
    }
  }

  private appendVariables(
    items: vscode.CompletionItem[],
    variables: any[],
  ): void {
    for (const v of variables) {
      const item = new vscode.CompletionItem(
        `&${v.name}`,
        vscode.CompletionItemKind.Variable,
      );
      item.detail = `${v.type}(${v.length})`;
      item.sortText = `001_${v.name}`; // Variables after fields / rule keywords
      items.push(item);
    }
  }

  private appendAttributeItems(
    items: vscode.CompletionItem[],
    attrResults: any,
    isInsideForEach: boolean,
    baseTable: string | undefined,
  ): void {
    if (!attrResults || !attrResults.results) {
      return;
    }
    for (const attr of attrResults.results) {
      const item = new vscode.CompletionItem(
        attr.name,
        vscode.CompletionItemKind.Property,
      );
      const typeInfo = `${attr.dataType}(${attr.length}${attr.decimals > 0 ? "," + attr.decimals : ""})`;
      item.detail = `(Attribute) ${typeInfo}`;

      const doc = new vscode.MarkdownString();
      if (attr.description) doc.appendMarkdown(`*${attr.description}*\n\n`);
      if (attr.table) doc.appendMarkdown(`**Base Table:** ${attr.table}\n\n`);
      item.documentation = doc;

      if (isInsideForEach) {
        item.preselect = true;
        // Even higher priority if it belongs to the detected base table
        if (
          baseTable &&
          attr.table?.toLowerCase() === baseTable.toLowerCase()
        ) {
          item.sortText = `000_000_${attr.name}`;
          item.detail = `(Base Attribute) ${typeInfo}`;
        } else {
          item.sortText = `000_001_${attr.name}`;
        }
      }
      items.push(item);
    }
  }

  private normalizeQueryCacheKey(query: string, limit: number): string {
    return `${query.trim().replace(/\s+/g, " ").toLowerCase()}::${limit}`;
  }

  private isCacheableQueryResponse(response: unknown): boolean {
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      return false;
    }
    if (hasMcpFailureFlag(response)) {
      return false;
    }
    const payload = response as Record<string, unknown>;
    if (payload.status !== undefined && !isMcpSuccessResponse(payload)) {
      return false;
    }
    return Array.isArray(payload.results) && payload.results.length > 0;
  }

  private async queryObjectsCached(
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<any> {
    if (signal?.aborted) {
      return undefined;
    }

    const cacheKey = this.normalizeQueryCacheKey(query, limit);
    const now = Date.now();
    const cached = this.queryCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        return cached.response;
      }
      this.queryCache.delete(cacheKey);
    }

    const generation = this._cacheGeneration;
    const response = await this.provider.queryObjects(
      query,
      limit,
      15000,
      undefined,
      signal,
    );

    if (
      !signal?.aborted &&
      generation === this._cacheGeneration &&
      this.isCacheableQueryResponse(response)
    ) {
      if (this.queryCache.has(cacheKey)) {
        this.queryCache.delete(cacheKey);
      } else if (
        this.queryCache.size >= GxCompletionItemProvider.QUERY_CACHE_MAX_ENTRIES
      ) {
        const pruneNow = Date.now();
        for (const [key, entry] of this.queryCache) {
          if (entry.expiresAt <= pruneNow) {
            this.queryCache.delete(key);
          }
        }
        while (
          this.queryCache.size >=
          GxCompletionItemProvider.QUERY_CACHE_MAX_ENTRIES
        ) {
          const oldestKey = this.queryCache.keys().next().value;
          if (oldestKey === undefined) break;
          this.queryCache.delete(oldestKey);
        }
      }
      this.queryCache.set(cacheKey, {
        response,
        expiresAt: Date.now() + GxCompletionItemProvider.QUERY_CACHE_TTL_MS,
      });
    }

    return response;
  }

  private getObjName(document: vscode.TextDocument): string {
    return GxUriParser.getObjectName(document.uri);
  }

  private async getVariables(objName: string): Promise<any[]> {
    return getObjectVariables(this.provider, objName, this.varCache);
  }
}
