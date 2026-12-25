// Asserts against the real catalogue on purpose; a fixture would hide a wrong answer.

import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { allServices } from "../../../server/shared/catalogue/index.js";
import { SupportedModelsDialog, formatLongPrompt } from "./SupportedModelsDialog.js";

const claudeAgent = {
  id: "claude" as const,
  name: "Claude",
  installed: true,
  hasRunnableModels: true,
  models: [],
  supportsReview: true,
};
const codexAgent = { ...claudeAgent, id: "codex" as const, name: "Codex" };

const AGENTS = [claudeAgent, codexAgent];

function open(props: Partial<Parameters<typeof SupportedModelsDialog>[0]> = {}) {
  return render(
    <SupportedModelsDialog agentList={AGENTS} onClose={() => {}} {...props} />,
  );
}

function answers(modeKey: string, modelId: string): Record<string, string | null> {
  const table = within(screen.getByTestId(`supported-models-mode-${modeKey}`));
  const read = (harness: string) =>
    table.getByTestId(`supported-models-cell-${modelId}-${harness}`).getAttribute("data-runs");
  return { claude: read("claude"), codex: read("codex"), opencode: read("opencode") };
}

describe("SupportedModelsDialog", () => {
  afterEach(cleanup);

  it("lists every service in the catalogue, not only the configured ones", () => {
    open();
    for (const service of allServices()) {
      expect(screen.getByTestId(`supported-models-service-${service.id}`)).toBeInTheDocument();
    }

    for (const service of allServices()) {
      for (const mode of service.modes) {
        expect(
          screen.getByTestId(`supported-models-mode-${service.id}:${mode.kind}`),
        ).toBeInTheDocument();
      }
    }
  });

  it("states a model's support as a set, and a mode's answer per mode", () => {
    open();

    expect(answers("deepseek:key", "deepseek-flash")).toEqual({
      claude: "yes",
      codex: "yes",
      opencode: "yes",
    });
    // OpenCode cannot carry Anthropic's subscription token.
    expect(answers("anthropic:sub", "claude-opus-5").opencode).toBe("no");
    expect(answers("anthropic:key", "claude-opus-5").opencode).toBe("yes");
  });

  // Expected values are written out: deriving them from the catalogue call would compare the
  // function with itself.
  it("answers per service, including both gateways", () => {
    open();

    expect(answers("openrouter:key", "anthropic/claude-opus-5")).toEqual({
      claude: "yes",
      codex: "no",
      opencode: "yes",
    });
    expect(answers("openrouter:key", "deepseek/deepseek-v4-flash")).toEqual({
      claude: "yes",
      codex: "yes",
      opencode: "yes",
    });
    expect(answers("vercel:key", "openai/gpt-6-sol")).toEqual({
      claude: "no",
      codex: "yes",
      opencode: "yes",
    });
    expect(answers("vercel:key", "anthropic/claude-sonnet-5")).toEqual({
      claude: "yes",
      codex: "no",
      opencode: "yes",
    });

    expect(answers("openai:sub", "gpt-6.1-sol")).toEqual({
      claude: "no",
      codex: "yes",
      opencode: "yes",
    });
    expect(answers("zai:sub", "glm-5.2[1m]")).toEqual({
      claude: "yes",
      codex: "no",
      opencode: "no",
    });
    expect(answers("zai:key", "glm-5.2")).toEqual({
      claude: "yes",
      codex: "no",
      opencode: "yes",
    });
  });

  it("keeps the column of a harness this deployment did not install, and marks it", () => {
    open();
    const head = screen.getAllByTestId("supported-models-narrow-anthropic:key-opencode")[0];
    expect(head).toHaveTextContent(/not installed/);
    expect(
      screen.getAllByTestId("supported-models-narrow-anthropic:key-claude")[0],
    ).not.toHaveTextContent(/not installed/);

    expect(answers("deepseek:key", "deepseek-flash").opencode).toBe("yes");
  });

  it("says a harness runs a model but is absent, in words rather than by opacity alone", () => {
    open();

    const cell = within(screen.getByTestId("supported-models-mode-deepseek:key")).getByTestId(
      "supported-models-cell-deepseek-flash-opencode",
    );
    expect(within(cell).getByText(/OpenCode runs .*, but OpenCode is not installed here/))
      .toBeInTheDocument();
  });

  it("marks nothing when the agent list has not arrived yet", () => {

    open({ agentList: [] });
    expect(
      screen.getAllByTestId("supported-models-narrow-anthropic:key-opencode")[0],
    ).not.toHaveTextContent(/not installed/);
  });

  it("narrows every service to one harness, and says which and how many", async () => {
    open();
    await userEvent.click(screen.getAllByTestId("supported-models-narrow-anthropic:sub-codex")[0]);

    const banner = screen.getByTestId("supported-models-narrowed");
    expect(banner).toHaveTextContent(/Showing only what\s*Codex\s*can run/);
    // The count must agree with the rows the user can see.
    const visible = screen.getAllByTestId(/^supported-models-row-/).length;
    const total = allServices().reduce(
      (n, s) => n + s.modes.reduce((m, mode) => m + mode.models.length, 0),
      0,
    );
    expect(visible).toBeLessThan(total);
    expect(banner).toHaveTextContent(`${visible} of ${total} rows`);

    expect(screen.getByTestId("supported-models-none-anthropic")).toHaveTextContent(
      "Nothing here for Codex.",
    );

    expect(screen.getByTestId("supported-models-mode-openai:sub")).toBeInTheDocument();
    expect(screen.getByTestId("supported-models-none-zai")).toBeInTheDocument();
    expect(screen.queryByTestId("supported-models-row-vercel:key-anthropic/claude-opus-5")).toBeNull();
    expect(
      screen.getByTestId("supported-models-row-vercel:key-openai/gpt-6-sol"),
    ).toBeInTheDocument();
  });

  it("clears the narrowing from the same control that set it", async () => {
    open();
    const head = () => screen.getAllByTestId("supported-models-narrow-openai:sub-codex")[0];
    await userEvent.click(head());
    expect(screen.getByTestId("supported-models-narrowed")).toBeInTheDocument();

    await userEvent.click(head());
    expect(screen.queryByTestId("supported-models-narrowed")).toBeNull();
    expect(screen.queryByTestId("supported-models-none-anthropic")).toBeNull();
    expect(screen.getByTestId("supported-models-mode-anthropic:sub")).toBeInTheDocument();
  });

  it("clears the narrowing from the banner too", async () => {
    open();
    await userEvent.click(screen.getAllByTestId("supported-models-narrow-anthropic:sub-codex")[0]);
    await userEvent.click(screen.getByTestId("supported-models-clear"));
    expect(screen.queryByTestId("supported-models-narrowed")).toBeNull();
    expect(screen.getByTestId("supported-models-mode-anthropic:sub")).toBeInTheDocument();
  });

  it("can be narrowed to a harness this deployment does not have", async () => {

    open();
    await userEvent.click(screen.getAllByTestId("supported-models-narrow-deepseek:key-opencode")[0]);
    expect(screen.getByTestId("supported-models-narrowed")).toHaveTextContent(/OpenCode/);
    expect(screen.getByTestId("supported-models-mode-deepseek:key")).toBeInTheDocument();
    // OpenCode cannot carry Anthropic's subscription token.
    expect(screen.queryByTestId("supported-models-mode-anthropic:sub")).toBeNull();
    expect(screen.getByTestId("supported-models-mode-anthropic:key")).toBeInTheDocument();
  });

  // jsdom lays nothing out, so the boxes the component reads are stubbed; asserting that the
  // section exists would pass without any scroll.
  it("scrolls to the service it was opened at, and does not yank back afterwards", async () => {

    const real = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      const top =
        (this as HTMLElement).dataset?.testid === "supported-models-service-deepseek" ? 900 : 0;
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    try {
      open({ initialServiceId: "deepseek" });
      const pane = screen.getByTestId("supported-models-service-anthropic").parentElement!;
      expect(pane).toHaveClass("overflow-y-auto");

      expect(pane.scrollTop).toBe(900);

      pane.scrollTop = 400;
      await userEvent.click(screen.getAllByTestId("supported-models-narrow-deepseek:key-claude")[0]);
      expect(pane.scrollTop).toBe(400);
    } finally {
      Element.prototype.getBoundingClientRect = real;
    }
  });

  it("shows the model's own window and rates, not merely a number and a dollar sign", () => {

    open();
    const row = screen.getByTestId("supported-models-row-deepseek:key-deepseek-flash");
    expect(row).toHaveTextContent("V4.1 Flash");
    expect(row).toHaveTextContent("deepseek-flash");
    expect(row).toHaveTextContent("1M");

    expect(row).toHaveTextContent("$0.3 / $1.2");

    expect(screen.getByTestId("supported-models-row-anthropic:sub-haiku")).toHaveTextContent("200K");
  });

  it("shows a long-prompt price beside the standard one (docs/329-tiered-model-pricing req 6)", () => {
    open();
    const haiku = screen.getByTestId("supported-models-row-anthropic:key-claude-haiku-5-5");
    expect(haiku).toHaveTextContent("$0.1 / $0.5");
    expect(haiku).toHaveTextContent("5× above 100K");
    expect(screen.getByTestId("supported-models-row-xai:key-grok-4.6")).toHaveTextContent("2× above 200K");
    expect(screen.getByTestId("supported-models-row-google:key-gemini-3.1-pro-preview"))
      .toHaveTextContent("$4 / $18 above 200K");
    expect(screen.getByTestId("supported-models-row-deepseek:key-deepseek-flash")).not.toHaveTextContent("above");
  });
});

describe("formatLongPrompt", () => {
  const flat = { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 };

  it("says one multiple when every rate scales alike, ignoring a rate that stays zero", () => {
    const tier = { aboveTokens: 200_000, input: 4, output: 24, cacheRead: 0.4, cacheWrite: 0 };
    expect(formatLongPrompt({ ...flat, longPrompt: tier })).toBe("2× above 200K");
  });

  it("names the higher input and output rates when they scale differently", () => {
    const tier = { aboveTokens: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 };
    expect(formatLongPrompt({ ...flat, longPrompt: tier })).toBe("$4 / $18 above 200K");
  });

  it("says nothing for a model with one flat rate", () => {
    expect(formatLongPrompt(flat)).toBeUndefined();
  });
});
