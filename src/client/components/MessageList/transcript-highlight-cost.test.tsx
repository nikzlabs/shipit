import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { render, cleanup } from "@testing-library/react";
import type { SearchMatch } from "../../hooks/useSearch.js";
import type { ChatMessage } from "./types.js";

/**
 * The memo chain, measured in syntax highlights (planning#375,
 * docs/265-transcript-render-cost). `transcript-row-memo.test.tsx` mocks the row, so it
 * cannot see this.
 * `attempts` counts calls to `highlightCached`, which the memo chain did not stop; the cache
 * would hide them in `runs`.
 * `runs` counts calls to `highlightCode`, the real work. Do not spy on `highlight.js`
 * instead: production imports `highlight.js/lib/core`, so such a spy intercepts nothing.
 * A red test usually means a remount: a changed `key`, a component type built during render,
 * or a swapped subtree.
 */

const attempts: { code: string; language: string }[] = [];
const runs: string[] = [];

vi.mock("../../utils/highlight-cache.js", async (importOriginal) => {
  // eslint-disable-next-line no-restricted-syntax -- `importOriginal`'s type parameter is the module's own shape; there is no top-level form for it inside a factory that must not hoist a real import.
  const real = await importOriginal<typeof import("../../utils/highlight-cache.js")>();
  return {
    ...real,
    highlightCached: (code: string, language: string) => {
      attempts.push({ code, language });
      return real.highlightCached(code, language);
    },
  };
});

vi.mock("../../syntax-highlight.js", async (importOriginal) => {
  // eslint-disable-next-line no-restricted-syntax -- as above; the factory must not hoist a real import.
  const real = await importOriginal<typeof import("../../syntax-highlight.js")>();
  return {
    ...real,
    highlightCode: (code: string, language?: string | null) => {
      runs.push(code);
      return real.highlightCode(code, language);
    },
  };
});

const { clearHighlightCache, HIGHLIGHT_CACHE_LIMITS } = await import("../../utils/highlight-cache.js");
const { MessageList } = await import("./MessageList.js");

const CODE = Array.from({ length: 40 }, (_, i) => `  const value_${i} = compute(${i});`).join("\n");

const UNLABELLED_BLOCK = `Here it is:\n\n\`\`\`\n${CODE}\n\`\`\`\n\nThat's the file.`;

function bot(text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role: "assistant", text, ...extra };
}
function user(text: string): ChatMessage {
  return { role: "user", text };
}

function highlightAttempts(): number {
  return attempts.length;
}

function highlightRuns(): number {
  return runs.length;
}

function startCounting() {

  clearHighlightCache();
  attempts.length = 0;
  runs.length = 0;
}

const realScrollIntoView = Element.prototype.scrollIntoView;

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

afterAll(() => {
  Element.prototype.scrollIntoView = realScrollIntoView;
});

afterEach(() => {
  cleanup();
});

describe("MessageList — a transcript update does not re-highlight unchanged code", () => {
  it("highlights a fenced block once, however often the parent re-renders", () => {
    startCounting();
    const block = bot(UNLABELLED_BLOCK);
    const base = [user("show me"), block];

    const { rerender } = render(<MessageList messages={base} isLoading={false} />);
    expect(highlightAttempts()).toBe(1);

    for (let i = 0; i < 10; i++) {
      rerender(
        <MessageList
          messages={[...base]}
          isLoading={false}
          sessionTitle={`title ${i}`}
          onSendFollowUp={() => true}
          onRewindAtGap={() => {}}
          onRequestRewindPreview={() => {}}
        />,
      );
    }

    expect(highlightAttempts()).toBe(1);
  });

  it("does not re-highlight when the message objects are rebuilt", () => {
    startCounting();
    const build = () => [user("show me"), bot(UNLABELLED_BLOCK)];

    const { rerender } = render(<MessageList messages={build()} isLoading={false} />);
    expect(highlightAttempts()).toBe(1);

    for (let i = 0; i < 5; i++) rerender(<MessageList messages={build()} isLoading={false} />);

    expect(highlightAttempts()).toBe(1);
  });

  it("does not re-highlight an earlier block while a later message streams", () => {
    startCounting();
    const block = bot(UNLABELLED_BLOCK);
    const { rerender } = render(
      <MessageList messages={[block, bot("thinking", { streaming: true })]} isLoading />,
    );
    expect(highlightAttempts()).toBe(1);

    for (const text of ["thinking a", "thinking ab", "thinking abc", "thinking abcd"]) {
      rerender(<MessageList messages={[block, bot(text, { streaming: true })]} isLoading />);
    }

    expect(highlightAttempts()).toBe(1);
  });

  it("does not re-highlight when a search runs over the transcript", () => {
    startCounting();
    const base = [user("show me"), bot(UNLABELLED_BLOCK)];
    const { rerender } = render(<MessageList messages={base} isLoading={false} />);
    expect(highlightAttempts()).toBe(1);

    for (let i = 1; i <= 4; i++) {
      const matches: SearchMatch[] = [{ messageIndex: 0, start: 0, length: i }];
      rerender(
        <MessageList messages={base} isLoading={false} searchMatches={matches} currentMatch={matches[0]} />,
      );
    }

    expect(highlightAttempts()).toBe(1);
  });

  it("holds when the transcript has more distinct blocks than the cache can keep", () => {

    startCounting();

    const n = HIGHLIGHT_CACHE_LIMITS.MAX_ENTRIES + 8;
    const build = () =>
      Array.from({ length: n }, (_, i) => bot(`Block ${i}\n\n\`\`\`\nconst b${i} = ${i};\n\`\`\``));

    const messages = build();
    const { rerender } = render(<MessageList messages={messages} isLoading={false} />);
    expect(highlightAttempts()).toBe(n);

    rerender(<MessageList messages={build()} isLoading={false} />);
    rerender(<MessageList messages={build()} isLoading={false} />);

    expect(highlightAttempts()).toBe(n);
  });

  it("highlights each block once when a new message is appended", () => {
    startCounting();
    const first = bot(UNLABELLED_BLOCK);
    const { rerender } = render(<MessageList messages={[first]} isLoading={false} />);
    expect(highlightAttempts()).toBe(1);

    const second = bot(`And another:\n\n\`\`\`\n${CODE}\nconst extra = 1;\n\`\`\``);
    rerender(<MessageList messages={[first, second]} isLoading={false} />);

    expect(highlightAttempts()).toBe(2);
  });
});

/**
 * The one thing the memo chain cannot cover: a fiber that does not survive. This
 * is what `highlightCached` exists for, so here the probe is the real
 * highlighter — the memo boundary is expected to be crossed, and the question is
 * whether the expensive work runs again behind it.
 */
describe("MessageList — a remount does not re-run the highlighter", () => {
  it("reuses the highlight for a block that remounts with the same text", () => {
    startCounting();
    const base = [user("show me"), bot(UNLABELLED_BLOCK)];

    const first = render(<MessageList messages={base} isLoading={false} />);
    expect(highlightRuns()).toBe(1);
    first.unmount();

    render(<MessageList messages={base} isLoading={false} />);

    expect(highlightAttempts()).toBe(2);
    expect(highlightRuns()).toBe(1);
  });
});
