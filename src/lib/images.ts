/*
 * Pure helpers for showing images in mail (src/services/images.ts): which image types are served,
 * which URLs the remote-image proxy may fetch, and which image URLs a message's HTML refers to.
 *
 * The panel has its own copy of the URL rules (ui/src/components/messageHtml.ts, `remoteImageUrl`
 * and `srcsetUrls`); test/fixtures/image-urls.json is run through both, so they cannot drift apart
 * unnoticed. When they disagree, an image fails to load: they fail closed.
 */

/** Raster types only. No SVG: it can carry script and its own external references. */
export type ImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

const EXTENSIONS: Record<ImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const startsWith = (bytes: Uint8Array, signature: number[], offset = 0) =>
  bytes.length >= offset + signature.length && signature.every((byte, index) => bytes[offset + index] === byte);

/**
 * The image type by its magic bytes; the type the sender declared is never trusted. AVIF and BMP
 * are left out on purpose: mail clients do not show AVIF reliably, so senders do not use it, and
 * BMP's two-byte signature ("BM") matches too much to be a useful check.
 */
export function sniffImage(bytes: Uint8Array): ImageType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  // RIFF....WEBP
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

/**
 * Headers for an image Kite serves (inline parts and proxied remote images). The bytes are the
 * sender's, so even opened directly in a tab the response is inert: a sniffed raster type, nosniff,
 * a fixed file name, a sandboxing CSP, and readable only by the panel's own origin.
 */
export function imageHeaders(type: ImageType, size: number): Headers {
  return new Headers({
    "Content-Type": type,
    "Content-Length": String(size),
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": `inline; filename="image.${EXTENSIONS[type]}"`,
    // The content behind a message id and a cid or URL does not change: a stored message is immutable,
    // and a proxied image is cached by Kite as first fetched.
    "Cache-Control": "private, max-age=86400, immutable",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  });
}

/** Whitespace and control characters, which browsers ignore inside a URL scheme. */
const cleanUrl = (value: string) => value.replace(/[\u0000-\u0020\u007f]+/g, "");

/**
 * The absolute http(s) URL an image reference loads, as `URL.href`, or null. Only absolute http(s)
 * URLs count: relative and protocol-relative ones would resolve against the panel's own address in
 * the srcdoc frame, so they are never loaded. Whitespace at the ends is trimmed, as browsers do.
 */
export function remoteImageUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!/^https?:/i.test(cleanUrl(trimmed))) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The URLs of a srcset value, in order (HTML's srcset parsing, without the descriptors). */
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
      // Skip the descriptors up to the next comma (none of them hold a URL).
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

/** url(...) in CSS, quoted or not: the same pattern the panel's sanitiser uses. */
const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

export function cssUrls(css: string): string[] {
  return [...css.matchAll(CSS_URL)].map((match) => match[2] ?? "");
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/**
 * Decodes character references in an attribute value, as an HTML parser does. HTMLRewriter hands
 * attribute values over undecoded (`&amp;` stays `&amp;`), and the panel reads them decoded. Only
 * references closed with `;` are decoded; anything else stays as written, so an unusual one makes
 * the URL not match and the image not load, never the other way round.
 */
export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (match, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? match;
  });
}

/** How many image URLs are read from one message, at most: bounds the work for a huge body. */
export const MAX_IMAGE_REFERENCES = 500;

/**
 * Every remote image URL a message's HTML refers to, in document order, as `URL.href`. This is
 * the remote-image proxy's allow list: <img src> and every srcset candidate, the `background`
 * attribute, and url(...) in style attributes and <style> blocks.
 */
export async function remoteImageUrls(html: string): Promise<string[]> {
  const found = new Set<string>();
  const add = (value: string) => {
    if (found.size >= MAX_IMAGE_REFERENCES) return;
    const url = remoteImageUrl(value);
    if (url) found.add(url);
  };
  let styleText = "";
  await new HTMLRewriter()
    .on("img", {
      element(element) {
        const src = element.getAttribute("src");
        if (src !== null) add(decodeEntities(src));
        const srcset = element.getAttribute("srcset");
        if (srcset !== null) srcsetUrls(decodeEntities(srcset)).forEach(add);
      },
    })
    .on("[background]", {
      element(element) {
        add(decodeEntities(element.getAttribute("background") ?? ""));
      },
    })
    .on("[style]", {
      element(element) {
        cssUrls(decodeEntities(element.getAttribute("style") ?? "")).forEach(add);
      },
    })
    .on("style", {
      // <style> text is raw (no character references) and may arrive in several chunks.
      text(chunk) {
        styleText += chunk.text;
        if (chunk.lastInTextNode) {
          cssUrls(styleText).forEach(add);
          styleText = "";
        }
      },
    })
    .transform(new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }))
    .arrayBuffer();
  return [...found];
}

/** Hostnames that name the local machine or a private network. */
const PRIVATE_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|home\.arpa|localdomain)$/i;

function ipv4(hostname: string): number[] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return null;
  const numbers = parts.map(Number);
  return numbers.every((n) => n <= 255) ? numbers : null;
}

/**
 * Private, loopback, link-local, CGNAT, IETF protocol assignments, documentation, benchmarking,
 * multicast and reserved IPv4 ranges.
 */
function isNonPublicIpv4([a, b, c]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a! >= 224
  );
}

/**
 * Why a URL may not be fetched by the image proxy, or null when it may. Checked on the parsed URL
 * (WHATWG parsing turns "127.1", "0x7f.0.0.1" and "2130706433" into "127.0.0.1"), for the first
 * request and again for every redirect.
 *
 * A deployed Worker cannot reach a private network anyway: Cloudflare refuses private and loopback
 * IP literals and hostnames that resolve to private ranges (docs/cloudflare-notes.md, "Images in
 * mail"). Kite refuses them itself too, so the rule does not depend on that, and because local
 * `wrangler dev` has no such protection.
 * - http and https only, and no user name or password in the URL.
 * - Default ports only (80, 443). Image hosts use them; a non-default port is far more often an
 *   internal service or an admin interface, and refusing it costs nothing real.
 * - No IPv6 literals at all (no mail needs one, and the private ranges are many), and no IPv4
 *   literal in a non-public range. Public IPv4 literals are allowed: some senders use them.
 * - No localhost or private-network names, and no single-label names.
 */
export function refusedImageUrl(url: URL): string | null {
  if (url.protocol !== "http:" && url.protocol !== "https:") return "only http and https images are loaded";
  if (url.username || url.password) return "the image address contains a user name or password";
  if (url.port !== "") return "only the default ports are allowed";
  const hostname = url.hostname.replace(/\.$/, "").toLowerCase();
  if (!hostname) return "the image address has no host";
  if (hostname.startsWith("[")) return "IPv6 addresses are not loaded";
  const v4 = ipv4(hostname);
  if (v4) return isNonPublicIpv4(v4) ? "the image address is a private or reserved IP address" : null;
  if (/^[\d.]+$/.test(hostname)) return "the image address is not a valid host";
  if (!hostname.includes(".")) return "the image host is not a public name";
  if (PRIVATE_NAME.test(hostname)) return "the image host is a local or private name";
  return null;
}
