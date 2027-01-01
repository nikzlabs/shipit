import { describe, it, expect } from "vitest";
import { etagFor, matchesIfNoneMatch } from "./http-etag.js";

describe("etagFor", () => {
  it("is stable for the same bytes and different for different ones", () => {
    expect(etagFor("hello")).toBe(etagFor("hello"));
    expect(etagFor("hello")).not.toBe(etagFor("hello "));
  });

  it("is a quoted weak tag", () => {
    expect(etagFor("x")).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
  });
});

describe("matchesIfNoneMatch", () => {
  const tag = etagFor("body");
  const strong = tag.slice(2);

  it("matches the exact tag", () => {
    expect(matchesIfNoneMatch(tag, tag)).toBe(true);
  });

  it("matches the strong form, in either direction", () => {
    expect(matchesIfNoneMatch(strong, tag)).toBe(true);
    expect(matchesIfNoneMatch(tag, strong)).toBe(true);
  });

  it("matches inside a comma-separated list, weak or strong", () => {
    expect(matchesIfNoneMatch(`"other", ${tag}`, tag)).toBe(true);
    expect(matchesIfNoneMatch(`${strong}, "other"`, tag)).toBe(true);
  });

  it("matches the wildcard", () => {
    expect(matchesIfNoneMatch("*", tag)).toBe(true);
  });

  it("does not match a different tag, absent header, or empty string", () => {
    expect(matchesIfNoneMatch(etagFor("something else"), tag)).toBe(false);
    expect(matchesIfNoneMatch(undefined, tag)).toBe(false);
    expect(matchesIfNoneMatch("", tag)).toBe(false);
  });

  it("does not treat a tag that merely contains another as a match", () => {
    expect(matchesIfNoneMatch('"abcdef"', '"abc"')).toBe(false);
  });
});
