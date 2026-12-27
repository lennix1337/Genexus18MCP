import { hasMcpFailureFlag, isMcpSuccessResponse } from "./McpResponseStatus";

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
  } else if (hasMcpFailureFlag(envelope)) {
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
