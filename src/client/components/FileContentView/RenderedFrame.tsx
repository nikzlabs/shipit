// Keep the iframe origin opaque: never add `allow-same-origin` to its sandbox.

import type { Ref } from "react";
import { AGENT_INTERFACE_SDK_SCRIPT } from "../../../server/shared/agent-interface-sdk/bootstrap.js";

export function svgToMarkup(content: string): string {
  if (!content.startsWith("data:")) return content;
  const comma = content.indexOf(",");
  if (comma < 0) return content;
  const meta = content.slice("data:".length, comma);
  const data = content.slice(comma + 1);
  try {
    if (!/;base64/i.test(meta)) return decodeURIComponent(data);
    return new TextDecoder().decode(Uint8Array.from(atob(data), (char) => char.charCodeAt(0)));
  } catch {
    return content;
  }
}

const CSP_CONTENT = "connect-src 'none'; form-action 'none'";
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${CSP_CONTENT}">`;

// Tells a document from a fragment by how the text starts; it is not a place to insert at.
const STARTS_DOCUMENT =
  /^\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*|<\?[^>]*>\s*)*<(?:!doctype|html|head|body)[\s/>]/i;

/**
 * Never search the page's text for a place to insert at: it can quote a head tag in a script.
 * In front of a document our head stays open, so the parser goes on inside it: it ignores the
 * page's own doctype and `<head>` tag, and closes the head where the page does. A fragment gets
 * a body, because its scripts can expect one.
 */
function withHead(content: string, additions: string): string {
  const html = content.replace(/^\uFEFF/, "");
  if (!STARTS_DOCUMENT.test(html)) {
    return `<!doctype html><html><head>${additions}</head><body>${html}</body></html>`;
  }
  let openTag = "<head>";
  if (/<head\s/i.test(html)) {
    const head = new DOMParser().parseFromString(html, "text/html").head.cloneNode(false) as Element;
    openTag = head.outerHTML.slice(0, -"</head>".length);
  }
  return `<!doctype html><html>${openTag}${additions}${html}`;
}

// JSON escaping alone does not stop an HTML parser from closing the script tag.
function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

function scrollToFragmentScript(fragment: string): string {
  return `<script>(function(){var id=${jsonForScript(fragment)};`
    + `function go(){var el=document.getElementById(id);if(el)el.scrollIntoView();}`
    + `if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",go);else go();})()</script>`;
}

const HEIGHT_REPORT_SCRIPT =
  "<script>(function(){var s='shipit-preview';var last=-1;"
  // `scrollHeight` includes the assigned viewport and prevents shrinking.
  + "function measure(){var b=document.body;if(!b)return document.documentElement.scrollHeight;"
  + "var cs=getComputedStyle(b);"
  + "return b.getBoundingClientRect().height+(parseFloat(cs.marginTop)||0)+(parseFloat(cs.marginBottom)||0);}"
  + "function post(){var h=Math.ceil(measure());if(h===last)return;last=h;"
  + "parent.postMessage({source:s,type:'content_height',height:h},'*');}"
  + "if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',post);else post();"
  + "window.addEventListener('load',post);"
  + "if(window.ResizeObserver){var ro=new ResizeObserver(post);ro.observe(document.documentElement);"
  + "if(document.body)ro.observe(document.body);"
  + "else document.addEventListener('DOMContentLoaded',function(){ro.observe(document.body);});}"
  + "})()</script>";

/**
 * Report clicks on ShipIt-scheme links to the embedder, because the sandboxed frame cannot
 * follow them (docs/258-agent-authored-links req 14).
 * `preventDefault` covers the auxiliary buttons too: a middle-click would reach the OS
 * protocol handler. The capture phase survives a page's `stopPropagation`, `composedPath()`
 * finds anchors in open shadow roots, and hrefs are trimmed as the URL parser does.
 */
export const LINK_CLICK_SCRIPT =
  "<script>(function(){var s='shipit-preview';"
  + "function anchor(e){var p=e.composedPath?e.composedPath():null,i,n;"
  + "if(p){for(i=0;i<p.length;i++){n=p[i];"
  + "if(n&&n.nodeType===1&&String(n.tagName).toLowerCase()==='a')return n;}return null;}"
  + "n=e.target;while(n&&n.nodeType===1&&String(n.tagName).toLowerCase()!=='a')n=n.parentNode;"
  + "return n&&n.nodeType===1?n:null;}"
  + "function on(e){var el=anchor(e);if(!el)return;"
  + "var href=(el.getAttribute('href')||'').trim();"
  + "if(!/^shipit-(preview|present):/i.test(href))return;"
  + "e.preventDefault();"
  + "if(e.type==='click'&&!e.button)parent.postMessage({source:s,type:'link_click',href:href},'*');}"
  + "document.addEventListener('click',on,true);"
  + "document.addEventListener('auxclick',on,true);})()</script>";

export function RenderedFrame({
  kind,
  content,
  enableAgentInterface = false,
  reportHeight = false,
  shipitLinks = false,
  frameRef,
  scrollTo,
}: {
  kind: "html" | "svg";
  content: string;
  enableAgentInterface?: boolean;
  reportHeight?: boolean;
  /**
   * Report clicks on `shipit-preview://` / `shipit-present:` links out to the
   * embedder (req 14). Off by default and on only for a **presented** artifact:
   * a repo file rendered in the file-preview dialog is content ShipIt did not
   * author, and a pointer click can start a Compose service (req 12).
   * Forms work under the same condition.
   */
  shipitLinks?: boolean;
  frameRef?: Ref<HTMLIFrameElement>;
  scrollTo?: string;
}) {
  let srcDoc: string;
  if (kind === "svg") {
    const markup = svgToMarkup(content);
    const bodyStyle = reportHeight
      ? "margin:0;padding:8px;background:white"
      : "margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:white";
    const svgFit = reportHeight
      ? "<style>svg{max-width:100%;height:auto;display:block;margin:0 auto}</style>"
      : "";
    srcDoc = `<!doctype html><html><head>${CSP_META}${svgFit}${reportHeight ? HEIGHT_REPORT_SCRIPT : ""}</head><body style="${bodyStyle}">${markup}</body></html>`;
  } else {
    srcDoc = withHead(content, [
      CSP_META,
      scrollTo ? scrollToFragmentScript(scrollTo) : "",
      reportHeight ? HEIGHT_REPORT_SCRIPT : "",
      shipitLinks ? LINK_CLICK_SCRIPT : "",
      enableAgentInterface ? AGENT_INTERFACE_SDK_SCRIPT : "",
    ].join(""));
  }

  return (
    <iframe
      title="Rendered content"
      ref={frameRef}
      // Without `allow-forms` the page gets no submit event. The CSP still blocks the sending.
      sandbox={shipitLinks ? "allow-scripts allow-forms" : "allow-scripts"}
      srcDoc={srcDoc}
      className="w-full h-full border-0"
    />
  );
}
