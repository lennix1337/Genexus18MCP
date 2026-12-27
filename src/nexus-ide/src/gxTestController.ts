import * as vscode from "vscode";
import {
  DEFAULT_TYPED_QUERY_CONCURRENCY,
  GxFileSystemProvider,
  getListObjectsPageMeta,
} from "./gxFileSystem";
import { GxUriParser } from "./utils/GxUriParser";
import { Logger } from "./utils/Logger";
import { formatMcpErrorMessage } from "./utils/McpErrorFormatter";
import { BackendManager } from "./managers/BackendManager";
import { isAbortError, toAbortSignal } from "./utils/cancellation";

export const GX_TEST_CONTROLLER_ID = "nexus-ide.gxtest";
export const GX_TEST_CONTROLLER_LABEL = "GeneXus GXtest";
// GXtest names web UI tests "UITest" and smart devices UI tests "UITestSD".
export const GX_TEST_TYPES = ["UnitTest", "UITest", "UITestSD", "RestTest"] as const;
export const MAX_TEST_BATCH_CHARS = 256;

const DEFAULT_LIST_PAGE_SIZE = 200;
const MAX_DISCOVERY_PAGES_PER_TYPE = 50;
// Slightly above the Gateway limit for genexus_test (600 s), so the Gateway answer arrives first.
const TEST_EXECUTION_TIMEOUT_MS = 630000;

export type GxTestResultStatus = "passed" | "failed" | "errored" | "skipped";
export type GxTestDiscoveryStatus = "ok" | "partial" | "failed" | "cancelled";

export interface GxTestDiscoveryResult {
  status: GxTestDiscoveryStatus;
  failedTypes: string[];
  discoveredCount: number;
  errorMessage?: string;
}

export interface GxStructuredTestResult {
  name: string;
  status: GxTestResultStatus;
  durationMs: number;
  message?: string;
}

export interface GxDiscoveredTestObject {
  name: string;
  type: string;
  folderPath: string[];
  guid?: string;
  description?: string;
}

type SingleTypeDiscoveryOutcome =
  | {
      status: "ok";
      typeFilter: string;
      objects: GxDiscoveredTestObject[];
    }
  | {
      status: "failed";
      typeFilter: string;
      errorMessage: string;
    }
  | {
      status: "cancelled";
      typeFilter: string;
    };

export interface GxTestItemMetadata {
  kind: "folder" | "test";
  name: string;
  type?: string;
  folderPath: string[];
  guid?: string;
}

