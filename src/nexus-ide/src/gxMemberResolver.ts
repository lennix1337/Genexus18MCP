import { GxFileSystemProvider } from "./gxFileSystem";
import { Logger } from "./utils/Logger";
import { readStructurePayload } from "./utils/StructureResponse";
import { typeMethods, GxMethod } from "./gxNativeFunctions";

export interface GxResolvedField {
  name: string;
  type: string;
  isCollection?: boolean;
}

export interface GxResolvedMembers {
  fields: GxResolvedField[];
  methods: GxMethod[];
}

/**
 * Extracts the visual-structure children (SDT/Transaction fields) returned by
 * `genexus_structure` into a flat, provider-agnostic shape.
 */
export function extractStructureFields(structure: any): GxResolvedField[] {
  const children = (readStructurePayload(structure, "children")?.children ?? []) as any[];
  return children
    .filter((child: any) => child && typeof child.name === "string")
    .map((child: any) => ({
      name: child.name,
      type: child.type || "Unknown",
      isCollection: Boolean(child.isCollection),
    }));
}

const CACHE_TTL_MS = 30000; // mirror hoverProvider.ts:9
// Parallel expiry timestamps per caller-owned cache instance, so the exported
// signature (cache: Map<string, any[]>) stays byte-identical for callers.
const expiryByCache = new WeakMap<Map<string, any[]>, Map<string, number>>();
const inFlightVariablesByCache = new WeakMap<
  Map<string, any[]>,
  Map<string, Promise<any[]>>
>();

interface CachedStructureEntry {
  readonly fields: GxResolvedField[];
  readonly expiresAt: number;
  readonly startGen: number;
}

interface InFlightStructureEntry {
  readonly promise: Promise<{ fields: GxResolvedField[]; ok: boolean }>;
  readonly startGen: number;
}

interface ProviderStructureState {
  readonly cache: Map<string, CachedStructureEntry>;
  readonly inFlight: Map<string, InFlightStructureEntry>;
  globalInvalidationGen: number;
  readonly typeInvalidationGen: Map<string, number>;
}

const structureStateByProvider = new WeakMap<
  GxFileSystemProvider,
  ProviderStructureState
>();

let structureInvalidationCounter = 0;
let globalStructureInvalidationGen = 0;
const globalTypeInvalidationGen = new Map<string, number>();

function normalizeCacheKey(name: string): string {
  return name.trim().toLowerCase();
}

function getProviderStructureState(
  provider: GxFileSystemProvider,
): ProviderStructureState {
  let state = structureStateByProvider.get(provider);
  if (!state) {
    state = {
      cache: new Map(),
      inFlight: new Map(),
      globalInvalidationGen: 0,
      typeInvalidationGen: new Map(),
    };
    structureStateByProvider.set(provider, state);
  }
  return state;
}

function getEffectiveStructureInvalidationGen(
  state: ProviderStructureState,
  normalizedType: string,
): number {
  return Math.max(
    globalStructureInvalidationGen,
    globalTypeInvalidationGen.get(normalizedType) ?? 0,
    state.globalInvalidationGen,
    state.typeInvalidationGen.get(normalizedType) ?? 0,
  );
}

/**
 * Invalidates cached structure fields so subsequent lookups refetch fresh
 * SDT/Transaction definitions. When `typeName` is omitted, clears all cached
 * structures (for `provider` if supplied, or across all providers otherwise).
 */
export function invalidateStructureCache(
  typeName?: string,
  provider?: GxFileSystemProvider,
): void {
  const nextGen = ++structureInvalidationCounter;
  const normalized =
    typeName !== undefined ? normalizeCacheKey(typeName) : undefined;

  if (provider) {
    const state = structureStateByProvider.get(provider);
    if (!state) {
      return;
    }
    if (normalized !== undefined) {
      if (!normalized) {
        return;
      }
      state.typeInvalidationGen.set(normalized, nextGen);
      state.cache.delete(normalized);
      state.inFlight.delete(normalized);
      return;
    }
    state.globalInvalidationGen = nextGen;
    state.typeInvalidationGen.clear();
    state.cache.clear();
    state.inFlight.clear();
    return;
  }

  if (normalized !== undefined) {
    if (!normalized) {
      return;
    }
    globalTypeInvalidationGen.set(normalized, nextGen);
    return;
  }

  globalStructureInvalidationGen = nextGen;
  globalTypeInvalidationGen.clear();
}

