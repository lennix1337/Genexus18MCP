import * as vscode from "vscode";
import {
  COMMAND_INDEX_KB,
  COMMAND_SEARCH_KB_SOURCE,
  COMMAND_SEARCH_KB_SOURCE_CANCEL,
  COMMAND_SEARCH_KB_SOURCE_LOAD_MORE,
  COMMAND_SEARCH_KB_SOURCE_OPEN_HIT,
  CONTEXT_SOURCE_SEARCH_RUNNING,
  VIEW_SOURCE_SEARCH,
} from "./constants";
import {
  DEFAULT_SOURCE_SEARCH_MAX_RESULTS,
  GxFileSystemProvider,
  GxSourceSearchHit,
  GxSourceSearchResult,
  GxSourceSearchScope,
} from "./gxFileSystem";
import { GxShadowService } from "./gxShadowService";
import { isAbortError } from "./utils/cancellation";
import { GxUriParser } from "./utils/GxUriParser";
import { Logger } from "./utils/Logger";
import { formatMcpErrorMessage } from "./utils/McpErrorFormatter";

export const ALL_SOURCE_SEARCH_SCOPES: readonly GxSourceSearchScope[] = [
  "source",
  "rules",
  "conditions",
  "events",
  "webForm",
  "layout",
];

export const SOURCE_SEARCH_TYPE_FILTERS: readonly string[] = [
  "Procedure",
  "WebPanel",
  "Transaction",
  "DataProvider",
  "SDPanel",
  "SDT",
  "DataView",
  "Table",
  "Attribute",
  "Domain",
];

const PLACEHOLDER_PREFIX = "// GXMCP_PLACEHOLDER:";

const PART_DISPLAY_MAP: Record<string, string> = {
  source: "Source",
  rules: "Rules",
  conditions: "Conditions",
  events: "Events",
  webform: "WebForm",
  layout: "Layout",
  variables: "Variables",
  structure: "Structure",
  indexes: "Indexes",
};

