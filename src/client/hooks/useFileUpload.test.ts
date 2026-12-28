import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { StrictMode } from "react";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useFileUpload, deleteUploadFromServer } from "./useFileUpload.js";
import {
  useFileStore,
  getUploadBytes,
  forgetPendingUploads,
} from "../stores/file-store.js";
import { getSavedDraftUploads } from "../utils/local-storage.js";
import { useSessionStore } from "../stores/session-store.js";
import { useSettingsStore } from "../stores/settings-store.js";
import { resumeSessionInternal } from "../stores/actions/session-actions.js";

function gatedUploads() {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((r) => { release = r; });
  let posts = 0;
  const deletes: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") { deletes.push(url); return { ok: true, json: async () => ({}) }; }
    if (init?.method !== "POST") return { ok: true, json: async () => ({ files: [] }) };
    posts += 1;
    await gate;
    return {
      ok: true,
      json: async () => ({ files: [{ name: "notes.txt", path: "/uploads/notes.txt", size: 4, type: "upload" }] }),
    };
  }));
  return { get posts() { return posts; }, deletes, release: () => release?.() };
}

const SESSION = "session-1";

function stubUploads({ failFirst }: { failFirst: number }) {
  let posts = 0;
  const bodies: FormData[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts += 1;
      bodies.push(init.body as FormData);
      if (posts <= failFirst) {
        return { ok: false, statusText: "Service Unavailable", json: async () => ({ error: "boom" }) };
      }
      return {
        ok: true,
        json: async () => ({ files: [{ name: "notes.txt", path: "/uploads/notes.txt", size: 4, type: "upload" }] }),
      };
    }
    return { ok: true, json: async () => ({ files: [] }) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { get posts() { return posts; }, bodies };
}

beforeEach(() => {
  useFileStore.setState({ sessionUploads: [] });
  forgetPendingUploads();

  useSessionStore.setState({ messages: [], sessionId: SESSION });

  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useFileUpload.retryUpload", () => {
  it("re-POSTs the same bytes instead of removing the chip", async () => {
    const server = stubUploads({ failFirst: 1 });
    const { result } = renderHook(() => useFileUpload(SESSION));

    const file = new File(["hi!!"], "notes.txt", { type: "text/plain" });
    await act(async () => { await result.current.uploadFiles([file]); });

    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("error"));

    act(() => { result.current.retryUpload(0); });

    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("ready"));
    expect(result.current.uploads).toHaveLength(1);
    expect(result.current.getUploadRefs()).toEqual([
      { path: "/uploads/notes.txt", type: "upload" },
    ]);
    expect(server.posts).toBe(2);

    const resent = server.bodies[1].get("file") as File;
    expect(resent.name).toBe("notes.txt");
    expect(await resent.text()).toBe("hi!!");
  });

  it("clears the error so a retried chip stops blocking Send", async () => {
    stubUploads({ failFirst: 1 });
    const { result } = renderHook(() => useFileUpload(SESSION));
    await act(async () => {
      await result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("error"));
    expect(result.current.uploads[0]?.error).toBe("boom");

    act(() => { result.current.retryUpload(0); });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("ready"));
    expect(result.current.uploads[0]?.error).toBeUndefined();
  });

  it("can retry more than once", async () => {
    const server = stubUploads({ failFirst: 2 });
    const { result } = renderHook(() => useFileUpload(SESSION));
    await act(async () => {
      await result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("error"));

    act(() => { result.current.retryUpload(0); });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("error"));
    act(() => { result.current.retryUpload(0); });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("ready"));
    expect(server.posts).toBe(3);
  });

  it("does not re-POST an upload that already succeeded", async () => {

    const server = stubUploads({ failFirst: 0 });
    const { result } = renderHook(() => useFileUpload(SESSION));
    await act(async () => {
      await result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("ready"));

    act(() => { result.current.retryUpload(0); });
    expect(server.posts).toBe(1);

    expect(result.current.uploads).toHaveLength(1);
  });

  it("still retries after the hook is remounted", async () => {

    const server = stubUploads({ failFirst: 1 });
    const first = renderHook(() => useFileUpload(SESSION));
    await act(async () => {
      await first.result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(first.result.current.uploads[0]?.status).toBe("error"));
    first.unmount();

    const second = renderHook(() => useFileUpload(SESSION));
    expect(second.result.current.uploads).toHaveLength(1);
    act(() => { second.result.current.retryUpload(0); });
    await waitFor(() => expect(second.result.current.uploads[0]?.status).toBe("ready"));
    expect(server.posts).toBe(2);
  });
});

