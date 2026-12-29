import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { GxUriParser } from "./utils/GxUriParser";
import { Logger } from "./utils/Logger";

const TYPE_ICON_FILE: Record<string, string> = {
  Module: "module",
  Folder: "folder",
  Procedure: "procedure",
  WebPanel: "webpanel",
  Transaction: "transaction",
  SDT: "sdt",
  StructuredDataType: "sdt",
  DataProvider: "dataprovider",
  DataView: "dataview",
  Attribute: "attribute",
  Table: "table",
  SDPanel: "sdpanel",
};

const CONTAINER_INDEX_FILE = ".gx_containers.json";
const ROOT_MODULE_GROUP = "root-modules";
const MAIN_PROGRAMS_GROUP = "main-programs";

type ContainerIndexEntry = {
  type: string;
  name: string;
  path: string;
  parentPath?: string;
};

type ContainerMetadata = {
  name: string;
  type: string;
  parentPath: string;
};

type ContainerIndexSnapshot = {
  mtimeMs: number;
  size: number;
  metadataByPath: Map<string, ContainerMetadata>;
  rootMetadataByPath: Map<string, ContainerMetadata>;
  rootModuleNames: Set<string>;
};

type GxTreeItemOptions = {
  label?: string;
  gxTypeOverride?: string;
  groupId?: string;
  isDirectory?: boolean;
};

function createEmptyContainerIndexSnapshot(
  mtimeMs = -1,
  size = -1,
): ContainerIndexSnapshot {
  return {
    mtimeMs,
    size,
    metadataByPath: new Map<string, ContainerMetadata>(),
    rootMetadataByPath: new Map<string, ContainerMetadata>(),
    rootModuleNames: new Set<string>(),
  };
}

function getTypeFromResource(
  uri: vscode.Uri,
  gxTypeOverride?: string,
  isDirectory?: boolean,
): string {
  if (gxTypeOverride) {
    return gxTypeOverride;
  }

  const info = GxUriParser.parse(uri);
  if (info?.type) {
    return info.type;
  }

  if (isDirectory) {
    return "Folder";
  }

  return "Object";
}

export class GxTreeItem extends vscode.TreeItem {
  public readonly groupId?: string;
  private readonly gxTypeOverride?: string;
  private readonly isDirectory: boolean;

  constructor(
    public readonly resourceUri: vscode.Uri,
    collapsibleState: vscode.TreeItemCollapsibleState,
    private readonly extensionUri: vscode.Uri,
    options?: GxTreeItemOptions,
  ) {
    super(resourceUri, collapsibleState);

    this.groupId = options?.groupId;
    this.gxTypeOverride = options?.gxTypeOverride;
    this.isDirectory =
      options?.isDirectory ??
      collapsibleState !== vscode.TreeItemCollapsibleState.None;
    const gxType = getTypeFromResource(
      resourceUri,
      this.gxTypeOverride,
      this.isDirectory,
    );
    const isContainer = collapsibleState !== vscode.TreeItemCollapsibleState.None;
    const label = options?.label ?? path.basename(resourceUri.fsPath || resourceUri.path);

    this.label = label;
    this.tooltip = `[${gxType}] ${label}`;
    this.contextValue = this.groupId ? this.groupId : `gx_${gxType.toLowerCase()}`;
    this.id = this.groupId
      ? `group:${this.groupId}`
      : `node:${(resourceUri.fsPath || resourceUri.path).replace(/\\/g, "/").toLowerCase()}`;

    const iconFile = TYPE_ICON_FILE[gxType];
    if (iconFile) {
      const iconUri = vscode.Uri.joinPath(
        extensionUri,
        "resources",
        `${iconFile}.svg`,
      );
      this.iconPath = { light: iconUri, dark: iconUri };
    } else if (this.groupId === ROOT_MODULE_GROUP) {
      this.iconPath = new vscode.ThemeIcon("file-submodule");
    } else if (this.groupId === MAIN_PROGRAMS_GROUP) {
      this.iconPath = new vscode.ThemeIcon("list-tree");
    }

    if (!isContainer && !this.groupId) {
      this.command = {
        command: "vscode.open",
        title: "Open",
        arguments: [this.resourceUri],
      };
    }
  }