export interface GxTestRunSummary {
  total: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
  cancelled: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export function isSafeTestTarget(target: string): boolean {
  if (!target || target.trim().length === 0 || target.length > MAX_TEST_BATCH_CHARS) {
    return false;
  }
  return /^[A-Za-z0-9_.,;\s-]+$/.test(target);
}

/**
 * Splits test object names into bounded batches whose semicolon-joined length
 * never exceeds `maxBatchChars` (default 256, matching TestService.IsSafeTestTarget).
 */
export function buildSafeTestBatches<T>(
  items: readonly T[],
  getName: (item: T) => string,
  maxBatchChars = MAX_TEST_BATCH_CHARS,
): T[][] {
  const cap = Math.max(1, Math.min(maxBatchChars, MAX_TEST_BATCH_CHARS));
  const batches: T[][] = [];
  let current: T[] = [];
  let currentLength = 0;

  for (const item of items) {
    const name = getName(item).trim();
    if (!name) {
      continue;
    }
    const addedLength = current.length === 0 ? name.length : name.length + 1;
    if (current.length > 0 && currentLength + addedLength > cap) {
      batches.push(current);
      current = [item];
      currentLength = name.length;
    } else {
      current.push(item);
      currentLength += addedLength;
    }
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export function normalizeTestResultStatus(raw: unknown): GxTestResultStatus {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (value) {
    case "passed":
    case "pass":
    case "ok":
    case "success":
    case "succeeded":
      return "passed";
    case "errored":
    case "error":
    case "exception":
      return "errored";
    case "skipped":
    case "skip":
    case "ignored":
    case "notrun":
      return "skipped";
    default:
      return "failed";
  }
}

export function extractFolderSegments(obj: any): string[] {
  const rawParentPath =
    typeof obj?.parentPath === "string" && obj.parentPath.trim().length > 0
      ? obj.parentPath
      : typeof obj?.path === "string" && obj.path.trim().length > 0
        ? obj.path
        : typeof obj?.parent === "string" && obj.parent.trim().length > 0
          ? obj.parent
          : "";

  if (!rawParentPath) {
    return [];
  }

  const normalized = rawParentPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  let segments = normalized
    .split("/")
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0);

  // If `path` includes the object name as its final segment, drop it so we only keep folder/module segments.
  const objName = typeof obj?.name === "string" ? obj.name.trim() : "";
  if (
    !obj?.parentPath &&
    objName &&
    segments.length > 0 &&
    segments[segments.length - 1].toLowerCase() === objName.toLowerCase()
  ) {
    segments = segments.slice(0, -1);
  }

  // Strip redundant leading "Root Module" container when nested folders exist.
  if (segments.length > 0 && segments[0].toLowerCase() === "root module") {
    segments = segments.slice(1);
  }

  return segments;
}

export function parseStructuredTestResponse(
  response: any,
  requestedNames: readonly string[],
): {
  results: Map<string, GxStructuredTestResult>;
  outputText: string;
  errorCode?: string;
  errorMessage?: string;
} {
  const results = new Map<string, GxStructuredTestResult>();
  const rawOutput =
    typeof response?.output === "string"
      ? response.output
      : typeof response?.message === "string"
        ? response.message
        : "";
  const rawErrors = typeof response?.errors === "string" ? response.errors : "";
  const outputText = [rawOutput, rawErrors].filter((s) => s.length > 0).join("\n");

  // Worker and Gateway errors carry code, message and hint inside "error".
  const errorDetail = response?.error && typeof response.error === "object" ? response.error : response;
  const code = typeof errorDetail?.code === "string" ? errorDetail.code : undefined;
  const isFatalError =
    response?.isError === true ||
    (typeof response?.status === "string" && response.status.toLowerCase() === "error") ||
    code === "GXtestNotInstalled" ||
    code === "MsBuildNotFound" ||
    code === "InvalidTarget";

  if (isFatalError) {
    const baseMsg =
      (typeof errorDetail?.message === "string" && errorDetail.message) ||
      (typeof response?.error === "string" && response.error) ||
      outputText ||
      "GXtest execution failed.";
    const hint = typeof errorDetail?.hint === "string" && errorDetail.hint.trim().length > 0
      ? ` ${errorDetail.hint.trim()}`
      : "";
    const errorMessage = `${baseMsg}${hint}`.trim();
    for (const name of requestedNames) {
      results.set(name.toLowerCase(), {
        name,
        status: "errored",
        durationMs: 0,
        message: errorMessage,
      });
    }
    return { results, outputText: outputText || errorMessage, errorCode: code, errorMessage };
  }

  if (Array.isArray(response?.results) && response.results.length > 0) {
    for (const entry of response.results) {
      const name = typeof entry?.name === "string" ? entry.name.trim() : "";
      if (!name) {
        continue;
      }
      const status = normalizeTestResultStatus(entry.status);
      const durationMs =
        typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
          ? entry.durationMs
          : 0;
      const message =
        typeof entry.message === "string" && entry.message.trim().length > 0
          ? entry.message.trim()
          : undefined;
      const key = name.toLowerCase();
      const previous = results.get(key);
      const rank: Record<GxTestResultStatus, number> = { passed: 0, skipped: 1, failed: 2, errored: 3 };
      results.set(key, previous ? {
        name: previous.name,
        status: rank[status] > rank[previous.status] ? status : previous.status,
        durationMs: previous.durationMs + durationMs,
        message: [previous.message, message].filter(Boolean).join("\n") || undefined,
      } : { name, status, durationMs, message });
    }
  }

  const fallbackMessage = "No individual result returned for this test.";

  for (const name of requestedNames) {
    const key = name.toLowerCase();
    if (!results.has(key)) {
      results.set(key, {
        name,
        status: "errored",
        durationMs: 0,
        message: fallbackMessage,
      });
    }
  }

  return { results, outputText, errorCode: code };
}

function formatTerminalOutput(text: string): string {
  if (!text) {
    return "";
  }
  const normalized = text.replace(/\r?\n/g, "\r\n");
  return normalized.endsWith("\r\n") ? normalized : `${normalized}\r\n`;
}

export class GxTestController implements vscode.Disposable {
  public readonly controller: vscode.TestController;
  public readonly runProfile: vscode.TestRunProfile;

  private readonly _metadata = new WeakMap<vscode.TestItem, GxTestItemMetadata>();
  private readonly _testItemsByName = new Map<string, vscode.TestItem>();
  private readonly _discoveredByType = new Map<string, GxDiscoveredTestObject[]>();
  private readonly _ambiguousNames = new Set<string>();
  private readonly _disposables: vscode.Disposable[] = [];
  private _discoveryInFlight?: Promise<GxTestDiscoveryResult>;
  private _lastDiscoveryResult?: GxTestDiscoveryResult;
  private _hasDiscovered = false;

  constructor(
    private readonly provider: GxFileSystemProvider,
    private readonly options?: {
      controllerId?: string;
      controllerLabel?: string;
      testTypes?: readonly string[];
      isWorkspaceTrusted?: () => boolean;
    },
  ) {
    this.controller = vscode.tests.createTestController(
      options?.controllerId ?? GX_TEST_CONTROLLER_ID,
      options?.controllerLabel ?? GX_TEST_CONTROLLER_LABEL,
    );

    this.controller.resolveHandler = async (item) => {
      if (!item) {
        await this.refresh();
      }
    };

    this.controller.refreshHandler = async (token) => {
      await this.refresh(token);
    };

    this.runProfile = this.controller.createRunProfile(
      "Run GXtest",
      vscode.TestRunProfileKind.Run,
      async (request, token) => {
        await this.executeRunRequest(request, token);
      },
      true,
    );

    this._disposables.push(this.runProfile, this.controller);
  }

  public get hasDiscovered(): boolean {
    return this._hasDiscovered;
  }

  public get lastDiscoveryResult(): GxTestDiscoveryResult | undefined {
    return this._lastDiscoveryResult;
  }

  public getMetadata(item: vscode.TestItem): GxTestItemMetadata | undefined {
    return this._metadata.get(item);
  }

  public findTestItemByName(name: string): vscode.TestItem | undefined {
    if (!name) {
      return undefined;
    }
    return this._testItemsByName.get(name.trim().toLowerCase());
  }

  public getAllDiscoveredTests(): vscode.TestItem[] {
    return Array.from(this._testItemsByName.values());
  }

  public async ensureDiscovered(
    token?: vscode.CancellationToken,
  ): Promise<GxTestDiscoveryResult> {
    if (this._discoveryInFlight) {
      return this.waitWithCancellation(this._discoveryInFlight, token);
    }
    if (this._hasDiscovered && this._lastDiscoveryResult?.status === "ok") {
      return this._lastDiscoveryResult;
    }
    return this.refresh(token);
  }

  public async refresh(
    token?: vscode.CancellationToken,
  ): Promise<GxTestDiscoveryResult> {
    if (this._discoveryInFlight) {
      return this.waitWithCancellation(this._discoveryInFlight, token);
    }

    const discoveryTask = this.discoverTests(token).finally(() => {
      this._discoveryInFlight = undefined;
    });
    this._discoveryInFlight = discoveryTask;
    return this.waitWithCancellation(discoveryTask, token);
  }

  private waitWithCancellation(
    promise: Promise<GxTestDiscoveryResult>,
    token?: vscode.CancellationToken,
  ): Promise<GxTestDiscoveryResult> {
    if (!token) {
      return promise;
    }
    if (token.isCancellationRequested) {
      return Promise.resolve({
        status: "cancelled",
        failedTypes: [],
        discoveredCount: this._testItemsByName.size,
      });
    }
    return new Promise<GxTestDiscoveryResult>((resolve, reject) => {
      const subscription = token.onCancellationRequested(() => {
        subscription.dispose();
        resolve({
          status: "cancelled",
          failedTypes: [],
          discoveredCount: this._testItemsByName.size,
        });
      });
      promise.then(
        (result) => {
          subscription.dispose();
          resolve(result);
        },
        (err) => {
          subscription.dispose();
          reject(err);
        },
      );
    });
  }

  private async discoverTestType(
    typeFilter: string,
    token?: vscode.CancellationToken,
  ): Promise<SingleTypeDiscoveryOutcome> {
    const typeDiscovered: GxDiscoveredTestObject[] = [];
    const typeSeenKeys = new Set<string>();
    let offset = 0;

    for (let page = 0; page < MAX_DISCOVERY_PAGES_PER_TYPE; page++) {
      if (token?.isCancellationRequested) {
        return { status: "cancelled", typeFilter };
      }

      let entries: any[];
      try {
        entries = await this.provider.listObjects(
          { typeFilter, limit: DEFAULT_LIST_PAGE_SIZE, offset },
          30000,
          token,
        );
      } catch (err) {
        if (isAbortError(err) || token?.isCancellationRequested) {
          return { status: "cancelled", typeFilter };
        }
        Logger.warn(`[Nexus IDE] Test discovery failed for type ${typeFilter}: ${err}`);
        return {
          status: "failed",
          typeFilter,
          errorMessage: formatMcpErrorMessage(
            `GXtest discovery failed for ${typeFilter}`,
            err,
          ),
        };
      }

      if (token?.isCancellationRequested) {
        return { status: "cancelled", typeFilter };
      }

      if (!Array.isArray(entries) || entries.length === 0) {
        break;
      }

      for (const entry of entries) {
        const name = typeof entry?.name === "string" ? entry.name.trim() : "";
        if (!name) {
          continue;
        }
        const type =
          typeof entry?.type === "string" && entry.type.trim().length > 0
            ? entry.type.trim()
            : typeFilter;
        const guid = typeof entry?.guid === "string" ? entry.guid.trim() : undefined;
        const dedupeKey = (guid || `${type}:${name}`).toLowerCase();
        if (typeSeenKeys.has(dedupeKey)) {
          continue;
        }
        typeSeenKeys.add(dedupeKey);

        typeDiscovered.push({
          name,
          type,
          folderPath: extractFolderSegments(entry),
          guid,
          description:
            typeof entry?.description === "string" ? entry.description.trim() : undefined,
        });
      }

      const pageMeta = getListObjectsPageMeta(entries);
      if (pageMeta?.hasMore && typeof pageMeta.nextOffset === "number" && pageMeta.nextOffset > offset) {
        offset = pageMeta.nextOffset;
      } else if (pageMeta?.hasMore && entries.length >= DEFAULT_LIST_PAGE_SIZE) {
        offset += entries.length;
      } else {
        break;
      }
    }

    return {
      status: "ok",
      typeFilter,
      objects: typeDiscovered,
    };
  }

  private async discoverTests(
    token?: vscode.CancellationToken,
  ): Promise<GxTestDiscoveryResult> {
    const testTypes = this.options?.testTypes ?? GX_TEST_TYPES;
    if (token?.isCancellationRequested) {
      return {
        status: "cancelled",
        failedTypes: [],
        discoveredCount: this._testItemsByName.size,
      };
    }

    const outcomes: Array<SingleTypeDiscoveryOutcome | undefined> = new Array(testTypes.length);
    const workerCount = Math.min(DEFAULT_TYPED_QUERY_CONCURRENCY, testTypes.length);
    let nextIndex = 0;
    let cancelled = false;

    const worker = async (): Promise<void> => {
      while (!cancelled && !token?.isCancellationRequested) {
        const index = nextIndex++;
        if (index >= testTypes.length) {
          return;
        }

        const typeFilter = testTypes[index];
        const outcome = await this.discoverTestType(typeFilter, token);
        outcomes[index] = outcome;
        if (outcome.status === "cancelled") {
          cancelled = true;
          return;
        }
      }
    };

    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    if (cancelled || token?.isCancellationRequested) {
      return {
        status: "cancelled",
        failedTypes: [],
        discoveredCount: this._testItemsByName.size,
      };
    }

    const nextByType = new Map<string, GxDiscoveredTestObject[]>();
    const failedTypes: string[] = [];
    let firstErrorMessage: string | undefined;

    for (let index = 0; index < testTypes.length; index++) {
      const typeFilter = testTypes[index];
      const outcome = outcomes[index];
      if (!outcome || outcome.status === "cancelled") {
        return {
          status: "cancelled",
          failedTypes: [],
          discoveredCount: this._testItemsByName.size,
        };
      }

      if (outcome.status === "failed") {
        failedTypes.push(typeFilter);
        if (!firstErrorMessage) {
          firstErrorMessage = outcome.errorMessage;
        }
        const previousForType = this._discoveredByType.get(typeFilter);
        if (previousForType) {
          nextByType.set(typeFilter, previousForType);
        }
      } else {
        nextByType.set(typeFilter, outcome.objects);
      }
    }

    if (testTypes.length > 0 && failedTypes.length === testTypes.length) {
      this._hasDiscovered = false;
      this._lastDiscoveryResult = {
        status: "failed",
        failedTypes,
        discoveredCount: this._testItemsByName.size,
        errorMessage: firstErrorMessage,
      };
      return this._lastDiscoveryResult;
    }

    const merged: GxDiscoveredTestObject[] = [];
    const seenKeys = new Set<string>();
    for (const typeFilter of testTypes) {
      const items = nextByType.get(typeFilter) ?? [];
      this._discoveredByType.set(typeFilter, items);
      for (const obj of items) {
        const dedupeKey = (obj.guid || `${obj.type}:${obj.name}`).toLowerCase();
        if (seenKeys.has(dedupeKey)) {
          continue;
        }
        seenKeys.add(dedupeKey);
        merged.push(obj);
      }
    }

    this.rebuildTree(merged);
    if (failedTypes.length > 0) {
      this._hasDiscovered = false;
      this._lastDiscoveryResult = {
        status: "partial",
        failedTypes,
        discoveredCount: this._testItemsByName.size,
        errorMessage: firstErrorMessage,
      };
    } else {
      this._hasDiscovered = true;
      this._lastDiscoveryResult = {
        status: "ok",
        failedTypes: [],
        discoveredCount: this._testItemsByName.size,
      };
    }
    return this._lastDiscoveryResult;
  }

  private rebuildTree(objects: readonly GxDiscoveredTestObject[]): void {
    this._testItemsByName.clear();
    this._ambiguousNames.clear();
    const folderItems = new Map<string, vscode.TestItem>();
    const rootChildren: vscode.TestItem[] = [];

    const ensureFolder = (segments: readonly string[]): vscode.TestItem | undefined => {
      if (segments.length === 0) {
        return undefined;
      }

      let parent: vscode.TestItem | undefined;
      let pathKey = "";
      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        pathKey = pathKey ? `${pathKey}/${segment}` : segment;
        const folderId = `folder:${pathKey.toLowerCase()}`;
        let folderItem = folderItems.get(folderId);
        if (!folderItem) {
          folderItem = this.controller.createTestItem(folderId, segment);
          folderItem.canResolveChildren = false;
          this._metadata.set(folderItem, {
            kind: "folder",
            name: segment,
            folderPath: segments.slice(0, i + 1),
          });
          folderItems.set(folderId, folderItem);
          if (parent) {
            parent.children.add(folderItem);
          } else {
            rootChildren.push(folderItem);
          }
        }
        parent = folderItem;
      }
      return parent;
    };

    const sorted = [...objects].sort((a, b) => {
      const pathCmp = a.folderPath.join("/").localeCompare(b.folderPath.join("/"));
      return pathCmp !== 0 ? pathCmp : a.name.localeCompare(b.name);
    });

    for (const obj of sorted) {
      const uri = GxUriParser.toEditorUri(obj.type, obj.name, "Source");
      const testId = `test:${obj.type}:${obj.name}`;
      const testItem = this.controller.createTestItem(testId, obj.name, uri);
      testItem.canResolveChildren = false;
      testItem.range = new vscode.Range(0, 0, 0, 0);
      if (obj.description) {
        testItem.description = obj.description;
      } else {
        testItem.description = obj.type;
      }

      this._metadata.set(testItem, {
        kind: "test",
        name: obj.name,
        type: obj.type,
        folderPath: obj.folderPath,
        guid: obj.guid,
      });
      const nameKey = obj.name.toLowerCase();
      if (this._testItemsByName.has(nameKey)) {
        this._ambiguousNames.add(nameKey);
      }
      this._testItemsByName.set(nameKey, testItem);

      const parentFolder = ensureFolder(obj.folderPath);
      if (parentFolder) {
        parentFolder.children.add(testItem);
      } else {
        rootChildren.push(testItem);
      }
    }

    this.controller.items.replace(rootChildren);
  }

  public async runTestByName(
    name: string,
    outputChannel?: vscode.OutputChannel,
    token?: vscode.CancellationToken,
    skipDiscovery = false,
  ): Promise<GxTestRunSummary | undefined> {
    if (!skipDiscovery) {
      await this.ensureDiscovered(token);
      if (token?.isCancellationRequested) {
        return {
          total: 0,
          passed: 0,
          failed: 0,
          errored: 0,
          skipped: 0,
          cancelled: true,
        };
      }
    }
    const item = this.findTestItemByName(name);
    if (!item) {
      return undefined;
    }

    const request = new vscode.TestRunRequest([item], undefined, this.runProfile);
    if (token) {
      return this.executeRunRequest(request, token, outputChannel, true);
    }
    const cts = new vscode.CancellationTokenSource();
    try {
      return await this.executeRunRequest(request, cts.token, outputChannel, true);
    } finally {
      cts.dispose();
    }
  }

  public async runAllTests(
    outputChannel?: vscode.OutputChannel,
    token?: vscode.CancellationToken,
    skipDiscovery = false,
  ): Promise<GxTestRunSummary> {
    if (!skipDiscovery) {
      await this.ensureDiscovered(token);
      if (token?.isCancellationRequested) {
        return {
          total: 0,
          passed: 0,
          failed: 0,
          errored: 0,
          skipped: 0,
          cancelled: true,
        };
      }
    }
    const request = new vscode.TestRunRequest(undefined, undefined, this.runProfile);
    if (token) {
      return this.executeRunRequest(request, token, outputChannel, true);
    }
    const cts = new vscode.CancellationTokenSource();
    try {
      return await this.executeRunRequest(request, cts.token, outputChannel, true);
    } finally {
      cts.dispose();
    }
  }

  public async executeRunRequest(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    outputChannel?: vscode.OutputChannel,
    skipDiscovery = false,
  ): Promise<GxTestRunSummary> {
    if (!skipDiscovery && !request.include && !this._hasDiscovered) {
      await this.ensureDiscovered(token);
      if (token.isCancellationRequested) {
        return {
          total: 0,
          passed: 0,
          failed: 0,
          errored: 0,
          skipped: 0,
          cancelled: true,
        };
      }
    }

    const selectedTests = this.collectLeafTests(request);
    const run = this.controller.createTestRun(request);
    const summary: GxTestRunSummary = {
      total: selectedTests.length,
      passed: 0,
      failed: 0,
      errored: 0,
      skipped: 0,
      cancelled: false,
    };

    const writeOutput = (text: string) => {
      if (!text) {
        return;
      }
      run.appendOutput(formatTerminalOutput(text));
      if (outputChannel) {
        outputChannel.appendLine(text);
      }
    };

    try {
      if (selectedTests.length === 0) {
        writeOutput("[GXtest] No GeneXus tests selected or discovered.");
        return summary;
      }

      for (const item of selectedTests) {
        run.enqueued(item);
      }

      const isTrusted = this.options?.isWorkspaceTrusted
        ? this.options.isWorkspaceTrusted()
        : BackendManager.isWorkspaceTrusted();

      if (!isTrusted) {
        const msg =
          "GXtest execution is disabled in untrusted workspaces. Trust this workspace to run GeneXus tests.";
        summary.errorCode = "UntrustedWorkspace";
        summary.errorMessage = msg;
        writeOutput(`[GXtest] ${msg}`);
        for (const item of selectedTests) {
          run.errored(item, new vscode.TestMessage(msg));
          summary.errored++;
        }
        return summary;
      }

      // GXtest receives and reports only the object name, so its result cannot be tied to one of
      // several tests that share that name in different modules.
      const runnableTests = selectedTests.filter((item) => {
        const targetName = this.getTargetName(item);
        if (!this._ambiguousNames.has(targetName.toLowerCase())) {
          return true;
        }
        const msg = `More than one test is named ${targetName}. Rename one of them to run it from the editor.`;
        writeOutput(`[GXtest] ERROR: ${msg}`);
        run.errored(item, new vscode.TestMessage(msg));
        summary.errored++;
        return false;
      });

      const batches = buildSafeTestBatches(runnableTests, (item) => this.getTargetName(item));
      const { signal, dispose } = toAbortSignal(token);

      try {
        for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
          const batch = batches[batchIndex];
          if (token.isCancellationRequested) {
            summary.cancelled = true;
            this.markRemainingSkipped(run, batches.slice(batchIndex), summary);
            writeOutput("[GXtest] Test run cancelled.");
            break;
          }

          const targetNames = batch.map((item) => this.getTargetName(item));
          const invalidTargets = targetNames.filter((n) => !isSafeTestTarget(n));
          if (invalidTargets.length > 0) {
            const invalidMsg = `Invalid test target name(s): ${invalidTargets.join(", ")}`;
            writeOutput(`[GXtest] ERROR: ${invalidMsg}`);
            for (const item of batch) {
              run.errored(item, new vscode.TestMessage(invalidMsg));
              summary.errored++;
            }
            continue;
          }

          for (const item of batch) {
            run.started(item);
          }

          writeOutput(
            `[GXtest] Running batch ${batchIndex + 1}/${batches.length}: ${targetNames.join(", ")}`,
          );

          const toolArgs =
            targetNames.length === 1
              ? { name: targetNames[0] }
              : { targets: targetNames };

          let response: any;
          try {
            response = await this.provider.callMcpTool(
              "genexus_test",
              toolArgs,
              TEST_EXECUTION_TIMEOUT_MS,
              signal,
            );
          } catch (err) {
            if (isAbortError(err) || token.isCancellationRequested) {
              summary.cancelled = true;
              this.markRemainingSkipped(run, batches.slice(batchIndex), summary);
              writeOutput("[GXtest] Test run cancelled.");
              break;
            }
            const errorMsg = formatMcpErrorMessage("GXtest execution failed", err);
            Logger.error(`[Nexus IDE] GXtest batch failed: ${errorMsg}`);
            writeOutput(`[GXtest] ERROR: ${errorMsg}`);
            summary.errorMessage = errorMsg;
            for (const item of batch) {
              run.errored(item, new vscode.TestMessage(errorMsg));
              summary.errored++;
            }
            continue;
          }

          if (token.isCancellationRequested) {
            summary.cancelled = true;
            this.markRemainingSkipped(run, batches.slice(batchIndex), summary);
            writeOutput("[GXtest] Test run cancelled.");
            break;
          }

          const parsed = parseStructuredTestResponse(response, targetNames);
          if (parsed.outputText) {
            writeOutput(parsed.outputText);
          }
          if (parsed.errorMessage) {
            summary.errorMessage = parsed.errorMessage;
          }

          for (const item of batch) {
            const targetName = this.getTargetName(item);
            const entry = parsed.results.get(targetName.toLowerCase());
            if (!entry) {
              run.failed(item, new vscode.TestMessage("No test result returned by GXtest."));
              summary.failed++;
              continue;
            }

            switch (entry.status) {
              case "passed":
                run.passed(item, entry.durationMs);
                summary.passed++;
                break;
              case "skipped":
                run.skipped(item);
                summary.skipped++;
                break;
              case "errored": {
                const msg = new vscode.TestMessage(
                  entry.message || "GXtest encountered an execution error.",
                );
                if (item.uri) {
                  msg.location = new vscode.Location(item.uri, item.range ?? new vscode.Range(0, 0, 0, 0));
                }
                run.errored(item, msg, entry.durationMs);
                summary.errored++;
                break;
              }
              default: {
                const msg = new vscode.TestMessage(
                  entry.message || "Test failed. Check GXtest output in Test Results.",
                );
                if (item.uri) {
                  msg.location = new vscode.Location(item.uri, item.range ?? new vscode.Range(0, 0, 0, 0));
                }
                run.failed(item, msg, entry.durationMs);
                summary.failed++;
                break;
              }
            }
          }

          // Stop remaining batches immediately when GXtest or MSBuild is missing
          if (parsed.errorCode === "GXtestNotInstalled" || parsed.errorCode === "MsBuildNotFound") {
            summary.errorCode = parsed.errorCode;
            if (batchIndex + 1 < batches.length) {
              this.markRemainingSkipped(run, batches.slice(batchIndex + 1), summary);
            }
            break;
          }

          if (token.isCancellationRequested) {
            summary.cancelled = true;
            if (batchIndex + 1 < batches.length) {
              this.markRemainingSkipped(run, batches.slice(batchIndex + 1), summary);
            }
            writeOutput("[GXtest] Test run cancelled.");
            break;
          }
        }
      } finally {
        dispose();
      }
    } finally {
      run.end();
    }

    return summary;
  }

