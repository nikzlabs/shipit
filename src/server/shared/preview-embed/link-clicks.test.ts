// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://11111111-1111-1111-1111-111111111111--3000.localhost:8080/app" }

/**
 * A click on a `shipit-preview://` link in a previewed service page is reported
 * to ShipIt (docs/258-agent-authored-links req 16). The page only reports the
 * href; ShipIt checks and opens it.
 *
 * `parent` is stubbed by an injected script, because a script jsdom executes
 * does not share this module's global object. The resolver is installed once:
 * its listeners sit on `document`, which every test shares.
 */

import { describe, expect, it, beforeAll, beforeEach } from "vitest";
import { EMBED_RESOLVER_SOURCE } from "./bootstrap.js";

function run(js: string): void {
  const script = document.createElement("script");
  script.textContent = js;
  document.head.appendChild(script);
}

function posted(): unknown[] {
  run(`document.getElementById("state").textContent = JSON.stringify(window.__posted)`);
  return JSON.parse(document.getElementById("state")?.textContent ?? "[]") as unknown[];
}

function addLink(href: string): HTMLAnchorElement {
  const link = document.createElement("a");
  link.setAttribute("href", href);
  link.textContent = "open";
  document.body.appendChild(link);
  return link;
}

function click(target: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, button: 0, ...init });
  target.dispatchEvent(event);
  return event;
}

const reported = (href: string) => ({ source: "shipit-preview", type: "link_click", href });

describe("link clicks in a previewed page", () => {
  beforeAll(() => {
    run(`
      window.__posted = [];
      Object.defineProperty(window, "parent", {
        configurable: true,
        value: { postMessage: function (message) { window.__posted.push(message); } },
      });
    `);
    const script = document.createElement("script");
    script.setAttribute("data-shipit-services", JSON.stringify({ game: 5173 }));
    script.textContent = EMBED_RESOLVER_SOURCE;
    document.head.appendChild(script);
  });

  beforeEach(() => {
    document.body.replaceChildren();
    const state = document.createElement("pre");
    state.id = "state";
    document.body.appendChild(state);
    run("window.__posted = []");
  });

  it("reports a primary click on a preview link and keeps the browser from following it", () => {
    const link = addLink("shipit-preview://game/dev/gallery.html?show=models");

    const event = click(link);

    expect(event.defaultPrevented).toBe(true);
    expect(posted()).toEqual([reported("shipit-preview://game/dev/gallery.html?show=models")]);
  });

  it("trims whitespace the browser's URL parser would strip", () => {
    const link = addLink("  shipit-preview://game/  ");

    click(link);

    expect(posted()).toEqual([reported("shipit-preview://game/")]);
  });

  it("finds the link from a click on an element inside it", () => {
    const link = addLink("shipit-preview://game/");
    const inner = document.createElement("span");
    link.appendChild(inner);

    click(inner);

    expect(posted()).toEqual([reported("shipit-preview://game/")]);
  });

  it("finds a link inside an open shadow root", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const link = document.createElement("a");
    link.setAttribute("href", "shipit-preview://game/");
    host.attachShadow({ mode: "open" }).appendChild(link);

    click(link);

    expect(posted()).toEqual([reported("shipit-preview://game/")]);
  });

  it("still sees a click the page stops from propagating", () => {
    const link = addLink("shipit-preview://game/");
    link.addEventListener("click", (event) => event.stopPropagation());

    click(link);

    expect(posted()).toEqual([reported("shipit-preview://game/")]);
  });

  // A middle-click on a custom scheme is what hands it to the OS handler.
  it("swallows a middle click without reporting it", () => {
    const link = addLink("shipit-preview://game/");
    const event = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });

    link.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(posted()).toEqual([]);
  });

  it("leaves an ordinary link to the page", () => {
    const link = addLink("#section");

    const event = click(link);

    expect(event.defaultPrevented).toBe(false);
    expect(posted()).toEqual([]);
  });
});
