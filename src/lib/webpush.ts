import { importJWK, SignJWT } from "jose";

/*
 * Web Push with WebCrypto only (no nodejs_compat):
 * - message encryption, RFC 8291 with the "aes128gcm" content coding of RFC 8188: an ephemeral
 *   ECDH P-256 key per message, HKDF-SHA-256, AES-128-GCM, one record, padding delimiter 0x02;
 * - application server identification, RFC 8292 (VAPID): an ES256 JWT in `Authorization: vapid`.
 * The RFC 8291 example (Section 5 / Appendix A) is the test vector in test/webpush.test.ts, which is
 * why the ephemeral key pair and the salt can be passed in.
 */

const encoder = new TextEncoder();

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Throws on anything that is not base64url (padding is tolerated). */
export function b64urlDecode(text: string): Uint8Array {
  const clean = text.replace(/=+$/, "");
  if (!/^[A-Za-z0-9_-]*$/.test(clean)) throw new Error("not base64url");
  const binary = atob(clean.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

/** HKDF-SHA-256 for outputs of at most 32 octets (one HMAC block), which is all Web Push needs. */
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const prk = await hmac(salt, ikm);
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, length);
}

/** A push subscription's keys, as the browser's `PushSubscription.toJSON().keys` gives them. */
export interface PushKeys {
  /** The user agent's ECDH public key: base64url of a 65-octet uncompressed P-256 point. */
  p256dh: string;
  /** The 16-octet authentication secret, base64url. */
  auth: string;
}

export interface EncryptOptions {
  /** Tests only: the RFC 8291 example's sender key pair. Otherwise a fresh pair per message. */
  senderKeys?: CryptoKeyPair;
  /** Tests only: the example's salt. Otherwise 16 random octets. */
  salt?: Uint8Array;
}

/** Record size written into the header; a push message is always one record (RFC 8291 §4). */
const RECORD_SIZE = 4096;
/** 4096 minus the 86-octet header, the delimiter and the 16-octet tag (RFC 8291 §4). */
export const MAX_PLAINTEXT = 3993;

/** Imports a key pair from raw values (a 65-octet public point and a 32-octet private scalar). */
export async function importEcdhKeyPair(publicRaw: Uint8Array, privateRaw: Uint8Array): Promise<CryptoKeyPair> {
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: b64urlEncode(publicRaw.slice(1, 33)),
    y: b64urlEncode(publicRaw.slice(33, 65)),
    d: b64urlEncode(privateRaw),
    ext: true,
  };
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicKey = await crypto.subtle.importKey("raw", publicRaw, { name: "ECDH", namedCurve: "P-256" }, true, []);
  return { privateKey, publicKey };
}

/**
 * Checks a subscription's keys: p256dh must be a 65-octet uncompressed point on P-256 (importing
 * it checks the curve), auth exactly 16 octets. Returns the decoded values or throws a short reason.
 */
export async function parsePushKeys(keys: PushKeys): Promise<{ uaPublic: Uint8Array; auth: Uint8Array; uaKey: CryptoKey }> {
  let uaPublic: Uint8Array;
  let auth: Uint8Array;
  try {
    uaPublic = b64urlDecode(keys.p256dh);
    auth = b64urlDecode(keys.auth);
  } catch {
    throw new Error("keys must be base64url");
  }
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error("p256dh must be a 65-byte uncompressed P-256 point");
  if (auth.length !== 16) throw new Error("auth must be 16 bytes");
  let uaKey: CryptoKey;
  try {
    uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  } catch {
    throw new Error("p256dh is not a point on P-256");
  }
  return { uaPublic, auth, uaKey };
}

