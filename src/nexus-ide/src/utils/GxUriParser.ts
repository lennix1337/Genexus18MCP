import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import { GX_SCHEME } from "../constants";
import { GxPartMapper } from "./GxPartMapper";
import { Logger } from "./Logger";

export interface GxUriInfo {
  type: string;
  name: string;
  part: string;
  path: string;
  parentPath?: string;
  containerPath?: string;
}

export type HydrationState = "unhydrated" | "hydrating" | "hydrated" | "failed";
export type PersistedHydrationState = "unhydrated" | "hydrated" | "failed";

export function isPersistedHydrationState(
  value: unknown,
): value is PersistedHydrationState {
  return value === "unhydrated" || value === "hydrated" || value === "failed";
}

export type MirrorIndexEntry = GxUriInfo & {
  path: string;
  hydrationState?: PersistedHydrationState;
};

export class GxUriParser {
  private static _shadowRoot?: string;
  private static _mirrorIndexByPath = new Map<string, MirrorIndexEntry>();
  private static _mirrorIndexByObject = new Map<string, string>();
  private static _mirrorIndexByTypeName = new Map<string, MirrorIndexEntry>();

  private static getObjectKey(type: string, name: string, part: string): string {
    return `${type}:${name}:${part}`.toLowerCase();
  }

  private static getTypeNameKey(type: string, name: string): string {
    return `${type}:${name}`.toLowerCase();
  }

  private static normalizeRelativePath(targetPath: string): string {
    return targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  }

  /**
   * Joins `segments` under `root` and returns the absolute path ONLY if it stays
   * inside `root`; returns null on any traversal/absolute escape. Allows legitimate
   * nested segments (module folders) — containment is checked on the resolved path,
   * not by forbidding '/'.
   */
  static resolveWithinRoot(root: string, ...segments: string[]): string | null {
    if (!root) return null;
    const resolvedRoot = path.resolve(root);
    const target = path.resolve(resolvedRoot, ...segments.filter((s) => s.length > 0));
    const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
    if (target !== resolvedRoot && !target.startsWith(rootWithSep)) return null;
    return target;
  }

  private static hasUnsafeSegment(seg: string): boolean {
    if (!seg) return false;
    return seg.split(/[\\/]/).some((p) => p === ".." || p === ".") ||
      /\0/.test(seg) || path.isAbsolute(seg);
  }

  static getMirrorIndexPath(shadowRoot?: string): string | null {
    const base = shadowRoot || this._shadowRoot;
    if (!base) return null;
    return path.join(base, ".gx_index.json");
  }

  static configureShadowRoot(shadowRoot: string | undefined) {
    this._shadowRoot = shadowRoot
      ? shadowRoot.replace(/[\\/]+$/, "")
      : undefined;
  }

  static clearMirrorIndex() {
    this._mirrorIndexByPath.clear();
    this._mirrorIndexByObject.clear();
    this._mirrorIndexByTypeName.clear();
  }

  static replaceMirrorIndex(entries: readonly MirrorIndexEntry[]) {
    this.clearMirrorIndex();
    for (const entry of entries) {
      this.registerMirrorEntry(entry);
    }
  }

  static loadMirrorIndex(shadowRoot?: string) {
    const indexPath = this.getMirrorIndexPath(shadowRoot);
    this.clearMirrorIndex();

    if (!indexPath || !fs.existsSync(indexPath)) {
      return;
    }

    try {
      const raw = fs.readFileSync(indexPath, "utf8");
      const entries = JSON.parse(raw);
      if (!Array.isArray(entries)) {
        return;
      }

      for (const entry of entries) {
        if (
          !entry ||
          typeof entry.path !== "string" ||
          typeof entry.type !== "string" ||
          typeof entry.name !== "string" ||
          typeof entry.part !== "string"
        ) {
          continue;
        }

        this.registerMirrorEntry(entry);
      }
    } catch (e) {
      Logger.warn(`[Nexus IDE] Mirror index at ${indexPath} is unreadable or corrupt: ${e}`);
      this.clearMirrorIndex();
    }
  }

  static async loadMirrorIndexAsync(shadowRoot?: string): Promise<MirrorIndexEntry[]> {
    const indexPath = this.getMirrorIndexPath(shadowRoot);
    this.clearMirrorIndex();

    if (!indexPath) {
      return [];
    }

    let raw: string;
    try {
      raw = await fs.promises.readFile(indexPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        return [];
      }
      Logger.warn(`[Nexus IDE] Mirror index at ${indexPath} is unreadable or corrupt: ${e}`);
      this.clearMirrorIndex();
      return [];
    }

    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }

