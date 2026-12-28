import type { ComponentProps } from "react";
import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup, screen } from "@testing-library/react";
import { AGENT_INTERFACE_SDK_SCRIPT } from "../../../server/shared/agent-interface-sdk/bootstrap.js";
import { LINK_CLICK_SCRIPT, RenderedFrame, svgToMarkup } from "./RenderedFrame.js";

afterEach(cleanup);

function srcDoc(props: Partial<ComponentProps<typeof RenderedFrame>> = {}): string {
  cleanup();
  render(
    <RenderedFrame
      kind="html"
      content="<html><head></head><body><h1 id='a'>A</h1></body></html>"
      {...props}
    />,
  );
  return screen.getByTitle("Rendered content").getAttribute("srcdoc") ?? "";
}

describe("RenderedFrame — what it adds to a page", () => {
  const ADDED = [
    "content_height", "link_click", "scrollIntoView", "Content-Security-Policy",
    AGENT_INTERFACE_SDK_SCRIPT.replace(/<\/?script[^>]*>/g, ""),
  ];
  const pages = {
    "a normal page": "<!doctype html><html lang='nl'><head><title>T</title></head><body class='c'><p>x</p></body></html>",
    "no head tag": "<!doctype html><title>T</title><p>x</p>",
    "<head> quoted in a script": "<title>T</title><p>x</p><script>const page = '<html><head></head>';</script>",
    "<head> quoted in a comment": "<!-- no <head> here --><html><title>T</title><p>x</p></html>",
    "a page that starts with <header>": "<header>Hi</header><p>x</p>",
    "noscript in the head": "<head><noscript><style>p{color:red}</style></noscript><title>T</title></head><body><p>x</p></body>",
    "a > inside an attribute": "<html data-a='a>b'><head data-b='<head>'><title>T</title></head><p>x</p></html>",
  };

  it.each(Object.entries(pages))("lands in the head and leaves the page's own text alone: %s", (_name, content) => {
    render(<RenderedFrame kind="html" content={content} enableAgentInterface reportHeight shipitLinks scrollTo="x" />);
    const srcdoc = screen.getByTitle("Rendered content").getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain(content);
    const doc = new DOMParser().parseFromString(srcdoc, "text/html");
    for (const added of ADDED) {
      expect(doc.head.innerHTML, added).toContain(added);
      expect(doc.body.innerHTML, added).not.toContain(added);
    }
    if (content.includes("<title>")) expect(doc.title).toBe("T");
    expect(doc.body.querySelector("p")?.textContent).toBe("x");
  });

  function parsed(content: string): Document {
    render(<RenderedFrame kind="html" content={content} />);
    return new DOMParser().parseFromString(
      screen.getByTitle("Rendered content").getAttribute("srcdoc") ?? "", "text/html",
    );
  }

  it("leaves the head of a document whole, after a byte order mark and around noscript", () => {
    const doc = parsed(`\uFEFF${pages["noscript in the head"]}`);
    expect(doc.head.querySelector("noscript + title")).not.toBeNull();
    expect(doc.body.innerHTML).toBe("<p>x</p>");
  });

  it("parses a document that omits its html and head tags as the browser does", () => {
    const doc = parsed("<!doctype html><title>T</title><template id='t'></template><header>Hi</header>");
    expect(doc.head.querySelector("template")).not.toBeNull();
    expect(doc.body.innerHTML).toBe("<header>Hi</header>");
  });

  it("gives a fragment a body before its first script runs", () => {
    const doc = parsed("<script>document.body.append('hi')</script>");
    expect(doc.body.querySelector("script")?.textContent).toContain("append");
  });

  it("keeps the page's own html, head and body attributes", () => {
    render(<RenderedFrame kind="html" content="<html lang='nl'><head data-theme='da&quot;rk'></head><body class='c'></body></html>" />);
    const srcdoc = screen.getByTitle("Rendered content").getAttribute("srcdoc") ?? "";
    const doc = new DOMParser().parseFromString(srcdoc, "text/html");
    expect(doc.documentElement.lang).toBe("nl");
    expect(doc.head.dataset.theme).toBe('da"rk');
    expect(doc.body.className).toBe("c");
  });
});

describe("svgToMarkup", () => {
  it("reads a base64 SVG as UTF-8", () => {
    const svg = "<svg><text>café 日本</text></svg>";
    const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(svg)));
    expect(svgToMarkup(`data:image/svg+xml;base64,${base64}`)).toBe(svg);
  });
});

