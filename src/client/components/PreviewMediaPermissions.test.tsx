import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PreviewMediaPermissions } from "./PreviewMediaPermissions.js";
import { useRepoStore } from "../stores/repo-store.js";
import { useUiStore } from "../stores/ui-store.js";
import type { RepoInfo } from "../../server/shared/types.js";

const URL = "https://github.com/org/repo";
const repo = (url: string, extra: Partial<RepoInfo> = {}): RepoInfo =>
  ({ url, addedAt: "", lastUsedAt: "", status: "ready", ...extra });
const checked = (kind: string) => screen.getByTestId(`preview-media-${kind}-toggle`).getAttribute("aria-checked");
const realSetGrants = useRepoStore.getState().setRepoPreviewMedia;

beforeEach(() => {
  useUiStore.getState().setProjectSettingsRepoUrl(URL);
});

afterEach(() => {
  cleanup();
  useUiStore.getState().setProjectSettingsRepoUrl(null);
  useRepoStore.setState({ repos: [], setRepoPreviewMedia: realSetGrants });
});

describe("PreviewMediaPermissions", () => {
  it("shows each permission of the open repository on its own", () => {
    useRepoStore.setState({
      repos: [repo(URL, { allowPreviewMicrophone: true }), repo("https://github.com/org/other", { allowPreviewCamera: true })],
    });
    render(<PreviewMediaPermissions />);
    expect([checked("camera"), checked("microphone"), checked("screenCapture")]).toEqual(["false", "true", "false"]);
  });

  it("changes only the one that was switched", async () => {
    const setGrants = vi.fn(async () => true);
    useRepoStore.setState({ repos: [repo(URL, { allowPreviewMicrophone: true })], setRepoPreviewMedia: setGrants });
    render(<PreviewMediaPermissions />);
    await userEvent.click(screen.getByTestId("preview-media-microphone-toggle"));
    expect(setGrants).toHaveBeenCalledWith(URL, { allowPreviewMicrophone: false });
  });

  it("says so when the change was not saved", async () => {
    useRepoStore.setState({ repos: [repo(URL)], setRepoPreviewMedia: vi.fn(async () => false) });
    render(<PreviewMediaPermissions />);
    await userEvent.click(screen.getByTestId("preview-media-camera-toggle"));
    expect(useUiStore.getState().toast?.message).toContain("Could not save");
  });
});
