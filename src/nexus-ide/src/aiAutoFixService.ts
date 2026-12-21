import * as vscode from "vscode";
import { Logger } from "./utils/Logger";
import { isAbortError, toAbortSignal } from "./utils/cancellation";

export const AUTO_FIX_PREVIEW_SCHEME = "gx-autofix";

const DEFAULT_MAX_INPUT_TOKENS = 8192;
const INPUT_BUDGET_RATIO = 0.75;
const MIN_INPUT_TOKEN_BUDGET = 512;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const CONTEXT_REQUEST_TIMEOUT_MS = 15000;
const CONTEXT_MAX_BYTES = 16384;

export interface AutoFixPromptInput {
  objectName: string;
  partName: string;
  diagnostic: {
    message: string;
    code?: string;
    severity: string;
    line: number; // 1-based
    column: number; // 1-based
  };
  documentText: string;
  semanticContext?: string;
  maxInputTokens?: number;
  countTokens?: (text: string) => Thenable<number> | Promise<number> | number;
}

export interface AutoFixWindowRange {
  startLine: number; // 0-based inclusive
  endLine: number; // 0-based inclusive
}

export interface BuiltAutoFixPrompt {
  prompt: string;
  includedContext: boolean;
  contextTruncated: boolean;
  documentTruncated: boolean;
  windowRange?: AutoFixWindowRange;
  overflowSingleLine?: boolean;
  estimatedTokens: number;
}

export interface ParsedAiFix {
  explanation: string;
  code: string;
}

export interface AutoFixRequest {
  document: vscode.TextDocument;
  diagnostic: vscode.Diagnostic;
  objectName?: string;
  partName?: string;
}

export type AiAutoFixResult =
  | {
      status: "proposed";
      explanation: string;
      code: string;
      previewCode?: string;
      windowRange?: AutoFixWindowRange;
      modelName: string;
      promptText: string;
    }
  | {
      status: "no_model";
      promptText: string;
    }
  | {
      status: "model_error";
      code: string;
      message: string;
      promptText: string;
    }
  | {
      status: "line_too_long";
      message: string;
      promptText: string;
    }
  | {
      status: "no_change";
      explanation: string;
      promptText: string;
    }
  | {
      status: "invalid_response";
      rawText: string;
      promptText: string;
    }
  | {
      status: "cancelled";
    };

export interface AiAutoFixDependencies {
  selectChatModels?: (
    selector?: vscode.LanguageModelChatSelector,
  ) => Thenable<vscode.LanguageModelChat[]> | Promise<vscode.LanguageModelChat[]>;
  callMcpTool?: (
    name: string,
    args?: any,
    customTimeout?: number,
    signal?: AbortSignal,
  ) => Promise<any>;
}

export interface AutoFixUiDependencies {
  showDiff?: (
    originalUri: vscode.Uri,
    previewUri: vscode.Uri,
    title: string,
  ) => Thenable<unknown>;
  showInformationMessage?: (
    message: string,
    ...items: string[]
  ) => Thenable<string | undefined>;
  showWarningMessage?: (
    message: string,
    ...items: string[]
  ) => Thenable<string | undefined>;
  applyEdit?: (edit: vscode.WorkspaceEdit) => Thenable<boolean>;
  writeClipboard?: (text: string) => Thenable<void>;
  openTextDocument?: (uri: vscode.Uri) => Thenable<vscode.TextDocument>;
}

export interface PendingAutoFixProposal {
  previewUri: vscode.Uri;
  documentUri: vscode.Uri;
  originalVersion: number;
  objectName: string;
  partName: string;
  explanation: string;
  modelName: string;
  code: string;
  windowRange?: AutoFixWindowRange;
}