describe("useFileUpload — resuming an upload nobody is driving", () => {
  it("uploads a chip attached before the session existed", async () => {
    const server = stubUploads({ failFirst: 0 });
    const { result, rerender } = renderHook(({ sid }) => useFileUpload(sid), {
      initialProps: { sid: undefined as string | undefined },
    });
    await act(async () => {
      await result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    expect(server.posts).toBe(0);
    expect(result.current.uploads[0]?.status).toBe("uploading");

    rerender({ sid: SESSION });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("ready"));
    expect(server.posts).toBe(1);
  });

  it("resumes an upload whose hook went away before the POST started", async () => {

    const server = stubUploads({ failFirst: 0 });
    const first = renderHook(({ sid }) => useFileUpload(sid), {
      initialProps: { sid: undefined as string | undefined },
    });
    await act(async () => {
      await first.result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    expect(server.posts).toBe(0);
    first.unmount();

    const second = renderHook(() => useFileUpload(SESSION));
    await waitFor(() => expect(second.result.current.uploads[0]?.status).toBe("ready"));
    expect(server.posts).toBe(1);
  });

  it("does NOT restart an upload whose request is still running", async () => {

    const server = gatedUploads();
    const first = renderHook(() => useFileUpload(SESSION));
    act(() => {
      void first.result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(server.posts).toBe(1));

    first.unmount();
    const second = renderHook(() => useFileUpload(SESSION));
    await act(async () => { await Promise.resolve(); });
    expect(server.posts).toBe(1);

    await act(async () => { server.release(); await Promise.resolve(); });
    await waitFor(() => expect(second.result.current.uploads[0]?.status).toBe("ready"));
    expect(server.posts).toBe(1);
  });

  it("does not re-POST a chip whose upload is already in flight", async () => {

    const server = gatedUploads();

    const attach = renderHook(() => useFileUpload(undefined));
    await act(async () => {
      await attach.result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    expect(server.posts).toBe(0);
    attach.unmount();

    const { result } = renderHook(() => useFileUpload(SESSION), { wrapper: StrictMode });
    await waitFor(() => expect(server.posts).toBe(1));
    expect(server.posts).toBe(1);

    await act(async () => { server.release(); await Promise.resolve(); });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("ready"));
    expect(server.posts).toBe(1);
  });
});

describe("useFileUpload — retained bytes do not outlive their chips", () => {
  it("releases the bytes on a reset when no session owns the chip", async () => {
    stubUploads({ failFirst: 0 });
    const { result } = renderHook(() => useFileUpload(undefined));
    await act(async () => {
      await result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    const id = result.current.uploads[0].id;
    expect(getUploadBytes(id)).toBeDefined();

    act(() => { useFileStore.getState().reset(); });
    expect(getUploadBytes(id)).toBeUndefined();
  });

  it("releases the bytes when a single chip is removed", async () => {
    stubUploads({ failFirst: 1 });
    const { result } = renderHook(() => useFileUpload(SESSION));
    await act(async () => {
      await result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("error"));
    const id = result.current.uploads[0].id;

    act(() => { result.current.removeUpload(0); });
    expect(getUploadBytes(id)).toBeUndefined();
    expect(result.current.uploads).toHaveLength(0);
  });

});

describe("useFileUpload — an upload removed mid-flight stays removed", () => {
  it("records no draft and deletes the file the server saved (docs/293 req 7)", async () => {

    const server = gatedUploads();

    const { result } = renderHook(() => useFileUpload(SESSION));
    act(() => {
      void result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads).toHaveLength(1));

    act(() => { result.current.removeUpload(0); });
    expect(result.current.uploads).toHaveLength(0);

    await act(async () => { server.release(); await Promise.resolve(); });
    await waitFor(() => expect(server.deletes.some((u) => u.includes("notes.txt?unsent=true"))).toBe(true));

    expect(result.current.uploads).toHaveLength(0);
    expect(getSavedDraftUploads(SESSION)).not.toContain("/uploads/notes.txt");
  });
});

describe("useFileUpload — a write invalidates a listing already in flight", () => {
  it("a landing upload makes an older listing refetch", async () => {
    let listings = 0;
    let releaseListing: (() => void) | undefined;
    const listingGate = new Promise<void>((r) => { releaseListing = r; });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return {
          ok: true,
          json: async () => ({ files: [{ name: "notes.txt", path: "/uploads/notes.txt", size: 4, type: "upload" }] }),
        };
      }
      if (url.includes("/files/uploads")) {
        listings += 1;

        if (listings === 1) await listingGate;
        return { ok: true, json: async () => ({ files: [] }) };
      }
      return { ok: true, json: async () => ({ files: [] }) };
    }));

    const hydration = useFileStore.getState().hydrateUploads(SESSION);
    const { result } = renderHook(() => useFileUpload(SESSION));
    await act(async () => {
      await result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    releaseListing?.();
    await hydration;

    await vi.waitFor(() => expect(listings).toBe(2));
  });

  it("a delete invalidates a listing that started while it was still open", async () => {

    let listings = 0;
    let releaseDelete: (() => void) | undefined;
    let releaseListing: (() => void) | undefined;
    const deleteGate = new Promise<void>((r) => { releaseDelete = r; });
    const listingGate = new Promise<void>((r) => { releaseListing = r; });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        await deleteGate;
        return { ok: true, json: async () => ({}) };
      }
      if (url.includes("/files/uploads")) {
        listings += 1;
        if (listings === 1) await listingGate;
        return { ok: true, json: async () => ({ files: [] }) };
      }
      return { ok: true, json: async () => ({ files: [] }) };
    }));

    const deletion = deleteUploadFromServer(SESSION, "/uploads/notes.txt");
    const hydration = useFileStore.getState().hydrateUploads(SESSION);
    await vi.waitFor(() => expect(listings).toBe(1));
    // A Stop returns the file while its delete runs.
    useSettingsStore.getState().addPendingFile("/uploads/notes.txt");

    releaseDelete?.();
    await deletion;
    expect(useSettingsStore.getState().pendingFiles).toEqual([]);
    releaseListing?.();
    await hydration;

    await vi.waitFor(() => expect(listings).toBe(2));
  });

  it("a refused delete does not spend a listing's refetch budget", async () => {

    let listings = 0;
    let releaseDelete: (() => void) | undefined;
    let releaseListing: (() => void) | undefined;
    const deleteGate = new Promise<void>((r) => { releaseDelete = r; });
    const listingGate = new Promise<void>((r) => { releaseListing = r; });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        await deleteGate;
        return { ok: false, status: 403, statusText: "Forbidden", json: async () => ({}) };
      }
      if (url.includes("/files/uploads")) {
        listings += 1;
        if (listings === 1) await listingGate;
        return { ok: true, json: async () => ({ files: [] }) };
      }
      return { ok: true, json: async () => ({ files: [] }) };
    }));

    const deletion = deleteUploadFromServer(SESSION, "/uploads/notes.txt");
    const hydration = useFileStore.getState().hydrateUploads(SESSION);
    await vi.waitFor(() => expect(listings).toBe(1));
    releaseDelete?.();
    await deletion;
    releaseListing?.();
    await hydration;

    expect(listings).toBe(1);
  });
});

