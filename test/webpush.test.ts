import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import {
  b64urlDecode,
  b64urlEncode,
  buildPushRequest,
  checkEndpoint,
  deliver,
  encryptPayload,
  importEcdhKeyPair,
  parsePushKeys,
  parseVapidKey,
  validVapidSubject,
  vapidAuthorization,
} from "../src/lib/webpush";

/** RFC 8291, Section 5 and Appendix A. Whitespace in the RFC's base64url is removed. */
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  header: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ciphertext: "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

const keys = { p256dh: RFC.uaPublic, auth: RFC.auth };

async function rfcSender() {
  return importEcdhKeyPair(b64urlDecode(RFC.asPublic), b64urlDecode(RFC.asPrivate));
}

/** The receiving side of RFC 8291, written independently of the sender, to check fresh-key output. */
async function decrypt(body: Uint8Array, uaPublicB64: string, uaPrivateB64: string, authB64: string): Promise<string> {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
  const idlen = body[20]!;
  const asPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  expect(rs).toBe(4096);
  expect(idlen).toBe(65);
  const ua = await importEcdhKeyPair(b64urlDecode(uaPublicB64), b64urlDecode(uaPrivateB64));
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, ua.privateKey, 256));
  const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: string | Uint8Array, length: number) => {
    const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    const infoBytes = typeof info === "string" ? new TextEncoder().encode(info) : info;
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: infoBytes }, key, length * 8));
  };
  const uaRaw = b64urlDecode(uaPublicB64);
  const keyInfo = new Uint8Array([...new TextEncoder().encode("WebPush: info\0"), ...uaRaw, ...asPublic]);
  const ikm = await hkdf(b64urlDecode(authB64), ecdh, keyInfo, 32);
  const cek = await hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16);
  const nonce = await hkdf(salt, ikm, "Content-Encoding: nonce\0", 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aes, ciphertext));
  expect(plain.at(-1)).toBe(0x02);
  return new TextDecoder().decode(plain.slice(0, -1));
}

describe("RFC 8291 encryption", () => {
  it("reproduces the Section 5 example byte for byte", async () => {
    const body = await encryptPayload(new TextEncoder().encode(RFC.plaintext), keys, {
      senderKeys: await rfcSender(),
      salt: b64urlDecode(RFC.salt),
    });
    expect(b64urlEncode(body.slice(0, 86))).toBe(RFC.header);
    expect(b64urlEncode(body.slice(86))).toBe(RFC.ciphertext);
    expect(b64urlEncode(body)).toBe(RFC.body);
    // 86-octet header + 41 octets of text + delimiter + 16-octet tag. The example's request says
    // Content-Length: 145, but its own body decodes to 144 octets; the bytes are what is checked.
    expect(body.length).toBe(86 + RFC.plaintext.length + 1 + 16);
  });

  it("decrypts the example with the receiver's key (the independent decrypt is right)", async () => {
    expect(await decrypt(b64urlDecode(RFC.body), RFC.uaPublic, RFC.uaPrivate, RFC.auth)).toBe(RFC.plaintext);
  });

  it("uses a fresh key pair and salt per message by default, and the receiver can read it", async () => {
    const one = await encryptPayload(new TextEncoder().encode("hello"), keys);
    const two = await encryptPayload(new TextEncoder().encode("hello"), keys);
    expect(b64urlEncode(one.slice(0, 16))).not.toBe(b64urlEncode(two.slice(0, 16)));
    expect(b64urlEncode(one.slice(21, 86))).not.toBe(b64urlEncode(two.slice(21, 86)));
    expect(await decrypt(one, RFC.uaPublic, RFC.uaPrivate, RFC.auth)).toBe("hello");
  });

  it("refuses plaintext over 3993 bytes", async () => {
    await expect(encryptPayload(new Uint8Array(3994), keys)).rejects.toThrow(/larger than 3993/);
    await expect(encryptPayload(new Uint8Array(3993), keys)).resolves.toHaveLength(4096);
  });
});

