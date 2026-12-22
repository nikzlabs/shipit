/**
 * The generated rows on the Advanced tab (docs/308-data-driven-settings reqs 1,
 * 2, 11).
 *
 * The expectations are enumerated FROM the catalogue rather than listed, which is
 * what makes req 1 executable: a toggle declared tomorrow is rendered, read and
 * written the day it is declared, and a row that stops saving fails here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeclaredSettings, controlFor } from "./DeclaredSettings.js";
import { CONTROLS, controlOf } from "./declared-controls.js";
import { resetDeclaredSaves } from "./declared-setting.js";
import { useSettingsStore } from "../../stores/settings-store.js";
import { useRepoStore } from "../../stores/repo-store.js";
import { useUiStore } from "../../stores/ui-store.js";
import { GENERATED_SETTINGS, initialSettingValues, recordHolds } from "../../stores/setting-values.js";
import {
  findSetting,
  type AnySettingDeclaration,
  type SettingKey,
} from "../../../server/shared/settings-catalogue/index.js";

const ROWS = GENERATED_SETTINGS.filter((d) => d.tab === "advanced");

/** A declared enum's options, as the control that offers them reads them. */
function optionsOf(declaration: AnySettingDeclaration): { value: string; label: string; description?: string }[] {
  const { options } = declaration.type.shape as {
    options?: { value: string; label: string; description?: string }[];
  };
  return options ?? [];
}
/** The rows a value kind's own control renders — everything but the components. */
const TOGGLES = ROWS.filter((d) => d.type.kind === "bool" && !d.component);

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", fetchMock);
  resetDeclaredSaves();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  // The record and the drafts outlive a render, so a test that moves one would
  // otherwise seed the next.
  useSettingsStore.setState({ settingValues: initialSettingValues(), settingDrafts: {} });
});

function settingValue(key: string): unknown {
  return useSettingsStore.getState().settingValues[key];
}

describe("the Advanced tab's rows come from the declarations", () => {
  it("renders one switch per declared boolean", () => {
    render(<DeclaredSettings tab="advanced" />);

    expect(screen.getAllByRole("switch")).toHaveLength(TOGGLES.length);
    // Found by the DECLARED label: one writing words of its own would not be found.
    for (const declaration of TOGGLES) {
      expect(screen.getByRole("switch", { name: declaration.label })).toBeInTheDocument();
    }
  });

  // The control a value kind gets, for the one enum on this tab: a card per
  // option, each carrying that option's own declared description.
  it("renders a choice as one card per declared option", () => {
    render(<DeclaredSettings tab="advanced" />);

    const declaration = findSetting("advanced.releaseChannel")!;
    for (const option of (declaration.type.shape as { options: { label: string; description: string }[] }).options) {
      expect(screen.getByRole("button", { name: option.label }))
        .toHaveTextContent(option.description);
    }
  });

  // req 3 — a setting whose editing needs its own logic is still a declared row:
  // the block renders the component the declaration names, in its place. Its
  // place is last: the memory budget is a payload scalar, so declaration order
  // alone put it above the browser-stored rows below (see its `order`).
  it("renders a declaration's component in place of a generated control", () => {
    const { container } = render(<DeclaredSettings tab="advanced" />);
    const budget = screen.getByTestId("settings-memory-budget");
    const notifications = screen.getByRole("region", { name: "Notifications" });

    expect(budget).toBeInTheDocument();
    expect(Boolean(notifications.compareDocumentPosition(budget) & Node.DOCUMENT_POSITION_FOLLOWING))
      .toBe(true);
    expect([...container.querySelectorAll("section")].at(-1)).toContainElement(budget);
  });

  it("groups rows under their declared section, in declaration order", () => {
    render(<DeclaredSettings tab="advanced" />);

    // A group whose declarations carry no section — the memory budget — has no
    // heading and so is not a named region; it renders between the two that do.
    const sections = screen.getAllByRole("region").map((el) => el.getAttribute("aria-label"));
    expect(sections).toEqual([
      "Software Updates", "Agent", "Code Mode", "Automation", "Conversation", "Notifications",
    ]);

    for (const section of sections) {
      const group = screen.getByRole("region", { name: section! });
      const expected = TOGGLES.filter((d) => d.section === section).map((d) => d.label);
      expect(within(group).queryAllByRole("switch").map((el) => el.getAttribute("aria-label")))
        .toEqual(expected);
    }
  });

  /*
    It sat on Integrations, inside the GitHub card, and then led that tab. It is
    Automation's first row now: everything in that group is ShipIt acting on a
    pull request unasked, and the group reads in the order a PR lives — opened,
    checks fixed, conflicts resolved, branch reset after the merge. Its req 4
    visibility comes with the move: nothing on this tab is behind a connection.
  */
  it("opens Automation with auto-create-PR, which the Integrations tab used to carry", () => {
    render(<DeclaredSettings tab="advanced" />);
    const group = screen.getByRole("region", { name: "Automation" });

    expect(within(group).queryAllByRole("switch").map((el) => el.getAttribute("aria-label")))
      .toEqual([
        findSetting("integrations.autoCreatePr")!.label,
        findSetting("advanced.autoFixCi")!.label,
        findSetting("advanced.assignIssueOnStart")!.label,
        findSetting("advanced.autoResolveConflicts")!.label,
        findSetting("advanced.autoResetMergedBranch")!.label,
      ]);
  });

  it("places a section's own prose inside that section", () => {
    render(
      <DeclaredSettings tab="advanced" notes={{ Notifications: <p>Only when you are away.</p> }} />,
    );

    const group = screen.getByRole("region", { name: "Notifications" });
    expect(within(group).getByText("Only when you are away.")).toBeInTheDocument();
  });

  /*
    Derived status belonging to ONE row, which a section note cannot carry
    because it renders above the rows (inventory.md P12, found with one user in
    slice 3 and two more here). What it must land beneath is the row it is about.
  */
  it("places a row's own status after that row, where a section's prose goes before it", () => {
    const declaration = findSetting("advanced.autoFixCi")!;
    render(
      <DeclaredSettings
        tab="advanced"
        notes={{ [declaration.section!]: <p>About this whole group.</p> }}
        rowNotes={{ "advanced.autoFixCi": <p>Nothing to fix right now.</p> }}
      />,
    );

    const row = screen.getByRole("switch", { name: declaration.label });
    const sectionNote = screen.getByText("About this whole group.");
    const rowNote = screen.getByText("Nothing to fix right now.");
    const follows = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    expect(follows(sectionNote, row)).toBe(true);
    expect(follows(row, rowNote)).toBe(true);
  });
});

