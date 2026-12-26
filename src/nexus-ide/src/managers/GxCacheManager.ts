import * as vscode from "vscode";
import { GxUriParser } from "../utils/GxUriParser";

export type GxParameterDirection = "in" | "out" | "inout";

export interface GxCachedParameter {
  name: string;
  accessor?: GxParameterDirection;
  type?: string;
}

export interface GxCachedSignature {
  name: string;
  objectType?: string;
  parmRule?: string;
  parameters: GxCachedParameter[];
}

export type GxCachedSymbolKind = "attribute" | "kbObject" | "class" | "namespace";

export interface GxCachedSymbol {
  name: string;
  kind: GxCachedSymbolKind;
  objectType?: string;
}

export interface SymbolCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
}

export type SymbolCacheLookup =
  | { hit: true; value: GxCachedSymbol | null }
  | { hit: false };

interface SymbolCacheEntry {
  value: GxCachedSymbol | null;
  expiresAt: number;
}

export const DEFAULT_SYMBOL_CACHE_MAX_ENTRIES = 4096;
export const DEFAULT_SYMBOL_CACHE_TTL_MS = 5 * 60 * 1000;

export interface SignatureCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  negativeTtlMs?: number;
}

export type SignatureCacheLookup =
  | { hit: true; value: GxCachedSignature | null }
  | { hit: false };

interface SignatureCacheEntry {
  value: GxCachedSignature | null;
  expiresAt: number;
}

export const DEFAULT_SIGNATURE_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_SIGNATURE_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_SIGNATURE_NEGATIVE_TTL_MS = 60 * 1000;

function normalizeSignatureKey(name: string): string {
  return name.trim().toLowerCase();
}

function extractObjectNameFromUri(uri: vscode.Uri): string | undefined {
  const parsed = GxUriParser.parse(uri);
  if (parsed?.name) {
    return parsed.name;
  }

  const rawPath = uri.path || "";
  const lastSlash = rawPath.lastIndexOf("/");
  const baseName = lastSlash >= 0 ? rawPath.substring(lastSlash + 1) : rawPath;
  if (!baseName) {
    return undefined;
  }

  // Strip .gx and optional type suffix (e.g. MyProc.prc.gx -> MyProc, MyProc.gx -> MyProc)
  const withoutGx = baseName.replace(/\.gx$/i, "");
  const withoutTypeSuffix = withoutGx.replace(
    /\.(prc|trn|wp|sdp|dp|sdt|tab|dom|ext|gam|dso|api|kb|mnu)$/i,
    "",
  );
  return withoutTypeSuffix.trim() || undefined;
}

export class GxCacheManager {
  public filePartState = new Map<string, string>();
  public contentCache = new Map<string, Uint8Array>();
  public mtimes = new Map<string, number>();
  public readCache = new Map<string, { data: Uint8Array; time: number }>();
  public pendingReadRequests = new Map<string, Promise<Uint8Array>>();
  public dirCache = new Map<string, { entries: [string, vscode.FileType][]; time: number }>();
  public partsCache = new Map<string, Map<string, Uint8Array>>();
  public metadataCache = new Map<string, string>();

  private readonly _signatureCache = new Map<string, SignatureCacheEntry>();
  private readonly _pendingSignatureRequests = new Map<
    string,
    Promise<GxCachedSignature | null>
  >();
  private _signatureInvalidationGen = 0;
  private _signatureMaxEntries: number;
  private _signatureTtlMs: number;
  private _signatureNegativeTtlMs: number;
  private readonly _onDidInvalidateSignatures = new vscode.EventEmitter<
    string | undefined
  >();
  public readonly onDidInvalidateSignatures: vscode.Event<string | undefined> =
    this._onDidInvalidateSignatures.event;

  private readonly _symbolCache = new Map<string, SymbolCacheEntry>();
  private _symbolMaxEntries = DEFAULT_SYMBOL_CACHE_MAX_ENTRIES;
  private _symbolTtlMs = DEFAULT_SYMBOL_CACHE_TTL_MS;
  private readonly _onDidInvalidateSymbols = new vscode.EventEmitter<
    string | undefined
  >();
  public readonly onDidInvalidateSymbols: vscode.Event<string | undefined> =
    this._onDidInvalidateSymbols.event;