describe("RenderedFrame — fragment scrolling", () => {
  it("injects nothing when no fragment was addressed", () => {
    expect(srcDoc()).not.toContain("scrollIntoView");
  });

  it("scrolls to the addressed element, deferred to DOMContentLoaded", () => {
    const html = srcDoc({ scrollTo: "req-7" });
    expect(html).toContain('"req-7"');
    expect(html).toContain("scrollIntoView");
    expect(html).toContain("DOMContentLoaded");
  });

  it("remounts for a different fragment, and not for the same one", () => {
    expect(srcDoc({ scrollTo: "req-7" })).not.toBe(srcDoc({ scrollTo: "req-9" }));
    expect(srcDoc({ scrollTo: "req-7" })).toBe(srcDoc({ scrollTo: "req-7" }));
  });

  it("keeps the CSP meta and lands the script inside <head>", () => {
    const html = srcDoc({ scrollTo: "req-7" });
    expect(html).toContain("Content-Security-Policy");
    expect(html.indexOf("scrollIntoView")).toBeLessThan(html.indexOf("</head>"));
  });

  describe("a fragment cannot break out of the script", () => {
    it("escapes a closing script tag", () => {
      const html = srcDoc({ scrollTo: "x</script><img src=x onerror=alert(1)>" });
      expect(html).not.toContain("</script><img");
      expect(html).toContain("\\u003c/script\\u003e");
    });

    it("escapes quotes and backslashes", () => {
      const html = srcDoc({ scrollTo: 'a"b\\c' });
      expect(html).toContain('\\"');
      expect(html).toContain("\\\\");
      expect(html.match(/<\/script>/g)?.length).toBe(1);
    });

    it("escapes an HTML entity that would decode inside the script", () => {
      const html = srcDoc({ scrollTo: "a&lt;b" });
      expect(html).toContain("\\u0026");
      expect(html).not.toContain("a&lt;b");
    });
  });

  it("ignores a fragment for SVG — there is no place inside one to address", () => {
    render(<RenderedFrame kind="svg" content="<svg/>" scrollTo="x" />);
    expect(screen.getByTitle("Rendered content").getAttribute("srcdoc"))
      .not.toContain("scrollIntoView");
  });

  describe("ShipIt pointers inside an artifact (req 14)", () => {
    it("is off by default — a repo file rendered in the dialog is not agent-authored", () => {
      expect(srcDoc({ shipitLinks: false })).not.toContain("link_click");
    });

    it("injects the interceptor inside <head> when the surface opts in", () => {
      const html = srcDoc({ shipitLinks: true });
      expect(html).toContain("link_click");
      expect(html.indexOf("link_click")).toBeLessThan(html.indexOf("</head>"));
      expect(html).toContain("Content-Security-Policy");
    });

    it("leaves SVG alone — only HTML and markdown artifacts carry pointers", () => {
      expect(srcDoc({ shipitLinks: true, kind: "svg" })).not.toContain("link_click");
    });
  });

  /**
   * The interceptor runs inside a sandboxed frame jsdom never executes, so the
   * script is evaluated here against a real DOM. A string assertion could not
   * fail on a broken anchor walk or a scheme pattern that matches nothing.
   */
  describe("the injected interceptor, executed", () => {
    /**
     * A fresh document per case: the script installs document-level listeners,
     * and a shared one would let an earlier case's listener answer for a later
     * one's — which is how a repeat-count assertion stops meaning anything.
     */
    function mount(body: string) {
      const doc = document.implementation.createHTMLDocument("artifact");
      doc.body.innerHTML = body;
      const posted: unknown[] = [];
      const targets: unknown[] = [];
      const js = LINK_CLICK_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");
      // eslint-disable-next-line @typescript-eslint/no-implied-eval -- runs the very script shipped into the frame, against a document this test owns
      const run = new Function("document", "parent", js) as (d: Document, p: unknown) => void;
      run(doc, {
        postMessage: (msg: unknown, target: unknown) => {
          posted.push(msg);
          targets.push(target);
        },
      });
      const fire = (type: "click" | "auxclick", button = 0) => {
        const target = doc.querySelector("[data-hit]") ?? doc.querySelector("a");
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
        target?.dispatchEvent(event);
        return event;
      };
      return { doc, posted, targets, fire };
    }

    it("reports a preview pointer and stops the frame navigating to a scheme it cannot load", () => {
      const { posted, targets, fire } = mount('<a href="shipit-preview://web/runs/1?focus=7#s">go</a>');
      const event = fire("click");
      expect(posted).toEqual([
        { source: "shipit-preview", type: "link_click", href: "shipit-preview://web/runs/1?focus=7#s" },
      ]);
      // The href is the artifact's own text, and `parent` reaches only the
      // embedder — matching the height report beside it.
      expect(targets).toEqual(["*"]);
      expect(event.defaultPrevented).toBe(true);
    });

    it("trims an href the way the HTML URL parser does", () => {
      // The browser resolves ` shipit-preview://web/x ` — so an untrimmed match
      // leaves the pointer dead, and an untrimmed forward addresses "/x ".
      const { posted, fire } = mount('<a href=" shipit-preview://web/x ">go</a>');
      const event = fire("click");
      expect(posted).toEqual([
        { source: "shipit-preview", type: "link_click", href: "shipit-preview://web/x" },
      ]);
      expect(event.defaultPrevented).toBe(true);
    });

    it("finds an anchor inside an open shadow root, where the target is the host", () => {
      const { doc, posted } = mount("<my-card></my-card>");
      const host = doc.querySelector("my-card")!;
      host.attachShadow({ mode: "open" }).innerHTML =
        '<a href="shipit-preview://web/x"><span>go</span></a>';
      const inner = host.shadowRoot!.querySelector("span")!;
      inner.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }));
      expect(posted).toHaveLength(1);
    });

    it("reports a click on an element nested inside the anchor", () => {
      const { posted, fire } = mount(
        '<a href="shipit-present:/persist/r.html#req-7"><span data-hit>REQ-7</span></a>',
      );
      fire("click");
      expect(posted).toHaveLength(1);
    });

    it("leaves the artifact's own links completely alone", () => {
      for (const href of ["https://example.com", "#section", "/local/path"]) {
        const { posted, fire } = mount(`<a href="${href}">x</a>`);
        const event = fire("click");
        expect(posted, href).toEqual([]);
        expect(event.defaultPrevented, href).toBe(false);
      }
    });

    it("blocks a middle-click without opening it — a custom scheme must not reach the OS handler", () => {
      const { posted, fire } = mount('<a href="shipit-preview://web/x">go</a>');
      const event = fire("auxclick", 1);
      expect(event.defaultPrevented).toBe(true);
      expect(posted).toEqual([]);
    });

    it("survives a page that stops propagation on its own links", () => {
      const { doc, posted, fire } = mount('<a href="shipit-preview://web/x">go</a>');
      doc.querySelector("a")?.addEventListener("click", (e) => e.stopPropagation());
      fire("click");
      expect(posted).toHaveLength(1);
    });
  });

  describe("height reporting", () => {
    const content = "<p>hi</p>";

    it("is off by default — the tab and the dialog size the frame themselves", () => {
      expect(srcDoc({ kind: "html", content })).not.toContain("content_height");
      expect(srcDoc({ kind: "svg", content })).not.toContain("content_height");
    });

    it("measures the BODY box, never documentElement.scrollHeight", () => {
      const html = srcDoc({ kind: "html", content, reportHeight: true });
      const js = /<script>((?:(?!<\/script>).)*content_height(?:(?!<\/script>).)*)<\/script>/.exec(html)![1];
      const doc = document.implementation.createHTMLDocument("artifact");
      Object.defineProperty(doc.documentElement, "scrollHeight", { value: 900 });
      doc.body.getBoundingClientRect = () => new DOMRect(0, 0, 0, 120.4);
      const margins = () => ({ marginTop: "8px", marginBottom: "8px" });
      const posted: unknown[] = [];
      // eslint-disable-next-line @typescript-eslint/no-implied-eval -- runs the very script shipped into the frame, against a document this test owns
      const run = new Function("document", "parent", "window", "getComputedStyle", js) as (...args: unknown[]) => void;
      run(doc, { postMessage: (message: unknown) => posted.push(message) }, new EventTarget(), margins);
      expect(posted).toEqual([{ source: "shipit-preview", type: "content_height", height: 137 }]);
    });

    it("drops the viewport-height SVG host, which would echo the frame back", () => {
      expect(srcDoc({ kind: "svg", content, reportHeight: true })).not.toContain("100vh");
      expect(srcDoc({ kind: "svg", content })).toContain("100vh");
    });
  });
});