export class AiAutoFixPreviewProvider implements vscode.TextDocumentContentProvider {
  private readonly _documents = new Map<string, string>();
  private readonly _proposals = new Map<string, PendingAutoFixProposal>();
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this._onDidChange.event;

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this._documents.get(uri.toString()) ?? "";
  }

  public update(
    uri: vscode.Uri,
    content: string,
    proposal?: PendingAutoFixProposal,
  ): void {
    const key = uri.toString();
    this._documents.set(key, content);
    if (proposal) {
      this._proposals.set(key, proposal);
    }
    this._onDidChange.fire(uri);
  }

  public getProposal(uri: vscode.Uri): PendingAutoFixProposal | undefined {
    return this._proposals.get(uri.toString());
  }

  public has(uri: vscode.Uri): boolean {
    return this._documents.has(uri.toString());
  }

  public delete(uri: vscode.Uri): void {
    const key = uri.toString();
    this._documents.delete(key);
    this._proposals.delete(key);
  }

  public clear(): void {
    this._documents.clear();
    this._proposals.clear();
  }
}

export function formatDiagnosticCode(code: vscode.Diagnostic["code"]): string | undefined {
  if (code === undefined || code === null) {
    return undefined;
  }
  if (typeof code === "object" && "value" in code) {
    return String(code.value);
  }
  const str = String(code).trim();
  return str.length > 0 ? str : undefined;
}

export function formatDiagnosticSeverity(severity: vscode.DiagnosticSeverity): string {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return "Error";
    case vscode.DiagnosticSeverity.Warning:
      return "Warning";
    case vscode.DiagnosticSeverity.Information:
      return "Information";
    case vscode.DiagnosticSeverity.Hint:
      return "Hint";
    default:
      return "Error";
  }
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function normalizeLineEndings(text: string, eol: "\r\n" | "\n"): string {
  return text.replace(/\r?\n/g, eol);
}

export function spliceWindowReplacement(
  documentText: string,
  windowRange: AutoFixWindowRange,
  replacementCode: string,
): string {
  const eol = detectEol(documentText);
  const lines = documentText.split(/\r?\n/);
  const start = Math.max(0, Math.min(lines.length - 1, windowRange.startLine));
  const end = Math.max(start, Math.min(lines.length - 1, windowRange.endLine));
  const normalizedReplacement = normalizeLineEndings(replacementCode, eol);
  const before = lines.slice(0, start);
  const after = lines.slice(end + 1);
  const parts: string[] = [];
  if (before.length > 0) {
    parts.push(before.join(eol));
  }
  parts.push(normalizedReplacement);
  if (after.length > 0) {
    parts.push(after.join(eol));
  }
  return parts.join(eol);
}

export function buildAutoFixWorkspaceEdit(
  document: vscode.TextDocument,
  code: string,
  windowRange?: AutoFixWindowRange,
): vscode.WorkspaceEdit {
  const eol: "\r\n" | "\n" =
    document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
  const normalizedCode = normalizeLineEndings(code, eol);
  const edit = new vscode.WorkspaceEdit();
  if (windowRange) {
    const lastLine = Math.max(0, document.lineCount - 1);
    const startLine = Math.max(0, Math.min(lastLine, windowRange.startLine));
    const endLine = Math.max(startLine, Math.min(lastLine, windowRange.endLine));
    const targetRange = new vscode.Range(
      new vscode.Position(startLine, 0),
      document.lineAt(endLine).range.end,
    );
    edit.replace(document.uri, targetRange, normalizedCode);
  } else {
    const fullRange = new vscode.Range(
      document.positionAt(0),
      document.positionAt(document.getText().length),
    );
    edit.replace(document.uri, fullRange, normalizedCode);
  }
  return edit;
}

