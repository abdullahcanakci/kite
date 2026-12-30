import PostalMime, { type Email } from "postal-mime";
import { type Actor, requireOwner } from "../auth/actor";
import type { Env } from "../env";
import { type ImageType, refusedImageUrl, remoteImageUrl, remoteImageUrls, sniffImage } from "../lib/images";
import { AppError, badRequest, normalizeAddress, notFound, now } from "../lib/util";
import { all, first, run } from "./db";
import { readBody, visibleRow } from "./messages";
import { getProject } from "./projects";

/*
 * Images in mail, for the panel only. Agents never get image bytes, and MCP results stay text.
 *
 * - Embedded images (cid:) are parts of the stored message: served from the raw .eml, so showing
 *   them contacts nobody.
 * - Remote images are fetched by the Worker, only when the owner asks, and only URLs the message
 *   itself refers to. The image host sees Cloudflare (and the zone Kite runs on, in the CF-Worker
 *   header), never the owner's device, cookies or referrer.
 *
 * Both are owner only. Message visibility still goes through visibleRow, so the project scoping
 * holds if agents are ever given access.
 */

/** One image, as served. */
export interface ServedImage {
  bytes: Uint8Array;
  type: ImageType;
}

/** An embedded image part, recorded in the body JSON at ingest (mail received before has none). */
export interface InlinePartInfo {
  /** The Content-ID without its angle brackets. */
  cid: string;
  /** Sniffed from the bytes. Parts that are not a served raster type are not listed. */
  type: ImageType;
  size: number;
}

/** The largest single image served, embedded or remote. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CID_LENGTH = 500;
export const MAX_IMAGE_URL_LENGTH = 2048;
/** Distinct remote images fetched for one message, and their total size (the cache keeps every one). */
export const MAX_REMOTE_IMAGES = 40;
export const MAX_REMOTE_BYTES = 25 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
export const REMOTE_TIMEOUT_MS = 8000;
/** Fixed and generic: the request says nothing about Kite or the owner. */
export const PROXY_USER_AGENT = "Mozilla/5.0 (compatible; image-proxy)";

const CONTROL = /[\u0000-\u001f\u007f]/;

/** "<id@host>" -> "id@host". */
const bareCid = (value: string) => value.trim().replace(/^<(.*)>$/, "$1");

const bytesOf = (content: ArrayBuffer | Uint8Array | string): Uint8Array =>
  typeof content === "string" ? new TextEncoder().encode(content) : content instanceof Uint8Array ? content : new Uint8Array(content);

/** Embedded raster images of a parsed message, for the body JSON. */
export function inlinePartsOf(parsed: Email): InlinePartInfo[] {
  const parts: InlinePartInfo[] = [];
  for (const attachment of parsed.attachments) {
    if (!attachment.contentId) continue;
    const cid = bareCid(attachment.contentId);
    if (!cid || cid.length > MAX_CID_LENGTH || CONTROL.test(cid)) continue;
    const bytes = bytesOf(attachment.content);
    const type = sniffImage(bytes);
    if (type) parts.push({ cid, type, size: bytes.byteLength });
  }
  return parts;
}

/**
 * One embedded image of a received message, by Content-ID (as in `cid:` URLs, without brackets),
 * parsed on demand from the raw message. Only png, jpeg, gif and webp, recognised by their bytes.
 */
export async function getInlineImage(env: Env, actor: Actor, messageId: string, cid: string): Promise<ServedImage> {
  requireOwner(actor);
  if (typeof cid !== "string" || CONTROL.test(cid)) throw badRequest("Not a valid Content-ID");
  const wanted = bareCid(cid);
  if (!wanted || wanted.length > MAX_CID_LENGTH) throw badRequest("Not a valid Content-ID");
  const row = await visibleRow(env, actor, messageId);
  if (!row.raw_key) throw notFound("Image");
  const object = await env.MAIL.get(row.raw_key);
  if (!object) throw notFound("Image");
  const parsed = await PostalMime.parse(await object.arrayBuffer());
  const withId = parsed.attachments.filter((attachment) => attachment.contentId);
  // Content-IDs are compared exactly; some mailers change the case between the HTML and the header.
  const part =
    withId.find((attachment) => bareCid(attachment.contentId!) === wanted) ??
    withId.find((attachment) => bareCid(attachment.contentId!).toLowerCase() === wanted.toLowerCase());
  if (!part) throw notFound("Image");
  const bytes = bytesOf(part.content);
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new AppError(413, "image_too_large", "The image is larger than 5 MB");
  const type = sniffImage(bytes);
  if (!type) throw new AppError(415, "not_an_image", "This part is not a PNG, JPEG, GIF or WebP image");
  return { bytes, type };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Where proxied images of a message are kept. Deleted with the message; project deletion removes `cache/<project id>/`. */
export const imageCachePrefix = (projectId: string, messageId: string): string => `cache/${projectId}/${messageId}/`;

const timedOutError = () => new AppError(504, "image_timeout", "The image host did not answer in time");

/**
 * Reads a body up to `limit` bytes, and stops reading (cancels) as soon as it goes past, or when
 * `signal` fires: a host that sends slowly is cut off by the same timeout as one that never answers.
 */
async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const onAbort = () => void reader.cancel().catch(() => {});
  if (signal.aborted) onAbort();
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw timedOutError();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new AppError(413, "image_too_large", "The image is larger than 5 MB");
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches a remote image: every hop checked by refusedImageUrl, redirects followed by hand (at
 * most MAX_REDIRECTS), one timeout for the whole exchange, the size capped while reading. The
 * request carries no cookie, Authorization or Referer (a Worker's fetch has no cookie jar, and none
 * are set here), a fixed User-Agent and `Accept: image/*`.
 */
async function fetchRemote(start: URL, fetcher: typeof fetch, timeoutMs: number): Promise<ServedImage> {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = start;
  try {
    for (let hop = 0; ; hop += 1) {
      const refused = refusedImageUrl(current);
      if (refused) throw new AppError(422, "image_refused", `Not loaded: ${refused}`);
      // Always "manual": Workers' default redirect mode is changing (docs/cloudflare-notes.md), and
      // each hop must be checked before it is requested.
      const response = await fetcher(current.href, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { "User-Agent": PROXY_USER_AGENT, Accept: "image/*" },
      });
      if (REDIRECT.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        const location = response.headers.get("Location");
        if (!location) throw new AppError(502, "image_fetch_failed", "The image host answered with a redirect to nowhere");
        if (hop >= MAX_REDIRECTS) throw new AppError(502, "image_fetch_failed", "The image host redirected too many times");
        try {
          current = new URL(location, current);
        } catch {
          throw new AppError(502, "image_fetch_failed", "The image host redirected to an address that is not valid");
        }
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new AppError(502, "image_fetch_failed", `The image host answered ${response.status}`);
      }
      const declared = Number(response.headers.get("Content-Length") ?? "");
      if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
        await response.body?.cancel().catch(() => {});
        throw new AppError(413, "image_too_large", "The image is larger than 5 MB");
      }
      const bytes = await readCapped(response.body, MAX_IMAGE_BYTES, signal);
      // The type the host declared is ignored: only the bytes count.
      const type = sniffImage(bytes);
      if (!type) throw new AppError(415, "not_an_image", "The address did not return a PNG, JPEG, GIF or WebP image");
      return { bytes, type };
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    const timedOut = signal.aborted || (error instanceof Error && error.name === "TimeoutError");
    if (timedOut) throw timedOutError();
    throw new AppError(502, "image_fetch_failed", "The image could not be fetched");
  }
}

