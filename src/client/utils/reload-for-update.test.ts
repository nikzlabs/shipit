import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reloadForUpdate } from "./reload-for-update.js";

const HTTP_URL = "http://node.tail1234.ts.net/session/abc";
const SHELL = '<!doctype html><title>100% "new" build — ✓</title>';

function shell(over: Partial<Response> = {}): Partial<Response> {
  return {
    status: 200,
    headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
    text: () => Promise.resolve(SHELL),
    ...over,
  };
}

function stubPage(href: string, respond: () => Partial<Response>) {
  const location = { href, protocol: new URL(href).protocol, reload: vi.fn() };
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => respond());
  vi.stubGlobal("location", location);
  vi.stubGlobal("fetch", fetchMock);
  return { location, fetchMock };
}

function swappedIn(href: string): unknown {
  expect(href).toMatch(/^javascript:/);
  return JSON.parse(decodeURIComponent(href.slice("javascript:".length)));
}

describe("reloadForUpdate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("swaps in the new shell on http instead of loading the page", async () => {
    const { location, fetchMock } = stubPage(HTTP_URL, () => shell());
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);

    await reloadForUpdate();

    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe(HTTP_URL);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ cache: "no-store", redirect: "error", signal });
    expect(swappedIn(location.href)).toBe(SHELL);
    expect(location.reload).not.toHaveBeenCalled();
  });

  it("reloads normally over https", async () => {
    const { location, fetchMock } = stubPage("https://shipit.example.com/session/abc", () => shell());

    await reloadForUpdate();

    expect(location.reload).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each<[string, () => Partial<Response>]>([
    ["a failed fetch", () => { throw new TypeError("Failed to fetch"); }],
    ["a 502", () => shell({ status: 502 })],
    ["an empty 204", () => shell({ status: 204 })],
    ["an answer that is not a page", () => shell({ headers: new Headers({ "content-type": "application/json" }) })],
    ["a body that breaks off", () => shell({ text: () => Promise.reject(new TypeError("network error")) })],
  ])("retries on http after %s", async (_name, bad) => {
    let calls = 0;
    const { location } = stubPage(HTTP_URL, () => (++calls === 1 ? bad() : shell()));

    const done = reloadForUpdate();
    await vi.advanceTimersByTimeAsync(2_000);
    await done;

    expect(calls).toBe(2);
    expect(swappedIn(location.href)).toBe(SHELL);
    expect(location.reload).not.toHaveBeenCalled();
  });

  it("falls back to a normal reload when no attempt returns the page", async () => {
    const { location, fetchMock } = stubPage(HTTP_URL, () => shell({ status: 502 }));

    const done = reloadForUpdate();
    await vi.advanceTimersByTimeAsync(60_000);
    await done;

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(location.reload).toHaveBeenCalledOnce();
    expect(location.href).toBe(HTTP_URL);
  });

  it("falls back to a normal reload when the swap is blocked", async () => {
    const { location } = stubPage(HTTP_URL, () => shell());

    await reloadForUpdate();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(location.reload).toHaveBeenCalledOnce();
  });
});
