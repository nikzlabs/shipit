import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalName, parseImageRef } from "./image-refs.js";
import { addPulled, FakeImageStore, testSessionImages } from "./image-test-helpers.js";
import type { SessionImages } from "./session-images.js";

const ref = (name: string) => parseImageRef(name)!;

describe("SessionImages", () => {
  let store: FakeImageStore;
  let images: SessionImages;
  let dir: string;

  beforeEach(() => {
    store = new FakeImageStore();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-images-"));
    images = testSessionImages(store, dir);
  });

  it("gives each session its own stored name, which it can turn back", () => {
    for (const name of ["node:24-slim", "acme/web:latest", "ghcr.io/acme/web:v1", "localhost:5000/a/b:v1"]) {
      const a = images.privateName("a", ref(name));
      expect(a).not.toBe(images.privateName("b", ref(name)));
      expect(canonicalName(ref(a))).toBe(a);
      expect(images.sessionNameOf("a", a)).toBe(name);
      expect(images.sessionNameOf("b", a)).toBeUndefined();
      expect(images.withSessionNames("a", `tagged ${a}!`)).toBe(`tagged ${name}!`);
      expect(images.withSessionNames("b", a)).toBe(a);
    }
    expect(images.sessionNameOf("a", images.untaggedName("a"))).toBeNull();
  });

  it("keeps the names over a restart, and differs between installations", () => {
    const name = images.privateName("a", ref("web"));
    expect(testSessionImages(store, dir).privateName("a", ref("web"))).toBe(name);
    expect(testSessionImages(store).privateName("a", ref("web"))).not.toBe(name);
  });

  it("does not show one session's secret in another's names", () => {
    expect(images.privateName("b", ref("web"))).not.toContain(images.token("a"));
    expect(images.token("a")).toMatch(/^[a-f0-9]{32}$/);
  });

  describe("resolve", () => {
    it("prefers the session's own image over the public one", async () => {
      await addPulled(store, images, "node:24");
      store.set(images.privateName("a", ref("node:24")), "a's");
      expect(await images.resolve("a", "node:24")).toBe(images.privateName("a", ref("node:24")));
      expect(await images.resolve("b", "node:24")).toBe("docker.io/library/node:24");
    });

    it("does not have an image that no registry gave, or that changed since", async () => {
      store.set("old:1", "from before the update");
      expect(await images.resolve("a", "old:1")).toBeUndefined();
      await addPulled(store, images, "moved:1");
      expect(await images.resolve("a", "moved:1")).toBe("docker.io/library/moved:1");
      store.set("moved:1", "someone else's");
      expect(await images.resolve("a", "moved:1")).toBeUndefined();
    });

    it("takes the id of an own or a pulled image, and of no other", async () => {
      const own = store.set(images.untaggedName("a"), "own");
      const foreign = store.set(images.privateName("b", ref("web")), "foreign");
      const pulled = await addPulled(store, images, "node:24");
      expect(await images.resolve("a", own)).toBe(own);
      expect(await images.resolve("a", own.slice(7, 19))).toBe(own);
      expect(await images.resolve("a", pulled)).toBe(pulled);
      expect(await images.resolve("a", foreign)).toBeUndefined();
      expect(await images.resolve("a", foreign.slice(7, 19))).toBeUndefined();
      expect(await images.resolve("a", images.privateName("b", ref("web")))).toBeUndefined();
      expect(await images.resolve("a", images.privateName("a", ref("web")))).toBeUndefined();
    });
  });

  describe("ensurePublic", () => {
    const pull = vi.fn(async (name: string) => { store.set(name, "registry"); });
    beforeEach(() => { pull.mockClear(); });

    it("downloads once an image that was there before, then trusts it over a restart", async () => {
      store.set("node:24", "replaced by a session");
      await images.ensurePublic(ref("node:24"), pull, { whenAbsent: false });
      await images.ensurePublic(ref("node:24"), pull, { whenAbsent: false });
      await testSessionImages(store, dir).ensurePublic(ref("node:24"), pull, { whenAbsent: false });
      expect(pull).toHaveBeenCalledTimes(1);
      expect(store.find("node:24")?.Id).toBe(FakeImageStore.id("registry"));
    });

    it("downloads an absent image only for a caller that needs it here", async () => {
      await images.ensurePublic(ref("node:24"), pull, { whenAbsent: false });
      expect(pull).not.toHaveBeenCalled();
      await images.ensurePublic(ref("node:24"), pull, { whenAbsent: true, platform: "linux/arm64" });
      expect(pull).toHaveBeenCalledWith("docker.io/library/node:24", "linux/arm64");
    });

    it("shares one download between sessions that need it at once", async () => {
      await Promise.all([1, 2, 3].map(() => images.ensurePublic(ref("node:24"), pull, { whenAbsent: true })));
      expect(pull).toHaveBeenCalledTimes(1);
    });

    it("does not trust an image whose record cannot be written", async () => {
      fs.mkdirSync(path.join(dir, ".pulled-images.json"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await expect(images.ensurePublic(ref("node:24"), pull, { whenAbsent: true })).rejects.toThrow();
      expect(await images.resolve("a", "node:24")).toBeUndefined();
      vi.restoreAllMocks();
    });

    it("fails when the download fails, and does not trust the old image", async () => {
      store.set("node:24", "old");
      const failing = vi.fn(() => Promise.reject(new Error("no registry")));
      await expect(images.ensurePublic(ref("node:24"), failing, { whenAbsent: false })).rejects.toThrow("no registry");
      expect(await images.resolve("a", "node:24")).toBeUndefined();
    });

    it("fails when the image is not there after its download", async () => {
      await expect(images.ensurePublic(ref("node:24"), () => Promise.resolve(), { whenAbsent: true })).rejects.toThrow(/has no image/);
    });

    it("downloads an image named by digest once too", async () => {
      const name = `node@sha256:${"a".repeat(64)}`;
      store.set(name, "registry");
      for (let i = 0; i < 2; i++) await images.ensurePublic(ref(name), pull, { whenAbsent: true });
      expect(pull).toHaveBeenCalledTimes(1);
    });

    it("asks the registry each time when told to", async () => {
      for (let i = 0; i < 2; i++) await images.ensurePublic(ref("node:24"), pull, { whenAbsent: true, always: true });
      expect(pull).toHaveBeenCalledTimes(2);
    });
  });

  it("removes the images of sessions that are gone or not kept, and nothing else", async () => {
    const other = testSessionImages(store);
    const kept = images.privateName("kept", ref("web"));
    const busy = images.privateName("archived", ref("busy"));
    store.set(kept, "same content");
    store.set(images.privateName("archived", ref("web")), "same content");
    store.set(images.untaggedName("archived"), "2");
    store.set(images.privateName("deleted", ref("web")), "3");
    store.set(busy, "4");
    store.inUse.add(busy);
    store.set(other.privateName("elsewhere", ref("web")), "5");
    store.set("node:24", "6");
    expect(await images.sweep(() => ["kept", "archived"], (id) => id === "kept")).toBe(3);
    expect([...store.names.keys()].sort()).toEqual(
      [busy, kept, other.privateName("elsewhere", ref("web")), "docker.io/library/node:24"].sort(),
    );
  });

  it("keeps a session that was made while the store was listed", async () => {
    const name = images.privateName("new", ref("web"));
    store.set(name, "1");
    let ids: string[] = [];
    const listed = images.sweep(() => ids, () => true);
    ids = ["new"];
    await listed;
    expect(store.names.has(name)).toBe(true);
  });
});