  private getTargetName(item: vscode.TestItem): string {
    return this._metadata.get(item)?.name ?? item.label;
  }

  private collectLeafTests(request: vscode.TestRunRequest): vscode.TestItem[] {
    const excludedIds = new Set<string>((request.exclude ?? []).map((item) => item.id));
    const collected: vscode.TestItem[] = [];
    const seenIds = new Set<string>();

    const visit = (item: vscode.TestItem) => {
      if (excludedIds.has(item.id) || seenIds.has(item.id)) {
        return;
      }

      const meta = this._metadata.get(item);
      if (meta?.kind === "test" || (item.children.size === 0 && meta?.kind !== "folder")) {
        seenIds.add(item.id);
        collected.push(item);
        return;
      }

      item.children.forEach((child) => visit(child));
    };

    if (request.include && request.include.length > 0) {
      for (const item of request.include) {
        visit(item);
      }
    } else {
      this.controller.items.forEach((item) => visit(item));
    }

    return collected;
  }

  private markRemainingSkipped(
    run: vscode.TestRun,
    remainingBatches: readonly vscode.TestItem[][],
    summary: GxTestRunSummary,
  ): void {
    for (const batch of remainingBatches) {
      for (const item of batch) {
        run.skipped(item);
        summary.skipped++;
      }
    }
  }

  public dispose(): void {
    for (const disposable of this._disposables) {
      disposable.dispose();
    }
    this._testItemsByName.clear();
    this._discoveredByType.clear();
  }
}
