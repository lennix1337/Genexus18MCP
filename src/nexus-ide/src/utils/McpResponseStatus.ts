/**
 * Returns true when an MCP tool payload represents a successful outcome:
 * canonical `"status": "ok"` or legacy `"status": "Success"` (case-insensitive),
 * with no `isError`, `success: false`, `ok: false`, or `error` field present.
 */
export function isMcpSuccessResponse(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }

  const payload = result as Record<string, unknown>;
  if (
    payload.isError === true ||
    payload.success === false ||
    payload.ok === false
  ) {
    return false;
  }

  const hasErrorField =
    typeof payload.error === "string"
      ? payload.error.trim().length > 0
      : payload.error !== undefined &&
        payload.error !== null &&
        payload.error !== false;
  if (hasErrorField) {
    return false;
  }

  if (typeof payload.status !== "string") {
    return false;
  }

  const normalizedStatus = payload.status.trim().toLowerCase();
  return normalizedStatus === "ok" || normalizedStatus === "success";
}
