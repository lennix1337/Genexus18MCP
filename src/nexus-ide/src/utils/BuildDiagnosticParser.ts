import * as vscode from "vscode";
import { VALID_TYPES } from "./GxPartMapper";
import { GxUriParser } from "./GxUriParser";

export const BUILD_DIAGNOSTIC_SOURCE = "GeneXus Build";

export type BuildOutcomeKind = "Succeeded" | "PartialSuccess" | "Failed";

export interface ParsedBuildDiagnostic {
  message: string;
  severity: vscode.DiagnosticSeverity;
  line: number; // 1-based
  column: number; // 1-based
  code?: string;
  objectName?: string;
  objectType?: string;
  part?: string;
  /**
   * True when objectName came from a generated source file (e.g., `foo.cs`)
   * rather than an explicit GeneXus object reference; only bind to a separate
   * URI if it matches a known mirror entry or fallback target.
   */
  isGeneratedFileHint?: boolean;
}

export interface ParsedBuildResult {
  diagnostics: ParsedBuildDiagnostic[];
  errorCount: number;
  warningCount: number;
  reportedErrorCount?: number;
  reportedWarningCount?: number;
  truncated: boolean;
  followUpJobId?: string;
  status?: string;
  effectiveStatus?: string;
  summaryText?: string;
}

export interface BuildOutcomeEvaluation {
  outcome: BuildOutcomeKind;
  errorCount: number;
  warningCount: number;
  status?: string;
  reorgRequired: boolean;
}

export interface DiagnosticUriGroup {
  uri: vscode.Uri;
  diagnostics: vscode.Diagnostic[];
}

const KNOWN_PARTS = new Set([
  "Source",
  "Rules",
  "Events",
  "Variables",
  "Structure",
  "Layout",
  "Indexes",
  "Documentation",
  "Help",
  "Conditions",
  "WebForm",
]);

const RX_GX_OBJECT_TAG = /\[gx-object=([^\s\]]+)(?:\s+phase=[^\]]+)?\]/i;
const RX_CODE = /\b((?:spc|gen|src|qry|gtm|mtd|pmm|rgz|rgo|CS|MSB|NU|GX)\d{3,5})\b/i;
const RX_MSBUILD_TEMP = /\bGxBuild_[A-Za-z0-9_]+\.msbuild\b/i;
const RX_FILE_LINE_COL = /^(.+?)\((\d+)(?:,(\d+))?\)\s*:\s*(?:(error|warning)\s+([A-Za-z]+\d+)\s*:\s*)?(.*)$/i;
const RX_QUOTED_OBJECT = /(?:in\s+(?:(Procedure|Transaction|WebPanel|DataProvider|SDPanel|SDT|StructuredDataType|Table|Attribute|Domain|DataView|object)\s+)?|object\s+|on\s+)['"]([A-Za-z_][\w.:-]*)['"]/i;
const RX_TYPED_QUOTED_OBJECT = /\b(Procedure|Transaction|WebPanel|DataProvider|SDPanel|SDT|StructuredDataType|Table|Attribute|Domain|DataView)\s+['"]([A-Za-z_][\w.-]*)['"]/i;
const RX_PAREN_LINE_COL = /\((?:([A-Za-z]+)\s*,\s*)?(?:line\s+)?(\d+)(?:\s*,\s*(?:col(?:umn)?\s+)?(\d+))?\)/i;
const RX_INLINE_LINE = /\bline\s+(\d+)(?:\s*,\s*(?:col(?:umn)?\s+)?(\d+))?\b/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readString(obj: Record<string, unknown> | null, ...keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function readNumber(obj: Record<string, unknown> | null, ...keys: string[]): number | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === "string" && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function readBoolean(obj: Record<string, unknown> | null, ...keys: string[]): boolean | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "boolean") {
      return val;
    }
  }
  return undefined;
}

