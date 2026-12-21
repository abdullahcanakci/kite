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
 * How remote images are treated. "block" removes them. "show" (only after the owner asked, for one
 * message, or for a sender they chose) puts in the images the panel fetched through Kite's proxy,
 * as data: URLs. The frame's CSP and sandbox stay the same either way: nothing in the frame ever
 * fetches anything.
 */
export type RemoteImagePolicy = "block" | "show";

/**
 * Images the panel fetched itself, by key: "cid:<Content-ID>" (see `cidKey`) or a remote URL's
 * href (see `remoteImageUrl`). A data: URL; null when it failed; absent when not (yet) loaded.
 */
export type ResolvedImages = ReadonlyMap<string, string | null>;

export interface PrepareOptions {
  remoteImages?: RemoteImagePolicy;
  /**
   * Without it, cid: references are left as they are (the frame cannot load them) and remote
   * images are blocked: the rewrite as it was before images could be shown.
   */
  images?: ResolvedImages;
}

export interface PreparedHtml {
  /** The whole document for `srcdoc`. */
  doc: string;
  /** Remote resources removed: images, media, SVG references, backgrounds, CSS urls and imports. */
  blocked: number;
}

/** Removes whitespace and control characters that browsers ignore inside a URL scheme ("java\tscript:"). */
const cleanUrl = (value: string) => value.replace(/[\u0000-\u0020\u007f]+/g, "");

const isLocal = (value: string) => LOCAL_RESOURCE.test(cleanUrl(value));

const CONTROL = /[\u0000-\u001f\u007f]/;
export const MAX_CID_LENGTH = 500;

/**
 * The lookup key of a cid: reference ("cid:" and the Content-ID, percent-decoded as RFC 2392 says,
 * without angle brackets), or null when it is not one or not a usable one. The Content-ID is only
 * ever used as this key and, URL-encoded, in the API path; it never goes into the frame.
 */
export function cidKey(value: string): string | null {
  const trimmed = value.trim();
  if (!/^cid:/i.test(trimmed)) return null;
  let id = trimmed.slice(4);
  try {
    id = decodeURIComponent(id);
  } catch {
    // Not valid percent-encoding: use it as written.
  }
  id = id.trim().replace(/^<(.*)>$/, "$1");
  if (!id || id.length > MAX_CID_LENGTH || CONTROL.test(id)) return null;
  return `cid:${id}`;
}

/**
 * The absolute http(s) URL an image reference loads, as `URL.href`, or null. The Worker has the
 * same rule (src/lib/images.ts) and accepts only URLs it finds this way in the stored message;
 * test/fixtures/image-urls.json keeps the two in step. Relative and protocol-relative references
 * are never loaded: in a srcdoc they would resolve against the panel's own address.
 */
export function remoteImageUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The URLs of a srcset value, in order (HTML's srcset parsing, without the descriptors). Same as the Worker's. */
export function srcsetUrls(value: string): string[] {
  const urls: string[] = [];
  let position = 0;
  const isSpace = (char: string | undefined) => char !== undefined && /[\t\n\f\r ]/.test(char);
  while (position < value.length) {
    while (position < value.length && (isSpace(value[position]) || value[position] === ",")) position += 1;
    if (position >= value.length) break;
    let end = position;
    while (end < value.length && !isSpace(value[end])) end += 1;
    let url = value.slice(position, end);
    position = end;
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      let depth = 0;
      while (position < value.length) {
        const char = value[position]!;
        if (char === "(") depth += 1;
        else if (char === ")") depth = Math.max(0, depth - 1);
        else if (char === "," && depth === 0) break;
        position += 1;
      }
    }
    if (url) urls.push(url);
  }
  return urls;
}

/** What an image reference points at, if the panel can load it: a part of the message or a remote URL. */
type ImageRef = { kind: "cid"; key: string } | { kind: "remote"; key: string };

function imageRef(value: string): ImageRef | null {
  const cid = cidKey(value);
  if (cid) return { kind: "cid", key: cid };
  const remote = remoteImageUrl(value);
  return remote ? { kind: "remote", key: remote } : null;
}

/**
 * The one image an <img> shows: its src when loadable, otherwise the first loadable srcset
 * candidate. A data: src is already shown as it is, so its srcset is never used.
 */
function imgRef(image: Element): ImageRef | null {
  const src = image.getAttribute("src");
  const fromSrc = src === null ? null : imageRef(src);
  if (fromSrc) return fromSrc;
  if (src !== null && src.trim() !== "" && isLocal(src)) return null;
  for (const candidate of srcsetUrls(image.getAttribute("srcset") ?? "")) {
    const ref = imageRef(candidate);
    if (ref) return ref;
  }
  return null;
}

export interface ImageReferences {
  /** cid: keys, in document order, each once. */
  cids: string[];
  /** Remote image URLs (hrefs), in document order, each once. */
  remote: string[];
}

/**
 * The images a message's HTML shows: what the panel would fetch to display it. Read from the same
 * inert parse the rewrite uses, after active content is dropped, walking elements in document order:
 * an <img> (its one shown image), the `background` attribute, url(...) in a style attribute, and
 * url(...) in a <style> block.
 */