describe("subscription keys", () => {
  it("accepts the RFC's keys", async () => {
    const parsed = await parsePushKeys(keys);
    expect(parsed.uaPublic).toHaveLength(65);
    expect(parsed.auth).toHaveLength(16);
  });

  it("refuses wrong lengths, compressed points, points off the curve and non-base64url", async () => {
    const pub = b64urlDecode(RFC.uaPublic);
    const offCurve = pub.slice();
    offCurve[64] = offCurve[64]! ^ 1;
    const cases: [Partial<typeof keys>, RegExp][] = [
      [{ p256dh: b64urlEncode(pub.slice(0, 64)) }, /65-byte/],
      [{ p256dh: b64urlEncode(new Uint8Array([2, ...pub.slice(1, 33)])) }, /65-byte/],
      [{ p256dh: b64urlEncode(new Uint8Array([5, ...pub.slice(1)])) }, /65-byte/],
      [{ p256dh: b64urlEncode(offCurve) }, /not a point/],
      [{ auth: b64urlEncode(new Uint8Array(15)) }, /16 bytes/],
      [{ auth: b64urlEncode(new Uint8Array(32)) }, /16 bytes/],
      [{ auth: "not base64!" }, /base64url/],
    ];
    for (const [override, reason] of cases) {
      await expect(parsePushKeys({ ...keys, ...override })).rejects.toThrow(reason);
    }
  });
});

describe("push endpoints", () => {
  it("accepts the known push services", () => {
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
      "https://web.push.apple.com/QGuQyavXutnMH",
      "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA",
      "https://fcm.googleapis.com:443/fcm/send/x",
    ]) {
      expect(checkEndpoint(endpoint).protocol).toBe("https:");
    }
  });

  it("refuses everything else", () => {
    const refused: [unknown, RegExp][] = [
      ["http://fcm.googleapis.com/fcm/send/x", /https/],
      ["https://fcm.googleapis.com:8443/fcm/send/x", /default port/],
      ["https://user:pw@fcm.googleapis.com/fcm/send/x", /credentials/],
      ["https://evil.example/fcm/send/x", /known push service/],
      ["https://fcm.googleapis.com.evil.example/x", /known push service/],
      ["https://evilfcm.googleapis.com/x", /known push service/],
      ["https://push.apple.com/x", /known push service/],
      ["https://notpush.apple.com/x", /known push service/],
      ["https://evil.example/?.push.apple.com", /known push service/],
      ["https://localhost/x", /known push service/],
      ["https://127.0.0.1/x", /known push service/],
      ["https://169.254.169.254/latest/meta-data", /known push service/],
      ["https://[::1]/x", /known push service/],
      ["file:///etc/passwd", /https/],
      ["javascript:alert(1)", /https/],
      ["not a url", /a URL/],
      ["", /a URL/],
      [42, /a URL/],
      [`https://fcm.googleapis.com/${"a".repeat(2100)}`, /a URL/],
    ];
    for (const [endpoint, reason] of refused) expect(() => checkEndpoint(endpoint), String(endpoint)).toThrow(reason);
  });
});

async function testVapidKey() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d });
}

describe("VAPID", () => {
  it("parses a P-256 private JWK and derives the public key; refuses anything else", async () => {
    const secret = await testVapidKey();
    const key = parseVapidKey(secret)!;
    const jwk = JSON.parse(secret);
    expect(key.publicKey).toBe(b64urlEncode(new Uint8Array([4, ...b64urlDecode(jwk.x), ...b64urlDecode(jwk.y)])));
    expect(b64urlDecode(key.publicKey)).toHaveLength(65);
    for (const bad of [undefined, "", "not json", "{}", JSON.stringify({ ...jwk, crv: "P-384" }), JSON.stringify({ ...jwk, d: undefined }), JSON.stringify({ ...jwk, kty: "RSA" }), JSON.stringify({ ...jwk, d: "AAAA" })]) {
      expect(parseVapidKey(bad)).toBeNull();
    }
  });

  it("checks the subject", () => {
    for (const ok of ["mailto:owner@kite.example", "https://kite.example", "https://kite.example/contact"]) expect(validVapidSubject(ok), ok).toBe(true);
    for (const bad of [undefined, "", "owner@kite.example", "http://kite.example", "mailto:", "ftp://kite.example", "https://kite example"]) {
      expect(validVapidSubject(bad), String(bad)).toBe(false);
    }
  });

  it("signs an ES256 JWT for the push service's origin with sub and an exp within 24 hours", async () => {
    const key = parseVapidKey(await testVapidKey())!;
    const now = Date.now();
    const header = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", key, "mailto:owner@kite.example", now);
    const match = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(header)!;
    expect(match).not.toBeNull();
    const [, jwt, k] = match;
    expect(k).toBe(key.publicKey);
    expect(decodeProtectedHeader(jwt!)).toEqual({ typ: "JWT", alg: "ES256" });
    // Verified with the public key alone, rebuilt from k=, as a push service does.
    const raw = b64urlDecode(k!);
    const publicKey = await importJWK({ kty: "EC", crv: "P-256", x: b64urlEncode(raw.slice(1, 33)), y: b64urlEncode(raw.slice(33)) }, "ES256");
    const { payload } = await jwtVerify(jwt!, publicKey, { audience: "https://fcm.googleapis.com" });
    expect(payload.sub).toBe("mailto:owner@kite.example");
    expect(payload.exp! * 1000).toBeGreaterThan(now);
    expect(payload.exp! * 1000 - now).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
    expect(header).not.toContain(JSON.parse(JSON.stringify(key.privateJwk)).d);
  });

  it("reuses a token per push service for hours (Apple: at most one new JWT an hour), then renews it", async () => {
    const key = parseVapidKey(await testVapidKey())!;
    const subject = "mailto:owner@kite.example";
    const t0 = Date.now();
    const first = await vapidAuthorization("https://web.push.apple.com/a", key, subject, t0);
    expect(await vapidAuthorization("https://web.push.apple.com/b", key, subject, t0 + 60 * 60 * 1000)).toBe(first);
    expect(await vapidAuthorization("https://fcm.googleapis.com/x", key, subject, t0)).not.toBe(first);
    expect(await vapidAuthorization("https://web.push.apple.com/a", key, subject, t0 + 11.5 * 60 * 60 * 1000)).not.toBe(first);
  });
});