function truncateDocumentAroundLine(
  documentText: string,
  targetLineOneBased: number,
  maxChars: number,
): {
  text: string;
  truncated: boolean;
  windowRange?: AutoFixWindowRange;
  overflowSingleLine: boolean;
} {
  if (documentText.length <= maxChars) {
    return {
      text: documentText,
      truncated: false,
      windowRange: undefined,
      overflowSingleLine: false,
    };
  }

  const lines = documentText.split(/\r?\n/);
  const targetIndex = Math.max(0, Math.min(lines.length - 1, targetLineOneBased - 1));
  const targetLine = lines[targetIndex];
  if (targetLine.length > maxChars) {
    return {
      text: targetLine,
      truncated: true,
      windowRange: undefined,
      overflowSingleLine: true,
    };
  }

  const selected: string[] = [targetLine];
  let usedChars = targetLine.length;
  let startLine = targetIndex;
  let endLine = targetIndex;
  let before = targetIndex - 1;
  let after = targetIndex + 1;

  while (before >= 0 || after < lines.length) {
    let added = false;
    if (before >= 0) {
      const candidate = lines[before];
      if (usedChars + candidate.length + 1 <= maxChars) {
        selected.unshift(candidate);
        usedChars += candidate.length + 1;
        startLine = before;
        before--;
        added = true;
      } else {
        before = -1;
      }
    }
    if (after < lines.length) {
      const candidate = lines[after];
      if (usedChars + candidate.length + 1 <= maxChars) {
        selected.push(candidate);
        usedChars += candidate.length + 1;
        endLine = after;
        after++;
        added = true;
      } else {
        after = lines.length;
      }
    }
    if (!added) {
      break;
    }
  }

  const joined = selected.join("\n");
  if (startLine === 0 && endLine === lines.length - 1) {
    return {
      text: joined,
      truncated: false,
      windowRange: undefined,
      overflowSingleLine: false,
    };
  }

  return {
    text: joined,
    truncated: true,
    windowRange: { startLine, endLine },
    overflowSingleLine: false,
  };
}

function renderPrompt(
  input: AutoFixPromptInput,
  documentSection: string,
  contextSection?: string,
  windowRange?: AutoFixWindowRange,
): string {
  const codeLabel = input.diagnostic.code ? ` [${input.diagnostic.code}]` : "";
  const isWindowed = windowRange !== undefined;
  const startOneBased = windowRange ? windowRange.startLine + 1 : 1;
  const endOneBased = windowRange ? windowRange.endLine + 1 : 1;
  const lines: string[] = [
    "You are a GeneXus 18 expert assistant inside VS Code.",
    "Fix the reported diagnostic in the GeneXus object part below with the smallest safe change.",
    isWindowed
      ? 'Respond ONLY with a valid JSON object matching this schema: {"explanation": "<1-2 sentence explanation>", "code": "<updated lines for the shown line range only>"}.'
      : 'Respond ONLY with a valid JSON object matching this schema: {"explanation": "<1-2 sentence explanation>", "code": "<complete updated part code>"}.',
    isWindowed
      ? `The code below is truncated to lines ${startOneBased}-${endOneBased} (1-based, inclusive) of this part. Return ONLY the complete updated content for lines ${startOneBased}-${endOneBased} without omitting unchanged lines inside that range and without adding lines outside that range.`
      : "Do not omit unchanged lines from `code`; return the complete updated content for this part.",
    "",
    `Object: ${input.objectName}`,
    `Part: ${input.partName}`,
    `Diagnostic (${input.diagnostic.severity}${codeLabel}) at line ${input.diagnostic.line}, column ${input.diagnostic.column}: ${input.diagnostic.message}`,
    "",
    isWindowed
      ? `Current code (lines ${startOneBased}-${endOneBased}):`
      : "Current code:",
    "```genexus",
    documentSection,
    "```",
  ];

  if (contextSection && contextSection.trim().length > 0) {
    lines.push(
      "",
      "Read-only GeneXus KB semantic context (from genexus_analyze):",
      "```json",
      contextSection,
      "```",
    );
  }

  return lines.join("\n");
}

