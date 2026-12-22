import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_INTERFACE_SDK_SOURCE } from "../../server/shared/agent-interface-sdk/bootstrap.js";
import { isAgentInterfaceRequest } from "../../server/shared/agent-interface-sdk/protocol.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("window.shipit browser runtime", () => {
  it("handshakes, publishes visibility, and correlates an agent response", async () => {
    const iframe = document.createElement("iframe");
    document.body.append(iframe);
    const child = iframe.contentWindow as Window & {
      eval(source: string): unknown;
      MessageEvent: typeof MessageEvent;
      shipit?: {
        embedded: boolean;
        ready: Promise<void>;
        visibility: { current: boolean | null; subscribe(fn: (visible: boolean) => void): () => void };
        agent: { sendMessage(input: { text: string }): Promise<{ status: "submitted" }> };
      };
    };
    // A preview navigation makes the referrer differ from the host origin.
    Object.defineProperty(child.document, "referrer", { value: "https://session--3001.example.test/app", configurable: true });
    const parentOrigin = window.location.origin;
    const parentPost = vi.spyOn(child.parent, "postMessage").mockImplementation(() => undefined);
    child.eval(AGENT_INTERFACE_SDK_SOURCE);

    expect(child.shipit?.embedded).toBe(false);
    expect(parentPost).toHaveBeenCalledWith({ source: "shipit-preview", type: "ready" }, "*");

    child.dispatchEvent(new child.MessageEvent("message", {
      source: child.parent,
      origin: parentOrigin,
      data: { source: "shipit-preview", type: "visibility", visible: true },
    }));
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
    child.dispatchEvent(new child.MessageEvent("message", {
      source: child.parent,
      origin: parentOrigin,
      data: {
        source: "shipit-preview",
        type: "agent_message_result",
        requestId: request.requestId,
        ok: true,
        status: "submitted",
      },
    }));
    await expect(sent).resolves.toEqual({ status: "submitted" });
  });

  // Plain http off localhost: `crypto` exists there, `crypto.randomUUID` does not.
  it("sends and correlates messages outside a secure context", async () => {
    const iframe = document.createElement("iframe");
    document.body.append(iframe);
    const child = iframe.contentWindow as Window & {
      eval(source: string): unknown;
      MessageEvent: typeof MessageEvent;
      shipit?: {
        ready: Promise<void>;
        agent: { sendMessage(input: { text: string }): Promise<{ status: "submitted" }> };
      };
    };
    Object.defineProperty(child, "crypto", {
      value: { getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(bytes) },
      configurable: true,
    });
    const parentPost = vi.spyOn(child.parent, "postMessage").mockImplementation(() => undefined);
    child.eval(AGENT_INTERFACE_SDK_SOURCE);
    const post = (data: Record<string, unknown>) => child.dispatchEvent(new child.MessageEvent("message", {
      source: child.parent,
      origin: window.location.origin,
      data: { source: "shipit-preview", ...data },
    }));
    post({ type: "visibility", visible: true });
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
    post({ type: "agent_message_result", requestId: second.requestId, ok: false, error: "refused" });
    post({ type: "agent_message_result", requestId: first.requestId, ok: true, status: "submitted" });
    expect(await outcomes).toEqual([
      { status: "fulfilled", value: { status: "submitted" } },
      { status: "rejected", reason: expect.objectContaining({ message: "refused" }) as unknown },
    ]);
  });

  it("pins the host origin after the first handshake message", async () => {
    const iframe = document.createElement("iframe");
    document.body.append(iframe);
    const child = iframe.contentWindow as Window & {
      eval(source: string): unknown;
      MessageEvent: typeof MessageEvent;
      shipit?: { visibility: { current: boolean | null } };
    };
    vi.spyOn(child.parent, "postMessage").mockImplementation(() => undefined);
    child.eval(AGENT_INTERFACE_SDK_SOURCE);

    const post = (origin: string, visible: boolean) => child.dispatchEvent(new child.MessageEvent("message", {
      source: child.parent,
      origin,
      data: { source: "shipit-preview", type: "visibility", visible },
    }));

    post(window.location.origin, true);
    expect(child.shipit?.visibility.current).toBe(true);
    post("https://attacker.example", false);
    expect(child.shipit?.visibility.current).toBe(true);
  });
});