export function normalizeGxPartName(rawPart?: string): string {
  const trimmed = typeof rawPart === "string" ? rawPart.trim() : "";
  if (!trimmed) {
    return "Source";
  }
  const mapped = PART_DISPLAY_MAP[trimmed.toLowerCase()];
  if (mapped) {
    return mapped;
  }
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export type GxSourceSearchStatus =
  | "idle"
  | "searching"
  | "loadingMore"
  | "completed"
  | "partial"
  | "indexCold"
  | "reindexing"
  | "cancelled"
  | "error";

export interface GxSourceSearchFilterState {
  caseSensitive: boolean;
  includeComments: boolean;
  scope: GxSourceSearchScope[];
  typeFilter?: string;
  maxResults: number;
}

export interface GxSourceSearchGroup {
  key: string;
  objectName: string;
  type: string;
  part: string;
  hits: GxSourceSearchHit[];
}

export class GxSourceSearchStatusItem extends vscode.TreeItem {
  public readonly kind = "status" as const;

  constructor(
    label: string,
    options?: {
      description?: string;
      tooltip?: string;
      icon?: string;
      command?: vscode.Command;
      contextValue?: string;
    },
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = options?.description;
    this.tooltip = options?.tooltip ?? label;
    if (options?.icon) {
      this.iconPath = new vscode.ThemeIcon(options.icon);
    }
    if (options?.command) {
      this.command = options.command;
    }
    this.contextValue = options?.contextValue ?? "gx_source_search_status";
  }
}

export class GxSourceSearchGroupItem extends vscode.TreeItem {
  public readonly kind = "group" as const;

  constructor(public readonly group: GxSourceSearchGroup) {
    const matchCount = group.hits.length;
    const matchWord = matchCount === 1 ? "match" : "matches";
    super(
      `${group.objectName} (${group.part})`,
      vscode.TreeItemCollapsibleState.Expanded,
    );
    this.id = `gx-source-search-group:${group.key}`;
    this.description = `${group.type} · ${matchCount} ${matchWord}`;
    this.tooltip = `${group.type}: ${group.objectName} (${group.part}) — ${matchCount} ${matchWord}`;
    this.iconPath = new vscode.ThemeIcon("file-code");
    this.contextValue = "gx_source_search_group";
  }
}

export class GxSourceSearchHitItem extends vscode.TreeItem {
  public readonly kind = "hit" as const;

  constructor(
    public readonly hit: GxSourceSearchHit,
    public readonly groupKey: string,
    indexInGroup: number,
  ) {
    const preview = hit.lineText.trim() || "(empty line)";
    super(`${hit.lineNumber}: ${preview}`, vscode.TreeItemCollapsibleState.None);
    this.id = `gx-source-search-hit:${groupKey}:${hit.lineNumber}:${indexInGroup}`;
    this.tooltip = buildHitTooltip(hit);
    this.iconPath = new vscode.ThemeIcon("search");
    this.contextValue = "gx_source_search_hit";
    this.command = {
      command: COMMAND_SEARCH_KB_SOURCE_OPEN_HIT,
      title: "Open Match",
      arguments: [hit],
    };
  }
}

export class GxSourceSearchLoadMoreItem extends vscode.TreeItem {
  public readonly kind = "loadMore" as const;

  constructor(
    public readonly nextCursor: string,
    description?: string,
  ) {
    super("Load More Results", vscode.TreeItemCollapsibleState.None);
    this.id = "gx-source-search-load-more";
    this.description = description;
    this.tooltip = "Resume the KB source search using the next cursor";
    this.iconPath = new vscode.ThemeIcon("ellipsis");
    this.contextValue = "gx_source_search_load_more";
    this.command = {
      command: COMMAND_SEARCH_KB_SOURCE_LOAD_MORE,
      title: "Load More Results",
    };
  }
}

export type GxSourceSearchNode =
  | GxSourceSearchStatusItem
  | GxSourceSearchGroupItem
  | GxSourceSearchHitItem
  | GxSourceSearchLoadMoreItem;

function buildHitTooltip(hit: GxSourceSearchHit): vscode.MarkdownString {
  const canonicalPart = normalizeGxPartName(hit.part);
  const md = new vscode.MarkdownString();
  md.appendMarkdown(
    `**${hit.objectName}** (${hit.type} · ${canonicalPart}) — Line ${hit.lineNumber}`,
  );

  const lines: string[] = [];
  if (Array.isArray(hit.contextBefore)) {
    lines.push(...hit.contextBefore);
  }
  lines.push(hit.lineText);
  if (Array.isArray(hit.contextAfter)) {
    lines.push(...hit.contextAfter);
  }

  if (lines.length > 0) {
    md.appendCodeblock(lines.join("\n"), "genexus");
  }
  return md;
}

export type GxSourceSearchFileSystem = Pick<
  GxFileSystemProvider,
  "searchSource" | "beginInteractiveHydration" | "endInteractiveHydration" | "callMcpTool"
>;

export type GxSourceSearchShadowService = Pick<
  GxShadowService,
  "isPlaceholder"
> & {
  hydrateOpenedFile: (
    ...args: Parameters<GxShadowService["hydrateOpenedFile"]>
  ) => Promise<unknown>;
};

export class GxSourceSearchProvider
  implements vscode.TreeDataProvider<GxSourceSearchNode>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    GxSourceSearchNode | undefined | void
  >();
  public readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private _treeView?: vscode.TreeView<GxSourceSearchNode>;
  private _query = "";
  private _status: GxSourceSearchStatus = "idle";
  private _statusMessage?: string;
  private _statusHint?: string;
  private _nextCursor?: string;
  private _scannedObjects?: number;
  private _totalObjects?: number;
  private _indexStatus?: string;
  private _incompleteReason?: string;
  private _progress?: number;

  private _filters: GxSourceSearchFilterState = {
    caseSensitive: false,
    includeComments: false,
    scope: [],
    typeFilter: undefined,
    maxResults: DEFAULT_SOURCE_SEARCH_MAX_RESULTS,
  };

  private _hits: GxSourceSearchHit[] = [];
  private _hitKeys = new Set<string>();
  private _groups: GxSourceSearchGroup[] = [];
  private _groupByKey = new Map<string, GxSourceSearchGroup>();

  private _searchGeneration = 0;
  private _abortController?: AbortController;

  constructor(
    private readonly _provider: GxSourceSearchFileSystem,
    private readonly _shadowService?: GxSourceSearchShadowService,
  ) {}

  public bindTreeView(treeView: vscode.TreeView<GxSourceSearchNode>): void {
    this._treeView = treeView;
    this.syncTreeViewChrome();
  }

  public get query(): string {
    return this._query;
  }

  public get status(): GxSourceSearchStatus {
    return this._status;
  }

  public get filters(): Readonly<GxSourceSearchFilterState> {
    return {
      ...this._filters,
      scope: [...this._filters.scope],
    };
  }

  public get hits(): readonly GxSourceSearchHit[] {
    return this._hits;
  }

  public get groups(): readonly GxSourceSearchGroup[] {
    return this._groups;
  }

  public get nextCursor(): string | undefined {
    return this._nextCursor;
  }

  public get isRunning(): boolean {
    return this._status === "searching" || this._status === "loadingMore";
  }

  public getTreeItem(element: GxSourceSearchNode): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: GxSourceSearchNode): GxSourceSearchNode[] {
    if (!element) {
      return this.getRootChildren();
    }

    if (element.kind === "group") {
      return element.group.hits.map(
        (hit, index) => new GxSourceSearchHitItem(hit, element.group.key, index),
      );
    }

    return [];
  }

  private getRootChildren(): GxSourceSearchNode[] {
    if (this._status === "idle") {
      return [];
    }

    const nodes: GxSourceSearchNode[] = [];

    if (this._status === "searching") {
      nodes.push(
        new GxSourceSearchStatusItem(
          `Searching KB for "${this._query}"...`,
          {
            description: "Click to cancel",
            tooltip: "KB source search in progress. Click to cancel.",
            icon: "sync~spin",
            command: {
              command: COMMAND_SEARCH_KB_SOURCE_CANCEL,
              title: "Cancel KB Source Search",
            },
            contextValue: "gx_source_search_running",
          },
        ),
      );
      return nodes;
    }

    if (this._status === "indexCold") {
      nodes.push(
        new GxSourceSearchStatusItem("KB index is cold — click to index KB", {
          description: this._statusHint ?? "Index required before searching source",
          tooltip:
            this._statusHint ??
            "The Knowledge Base search index has not been built yet. Run Index KB and retry.",
          icon: "warning",
          command: {
            command: COMMAND_INDEX_KB,
            title: "Index KB",
          },
          contextValue: "gx_source_search_index_cold",
        }),
      );
      return nodes;
    }

    if (this._status === "reindexing") {
      const pct =
        this._progress !== undefined ? ` (${Math.round(this._progress)}%)` : "";
      nodes.push(
        new GxSourceSearchStatusItem(
          `KB is reindexing${pct} — click to retry`,
          {
            description: this._statusHint ?? "Search will be available once indexing completes",
            tooltip:
              this._statusHint ??
              "The Knowledge Base index is currently rebuilding. Click to retry the search.",
            icon: "sync~spin",
            command: {
              command: COMMAND_SEARCH_KB_SOURCE,
              title: "Retry KB Source Search",
              arguments: [this._query],
            },
            contextValue: "gx_source_search_reindexing",
          },
        ),
      );
      return nodes;
    }

    if (this._status === "error") {
      nodes.push(
        new GxSourceSearchStatusItem(
          this._statusMessage ?? "KB Source Search failed",
          {
            description: "Click to retry",
            tooltip: this._statusMessage ?? "KB Source Search failed",
            icon: "error",
            command: {
              command: COMMAND_SEARCH_KB_SOURCE,
              title: "Retry KB Source Search",
              arguments: [this._query],
            },
            contextValue: "gx_source_search_error",
          },
        ),
      );
      return nodes;
    }

    if (this._status === "cancelled" && this._hits.length === 0) {
      nodes.push(
        new GxSourceSearchStatusItem(`Search cancelled for "${this._query}"`, {
          description: "Click to run again",
          tooltip: "The KB source search was cancelled before results arrived.",
          icon: "circle-slash",
          command: {
            command: COMMAND_SEARCH_KB_SOURCE,
            title: "Search KB Source",
            arguments: [this._query],
          },
          contextValue: "gx_source_search_cancelled",
        }),
      );
      return nodes;
    }

    if (this._status === "partial") {
      const progressText = this.formatScannedProgress();
      const reasonSuffix = this._incompleteReason
        ? ` (${this._incompleteReason})`
        : this._indexStatus && this._indexStatus.toLowerCase() !== "ready"
          ? ` (index: ${this._indexStatus})`
          : "";
      const label = `Partial scan${reasonSuffix}`;
      const description =
        progressText ||
        (this._nextCursor
          ? "More objects remaining — load more results"
          : "Scan did not cover the full KB");
      nodes.push(
        new GxSourceSearchStatusItem(label, {
          description,
          tooltip:
            this._statusHint ??
            "The scan stopped before covering all objects. Zero or few matches do not mean the text is absent.",
          icon: "warning",
          command: this._nextCursor
            ? {
                command: COMMAND_SEARCH_KB_SOURCE_LOAD_MORE,
                title: "Load More Results",
              }
            : undefined,
          contextValue: "gx_source_search_partial",
        }),
      );
    }

    for (const group of this._groups) {
      nodes.push(new GxSourceSearchGroupItem(group));
    }

    if (this._status === "completed" && this._hits.length === 0) {
      nodes.push(
        new GxSourceSearchStatusItem(`No matches found for "${this._query}"`, {
          description: this.formatActiveFiltersSummary() || undefined,
          tooltip: `No matching lines were found in the Knowledge Base for "${this._query}".`,
          icon: "info",
          contextValue: "gx_source_search_empty",
        }),
      );
    }

    if (this._status === "loadingMore") {
      nodes.push(
        new GxSourceSearchStatusItem("Loading more results...", {
          description: "Click to cancel",
          icon: "sync~spin",
          command: {
            command: COMMAND_SEARCH_KB_SOURCE_CANCEL,
            title: "Cancel KB Source Search",
          },
          contextValue: "gx_source_search_loading_more",
        }),
      );
    } else if (this._nextCursor) {
      nodes.push(
        new GxSourceSearchLoadMoreItem(
          this._nextCursor,
          this.formatScannedProgress() || `${this._hits.length} loaded`,
        ),
      );
    }

    return nodes;
  }

  public async promptAndSearch(initialQuery?: string): Promise<void> {
    if (typeof initialQuery === "string" && initialQuery.trim().length > 0) {
      await this.revealView();
      await this.search(initialQuery.trim());
      return;
    }

    const defaultValue = this.getDefaultPromptValue();
    const input = await vscode.window.showInputBox({
      title: "Search KB Source",
      prompt:
        "Enter a text or regex pattern to search across all Knowledge Base source code",
      placeHolder: "e.g. CustomerId, For Each, error\\(",
      value: defaultValue,
    });

    if (input === undefined) {
      return;
    }

    const trimmed = input.trim();
    if (!trimmed) {
      return;
    }

    await this.revealView();
    await this.search(trimmed);
  }

  public async search(
    pattern: string,
    overrides?: Partial<GxSourceSearchFilterState>,
  ): Promise<void> {
    const trimmed = typeof pattern === "string" ? pattern.trim() : "";
    if (!trimmed) {
      return;
    }

    if (overrides) {
      this._filters = {
        ...this._filters,
        ...overrides,
        scope: overrides.scope ? [...overrides.scope] : [...this._filters.scope],
      };
    }

    const generation = this.beginNewRequest();
    const controller = new AbortController();
    this._abortController = controller;

    this._query = trimmed;
    this._status = "searching";
    this._statusMessage = undefined;
    this._statusHint = undefined;
    this._nextCursor = undefined;
    this._scannedObjects = undefined;
    this._totalObjects = undefined;
    this._indexStatus = undefined;
    this._incompleteReason = undefined;
    this._progress = undefined;
    this.resetHits();
    this.setRunningContext(true);
    this.refreshView();

    try {
      const result = await this._provider.searchSource(
        {
          pattern: this._query,
          caseSensitive: this._filters.caseSensitive,
          includeComments: this._filters.includeComments,
          typeFilter: this._filters.typeFilter,
          scope: this._filters.scope.length > 0 ? this._filters.scope : undefined,
          maxResults: this._filters.maxResults,
        },
        undefined,
        controller.signal,
      );

      if (generation !== this._searchGeneration || controller.signal.aborted) {
        return;
      }

      this.applySearchResult(result, false);
    } catch (error) {
      if (generation !== this._searchGeneration) {
        return;
      }

      if (isAbortError(error) || controller.signal.aborted) {
        this._status = "cancelled";
        this._statusMessage = undefined;
      } else {
        const message = formatMcpErrorMessage("KB Source Search failed", error);
        Logger.error(`[GxSourceSearch] ${message}`);
        this._status = "error";
        this._statusMessage = message;
      }
    } finally {
      if (generation === this._searchGeneration) {
        this._abortController = undefined;
        this.setRunningContext(false);
        this.refreshView();
      }
    }
  }

  public async loadMore(): Promise<void> {
    if (this.isRunning || !this._query || !this._nextCursor) {
      return;
    }

    const cursorToUse = this._nextCursor;
    const previousStatus = this._status;
    const generation = this.beginNewRequest();
    const controller = new AbortController();
    this._abortController = controller;

    this._status = "loadingMore";
    this.setRunningContext(true);
    this.refreshView();

    try {
      const result = await this._provider.searchSource(
        {
          pattern: this._query,
          caseSensitive: this._filters.caseSensitive,
          includeComments: this._filters.includeComments,
          typeFilter: this._filters.typeFilter,
          scope: this._filters.scope.length > 0 ? this._filters.scope : undefined,
          maxResults: this._filters.maxResults,
          cursor: cursorToUse,
        },
        undefined,
        controller.signal,
      );

      if (generation !== this._searchGeneration || controller.signal.aborted) {
        return;
      }

      this.applySearchResult(result, true);
    } catch (error) {
      if (generation !== this._searchGeneration) {
        return;
      }

      if (isAbortError(error) || controller.signal.aborted) {
        this._status =
          previousStatus === "partial" || Boolean(this._nextCursor)
            ? "partial"
            : "completed";
      } else {
        const message = formatMcpErrorMessage("Load more search results failed", error);
        Logger.error(`[GxSourceSearch] ${message}`);
        this._status = "error";
        this._statusMessage = message;
      }
    } finally {
      if (generation === this._searchGeneration) {
        this._abortController = undefined;
        this.setRunningContext(false);
        this.refreshView();
      }
    }
  }

  public cancelSearch(): void {
    if (!this._abortController && !this.isRunning) {
      return;
    }

    const wasLoadingMore = this._status === "loadingMore";
    this._searchGeneration += 1;
    const controller = this._abortController;
    this._abortController = undefined;
    controller?.abort();

    this._status = wasLoadingMore
      ? this._nextCursor
        ? "partial"
        : "completed"
      : "cancelled";
    this.setRunningContext(false);
    this.refreshView();
  }

  public clearResults(): void {
    this._searchGeneration += 1;
    const controller = this._abortController;
    this._abortController = undefined;
    controller?.abort();

    this._query = "";
    this._status = "idle";
    this._statusMessage = undefined;
    this._statusHint = undefined;
    this._nextCursor = undefined;
    this._scannedObjects = undefined;
    this._totalObjects = undefined;
    this._indexStatus = undefined;
    this._incompleteReason = undefined;
    this._progress = undefined;
    this.resetHits();
    this.setRunningContext(false);
    this.refreshView();
  }

  public async toggleCaseSensitive(): Promise<boolean> {
    this._filters.caseSensitive = !this._filters.caseSensitive;
    if (this._query) {
      await this.search(this._query);
    } else {
      this.refreshView();
    }
    return this._filters.caseSensitive;
  }

  public async setCaseSensitive(enabled: boolean): Promise<void> {
    if (this._filters.caseSensitive === enabled) {
      return;
    }
    this._filters.caseSensitive = enabled;
    if (this._query) {
      await this.search(this._query);
    } else {
      this.refreshView();
    }
  }

  public async setScope(scopes: readonly GxSourceSearchScope[]): Promise<void> {
    const valid = scopes.filter((s): s is GxSourceSearchScope =>
      ALL_SOURCE_SEARCH_SCOPES.includes(s),
    );
    this._filters.scope = Array.from(new Set(valid));
    if (this._query) {
      await this.search(this._query);
    } else {
      this.refreshView();
    }
  }

  public async selectScope(): Promise<void> {
    const items: Array<vscode.QuickPickItem & { scope: GxSourceSearchScope }> =
      ALL_SOURCE_SEARCH_SCOPES.map((scope) => ({
        label: normalizeGxPartName(scope),
        description: scope,
        picked: this._filters.scope.includes(scope),
        scope,
      }));

    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: "Filter KB Source Search Part Scope",
      placeHolder: "Select object parts to search (leave empty for all parts)",
    });

    if (picked === undefined) {
      return;
    }

    await this.setScope(picked.map((item) => item.scope));
  }

  public async setTypeFilter(typeFilter?: string): Promise<void> {
    const trimmed = typeFilter?.trim();
    this._filters.typeFilter = trimmed ? trimmed : undefined;
    if (this._query) {
      await this.search(this._query);
    } else {
      this.refreshView();
    }
  }

  public async selectTypeFilter(): Promise<void> {
    const items: Array<vscode.QuickPickItem & { typeValue?: string }> = [
      {
        label: "All Object Types",
        description: this._filters.typeFilter ? undefined : "Current",
        typeValue: undefined,
      },
      ...SOURCE_SEARCH_TYPE_FILTERS.map((typeName) => ({
        label: typeName,
        description: this._filters.typeFilter === typeName ? "Current" : undefined,
        typeValue: typeName,
      })),
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: "Filter KB Source Search Object Type",
      placeHolder: "Choose an object type to restrict source search",
    });

    if (picked === undefined) {
      return;
    }

    await this.setTypeFilter(picked.typeValue);
  }

  public async openHit(hit: GxSourceSearchHit): Promise<vscode.TextEditor | undefined> {
    if (!hit?.objectName) {
      return undefined;
    }

    const canonicalPart = normalizeGxPartName(hit.part);
    const uri = GxUriParser.toEditorUri(hit.type, hit.objectName, canonicalPart);

    if (uri.scheme === "file" && this._shadowService) {
      const existingDoc = vscode.workspace.textDocuments.find(
        (candidate) => candidate.uri.toString() === uri.toString(),
      );
      const needsHydration =
        this._shadowService.isPlaceholder(uri.fsPath) ||
        Boolean(existingDoc?.getText().startsWith(PLACEHOLDER_PREFIX));

      if (needsHydration) {
        this._provider.beginInteractiveHydration();
        try {
          await this._shadowService.hydrateOpenedFile(
            uri,
            this._provider as GxFileSystemProvider,
            existingDoc?.getText(),
          );
        } catch (error) {
          Logger.error(
            `[GxSourceSearch] Failed to hydrate ${uri.fsPath} before opening match: ${error}`,
          );
        } finally {
          this._provider.endInteractiveHydration();
        }
      }
    }

    let doc = await vscode.workspace.openTextDocument(uri);
    if (
      uri.scheme === "file" &&
      !doc.isDirty &&
      doc.getText().startsWith(PLACEHOLDER_PREFIX)
    ) {
      await vscode.window.showTextDocument(doc, { preserveFocus: false });
      try {
        await vscode.commands.executeCommand("workbench.action.files.revert");
      } catch (error) {
        Logger.debug(`[GxSourceSearch] Revert after hydration failed: ${error}`);
      }
      doc =
        vscode.workspace.textDocuments.find(
          (candidate) => candidate.uri.toString() === uri.toString(),
        ) ?? doc;
    }

    const targetLine = Math.max(
      0,
      Math.min(hit.lineNumber - 1, Math.max(0, doc.lineCount - 1)),
    );
    const range = new vscode.Range(targetLine, 0, targetLine, 0);
    const editor = await vscode.window.showTextDocument(doc, {
      selection: range,
      preserveFocus: false,
    });
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    return editor;
  }

  public dispose(): void {
    this.cancelSearch();
    this._onDidChangeTreeData.dispose();
  }

  private beginNewRequest(): number {
    this._searchGeneration += 1;
    const previous = this._abortController;
    this._abortController = undefined;
    previous?.abort();
    return this._searchGeneration;
  }

  private resetHits(): void {
    this._hits = [];
    this._hitKeys.clear();
    this._groups = [];
    this._groupByKey.clear();
  }

  private appendHits(incoming: readonly GxSourceSearchHit[]): void {
    for (const rawHit of incoming) {
      const canonicalPart = normalizeGxPartName(rawHit.part);
      const hit: GxSourceSearchHit = {
        ...rawHit,
        part: canonicalPart,
      };
      const dedupeKey = `${hit.type.toLowerCase()}::${hit.objectName.toLowerCase()}::${canonicalPart.toLowerCase()}::${hit.lineNumber}::${hit.lineText}`;
      if (this._hitKeys.has(dedupeKey)) {
        continue;
      }
      this._hitKeys.add(dedupeKey);
      this._hits.push(hit);

      const groupKey = `${hit.type.toLowerCase()}:${hit.objectName.toLowerCase()}:${canonicalPart.toLowerCase()}`;
      let group = this._groupByKey.get(groupKey);
      if (!group) {
        group = {
          key: groupKey,
          objectName: hit.objectName,
          type: hit.type,
          part: canonicalPart,
          hits: [],
        };
        this._groupByKey.set(groupKey, group);
        this._groups.push(group);
      }
      group.hits.push(hit);
    }
  }

  private applySearchResult(result: GxSourceSearchResult, append: boolean): void {
    const codeLower = result.code?.toLowerCase();
    if (codeLower === "indexcold") {
      this._status = "indexCold";
      this._statusHint = result.hint;
      this._nextCursor = undefined;
      return;
    }

    if (codeLower === "reindexing") {
      this._status = "reindexing";
      this._statusHint = result.hint;
      this._progress = result.progress;
      this._nextCursor = undefined;
      return;
    }

    if (!append) {
      this.resetHits();
    }

    this.appendHits(result.hits);
    this._nextCursor = result.hasMore ? result.nextCursor : undefined;
    this._scannedObjects = result.scannedObjects;
    this._totalObjects = result.totalObjects;
    this._indexStatus = result.indexStatus;
    this._incompleteReason = result.incompleteReason;
    this._statusHint = result.incompleteHint ?? result.partialHint ?? result.hint;
    this._status = result.partial || result.status === "partial" ? "partial" : "completed";
  }

  private formatScannedProgress(): string {
    if (
      this._scannedObjects !== undefined &&
      this._totalObjects !== undefined &&
      this._totalObjects > 0
    ) {
      return `Scanned ${this._scannedObjects} of ${this._totalObjects} objects`;
    }
    if (this._scannedObjects !== undefined) {
      return `Scanned ${this._scannedObjects} objects`;
    }
    return "";
  }

  private formatActiveFiltersSummary(): string {
    const parts: string[] = [];
    if (this._filters.caseSensitive) {
      parts.push("Match Case");
    }
    if (this._filters.scope.length > 0) {
      parts.push(`Parts: ${this._filters.scope.map(normalizeGxPartName).join(", ")}`);
    }
    if (this._filters.typeFilter) {
      parts.push(`Type: ${this._filters.typeFilter}`);
    }
    return parts.join(" · ");
  }

  private syncTreeViewChrome(): void {
    if (!this._treeView) {
      return;
    }

    const filterSummary = this.formatActiveFiltersSummary();
    if (!this._query) {
      this._treeView.description = filterSummary || undefined;
      this._treeView.message = undefined;
      return;
    }

    const hitCount = this._hits.length;
    const objectCount = this._groups.length;
    const summaryPrefix =
      this._status === "searching"
        ? `Searching "${this._query}"...`
        : `"${this._query}" (${hitCount} ${hitCount === 1 ? "match" : "matches"} in ${objectCount})`;
    this._treeView.description = filterSummary
      ? `${summaryPrefix} · ${filterSummary}`
      : summaryPrefix;
    this._treeView.message = undefined;
  }

  private refreshView(): void {
    this.syncTreeViewChrome();
    this._onDidChangeTreeData.fire();
  }

  private setRunningContext(running: boolean): void {
    try {
      void vscode.commands.executeCommand(
        "setContext",
        CONTEXT_SOURCE_SEARCH_RUNNING,
        running,
      );
    } catch {
      // Ignore in headless/mocked test environments without a command registry.
    }
  }

  private async revealView(): Promise<void> {
    try {
      await vscode.commands.executeCommand(`${VIEW_SOURCE_SEARCH}.focus`);
    } catch {
      // View focus command may be unavailable in unit-test harnesses.
    }
  }

  private getDefaultPromptValue(): string {
    const editor = vscode.window.activeTextEditor;
    if (editor && !editor.selection.isEmpty && editor.selection.isSingleLine) {
      const selected = editor.document.getText(editor.selection).trim();
      if (selected.length > 0 && selected.length <= 120) {
        return selected;
      }
    }
    return this._query;
  }
}
