

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { usePresentStore } from "./present-store.js";
import { useSessionStore } from "./session-store.js";
import { getSavedActivePresentBySession } from "../utils/local-storage.js";

function makePresent(overrides: Partial<Parameters<ReturnType<typeof usePresentStore.getState>["addOrReplace"]>[0]> = {}) {
  return {
    presentId: "p1",
    mimeType: "text/html",
    title: "Hi",
    filePath: "/tmp/hi.html",
    createdAt: "2026-05-29T00:00:00.000Z",
    ...overrides,
  };
}

describe("present-store", () => {
  beforeEach(() => {
    usePresentStore.getState().reset();
  });

  it("appends a new presentation and activates it", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    const { presentations, activePresentIndex, unseenCount } = usePresentStore.getState();
    expect(presentations).toHaveLength(1);
    expect(presentations[0].presentId).toBe("p1");
    expect(activePresentIndex).toBe(0);
    expect(unseenCount).toBe(1);
  });

  it("carries filePath through onto the stored entry", () => {
    usePresentStore.getState().addOrReplace(makePresent({ filePath: "docs/mockups/landing.html" }));
    expect(usePresentStore.getState().presentations[0].filePath).toBe("docs/mockups/landing.html");
  });

  it("re-presenting the same id refreshes in place and keeps the carousel slot", () => {
    usePresentStore.getState().addOrReplace(makePresent());

    usePresentStore.getState().addOrReplace(
      makePresent({ title: "Hi v2", createdAt: "2026-05-29T00:01:00.000Z" }),
    );
    const { presentations, activePresentIndex } = usePresentStore.getState();
    expect(presentations).toHaveLength(1);
    expect(presentations[0].presentId).toBe("p1");
    expect(presentations[0].title).toBe("Hi v2");
    expect(activePresentIndex).toBe(0);
  });

  it("a genuine re-present (newer createdAt) drops cached bytes so the pane refetches", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().setContent("p1", "<p>old</p>");
    usePresentStore.getState().addOrReplace(
      makePresent({ createdAt: "2026-05-29T00:01:00.000Z" }),
    );
    expect(usePresentStore.getState().presentations[0].content).toBeUndefined();
  });

  it("a true re-delivery (identical createdAt) preserves cached bytes — no needless refetch", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().setContent("p1", "<p>cached</p>");

    usePresentStore.getState().addOrReplace(makePresent());
    expect(usePresentStore.getState().presentations[0].content).toBe("<p>cached</p>");
  });

  it("ignores an older revision replayed after a reconnect", () => {
    const newer = makePresent({ title: "v2", createdAt: "2026-05-29T00:01:00.000Z" });
    usePresentStore.getState().addOrReplace(newer);
    usePresentStore.getState().setContent("p1", "cached");
    usePresentStore.getState().markSeen();
    usePresentStore.getState().addOrReplace(makePresent());
    const { presentations, unseenCount } = usePresentStore.getState();
    expect(presentations[0]).toMatchObject({ title: "v2", content: "cached" });
    expect(unseenCount).toBe(0);
  });

  it("distinct ids (distinct files) append as separate entries", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2", filePath: "/tmp/b.html" }));
    const { presentations } = usePresentStore.getState();
    expect(presentations).toHaveLength(2);
    expect(presentations[1].presentId).toBe("p2");
  });

  it("hydrate replaces the whole list without bumping the unseen count", () => {
    usePresentStore.getState().hydrate([
      { presentId: "p1", mimeType: "text/html", filePath: "/tmp/a.html", createdAt: "2026-05-29T00:00:00.000Z" },
      { presentId: "p2", mimeType: "text/html", filePath: "/tmp/b.html", createdAt: "2026-05-29T00:00:01.000Z" },
    ]);
    const { presentations, unseenCount } = usePresentStore.getState();
    expect(presentations.map((p) => p.presentId)).toEqual(["p1", "p2"]);
    expect(unseenCount).toBe(0);
  });

  it("setContent caches fetched bytes onto the matching entry", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    expect(usePresentStore.getState().presentations[0].content).toBeUndefined();
    usePresentStore.getState().setContent("p1", "<p>hi</p>");
    expect(usePresentStore.getState().presentations[0].content).toBe("<p>hi</p>");

    usePresentStore.getState().setContent("missing", "x");
    expect(usePresentStore.getState().presentations).toHaveLength(1);
  });

  it("hydrate preserves already-fetched content for surviving ids (no refetch on reconnect)", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().setContent("p1", "<p>cached</p>");
    usePresentStore.getState().hydrate([
      { presentId: "p1", mimeType: "text/html", filePath: "/tmp/hi.html", createdAt: "2026-05-29T00:00:00.000Z" },
      { presentId: "p2", mimeType: "text/html", filePath: "/tmp/b.html", createdAt: "2026-05-29T00:00:01.000Z" },
    ]);
    const { presentations } = usePresentStore.getState();
    expect(presentations[0].content).toBe("<p>cached</p>");
    expect(presentations[1].content).toBeUndefined();
  });

  it("hydrate drops the content of an entry that was revised while disconnected", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().setContent("p1", "old");
    usePresentStore.getState().hydrate([makePresent({ createdAt: "2026-05-29T00:01:00.000Z" })]);
    expect(usePresentStore.getState().presentations[0].content).toBeUndefined();
  });

  it("hydrate clamps the active index into the new bounds", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2" }));
    usePresentStore.getState().setActiveIndex(1);
    // Hydrate to a shorter list — active index must clamp.
    usePresentStore.getState().hydrate([
      { presentId: "p1", mimeType: "text/html", filePath: "/tmp/a.html", createdAt: "2026-05-29T00:00:00.000Z" },
    ]);
    expect(usePresentStore.getState().activePresentIndex).toBe(0);
  });

  describe("with an active session", () => {
    afterEach(() => {
      useSessionStore.getState().setSessionId(undefined);
    });

    it("hydrate restores the artifact the session was last viewing, not index 0", () => {
      useSessionStore.getState().setSessionId("sess_restore");
      const list = [
        { presentId: "a", mimeType: "text/html", filePath: "/tmp/a.html", createdAt: "2026-05-29T00:00:00.000Z" },
        { presentId: "b", mimeType: "text/html", filePath: "/tmp/b.html", createdAt: "2026-05-29T00:00:01.000Z" },
        { presentId: "c", mimeType: "text/html", filePath: "/tmp/c.html", createdAt: "2026-05-29T00:00:02.000Z" },
      ];
      usePresentStore.getState().hydrate(list);
      usePresentStore.getState().setActiveIndex(2);                         

      usePresentStore.getState().reset();
      usePresentStore.getState().hydrate(list);

      expect(usePresentStore.getState().activePresentIndex).toBe(2);
    });

    it("hydrate falls back to clamping when the remembered artifact is gone", () => {
      useSessionStore.getState().setSessionId("sess_gone");
      const full = [
        { presentId: "x", mimeType: "text/html", filePath: "/tmp/x.html", createdAt: "2026-05-29T00:00:00.000Z" },
        { presentId: "y", mimeType: "text/html", filePath: "/tmp/y.html", createdAt: "2026-05-29T00:00:01.000Z" },
      ];
      usePresentStore.getState().hydrate(full);
      usePresentStore.getState().setActiveIndex(1);                 

      usePresentStore.getState().reset();
      usePresentStore.getState().hydrate([full[0]]);
      expect(usePresentStore.getState().activePresentIndex).toBe(0);
    });

    it("writes the remembered position through to localStorage (reload-durable)", () => {
      useSessionStore.getState().setSessionId("sess_ls");
      const list = [
        { presentId: "u", mimeType: "text/html", filePath: "/tmp/u.html", createdAt: "2026-05-29T00:00:00.000Z" },
        { presentId: "v", mimeType: "text/html", filePath: "/tmp/v.html", createdAt: "2026-05-29T00:00:01.000Z" },
      ];
      usePresentStore.getState().hydrate(list);
      usePresentStore.getState().setActiveIndex(1);                 

      expect(getSavedActivePresentBySession().sess_ls).toBe("v");
    });

    it("a full clear forgets the remembered position for the session", () => {
      useSessionStore.getState().setSessionId("sess_clear");
      const list = [
        { presentId: "m", mimeType: "text/html", filePath: "/tmp/m.html", createdAt: "2026-05-29T00:00:00.000Z" },
        { presentId: "n", mimeType: "text/html", filePath: "/tmp/n.html", createdAt: "2026-05-29T00:00:01.000Z" },
      ];
      usePresentStore.getState().hydrate(list);
      usePresentStore.getState().setActiveIndex(1);                 
      usePresentStore.getState().clear();                        

      usePresentStore.getState().hydrate(list);
      expect(usePresentStore.getState().activePresentIndex).toBe(0);
    });
  });

  it("clear with presentId drops just that entry", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2" }));
    usePresentStore.getState().clear("p1");
    const { presentations, activePresentIndex } = usePresentStore.getState();
    expect(presentations.map((p) => p.presentId)).toEqual(["p2"]);

    expect(activePresentIndex).toBe(0);
  });

  it("clear with presentId drops state that pointed at the removed entry", () => {
    useSessionStore.getState().setSessionId("sess_remove");
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2" }));
    usePresentStore.getState().setLinkTarget({ presentId: "p2", clickId: 1 });
    usePresentStore.getState().setGalleryOpen(true);
    expect(getSavedActivePresentBySession().sess_remove).toBe("p2");

    usePresentStore.getState().clear("p2");
    const s = usePresentStore.getState();
    expect(s.presentations.map((p) => p.presentId)).toEqual(["p1"]);
    expect(s.unseenCount).toBe(1);
    expect(s.linkTarget).toBeNull();
    expect(s.galleryOpen).toBe(false);
    expect(getSavedActivePresentBySession().sess_remove).toBe("p1");

    usePresentStore.getState().clear("p1");
    expect(usePresentStore.getState().unseenCount).toBe(0);
    expect(getSavedActivePresentBySession().sess_remove).toBeUndefined();
  });

  it("clear without presentId wipes everything", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2" }));
    usePresentStore.getState().clear();
    expect(usePresentStore.getState().presentations).toHaveLength(0);
    expect(usePresentStore.getState().unseenCount).toBe(0);
  });

  it("setActiveIndex clamps to valid bounds", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2" }));
    usePresentStore.getState().setActiveIndex(99);
    expect(usePresentStore.getState().activePresentIndex).toBe(1);
    usePresentStore.getState().setActiveIndex(-5);
    expect(usePresentStore.getState().activePresentIndex).toBe(0);
  });

  it("focusById activates a matching presentation and clears unseen count", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2" }));
    expect(usePresentStore.getState().focusById("p1")).toBe(true);
    const { activePresentIndex, unseenCount } = usePresentStore.getState();
    expect(activePresentIndex).toBe(0);
    expect(unseenCount).toBe(0);
  });

  it("focusById closes the gallery, which would cover the presentation", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2" }));
    usePresentStore.getState().setGalleryOpen(true);
    expect(usePresentStore.getState().focusById("missing")).toBe(false);
    expect(usePresentStore.getState().galleryOpen).toBe(true);
    usePresentStore.getState().focusById("p1");
    expect(usePresentStore.getState().galleryOpen).toBe(false);
  });

  it("focusById returns false when the presentation is not loaded", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    expect(usePresentStore.getState().focusById("missing")).toBe(false);
    expect(usePresentStore.getState().activePresentIndex).toBe(0);
  });

  it("markSeen clears the unseen count", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p2" }));
    expect(usePresentStore.getState().unseenCount).toBe(2);
    usePresentStore.getState().markSeen();
    expect(usePresentStore.getState().unseenCount).toBe(0);
  });

  it("rehydrates an empty store from persisted metadata then dedupes a live re-delivery (docs/093 restart)", () => {

    usePresentStore.getState().hydrate([
      { presentId: "p1", mimeType: "text/html", filePath: "docs/m.html", createdAt: "2026-06-15T00:00:00.000Z" },
    ]);
    expect(usePresentStore.getState().presentations.map((p) => p.presentId)).toEqual(["p1"]);

    usePresentStore.getState().addOrReplace(makePresent({ presentId: "p1", filePath: "docs/m.html" }));
    expect(usePresentStore.getState().presentations).toHaveLength(1);

    usePresentStore.getState().hydrate([
      { presentId: "p1", mimeType: "text/html", filePath: "docs/m.html", createdAt: "2026-06-15T00:00:00.000Z" },
    ]);
    expect(usePresentStore.getState().presentations).toHaveLength(1);
  });

  it("reset returns to initial state", () => {
    usePresentStore.getState().addOrReplace(makePresent());
    usePresentStore.getState().reset();
    const s = usePresentStore.getState();
    expect(s.presentations).toEqual([]);
    expect(s.activePresentIndex).toBe(0);
    expect(s.unseenCount).toBe(0);
  });
});