/** Encrypts one push message body (RFC 8291 §3.4): header || AES-128-GCM(plaintext || 0x02). */
export async function encryptPayload(plaintext: Uint8Array, keys: PushKeys, options: EncryptOptions = {}): Promise<Uint8Array> {
  if (plaintext.length > MAX_PLAINTEXT) throw new Error(`push payload is larger than ${MAX_PLAINTEXT} bytes`);
  const { uaPublic, auth, uaKey } = await parsePushKeys(keys);
  const sender = options.senderKeys ?? ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", sender.publicKey)) as ArrayBuffer);
  const salt = options.salt ?? crypto.getRandomValues(new Uint8Array(16));
  if (salt.length !== 16) throw new Error("salt must be 16 bytes");

  // `public` is the WebCrypto name the runtime reads; workers-types spells it `$public`.
  const ecdhParams = { name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(ecdhParams, sender.privateKey, 256));
  const keyInfo = concat(encoder.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(auth, ecdhSecret, keyInfo, 32);
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const record = concat(plaintext, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, record));

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, ciphertext);
}

// ---- VAPID (RFC 8292)

/** The server's VAPID key, read from the VAPID_PRIVATE_KEY secret (a P-256 private JWK). */
export interface VapidKey {
  privateJwk: { kty: "EC"; crv: "P-256"; x: string; y: string; d: string };
  /** base64url of the uncompressed public point: `applicationServerKey` in the browser, `k=` here. */
  publicKey: string;
}

/** Parses the secret; null when it is missing or not a P-256 private JWK. Never echoes the value. */
export function parseVapidKey(secret: string | undefined): VapidKey | null {
  if (!secret) return null;
  let jwk: Record<string, unknown>;
  try {
    jwk = JSON.parse(secret) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof jwk !== "object" || jwk === null || jwk.kty !== "EC" || jwk.crv !== "P-256") return null;
  const { x, y, d } = jwk;
  if (typeof x !== "string" || typeof y !== "string" || typeof d !== "string") return null;
  try {
    const [xs, ys, ds] = [b64urlDecode(x), b64urlDecode(y), b64urlDecode(d)];
    if (xs.length !== 32 || ys.length !== 32 || ds.length !== 32) return null;
    return { privateJwk: { kty: "EC", crv: "P-256", x, y, d }, publicKey: b64urlEncode(concat(new Uint8Array([4]), xs, ys)) };
  } catch {
    return null;
  }
}

/** A contact for the push services: a mailto: or https: URL (RFC 8292 §2.1). */
export function validVapidSubject(subject: string | undefined): boolean {
  if (!subject) return false;
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(subject)) return true;
  try {
    const url = new URL(subject);
    return url.protocol === "https:" && !!url.hostname && !/\s/.test(subject);
  } catch {
    return false;
  }
}

/** Twelve hours: well inside the 24-hour limit (RFC 8292 §2), with room for clock skew. */
const VAPID_LIFETIME_S = 12 * 60 * 60;
/** A token is reused until this close to its expiry. Apple asks for at most one new JWT per hour. */
const VAPID_RENEW_BEFORE_S = 60 * 60;

/*
 * Signed tokens per (push service origin, public key, subject), kept for the life of the isolate.
 * Holds only the signed JWT, which is sent in a header anyway, never the private key.
 */
const tokenCache = new Map<string, { jwt: string; exp: number }>();