export async function buildAutoFixPrompt(
  input: AutoFixPromptInput,
): Promise<BuiltAutoFixPrompt> {
  const rawMaxTokens =
    typeof input.maxInputTokens === "number" &&
    Number.isFinite(input.maxInputTokens) &&
    input.maxInputTokens > 0
      ? input.maxInputTokens
      : DEFAULT_MAX_INPUT_TOKENS;
  const tokenBudget = Math.max(
    MIN_INPUT_TOKEN_BUDGET,
    Math.floor(rawMaxTokens * INPUT_BUDGET_RATIO),
  );
  const charBudget = tokenBudget * CHARS_PER_TOKEN_ESTIMATE;

  const fullOverhead = renderPrompt(input, "", undefined).length;
  const availableForFull = Math.max(256, charBudget - fullOverhead);
  const windowOverhead = renderPrompt(input, "", undefined, {
    startLine: 99999,
    endLine: 99999,
  }).length;
  const availableForCodeAndContext =
    input.documentText.length <= availableForFull
      ? availableForFull
      : Math.max(256, charBudget - windowOverhead);

  const docSlice = truncateDocumentAroundLine(
    input.documentText,
    input.diagnostic.line,
    availableForCodeAndContext,
  );

  let contextSection: string | undefined;
  let contextTruncated = false;

  if (input.semanticContext && input.semanticContext.trim().length > 0 && !docSlice.truncated) {
    const remainingChars =
      charBudget - renderPrompt(input, docSlice.text, undefined, docSlice.windowRange).length - 120;
    if (remainingChars > 120) {
      const trimmedContext = input.semanticContext.trim();
      if (trimmedContext.length <= remainingChars) {
        contextSection = trimmedContext;
      } else {
        contextSection = `${trimmedContext.slice(0, remainingChars - 24)}\n... [truncated]`;
        contextTruncated = true;
      }
    } else {
      contextTruncated = true;
    }
  } else if (input.semanticContext && input.semanticContext.trim().length > 0) {
    contextTruncated = true;
  }

  let prompt = renderPrompt(input, docSlice.text, contextSection, docSlice.windowRange);

  const measureTokens = async (text: string): Promise<number> => {
    if (input.countTokens) {
      try {
        const count = await input.countTokens(text);
        if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
          return count;
        }
      } catch (err) {
        Logger.debug(`[AiAutoFix] countTokens failed; using char estimate: ${err}`);
      }
    }
    return estimateTokens(text);
  };

  let tokens = await measureTokens(prompt);
  if (tokens > tokenBudget && contextSection) {
    // Shrink or drop semantic context first so the document and diagnostic stay intact.
    const ratio = Math.max(
      0,
      (tokenBudget - estimateTokens(renderPrompt(input, docSlice.text, undefined, docSlice.windowRange))) /
        Math.max(1, tokens),
    );
    const shrunkLength = Math.floor(contextSection.length * ratio);
    if (shrunkLength > 120) {
      contextSection = `${contextSection.slice(0, shrunkLength - 24)}\n... [truncated]`;
      contextTruncated = true;
      prompt = renderPrompt(input, docSlice.text, contextSection, docSlice.windowRange);
      tokens = await measureTokens(prompt);
    }
    if (tokens > tokenBudget) {
      contextSection = undefined;
      contextTruncated = true;
      prompt = renderPrompt(input, docSlice.text, undefined, docSlice.windowRange);
      tokens = await measureTokens(prompt);
    }
  }

  return {
    prompt,
    includedContext: Boolean(contextSection),
    contextTruncated,
    documentTruncated: docSlice.truncated,
    windowRange: docSlice.windowRange,
    overflowSingleLine: docSlice.overflowSingleLine,
    estimatedTokens: tokens,
  };
}

function tryParseFixObject(candidate: string): ParsedAiFix | undefined {
  try {
    const parsed = JSON.parse(candidate);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    const code = typeof obj.code === "string"
      ? obj.code
      : typeof obj.fix === "string"
        ? obj.fix
        : undefined;
    if (!code || code.trim().length === 0) {
      return undefined;
    }
    const rawExplanation =
      typeof obj.explanation === "string"
        ? obj.explanation
        : typeof obj.summary === "string"
          ? obj.summary
          : "";
    const explanation = rawExplanation.trim() || "Proposed AI fix.";
    return { explanation, code };
  } catch {
    return undefined;
  }
}