function readArray(obj: Record<string, unknown> | null, ...keys: string[]): unknown[] | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val)) {
      return val;
    }
  }
  return undefined;
}

function isBuildLikeObject(obj: Record<string, unknown> | null): boolean {
  if (!obj) return false;
  return (
    "errors" in obj ||
    "Errors" in obj ||
    "warnings" in obj ||
    "Warnings" in obj ||
    "newWarnings" in obj ||
    "errorCount" in obj ||
    "ErrorCount" in obj ||
    "warningCount" in obj ||
    "WarningCount" in obj ||
    "ErrorsDetailed" in obj ||
    "errorsDetailed" in obj ||
    "Status" in obj ||
    "status" in obj ||
    "effective_status" in obj
  );
}

export function unwrapBuildPayload(rawResult: unknown): Record<string, unknown> | null {
  const top = asRecord(rawResult);
  if (!top) return null;

  const inner = asRecord(top.result);
  if (inner && isBuildLikeObject(inner)) {
    return inner;
  }

  return top;
}

function normalizeValidType(rawType?: string): string | undefined {
  if (!rawType) return undefined;
  const lower = rawType.trim().toLowerCase();
  for (const valid of VALID_TYPES) {
    if (valid.toLowerCase() === lower) {
      return valid;
    }
  }
  return undefined;
}

function normalizeKnownPart(rawPart?: string): string | undefined {
  if (!rawPart) return undefined;
  const lower = rawPart.trim().toLowerCase();
  for (const part of KNOWN_PARTS) {
    if (part.toLowerCase() === lower) {
      return part;
    }
  }
  return undefined;
}

function splitTypedObjectName(raw: string): { objectType?: string; objectName?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const maybeType = normalizeValidType(trimmed.slice(0, colonIdx));
    const rest = trimmed.slice(colonIdx + 1).trim();
    if (maybeType && rest) {
      return { objectType: maybeType, objectName: rest };
    }
  }

  return { objectName: trimmed };
}

function parseFileToken(fileToken: string): {
  objectName?: string;
  part?: string;
  isGeneratedFileHint?: boolean;
} {
  const trimmed = fileToken.trim();
  if (!trimmed || RX_MSBUILD_TEMP.test(trimmed)) {
    return {};
  }

  const normalized = trimmed.replace(/\\/g, "/");
  const baseName = normalized.split("/").pop() || "";
  if (!baseName) return {};

  if (/\.gx$/i.test(baseName)) {
    const withoutGx = baseName.replace(/\.gx$/i, "");
    const segments = withoutGx.split(".");
    if (segments.length > 1) {
      const maybePart = normalizeKnownPart(segments[segments.length - 1]);
      if (maybePart) {
        return {
          objectName: segments.slice(0, -1).join("."),
          part: maybePart,
        };
      }
    }
    return { objectName: withoutGx };
  }

  if (/\.cs$/i.test(baseName)) {
    let stem = baseName.replace(/\.cs$/i, "");
    if (stem.toLowerCase().endsWith("_bc")) {
      stem = stem.slice(0, -3);
    }
    if (stem.length > 0) {
      return { objectName: stem, isGeneratedFileHint: true };
    }
    return {};
  }

  // Plain object name like `MyProc(12,5): error ...`
  if (/^[A-Za-z_][\w.:-]*$/.test(baseName) && !normalized.includes("/")) {
    return { objectName: baseName };
  }

  return {};
}

