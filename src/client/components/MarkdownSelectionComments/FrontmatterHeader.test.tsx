import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { FrontmatterHeader } from "./FrontmatterHeader.js";
import { useIssuesStore } from "../../stores/issues-store.js";

afterEach(() => {
  cleanup();
  useIssuesStore.setState({ trackers: [] });
});

describe("FrontmatterHeader", () => {
  it("makes an issue chip open in ShipIt when its tracker loads after the document rendered", () => {
    useIssuesStore.setState({ trackers: [] });
    render(<FrontmatterHeader fm={{ hasFrontmatter: true, issues: ["planning#42"], extras: [], body: "" }} />);
    expect(screen.queryByRole("button")).toBeNull();

    act(() => {
      useIssuesStore.setState({ trackers: [{
        id: "github:acme/planning", kind: "github", label: "planning", name: "planning", configured: true,
        binding: { key: "acme/planning", name: "acme/planning" },
      }] });
    });
    expect(screen.getByRole("button", { name: "planning#42" })).toBeInTheDocument();
  });
});