export function parseAiFixResponse(rawText: string): ParsedAiFix | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return undefined;
  }

  const direct = tryParseFixObject(trimmed);
  if (direct) {
    return direct;
  }

  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fencePattern.exec(trimmed)) !== null) {
    const parsed = tryParseFixObject(match[1].trim());
    if (parsed) {
      return parsed;
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParseFixObject(trimmed.slice(firstBrace, lastBrace + 1));
  }

  return undefined;
}

function isErrorPayload(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (obj.isError === true) {
    return true;
  }
  if (typeof obj.error === "string" && obj.error.trim().length > 0) {
    return true;
  }
  if (obj.error && typeof obj.error === "object") {
    return true;
  }
  return false;
}

function serializeContextPayload(value: unknown): string | undefined {
  if (value === null || value === undefined || isErrorPayload(value)) {
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized && serialized !== "{}" && serialized !== "[]"
      ? serialized
      : undefined;
  } catch {
    return undefined;
  }
}

function extractLanguageModelError(
  error: unknown,
): { code: string; message: string } | undefined {
  if (error instanceof vscode.LanguageModelError) {
    return {
      code: error.code || "Unknown",
      message: error.message || "Language model request failed.",
    };
  }
  if (error instanceof Error) {
    const maybeCode = (error as { code?: unknown }).code;
    if (
      typeof maybeCode === "string" &&
      (maybeCode === "NoPermissions" ||
        maybeCode === "Blocked" ||
        maybeCode === "NotFound" ||
        error.name === "LanguageModelError")
    ) {
      return {
        code: maybeCode,
        message: error.message || "Language model request failed.",
      };
    }
  }
  return undefined;
}

export class AiAutoFixService {
  private readonly selectChatModelsFn: (
    selector?: vscode.LanguageModelChatSelector,
  ) => Thenable<vscode.LanguageModelChat[]> | Promise<vscode.LanguageModelChat[]>;
  private readonly callMcpToolFn?: AiAutoFixDependencies["callMcpTool"];

  constructor(deps: AiAutoFixDependencies = {}) {
    this.selectChatModelsFn =
      deps.selectChatModels ??
      ((selector?: vscode.LanguageModelChatSelector) => {
        if (typeof vscode.lm?.selectChatModels !== "function") {
          return Promise.resolve([]);
        }
        return vscode.lm.selectChatModels(selector);
      });
    this.callMcpToolFn = deps.callMcpTool;
  }

  public async gatherSemanticContext(
    objectName: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!this.callMcpToolFn || !objectName.trim()) {
      return undefined;
    }

    const attempts: Array<Record<string, unknown>> = [
      { name: objectName, mode: "context", maxBytes: CONTEXT_MAX_BYTES },
      { name: objectName, mode: "summary" },
    ];

