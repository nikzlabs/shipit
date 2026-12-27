import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SkillInstallSheet } from "./SkillInstallSheet.js";

vi.mock("monaco-editor", () => ({
  editor: { create: () => ({ dispose: vi.fn(), setValue: vi.fn() }) },
}));

afterEach(cleanup);

function renderSheet(fetchSkillBody: (plugin: string, skill: string) => Promise<string>) {
  render(
    <SkillInstallSheet
      plugin={{
        marketplaceId: "m", name: "demo", description: "", estimatedContextBytes: 1,
        skills: [{ name: "good", description: "" }, { name: "bad", description: "" }],
      }}
      installPathLabel=".claude/skills"
      installing={false}
      repos={[]}
      selectedRepoUrl={null}
      onSelectRepo={vi.fn()}
      onCancel={vi.fn()}
      onInstall={vi.fn()}
      fetchSkillBody={fetchSkillBody}
    />,
  );
}

it("keeps a loaded preview when a second request for it fails", async () => {
  const requests: { skill: string; resolve: (body: string) => void; reject: (err: Error) => void }[] = [];
  renderSheet((_plugin, skill) => new Promise((resolve, reject) => { requests.push({ skill, resolve, reject }); }));
  fireEvent.click(screen.getByRole("button", { name: "bad" }));
  // The first skill's answer makes the open one be requested again.
  await act(async () => { requests[0]!.resolve("# Good"); });
  expect(requests.map((r) => r.skill)).toEqual(["good", "bad", "bad"]);
  await act(async () => { requests[1]!.resolve("# Bad"); });
  await act(async () => { requests[2]!.reject(new Error("HTTP 502")); });
  expect(screen.getByTestId("skill-monaco-preview")).toBeInTheDocument();
});

it("shows a loaded preview again after another skill's preview failed", async () => {
  renderSheet((_plugin, skill) => (skill === "good" ? Promise.resolve("# Good") : Promise.reject(new Error("HTTP 502"))));
  await screen.findByTestId("skill-monaco-preview");
  fireEvent.click(screen.getByRole("button", { name: "bad" }));
  await screen.findByText("Failed to load preview: HTTP 502");
  fireEvent.click(screen.getByRole("button", { name: "good" }));
  expect(screen.getByTestId("skill-monaco-preview")).toBeInTheDocument();
});
