/*
 * Rewrites hostile message HTML before it goes into MessageFrame's sandboxed iframe. This is
 * defence in depth: the sandbox and the CSP below already stop scripts, forms and network fetches.
 * The rewrite also stops what they do not (a meta refresh navigating the frame, a <base> that
 * redirects relative links) and keeps the "blocked" count honest.
 *
 * The work happens in a DOMParser document, which is inert: no script runs and nothing loads while
 * it is read and rewritten. Nothing from it is ever put into the panel's own DOM; only the
 * serialised string reaches the iframe's srcdoc.
 */

/**
 * The iframe's sandbox. Every restriction stays on except these two:
 * - allow-popups: a link can open a new tab. With no scripts in the frame, a popup can only come
 *   from a real click on a link.
 * - allow-popups-to-escape-sandbox: that tab is a normal page, not a sandboxed one, so the site
 *   the link points to works. Each link also gets rel="noopener noreferrer", so the new tab has no
 *   handle on the frame.
 * Never add allow-scripts or allow-same-origin: together they would let the message run code with
 * the panel's origin and reach the API. Never add allow-forms, allow-top-navigation (or its
 * variants), allow-modals or allow-downloads either. A test fails if the first two ever appear.
 */
export const FRAME_SANDBOX = "allow-popups allow-popups-to-escape-sandbox";

/** First thing in the frame's head. Nothing may be fetched; images only from data: and cid:. */
export const FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data: cid:; form-action 'none'; base-uri 'none'";

/** Elements removed with their content: active content, remote stylesheets, and anything that could override our head. */
const DROP = "script, noscript, iframe, frame, frameset, object, embed, applet, portal, base, meta, link";

/**
 * Link schemes the owner may follow. Everything else loses its href: relative links and #fragments
 * too, because a srcdoc document resolves them against the panel's own address, so a click would
 * load the panel inside the frame.
 */
const ALLOWED_LINK = /^(https?:|mailto:)/i;
/** Resources that may stay: inline data and parts of the message itself. */
const LOCAL_RESOURCE = /^(data:|cid:)/i;
/** url(...) in CSS, quoted or not. */
const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
/** @import pulls in a remote stylesheet. */
const CSS_IMPORT = /@import\s+[^;]+;?/gi;

/**
 * How remote images are treated. Only "block" exists today. A per-message "show images" action
 * would add "allow" here: keep remote image addresses, and widen img-src in the frame's CSP for
 * that one message. It must stay an explicit action by the owner, never a default.
 */
export type RemoteImagePolicy = "block";

export interface PreparedHtml {
  /** The whole document for `srcdoc`. */
  doc: string;
  /** Remote resources removed: images, media, SVG references, backgrounds, CSS urls and imports. */
  blocked: number;
}

/** Removes whitespace and control characters that browsers ignore inside a URL scheme ("java\tscript:"). */
const cleanUrl = (value: string) => value.replace(/[\u0000-\u0020\u007f]+/g, "");

const isLocal = (value: string) => LOCAL_RESOURCE.test(cleanUrl(value));

const FRAME_STYLE = [
  "html{color-scheme:light}",
  "body{margin:16px;font:14px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#16181d;background:#fff;overflow-wrap:anywhere}",
  "img{max-width:100%;height:auto}",
  "table{max-width:100%}",
  "pre{white-space:pre-wrap}",
].join("");

/** Replaces every non-local url(...) with `none` and drops @import. Returns the CSS and how many it removed. */
function cleanCss(css: string): { css: string; removed: number } {
  let removed = 0;
  const withoutImports = css.replace(CSS_IMPORT, () => {
    removed += 1;
    return "";
  });
  const result = withoutImports.replace(CSS_URL, (match, _quote: string, url: string) => {
    if (isLocal(url)) return match;
    removed += 1;
    return "none";
  });
  return { css: result, removed };
}

/** Removes `attribute` from `element` when it points somewhere remote. True when something was removed. */
function stripRemote(element: Element, attribute: string): boolean {
  const value = element.getAttribute(attribute);
  if (value === null) return false;
  if (value.trim() === "" || isLocal(value)) return false;
  element.removeAttribute(attribute);
  return true;
}

