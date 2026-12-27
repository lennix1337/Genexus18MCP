/**
 * Returns true when an MCP tool payload contains a non-empty `error` field:
 * a non-empty trimmed string, or any value other than `undefined`, `null`, or `false`.
 */
export function hasMcpErrorField(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }

  const payload = result as Record<string, unknown>;
  return typeof payload.error === "string"
    ? payload.error.trim().length > 0
    : payload.error !== undefined &&
        payload.error !== null &&
        payload.error !== false;
}

/**
 * Returns true when an MCP tool payload carries a boolean failure flag
 * (`isError: true`, `success: false`, `ok: false`) or a non-empty `error` field.
 */
export function hasMcpFailureFlag(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }

  const payload = result as Record<string, unknown>;
  return (
    payload.isError === true ||
    payload.success === false ||
    payload.ok === false ||
    hasMcpErrorField(payload)
  );
}

/**
 * Returns true when an MCP tool payload represents a successful outcome:
 * canonical `"status": "ok"` or legacy `"status": "Success"` (case-insensitive),
 * with no `isError`, `success: false`, `ok: false`, or `error` field present.
 */
export function isMcpSuccessResponse(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }

  const payload = result as Record<string, unknown>;
  if (hasMcpFailureFlag(payload)) {
    return false;
  }

  if (typeof payload.status !== "string") {
    return false;
  }

  const normalizedStatus = payload.status.trim().toLowerCase();
  return normalizedStatus === "ok" || normalizedStatus === "success";
}