describe("useFileUpload — leaving a session is not removing an attachment", () => {
  it("keeps the file and records it as a draft when the upload lands after a switch", async () => {

    const server = gatedUploads();

    const { result } = renderHook(() => useFileUpload(SESSION));
    act(() => {
      void result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads).toHaveLength(1));

    act(() => {
      useFileStore.getState().reset();
      useSessionStore.setState({ sessionId: "session-2" });
    });

    await act(async () => { server.release(); await Promise.resolve(); });
    await vi.waitFor(() => expect(getSavedDraftUploads(SESSION)).toContain("/uploads/notes.txt"));

    expect(server.deletes).toEqual([]);
  });
});

describe("useFileUpload — why a chip is missing (docs/294 req 7)", () => {

  function switchTo(sessionId: string) {
    useFileStore.getState().reset();
    useSessionStore.setState({ sessionId });
  }

  it("keeps the file when the user leaves and COMES BACK before it lands", async () => {

    const server = gatedUploads();
    const { result } = renderHook(() => useFileUpload(SESSION));
    act(() => {
      void result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads).toHaveLength(1));

    act(() => { switchTo("session-2"); });
    act(() => { switchTo(SESSION); });

    await act(async () => { server.release(); await Promise.resolve(); });
    await vi.waitFor(() => expect(getSavedDraftUploads(SESSION)).toContain("/uploads/notes.txt"));

    expect(server.deletes).toEqual([]);
  });

  it("still deletes the file when the user REMOVED it and then left", async () => {

    const server = gatedUploads();
    const { result } = renderHook(() => useFileUpload(SESSION));
    act(() => {
      void result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads).toHaveLength(1));

    act(() => { result.current.removeUpload(0); });
    act(() => { switchTo("session-2"); });

    await act(async () => { server.release(); await Promise.resolve(); });
    await vi.waitFor(() => expect(server.deletes.some((u) => u.includes("notes.txt"))).toBe(true));

    expect(getSavedDraftUploads(SESSION)).not.toContain("/uploads/notes.txt");
  });
});