/** `Authorization: vapid t=<jwt>, k=<public key>` for one push service origin. */
export async function vapidAuthorization(endpoint: string, key: VapidKey, subject: string, nowMs = Date.now()): Promise<string> {
  const aud = new URL(endpoint).origin;
  const nowS = Math.floor(nowMs / 1000);
  const cacheKey = `${aud} ${key.publicKey} ${subject}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.exp - nowS > VAPID_RENEW_BEFORE_S) return `vapid t=${cached.jwt}, k=${key.publicKey}`;
  const signingKey = await importJWK({ ...key.privateJwk, alg: "ES256" }, "ES256");
  const exp = nowS + VAPID_LIFETIME_S;
  const jwt = await new SignJWT({ aud, sub: subject }).setProtectedHeader({ typ: "JWT", alg: "ES256" }).setExpirationTime(exp).sign(signingKey);
  tokenCache.set(cacheKey, { jwt, exp });
  return `vapid t=${jwt}, k=${key.publicKey}`;
}

// ---- Endpoints

/*
 * Push endpoints come from the browser, so they are checked before Kite ever fetches one (SSRF):
 * https only, default port, no credentials in the URL, and a host on this list of push services.
 * Sources (docs/cloudflare-notes.md, "Web Push"): FCM for Chrome and other Chromium browsers,
 * Mozilla autopush for Firefox, Apple's service for Safari, WNS for Edge on Windows.
 */
const PUSH_HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com"];
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com"];
const MAX_ENDPOINT_LENGTH = 2048;

/** The endpoint as a URL when Kite may send to it; throws a short reason otherwise. */
export function checkEndpoint(endpoint: unknown): URL {
  if (typeof endpoint !== "string" || !endpoint || endpoint.length > MAX_ENDPOINT_LENGTH) throw new Error("endpoint must be a URL");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("endpoint must be a URL");
  }
  if (url.protocol !== "https:") throw new Error("endpoint must use https");
  if (url.username || url.password) throw new Error("endpoint must not carry credentials");
  if (url.port && url.port !== "443") throw new Error("endpoint must use the default port");
  const host = url.hostname.toLowerCase();
  const known = PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
  if (!known) throw new Error("endpoint is not a known push service");
  return url;
}

// ---- Sending

export type Urgency = "very-low" | "low" | "normal" | "high";

export interface PushOptions {
  /** Seconds the push service keeps an undelivered message (RFC 8030 §5.2). */
  ttl: number;
  urgency?: Urgency;
  /** A newer message with the same topic replaces an undelivered older one (RFC 8030 §5.4). */
  topic?: string;
}

export interface PushTarget {
  endpoint: string;
  keys: PushKeys;
}

/** Up to 32 characters of the base64url alphabet (RFC 8030 §5.4). */
export const TOPIC = /^[A-Za-z0-9_-]{1,32}$/;

/** The POST to the push service, ready for `fetch`. Checks the endpoint again. */
export async function buildPushRequest(
  target: PushTarget,
  payload: unknown,
  vapid: { key: VapidKey; subject: string },
  options: PushOptions,
  encrypt: EncryptOptions = {},
): Promise<Request> {
  const url = checkEndpoint(target.endpoint);
  const body = await encryptPayload(encoder.encode(JSON.stringify(payload)), target.keys, encrypt);
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
    "Content-Encoding": "aes128gcm",
    // At least 1: Apple refuses a TTL that is not a positive number (BadTtl).
    TTL: String(Math.max(1, Math.floor(options.ttl))),
    Urgency: options.urgency ?? "normal",
    Authorization: await vapidAuthorization(url.href, vapid.key, vapid.subject),
  };
  if (options.topic) {
    if (!TOPIC.test(options.topic)) throw new Error("topic must be at most 32 base64url characters");
    headers.Topic = options.topic;
  }
  return new Request(url.href, { method: "POST", headers, body, redirect: "manual" });
}

export type Fetcher = (request: Request) => Promise<Response>;

/** The push service's answer, reduced to what Kite keeps. The body is never read. */
export interface PushOutcome {
  ok: boolean;
  status: number;
  /** 404 or 410: the subscription is gone and should be deleted. */
  gone: boolean;
  /** A short reason when not ok, safe to store and show. */
  error: string | null;
}

export const PUSH_TIMEOUT_MS = 5000;

/** Sends one request: no redirects followed, a short timeout, the response body discarded. */
export async function deliver(request: Request, fetcher: Fetcher = fetch, timeoutMs = PUSH_TIMEOUT_MS): Promise<PushOutcome> {
  let response: Response;
  try {
    response = await fetcher(new Request(request, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" }));
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, status: 0, gone: false, error: timedOut ? "Timed out" : "Push service unreachable" };
  }
  // Not read: nothing the push service says is shown or stored beyond the status.
  await response.body?.cancel().catch(() => undefined);
  const { status } = response;
  if (status >= 200 && status < 300) return { ok: true, status, gone: false, error: null };
  const gone = status === 404 || status === 410;
  const error = gone ? `Subscription expired (HTTP ${status})` : status >= 300 && status < 400 ? `Redirect refused (HTTP ${status})` : `HTTP ${status}`;
  return { ok: false, status, gone, error };
}