export function collectImages(html: string): ImageReferences {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed.querySelectorAll(DROP).forEach((element) => element.remove());
  const cids = new Set<string>();
  const remote = new Set<string>();
  const add = (ref: ImageRef | null) => {
    if (ref?.kind === "cid") cids.add(ref.key);
    else if (ref?.kind === "remote") remote.add(ref.key);
  };
  const addCss = (css: string) => {
    for (const match of css.matchAll(CSS_URL)) add(imageRef(match[2] ?? ""));
  };
  parsed.querySelectorAll("*").forEach((element) => {
    const name = element.localName;
    if (name === "img") add(imgRef(element));
    const background = element.getAttribute("background");
    if (background !== null) add(imageRef(background));
    const style = element.getAttribute("style");
    if (style !== null) addCss(style);
    if (name === "style") addCss(element.textContent ?? "");
  });
  return { cids: [...cids], remote: [...remote] };
}

const FRAME_STYLE = [
  "html{color-scheme:light}",
  "body{margin:16px;font:14px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#16181d;background:#fff;overflow-wrap:anywhere}",
  "img{max-width:100%;height:auto}",
  // An image the panel asked for and could not show: its alt text in a dashed box.
  "img[data-kite-missing]{display:inline-block;min-width:24px;min-height:24px;outline:1px dashed #aab1bd;color:#5b6270;font-size:12px}",
  "table{max-width:100%}",
  "pre{white-space:pre-wrap}",
].join("");

/**
 * What an image reference becomes while resolving (`PrepareOptions.images` given): a fetched image
 * (`data`, with its data: URL), one that failed, an embedded one not loaded yet (`pending`), or a
 * remote one that stays blocked (not shown, or not loaded) and is counted.
 */
type Resolution = { state: "data"; url: string } | { state: "failed" | "pending" | "blocked" };

function resolver(options: PrepareOptions): ((ref: ImageRef) => Resolution) | null {
  const { images } = options;
  if (!images) return null;
  const show = options.remoteImages === "show";
  return (ref) => {
    const found = images.get(ref.key);
    if (ref.kind === "remote" && (!show || found === undefined)) return { state: "blocked" };
    if (typeof found === "string") return { state: "data", url: found };
    return { state: found === null ? "failed" : "pending" };
  };
}

type Resolve = ReturnType<typeof resolver>;

/**
 * Replaces every non-local url(...) with `none` and drops @import. While resolving, a cid: or
 * remote url(...) whose image was fetched becomes that data: URL instead. Returns the CSS and how
 * many remote resources it removed.
 */
function cleanCss(css: string, resolve: Resolve): { css: string; removed: number } {
  let removed = 0;
  const withoutImports = css.replace(CSS_IMPORT, () => {
    removed += 1;
    return "";
  });
  const result = withoutImports.replace(CSS_URL, (match, _quote: string, url: string) => {
    const ref = resolve ? imageRef(url) : null;
    if (resolve && ref) {
      const resolution = resolve(ref);
      if (resolution.state === "blocked") removed += 1;
      // A data: URL the panel built from a whitelisted type and base64: nothing in it can end the string.
      return resolution.state === "data" ? `url("${resolution.url}")` : "none";
    }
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

/** An image that was asked for and could not be shown: its alt text, marked for the frame's style. */
function markMissing(image: Element) {
  image.removeAttribute("src");
  image.setAttribute("alt", image.getAttribute("alt") || "[image not available]");
  image.setAttribute("data-kite-missing", "");
}

/**
 * Removes every remote resource the message refers to and counts them. While resolving, images the
 * panel fetched (embedded parts always, remote ones when shown) go in as data: URLs.
 */
function blockRemote(parsed: Document, resolve: Resolve): number {
  let blocked = 0;
  const count = (removed: boolean) => {
    if (removed) blocked += 1;
  };

  parsed.querySelectorAll("img").forEach((image) => {
    const ref = resolve ? imgRef(image) : null;
    if (resolve && ref) {
      image.removeAttribute("srcset");
      const resolution = resolve(ref);
      if (resolution.state === "data") {
        image.setAttribute("src", resolution.url);
      } else if (resolution.state === "blocked") {
        image.removeAttribute("src");
        image.setAttribute("alt", image.getAttribute("alt") || "[image blocked]");
        count(true);
      } else if (resolution.state === "failed") {
        markMissing(image);
      } else {
        // Still loading: an empty box (width and height stay), not a failure.
        image.removeAttribute("src");
      }
      return;
    }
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
  parsed.querySelectorAll("[background]").forEach((element) => {
    const ref = resolve ? imageRef(element.getAttribute("background") ?? "") : null;
    if (!resolve || !ref) {
      count(stripRemote(element, "background"));
      return;
    }
    const resolution = resolve(ref);
    if (resolution.state === "data") element.setAttribute("background", resolution.url);
    else element.removeAttribute("background");
    count(resolution.state === "blocked");
  });
  parsed.querySelectorAll("[style]").forEach((element) => {
    const original = element.getAttribute("style") ?? "";
    const { css, removed } = cleanCss(original, resolve);
    if (css !== original) element.setAttribute("style", css);
    blocked += removed;
  });
  parsed.querySelectorAll("style").forEach((style) => {
    const original = style.textContent ?? "";
    const { css, removed } = cleanCss(original, resolve);
    if (css !== original) style.textContent = css;
    blocked += removed;
  });
  return blocked;
}

/** Builds the srcdoc for a message or template body. */
export function prepareHtml(html: string, options: PrepareOptions = {}): PreparedHtml {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed.querySelectorAll(DROP).forEach((element) => element.remove());
  cleanHandlers(parsed);
  cleanLinks(parsed);
  cleanForms(parsed);
  const blocked = blockRemote(parsed, resolver(options));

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