describe("useFileUpload — a listing taken across an open upload (docs/294 req 1)", () => {
  it("does not leave two rows for one file", async () => {
    // The change counter cannot see this overlap: an unresolved upload has not bumped it yet.
    let listings = 0;
    let releasePost: (() => void) | undefined;
    const postGate = new Promise<void>((r) => { releasePost = r; });
    const saved = { name: "notes.txt", path: "/uploads/notes.txt", size: 4, type: "upload" as const };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        await postGate;
        return { ok: true, json: async () => ({ files: [saved] }) };
      }
      if (url.includes("/files/uploads")) {
        listings += 1;

        return { ok: true, json: async () => ({ files: [saved] }) };
      }
      return { ok: true, json: async () => ({ files: [] }) };
    }));

    const { result } = renderHook(() => useFileUpload(SESSION));
    act(() => {
      void result.current.uploadFiles([new File(["hi!!"], "notes.txt", { type: "text/plain" })]);
    });
    await waitFor(() => expect(result.current.uploads).toHaveLength(1));

    await useFileStore.getState().hydrateUploads(SESSION);

    await act(async () => { releasePost?.(); await Promise.resolve(); });
    await new Promise((r) => setTimeout(r, 20));

    const rows = useFileStore.getState().sessionUploads.filter((u) => u.path === saved.path);
    expect(rows).toHaveLength(1);

    expect(listings).toBeGreaterThan(1);
  });
});