    for (const args of attempts) {
      if (signal?.aborted) {
        return undefined;
      }
      try {
        const result = await this.callMcpToolFn(
          "genexus_analyze",
          args,
          CONTEXT_REQUEST_TIMEOUT_MS,
          signal,
        );
        const serialized = serializeContextPayload(result);
        if (serialized) {
          return serialized;
        }
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          return undefined;
        }
        Logger.debug(
          `[AiAutoFix] genexus_analyze mode=${String(args.mode)} unavailable for '${objectName}': ${err}`,
        );
      }
    }

    return undefined;
  }

  public async proposeFix(
    request: AutoFixRequest,
    token?: vscode.CancellationToken,
  ): Promise<AiAutoFixResult> {
    if (token?.isCancellationRequested) {
      return { status: "cancelled" };
    }

    const objectName = request.objectName?.trim() || "GeneXusObject";
    const partName = request.partName?.trim() || "Source";
    const documentText = request.document.getText();
    const diagnosticMeta = {
      message: request.diagnostic.message,
      code: formatDiagnosticCode(request.diagnostic.code),
      severity: formatDiagnosticSeverity(request.diagnostic.severity),
      line: request.diagnostic.range.start.line + 1,
      column: request.diagnostic.range.start.character + 1,
    };

    const basePromptPromise = () =>
      buildAutoFixPrompt({
        objectName,
        partName,
        diagnostic: diagnosticMeta,
        documentText,
      });

    let models: vscode.LanguageModelChat[];
    try {
      models = await this.selectChatModelsFn();
    } catch (err) {
      const lmError = extractLanguageModelError(err);
      const fallbackPrompt = (await basePromptPromise()).prompt;
      if (lmError) {
        return {
          status: "model_error",
          code: lmError.code,
          message: lmError.message,
          promptText: fallbackPrompt,
        };
      }
      throw err;
    }

    if (token?.isCancellationRequested) {
      return { status: "cancelled" };
    }

    if (!Array.isArray(models) || models.length === 0) {
      const fallbackPrompt = (await basePromptPromise()).prompt;
      return {
        status: "no_model",
        promptText: fallbackPrompt,
      };
    }

    const model = models[0];
    const { signal, dispose } = toAbortSignal(token);
    let semanticContext: string | undefined;
    try {
      semanticContext = await this.gatherSemanticContext(objectName, signal);
    } finally {
      dispose();
    }

    if (token?.isCancellationRequested) {
      return { status: "cancelled" };
    }

    const built = await buildAutoFixPrompt({
      objectName,
      partName,
      diagnostic: diagnosticMeta,
      documentText,
      semanticContext,
      maxInputTokens: model.maxInputTokens,
      countTokens:
        typeof model.countTokens === "function"
          ? (text) => model.countTokens(text, token)
          : undefined,
    });

    if (token?.isCancellationRequested) {
      return { status: "cancelled" };
    }

    if (built.overflowSingleLine) {
      return {
        status: "line_too_long",
        message: `Diagnostic line ${diagnosticMeta.line} exceeds the model input budget and cannot be safely patched in place.`,
        promptText: built.prompt,
      };
    }

    let rawResponse = "";
    try {
      const messages = [vscode.LanguageModelChatMessage.User(built.prompt)];
      const response = await model.sendRequest(
        messages,
        {
          justification: `Propose an AI fix for GeneXus diagnostic in ${objectName} (${partName}).`,
        },
        token,
      );

      for await (const chunk of response.text) {
        if (token?.isCancellationRequested) {
          return { status: "cancelled" };
        }
        rawResponse += chunk;
      }
    } catch (err) {
      if (token?.isCancellationRequested || isAbortError(err)) {
        return { status: "cancelled" };
      }
      const lmError = extractLanguageModelError(err);
      if (lmError) {
        return {
          status: "model_error",
          code: lmError.code,
          message: lmError.message,
          promptText: built.prompt,
        };
      }
      throw err;
    }

    if (token?.isCancellationRequested) {
      return { status: "cancelled" };
    }

    const parsed = parseAiFixResponse(rawResponse);
    if (!parsed) {
      return {
        status: "invalid_response",
        rawText: rawResponse,
        promptText: built.prompt,
      };
    }

    const eol = detectEol(documentText);
    const normalizedCode = normalizeLineEndings(parsed.code, eol);

    if (built.windowRange) {
      const lines = documentText.split(/\r?\n/);
      const originalSlice = lines
        .slice(built.windowRange.startLine, built.windowRange.endLine + 1)
        .join(eol);
      if (normalizedCode === originalSlice) {
        return {
          status: "no_change",
          explanation: parsed.explanation,
          promptText: built.prompt,
        };
      }

      const previewCode = spliceWindowReplacement(
        documentText,
        built.windowRange,
        normalizedCode,
      );
      return {
        status: "proposed",
        explanation: parsed.explanation,
        code: normalizedCode,
        previewCode,
        windowRange: built.windowRange,
        modelName: model.name || model.id || "VS Code Chat Model",
        promptText: built.prompt,
      };
    }

    if (normalizedCode === documentText) {
      return {
        status: "no_change",
        explanation: parsed.explanation,
        promptText: built.prompt,
      };
    }

    return {
      status: "proposed",
      explanation: parsed.explanation,
      code: normalizedCode,
      modelName: model.name || model.id || "VS Code Chat Model",
      promptText: built.prompt,
    };
  }
}