export function parseBuildLine(
  rawLine: string,
  defaultSeverity: vscode.DiagnosticSeverity,
): ParsedBuildDiagnostic {
  const message = rawLine.trim();
  let line = 1;
  let column = 1;
  let code: string | undefined;
  let objectName: string | undefined;
  let objectType: string | undefined;
  let part: string | undefined;
  let isGeneratedFileHint = false;
  let severity = defaultSeverity;

  const gxTagMatch = RX_GX_OBJECT_TAG.exec(message);
  if (gxTagMatch) {
    const split = splitTypedObjectName(gxTagMatch[1]);
    objectType = split.objectType;
    objectName = split.objectName;
  }

  const fileLocMatch = RX_FILE_LINE_COL.exec(message);
  if (fileLocMatch) {
    const fileToken = fileLocMatch[1];
    const parsedLine = parseInt(fileLocMatch[2], 10);
    const parsedCol = fileLocMatch[3] ? parseInt(fileLocMatch[3], 10) : 1;
    if (Number.isFinite(parsedLine) && parsedLine >= 1) {
      line = parsedLine;
    }
    if (Number.isFinite(parsedCol) && parsedCol >= 1) {
      column = parsedCol;
    }

    if (fileLocMatch[4]) {
      severity =
        fileLocMatch[4].toLowerCase() === "warning"
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Error;
    }
    if (fileLocMatch[5]) {
      code = fileLocMatch[5];
    }

    if (!objectName) {
      const fromFile = parseFileToken(fileToken);
      if (fromFile.objectName) {
        const split = splitTypedObjectName(fromFile.objectName);
        objectType = objectType ?? split.objectType;
        objectName = split.objectName;
        part = part ?? fromFile.part;
        isGeneratedFileHint = Boolean(fromFile.isGeneratedFileHint);
      }
    }
  }

  if (!objectName) {
    const typedMatch = RX_TYPED_QUOTED_OBJECT.exec(message);
    if (typedMatch) {
      objectType = normalizeValidType(typedMatch[1]);
      objectName = typedMatch[2];
    } else {
      const quotedMatch = RX_QUOTED_OBJECT.exec(message);
      if (quotedMatch) {
        const maybeType = normalizeValidType(quotedMatch[1]);
        const split = splitTypedObjectName(quotedMatch[2]);
        objectType = maybeType ?? split.objectType;
        objectName = split.objectName;
      }
    }
  }

  if (line === 1 && !fileLocMatch) {
    const parenMatch = RX_PAREN_LINE_COL.exec(message);
    if (parenMatch) {
      part = part ?? normalizeKnownPart(parenMatch[1]);
      const parsedLine = parseInt(parenMatch[2], 10);
      const parsedCol = parenMatch[3] ? parseInt(parenMatch[3], 10) : 1;
      if (Number.isFinite(parsedLine) && parsedLine >= 1) {
        line = parsedLine;
      }
      if (Number.isFinite(parsedCol) && parsedCol >= 1) {
        column = parsedCol;
      }
    } else {
      const inlineMatch = RX_INLINE_LINE.exec(message);
      if (inlineMatch) {
        const parsedLine = parseInt(inlineMatch[1], 10);
        const parsedCol = inlineMatch[2] ? parseInt(inlineMatch[2], 10) : 1;
        if (Number.isFinite(parsedLine) && parsedLine >= 1) {
          line = parsedLine;
        }
        if (Number.isFinite(parsedCol) && parsedCol >= 1) {
          column = parsedCol;
        }
      }
    }
  }

  if (!code) {
    const codeMatch = RX_CODE.exec(message);
    if (codeMatch) {
      code = codeMatch[1];
    }
  }

  return {
    message,
    severity,
    line,
    column,
    code,
    objectName,
    objectType,
    part,
    isGeneratedFileHint,
  };
}