/**
 * Which control a choice gets, decided by the declaration alone (req 5).
 *
 * A card carries an option's own sentence, so an option set that declares
 * descriptions gets cards and one that does not gets a select. Written against
 * the rule rather than against the two settings that happen to exemplify it
 * today: the branch is what a new enum inherits.
 */
describe("a choice is cards or a select, by what its options declare", () => {
  const ENUMS = GENERATED_SETTINGS.filter((d) => d.type.kind === "enum" && !d.component);

  it("covers both shapes with what is declared today", () => {
    const described = ENUMS.filter((d) => optionsOf(d).every((o) => o.description));
    expect(described.map((d) => d.key)).toEqual(["advanced.releaseChannel"]);
    expect(ENUMS.length).toBeGreaterThan(described.length);
  });

  for (const declaration of ENUMS) {
    const described = optionsOf(declaration).every((o) => o.description);
    it(`renders ${declaration.key} as ${described ? "cards" : "a select"}`, () => {
      render(<DeclaredSettings tab={declaration.tab} />);

      const select = screen.queryByRole("combobox", { name: declaration.label });
      if (described) {
        expect(select).toBeNull();
        for (const option of optionsOf(declaration)) {
          expect(screen.getByRole("button", { name: option.label })).toBeInTheDocument();
        }
        return;
      }
      expect([...(select as HTMLSelectElement).options].map((o) => o.value))
        .toEqual(optionsOf(declaration).map((o) => o.value));
    });
  }

  it("writes the chosen option to the declaration's store", () => {
    render(<DeclaredSettings tab="voice" />);
    const declaration = findSetting("voice.language")!;

    fireEvent.change(
      screen.getByRole("combobox", { name: declaration.label }),
      { target: { value: "fr" } },
    );

    expect(settingValue("voice.language")).toBe("fr");
    expect(localStorage.getItem("shipit-voice-language")).toBe("fr");
  });
});

/**
 * A component named by several declarations renders once, at the first of them
 * (plan.md → Slices → 4). Two renders would be two Saves over one credential and
 * two provider pickers that disagree.
 */
