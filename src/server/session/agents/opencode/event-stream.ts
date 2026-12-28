import { getErrorMessage } from "../../../shared/utils.js";
import type { FetchFn } from "../opencode2/server.js";

const CONNECT_TIMEOUT_MS = 2_000;

export interface OpencodeEventStream {
  url: string;
  authorization: string;
  fetchFn: FetchFn;
  controller: AbortController;
  /** Gets the `data` of each server-sent event. */
  onData: (payload: string) => void;
  log: (message: string) => void;
}

/** Reads a server's event stream. Resolves at its first chunk, or when it failed or took too long to connect. */
export async function openEventStream(stream: OpencodeEventStream): Promise<void> {
  let connected = (): void => {};
  const ready = new Promise<void>((resolve) => { connected = resolve; });
  const timer = setTimeout(connected, CONNECT_TIMEOUT_MS);
  void read(stream, connected).finally(() => {
    clearTimeout(timer);
    connected();
  });
  await ready;
  clearTimeout(timer);
}

async function read(stream: OpencodeEventStream, connected: () => void): Promise<void> {
  const { url, authorization, fetchFn, controller, onData, log } = stream;
  try {
    const res = await fetchFn(url, {
      headers: { Authorization: authorization, Accept: "text/event-stream" },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      if (!res.ok) log(`the tool-start stream returned HTTP ${String(res.status)}`);
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let data: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      connected();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line === "") {
          if (data.length > 0) onData(data.join("\n"));
          data = [];
        } else if (line.startsWith("data:")) {
          data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
        }
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) log(`the tool-start stream failed: ${getErrorMessage(err)}`);
  }
}
