import { unwrapMcpResponsePayload } from "./McpResponseEnvelope";

/**
 * Returns the payload of a `genexus_structure` read, or undefined when the read
 * failed or has an unknown shape. SDT reads return the bare payload; the other
 * reads return `{ status: "ok", result: payload }`.
 */
export function readStructurePayload(
  response: unknown,
  listKey: "children" | "indexes",
): Record<string, unknown> | undefined {
  const record = unwrapMcpResponsePayload(response);
  if (!record) return undefined;
  return Array.isArray(record[listKey]) ? record : undefined;
}