describe("a component several declarations name", () => {
  it("renders once however many name it", () => {
    render(<DeclaredSettings tab="voice" />);

    const shared = new Map<string, number>();
    for (const declaration of GENERATED_SETTINGS) {
      if (declaration.tab !== "voice" || !declaration.component) continue;
      shared.set(declaration.component, (shared.get(declaration.component) ?? 0) + 1);
    }
    // The two the Voice tab has: three declarations for the TTS trio, two for
    // the webhook pair.
    expect([...shared.values()].filter((n) => n > 1).sort()).toEqual([2, 3]);

    expect(screen.getAllByRole("button", { name: "Save webhook" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Test playback" })).toHaveLength(1);
  });
});

describe("a generated row writes where its declaration says", () => {
  for (const declaration of TOGGLES.filter((d) => d.store.kind === "credential-store")) {
    it(`saves ${declaration.key} to its declared payload field`, async () => {
      render(<DeclaredSettings tab="advanced" />);
      const control = screen.getByRole("switch", { name: declaration.label });
      const next = control.getAttribute("aria-checked") !== "true";

      await userEvent.click(control);

      const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
      expect(url).toBe("/api/settings");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body)).toEqual({ [declaration.wire!]: next });
      expect(settingValue(declaration.key)).toBe(next);
      // Where the app still reads a setting by its own name, that field is a
      // view over the record. The set is partial on purpose (plan.md P1): a
      // named selector is a compatible read path for callers that had one, not
      // a registration step, so a setting nothing reads by name has no field.
      const named = useSettingsStore.getState() as unknown as Record<string, unknown>;
      const field = declaration.wire!;
      if (field in named) expect(named[field]).toBe(next);
    });
  }

  for (const declaration of TOGGLES.filter((d) => d.store.kind === "browser")) {
    const storageKey = (declaration.store as { localStorageKey: string }).localStorageKey;

    it(`saves ${declaration.key} to ${storageKey} and asks the server nothing`, async () => {
      render(<DeclaredSettings tab="advanced" />);
      const control = screen.getByRole("switch", { name: declaration.label });
      const next = control.getAttribute("aria-checked") !== "true";

      await userEvent.click(control);

      expect(localStorage.getItem(storageKey)).toBe(String(next));
      expect(settingValue(declaration.key)).toBe(next);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(control).toHaveAttribute("aria-checked", String(next));
    });
  }
});

/**
 * Two lists have to agree: `setting-values.ts` decides which declarations become
 * rows, and the control table decides what a row looks like. A declaration the
 * first admits and the second has no control for renders nothing at all — the
 * row is simply missing, which is what P18 forbids and what no other test here
 * can fail on, because each of those names the rows it expects.
 *
 * It asks the renderer directly rather than looking at rendered DOM: requirement
 * 12 gives up the walk rather than narrowing it, and what is in question is
 * which control a declaration gets, not what that control puts on screen.
 */
describe("every generated row has a control", () => {
  it("finds one for each declaration the reader admits", () => {
    for (const declaration of GENERATED_SETTINGS) {
      expect(
        controlFor(declaration),
        `${declaration.key} is a generated row with no control to edit it`,
      ).toBeTruthy();
    }
  });
});

/** A number row saves on its own button, with the declared range checked first. */
describe("a number row", () => {
  const MIN = "advanced.compactionMinContextTokens";
  const WINDOW = "advanced.claudeAutoCompactWindow";

  it("shows the stored value and stores a new one under its wire field", async () => {
    render(<DeclaredSettings tab="advanced" />);
    const box = screen.getByRole("spinbutton", { name: findSetting(MIN)!.label });
    expect(box).toHaveValue(200_000);
    fireEvent.change(box, { target: { value: "150000" } });
    await userEvent.click(screen.getByRole("button", { name: `Save ${findSetting(MIN)!.label}` }));

    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe("/api/settings");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ compactionMinContextTokens: 150_000 });
    expect(settingValue(MIN)).toBe(150_000);
  });

  it("says so when the stored value changes during an edit", () => {
    render(<DeclaredSettings tab="advanced" />);
    fireEvent.change(screen.getByRole("spinbutton", { name: findSetting(MIN)!.label }), { target: { value: "150000" } });
    expect(screen.queryByTestId(`setting-changed-elsewhere-${MIN}`)).toBeNull();
    act(() => { useSettingsStore.getState().setSettingValue(MIN, 300_000); });
    expect(screen.getByTestId(`setting-changed-elsewhere-${MIN}`)).toBeInTheDocument();
    expect(screen.getByRole("spinbutton", { name: findSetting(MIN)!.label })).toHaveValue(150_000);
  });

  it("refuses a value outside the declared range, and an empty box clears a nullable one", async () => {
    render(<DeclaredSettings tab="advanced" />);
    const label = findSetting(WINDOW)!.label;
    const box = screen.getByRole("spinbutton", { name: label });
    const save = screen.getByRole("button", { name: `Save ${label}` });
    expect(box).toHaveValue(null);

    fireEvent.change(box, { target: { value: "50000" } });
    expect(save).toBeDisabled();
    expect(screen.getByText(/at least 100000 tokens/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(box, { target: { value: "600000" } });
    await userEvent.click(save);
    fireEvent.change(box, { target: { value: "" } });
    await userEvent.click(save);
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse((call[1] as { body: string }).body) as unknown);
    expect(bodies).toEqual([{ claudeAutoCompactWindow: 600_000 }, { claudeAutoCompactWindow: null }]);
  });
});