export function buildPreviewUri(
  documentUri: vscode.Uri,
  objectName: string,
  partName: string,
): vscode.Uri {
  const safeName = objectName.replace(/[^a-zA-Z0-9_.-]/g, "_") || "GeneXusObject";
  const safePart = partName.replace(/[^a-zA-Z0-9_.-]/g, "_") || "Source";
  return vscode.Uri.from({
    scheme: AUTO_FIX_PREVIEW_SCHEME,
    path: `/${safeName}.${safePart}.proposed.gx`,
    query: `source=${encodeURIComponent(documentUri.toString())}`,
  });
}

export async function applyPendingAutoFix(
  previewUri: vscode.Uri,
  previewProvider: AiAutoFixPreviewProvider,
  ui: AutoFixUiDependencies = {},
  documentOverride?: vscode.TextDocument,
): Promise<"applied" | "stale" | "missing" | "failed"> {
  const showInfo =
    ui.showInformationMessage ??
    ((message: string, ...items: string[]) =>
      vscode.window.showInformationMessage(message, ...items));
  const showWarn =
    ui.showWarningMessage ??
    ((message: string, ...items: string[]) =>
      vscode.window.showWarningMessage(message, ...items));
  const applyEdit =
    ui.applyEdit ?? ((edit: vscode.WorkspaceEdit) => vscode.workspace.applyEdit(edit));
  const openTextDocument =
    ui.openTextDocument ??
    ((uri: vscode.Uri) => vscode.workspace.openTextDocument(uri));

  const proposal = previewProvider.getProposal(previewUri);
  if (!proposal) {
    await showWarn("No pending AI Auto-Fix proposal found for this preview.");
    return "missing";
  }

  const targetDoc =
    documentOverride ??
    vscode.workspace.textDocuments.find(
      (doc) => doc.uri.toString() === proposal.documentUri.toString(),
    ) ??
    (await openTextDocument(proposal.documentUri));

  if (targetDoc.version !== proposal.originalVersion) {
    previewProvider.delete(previewUri);
    await showWarn(
      "The document changed while previewing the AI fix. Re-run Auto-Fix to generate an updated proposal.",
    );
    return "stale";
  }

  const edit = buildAutoFixWorkspaceEdit(
    targetDoc,
    proposal.code,
    proposal.windowRange,
  );
  const applied = await applyEdit(edit);
  previewProvider.delete(previewUri);
  if (applied) {
    await showInfo("AI Fix applied! Save to verify.");
    return "applied";
  }

  await showWarn("Could not apply the AI fix to the document.");
  return "failed";
}

export function dismissPendingAutoFix(
  previewUri: vscode.Uri,
  previewProvider: AiAutoFixPreviewProvider,
): boolean {
  const existed = previewProvider.has(previewUri);
  previewProvider.delete(previewUri);
  return existed;
}

