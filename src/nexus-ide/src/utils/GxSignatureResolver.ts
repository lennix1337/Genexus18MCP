import * as vscode from "vscode";
import { GxFileSystemProvider } from "../gxFileSystem";
import {
  GxCachedParameter,
  GxCachedSignature,
  GxParameterDirection,
} from "../managers/GxCacheManager";

export const SIGNATURE_INSPECT_TIMEOUT_MS = 15000;

export type SignatureLookupProvider = Pick<
  GxFileSystemProvider,
  "cache" | "inspectObject"
>;

function normalizeDirection(value: unknown): GxParameterDirection | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "in" || normalized === "out" || normalized === "inout") {
    return normalized;
  }
  return undefined;
}

export function normalizeInspectSignature(
  requestedName: string,
  result: any,
): GxCachedSignature | null {
  if (
    !result ||
    typeof result !== "object" ||
    result.error ||
    (typeof result.status === "string" &&
      result.status.trim().toLowerCase() === "error")
  ) {
    return null;
  }

  const hasParametersArray = Array.isArray(result.parameters);
  const rawParams = hasParametersArray ? result.parameters : [];
  if (!hasParametersArray && !result.parmRule && !result.signature) {
    return null;
  }

  const parameters: GxCachedParameter[] = [];
  for (const raw of rawParams) {
    if (!raw || typeof raw !== "object") {
      continue;
    }

    const rawName =
      typeof raw.name === "string" && raw.name.trim().length > 0
        ? raw.name.trim()
        : typeof raw.accessor === "string" &&
            !normalizeDirection(raw.accessor) &&
            raw.accessor.trim().length > 0
          ? raw.accessor.trim()
          : "";

    if (!rawName) {
      continue;
    }

    const cleanName = rawName.replace(/^&/, "");
    const accessor =
      normalizeDirection(raw.accessor) ?? normalizeDirection(raw.direction);
    const type =
      typeof raw.type === "string" && raw.type.trim().length > 0
        ? raw.type.trim()
        : typeof raw.typeName === "string" && raw.typeName.trim().length > 0
          ? raw.length
            ? `${raw.typeName.trim()}(${raw.length})`
            : raw.typeName.trim()
          : undefined;

    parameters.push({
      name: cleanName,
      accessor,
      type,
    });
  }

  const parmRule =
    typeof result.parmRule === "string" && result.parmRule.trim().length > 0
      ? result.parmRule.trim()
      : typeof result.signature === "string" && result.signature.trim().length > 0
        ? result.signature.trim()
        : undefined;

  return {
    name:
      typeof result.name === "string" && result.name.trim().length > 0
        ? result.name.trim()
        : requestedName,
    objectType:
      typeof result.type === "string" && result.type.trim().length > 0
        ? result.type.trim()
        : undefined,
    parmRule,
    parameters,
  };
}

export function raceWithCancellation<T>(
  promise: Promise<T>,
  token?: vscode.CancellationToken,
): Promise<T | undefined> {
  if (!token) {
    return promise;
  }
  if (token.isCancellationRequested) {
    return Promise.resolve(undefined);
  }
  return new Promise<T | undefined>((resolve, reject) => {
    const sub = token.onCancellationRequested(() => {
      sub.dispose();
      resolve(undefined);
    });
    promise.then(
      (value) => {
        sub.dispose();
        resolve(token.isCancellationRequested ? undefined : value);
      },
      (err) => {
        sub.dispose();
        if (token.isCancellationRequested) {
          resolve(undefined);
        } else {
          reject(err);
        }
      },
    );
  });
}

export async function resolveCachedKbSignature(
  provider: SignatureLookupProvider,
  name: string,
  token?: vscode.CancellationToken,
  timeoutMs: number = SIGNATURE_INSPECT_TIMEOUT_MS,
): Promise<GxCachedSignature | null | undefined> {
  const trimmedName = name.trim();
  const key = trimmedName.toLowerCase();
  if (!key) {
    return null;
  }

  if (token?.isCancellationRequested) {
    return undefined;
  }

  // Fast path: cache hit avoids scheduling a backend call
  const cached = provider.cache.getSignature(key);
  if (cached.hit) {
    return cached.value;
  }

  if (token?.isCancellationRequested) {
    return undefined;
  }

  const resolved = await raceWithCancellation(
    provider.cache.getOrFetchSignature(key, async () => {
      const raw = await provider.inspectObject(
        trimmedName,
        ["signature"],
        timeoutMs,
      );
      return normalizeInspectSignature(trimmedName, raw);
    }),
    token,
  );

  if (token?.isCancellationRequested) {
    return undefined;
  }

  return resolved ?? null;
}