  constructor(signatureOptions?: SignatureCacheOptions) {
    this._signatureMaxEntries = Math.max(
      1,
      signatureOptions?.maxEntries ?? DEFAULT_SIGNATURE_CACHE_MAX_ENTRIES,
    );
    this._signatureTtlMs = Math.max(
      1,
      signatureOptions?.ttlMs ?? DEFAULT_SIGNATURE_CACHE_TTL_MS,
    );
    this._signatureNegativeTtlMs = Math.max(
      1,
      signatureOptions?.negativeTtlMs ?? DEFAULT_SIGNATURE_NEGATIVE_TTL_MS,
    );
  }

  public configureSignatureCache(options: SignatureCacheOptions): void {
    if (options.maxEntries !== undefined) {
      this._signatureMaxEntries = Math.max(1, options.maxEntries);
      while (this._signatureCache.size > this._signatureMaxEntries) {
        const oldestKey = this._signatureCache.keys().next().value;
        if (oldestKey === undefined) break;
        this._signatureCache.delete(oldestKey);
      }
    }
    if (options.ttlMs !== undefined) {
      this._signatureTtlMs = Math.max(1, options.ttlMs);
    }
    if (options.negativeTtlMs !== undefined) {
      this._signatureNegativeTtlMs = Math.max(1, options.negativeTtlMs);
    }
  }

  public get signatureCacheSize(): number {
    return this._signatureCache.size;
  }

  public getSignature(
    name: string,
    now: number = Date.now(),
  ): SignatureCacheLookup {
    const key = normalizeSignatureKey(name);
    if (!key) {
      return { hit: false };
    }

    const entry = this._signatureCache.get(key);
    if (!entry) {
      return { hit: false };
    }

    if (now >= entry.expiresAt) {
      this._signatureCache.delete(key);
      return { hit: false };
    }

    // Refresh recency for LRU ordering
    this._signatureCache.delete(key);
    this._signatureCache.set(key, entry);
    return { hit: true, value: entry.value };
  }

  public setSignature(
    name: string,
    value: GxCachedSignature | null,
    now: number = Date.now(),
  ): void {
    const key = normalizeSignatureKey(name);
    if (!key) {
      return;
    }

    const ttl = value === null ? this._signatureNegativeTtlMs : this._signatureTtlMs;
    this._signatureCache.delete(key);
    this._signatureCache.set(key, {
      value,
      expiresAt: now + ttl,
    });

    while (this._signatureCache.size > this._signatureMaxEntries) {
      const oldestKey = this._signatureCache.keys().next().value;
      if (oldestKey === undefined) break;
      this._signatureCache.delete(oldestKey);
    }
  }

  public async getOrFetchSignature(
    name: string,
    fetcher: () => Promise<GxCachedSignature | null>,
    nowProvider: () => number = Date.now,
  ): Promise<GxCachedSignature | null> {
    const key = normalizeSignatureKey(name);
    if (!key) {
      return null;
    }

    const cached = this.getSignature(key, nowProvider());
    if (cached.hit) {
      return cached.value;
    }

    const pending = this._pendingSignatureRequests.get(key);
    if (pending) {
      return pending;
    }

    const startGen = this._signatureInvalidationGen;
    let fetchPromise: Promise<GxCachedSignature | null>;
    try {
      fetchPromise = Promise.resolve(fetcher());
    } catch (err) {
      return Promise.reject(err);
    }

    const request = fetchPromise
      .then((resolved) => {
        if (this._signatureInvalidationGen === startGen) {
          this.setSignature(key, resolved, nowProvider());
        }
        return resolved;
      })
      .finally(() => {
        if (this._pendingSignatureRequests.get(key) === request) {
          this._pendingSignatureRequests.delete(key);
        }
      });

    this._pendingSignatureRequests.set(key, request);
    return request;
  }

  public invalidateSignature(name?: string): void {
    this._signatureInvalidationGen++;
    if (name !== undefined) {
      const key = normalizeSignatureKey(name);
      if (!key) {
        return;
      }
      this._signatureCache.delete(key);
      this._pendingSignatureRequests.delete(key);
      this._onDidInvalidateSignatures.fire(key);
      return;
    }

    this._signatureCache.clear();
    this._pendingSignatureRequests.clear();
    this._onDidInvalidateSignatures.fire(undefined);
  }

