import { describe, it, expect } from "vitest";
import { parseRepoLabel, repoLabelToNewPath, parseNewSessionSlug, shouldAdoptClaimedSession } from "./repo-label.js";

describe("parseRepoLabel", () => {
  it("extracts owner/repo from GitHub HTTPS URL", () => {
    expect(parseRepoLabel("https://github.com/anthropics/shipit.git")).toBe("anthropics/shipit");
  });

  it("extracts owner/repo from GitHub SSH URL", () => {
    expect(parseRepoLabel("git@github.com:anthropics/shipit.git")).toBe("anthropics/shipit");
  });

  it("keeps the dots of a repository name", () => {
    expect(parseRepoLabel("https://github.com/acme/demo.tools.git")).toBe("acme/demo.tools");
    expect(parseRepoLabel("https://github.com/acme/demo.tools")).toBe("acme/demo.tools");
    expect(parseRepoLabel("git@github.com:acme/site.github.io.git")).toBe("acme/site.github.io");
  });

  it("leaves out the port of a GitHub address", () => {
    expect(parseRepoLabel("https://github.com:443/acme/one.git")).toBe("acme/one");
    expect(parseRepoLabel("ssh://git@github.com:22/acme/one.git")).toBe("acme/one");
  });

  it("does not take a mirror, or another port, for the repository it looks like", () => {
    expect(parseRepoLabel("https://git.internal/mirrors/github.com/acme/demo.git"))
      .toBe("git.internal/mirrors/github.com/acme/demo");
    expect(parseRepoLabel("https://git.internal:8443/acme/demo.git")).toBe("git.internal:8443/acme/demo");
  });

  it("handles generic HTTPS URLs", () => {
    expect(parseRepoLabel("https://example.com/path/repo")).toBe("example.com/path/repo");
  });

  it("strips .git suffix from generic URLs", () => {
    expect(parseRepoLabel("https://example.com/path/repo.git")).toBe("example.com/path/repo");
  });
});

describe("repoLabelToNewPath", () => {
  it("builds /repo/{owner}/{repo}/new path", () => {
    expect(repoLabelToNewPath("https://github.com/anthropics/shipit.git")).toBe(
      "/repo/anthropics/shipit/new",
    );
  });

  it("avoids collision with /session route", () => {
    const path = repoLabelToNewPath("https://github.com/session/myrepo.git");
    expect(path).toBe("/repo/session/myrepo/new");
  });

  it("avoids collision with /api route", () => {
    const path = repoLabelToNewPath("https://github.com/api/myrepo.git");
    expect(path).toBe("/repo/api/myrepo/new");
  });
});

describe("parseNewSessionSlug", () => {
  it("extracts slug from /repo/{slug}/new path", () => {
    expect(parseNewSessionSlug("/repo/anthropics/shipit/new")).toBe("anthropics/shipit");
  });

  it("returns undefined for plain /new path", () => {
    expect(parseNewSessionSlug("/new")).toBeUndefined();
  });

  it("returns undefined for /{slug}/new without /repo/ prefix", () => {
    expect(parseNewSessionSlug("/anthropics/shipit/new")).toBeUndefined();
  });

  it("returns undefined for /session/:id path", () => {
    expect(parseNewSessionSlug("/session/abc-123")).toBeUndefined();
  });

  it("returns undefined for /repo//new (empty slug)", () => {
    expect(parseNewSessionSlug("/repo//new")).toBeUndefined();
  });

  it("handles non-GitHub repo slugs with extra segments", () => {
    expect(parseNewSessionSlug("/repo/example.com/path/repo/new")).toBe("example.com/path/repo");
  });

  it("decodes URI-encoded slugs", () => {
    expect(parseNewSessionSlug("/repo/owner%2Frepo/new")).toBe("owner/repo");
  });
});

describe("shouldAdoptClaimedSession", () => {
  const repoUrl = "https://github.com/anthropics/shipit.git";
  const newRoute = "/repo/anthropics/shipit/new";

  it("adopts when claimed, not aborted, and still on the repo's new-session route", () => {
    expect(
      shouldAdoptClaimedSession({
        claimed: true,
        aborted: false,
        currentPathname: newRoute,
        repoUrl,
      }),
    ).toBe(true);
  });

  it("does NOT adopt when the claim failed", () => {
    expect(
      shouldAdoptClaimedSession({
        claimed: false,
        aborted: false,
        currentPathname: newRoute,
        repoUrl,
      }),
    ).toBe(false);
  });

  it("does NOT adopt when the claim was aborted", () => {
    expect(
      shouldAdoptClaimedSession({
        claimed: true,
        aborted: true,
        currentPathname: newRoute,
        repoUrl,
      }),
    ).toBe(false);
  });

  it("does NOT adopt after the user navigated to an existing session (the bug)", () => {

    expect(
      shouldAdoptClaimedSession({
        claimed: true,
        aborted: false,
        currentPathname: "/session/abc-123",
        repoUrl,
      }),
    ).toBe(false);
  });

  it("does NOT adopt after the user navigated home", () => {
    expect(
      shouldAdoptClaimedSession({
        claimed: true,
        aborted: false,
        currentPathname: "/",
        repoUrl,
      }),
    ).toBe(false);
  });

  it("does NOT adopt when the user moved to a DIFFERENT repo's new-session route", () => {
    expect(
      shouldAdoptClaimedSession({
        claimed: true,
        aborted: false,
        currentPathname: "/repo/other/project/new",
        repoUrl,
      }),
    ).toBe(false);
  });
});
