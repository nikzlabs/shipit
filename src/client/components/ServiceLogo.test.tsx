// `SERVICE_MARKS` is total by type, so these tests cover what a string value can get wrong.

import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { allServices } from "../../server/shared/catalogue/index.js";
import type { ServiceDef } from "../../server/shared/catalogue/index.js";
import { ServiceLogo } from "./ServiceLogo.js";

afterEach(cleanup);

describe("ServiceLogo", () => {

  const drawnPaths = (): Map<string, string> => {
    const drawn = new Map<string, string>();
    for (const service of allServices()) {
      const { container, unmount } = render(<ServiceLogo service={service} />);
      const svg = container.querySelector("svg");
      expect(svg, `no mark for ${service.id}`).not.toBeNull();

      expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
      drawn.set(service.id, svg?.querySelector("path")?.getAttribute("d") ?? "");
      unmount();
    }
    return drawn;
  };

  it("draws a non-empty mark for every service ShipIt ships today", () => {
    for (const [id, path] of drawnPaths()) expect(path, `empty mark for ${id}`).toBeTruthy();
  });

  it("draws a DIFFERENT mark for each service", () => {

    const drawn = drawnPaths();
    expect(new Set(drawn.values()).size).toBe(drawn.size);
  });

  it("draws every mark in currentColor, so it survives a theme change", () => {
    for (const service of allServices()) {
      const { container, unmount } = render(<ServiceLogo service={service} />);
      const svg = container.querySelector("svg");
      expect(svg?.getAttribute("fill")).toBe("currentColor");

      expect(svg?.querySelector("path")?.getAttribute("fill")).toBeNull();
      unmount();
    }
  });

  it("falls back to the initial for a service with no artwork yet", () => {
    const unknown = { id: "brand-new", name: "Newcomer", modes: [] } as unknown as ServiceDef;
    const { container } = render(<ServiceLogo service={unknown} />);

    expect(container.querySelector("svg")).toBeNull();
    expect(screen.getByText("N")).toBeInTheDocument();
  });

  it("says nothing to a screen reader — the service name is always beside it", () => {
    const anthropic = allServices().find((s) => s.id === "anthropic")!;
    const { container } = render(<ServiceLogo service={anthropic} />);

    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });
});