/**
 * A remote image of a message, fetched through the Worker. Only a URL that the message's stored
 * HTML itself refers to as an image is fetched: the client cannot name any other, so this is not an
 * open proxy. Each image is kept in R2 under `cache/<project>/<message>/` once fetched, so opening
 * the message again fetches nothing; the same objects count the per-message limits.
 */
export async function getRemoteImage(
  env: Env,
  actor: Actor,
  messageId: string,
  url: unknown,
  deps: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<ServedImage> {
  requireOwner(actor);
  if (typeof url !== "string" || !url || url.length > MAX_IMAGE_URL_LENGTH) throw badRequest("Give the image address as url");
  const href = remoteImageUrl(url);
  if (!href) throw badRequest("Only absolute http and https image addresses can be loaded");
  const row = await visibleRow(env, actor, messageId);
  const body = await readBody(env, row.body_key);
  const allowed = body?.html ? await remoteImageUrls(body.html) : [];
  if (!allowed.includes(href)) throw notFound("Image in this message");

  const prefix = imageCachePrefix(row.project_id, row.id);
  const key = `${prefix}${await sha256Hex(href)}`;
  const cached = await env.MAIL.get(key);
  if (cached) {
    const bytes = new Uint8Array(await cached.arrayBuffer());
    const type = sniffImage(bytes);
    if (type) return { bytes, type };
  }

  // The limits are counted from what is cached. Requests running at the same moment can each pass
  // the check, so a message can go past them by the panel's few parallel requests, no more.
  const listed = await env.MAIL.list({ prefix, limit: 1000 });
  const totalBytes = listed.objects.reduce((sum, object) => sum + object.size, 0);
  if (listed.objects.length >= MAX_REMOTE_IMAGES) {
    throw new AppError(429, "image_limit", `At most ${MAX_REMOTE_IMAGES} remote images are loaded for one message`);
  }
  if (totalBytes >= MAX_REMOTE_BYTES) throw new AppError(429, "image_limit", "This message's remote images reached the size limit");

  const image = await fetchRemote(new URL(href), deps.fetch ?? fetch, deps.timeoutMs ?? REMOTE_TIMEOUT_MS);
  await env.MAIL.put(key, image.bytes, { httpMetadata: { contentType: image.type } });
  return image;
}

// ---- Senders whose remote images load automatically

export interface ImageSender {
  project_id: string;
  address: string;
  created_at: string;
}

/** Senders whose remote images the panel loads without asking, in one project. Owner only. */
export async function listImageSenders(env: Env, actor: Actor, projectId: string): Promise<ImageSender[]> {
  requireOwner(actor);
  await getProject(env, projectId);
  return all<ImageSender>(env.DB, "SELECT project_id, address, created_at FROM image_senders WHERE project_id = ? ORDER BY address", projectId);
}

/** Adds a sender; adding one already listed changes nothing. */
export async function addImageSender(env: Env, actor: Actor, projectId: string, input: { address?: unknown }): Promise<ImageSender> {
  requireOwner(actor);
  await getProject(env, projectId);
  const address = normalizeAddress(input.address);
  await run(
    env.DB,
    "INSERT INTO image_senders (project_id, address, created_at) VALUES (?, ?, ?) ON CONFLICT (project_id, address) DO NOTHING",
    projectId, address, now(),
  );
  const row = await first<ImageSender>(env.DB, "SELECT project_id, address, created_at FROM image_senders WHERE project_id = ? AND address = ?", projectId, address);
  return row!;
}

export async function removeImageSender(env: Env, actor: Actor, projectId: string, address: unknown): Promise<void> {
  requireOwner(actor);
  await getProject(env, projectId);
  const normalized = typeof address === "string" ? address.trim().toLowerCase() : "";
  const result = await run(env.DB, "DELETE FROM image_senders WHERE project_id = ? AND address = ?", projectId, normalized);
  if (result.meta.changes !== 1) throw notFound("Sender");
}
