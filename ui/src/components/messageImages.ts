import { useEffect, useMemo, useState } from "react";
import type { InlinePartInfo } from "../api/types";
import { api } from "../api/client";
import type { ImageReferences, ResolvedImages } from "./messageHtml";

/*
 * Fetches the images a message shows, with the panel's own credentialed requests, and turns each
 * into a data: URL for messageHtml's rewrite. The sandboxed frame has an opaque origin and must not
 * get allow-same-origin, so it cannot fetch them itself (it could not send Access's cookie), and its
 * CSP allows only data: images. The frame never sees a URL, only bytes the panel already holds.
 */

/** Images fetched for one message, of each kind (embedded, remote). The Worker caps remote ones at 40 too. */
export const MAX_IMAGES = 40;
/** The most image bytes put into one message's frame: it all ends up in one srcdoc string. */
export const MAX_TOTAL_BYTES = 15 * 1024 * 1024;
/** Images fetched at the same time. */
export const CONCURRENCY = 4;

/** The types the API serves (it sniffs the bytes); anything else is refused here too. */
const TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

let running = 0;
const waiting: (() => void)[] = [];

/** Runs `task` when fewer than CONCURRENCY image requests are in flight. */
async function limited<T>(task: () => Promise<T>): Promise<T> {
  if (running >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await task();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

interface LoadedImage {
  url: string;
  size: number;
}

/** One image from the API as a data: URL. Throws on any failure; the caller shows the alt text. */
async function loadImage(path: string): Promise<LoadedImage> {
  const response = await fetch(path, { credentials: "same-origin", headers: { Accept: "image/*" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const type = (response.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!TYPES.has(type)) throw new Error("Not an image");
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { url: `data:${type};base64,${base64(bytes)}`, size: bytes.byteLength };
}

export interface ImageLoad {
  /** Every image asked for, by key, once all have settled; data: URL or null when it failed. */
  images: ResolvedImages;
  /** Still fetching some. */
  loading: boolean;
  /** How many of the asked-for images failed (or did not fit the byte budget). */
  failed: number;
}

interface Wanted {
  key: string;
  path: string;
}

/**
 * Which images to fetch for a message: every embedded one it shows (only those recorded at ingest,
 * when the message has that record), and remote ones when `remote` is true; at most MAX_IMAGES each.
 */
export function wantedImages(messageId: string, refs: ImageReferences, inline: InlinePartInfo[] | undefined, remote: boolean): Wanted[] {
  const known = inline ? new Set(inline.map((part) => `cid:${part.cid}`.toLowerCase())) : null;
  const cids = refs.cids.filter((key) => !known || known.has(key.toLowerCase())).slice(0, MAX_IMAGES);
  const wanted = cids.map((key) => ({ key, path: api.inlineImagePath(messageId, key.slice(4)) }));
  if (remote) {
    for (const url of refs.remote.slice(0, MAX_IMAGES)) wanted.push({ key: url, path: api.remoteImagePath(messageId, url) });
  }
  return wanted;
}

/** Loaded images of the last few messages opened, so reopening one does not fetch again. */
const CACHED_MESSAGES = 5;
const cache = new Map<string, Map<string, Promise<LoadedImage | null>>>();

function cached(messageId: string, key: string, path: string): Promise<LoadedImage | null> {
  let forMessage = cache.get(messageId);
  if (forMessage) {
    cache.delete(messageId);
  } else {
    forMessage = new Map();
    while (cache.size >= CACHED_MESSAGES) cache.delete(cache.keys().next().value!);
  }
  cache.set(messageId, forMessage);
  let entry = forMessage.get(key);
  if (!entry) {
    entry = limited(() => loadImage(path)).catch(() => null);
    forMessage.set(key, entry);
    // A failure is not kept: the next time the message is opened it is tried again.
    void entry.then((result) => {
      if (result === null) forMessage.delete(key);
    });
  }
  return entry;
}

/** For tests: forget every loaded image. */
export function clearImageCache() {
  cache.clear();
}

const EMPTY: ImageLoad = { images: new Map(), loading: false, failed: 0 };

/**
 * Loads the images in `wanted`. Embedded and remote images are two groups, and each goes into the
 * frame only once its whole group has settled: the frame is rebuilt once per group, not once per
 * image, and showing remote images never takes the embedded ones out while they load.
 */
export function useImageLoad(messageId: string, refs: ImageReferences, wanted: Wanted[]): ImageLoad {
  const cid = useGroup(messageId, wanted.filter(({ key }) => key.startsWith("cid:")));
  const remote = useGroup(messageId, wanted.filter(({ key }) => !key.startsWith("cid:")));

  return useMemo(() => {
    if (!wanted.length && !refs.cids.length) return EMPTY;
    const current = { cid, remote };
    const images = new Map<string, string | null>();
    let failed = 0;
    let total = 0;
    for (const group of [current.cid, current.remote]) {
      for (const [key, data] of group ?? []) {
        if (data && total + data.size <= MAX_TOTAL_BYTES) {
          total += data.size;
          images.set(key, data.url);
        } else {
          images.set(key, null);
          failed += 1;
        }
      }
    }
    // Named in the HTML but not asked for (not in the message, or over the count): shown as missing.
    if (current.cid) {
      for (const key of refs.cids) if (!images.has(key)) images.set(key, null);
    }
    return { images, loading: !current.cid || !current.remote, failed };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wanted` follows `refs` and the state
  }, [cid, remote, refs, wanted.length]);
}

type Settled = Map<string, LoadedImage | null>;

/** One group of images: null until every one of them has settled. */
function useGroup(messageId: string, group: Wanted[]): Settled | null {
  const signature = `${messageId}\n${group.map(({ key }) => key).join("\n")}`;
  const [state, setState] = useState<{ signature: string; settled: Settled } | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all(group.map(({ key, path }) => cached(messageId, key, path))).then((results) => {
      if (live) setState({ signature, settled: new Map(group.map(({ key }, index) => [key, results[index] ?? null])) });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `signature` stands for messageId and the group
  }, [signature]);
  if (!group.length) return EMPTY_GROUP;
  return state?.signature === signature ? state.settled : null;
}

const EMPTY_GROUP: Settled = new Map();
