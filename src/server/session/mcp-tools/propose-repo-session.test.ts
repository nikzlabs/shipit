import { afterEach, describe, expect, it, vi } from "vitest";
import { proposeRepoSessionTool } from "./propose-repo-session.js";

afterEach(() => vi.unstubAllGlobals());

async function answer(body: Record<string, unknown>): Promise<string> {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, registered: true, ...body }), { status: 200 })));
  const result = await proposeRepoSessionTool.call(
    { repo: "acme/api", title: "Fix it", prompt: "Fix the thing." },
    { workerUrl: "http://worker" } as Parameters<typeof proposeRepoSessionTool.call>[1],
  );
  return (result.content as { text: string }[])[0].text;
}

describe("propose_repo_session answer", () => {
  it("says nothing about access when the user can write", async () => {
    expect(await answer({ repo: "acme/api" })).not.toContain("read-only");
  });

  it("says that a read-only target cannot get a pull request", async () => {
    expect(await answer({ repo: "acme/api", readOnly: true })).toContain("read-only");
  });
});