describe("useFileUpload — returning to a session with unsent attachments (docs/294 req 8)", () => {
  const notes = () => new File(["hi!!"], "notes.txt", { type: "text/plain" });
  const go = (id: string) => act(() => { resumeSessionInternal(id); });
  const mount = () => renderHook(() => useFileUpload(useSessionStore((s) => s.sessionId)));

  it("shows a running upload again, and it becomes ready there", async () => {
    const server = gatedUploads();
    const { result } = mount();
    act(() => { void result.current.uploadFiles([notes()]); });
    await waitFor(() => expect(result.current.uploads).toHaveLength(1));

    go("session-2");
    expect(result.current.uploads).toEqual([]);
    go(SESSION);
    expect(result.current.uploads).toMatchObject([{ name: "notes.txt", status: "uploading" }]);

    await act(async () => { server.release(); await Promise.resolve(); });
    await waitFor(() => expect(result.current.getUploadRefs()).toEqual([{ path: "/uploads/notes.txt", type: "upload" }]));
    expect(result.current.uploads).toHaveLength(1);
    expect(server.posts).toBe(1);
  });

  it("shows an upload that landed while the user was away, before any listing arrives", async () => {
    const server = gatedUploads();
    const { result } = mount();
    act(() => { void result.current.uploadFiles([notes()]); });
    await waitFor(() => expect(result.current.uploads).toHaveLength(1));

    go("session-2");
    await act(async () => { server.release(); await Promise.resolve(); });
    await waitFor(() => expect(getSavedDraftUploads(SESSION)).toEqual(["/uploads/notes.txt"]));
    expect(result.current.uploads).toEqual([]);

    go(SESSION);
    expect(result.current.getUploadRefs()).toEqual([{ path: "/uploads/notes.txt", type: "upload" }]);
    expect(result.current.uploads).toHaveLength(1);
  });

  it("shows an upload that failed while the user was away, and Retry still has its bytes", async () => {
    const server = stubUploads({ failFirst: 1 });
    const { result } = mount();
    act(() => { void result.current.uploadFiles([notes()]); });
    go("session-2");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    go(SESSION);
    await waitFor(() => expect(result.current.uploads).toMatchObject([{ status: "error", error: "boom" }]));
    act(() => { result.current.retryUpload(0); });
    await waitFor(() => expect(result.current.uploads[0]?.status).toBe("ready"));
    expect(server.posts).toBe(2);
  });

  it("does not bring back an attachment that was sent or removed", async () => {
    stubUploads({ failFirst: 0 });
    const { result } = mount();
    await act(async () => { await result.current.uploadFiles([notes()]); });
    act(() => { result.current.clearUploads(); });
    go("session-2");
    go(SESSION);
    expect(result.current.uploads).toEqual([]);

    await act(async () => { await result.current.uploadFiles([notes()]); });
    act(() => { result.current.removeUpload(0); });
    go("session-2");
    go(SESSION);
    expect(result.current.uploads).toEqual([]);
  });

  it("removes the file chip of a deleted upload with it", async () => {
    stubUploads({ failFirst: 0 });
    const { result } = mount();
    await act(async () => { await result.current.uploadFiles([notes()]); });
    act(() => { useSettingsStore.getState().addPendingFile("/uploads/notes.txt"); });
    act(() => { useSettingsStore.getState().addPendingFile("README.md"); });

    act(() => { result.current.removeUpload(0); });
    expect(useSettingsStore.getState().pendingFiles).toEqual([{ path: "README.md" }]);
    go("session-2");
    go(SESSION);
    expect(useSettingsStore.getState().pendingFiles).toEqual([{ path: "README.md" }]);
  });

  it("lists the session's other files once a long upload ends", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const saved = (name: string) => ({ name, path: `/uploads/${name}`, size: 4, type: "upload" as const });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return { ok: true, json: async () => ({ files: [saved("old.txt"), saved("notes.txt")] }) };
      await gate;
      return { ok: true, json: async () => ({ files: [saved("notes.txt")] }) };
    }));
    const { result } = mount();
    act(() => { void result.current.uploadFiles([notes()]); });
    go("session-2");
    go(SESSION);
    await act(async () => {
      await useFileStore.getState().hydrateUploads(SESSION);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(useFileStore.getState().sessionUploads.map((u) => u.name)).toEqual(["notes.txt"]);

    await act(async () => { release?.(); await new Promise((r) => setTimeout(r, 20)); });
    expect(useFileStore.getState().sessionUploads.map((u) => u.name).sort()).toEqual(["notes.txt", "old.txt"]);
  });

  it("an upload that ends off screen does not discard the visible session's listing", async () => {
    let endUpload: (() => void) | undefined, answerB: (() => void) | undefined;
    const uploadGate = new Promise<void>((r) => { endUpload = r; });
    const bGate = new Promise<void>((r) => { answerB = r; });
    const saved = (name: string) => ({ name, path: `/uploads/${name}`, size: 4, type: "upload" as const });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") { await uploadGate; return { ok: true, json: async () => ({ files: [saved("notes.txt")] }) }; }
      if (!url.includes("session-2")) return { ok: true, json: async () => ({ files: [] }) };
      await bGate;
      return { ok: true, json: async () => ({ files: [saved("b.txt")] }) };
    }));
    const settle = () => new Promise((r) => setTimeout(r, 20));
    const { result } = mount();
    act(() => { void result.current.uploadFiles([notes()]); });
    await act(async () => { await useFileStore.getState().hydrateUploads(SESSION); await settle(); });
    go("session-2");
    const listing = useFileStore.getState().hydrateUploads("session-2");
    await act(async () => { endUpload?.(); await settle(); answerB?.(); await listing; await settle(); });
    expect(useFileStore.getState().sessionUploads.map((u) => u.name)).toEqual(["b.txt"]);
  });

  it("lists the files when the upload ends during the last refetch", async () => {
    let endUpload: (() => void) | undefined;
    const uploadGate = new Promise<void>((r) => { endUpload = r; });
    const saved = (name: string) => ({ name, path: `/uploads/${name}`, size: 4, type: "upload" as const });
    let listings = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") { await uploadGate; return { ok: true, json: async () => ({ files: [saved("notes.txt")] }) }; }
      listings += 1;
      if (listings === 4) { endUpload?.(); await new Promise((r) => setTimeout(r, 20)); }
      return { ok: true, json: async () => ({ files: [saved("old.txt"), saved("notes.txt")] }) };
    }));
    const { result } = mount();
    act(() => { void result.current.uploadFiles([notes()]); });
    await act(async () => { await useFileStore.getState().hydrateUploads(SESSION); await new Promise((r) => setTimeout(r, 80)); });
    expect(useFileStore.getState().sessionUploads.map((u) => u.name).sort()).toEqual(["notes.txt", "old.txt"]);
  });
});
