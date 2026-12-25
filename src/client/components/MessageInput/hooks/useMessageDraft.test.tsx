import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { Suspense, startTransition, use, useState } from "react";
import { useMessageDraft } from "./useMessageDraft.js";
import { getSavedDraftMessage, saveDraftMessage } from "../../../utils/local-storage.js";

let go: (key: string) => void;
let urgentUpdate: () => void;
let shown = "";
let block: Promise<void> | null = null;

function Draft({ focusKey }: { focusKey: string }) {
  const [text, setText] = useState("");
  useMessageDraft({ focusKey, persistDraft: true, text, setText });
  return <Shown text={text} wait={focusKey === "s2" ? block : null} />;
}

function Shown({ text, wait }: { text: string; wait: Promise<void> | null }) {
  if (wait) use(wait);
  shown = text;
  return null;
}

function App() {
  const [key, setKey] = useState("s1");
  const [, tick] = useState(0);
  go = setKey;
  urgentUpdate = () => tick((n) => n + 1);
  return <Suspense><Draft focusKey={key} /></Suspense>;
}

beforeEach(() => {
  localStorage.clear();
  block = null;
});
afterEach(cleanup);

describe("useMessageDraft", () => {
  it("keeps the drafts apart when an update interrupts a navigation", async () => {
    saveDraftMessage("s1", "one");
    saveDraftMessage("s2", "two");
    render(<App />);
    expect(shown).toBe("one");

    let release!: () => void;
    block = new Promise((resolve) => { release = resolve; });
    // The router navigates in a transition; the suspended render stands for one that is not committed yet.
    await act(async () => { startTransition(() => go("s2")); });
    await act(async () => { urgentUpdate(); });
    expect(getSavedDraftMessage("s2")).toBe("two");

    await act(async () => { release(); await block; });
    expect(shown).toBe("two");
    expect(getSavedDraftMessage("s1")).toBe("one");
  });
});
