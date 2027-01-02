import * as vscode from "vscode";
import { GxFileSystemProvider } from "./gxFileSystem";
import { GxBuildDiagnosticProvider } from "./diagnosticProvider";
import { GxUriParser } from "./utils/GxUriParser";
import {
  getGatewayFailureMessage,
  stringifyGatewayResult,
} from "./managers/CommandRunner";
import { formatMcpErrorMessage } from "./utils/McpErrorFormatter";
import { Logger } from "./utils/Logger";

export const GX_TASK_TYPE = "genexus";
export const BUILD_POLL_WAIT_SECONDS = 30;
export const MIN_UNCHANGED_POLL_DELAY_MS = 500;

export type GxBuildTaskAction =
  | "build_all"
  | "build"
  | "rebuild"
  | "reorg"
  | "specify";

export interface GxTaskDefinition extends vscode.TaskDefinition {
  type: typeof GX_TASK_TYPE;
  action: GxBuildTaskAction;
  target?: string;
  mode?: "compile_check";
  environment?: string;
  force?: boolean;
}

const VALID_ACTIONS = new Set<string>([
  "build_all",
  "build",
  "rebuild",
  "reorg",
  "specify",
]);

function normalizeLineEndings(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

export function diffTailLines(
  previous: readonly string[],
  next: readonly string[],
): string[] {
  if (next.length === 0) {
    return [];
  }
  if (previous.length === 0) {
    return [...next];
  }

  const maxOverlap = Math.min(previous.length, next.length);
  for (let overlap = maxOverlap; overlap > 0; overlap--) {
    let matches = true;
    for (let i = 0; i < overlap; i++) {
      if (previous[previous.length - overlap + i] !== next[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return next.slice(overlap);
    }
  }

  return [...next];
}

function readStatusPayload(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (obj.result && typeof obj.result === "object" && !Array.isArray(obj.result)) {
    return obj.result as Record<string, unknown>;
  }
  return obj;
}

function extractJobId(payload: Record<string, unknown> | undefined): string | undefined {
  if (!payload) return undefined;
  for (const key of ["job_id", "operationId", "TaskId", "taskId"]) {
    const val = payload[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractStatusText(payload: Record<string, unknown> | undefined): string {
  if (!payload) return "";
  const val = payload.status ?? payload.Status;
  return typeof val === "string" ? val.trim() : "";
}

function extractPhaseText(payload: Record<string, unknown> | undefined): string | undefined {
  if (!payload) return undefined;
  const val = payload.phase ?? payload.Phase;
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function extractTailLines(payload: Record<string, unknown> | undefined): string[] {
  if (!payload) return [];
  const raw = payload.TailLines ?? payload.tailLines;
  if (!Array.isArray(raw)) return [];
  return raw.filter((line): line is string => typeof line === "string");
}

function extractSnapshot(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const meta = (raw as Record<string, unknown>)._meta;
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const snapshot = (meta as Record<string, unknown>).snapshot;
    if (typeof snapshot === "string" && snapshot.trim().length > 0) {
      return snapshot.trim();
    }
  }
  return undefined;
}

function isRunningStatus(status: string): boolean {
  return /^(running|queued)$/i.test(status);
}

function isSuccessStatus(status: string): boolean {
  return /^(succeeded|success)$/i.test(status);
}

function isReorgRequiredStatus(status: string): boolean {
  return /^reorgrequired$/i.test(status);
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown };
  return err.name === "AbortError" || err.code === "ABORT_ERR";
}

export class GxBuildTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number>();

  public readonly onDidWrite: vscode.Event<string> = this.writeEmitter.event;
  public readonly onDidClose: vscode.Event<number> = this.closeEmitter.event;

  private cancelled = false;
  private finished = false;
  private cancelRequested = false;
  private activeJobId: string | undefined;
  private abortController: AbortController | undefined;

  constructor(
    private readonly provider: Pick<GxFileSystemProvider, "callMcpTool">,
    private readonly buildDiagnostics: GxBuildDiagnosticProvider,
    private readonly definition: GxTaskDefinition,
  ) {}

  public open(): void {
    void this.run();
  }

  public handleInput(data: string): void {
    if (data === "\x03") {
      void this.cancelBuild("Build cancelled by user (Ctrl+C).");
    }
  }

  public close(): void {
    if (!this.finished) {
      void this.cancelBuild("Build task terminated.");
    }
  }

  private writeLine(line: string): void {
    this.writeEmitter.fire(`${normalizeLineEndings(line)}\r\n`);
  }

  private finish(exitCode: number): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.closeEmitter.fire(exitCode);
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
  }

  private async cancelBuild(reason: string): Promise<void> {
    if (this.finished || this.cancelRequested) {
      return;
    }
    this.cancelled = true;
    this.cancelRequested = true;
    this.abortController?.abort();
    this.writeLine(`[GeneXus] ${reason}`);

    if (this.activeJobId) {
      try {
        await this.provider.callMcpTool(
          "genexus_lifecycle",
          { action: "cancel", job_id: this.activeJobId },
          30000,
        );
        this.writeLine(`[GeneXus] Cancellation sent for job ${this.activeJobId}.`);
      } catch (error) {
        Logger.warn(`[Nexus IDE] Failed to cancel build job ${this.activeJobId}: ${error}`);
        this.writeLine(
          `[GeneXus] Warning: failed to notify Gateway of cancellation: ${error}`,
        );
      }
    }

    this.finish(1);
  }

  private resolveTarget(): string | undefined {
    const explicit = this.definition.target?.trim();
    if (explicit) {
      return explicit;
    }

    if (this.definition.action === "build" || this.definition.action === "specify") {
      const activeUri = GxUriParser.getActiveGxUri();
      if (activeUri) {
        const name = GxUriParser.getObjectName(activeUri).trim();
        if (name) {
          return name;
        }
      }
    }

    return undefined;
  }

  private buildLifecycleArgs(resolvedTarget?: string): Record<string, unknown> {
    const args: Record<string, unknown> = {
      action: this.definition.action,
    };

    if (
      resolvedTarget &&
      (this.definition.action === "build" || this.definition.action === "specify")
    ) {
      args.target = resolvedTarget;
    }

    if (this.definition.mode) {
      args.mode = this.definition.mode;
    }

    if (this.definition.environment?.trim()) {
      args.environment = this.definition.environment.trim();
    }

    if (typeof this.definition.force === "boolean") {
      args.force = this.definition.force;
    }

    return args;
  }

  private async run(): Promise<void> {
    this.buildDiagnostics.clear();

    const resolvedTarget = this.resolveTarget();
    if (
      (this.definition.action === "build" || this.definition.action === "specify") &&
      !resolvedTarget
    ) {
      const msg = "Select or open a GeneXus object to build.";
      this.writeLine(`[GeneXus] Error: ${msg}`);
      this.finish(1);
      return;
    }

    const args = this.buildLifecycleArgs(resolvedTarget);
    const targetSuffix = resolvedTarget ? ` (${resolvedTarget})` : "";
    this.writeLine(`[GeneXus] Starting ${this.definition.action}${targetSuffix}...`);

    let lastPhase: string | undefined;
    let lastTailLines: string[] = [];

    const streamProgress = (rawResult: unknown): boolean => {
      let progressed = false;
      const payload = readStatusPayload(rawResult);
      const phase = extractPhaseText(payload);
      if (phase && phase !== lastPhase) {
        lastPhase = phase;
        this.writeLine(`[Phase] ${phase}`);
        progressed = true;
      }

      const tailLines = extractTailLines(payload);
      if (tailLines.length > 0) {
        const delta = diffTailLines(lastTailLines, tailLines);
        for (const line of delta) {
          this.writeLine(line);
        }
        if (delta.length > 0) {
          progressed = true;
        }
        lastTailLines = tailLines;
      }
      return progressed;
    };

    this.abortController = new AbortController();

    try {
      let rawResult = await this.provider.callMcpTool(
        "genexus_lifecycle",
        args,
        600000,
        this.abortController.signal,
      );

      if (this.cancelled) {
        const lateJobId = extractJobId(readStatusPayload(rawResult));
        if (lateJobId && !this.activeJobId) {
          this.activeJobId = lateJobId;
          try {
            await this.provider.callMcpTool(
              "genexus_lifecycle",
              { action: "cancel", job_id: lateJobId },
              30000,
            );
          } catch {
            // Best-effort cancellation for job started during cancel race.
          }
        }
        this.finish(1);
        return;
      }

      let payload = readStatusPayload(rawResult);
      this.activeJobId = extractJobId(payload);
      let status = extractStatusText(payload);
      let lastSnapshot = extractSnapshot(rawResult);

      streamProgress(rawResult);

      while (!this.cancelled && this.activeJobId && isRunningStatus(status)) {
        const pollStartedAt = Date.now();
        const prevSnapshot = lastSnapshot;
        const pollArgs: Record<string, unknown> = {
          action: "status",
          job_id: this.activeJobId,
          until: "change",
          wait_seconds: BUILD_POLL_WAIT_SECONDS,
        };
        if (lastSnapshot) {
          pollArgs.since = lastSnapshot;
        }

        rawResult = await this.provider.callMcpTool(
          "genexus_lifecycle",
          pollArgs,
          120000,
          this.abortController.signal,
        );

        if (this.cancelled) {
          this.finish(1);
          return;
        }

        payload = readStatusPayload(rawResult);
        status = extractStatusText(payload);
        const nextSnapshot = extractSnapshot(rawResult);
        lastSnapshot = nextSnapshot ?? lastSnapshot;
        const progressed = streamProgress(rawResult);

        const unchangedSnapshot =
          nextSnapshot === undefined || nextSnapshot === prevSnapshot;
        if (isRunningStatus(status) && !progressed && unchangedSnapshot) {
          const elapsedMs = Date.now() - pollStartedAt;
          if (elapsedMs < MIN_UNCHANGED_POLL_DELAY_MS) {
            await delayWithAbort(
              MIN_UNCHANGED_POLL_DELAY_MS - elapsedMs,
              this.abortController.signal,
            );
          }
        }
      }

      if (this.cancelled) {
        this.finish(1);
        return;
      }

      const diagSummary = this.buildDiagnostics.updateFromBuildStatus(
        rawResult,
        resolvedTarget,
      );

      if (isReorgRequiredStatus(status)) {
        const summaryText = stringifyGatewayResult(
          payload?.summary ?? payload?.message ?? payload?.output ?? payload?.Output,
        );
        if (summaryText) {
          this.writeLine(`[GeneXus] ${summaryText}`);
        }
        const environment = this.definition.environment?.trim();
        const nextStep = environment
          ? `Reorganization applies to the active environment. Select '${environment}' before running "GeneXus: Run Reorg".`
          : 'Run "GeneXus: Run Reorg" and retry the build.';
        this.writeLine(
          `[GeneXus] ${this.definition.action}${targetSuffix} requires database reorganization. ${nextStep}`,
        );
        const notificationMessage =
          summaryText ||
          "GeneXus Knowledge Base requires database reorganization before continuing.";
        if (environment) {
          void vscode.window.showWarningMessage(`${notificationMessage} ${nextStep}`);
        } else {
          void Promise.resolve(
            vscode.window.showWarningMessage(notificationMessage, "Run Reorg"),
          )
            .then(async (selection) => {
              if (selection === "Run Reorg") {
                await vscode.commands.executeCommand("nexus-ide.runReorg");
              }
            })
            .catch((error) => {
              Logger.error(`[Nexus IDE] Failed to handle Reorg prompt: ${error}`);
            });
        }

        const rawExitCode = payload?.ExitCode ?? payload?.exitCode;
        const exitCode =
          typeof rawExitCode === "number" && rawExitCode !== 0 ? rawExitCode : 1;
        this.finish(exitCode);
        return;
      }

      const failureMessage = getGatewayFailureMessage("GeneXus build failed", rawResult);
      const succeeded = !failureMessage && isSuccessStatus(status);

      if (succeeded) {
        const summaryText = stringifyGatewayResult(
          payload?.summary ?? payload?.message ?? payload?.output ?? payload?.Output,
        );
        if (summaryText) {
          this.writeLine(summaryText);
        }
        this.writeLine(
          `[GeneXus] ${this.definition.action}${targetSuffix} succeeded (${diagSummary.errorCount} error(s), ${diagSummary.warningCount} warning(s)).`,
        );
        this.finish(0);
        return;
      }

      const errDetail =
        failureMessage ??
        `The Gateway did not confirm completion (status: ${status || "none"}).`;
      this.writeLine(`[GeneXus] ${errDetail}`);
      if (diagSummary.errorCount === 0) {
        this.buildDiagnostics.publishFallbackError(errDetail);
      }
      this.writeLine(
        `[GeneXus] ${this.definition.action}${targetSuffix} failed (${Math.max(1, diagSummary.errorCount)} error(s), ${diagSummary.warningCount} warning(s)).`,
      );

      const rawExitCode = payload?.ExitCode ?? payload?.exitCode;
      const exitCode =
        typeof rawExitCode === "number" && rawExitCode !== 0 ? rawExitCode : 1;
      this.finish(exitCode);
    } catch (error) {
      if (this.cancelled || isAbortError(error)) {
        this.finish(1);
        return;
      }

      const formatted = formatMcpErrorMessage("GeneXus build failed", error);
      Logger.error(`[Nexus IDE] ${formatted}`);
      this.writeLine(`[GeneXus] ${formatted}`);
      this.buildDiagnostics.publishFallbackError(formatted);
      this.finish(1);
    }
  }
}

export class GxTaskProvider implements vscode.TaskProvider {
  constructor(
    private readonly provider: Pick<GxFileSystemProvider, "callMcpTool">,
    private readonly buildDiagnostics: GxBuildDiagnosticProvider,
  ) {}

  public provideTasks(): vscode.Task[] {
    return [
      this.createTask(
        { type: GX_TASK_TYPE, action: "build_all" },
        "Build KB",
        vscode.TaskGroup.Build,
      ),
      this.createTask(
        { type: GX_TASK_TYPE, action: "build" },
        "Build Active Object",
        vscode.TaskGroup.Build,
      ),
      this.createTask(
        { type: GX_TASK_TYPE, action: "rebuild" },
        "Rebuild All",
        vscode.TaskGroup.Rebuild,
      ),
      this.createTask(
        { type: GX_TASK_TYPE, action: "reorg" },
        "Reorg",
        vscode.TaskGroup.Build,
      ),
    ];
  }

  public resolveTask(task: vscode.Task): vscode.Task | undefined {
    const def = task.definition as Partial<GxTaskDefinition>;
    if (def.type !== GX_TASK_TYPE || !def.action || !VALID_ACTIONS.has(def.action)) {
      return undefined;
    }

    const resolvedDef: GxTaskDefinition = {
      type: GX_TASK_TYPE,
      action: def.action as GxBuildTaskAction,
      ...(def.target ? { target: def.target } : {}),
      ...(def.mode ? { mode: def.mode } : {}),
      ...(def.environment ? { environment: def.environment } : {}),
      ...(typeof def.force === "boolean" ? { force: def.force } : {}),
    };

    const resolvedTask = new vscode.Task(
      resolvedDef,
      task.scope ?? vscode.TaskScope.Workspace,
      task.name || this.defaultTaskName(resolvedDef),
      "GeneXus",
      new vscode.CustomExecution(async () =>
        new GxBuildTerminal(this.provider, this.buildDiagnostics, resolvedDef),
      ),
      // Programmatic tasks populate the genexus-build DiagnosticCollection directly;
      // do not attach $gx-build to avoid duplicate Problems entries.
      [],
    );
    resolvedTask.group = task.group ?? this.defaultTaskGroup(resolvedDef.action);
    return resolvedTask;
  }

  public createTask(
    definition: GxTaskDefinition,
    name?: string,
    group?: vscode.TaskGroup,
  ): vscode.Task {
    const task = new vscode.Task(
      definition,
      vscode.TaskScope.Workspace,
      name ?? this.defaultTaskName(definition),
      "GeneXus",
      new vscode.CustomExecution(async () =>
        new GxBuildTerminal(this.provider, this.buildDiagnostics, definition),
      ),
      [],
    );
    task.group = group ?? this.defaultTaskGroup(definition.action);
    return task;
  }

  private defaultTaskName(definition: GxTaskDefinition): string {
    switch (definition.action) {
      case "build_all":
        return "Build KB";
      case "build":
        return definition.target
          ? `Build ${definition.target}`
          : "Build Active Object";
      case "rebuild":
        return "Rebuild All";
      case "reorg":
        return "Reorg";
      case "specify":
        return definition.target
          ? `Specify ${definition.target}`
          : "Specify Active Object";
    }
  }

  private defaultTaskGroup(action: GxBuildTaskAction): vscode.TaskGroup {
    return action === "rebuild" ? vscode.TaskGroup.Rebuild : vscode.TaskGroup.Build;
  }
}