/** docs/346-agent-comment-prefix req 3 — a short text row keeps and stores exactly what was typed. */
describe("a short text row", () => {
  const PREFIX = "integrations.agentCommentPrefix";
  const { label } = findSetting(PREFIX)!;
  const box = () => screen.getByRole("textbox", { name: label });
  const save = () => screen.getByRole("button", { name: `Save ${label}` });
  const sent = () => fetchMock.mock.calls
    .filter(([, init]) => (init as { method?: string } | undefined)?.method === "PUT")
    .map(([, init]) => JSON.parse((init as { body: string }).body) as unknown);

  it("starts from the default, with its trailing space", () => {
    render(<DeclaredSettings tab="integrations" />);
    expect(box()).toHaveValue("Agent: ");
    expect(save()).toBeDisabled();
  });

  it("stores spaces and line breaks as typed, and an empty box as empty", async () => {
    render(<DeclaredSettings tab="integrations" />);
    fireEvent.change(box(), { target: { value: "  Bot:\n\n" } });
    await userEvent.click(save());
    expect(settingValue(PREFIX)).toBe("  Bot:\n\n");
    fireEvent.change(box(), { target: { value: "" } });
    await userEvent.click(save());
    expect(sent()).toEqual([{ agentCommentPrefix: "  Bot:\n\n" }, { agentCommentPrefix: "" }]);
  });

  it("keeps the line breaks of a value stored elsewhere", () => {
    useSettingsStore.getState().setSettingValue(PREFIX, "Bot:\n\n");
    render(<DeclaredSettings tab="integrations" />);
    expect(box()).toHaveValue("Bot:\n\n");
  });

  it("reports a change made elsewhere, but not its own save", async () => {
    let land: (value: unknown) => void = () => {};
    render(<DeclaredSettings tab="integrations" />);
    fireEvent.change(box(), { target: { value: "Bot: " } });
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { land = resolve; }));
    await userEvent.click(save());
    expect(screen.queryByTestId(`setting-changed-elsewhere-${PREFIX}`)).toBeNull();
    await act(async () => { land({ ok: true }); await Promise.resolve(); });

    fireEvent.change(box(), { target: { value: "Mine: " } });
    act(() => { useSettingsStore.getState().setSettingValue(PREFIX, "Theirs: "); });
    expect(screen.getByTestId(`setting-changed-elsewhere-${PREFIX}`)).toBeInTheDocument();
    expect(box()).toHaveValue("Mine: ");
  });
});

/**
 * The Save a draft-holding row needs is the RENDERER's, and no tab file places
 * one (req 1). Rendering the block ALONE is what says so: there is no tab file
 * on screen to have supplied it, and the tabs are taken from the catalogue
 * rather than named here, so a prompt row declared on a third tab tomorrow is
 * checked the day it is declared. What that cannot distinguish is a renderer
 * that hard-codes today's two tabs, since the derived list IS those two: the
 * dogfood run in the pull request, which declared a prompt row on Advanced and
 * watched the Save appear, is the evidence for that half.
 */
