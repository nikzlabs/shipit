import { describe, expect, it } from "vitest";
import { parseFrontmatter } from "./markdown-frontmatter.js";

describe("parseFrontmatter", () => {
  it("shows quoted values without their YAML quotes", () => {
    const fm = parseFrontmatter(`---\ndescription: 'It''s short'\nowner: "the \\"core\\" team" # note\nempty: ""\nnote: "Fast" search\n---\nBody`);
    expect(fm.description).toBe("It's short");
    expect(fm.extras).toEqual([
      { key: "owner", value: 'the "core" team' },
      { key: "note", value: '"Fast" search' },
    ]);
    expect(fm.body).toBe("Body");
  });
});
