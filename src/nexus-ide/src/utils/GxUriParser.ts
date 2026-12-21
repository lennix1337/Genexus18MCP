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

type MirrorIndexEntry = GxUriInfo & {
  path: string;
};

export class GxUriParser {
  private static _shadowRoot?: string;
  private static _mirrorIndexByPath = new Map<string, MirrorIndexEntry>();
  private static _mirrorIndexByObject = new Map<string, string>();

  private static getObjectKey(type: string, name: string, part: string): string {
    return `${type}:${name}:${part}`.toLowerCase();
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

  static registerMirrorEntry(entry: MirrorIndexEntry) {
    const normalizedPath = this.normalizeRelativePath(entry.path);
    const normalizedEntry: MirrorIndexEntry = {
      ...entry,
      path: normalizedPath,
    };

    this._mirrorIndexByPath.set(normalizedPath.toLowerCase(), normalizedEntry);
    this._mirrorIndexByObject.set(
      this.getObjectKey(entry.type, entry.name, entry.part),
      normalizedPath,
    );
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

  static findMirrorEntryByName(
    name: string,
    type?: string,
    part?: string,
  ): GxUriInfo | null {
    const trimmedName = name.trim();
    if (!trimmedName || !this._shadowRoot) {
      return null;
    }

    const desiredPart = (part || "Source").toLowerCase();
    if (type) {
      const exactRel =
        this._mirrorIndexByObject.get(this.getObjectKey(type, trimmedName, part || "Source")) ??
        (part && desiredPart !== "source"
          ? this._mirrorIndexByObject.get(this.getObjectKey(type, trimmedName, "Source"))
          : undefined);
      if (exactRel) {
        return this._mirrorIndexByPath.get(exactRel.toLowerCase()) ?? null;
      }
    }

    const targetLower = trimmedName.toLowerCase();
    let fallbackMatch: MirrorIndexEntry | null = null;
    for (const entry of this._mirrorIndexByPath.values()) {
      if (entry.name.toLowerCase() !== targetLower) {
        continue;
      }
      if (type && entry.type.toLowerCase() !== type.toLowerCase()) {
        continue;
      }
      if (entry.part.toLowerCase() === desiredPart) {
        return entry;
      }
      if (!fallbackMatch || entry.part.toLowerCase() === "source") {
        fallbackMatch = entry;
      }
    }

    return fallbackMatch;
  }

  static resolveDiagnosticUri(options: {
    objectName?: string;
    objectType?: string;
    part?: string;
    fallbackUri?: vscode.Uri;
  }): vscode.Uri | null {
    const rawName = options.objectName?.trim();
    const rawType = options.objectType?.trim();
    const requestedPart = options.part?.trim() || "Source";

    if (
      rawName &&
      !this.hasUnsafeSegment(rawName) &&
      (!rawType || !this.hasUnsafeSegment(rawType))
    ) {
      const mirrorEntry = this.findMirrorEntryByName(rawName, rawType, requestedPart);
      if (mirrorEntry && this._shadowRoot) {
        const mirrorPath = path.join(this._shadowRoot, mirrorEntry.path);
        if (fs.existsSync(mirrorPath)) {
          return vscode.Uri.file(mirrorPath);
        }
      }

      if (rawType) {
        const directMirrorPath = this.findMirrorPath(rawType, rawName, requestedPart);
        if (directMirrorPath && fs.existsSync(directMirrorPath)) {
          return vscode.Uri.file(directMirrorPath);
        }
      }

      if (options.fallbackUri) {
        const fallbackInfo = this.parse(options.fallbackUri);
        if (
          fallbackInfo &&
          fallbackInfo.name.toLowerCase() === rawName.toLowerCase()
        ) {
          if (
            fallbackInfo.part.toLowerCase() === requestedPart.toLowerCase() ||
            !options.part
          ) {
            return options.fallbackUri;
          }
          const resolvedType = rawType || fallbackInfo.type || "Object";
          return this.toEditorUri(resolvedType, fallbackInfo.name, requestedPart);
        }
      }

      const resolvedType = rawType || mirrorEntry?.type || "Object";
      return this.toEditorUri(resolvedType, rawName, requestedPart);
    }

    return options.fallbackUri ?? null;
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
  static parse(uri: vscode.Uri): GxUriInfo | null {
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