describe("the Save a tab's drafts need", () => {
  const commit = () => screen.queryByRole("button", { name: "Save" });
  const OWN_ROWS = GENERATED_SETTINGS.filter(
    (d) => d.component === undefined && controlOf(d)?.commitsOnButton === true,
  );

  it.each([...new Set(OWN_ROWS.map((d) => d.tab))])("is placed on the %s tab", (tab) => {
    render(<DeclaredSettings tab={tab} />);
    expect(commit()).toBeInTheDocument();
  });

  /*
    Voice is the negative case worth having. Its webhook rows are `text` — the
    kind that DOES commit on a button — and they name a component, which saves
    them itself at its own address. So a tab Save here would both be pointless
    and, once it collected those drafts, refuse its own write for naming two
    destinations.
  */
  it("is absent from a tab whose only draft-holding rows name a component", () => {
    expect(GENERATED_SETTINGS.some(
      (d) => d.tab === "voice" && d.component !== undefined
        && CONTROLS[d.type.kind]?.commitsOnButton === true,
    )).toBe(true);

    render(<DeclaredSettings tab="voice" />);
    expect(commit()).toBeNull();
  });
});

/**
 * The Instructions tab: prose over the one store whose values are prose.
 *
 * **The store is what makes it a textarea** — the design rejected a
 * `presentation: "multiline"` field because `system-prompt-file` already says
 * it, and this is that rule at the control.
 */
describe("the instruction boxes", () => {
  const BOXES = ["instructions.userInstructions", "instructions.opsInstructions"] as const;

  it("renders a textarea for each prompt-file row, named by its declaration", () => {
    render(<DeclaredSettings tab="instructions" />);

    for (const key of BOXES) {
      const declaration = findSetting(key)!;
      expect(screen.getByRole("textbox", { name: declaration.label }).tagName).toBe("TEXTAREA");
    }
  });

  it("counts what is typed against the declared maximum", async () => {
    render(<DeclaredSettings tab="instructions" />);

    await userEvent.type(screen.getByRole("textbox", { name: "Your Instructions" }), "abc");

    expect(screen.getAllByText("3 / 50,000")).toHaveLength(1);
  });

  // P8 — the refusal is the value type's own, which is the text the agent is
  // shown for the same write.
  it("shows the value type's own refusal when the draft is too long", () => {
    render(<DeclaredSettings tab="instructions" />);
    const box = screen.getByRole("textbox", { name: "Your Instructions" });

    fireEvent.change(box, { target: { value: "x".repeat(50_001) } });

    expect(screen.getByText("System prompt is too long (max 50,000 characters)")).toBeInTheDocument();
  });

  /*
    The toggle beside them is an ordinary declared boolean, so it needs nothing
    of its own — but the tab has to actually render it, and above both boxes.
    Slice 3 put it last because its disclosure was a section note, which renders
    above its rows; the disclosure is a `rowNote` now and follows the row.
  */
  it("leads the tab with the built-in instructions toggle, above both boxes", () => {
    render(<DeclaredSettings tab="instructions" />);

    const declaration = findSetting("instructions.agentInstructionsEnabled")!;
    const toggle = screen.getByRole("switch", { name: declaration.label });
    for (const box of screen.getAllByRole("textbox")) {
      expect(Boolean(toggle.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING))
        .toBe(true);
    }
  });
});

/**
 * The Git tab: a name and an email are ONE setting, because they are written
 * together (inventory.md P9). The value kind carries the control, so this is a
 * table entry rather than a component.
 */
describe("the git identity", () => {
  const KEY = "git.identity" as SettingKey;

  function seed(identity: { name: string; email: string }) {
    useSettingsStore.getState().setSettingValue(KEY, identity);
  }

  it("shows the stored name and email in two boxes over one declaration", () => {
    seed({ name: "Ada", email: "ada@example.com" });
    const { container } = render(<DeclaredSettings tab="git" />);

    expect(screen.getByLabelText("Name")).toHaveValue("Ada");
    expect(screen.getByLabelText("Email")).toHaveValue("ada@example.com");
    // Two boxes over ONE declaration: the tab has no second row they could be.
    expect(GENERATED_SETTINGS.filter((d) => d.tab === "git").map((d) => d.key)).toEqual([KEY]);
    expect(container.querySelectorAll("input")).toHaveLength(2);
  });

  it("edits one half without discarding the other", () => {
    seed({ name: "Ada", email: "ada@example.com" });
    render(<DeclaredSettings tab="git" />);

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Grace" } });

    expect(useSettingsStore.getState().settingDrafts[KEY]?.value)
      .toEqual({ name: "Grace", email: "ada@example.com" });
    // Nothing is stored until the tab's Save commits it.
    expect(settingValue(KEY)).toEqual({ name: "Ada", email: "ada@example.com" });
  });

  it("shows the value type's own refusal for a half-filled identity", () => {
    seed({ name: "Ada", email: "ada@example.com" });
    render(<DeclaredSettings tab="git" />);

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "" } });

    expect(screen.getByText("Git email cannot be empty")).toBeInTheDocument();
  });
});