export async function presentAutoFixResult(
  document: vscode.TextDocument,
  objectName: string,
  partName: string,
  result: AiAutoFixResult,
  previewProvider: AiAutoFixPreviewProvider,
  ui: AutoFixUiDependencies = {},
): Promise<"applied" | "cancelled" | "handled" | "pending"> {
  const showInfo =
    ui.showInformationMessage ??
    ((message: string, ...items: string[]) =>
      vscode.window.showInformationMessage(message, ...items));
  const showWarn =
    ui.showWarningMessage ??
    ((message: string, ...items: string[]) =>
      vscode.window.showWarningMessage(message, ...items));
  const writeClipboard =
    ui.writeClipboard ?? ((text: string) => vscode.env.clipboard.writeText(text));
  const showDiff =
    ui.showDiff ??
    ((left: vscode.Uri, right: vscode.Uri, title: string) =>
      vscode.commands.executeCommand("vscode.diff", left, right, title));

  if (result.status === "cancelled") {
    return "cancelled";
  }

  if (result.status === "no_model") {
    const choice = await showInfo(
      "No VS Code chat model is available for Auto-Fix. Enable a chat model provider (such as GitHub Copilot) or copy the diagnostic prompt to use in another AI tool.",
      "Copy Diagnostic Prompt",
    );
    if (choice === "Copy Diagnostic Prompt") {
      await writeClipboard(result.promptText);
      await showInfo("Diagnostic prompt copied to clipboard.");
    }
    return "handled";
  }

  if (result.status === "model_error") {
    const guidance =
      result.code === "NoPermissions"
        ? "Access to the VS Code chat model was declined. Grant chat model permission when prompted, enable another chat model, or copy the diagnostic prompt."
        : `VS Code chat model unavailable (${result.code}): ${result.message}. Check your chat model provider settings or copy the diagnostic prompt.`;
    const choice = await showInfo(guidance, "Copy Diagnostic Prompt");
    if (choice === "Copy Diagnostic Prompt") {
      await writeClipboard(result.promptText);
      await showInfo("Diagnostic prompt copied to clipboard.");
    }
    return "handled";
  }

  if (result.status === "line_too_long") {
    const choice = await showWarn(
      `${result.message} Copy the diagnostic prompt to resolve it manually.`,
      "Copy Diagnostic Prompt",
    );
    if (choice === "Copy Diagnostic Prompt") {
      await writeClipboard(result.promptText);
      await showInfo("Diagnostic prompt copied to clipboard.");
    }
    return "handled";
  }

  if (result.status === "no_change") {
    const choice = await showInfo(
      `AI Auto-Fix did not propose any code changes: ${result.explanation}`,
      "Copy Diagnostic Prompt",
    );
    if (choice === "Copy Diagnostic Prompt") {
      await writeClipboard(result.promptText);
    }
    return "handled";
  }

  if (result.status === "invalid_response") {
    const choice = await showWarn(
      "The chat model returned a response that could not be parsed as a code fix. You can copy the diagnostic prompt and retry manually.",
      "Copy Diagnostic Prompt",
    );
    if (choice === "Copy Diagnostic Prompt") {
      await writeClipboard(result.promptText);
    }
    return "handled";
  }

  const originalVersion = document.version;
  const previewUri = buildPreviewUri(document.uri, objectName, partName);
  const previewContent =
    result.previewCode ??
    (result.windowRange
      ? spliceWindowReplacement(document.getText(), result.windowRange, result.code)
      : result.code);
  previewProvider.update(previewUri, previewContent, {
    previewUri,
    documentUri: document.uri,
    originalVersion,
    objectName,
    partName,
    explanation: result.explanation,
    modelName: result.modelName,
    code: result.code,
    windowRange: result.windowRange,
  });

  try {
    await showDiff(
      document.uri,
      previewUri,
      `${objectName} (${partName}) — AI Auto-Fix Preview`,
    );

    const choice = await showInfo(
      `AI Fix (${result.modelName}): ${result.explanation}`,
      "Apply Fix",
      "Cancel",
    );

    if (choice === undefined) {
      // Keep preview content and proposal metadata active until applied, dismissed, or closed.
      return "pending";
    }

    if (choice !== "Apply Fix") {
      previewProvider.delete(previewUri);
      return "cancelled";
    }

    const applyOutcome = await applyPendingAutoFix(
      previewUri,
      previewProvider,
      ui,
      document,
    );
    if (applyOutcome === "applied") {
      return "applied";
    }
    if (applyOutcome === "stale") {
      return "cancelled";
    }
    return "handled";
  } catch (err) {
    previewProvider.delete(previewUri);
    throw err;
  }
}