describe("focusByPath", () => {
  const entry = (presentId: string, filePath: string) => ({
    presentId,
    mimeType: "text/html",
    filePath,
    createdAt: "2026-08-09T00:00:00.000Z",
  });

  it("focuses the artifact presented from that path", () => {
    usePresentStore.getState().hydrate([
      entry("p1", "/persist/a.html"),
      entry("p2", "/persist/b.html"),
    ]);
    const found = usePresentStore.getState().focusByPath("/persist/b.html");
    expect(found?.presentId).toBe("p2");
    expect(usePresentStore.getState().activePresentIndex).toBe(1);
  });

  it("closes the gallery, where no artifact is rendered at all", () => {

    usePresentStore.getState().hydrate([entry("p1", "/persist/a.html")]);
    usePresentStore.getState().setGalleryOpen(true);
    usePresentStore.getState().focusByPath("/persist/a.html");
    expect(usePresentStore.getState().galleryOpen).toBe(false);
  });

  it("treats ./x and x as the same artifact", () => {
    usePresentStore.getState().hydrate([entry("p1", "./docs/plan.md")]);
    expect(usePresentStore.getState().focusByPath("docs/plan.md")?.presentId).toBe("p1");
  });

  it("returns null for a path nothing was presented from", () => {
    usePresentStore.getState().hydrate([entry("p1", "/persist/a.html")]);
    expect(usePresentStore.getState().focusByPath("/persist/missing.html")).toBeNull();
  });

  it("does not match a suffix or a basename", () => {
    usePresentStore.getState().hydrate([entry("p1", "/persist/a.html")]);
    expect(usePresentStore.getState().focusByPath("a.html")).toBeNull();
  });
});

describe("linkTarget", () => {
  it("is dropped by a full clear, so it cannot outlive its artifact", () => {
    usePresentStore.getState().setLinkTarget({ presentId: "p1", clickId: 1 });
    usePresentStore.getState().clear();
    expect(usePresentStore.getState().linkTarget).toBeNull();
  });

  it("only clears for the click that still owns it", () => {
    usePresentStore.getState().setLinkTarget({ presentId: "p1", clickId: 2 });
    usePresentStore.getState().clearLinkTarget(1);
    expect(usePresentStore.getState().linkTarget?.clickId).toBe(2);
    usePresentStore.getState().clearLinkTarget(2);
    expect(usePresentStore.getState().linkTarget).toBeNull();
  });
});