/**
 * The Network tab's one generated row, and the store shape that makes it one
 * (inventory.md P2): the declaration carries the method, the path and the body
 * field, so a setting the settings payload does not hold is a row like any
 * other.
 */
describe("a row stored behind a route of its own", () => {
  it("writes the declared method, path and body field", async () => {
    render(<DeclaredSettings tab="network" />);
    const declaration = findSetting("network.egressContained")!;
    const control = screen.getByRole("switch", { name: declaration.label });

    await userEvent.click(control);

    // The allowlist panel beneath this row reads itself when it mounts, so the
    // toggle's write is the first call that is not a bare read.
    const [url, init] = fetchMock.mock.calls.find(
      ([, options]) => (options as { method?: string } | undefined)?.method !== undefined,
    ) as [string, { method: string; body: string }];
    expect(url).toBe("/api/egress/settings");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ globalEnabled: false });
    expect(settingValue("network.egressContained")).toBe(false);
  });

  // The two own-route settings post DIFFERENT body shapes, which is the whole
  // reason the store carries a field name rather than a route sentence.
  it("posts each own-route setting under its own field name", async () => {
    render(<DeclaredSettings tab="advanced" />);

    await userEvent.click(screen.getByRole("button", { name: "Edge" }));

    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe("/api/updates/channel");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ channel: "edge" });
  });
});

/**
 * The Integrations tab (slices 5 and 6): two credential rows and two list
 * panels, all placed and headed by the catalogue.
 *
 * The two panels carry no `section`, so they share the tab's unheaded group —
 * the `null` below — and each renders its own declared label as its heading.
 */
describe("the Integrations tab's rows", () => {
  it("renders them in declaration order, under their declared sections", () => {
    const { container } = render(<DeclaredSettings tab="integrations" />);

    expect([...container.querySelectorAll("section")].map((s) => s.getAttribute("aria-label")))
      .toEqual(["Connected services", null, "Issue rules"]);
    expect(screen.getByTestId("settings-github")).toBeInTheDocument();
    expect(screen.getByTestId("settings-trackers")).toBeInTheDocument();
  });
});

/**
 * A panel is a component like any other (slice 6): the renderer places it where
 * its collection's declaration is, and a declaration a panel repeats per item
 * stays skipped.
 *
 * What makes this worth asserting beyond "every generated row has a control" is
 * that a panel's own writer is not the shared one, so nothing else here would
 * notice a collection that stopped being a row at all.
 */
describe("a collection panel", () => {
  it.each([
    ["network", "settings-egress-host-input"],
    ["keyboard", "settings-keybindings"],
    ["services", "services-panel"],
    ["roles", "roles-settings"],
  ] as const)("is placed on the %s tab by its declaration", (tab, testId) => {
    render(<DeclaredSettings tab={tab} />);
    expect(screen.getByTestId(testId)).toBeInTheDocument();
  });

  /*
    A collection is a value kind the browser codec cannot spell, so the record
    must not hold one: nothing would hydrate it, and the reader prefers the
    record to the named field. It is a ROW because it names a component —
    membership of the rows is wider than membership of the record (P11, P16).
  */
  it("is a row without being in the value record", () => {
    expect(GENERATED_SETTINGS.map((d) => d.key)).toContain("keyboard.keybindings");
    expect(recordHolds("keyboard.keybindings")).toBe(false);
  });
});

/**
 * The Services tab (slice 6b): the panel that five declarations name, then the
 * background-work pin.
 *
 * **That order is stated, not inherited.** `services.nonTurnModel` is a payload
 * setting in `global-settings.ts`, the registry's first source, so declaration
 * order alone puts it above the providers it draws from — which is the defect
 * the `order` on it corrects. Remove that one field and this test fails.
 */
