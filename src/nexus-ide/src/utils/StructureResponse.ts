import { isMcpSuccessResponse } from "./McpResponseStatus";

/**
 * Returns the payload of a `genexus_structure` read, or undefined when the read
 * failed or has an unknown shape. SDT reads return the bare payload; the other
 * reads return `{ status: "ok", result: payload }`.
 */
export function readStructurePayload(
  response: unknown,
  listKey: "children" | "indexes",
): Record<string, unknown> | undefined {
  if (!response || typeof response !== "object") return undefined;
  const envelope = response as Record<string, unknown>;
  let payload: unknown = envelope;
  if (envelope.status !== undefined) {
    payload = isMcpSuccessResponse(envelope) ? envelope.result : undefined;
  } else if (envelope.error || envelope.isError || envelope.isTruncated) {
    return undefined;
  }
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  return Array.isArray(record[listKey]) ? record : undefined;
}
