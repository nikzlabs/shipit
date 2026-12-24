import { describe, it, expect, vi } from "vitest";
import { setLfsNotice, setStaleCodeNotice } from "./workspace-notices.js";

const repoUrl = "https://github.com/acme/app";

describe("workspace notices", () => {
  it("points at the GitHub connection only when the repository could not be read for lack of access", () => {
    const setNotice = vi.fn();
    setStaleCodeNotice({ setNotice }, "s1", { repoUrl, noAccess: true });
    setStaleCodeNotice({ setNotice }, "s1", { repoUrl, noAccess: false });
    const [refused, unreachable] = setNotice.mock.calls.map(([, , text]) => text as string);
    expect(refused).toContain("GitHub connection in Settings");
    expect(unreachable).not.toContain("GitHub connection");
  });

  it("removes the LFS row once there is nothing to warn about", () => {
    const setNotice = vi.fn();
    setLfsNotice({ setNotice }, "s1", { status: "materialized", usesLfs: true });
    expect(setNotice).toHaveBeenCalledWith("s1", "workspace-lfs", null);
  });

  it("never fails the claim that reports through it", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const setNotice = () => { throw new Error("database is locked"); };
    expect(() => { setStaleCodeNotice({ setNotice }, "s1", { repoUrl, noAccess: false }); }).not.toThrow();
  });
});