function parseEntry(
  item: unknown,
  defaultSeverity: vscode.DiagnosticSeverity,
): ParsedBuildDiagnostic[] {
  if (typeof item === "string") {
    const trimmed = item.trim();
    return trimmed ? [parseBuildLine(trimmed, defaultSeverity)] : [];
  }

  const obj = asRecord(item);
  if (!obj) {
    return [];
  }

  const rawMessage =
    readString(obj, "message", "Message", "rewritten", "raw", "description") ?? "";
  const location = readString(obj, "location", "Location");
  const sampleLocations = readArray(obj, "sampleLocations", "SampleLocations");

  if (!rawMessage && !location) {
    return [];
  }

  const severityStr = readString(obj, "severity", "Severity")?.toLowerCase();
  const severity =
    severityStr === "warning"
      ? vscode.DiagnosticSeverity.Warning
      : severityStr === "error" || severityStr === "critical"
        ? vscode.DiagnosticSeverity.Error
        : defaultSeverity;

  // Compact deduplicated warning shape from LifecycleResponseShaper:
  // { message, count, sampleLocations: [...] }
  const count = readNumber(obj, "count", "Count");
  if (
    defaultSeverity === vscode.DiagnosticSeverity.Warning &&
    sampleLocations &&
    sampleLocations.length > 0
  ) {
    const suffix = count && count > 1 ? ` (${count}x)` : "";
    const parsedFromSamples: ParsedBuildDiagnostic[] = [];
    for (const sample of sampleLocations) {
      if (typeof sample !== "string" || !sample.trim()) continue;
      const parsed = parseBuildLine(sample, severity);
      if (suffix && !parsed.message.includes(suffix)) {
        parsed.message = `${parsed.message}${suffix}`;
      }
      parsedFromSamples.push(parsed);
    }
    if (parsedFromSamples.length > 0) {
      return parsedFromSamples;
    }
  }

  const combinedText =
    location && rawMessage && !rawMessage.includes(location)
      ? `${location}: ${rawMessage}`
      : rawMessage || location || "";
  const parsed = parseBuildLine(combinedText, severity);

  const explicitCode = readString(obj, "code", "Code");
  if (explicitCode) {
    parsed.code = explicitCode;
  }

  const explicitObj = readString(obj, "gxObject", "GxObject", "object", "Object", "objectName");
  if (explicitObj) {
    const split = splitTypedObjectName(explicitObj);
    parsed.objectType = split.objectType ?? parsed.objectType;
    parsed.objectName = split.objectName ?? parsed.objectName;
    parsed.isGeneratedFileHint = false;
  }

  const explicitType = normalizeValidType(
    readString(obj, "objectType", "ObjectType", "type", "Type"),
  );
  if (explicitType) {
    parsed.objectType = explicitType;
  }

  const explicitPart = normalizeKnownPart(readString(obj, "part", "Part"));
  if (explicitPart) {
    parsed.part = explicitPart;
  }

  const explicitLine = readNumber(obj, "line", "Line");
  if (explicitLine !== undefined && explicitLine >= 1) {
    parsed.line = Math.floor(explicitLine);
  }

  const explicitCol = readNumber(obj, "column", "Column", "col");
  if (explicitCol !== undefined && explicitCol >= 1) {
    parsed.column = Math.floor(explicitCol);
  }

  if (count && count > 1 && !parsed.message.includes(`(${count}x)`)) {
    parsed.message = `${parsed.message} (${count}x)`;
  }

  return [parsed];
}

