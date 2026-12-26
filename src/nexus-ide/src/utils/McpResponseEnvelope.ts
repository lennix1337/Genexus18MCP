import { isMcpSuccessResponse } from "./McpResponseStatus";

function hasErrorField(envelope: Record<string, unknown>): boolean {
  return typeof envelope.error === "string"
    ? envelope.error.trim().length > 0
    : envelope.error !== undefined &&
        envelope.error !== null &&
        envelope.error !== false;
}

/**
 * Unwraps a canonical `McpResponse.Ok` envelope (`{ status: "ok", result: {...} }`)
 * or returns a legacy bare object payload that lacks a `status` field.
 * Returns `undefined` for non-object values, error envelopes, failed statuses,
 * or truncated payloads (`isTruncated: true`).
 */
export function unwrapMcpResponsePayload(
  response: unknown,
): Record<string, unknown> | undefined {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return undefined;
  }

  const envelope = response as Record<string, unknown>;
  if (envelope.isTruncated === true) {
    return undefined;
  }

  let payload: unknown = envelope;
  if (envelope.status !== undefined) {
    payload = isMcpSuccessResponse(envelope) ? envelope.result : undefined;
  } else if (
    envelope.isError === true ||
    envelope.success === false ||
    envelope.ok === false ||
    hasErrorField(envelope)
  ) {
    return undefined;
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }

  const record = payload as Record<string, unknown>;
  if (record.isTruncated === true) {
    return undefined;
  }

  return record;
}
