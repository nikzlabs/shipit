import { describe, expect, it } from "vitest";
import { splitPrRefs } from "./pr-refs.js";

const REPO = "https://github.com/acme/app.git";
const urls = (text: string, repo: string | undefined = REPO) => splitPrRefs(text, repo).flatMap((s) => (s.url ? [[s.text, s.url]] : []));

describe("splitPrRefs", () => {
  it("links each pull request and keeps the text", () => {
    const text = "The merge-watch on PR #41 was replaced.\n\nPull request #42 merged into main.";
    expect(splitPrRefs(text, REPO).map((s) => s.text).join("")).toBe(text);
    expect(urls(text)).toEqual([
      ["PR #41", "https://github.com/acme/app/pull/41"],
      ["Pull request #42", "https://github.com/acme/app/pull/42"],
    ]);
  });

  it("uses the repository that the text names", () => {
    expect(urls("Merged pull request #5 in other/lib.js at abc.")).toEqual([["pull request #5", "https://github.com/other/lib.js/pull/5"]]);
    expect(splitPrRefs("Merged pull request #5 in other/lib.", undefined)[1].url).toBe("https://github.com/other/lib/pull/5");
  });

  it("finds the repository from an ssh remote and from a pull request's own address", () => {
    expect(urls("PR #7", "git@github.com:acme/app.git")[0][1]).toBe("https://github.com/acme/app/pull/7");
    expect(urls("PR #7", "https://github.com/acme/app/pull/3")[0][1]).toBe("https://github.com/acme/app/pull/7");
  });

  it("links nothing without a GitHub repository, and no other number", () => {
    expect(splitPrRefs("PR #7", undefined)).toEqual([{ text: "PR #7" }]);
    expect(urls("PR #7", "https://gitlab.com/acme/app")).toEqual([]);
    expect(urls("PR #7", "https://gitlab.com/team/github.com")).toEqual([]);
    expect(urls("issue #7, planning#8")).toEqual([]);
  });
});
