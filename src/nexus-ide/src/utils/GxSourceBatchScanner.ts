import * as vscode from "vscode";
import { GxFileSystemProvider, TYPE_SUFFIX } from "../gxFileSystem";
import { isAbortError } from "./cancellation";

// Cap on how many objects we deep-scan for exact source ranges. Objects beyond the cap
// still get an object-level `(0, 0)` fallback range so they aren't lost.
export const MAX_DEEP_SCAN = 50;

// Keep each batched `genexus_read` at or below the Gateway's `results.Count > 10`
// array-trimming threshold (the Gateway tool payload `ResultsTrimBudget = 78000`).
export const BATCH_READ_CHUNK_SIZE = 10;

// Timeout aligned with fetching up to 10 object sources in one batched MCP call.
export const BATCH_READ_TIMEOUT_MS = 30000;

export interface GxBatchScanItem {
  name: string;
  type?: string;
}

export interface GxSourceBatchScanOptions<TItem extends GxBatchScanItem> {
  provider: Pick<GxFileSystemProvider, "callMcpTool">;
  items: readonly TItem[];
  targetName: string;
  signal?: AbortSignal;
  token?: vscode.CancellationToken;
  onOverflow?: (totalCount: number, overflowCount: number, maxDeepScan: number) => void;
  onChunkError?: (chunkSize: number, error: unknown) => void;
  maxDeepScan?: number;
  chunkSize?: number;
  timeoutMs?: number;
}

export interface GxSourceBatchScanResult<TItem extends GxBatchScanItem> {
  item: TItem;
  ranges: vscode.Range[];
}

function zeroRange(): vscode.Range {
  return new vscode.Range(0, 0, 0, 0);
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function toGxTargetName(type: string | undefined, name: string): string {
  return type && TYPE_SUFFIX[type] ? `${type}:${name}` : name;
}

export function decodeGxSource(item: any): string | undefined {
  if (!item || item.error || typeof item.source !== "string") {
    return undefined;
  }
  return item.isBase64
    ? Buffer.from(item.source, "base64").toString("utf8")
    : item.source;
}

export function scanSourceRanges(source: string, targetName: string): vscode.Range[] {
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

export async function scanGxObjectSourcesInBatches<TItem extends GxBatchScanItem>(
  options: GxSourceBatchScanOptions<TItem>,
): Promise<GxSourceBatchScanResult<TItem>[]> {
  const {
    provider,
    items,
    targetName,
    signal,
    token,
    onOverflow,
    onChunkError,
    maxDeepScan = MAX_DEEP_SCAN,
    chunkSize = BATCH_READ_CHUNK_SIZE,
    timeoutMs = BATCH_READ_TIMEOUT_MS,
  } = options;

  if (token?.isCancellationRequested || signal?.aborted) {
    return [];
  }

  const toScan = items.slice(0, maxDeepScan);
  const overflow = items.slice(maxDeepScan);

  if (overflow.length > 0) {
    onOverflow?.(items.length, overflow.length, maxDeepScan);
  }

  const results: GxSourceBatchScanResult<TItem>[] = [];

  for (let offset = 0; offset < toScan.length; offset += chunkSize) {
    if (token?.isCancellationRequested || signal?.aborted) {
      return [];
    }

    const chunk = toScan.slice(offset, offset + chunkSize);
    const entries = chunk.map((item) => ({
      item,
      target: toGxTargetName(item.type, item.name),
    }));
    const targets = entries.map((entry) => entry.target);

    try {
      const response = await provider.callMcpTool(
        "genexus_read",
        { targets, part: "Source" },
        timeoutMs,
        signal,
      );

      if (token?.isCancellationRequested || signal?.aborted) {
        return [];
      }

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

      for (const entry of entries) {
        const nameKey =
          typeof entry.item.name === "string" ? entry.item.name.toLowerCase() : "";
        const readItem =
          resultsByObject.get(entry.target.toLowerCase()) ??
          resultsByObject.get(nameKey);
        const source = decodeGxSource(readItem);
        const ranges =
          source !== undefined ? scanSourceRanges(source, targetName) : [zeroRange()];
        results.push({ item: entry.item, ranges });
      }
    } catch (e) {
      if (isAbortError(e) || token?.isCancellationRequested || signal?.aborted) {
        throw e;
      }
      onChunkError?.(targets.length, e);
      for (const entry of entries) {
        results.push({ item: entry.item, ranges: [zeroRange()] });
      }
    }
  }

  if (token?.isCancellationRequested || signal?.aborted) {
    return [];
  }

  for (const item of overflow) {
    results.push({ item, ranges: [zeroRange()] });
  }

  return results;
}
