import { getErrorMessage } from "../../shared/utils.js";
import type { McpToolResult } from "./types.js";

export function toolError(text: string): McpToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Posts a tool's payload to the worker. The answer is a tool result when the call failed, and
 * otherwise the reply, whose `body` is empty when it could not be read.
 */
export async function postToWorker<T>(
  workerUrl: string,
  path: string,
  tool: string,
  payload: unknown,
  service = tool,
): Promise<McpToolResult | { status: number; body: Partial<T> }> {
  try {
    const res = await fetch(`${workerUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = ((await res.json().catch(() => null)) ?? {}) as Partial<T> & { error?: string };
    if (res.ok) return { status: res.status, body };
    return toolError(`${tool} failed: ${body.error || `${service} service returned HTTP ${res.status}`}`);
  } catch (err) {
    return toolError(`${tool} could not reach the worker: ${getErrorMessage(err)}`);
  }
}