/** HTML links and SVG links (which may use xlink:href). Each allowed one opens in a new tab. */
function cleanLinks(parsed: Document) {
  parsed.querySelectorAll("a, area").forEach((link) => {
    let kept = false;
    for (const attribute of ["href", "xlink:href"]) {
      const value = link.getAttribute(attribute);
      if (value === null) continue;
      if (ALLOWED_LINK.test(cleanUrl(value))) kept = true;
      else link.removeAttribute(attribute);
    }
    if (kept) {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
    } else {
      link.removeAttribute("target");
    }
  });
}

/**
 * Forms are unwrapped: their text and controls stay readable, but there is no form to submit (the
 * CSP's form-action 'none' and the sandbox stop submission too).
 */
function cleanForms(parsed: Document) {
  parsed.querySelectorAll("form").forEach((form) => form.replaceWith(...form.childNodes));
  parsed.querySelectorAll("[formaction]").forEach((control) => control.removeAttribute("formaction"));
}

/** Event handler attributes (onclick, onerror, ...). The sandbox already stops scripts; this keeps the markup clean. */
function cleanHandlers(parsed: Document) {
  parsed.querySelectorAll("*").forEach((element) => {
    for (const { name } of [...element.attributes]) {
      if (name.toLowerCase().startsWith("on")) element.removeAttribute(name);
    }
  });
}

/** Removes every remote resource the message refers to and counts them. */
function blockRemote(parsed: Document): number {
  let blocked = 0;
  const count = (removed: boolean) => {
    if (removed) blocked += 1;
  };

  parsed.querySelectorAll("img").forEach((image) => {
    const remote = stripRemote(image, "src");
    if (remote) image.setAttribute("alt", image.getAttribute("alt") || "[image blocked]");
    count(remote || stripRemote(image, "srcset"));
    image.removeAttribute("srcset");
  });
  // <picture> sources and media <source>/<track> only ever point somewhere: drop them.
  parsed.querySelectorAll("source, track").forEach((source) => {
    const src = source.getAttribute("src") ?? source.getAttribute("srcset") ?? "";
    count(src.trim() !== "" && !isLocal(src));
    source.remove();
  });
  parsed.querySelectorAll("video, audio").forEach((media) => {
    count(stripRemote(media, "src"));
    count(stripRemote(media, "poster"));
  });
  parsed.querySelectorAll("image, use, feImage").forEach((svg) => {
    for (const attribute of ["href", "xlink:href"]) {
      const value = svg.getAttribute(attribute);
      if (value !== null && !value.trim().startsWith("#")) count(stripRemote(svg, attribute));
    }
  });
  parsed.querySelectorAll("[background]").forEach((element) => count(stripRemote(element, "background")));
  parsed.querySelectorAll("[style]").forEach((element) => {
    const { css, removed } = cleanCss(element.getAttribute("style") ?? "");
    if (removed) element.setAttribute("style", css);
    blocked += removed;
  });
  parsed.querySelectorAll("style").forEach((style) => {
    const { css, removed } = cleanCss(style.textContent ?? "");
    if (removed) style.textContent = css;
    blocked += removed;
  });
  return blocked;
}

/** Builds the srcdoc for a message or template body. */
export function prepareHtml(html: string, _remoteImages: RemoteImagePolicy = "block"): PreparedHtml {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed.querySelectorAll(DROP).forEach((element) => element.remove());
  cleanHandlers(parsed);
  cleanLinks(parsed);
  cleanForms(parsed);
  const blocked = blockRemote(parsed);

  const headStyles = [...(parsed.head?.querySelectorAll("style") ?? [])].map((style) => style.outerHTML).join("");
  // The CSP comes first, before anything the browser might act on. A srcdoc is already a string, so no charset is needed.
  const head =
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">` +
    `<meta name="referrer" content="no-referrer">` +
    `<style>${FRAME_STYLE}</style>` +
    headStyles;
  // A <frameset> document has no <body> once the frameset is removed.
  const body = parsed.body?.innerHTML ?? "";
  return { doc: `<!doctype html><html><head>${head}</head><body>${body}</body></html>`, blocked };
}