describe("the Services tab's rows", () => {
  it("leads with the providers panel and follows with the background-work pin", () => {
    const { container } = render(<DeclaredSettings tab="services" />);

    const rendered = container.querySelector('[data-testid="background-work-section"]')!;
    const panel = container.querySelector('[data-testid="services-panel"]')!;
    expect(Boolean(panel.compareDocumentPosition(rendered) & Node.DOCUMENT_POSITION_FOLLOWING))
      .toBe(true);
  });

  /*
    Every declaration naming this panel is ADDRESSED — the credentials and the
    routing controls exist per (service, billing mode), the accounts per provider
    — and none belongs to a collection that would place the panel instead. So
    each names it and is deduplicated against the first, exactly as
    `mcp.oauthProvider` is against `mcp.servers`; one render per declaration would
    be five copies of one credential list.
  */
  it("renders one panel however many of its declarations name it", () => {
    const naming = GENERATED_SETTINGS.filter(
      (d) => d.tab === "services" && d.component === "services-panel",
    );
    expect(naming.length).toBeGreaterThan(1);
    expect(naming.every((d) => d.address !== undefined)).toBe(true);

    const { container } = render(<DeclaredSettings tab="services" />);
    expect(container.querySelectorAll('[data-testid="services-panel"]')).toHaveLength(1);
  });
});

/**
 * Project Settings (slice 7, req 10) — the second dialog, and the one place
 * where "a generated row" and "a value the record holds" come apart for every
 * row on a tab.
 *
 * All five declarations are addressed by REPOSITORY, so each names a component
 * and none of them is written by the shared writer: the record is keyed by
 * setting alone, and a repo-scoped value in it would be the previous
 * repository's the moment the dialog is opened for another one.
 */
describe("Project Settings' rows", () => {
  beforeEach(() => {
    // The secrets panel reads its stored names before it renders a row, and a
    // read it cannot make is an error state rather than an empty repository.
    fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ keys: [] }) });
    useUiStore.getState().setProjectSettingsRepoUrl("https://github.com/acme/app");
    useRepoStore.setState({
      repos: [{ url: "https://github.com/acme/app", colorIndex: 2, allowAgentMerge: false }],
    } as never);
  });

  afterEach(() => {
    useUiStore.getState().setProjectSettingsRepoUrl(null);
    useRepoStore.setState({ repos: [] } as never);
  });

  it("places the agent-merge row under its declared section", () => {
    render(<DeclaredSettings tab="project-deployments" />);
    const section = screen.getByRole("region", { name: "Agent permissions" });
    expect(within(section).getByTestId("allow-agent-merge-toggle")).toBeInTheDocument();
  });

  it("places the Docker socket row in the same section, after the agent-merge row", () => {
    render(<DeclaredSettings tab="project-deployments" />);
    const section = screen.getByRole("region", { name: "Agent permissions" });
    const merge = within(section).getByTestId("allow-agent-merge-toggle");
    const socket = within(section).getByTestId("allow-docker-socket-toggle");
    expect(merge.compareDocumentPosition(socket) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("places the colour picker on the Appearance tab", () => {
    render(<DeclaredSettings tab="project-appearance" />);
    expect(screen.getByTestId("repo-color-picker")).toBeInTheDocument();
  });

  it("places the secrets panel on the Secrets tab", async () => {
    render(<DeclaredSettings tab="project-secrets" />);
    expect(await screen.findByTestId("secrets-tab")).toBeInTheDocument();
  });

  /*
    The tab's one row is the collection. Its two item fields name no component,
    because the collection is what places the panel and the renderer skips an
    addressed declaration that names none (P11) — naming one on an item field
    would claim a second row for a panel that renders once.
  */
  it("renders a row for the collection and none for its item fields", async () => {
    render(<DeclaredSettings tab="project-secrets" />);
    await screen.findByTestId("secrets-tab");

    const rows = GENERATED_SETTINGS.filter((d) => d.tab === "project-secrets").map((d) => d.key);
    expect(rows).toEqual(["project.secrets"]);
    expect(document.querySelectorAll('[data-testid="secrets-tab"]')).toHaveLength(1);
  });
});

/**
 * The Roles tab (slice 6b): one component for two collections, because the roles
 * list and the reviewer's metadata open the same editor through the same write.
 */
describe("the Roles tab's rows", () => {
  it("renders the roles list and the reviewer slots from one registered component", () => {
    const naming = GENERATED_SETTINGS.filter((d) => d.tab === "roles" && d.component === "roles");
    expect(naming.length).toBeGreaterThan(1);

    const { container } = render(<DeclaredSettings tab="roles" />);
    expect(container.querySelectorAll('[data-testid="roles-settings"]')).toHaveLength(1);
    expect(screen.getByTestId("reviewer-tab")).toBeInTheDocument();
  });
});