export interface VariableTypeInfo {
  readonly resolvedType: string;
  readonly isStructureType: boolean;
}

/**
 * Classifies a GeneXus variable's declared type into its resolved method type
 * and whether its members require a structure lookup (SDT/BC/Transaction).
 */
export function classifyVariableType(rawType: unknown): VariableTypeInfo | undefined {
  if (typeof rawType !== "string" || rawType.length === 0) {
    return undefined;
  }
  let resolvedType = rawType;
  if (resolvedType.endsWith("Collection")) {
    resolvedType = "Collection";
  }
  const isStructureType =
    !["Character", "Numeric", "Date", "DateTime", "Boolean", "Collection"].includes(
      resolvedType,
    ) &&
    !resolvedType.startsWith("Character") &&
    !resolvedType.startsWith("Numeric") &&
    !resolvedType.startsWith("VarChar");
  return { resolvedType, isStructureType };
}

/**
 * Fetches (and caches for `CACHE_TTL_MS`) the visual-structure fields for a
 * GeneXus structure type, deduplicating concurrent in-flight RPCs per provider
 * and normalized type name. Failed or malformed responses are never cached.
 */
export async function getStructureFields(
  provider: GxFileSystemProvider,
  typeName: string,
): Promise<{ fields: GxResolvedField[]; ok: boolean }> {
  const normalizedType = normalizeCacheKey(typeName);
  if (!normalizedType) {
    return { fields: [], ok: false };
  }

  const state = getProviderStructureState(provider);
  const effectiveGen = getEffectiveStructureInvalidationGen(state, normalizedType);
  const now = Date.now();

  const cached = state.cache.get(normalizedType);
  if (cached) {
    if (cached.expiresAt > now && cached.startGen >= effectiveGen) {
      return { fields: cached.fields, ok: true };
    }
    state.cache.delete(normalizedType);
  }

  const existingInFlight = state.inFlight.get(normalizedType);
  if (existingInFlight && existingInFlight.startGen >= effectiveGen) {
    return existingInFlight.promise;
  }

  const startGen = structureInvalidationCounter;
  const entry: InFlightStructureEntry = {
    startGen,
    promise: (async (): Promise<{ fields: GxResolvedField[]; ok: boolean }> => {
      try {
        const structure = await provider.getStructure(
          typeName,
          "get_visual",
          undefined,
          15000,
        );
        const payload = readStructurePayload(structure, "children");
        if (!payload) {
          return { fields: [], ok: false };
        }
        const fields = extractStructureFields(structure);
        const latestEffectiveGen = getEffectiveStructureInvalidationGen(
          state,
          normalizedType,
        );
        if (startGen >= latestEffectiveGen) {
          state.cache.set(normalizedType, {
            fields,
            expiresAt: Date.now() + CACHE_TTL_MS,
            startGen,
          });
        }
        return { fields, ok: true };
      } catch (e) {
        Logger.error(`[Nexus IDE] SDT Structure error: ${e}`);
        return { fields: [], ok: false };
      }
    })().finally(() => {
      if (state.inFlight.get(normalizedType) === entry) {
        state.inFlight.delete(normalizedType);
      }
    }),
  };

  state.inFlight.set(normalizedType, entry);
  return entry.promise;
}

/**
 * Fetches (and caches) the declared variables of a GeneXus object.
 * `cache` is owned by the caller so each consumer (completion / inline
 * completion providers) keeps its own lifetime for the cached values.
 * Entries expire after `CACHE_TTL_MS` so KB edits (new/changed/renamed
 * variables) are reflected without a window reload.
 */
