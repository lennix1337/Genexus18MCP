export type McpErrorPayload = {
  code?: string;
  error?: string;
  message?: string;
  hint?: string;
  status?: string;
  target?: string;
  part?: string;
  details?: string;
  objectName?: string;
  objectType?: string;
  availableParts?: string[];
};

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeObjectPayload(candidate: Record<string, unknown>): McpErrorPayload | undefined {
  const nestedError =
    candidate.error && typeof candidate.error === "object" && !Array.isArray(candidate.error)
      ? (candidate.error as Record<string, unknown>)
      : undefined;

  const stringError = nonEmptyString(candidate.error);
  const nestedMessage = nestedError ? nonEmptyString(nestedError.message) : undefined;
  const nestedCode = nestedError ? nonEmptyString(nestedError.code) : undefined;
  const nestedHint = nestedError ? nonEmptyString(nestedError.hint) : undefined;
  const nestedDetails = nestedError ? nonEmptyString(nestedError.details) : undefined;

  const code = nonEmptyString(candidate.code) ?? nestedCode;
  const message = nonEmptyString(candidate.message);
  const error = stringError ?? nestedMessage ?? (nestedError ? nestedCode : undefined);
  const hint = nestedHint ?? nonEmptyString(candidate.hint);
  const details = nonEmptyString(candidate.details) ?? nestedDetails;
  const status = nonEmptyString(candidate.status);
  const target = nonEmptyString(candidate.target);
  const part = nonEmptyString(candidate.part);
  const objectName = nonEmptyString(candidate.objectName);
  const objectType = nonEmptyString(candidate.objectType);
  const availableParts = Array.isArray(candidate.availableParts)
    ? candidate.availableParts.filter((item): item is string => typeof item === "string")
    : undefined;

  if (
    code !== undefined ||
    error !== undefined ||
    message !== undefined ||
    hint !== undefined ||
    details !== undefined ||
    status !== undefined ||
    target !== undefined ||
    part !== undefined ||
    objectName !== undefined ||
    objectType !== undefined ||
    (availableParts !== undefined && availableParts.length > 0)
  ) {
    return {
      code,
      error,
      message,
      hint,
      status,
      target,
      part,
      details,
      objectName,
      objectType,
      availableParts,
    };
  }

  return undefined;
}

function tryParseErrorMessage(message: string): McpErrorPayload {
  const normalized = message.startsWith("Error: ")
    ? message.substring("Error: ".length)
    : message;

  try {
    const parsed = JSON.parse(normalized);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const normalizedPayload = normalizeObjectPayload(parsed as Record<string, unknown>);
      if (normalizedPayload) {
        return normalizedPayload;
      }
    }
  } catch {
    // Fall back to raw error text when it is not JSON.
  }

  return { error: normalized };
}

export class GxMcpToolError extends Error {
  public readonly payload: McpErrorPayload;
  public readonly rawResult: unknown;

  constructor(rawResult: unknown, fallbackMessage = "MCP tool failed") {
    const extracted = extractMcpError(rawResult);
    const message =
      extracted.error ||
      extracted.message ||
      (extracted.code === "outcome_unknown"
        ? "Operation outcome is unknown"
        : fallbackMessage);
    super(message);
    this.name = "GxMcpToolError";
    this.payload =
      extracted.error === undefined &&
      extracted.message === undefined &&
      extracted.code !== "outcome_unknown"
        ? { ...extracted, error: message }
        : extracted;
    this.rawResult = rawResult;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function hasMcpError(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }

  const candidate = result as Record<string, unknown>;
  if (candidate.isError === true) {
    return true;
  }

  if (
    typeof candidate.status === "string" &&
    candidate.status.trim().toLowerCase() === "error"
  ) {
    return true;
  }

  if (typeof candidate.error === "string") {
    return candidate.error.trim().length > 0;
  }

  return (
    candidate.error !== undefined &&
    candidate.error !== null &&
    candidate.error !== false
  );
}

export function throwIfMcpError(
  result: unknown,
  fallbackMessage?: string,
): void {
  if (hasMcpError(result)) {
    throw new GxMcpToolError(result, fallbackMessage);
  }
}

export function extractMcpError(rawError: unknown): McpErrorPayload {
  if (rawError === null || rawError === undefined) {
    return {};
  }

  if (rawError instanceof GxMcpToolError) {
    return rawError.payload;
  }

  if (rawError instanceof Error) {
    return tryParseErrorMessage(rawError.message);
  }

  if (typeof rawError === "object" && !Array.isArray(rawError)) {
    const normalizedPayload = normalizeObjectPayload(rawError as Record<string, unknown>);
    if (normalizedPayload) {
      return normalizedPayload;
    }
    return {};
  }

  if (typeof rawError === "string") {
    return tryParseErrorMessage(rawError);
  }

  return { error: String(rawError) };
}

export function formatMcpErrorMessage(prefix: string, rawError: unknown): string {
  const payload = extractMcpError(rawError);
  const baseMessage =
    payload.error ||
    payload.message ||
    (payload.code === "outcome_unknown" ? "Operation outcome is unknown" : "Unknown failure");
  const segments = [prefix, baseMessage];

  if (payload.hint) {
    segments.push(`Hint: ${payload.hint}`);
  }

  if (payload.target) {
    segments.push(`Object: ${payload.target}`);
  }

  if (payload.part) {
    segments.push(`Part: ${payload.part}`);
  }

  if (payload.objectType && payload.objectName) {
    segments.push(`Resolved object: ${payload.objectType} ${payload.objectName}`);
  }

  if (payload.details) {
    segments.push(payload.details);
  }

  if (payload.code === "outcome_unknown") {
    segments.push("Inspect the operation before retrying");
  }

  if (Array.isArray(payload.availableParts) && payload.availableParts.length > 0) {
    segments.push(`Available parts: ${payload.availableParts.join(", ")}`);
  }

  return segments.join(" | ");
}