  get isVirtualGroup(): boolean {
    return !!this.groupId;
  }

  get gxName(): string {
    if (this.groupId) {
      return this.label?.toString() ?? "";
    }

    const parsed = GxUriParser.parse(this.resourceUri);
    return parsed?.name || path.basename(this.resourceUri.fsPath || this.resourceUri.path);
  }

  get gxType(): string {
    return getTypeFromResource(
      this.resourceUri,
      this.gxTypeOverride,
      this.isDirectory,
    );
  }

  get gxParentPath(): string {
    return path.dirname(this.resourceUri.fsPath || this.resourceUri.path);
  }
}

export class GxTreeProvider implements vscode.TreeDataProvider<GxTreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<
    GxTreeItem | undefined | null | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private _cache = new Map<string, { items: GxTreeItem[]; time: number }>();
  private _containerIndexCache?: ContainerIndexSnapshot;
  private _containerIndexLoadPromise?: Promise<ContainerIndexSnapshot>;
  private _containerIndexGeneration = 0;

  constructor(
    private readonly shadowRoot: string,
    private readonly extensionUri: vscode.Uri,
  ) {}

  private getContainerIndexPath(): string {
    return path.join(this.shadowRoot, CONTAINER_INDEX_FILE);
  }

  private getCacheKey(element?: GxTreeItem): string {
    return element
      ? `${element.groupId ?? "node"}:${element.resourceUri.fsPath || element.resourceUri.path}`.toLowerCase()
      : `root:${this.shadowRoot}`.toLowerCase();
  }

  private async readContainerIndex(): Promise<ContainerIndexSnapshot> {
    if (this._containerIndexLoadPromise) {
      return this._containerIndexLoadPromise;
    }

    const generation = this._containerIndexGeneration;
    const loadPromise = this.loadContainerIndexSnapshot(generation).finally(
      () => {
        if (this._containerIndexLoadPromise === loadPromise) {
          this._containerIndexLoadPromise = undefined;
        }
      },
    );
    this._containerIndexLoadPromise = loadPromise;
    return loadPromise;
  }

  private async loadContainerIndexSnapshot(
    generation: number,
  ): Promise<ContainerIndexSnapshot> {
    const indexPath = this.getContainerIndexPath();
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(indexPath);
    } catch (e) {
      Logger.warn(`[Nexus IDE] Container index at ${indexPath} is unreadable or corrupt: ${e}`);
      if (this._containerIndexGeneration === generation) {
        this._containerIndexCache = undefined;
      }
      return createEmptyContainerIndexSnapshot();
    }

    if (
      this._containerIndexGeneration === generation &&
      this._containerIndexCache &&
      this._containerIndexCache.mtimeMs === stat.mtimeMs &&
      this._containerIndexCache.size === stat.size
    ) {
      return this._containerIndexCache;
    }

    let raw: string;
    try {
      raw = await fs.promises.readFile(indexPath, "utf8");
    } catch (e) {
      Logger.warn(`[Nexus IDE] Container index at ${indexPath} is unreadable or corrupt: ${e}`);
      if (this._containerIndexGeneration === generation) {
        this._containerIndexCache = undefined;
      }
      return createEmptyContainerIndexSnapshot();
    }

    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        const emptySnapshot = createEmptyContainerIndexSnapshot(
          stat.mtimeMs,
          stat.size,
        );
        if (this._containerIndexGeneration === generation) {
          this._containerIndexCache = emptySnapshot;
        }
        return emptySnapshot;
      }

      const metadataByPath = new Map<string, ContainerMetadata>();
      const rootMetadataByPath = new Map<string, ContainerMetadata>();
      const rootModuleNames = new Set<string>();

      for (const entry of parsed as Partial<ContainerIndexEntry>[]) {
        if (
          !entry ||
          typeof entry.path !== "string" ||
          typeof entry.name !== "string" ||
          typeof entry.type !== "string"
        ) {
          continue;
        }

        const normalizedPath = entry.path.toLowerCase();
        const parentPath = entry.parentPath ?? "";
        const metadata: ContainerMetadata = {
          name: entry.name,
          type: entry.type,
          parentPath,
        };
        metadataByPath.set(normalizedPath, metadata);
        if (parentPath === "") {
          rootMetadataByPath.set(normalizedPath, metadata);
        }
        if (entry.parentPath === "" && entry.type.toLowerCase() === "module") {
          rootModuleNames.add(entry.name.toLowerCase());
        }
      }

      const snapshot: ContainerIndexSnapshot = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        metadataByPath,
        rootMetadataByPath,
        rootModuleNames,
      };
      if (this._containerIndexGeneration === generation) {
        this._containerIndexCache = snapshot;
      }
      return snapshot;
    } catch (e) {
      Logger.warn(`[Nexus IDE] Container index at ${indexPath} is unreadable or corrupt: ${e}`);
      const emptySnapshot = createEmptyContainerIndexSnapshot(
        stat.mtimeMs,
        stat.size,
      );
      if (this._containerIndexGeneration === generation) {
        this._containerIndexCache = emptySnapshot;
      }
      return emptySnapshot;
    }
  }

  private async buildFsItems(
    targetDir: string,
    filter?: (entry: fs.Dirent) => boolean,
    containerIndex?: ContainerIndexSnapshot,
  ): Promise<GxTreeItem[]> {
    let entries: fs.Dirent[];
    try {
      const stat = await fs.promises.stat(targetDir);
      if (!stat.isDirectory()) {
        return [];
      }
      entries = await fs.promises.readdir(targetDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const indexSnapshot = containerIndex ?? (await this.readContainerIndex());
    const { metadataByPath } = indexSnapshot;

    return entries
      .filter((entry) =>
        entry.name !== ".gx_index.json" &&
        entry.name !== ".gx_containers.json" &&
        entry.name !== ".mcp_config.json" &&
        (!filter || filter(entry))
      )
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
          return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      })
      .map((entry) => {
        const isDirectory = entry.isDirectory();
        const itemUri = vscode.Uri.file(path.join(targetDir, entry.name));
        const relativePath = path.relative(this.shadowRoot, itemUri.fsPath).replace(/\\/g, "/").toLowerCase();
        const containerMetadata = isDirectory
          ? metadataByPath.get(relativePath)
          : undefined;
        return new GxTreeItem(
          itemUri,
          isDirectory
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None,
          this.extensionUri,
          {
            gxTypeOverride: containerMetadata?.type,
            label: containerMetadata?.name,
            isDirectory,
          },
        );
      });
  }

  private async getRootGroupItems(): Promise<GxTreeItem[]> {
    const containerIndex = await this.readContainerIndex();
    const rootEntries = await this.buildFsItems(
      this.shadowRoot,
      undefined,
      containerIndex,
    );
    if (rootEntries.length === 0) {
      return [];
    }

    const { rootModuleNames } = containerIndex;

    if (rootModuleNames.size === 0) {
      return rootEntries;
    }

    const hasRootModules = rootEntries.some((entry) =>
      rootModuleNames.has(path.basename(entry.resourceUri.fsPath).toLowerCase()),
    );
    const hasMainPrograms = rootEntries.some((entry) =>
      !rootModuleNames.has(path.basename(entry.resourceUri.fsPath).toLowerCase()),
    );

    const items: GxTreeItem[] = [];
    if (hasMainPrograms) {
      items.push(
        new GxTreeItem(
          vscode.Uri.from({ scheme: "gxkb18-tree", path: "/main-programs" }),
          vscode.TreeItemCollapsibleState.Collapsed,
          this.extensionUri,
          { label: "Main Programs", gxTypeOverride: "Folder", groupId: MAIN_PROGRAMS_GROUP },
        ),
      );
    }

    if (hasRootModules) {
      items.push(
        new GxTreeItem(
          vscode.Uri.from({ scheme: "gxkb18-tree", path: "/root-module" }),
          vscode.TreeItemCollapsibleState.Collapsed,
          this.extensionUri,
          { label: "Root Module", gxTypeOverride: "Module", groupId: ROOT_MODULE_GROUP },
        ),
      );
    }

    return items.length > 0 ? items : rootEntries;
  }

  private async getGroupedRootChildren(groupId: string): Promise<GxTreeItem[]> {
    const containerIndex = await this.readContainerIndex();
    const rootEntries = await this.buildFsItems(
      this.shadowRoot,
      undefined,
      containerIndex,
    );
    const { rootMetadataByPath } = containerIndex;

    return rootEntries.filter((entry) => {
      const relativePath = path
        .relative(this.shadowRoot, entry.resourceUri.fsPath)
        .replace(/\\/g, "/")
        .toLowerCase();
      const metadata = rootMetadataByPath.get(relativePath);
      const isModule = metadata?.type.toLowerCase() === "module";
      return groupId === ROOT_MODULE_GROUP ? isModule : !isModule;
    });
  }

  refresh(): void {
    this._cache.clear();
    this._containerIndexCache = undefined;
    this._containerIndexLoadPromise = undefined;
    this._containerIndexGeneration += 1;
    this._onDidChangeTreeData.fire();
  }

  refreshNode(item: GxTreeItem): void {
    const key = this.getCacheKey(item);
    for (const cached of this._cache.keys()) {
      if (cached === key || cached.startsWith(key + path.sep)) {
        this._cache.delete(cached);
      }
    }
    this._onDidChangeTreeData.fire(item);
  }

  getTreeItem(element: GxTreeItem): vscode.TreeItem {
    return element;
  }

  private getNormalizedRelativePath(fsPath: string): string | undefined {
    if (!fsPath) {
      return undefined;
    }
    const resolvedRoot = path.resolve(this.shadowRoot);
    const resolvedTarget = path.resolve(fsPath);
    const relative = path.relative(resolvedRoot, resolvedTarget);
    if (
      !relative ||
      relative === "." ||
      relative.startsWith("..") ||
      path.isAbsolute(relative)
    ) {
      return undefined;
    }
    return relative.replace(/\\/g, "/");
  }

  getRelativePath(item: GxTreeItem | undefined): string | undefined {
    if (!item || item.isVirtualGroup || item.resourceUri.scheme !== "file") {
      return undefined;
    }
    return this.getNormalizedRelativePath(item.resourceUri.fsPath);
  }

  private async findItemByFsPath(
    targetFsPath: string,
  ): Promise<GxTreeItem | undefined> {
    const relativePath = this.getNormalizedRelativePath(targetFsPath);
    if (!relativePath) {
      return undefined;
    }

    const segments = relativePath.split("/").filter((segment) => segment.length > 0);
    if (segments.length === 0) {
      return undefined;
    }

    const rootItems = await this.getChildren();
    if (rootItems.length === 0) {
      return undefined;
    }

    let currentChildren: GxTreeItem[];
    if (rootItems.some((item) => item.isVirtualGroup)) {
      const containerIndex = await this.readContainerIndex();
      const firstSegmentKey = segments[0].toLowerCase();
      const metadata = containerIndex.rootMetadataByPath.get(firstSegmentKey);
      const isModule = metadata?.type.toLowerCase() === "module";
      const targetGroupId = isModule ? ROOT_MODULE_GROUP : MAIN_PROGRAMS_GROUP;
      const groupItem = rootItems.find((item) => item.groupId === targetGroupId);
      if (!groupItem) {
        return undefined;
      }
      currentChildren = await this.getChildren(groupItem);
    } else {
      currentChildren = rootItems;
    }

    const resolvedRoot = path.resolve(this.shadowRoot);
    let currentMatch: GxTreeItem | undefined;
    for (let i = 0; i < segments.length; i++) {
      const stepPathLower = path
        .resolve(resolvedRoot, ...segments.slice(0, i + 1))
        .replace(/\\/g, "/")
        .toLowerCase();
      currentMatch = currentChildren.find(
        (child) =>
          !child.isVirtualGroup &&
          path.resolve(child.resourceUri.fsPath).replace(/\\/g, "/").toLowerCase() ===
            stepPathLower,
      );
      if (!currentMatch) {
        return undefined;
      }
      if (i < segments.length - 1) {
        currentChildren = await this.getChildren(currentMatch);
      }
    }

    return currentMatch;
  }

  async findItemForUri(
    uri: vscode.Uri | undefined,
  ): Promise<GxTreeItem | undefined> {
    if (!uri) {
      return undefined;
    }

    if (uri.scheme === "file") {
      const direct = await this.findItemByFsPath(uri.fsPath);
      if (direct) {
        return direct;
      }
    }

    if (!GxUriParser.isGeneXusUri(uri)) {
      return undefined;
    }

    const info = GxUriParser.parse(uri);
    if (!info?.type || !info?.name) {
      return undefined;
    }

    const candidatePaths: string[] = [];
    const exactMirror = GxUriParser.findMirrorPath(info.type, info.name, info.part);
    if (exactMirror) {
      candidatePaths.push(exactMirror);
    }
    if (info.part !== "Source") {
      const sourceMirror = GxUriParser.findMirrorPath(info.type, info.name, "Source");
      if (sourceMirror && !candidatePaths.includes(sourceMirror)) {
        candidatePaths.push(sourceMirror);
      }
    }
    const sibling = GxUriParser.findMirrorSibling(info.type, info.name);
    if (sibling?.path) {
      const siblingPath = path.join(this.shadowRoot, sibling.path);
      if (!candidatePaths.includes(siblingPath)) {
        candidatePaths.push(siblingPath);
      }
    }

    for (const candidatePath of candidatePaths) {
      const match = await this.findItemByFsPath(candidatePath);
      if (match) {
        return match;
      }
    }

    return undefined;
  }

  async getParent(element: GxTreeItem): Promise<GxTreeItem | undefined> {
    if (!element || element.isVirtualGroup || element.resourceUri.scheme !== "file") {
      return undefined;
    }

    const relativePath = this.getNormalizedRelativePath(element.resourceUri.fsPath);
    if (!relativePath) {
      return undefined;
    }

    const parentRelative = path.posix.dirname(relativePath);
    if (parentRelative === ".") {
      const rootItems = await this.getChildren();
      if (!rootItems.some((item) => item.isVirtualGroup)) {
        return undefined;
      }

      const containerIndex = await this.readContainerIndex();
      const metadata = containerIndex.rootMetadataByPath.get(
        relativePath.toLowerCase(),
      );
      const isModule = metadata?.type.toLowerCase() === "module";
      const targetGroupId = isModule ? ROOT_MODULE_GROUP : MAIN_PROGRAMS_GROUP;
      return rootItems.find((item) => item.groupId === targetGroupId);
    }

    const parentFsPath = path.join(this.shadowRoot, parentRelative);
    return this.findItemByFsPath(parentFsPath);
  }

  async getChildren(element?: GxTreeItem): Promise<GxTreeItem[]> {
    const cacheKey = this.getCacheKey(element);
    const cached = this._cache.get(cacheKey);
    if (cached && Date.now() - cached.time < 300000) {
      return cached.items;
    }

    let items: GxTreeItem[];
    if (!element) {
      items = await this.getRootGroupItems();
    } else if (element.isVirtualGroup) {
      items = await this.getGroupedRootChildren(element.groupId!);
    } else {
      items = await this.buildFsItems(element.resourceUri.fsPath);
    }

    this._cache.set(cacheKey, { items, time: Date.now() });
    return items;
  }
}