export function parseBuildDiagnostics(rawResult: unknown): ParsedBuildResult {
  const top = asRecord(rawResult);
  const payload = unwrapBuildPayload(rawResult);
  if (!payload) {
    return {
      diagnostics: [],
      errorCount: 0,
      warningCount: 0,
      truncated: false,
    };
  }

  const diagnostics: ParsedBuildDiagnostic[] = [];
  const rawErrors = readArray(payload, "errors", "Errors") ?? [];
  const rawDetailed = readArray(payload, "errorsDetailed", "ErrorsDetailed") ?? [];

  if (rawErrors.length > 0) {
    for (let i = 0; i < rawErrors.length; i++) {
      const entries = parseEntry(rawErrors[i], vscode.DiagnosticSeverity.Error);
      const detail = i < rawDetailed.length ? asRecord(rawDetailed[i]) : null;
      for (const entry of entries) {
        if (detail) {
          if (!entry.objectName) {
            const detailObj = readString(detail, "gxObject", "GxObject");
            if (detailObj) {
              const split = splitTypedObjectName(detailObj);
              entry.objectType = entry.objectType ?? split.objectType;
              entry.objectName = split.objectName;
              entry.isGeneratedFileHint = false;
            }
          }
          if (!entry.code) {
            entry.code = readString(detail, "code", "Code");
          }
        }
        diagnostics.push(entry);
      }
    }
  } else if (rawDetailed.length > 0) {
    for (const detailItem of rawDetailed) {
      diagnostics.push(...parseEntry(detailItem, vscode.DiagnosticSeverity.Error));
    }
  } else {
    const singleError = readString(payload, "error", "Error") ?? readString(top, "error", "Error");
    if (singleError) {
      diagnostics.push(parseBuildLine(singleError, vscode.DiagnosticSeverity.Error));
    }
  }

  const rawWarnings = readArray(payload, "warnings", "Warnings") ?? [];
  const rawNewWarnings = readArray(payload, "newWarnings") ?? [];
  const warningSource = rawWarnings.length > 0 ? rawWarnings : rawNewWarnings;
  for (const warnItem of warningSource) {
    diagnostics.push(...parseEntry(warnItem, vscode.DiagnosticSeverity.Warning));
  }

  const parsedErrors = diagnostics.filter(
    (d) => d.severity === vscode.DiagnosticSeverity.Error,
  ).length;
  const parsedWarnings = diagnostics.filter(
    (d) => d.severity === vscode.DiagnosticSeverity.Warning,
  ).length;

  const reportedErrorCount = readNumber(payload, "errorCount", "ErrorCount", "totalErrors");
  const reportedWarningCount = readNumber(payload, "warningCount", "WarningCount", "warningTotal");
  const truncated =
    readBoolean(payload, "truncated", "Truncated") === true ||
    (reportedErrorCount !== undefined && reportedErrorCount > rawErrors.length && rawErrors.length > 0);

  const followUpJobId =
    readString(payload, "jobId", "job_id", "operationId", "taskId", "TaskId", "workerTaskId") ??
    readString(top, "jobId", "job_id", "operationId", "taskId", "TaskId", "workerTaskId");

  return {
    diagnostics,
    errorCount: Math.max(parsedErrors, reportedErrorCount ?? 0),
    warningCount: Math.max(parsedWarnings, reportedWarningCount ?? 0),
    reportedErrorCount,
    reportedWarningCount,
    truncated,
    followUpJobId,
    status: readString(payload, "status", "Status") ?? readString(top, "status", "Status"),
    effectiveStatus:
      readString(payload, "effective_status", "effectiveStatus") ??
      readString(top, "effective_status", "effectiveStatus"),
    summaryText:
      readString(payload, "summary", "output", "Output", "message", "Message") ??
      readString(top, "summary", "output", "Output", "message", "Message"),
  };
}