  public configureSymbolCache(options: SymbolCacheOptions): void {
    if (options.maxEntries !== undefined) {
      this._symbolMaxEntries = Math.max(1, options.maxEntries);
      while (this._symbolCache.size > this._symbolMaxEntries) {
        const oldestKey = this._symbolCache.keys().next().value;
        if (oldestKey === undefined) break;
        this._symbolCache.delete(oldestKey);
      }
    }
    if (options.ttlMs !== undefined) {
      this._symbolTtlMs = Math.max(1, options.ttlMs);
    }
  }

  public get symbolCacheSize(): number {
    return this._symbolCache.size;
  }

  public getSymbol(
    name: string,
    now: number = Date.now(),
  ): SymbolCacheLookup {
    const key = normalizeSignatureKey(name);
    if (!key) {
      return { hit: false };
    }

    const entry = this._symbolCache.get(key);
    if (!entry) {
      return { hit: false };
    }

    if (now >= entry.expiresAt) {
      this._symbolCache.delete(key);
      return { hit: false };
    }

    // Refresh recency for LRU ordering
    this._symbolCache.delete(key);
    this._symbolCache.set(key, entry);
    return { hit: true, value: entry.value };
  }

  public setSymbol(
    name: string,
    value: GxCachedSymbol | null,
    now: number = Date.now(),
  ): void {
    const key = normalizeSignatureKey(name);
    if (!key) {
      return;
    }

    this._symbolCache.delete(key);
    this._symbolCache.set(key, {
      value,
      expiresAt: now + this._symbolTtlMs,
    });

    while (this._symbolCache.size > this._symbolMaxEntries) {
      const oldestKey = this._symbolCache.keys().next().value;
      if (oldestKey === undefined) break;
      this._symbolCache.delete(oldestKey);
    }
  }

  public setSymbols(
    symbols: readonly GxCachedSymbol[],
    now: number = Date.now(),
  ): void {
    for (const symbol of symbols) {
      if (symbol?.name) {
        this.setSymbol(symbol.name, symbol, now);
      }
    }
  }

  public invalidateSymbols(name?: string): void {
    if (name !== undefined) {
      const key = normalizeSignatureKey(name);
      if (!key) {
        return;
      }
      this._symbolCache.delete(key);
      this._onDidInvalidateSymbols.fire(key);
      return;
    }

    this._symbolCache.clear();
    this._onDidInvalidateSymbols.fire(undefined);
  }

  public clearDirectoryCache() {
    this.dirCache.clear();
  }

  public invalidatePartCache(uriStr: string, partName: string) {
    this.readCache.delete(uriStr + "?" + partName);
    this.contentCache.delete(uriStr);
  }

  /**
   * Invalida o cache após uma escrita com sucesso.
   * Além do arquivo, invalida o diretório pai para refletir mudanças estruturais.
   */
  public commitWrite(uri: vscode.Uri, partName: string) {
    const uriStr = uri.toString();

    // 1. Limpa caches de leitura do arquivo
    this.readCache.delete(uriStr + "?" + partName);
    this.contentCache.delete(uriStr);
    this.partsCache.delete(uriStr); // Força recarregar todas as partes se uma mudou

    // 2. Invalida cache do diretório pai
    const pathParts = uri.path.split("/");
    if (pathParts.length > 1) {
      pathParts.pop();
      const parentPath = pathParts.join("/");
      this.dirCache.delete(`dir:${parentPath}`);
      this.dirCache.delete(`dir:${parentPath.substring(1)}`); // Tenta ambas as variações de barra
    }

    // 3. Atualiza mtime para forçar o editor a recarregar se necessário
    this.mtimes.set(uriStr, Date.now());

    // 4. Invalida assinatura e metadados de símbolos em cache para refletir alterações
    const objectName = extractObjectNameFromUri(uri);
    this.invalidateSignature(objectName);
    this.invalidateSymbols(objectName);
  }

  public getCacheKey(uri: vscode.Uri, partName: string): string {
    return uri.toString() + "?" + partName;
  }

  public dispose(): void {
    this._onDidInvalidateSignatures.dispose();
    this._onDidInvalidateSymbols.dispose();
  }
}