export async function getObjectVariables(
  provider: GxFileSystemProvider,
  objName: string,
  cache: Map<string, any[]>,
): Promise<any[]> {
  let expiries = expiryByCache.get(cache);
  if (!expiries) {
    expiries = new Map();
    expiryByCache.set(cache, expiries);
  }

  const now = Date.now();
  const exp = expiries.get(objName);
  if (cache.has(objName) && exp !== undefined && exp > now) {
    return cache.get(objName)!;
  }

  const normalizedObjName = normalizeCacheKey(objName);
  let inFlightMap = inFlightVariablesByCache.get(cache);
  if (!inFlightMap) {
    inFlightMap = new Map();
    inFlightVariablesByCache.set(cache, inFlightMap);
  }

  const existingInFlight = inFlightMap.get(normalizedObjName);
  if (existingInFlight) {
    return existingInFlight;
  }

  const fetchPromise = (async (): Promise<any[]> => {
    try {
      const result = await provider.readObjectVariables(objName, 15000);
      if (result && Array.isArray(result)) {
        cache.set(objName, result);
        expiries.set(objName, Date.now() + CACHE_TTL_MS);
        return result;
      }
    } catch (e) {
      Logger.error(`[Nexus IDE] Error fetching variables: ${e}`);
    }
    return [];
  })().finally(() => {
    if (inFlightMap.get(normalizedObjName) === fetchPromise) {
      inFlightMap.delete(normalizedObjName);
    }
  });

  inFlightMap.set(normalizedObjName, fetchPromise);
  return fetchPromise;
}

const PRIMITIVE_GX_TYPES = new Set([
  "character",
  "numeric",
  "date",
  "datetime",
  "boolean",
  "varchar",
  "longvarchar",
  "collection",
  "unknown",
  "none",
]);

/**
 * Returns true when a GeneXus type name represents a built-in primitive (or
 * bare Collection / Unknown) rather than a user-defined KB type.
 * Mirrors the filtering rules used for structure member resolution.
 */
export function isPrimitiveGxType(typeName: string): boolean {
  const trimmed = typeName.trim();
  if (!trimmed) return true;
  const base = trimmed.replace(/\(.*$/, "").trim().toLowerCase();
  if (!base) return true;
  return (
    PRIMITIVE_GX_TYPES.has(base) ||
    base.startsWith("character") ||
    base.startsWith("numeric") ||
    base.startsWith("varchar") ||
    base.startsWith("longvarchar")
  );
}

/**
 * Resolves the real members (structure fields + type methods) available on
 * `&varName.` inside `objName`, filtered by the text already typed after the
 * dot (`partial`). Returns `undefined` when the variable itself is unknown —
 * callers must treat that as "no suggestion", never a guess.
 */
export async function resolveVariableMembers(
  provider: GxFileSystemProvider,
  objName: string,
  varName: string,
  partial: string,
  cache: Map<string, any[]>,
): Promise<GxResolvedMembers | undefined> {
  const variables = await getObjectVariables(provider, objName, cache);
  const variable = variables.find(
    (v) => v.name.toLowerCase() === varName.toLowerCase(),
  );
  if (!variable) return undefined;

  const typeInfo = classifyVariableType(variable.type);
  if (!typeInfo) return undefined;

  const fields: GxResolvedField[] = [];
  if (typeInfo.isStructureType) {
    const { fields: cachedFields } = await getStructureFields(
      provider,
      typeInfo.resolvedType,
    );
    const partialLower = partial ? partial.toLowerCase() : "";
    for (const field of cachedFields) {
      if (partialLower && !field.name.toLowerCase().startsWith(partialLower)) {
        continue;
      }
      fields.push(field);
    }
  }

  const allMethods = typeMethods[typeInfo.resolvedType] || typeMethods["Character"];
  const partialLower = partial ? partial.toLowerCase() : "";
  const methods = allMethods.filter(
    (m) => !partialLower || m.name.toLowerCase().startsWith(partialLower),
  );

  return { fields, methods };
}