describe("push requests", () => {
  it("builds a POST with the encrypted body and the RFC 8030 headers", async () => {
    const key = parseVapidKey(await testVapidKey())!;
    const request = await buildPushRequest(
      { endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc", keys },
      { title: "Hi" },
      { key, subject: "mailto:owner@kite.example" },
      { ttl: 3600, urgency: "high", topic: "thread_abc-123" },
    );
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("manual");
    expect(request.headers.get("Content-Encoding")).toBe("aes128gcm");
    expect(request.headers.get("TTL")).toBe("3600");
    expect(request.headers.get("Urgency")).toBe("high");
    expect(request.headers.get("Topic")).toBe("thread_abc-123");
    expect(request.headers.get("Authorization")).toMatch(/^vapid t=/);
    const body = new Uint8Array(await request.arrayBuffer());
    expect(JSON.parse(await decrypt(body, RFC.uaPublic, RFC.uaPrivate, RFC.auth))).toEqual({ title: "Hi" });
  });

  it("refuses a bad topic and an endpoint off the list", async () => {
    const key = parseVapidKey(await testVapidKey())!;
    const vapid = { key, subject: "mailto:owner@kite.example" };
    await expect(buildPushRequest({ endpoint: "https://fcm.googleapis.com/x", keys }, {}, vapid, { ttl: 60, topic: "a".repeat(33) })).rejects.toThrow(/topic/);
    await expect(buildPushRequest({ endpoint: "https://fcm.googleapis.com/x", keys }, {}, vapid, { ttl: 60, topic: "has space" })).rejects.toThrow(/topic/);
    await expect(buildPushRequest({ endpoint: "https://evil.example/x", keys }, {}, vapid, { ttl: 60 })).rejects.toThrow(/known push service/);
  });

  it("reduces the answer to ok / gone / error, never following a redirect or reading the body", async () => {
    const request = new Request("https://fcm.googleapis.com/x", { method: "POST" });
    const answer = (status: number, headers: Record<string, string> = {}) => async (req: Request) => {
      expect(req.redirect).toBe("manual");
      return new Response(status === 204 ? null : "secret push service body", { status, headers });
    };
    expect(await deliver(request, answer(201))).toEqual({ ok: true, status: 201, gone: false, error: null });
    expect(await deliver(request, answer(410))).toMatchObject({ ok: false, gone: true });
    expect(await deliver(request, answer(404))).toMatchObject({ ok: false, gone: true });
    expect(await deliver(request, answer(429))).toEqual({ ok: false, status: 429, gone: false, error: "HTTP 429" });
    expect(await deliver(request, answer(302, { Location: "https://evil.example/" }))).toMatchObject({ ok: false, gone: false, error: "Redirect refused (HTTP 302)" });
    const failing = async () => {
      throw new TypeError("network down");
    };
    expect(await deliver(request, failing)).toMatchObject({ ok: false, status: 0, error: "Push service unreachable" });
  });

  it("gives up after the timeout", async () => {
    const request = new Request("https://fcm.googleapis.com/x", { method: "POST" });
    const hanging = (req: Request) =>
      new Promise<Response>((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
    expect(await deliver(request, hanging, 20)).toMatchObject({ ok: false, status: 0, error: "Timed out" });
  });
});
