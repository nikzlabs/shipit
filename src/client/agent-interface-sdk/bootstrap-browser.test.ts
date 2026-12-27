import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_INTERFACE_SDK_SOURCE } from "../../server/shared/agent-interface-sdk/bootstrap.js";
import { isAgentInterfaceRequest } from "../../server/shared/agent-interface-sdk/protocol.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

type ChildWindow = Window & {
  eval(source: string): unknown;
  MessageEvent: typeof MessageEvent;
  shipit?: {
    embedded: boolean;
    ready: Promise<void>;
    visibility: { current: boolean | null; subscribe(fn: (visible: boolean) => void): () => void };
    agent: { sendMessage(input: { text: string }): Promise<{ status: "submitted" }> };
  };
};

function mountChild(): ChildWindow {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  return iframe.contentWindow as ChildWindow;
}

function post(child: ChildWindow, data: Record<string, unknown>, origin = window.location.origin): void {
  child.dispatchEvent(new child.MessageEvent("message", {
    source: child.parent,
    origin,
    data: { source: "shipit-preview", ...data },
  }));
}

describe("window.shipit browser runtime", () => {
  it("handshakes, publishes visibility, and correlates an agent response", async () => {
    const child = mountChild();
    // A preview navigation makes the referrer differ from the host origin.
    Object.defineProperty(child.document, "referrer", { value: "https://session--3001.example.test/app", configurable: true });
    const parentOrigin = window.location.origin;
    const parentPost = vi.spyOn(child.parent, "postMessage").mockImplementation(() => undefined);
    child.eval(AGENT_INTERFACE_SDK_SOURCE);

    expect(child.shipit?.embedded).toBe(false);
    expect(parentPost).toHaveBeenCalledWith({ source: "shipit-preview", type: "ready" }, "*");

    post(child, { type: "visibility", visible: true }, parentOrigin);
    await child.shipit?.ready;
    expect(child.shipit?.embedded).toBe(true);
    expect(child.shipit?.visibility.current).toBe(true);
    const listener = vi.fn();
    child.shipit?.visibility.subscribe(listener);
    expect(listener).toHaveBeenCalledWith(true);

    const sent = child.shipit!.agent.sendMessage({ text: "Build it" });
    await Promise.resolve();
    const agentCall = parentPost.mock.calls.find(([message]) =>
      (message as { type?: string }).type === "agent_message");
    const request = agentCall?.[0] as { requestId: string };
    expect(request.requestId).toBeTruthy();
    expect(agentCall?.[1]).toBe(parentOrigin);
    post(child, {
      type: "agent_message_result",
      requestId: request.requestId,
      ok: true,
      status: "submitted",
    }, parentOrigin);
    await expect(sent).resolves.toEqual({ status: "submitted" });
  });

  // Plain http off localhost: `crypto` exists there, `crypto.randomUUID` does not.
  it("sends and correlates messages outside a secure context", async () => {
    const child = mountChild();
    Object.defineProperty(child, "crypto", {
      value: { getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(bytes) },
      configurable: true,
    });
    const parentPost = vi.spyOn(child.parent, "postMessage").mockImplementation(() => undefined);
    child.eval(AGENT_INTERFACE_SDK_SOURCE);
    post(child, { type: "visibility", visible: true });
    await child.shipit!.ready;

    const outcomes = Promise.allSettled([
      child.shipit!.agent.sendMessage({ text: "First" }),
      child.shipit!.agent.sendMessage({ text: "Second" }),
    ]);
    await Promise.resolve();
    const requests = parentPost.mock.calls
      .map(([message]) => message as unknown)
      .filter(isAgentInterfaceRequest);
    expect(requests.map((request) => request.payload.text)).toEqual(["First", "Second"]);

    const [first, second] = requests;
    post(child, { type: "agent_message_result", requestId: second.requestId, ok: false, error: "refused" });
    post(child, { type: "agent_message_result", requestId: first.requestId, ok: true, status: "submitted" });
    expect(await outcomes).toEqual([
      { status: "fulfilled", value: { status: "submitted" } },
      { status: "rejected", reason: expect.objectContaining({ message: "refused" }) as unknown },
    ]);
  });

  it("pins the host origin after the first handshake message", async () => {
    const child = mountChild();
    vi.spyOn(child.parent, "postMessage").mockImplementation(() => undefined);
    child.eval(AGENT_INTERFACE_SDK_SOURCE);

    post(child, { type: "visibility", visible: true }, window.location.origin);
    expect(child.shipit?.visibility.current).toBe(true);
    post(child, { type: "visibility", visible: false }, "https://attacker.example");
    expect(child.shipit?.visibility.current).toBe(true);
  });
});
