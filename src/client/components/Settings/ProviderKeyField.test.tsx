import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProviderKeyField } from "./ProviderKeyField.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ProviderKeyField", () => {
  it("gives the server's reason when the key cannot be cleared", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Unknown provider" }, { status: 400 })));
    render(<ProviderKeyField provider={{ id: "openai", label: "OpenAI", capabilities: ["stt"], requiresKey: true }} configured onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Clear the OpenAI API key" }));
    expect(await screen.findByText("Unknown provider")).toBeInTheDocument();
  });
});
