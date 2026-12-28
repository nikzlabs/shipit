import { describe, expect, it } from "vitest";
import { indexForQuotes, locateQuote as locate, type QuoteAnchor } from "./quote-match.js";

const locateQuote = (text: string, anchor: QuoteAnchor) => locate(indexForQuotes(text), anchor);

describe("locateQuote", () => {
  it("returns the first occurrence when quoted text is unique", () => {
    const content = "alpha beta gamma";
    expect(locateQuote(content, { quotedText: "beta", contextBefore: "", contextAfter: "" })).toBe(6);
  });

  it("disambiguates by contextBefore/contextAfter when quoted text repeats", () => {
    const content = "the cat sat. then the cat ran.";
    const before = locateQuote(content, {
      quotedText: "cat",
      contextBefore: "the ",
      contextAfter: " sat",
    });
    const after = locateQuote(content, {
      quotedText: "cat",
      contextBefore: "the ",
      contextAfter: " ran",
    });
    expect(before).toBe(4);
    expect(after).toBe(22);
  });

  it("returns -1 when quoted text is missing", () => {
    expect(locateQuote("hello world", { quotedText: "absent", contextBefore: "", contextAfter: "" })).toBe(-1);
  });

  it("falls back to the first occurrence when no occurrence matches context", () => {
    const content = "alpha beta gamma";
    const idx = locateQuote(content, {
      quotedText: "beta",
      contextBefore: "wrong",
      contextAfter: "context",
    });
    expect(idx).toBe(6);
  });

  it("ignores how whitespace differs, and returns an index into the original text", () => {
    const content = "Intro.\nShip it\n  on Friday";
    expect(locateQuote(content, { quotedText: "Ship it on Friday\n\n", contextBefore: "Intro. ", contextAfter: "" })).toBe(7);
  });

  it("does not take joined words for separate ones", () => {
    expect(locateQuote("It is nowhere.", { quotedText: "now here", contextBefore: "", contextAfter: "" })).toBe(-1);
    expect(locateQuote("It is now here.", { quotedText: "nowhere", contextBefore: "", contextAfter: "" })).toBe(-1);
  });

  it("finds nothing for a quote of only whitespace", () => {
    expect(locateQuote("a b", { quotedText: " \n", contextBefore: "", contextAfter: "" })).toBe(-1);
  });
});
