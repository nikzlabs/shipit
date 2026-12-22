import { describe, it, expect } from "vitest";
import { parseIssuePointers } from "./doc-issue-pointers.js";

describe("parseIssuePointers", () => {
  it.each([
    ["one pointer", "issue: planning#42\ntitle: T", ["planning#42"]],
    ["a URL", "issue: https://github.com/octocat/hello/issues/7", ["https://github.com/octocat/hello/issues/7"]],
    ["a quoted pointer", 'issue: "planning#42"', ["planning#42"]],
    ["a trailing comment", "issue: planning#42 # the epic", ["planning#42"]],
    ["an inline list", "issue: [planning#1, 'octocat/hello#2']\ntitle: T", ["planning#1", "octocat/hello#2"]],
    ["an inline list over several lines", "issue: [\n  planning#1,\n  planning#2,\n]\ntitle: T", ["planning#1", "planning#2"]],
    ["a block list", "title: T\nissue:\n  - planning#1\n  - planning#2\ndescription: D", ["planning#1", "planning#2"]],
    ["a block list without indentation", "issue:\n- planning#1\n- planning#2", ["planning#1", "planning#2"]],
    ["a block list with CRLF line ends", "issue:\r\n  - planning#1\r\n  - planning#2\r", ["planning#1", "planning#2"]],
    ["a list under a comment", "issue: # related\n  - planning#1\n  - planning#2", ["planning#1", "planning#2"]],
    ["a block list with a blank line and comments", "issue:\n  - planning#1 # first\n\n  # - planning#9\n  - planning#2", ["planning#1", "planning#2"]],
    ["an inline list with comments", "issue: [planning#1, # old, planning#9,\n  planning#2] # end\ntitle: T", ["planning#1", "planning#2"]],
    ["a pointer on the next line", "issue:\n  planning#42\ntitle: T", ["planning#42"]],
    ["an inline list on the next line", "issue: # related\n  [planning#1, planning#2]", ["planning#1", "planning#2"]],
    ["only the list of its own key", "issue:\n  - planning#1\ntags:\n  - planning#9", ["planning#1"]],
    ["a repeated pointer once", "issue: [planning#1, planning#1]", ["planning#1"]],
    ["nothing for an empty value", "issue:\ntitle: T", []],
    ["nothing for an empty list", "issue: []", []],
    ["nothing without the key", "title: T\ntags:\n  - a", []],
  ])("reads %s", (_name, frontmatter, expected) => {
    expect(parseIssuePointers(frontmatter)).toEqual(expected);
  });
});
