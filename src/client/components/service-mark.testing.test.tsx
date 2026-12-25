/**
 * A real `ServiceLogo` and a real Phosphor glyph, not literals, so a change of grid fails
 * here.
 */

import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { CheckIcon } from "@phosphor-icons/react";
import { ServiceLogo } from "./ServiceLogo.js";
import { allServices } from "../../server/shared/catalogue/index.js";
import { queryServiceMark } from "./service-mark.testing.js";

afterEach(cleanup);

describe("queryServiceMark", () => {
  const anthropic = () => allServices().find((s) => s.id === "anthropic")!;

  it("finds the mark a real ServiceLogo draws", () => {
    const { container } = render(<ServiceLogo service={anthropic()} />);
    expect(queryServiceMark(container)).not.toBeNull();
  });

  it("refuses a Phosphor glyph — the whole reason it is not querySelector('svg')", () => {

    const { container } = render(<CheckIcon />);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(queryServiceMark(container)).toBeNull();
  });

  it("finds the mark among the glyphs it sits beside, not merely on its own", () => {
    // Every real call site hands it a row or a trigger, never a lone mark.
    const { container } = render(
      <span>
        <CheckIcon />
        <ServiceLogo service={anthropic()} />
      </span>,
    );
    expect(queryServiceMark(container)).not.toBeNull();
  });
});
