// Most menus have no glyphs, so an always-present slot would indent every row.

import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Picker, PickerOption } from "./Picker.js";

afterEach(cleanup);

async function openWith(option: React.ReactNode): Promise<void> {
  const user = userEvent.setup();
  render(
    <Picker label="Pick" ariaLabel="Pick" triggerTestId="trigger">
      {option}
    </Picker>,
  );
  await user.click(screen.getByTestId("trigger"));
}

describe("PickerOption leading slot", () => {
  it("draws the glyph before the label", async () => {
    await openWith(
      <PickerOption
        label="Anthropic"
        leading={<svg data-testid="mark" aria-hidden="true" />}
        onSelect={() => {}}
        testId="row"
      />,
    );

    const row = screen.getByTestId("row");
    const mark = screen.getByTestId("mark");
    expect(row).toContainElement(mark);

    expect(
      mark.compareDocumentPosition(screen.getByText("Anthropic"))
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("reserves no space when there is no glyph", async () => {
    await openWith(<PickerOption label="Opus 5" onSelect={() => {}} testId="row" />);

    const row = screen.getByTestId("row");
    expect(row.querySelector("svg")).toBeNull();

    expect(row.firstElementChild).toHaveTextContent("Opus 5");
  });
});