export function evaluateBuildOutcome(
  rawResult: unknown,
  parsed: ParsedBuildResult,
): BuildOutcomeEvaluation {
  const payload = unwrapBuildPayload(rawResult);
  if (!payload) {
    return {
      outcome: "Failed",
      errorCount: parsed.errorCount,
      warningCount: parsed.warningCount,
      reorgRequired: false,
    };
  }

  const status = parsed.effectiveStatus ?? parsed.status;
  const statusLower = status?.toLowerCase();
  const partialSuccess =
    readBoolean(payload, "partial_success", "PartialSuccess") === true ||
    statusLower === "partialsuccess";
  const reorgRequired =
    readBoolean(payload, "reorgRequired", "ReorgRequired") === true ||
    statusLower === "reorgrequired";
  const buildMode = readString(payload, "buildMode", "BuildMode", "Action");
  const isBuildAll = buildMode?.toLowerCase() === "buildall";
  const buildAllDone = readBoolean(payload, "buildAllDone", "BuildAllDone");
  const exitCode = readNumber(payload, "exitCode", "ExitCode");

  if (reorgRequired || (isBuildAll && buildAllDone === false)) {
    return {
      outcome: "Failed",
      errorCount: parsed.errorCount,
      warningCount: parsed.warningCount,
      status,
      reorgRequired,
    };
  }

  if (partialSuccess) {
    return {
      outcome: "PartialSuccess",
      errorCount: parsed.errorCount,
      warningCount: parsed.warningCount,
      status: status ?? "PartialSuccess",
      reorgRequired: false,
    };
  }

  if (
    statusLower === "failed" ||
    statusLower === "error" ||
    statusLower === "cancelled" ||
    statusLower === "stalled"
  ) {
    return {
      outcome: "Failed",
      errorCount: parsed.errorCount,
      warningCount: parsed.warningCount,
      status,
      reorgRequired: false,
    };
  }

  if (parsed.errorCount > 0) {
    return {
      outcome: "Failed",
      errorCount: parsed.errorCount,
      warningCount: parsed.warningCount,
      status,
      reorgRequired: false,
    };
  }

  if (
    statusLower === "succeeded" ||
    statusLower === "success" ||
    statusLower === "succeededwithgaps"
  ) {
    return {
      outcome: "Succeeded",
      errorCount: 0,
      warningCount: parsed.warningCount,
      status,
      reorgRequired: false,
    };
  }

  if (exitCode !== undefined && exitCode !== 0) {
    return {
      outcome: "Failed",
      errorCount: parsed.errorCount,
      warningCount: parsed.warningCount,
      status,
      reorgRequired: false,
    };
  }

  if (parsed.reportedErrorCount === 0 && (exitCode === undefined || exitCode === 0)) {
    return {
      outcome: "Succeeded",
      errorCount: 0,
      warningCount: parsed.warningCount,
      status,
      reorgRequired: false,
    };
  }

  return {
    outcome: "Failed",
    errorCount: parsed.errorCount,
    warningCount: parsed.warningCount,
    status,
    reorgRequired: false,
  };
}

function resolveUriForParsedDiagnostic(
  entry: ParsedBuildDiagnostic,
  fallbackUri?: vscode.Uri,
): vscode.Uri | null {
  if (entry.isGeneratedFileHint && entry.objectName) {
    const mirrorMatch = GxUriParser.findMirrorEntryByName(
      entry.objectName,
      entry.objectType,
      entry.part,
    );
    if (mirrorMatch) {
      return GxUriParser.resolveDiagnosticUri({
        objectName: mirrorMatch.name,
        objectType: mirrorMatch.type,
        part: entry.part ?? mirrorMatch.part,
        fallbackUri,
      });
    }
    if (fallbackUri) {
      return fallbackUri;
    }
  }

  return GxUriParser.resolveDiagnosticUri({
    objectName: entry.objectName,
    objectType: entry.objectType,
    part: entry.part,
    fallbackUri,
  });
}

export function groupDiagnosticsByUri(
  parsed: ParsedBuildResult,
  fallbackUri?: vscode.Uri,
): Map<string, DiagnosticUriGroup> {
  const groups = new Map<string, DiagnosticUriGroup>();

  for (const entry of parsed.diagnostics) {
    const uri = resolveUriForParsedDiagnostic(entry, fallbackUri);
    if (!uri) {
      continue;
    }

    const zeroLine = Math.max(0, entry.line - 1);
    const zeroCol = Math.max(0, entry.column - 1);
    const range = new vscode.Range(zeroLine, zeroCol, zeroLine, zeroCol + 1);
    const diagnostic = new vscode.Diagnostic(range, entry.message, entry.severity);
    diagnostic.source = BUILD_DIAGNOSTIC_SOURCE;
    if (entry.code) {
      diagnostic.code = entry.code;
    }

    const key = uri.toString();
    const existing = groups.get(key);
    if (existing) {
      existing.diagnostics.push(diagnostic);
    } else {
      groups.set(key, { uri, diagnostics: [diagnostic] });
    }
  }

  return groups;
}