      const validEntries: MirrorIndexEntry[] = [];
      for (const entry of parsed) {
        if (
          !entry ||
          typeof entry.path !== "string" ||
          typeof entry.type !== "string" ||
          typeof entry.name !== "string" ||
          typeof entry.part !== "string"
        ) {
          continue;
        }

        validEntries.push(entry);
      }

      this.replaceMirrorIndex(validEntries);
      return validEntries;
    } catch (e) {
      Logger.warn(`[Nexus IDE] Mirror index at ${indexPath} is unreadable or corrupt: ${e}`);
      this.clearMirrorIndex();
      return [];
    }
  }

  static registerMirrorEntry(entry: MirrorIndexEntry) {
    const normalizedPath = this.normalizeRelativePath(entry.path);
    const normalizedPathKey = normalizedPath.toLowerCase();
    const objectKey = this.getObjectKey(entry.type, entry.name, entry.part);
    const typeNameKey = this.getTypeNameKey(entry.type, entry.name);

    const previousPathForObject = this._mirrorIndexByObject.get(objectKey);
    if (previousPathForObject && previousPathForObject.toLowerCase() !== normalizedPathKey) {
      this._mirrorIndexByPath.delete(previousPathForObject.toLowerCase());
    }

    const previousEntryAtPath = this._mirrorIndexByPath.get(normalizedPathKey);
    if (previousEntryAtPath) {
      const previousObjectKey = this.getObjectKey(
        previousEntryAtPath.type,
        previousEntryAtPath.name,
        previousEntryAtPath.part,
      );
      if (previousObjectKey !== objectKey) {
        const mappedPath = this._mirrorIndexByObject.get(previousObjectKey);
        if (mappedPath && mappedPath.toLowerCase() === normalizedPathKey) {
          this._mirrorIndexByObject.delete(previousObjectKey);
        }
      }
      const previousTypeNameKey = this.getTypeNameKey(
        previousEntryAtPath.type,
        previousEntryAtPath.name,
      );
      if (previousTypeNameKey !== typeNameKey) {
        const mappedSibling = this._mirrorIndexByTypeName.get(previousTypeNameKey);
        if (mappedSibling && mappedSibling.path.toLowerCase() === normalizedPathKey) {
          this._mirrorIndexByTypeName.delete(previousTypeNameKey);
        }
      }
    }

    const normalizedEntry: MirrorIndexEntry = {
      ...entry,
      path: normalizedPath,
    };
    if (!isPersistedHydrationState(normalizedEntry.hydrationState)) {
      delete normalizedEntry.hydrationState;
    }

    this._mirrorIndexByPath.set(normalizedPathKey, normalizedEntry);
    this._mirrorIndexByObject.set(objectKey, normalizedPath);

    const existingSibling = this._mirrorIndexByTypeName.get(typeNameKey);
    if (
      !existingSibling ||
      existingSibling.part.toLowerCase() === normalizedEntry.part.toLowerCase() ||
      existingSibling.path.toLowerCase() === normalizedPathKey
    ) {
      this._mirrorIndexByTypeName.set(typeNameKey, normalizedEntry);
    }
  }

  static getMirrorEntry(type: string, name: string, part = "Source"): MirrorIndexEntry | null {
    const relativePath = this._mirrorIndexByObject.get(
      this.getObjectKey(type, name, part),
    );
    if (!relativePath) {
      return null;
    }

    return this._mirrorIndexByPath.get(relativePath.toLowerCase()) || null;
  }

  static getMirrorEntryByPath(relativePath: string): MirrorIndexEntry | null {
    const normalizedPathKey = this.normalizeRelativePath(relativePath).toLowerCase();
    return this._mirrorIndexByPath.get(normalizedPathKey) || null;
  }

  static updateMirrorEntryHydrationState(
    relativePath: string,
    state: PersistedHydrationState,
  ): boolean {
    const normalizedPathKey = this.normalizeRelativePath(relativePath).toLowerCase();
    const existing = this._mirrorIndexByPath.get(normalizedPathKey);
    if (!existing) {
      return false;
    }
    if (existing.hydrationState === state) {
      return false;
    }
    existing.hydrationState = state;
    const typeNameKey = this.getTypeNameKey(existing.type, existing.name);
    const sibling = this._mirrorIndexByTypeName.get(typeNameKey);
    if (sibling && sibling.path.toLowerCase() === normalizedPathKey) {
      sibling.hydrationState = state;
    }
    return true;
  }

  static findMirrorSibling(type: string, name: string): MirrorIndexEntry | null {
    return this._mirrorIndexByTypeName.get(this.getTypeNameKey(type, name)) || null;
  }

  static getMirrorIndexSnapshot(): MirrorIndexEntry[] {
    return Array.from(this._mirrorIndexByPath.values(), (entry) => ({ ...entry }));
  }

  static findMirrorPath(type: string, name: string, part = "Source"): string | null {
    const relativePath = this._mirrorIndexByObject.get(
      this.getObjectKey(type, name, part),
    );
    if (!relativePath || !this._shadowRoot) {
      return null;
    }

    return path.join(this._shadowRoot, relativePath);
  }

  static isGeneXusUri(uri: vscode.Uri | undefined): boolean {
    if (!uri) return false;
    if (uri.scheme === GX_SCHEME) return true;
    if (uri.scheme !== "file" || !this._shadowRoot) return false;

    return uri.fsPath.toLowerCase().startsWith(this._shadowRoot.toLowerCase());
  }

  private static parseFileUri(uri: vscode.Uri): GxUriInfo | null {
    if (uri.scheme !== "file" || !this._shadowRoot) return null;

    const normalizedFsPath = uri.fsPath.replace(/[\\/]+$/, "");
    if (!normalizedFsPath.toLowerCase().startsWith(this._shadowRoot.toLowerCase())) return null;

    const relativePath = this.normalizeRelativePath(
      uri.fsPath
      .substring(this._shadowRoot.length)
    );

    const indexed = this._mirrorIndexByPath.get(relativePath.toLowerCase());
    if (indexed) {
      return indexed;
    }

    const segments = relativePath.split("/").filter((segment) => segment.length > 0);
    const fileName = segments.pop() || "";
    if (!fileName.endsWith(".gx")) return null;

    let cleanName = fileName.replace(/\.gx$/i, "");
    let part = "Source";

    const nameParts = cleanName.split(".");
    if (nameParts.length > 1) {
      part = nameParts.pop()!;
      cleanName = nameParts.join(".");
    }
    cleanName = GxPartMapper.stripTypeSuffix(cleanName);

    const parentSegment = segments.length > 0 ? segments[segments.length - 1] : "";
    return {
      type: parentSegment,
      name: cleanName,
      part,
      path: relativePath,
    };
  }

  /**
   * Parses a GeneXus URI into its components.
   * Format: gxkb18:/Type/Name.gx#Part or gxkb18:/Type/Name.Part.gx
   */
  static parse(uri: vscode.Uri | undefined | null): GxUriInfo | null {
    if (!uri || typeof uri.scheme !== "string") {
      return null;
    }

    if (uri.scheme === "file") {
      return this.parseFileUri(uri);
    }

    if (uri.scheme !== GX_SCHEME) return null;

    const pathStr = decodeURIComponent(uri.path.substring(1));
    const parts = pathStr.split("/");
    
    // Example: /Procedure/MyProc.Source.gx
    const fileName = parts.pop() || "";
    const type = parts.pop() || "";
    
    // Remove .gx suffix
    let cleanName = fileName.replace(".gx", "");
    let part = "Source"; // Default

    // Handle part in name (e.g., MyProc.Source.gx)
    const nameParts = cleanName.split(".");
    if (nameParts.length > 1) {
      part = nameParts.pop()!;
      cleanName = nameParts.join(".");
    }
    cleanName = GxPartMapper.stripTypeSuffix(cleanName);

    if (this.hasUnsafeSegment(type) || this.hasUnsafeSegment(cleanName)) return null;

    return {
      type,
      name: cleanName,
      part,
      path: pathStr
    };
  }

  /**
   * Resolves the active GeneXus editor URI, with fallback to visible editors.
   */
  static getActiveGxUri(): vscode.Uri | null {
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor && this.isGeneXusUri(activeEditor.document.uri)) {
      return activeEditor.document.uri;
    }

    // Fallback to the first visible GeneXus editor
    const visibleGxEditor = vscode.window.visibleTextEditors.find(
      (e) => this.isGeneXusUri(e.document.uri)
    );
    
    return visibleGxEditor?.document.uri || null;
  }

  /**
   * Gets the object name from a GeneXus URI.
   */
  static getObjectName(uri: vscode.Uri): string {
    const info = this.parse(uri);
    return info?.name || "";
  }

  static toEditorUri(type: string, name: string, part = "Source"): vscode.Uri {
    const mirrorPath = this.findMirrorPath(type, name, part);
    if (mirrorPath && fs.existsSync(mirrorPath)) {
      return vscode.Uri.file(mirrorPath);
    }

    const partSuffix = part === "Source" ? "" : `.${part}`;
    return vscode.Uri.parse(`${GX_SCHEME}:/${type}/${name}${partSuffix}.gx`);
  }
}
