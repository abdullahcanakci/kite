import { describe, expect, it, vi } from "vitest";
import { handleInbound } from "../src/email/inbound";
import { refusedImageUrl, remoteImageUrls, sniffImage } from "../src/lib/images";
import { first } from "../src/services/db";
import {
  addImageSender,
  getInlineImage,
  getRemoteImage,
  imageCachePrefix,
  listImageSenders,
  MAX_IMAGE_BYTES,
  MAX_REMOTE_IMAGES,
  PROXY_USER_AGENT,
  removeImageSender,
} from "../src/services/images";
import type { MessageBody, MessageRow } from "../src/services/messages";
import { deleteProject } from "../src/services/projects";
import { call, json } from "./api-helpers";
import table from "./fixtures/image-urls.json";
import { agent, appError, env, makeProject, owner } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";

/** A 1x1 PNG, a GIF header and an SVG, as base64 and bytes. */
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG = Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0));
const GIF = new TextEncoder().encode("GIF89a\u0001\u0000\u0001\u0000\u0000\u0000\u0000;");
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><image href="https://tracker.example/x.png"/></svg>';
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** Delivers a message to a new project and returns its stored row. */
async function receive(options: Parameters<typeof rawMessage>[0]) {
  const { project } = await makeProject();
  const to = `hello@${project.domain}`;
  await handleInbound(fakeEmail(rawMessage({ to, ...options }), { to }), env);
  const row = await first<MessageRow>(env.DB, "SELECT * FROM messages WHERE project_id = ?", project.id);
  return { project, row: row! };
}

const embedded = () =>
  receive({
    html: '<p>Logo</p><img src="cid:logo@customer.example"><img src="cid:liar@customer.example"><img src="cid:svg@customer.example">',
    inline: [
      { contentId: "<logo@customer.example>", type: "image/png", base64: PNG_BASE64, disposition: 'inline; filename="logo.png"' },
      // Declares JPEG, is a GIF: the bytes decide.
      { contentId: "<liar@customer.example>", type: "image/jpeg", base64: toBase64(GIF) },
      { contentId: "<svg@customer.example>", type: "image/svg+xml", base64: btoa(SVG) },
    ],
  });

describe("sniffImage", () => {
  it("knows png, jpeg, gif and webp by their bytes, and nothing else", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(GIF)).toBe("image/gif");
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe("image/jpeg");
    expect(sniffImage(new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode(SVG))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("<!doctype html><img src=x>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("BM...."))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });
});

describe("inline images at ingest", () => {
  it("records the embedded raster images in the body JSON, by sniffed type", async () => {
    const { row } = await embedded();
    const body = await (await env.MAIL.get(row.body_key!))!.json<MessageBody>();
    expect(body.inline).toEqual([
      { cid: "logo@customer.example", type: "image/png", size: PNG.length },
      { cid: "liar@customer.example", type: "image/gif", size: GIF.length },
    ]);
  });
});

describe("getInlineImage", () => {
  it("returns an embedded image by Content-ID, with or without brackets", async () => {
    const { row } = await embedded();
    const image = await getInlineImage(env, owner(), row.id, "logo@customer.example");
    expect(image.type).toBe("image/png");
    expect([...image.bytes]).toEqual([...PNG]);
    expect((await getInlineImage(env, owner(), row.id, "<logo@customer.example>")).type).toBe("image/png");
    // Some mailers change the case between the HTML and the header.
    expect((await getInlineImage(env, owner(), row.id, "LOGO@customer.example")).type).toBe("image/png");
  });

  it("goes by the bytes, not the declared Content-Type", async () => {
    const { row } = await embedded();
    expect((await getInlineImage(env, owner(), row.id, "liar@customer.example")).type).toBe("image/gif");
  });

  it("refuses SVG and anything else that is not a raster image", async () => {
    const { row } = await embedded();
    const error = await appError(getInlineImage(env, owner(), row.id, "svg@customer.example"));
    expect([error.status, error.code]).toEqual([415, "not_an_image"]);
  });

  it("is a 404 for an unknown Content-ID or message", async () => {
    const { row } = await embedded();
    expect((await appError(getInlineImage(env, owner(), row.id, "nope@customer.example"))).status).toBe(404);
    expect((await appError(getInlineImage(env, owner(), "no-such-message", "logo@customer.example"))).status).toBe(404);
  });

  it("is a 404 for a Content-ID that only another message (in another project) has", async () => {
    const { row: other } = await embedded();
    const { row } = await receive({ html: "<p>No images</p>" });
    expect(row.project_id).not.toBe(other.project_id);
    expect((await appError(getInlineImage(env, owner(), row.id, "logo@customer.example"))).status).toBe(404);
  });

  it("refuses agents, even with email_read in the project", async () => {
    const { project, row } = await embedded();
    const reader = agent({ [project.id]: { permissions: ["email_read"] } });
    expect((await appError(getInlineImage(env, reader, row.id, "logo@customer.example"))).status).toBe(403);
    expect((await appError(getInlineImage(env, agent(), row.id, "logo@customer.example"))).status).toBe(403);
  });

  it("refuses control characters and over-long Content-IDs", async () => {
    const { row } = await embedded();
    expect((await appError(getInlineImage(env, owner(), row.id, "logo\r\n@customer.example"))).status).toBe(400);
    expect((await appError(getInlineImage(env, owner(), row.id, `${"a".repeat(501)}@x`))).status).toBe(400);
  });

  it("refuses an image over 5 MB", async () => {
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG.subarray(0, 8));
    let binary = "";
    for (let i = 0; i < big.length; i += 0x8000) binary += String.fromCharCode(...big.subarray(i, i + 0x8000));
    const base64 = btoa(binary).replace(/.{76}/g, "$&\r\n");
    const { row } = await receive({ html: '<img src="cid:big@customer.example">', inline: [{ contentId: "<big@customer.example>", type: "image/png", base64 }] });
    const error = await appError(getInlineImage(env, owner(), row.id, "big@customer.example"));
    expect([error.status, error.code]).toEqual([413, "image_too_large"]);
  });
});

describe("remoteImageUrls and the panel agree (test/fixtures/image-urls.json)", () => {
  for (const testCase of table.cases) {
    it(testCase.name, async () => {
      expect(await remoteImageUrls(testCase.html)).toEqual(testCase.allowed);
      for (const url of testCase.requested) expect(testCase.allowed).toContain(url);
    });
  }

  it("reads a <style> block that arrives in several chunks", async () => {
    const css = `${".x{color:red}".repeat(2000)} .a{background:url(https://img.example/late.png)}`;
    expect(await remoteImageUrls(`<style>${css}</style>`)).toEqual(["https://img.example/late.png"]);
  });
});

describe("refusedImageUrl", () => {
  const refused = (url: string) => refusedImageUrl(new URL(url));

  it("allows public http and https hosts on default ports", () => {
    expect(refused("https://img.example/a.png")).toBeNull();
    expect(refused("http://img.example:80/a.png")).toBeNull();
    expect(refused("https://img.example:443/a.png")).toBeNull();
    expect(refused("https://93.184.215.14/a.png")).toBeNull();
  });

  it("refuses private, loopback, link-local, CGNAT and metadata addresses, however they are written", () => {
    for (const url of [
      "http://127.0.0.1/",
      "http://127.1/",
      "http://0x7f.0.0.1/",
      "http://2130706433/",
      "http://0.0.0.0/",
      "http://10.1.2.3/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://224.0.0.1/",
      "http://192.0.2.10/",
      "http://203.0.113.5/",
      "http://198.51.100.7/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[fd00::1]/",
    ]) {
      expect(refused(url), url).not.toBeNull();
    }
  });

  it("refuses local names, single labels, credentials, odd ports and other schemes", () => {
    for (const url of [
      "http://localhost/",
      "http://LOCALHOST./",
      "http://printer.local/",
      "http://metadata.internal/",
      "http://router.home.arpa/",
      "http://intranet/",
      "https://user:pass@img.example/a.png",
      "https://user@img.example/a.png",
      "https://img.example:8443/a.png",
      "http://img.example:8080/a.png",
      "ftp://img.example/a.png",
      "file:///etc/passwd",
    ]) {
      expect(refused(url), url).not.toBeNull();
    }
  });
});

/** A stubbed fetch: answers by URL and records every request. */
function fakeFetch(answers: Record<string, () => Response>) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    requests.push({ url, init });
    const answer = answers[url];
    return answer ? answer() : new Response("not found", { status: 404 });
  });
  return { fetcher: fetcher as unknown as typeof fetch, requests };
}

const png = () => new Response(PNG, { headers: { "Content-Type": "text/html" } });

const remote = (html: string) => receive({ html });

describe("getRemoteImage", () => {
  it("fetches an image the message refers to, sends no cookie, authorization or referer, and caches it", async () => {
    const { project, row } = await remote('<img src="https://img.example/a.png?x=1&amp;y=2">');
    const { fetcher, requests } = fakeFetch({ "https://img.example/a.png?x=1&y=2": png });
    const image = await getRemoteImage(env, owner(), row.id, "https://img.example/a.png?x=1&y=2", { fetch: fetcher });
    // The declared text/html is ignored; the bytes are a PNG.
    expect(image.type).toBe("image/png");
    expect(requests).toHaveLength(1);
    const headers = new Headers(requests[0]!.init.headers);
    expect(headers.get("User-Agent")).toBe(PROXY_USER_AGENT);
    expect(headers.get("Accept")).toBe("image/*");
    for (const name of ["Cookie", "Authorization", "Referer", "Cf-Access-Jwt-Assertion"]) expect(headers.has(name)).toBe(false);
    expect(requests[0]!.init.redirect).toBe("manual");
    expect("credentials" in requests[0]!.init).toBe(false);

    // Opening the message again does not fetch again.
    const again = await getRemoteImage(env, owner(), row.id, "https://img.example/a.png?x=1&y=2", { fetch: fetcher });
    expect([...again.bytes]).toEqual([...PNG]);
    expect(requests).toHaveLength(1);
    const listed = await env.MAIL.list({ prefix: imageCachePrefix(project.id, row.id) });
    expect(listed.objects).toHaveLength(1);
  });

  it("refuses a URL that is not an image in that message: not an open proxy", async () => {
    const { row } = await remote('<img src="https://img.example/a.png"><a href="https://site.example/page">link</a>');
    const other = await remote('<img src="https://img.example/other.png">');
    const { fetcher, requests } = fakeFetch({});
    for (const url of ["https://img.example/b.png", "https://site.example/page", "https://img.example/other.png"]) {
      expect((await appError(getRemoteImage(env, owner(), row.id, url, { fetch: fetcher }))).status, url).toBe(404);
    }
    expect((await appError(getRemoteImage(env, owner(), other.row.id, "https://img.example/a.png", { fetch: fetcher }))).status).toBe(404);
    expect((await appError(getRemoteImage(env, owner(), row.id, "/relative.png", { fetch: fetcher }))).status).toBe(400);
    expect((await appError(getRemoteImage(env, owner(), row.id, `https://img.example/${"a".repeat(2100)}`, { fetch: fetcher }))).status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it("refuses IP, localhost, credential and odd-port URLs even when the message names them", async () => {
    const urls = ["http://127.0.0.1/a.png", "http://localhost/a.png", "https://user:pw@img.example/a.png", "https://img.example:8443/a.png", "http://169.254.169.254/a.png"];
    const { row } = await remote(urls.map((url) => `<img src="${url}">`).join(""));
    const { fetcher, requests } = fakeFetch({});
    for (const url of urls) {
      const error = await appError(getRemoteImage(env, owner(), row.id, url, { fetch: fetcher }));
      expect([error.status, error.code], url).toEqual([422, "image_refused"]);
    }
    expect(requests).toHaveLength(0);
  });

  it("follows up to 3 redirects, each checked, and refuses a redirect to a refused host", async () => {
    const { row } = await remote('<img src="https://img.example/r.png"><img src="https://img.example/evil.png"><img src="https://img.example/loop.png">');
    const redirect = (to: string) => () => new Response(null, { status: 302, headers: { Location: to } });
    const { fetcher, requests } = fakeFetch({
      "https://img.example/r.png": redirect("/r2.png"),
      "https://img.example/r2.png": redirect("https://cdn.example/final.png"),
      "https://cdn.example/final.png": png,
      "https://img.example/evil.png": redirect("http://169.254.169.254/latest/meta-data/"),
      "https://img.example/loop.png": redirect("https://img.example/loop.png"),
    });
    expect((await getRemoteImage(env, owner(), row.id, "https://img.example/r.png", { fetch: fetcher })).type).toBe("image/png");
    expect(requests.map((r) => r.url)).toEqual(["https://img.example/r.png", "https://img.example/r2.png", "https://cdn.example/final.png"]);

    const evil = await appError(getRemoteImage(env, owner(), row.id, "https://img.example/evil.png", { fetch: fetcher }));
    expect([evil.status, evil.code]).toEqual([422, "image_refused"]);
    expect(requests.some((r) => r.url.includes("169.254"))).toBe(false);

    requests.length = 0;
    const loop = await appError(getRemoteImage(env, owner(), row.id, "https://img.example/loop.png", { fetch: fetcher }));
    expect(loop.status).toBe(502);
    expect(requests).toHaveLength(4);
  });

  it("refuses non-images and SVG whatever their declared type, and caches nothing", async () => {
    const { project, row } = await remote('<img src="https://img.example/page.png"><img src="https://img.example/vector.png">');
    const { fetcher } = fakeFetch({
      "https://img.example/page.png": () => new Response("<!doctype html><script>x</script>", { headers: { "Content-Type": "image/png" } }),
      "https://img.example/vector.png": () => new Response(SVG, { headers: { "Content-Type": "image/png" } }),
    });
    for (const url of ["https://img.example/page.png", "https://img.example/vector.png"]) {
      const error = await appError(getRemoteImage(env, owner(), row.id, url, { fetch: fetcher }));
      expect([error.status, error.code], url).toEqual([415, "not_an_image"]);
    }
    expect((await env.MAIL.list({ prefix: imageCachePrefix(project.id, row.id) })).objects).toHaveLength(0);
  });

  it("stops reading an image past 5 MB, whatever Content-Length says", async () => {
    const { row } = await remote('<img src="https://img.example/huge.png">');
    let pulled = 0;
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set(PNG.subarray(0, 8));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk.slice());
        if (pulled > 50) controller.close();
      },
    });
    const { fetcher } = fakeFetch({ "https://img.example/huge.png": () => new Response(stream) });
    const error = await appError(getRemoteImage(env, owner(), row.id, "https://img.example/huge.png", { fetch: fetcher }));
    expect([error.status, error.code]).toEqual([413, "image_too_large"]);
    expect(pulled).toBeLessThan(10);
  });

  it("cuts off a host that never finishes sending, at the timeout", async () => {
    const { project, row } = await remote('<img src="https://img.example/drip.png">');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG.subarray(0, 8));
        // ...and nothing more, ever.
      },
    });
    const { fetcher } = fakeFetch({ "https://img.example/drip.png": () => new Response(stream) });
    const started = Date.now();
    const error = await appError(getRemoteImage(env, owner(), row.id, "https://img.example/drip.png", { fetch: fetcher, timeoutMs: 50 }));
    expect([error.status, error.code]).toEqual([504, "image_timeout"]);
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await env.MAIL.list({ prefix: imageCachePrefix(project.id, row.id) })).objects).toHaveLength(0);
  });

  it("reports a host error and a timeout without caching", async () => {
    const { row } = await remote('<img src="https://img.example/gone.png"><img src="https://img.example/slow.png">');
    const fetcher = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("gone.png")) return new Response("gone", { status: 410 });
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as typeof fetch;
    expect((await appError(getRemoteImage(env, owner(), row.id, "https://img.example/gone.png", { fetch: fetcher }))).code).toBe("image_fetch_failed");
    const slow = await appError(getRemoteImage(env, owner(), row.id, "https://img.example/slow.png", { fetch: fetcher }));
    expect([slow.status, slow.code]).toEqual([504, "image_timeout"]);
  });

  it(`fetches at most ${MAX_REMOTE_IMAGES} distinct images for one message`, async () => {
    const urls = Array.from({ length: MAX_REMOTE_IMAGES + 1 }, (_, i) => `https://img.example/${i}.png`);
    const { row } = await remote(urls.map((url) => `<img src="${url}">`).join(""));
    const { fetcher } = fakeFetch(Object.fromEntries(urls.map((url) => [url, png])));
    for (const url of urls.slice(0, MAX_REMOTE_IMAGES)) await getRemoteImage(env, owner(), row.id, url, { fetch: fetcher });
    const error = await appError(getRemoteImage(env, owner(), row.id, urls[MAX_REMOTE_IMAGES]!, { fetch: fetcher }));
    expect([error.status, error.code]).toEqual([429, "image_limit"]);
    // Images already fetched still load.
    expect((await getRemoteImage(env, owner(), row.id, urls[0]!, { fetch: fetcher })).type).toBe("image/png");
  });

  it("refuses agents", async () => {
    const { project, row } = await remote('<img src="https://img.example/a.png">');
    const reader = agent({ [project.id]: { permissions: ["email_read"] } });
    const { fetcher, requests } = fakeFetch({ "https://img.example/a.png": png });
    expect((await appError(getRemoteImage(env, reader, row.id, "https://img.example/a.png", { fetch: fetcher }))).status).toBe(403);
    expect(requests).toHaveLength(0);
  });

  it("is removed with its project", async () => {
    const { project, row } = await remote('<img src="https://img.example/a.png">');
    const { fetcher } = fakeFetch({ "https://img.example/a.png": png });
    await getRemoteImage(env, owner(), row.id, "https://img.example/a.png", { fetch: fetcher });
    expect((await env.MAIL.list({ prefix: `cache/${project.id}/` })).objects).toHaveLength(1);
    await deleteProject(env, owner(), project.id);
    expect((await env.MAIL.list({ prefix: `cache/${project.id}/` })).objects).toHaveLength(0);
  });
});

describe("image senders", () => {
  it("adds (normalised, once), lists and removes senders per project; owner only", async () => {
    const { project } = await makeProject();
    const { project: other } = await makeProject();
    const added = await addImageSender(env, owner(), project.id, { address: " News@Shop.Example " });
    expect(added).toMatchObject({ project_id: project.id, address: "news@shop.example" });
    await addImageSender(env, owner(), project.id, { address: "news@shop.example" });
    expect((await listImageSenders(env, owner(), project.id)).map((s) => s.address)).toEqual(["news@shop.example"]);
    expect(await listImageSenders(env, owner(), other.id)).toEqual([]);

    const reader = agent({ [project.id]: { permissions: ["email_read"] } });
    expect((await appError(listImageSenders(env, reader, project.id))).status).toBe(403);
    expect((await appError(addImageSender(env, reader, project.id, { address: "x@shop.example" }))).status).toBe(403);
    expect((await appError(addImageSender(env, owner(), project.id, { address: "not an address" }))).status).toBe(400);
    expect((await appError(addImageSender(env, owner(), "no-such-project", { address: "x@shop.example" }))).status).toBe(404);

    await removeImageSender(env, owner(), project.id, "news@shop.example");
    expect(await listImageSenders(env, owner(), project.id)).toEqual([]);
    expect((await appError(removeImageSender(env, owner(), project.id, "news@shop.example"))).status).toBe(404);
  });

  it("go away with their project", async () => {
    const { project } = await makeProject();
    await addImageSender(env, owner(), project.id, { address: "news@shop.example" });
    await deleteProject(env, owner(), project.id);
    expect(await first(env.DB, "SELECT 1 FROM image_senders WHERE project_id = ?", project.id)).toBeNull();
  });
});

describe("image routes", () => {
  it("serves an inline image with hardened headers", async () => {
    const { row } = await embedded();
    const response = await call(`/api/messages/${row.id}/inline/${encodeURIComponent("logo@customer.example")}`);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "x-content-type-options": "nosniff",
      "content-disposition": 'inline; filename="image.png"',
      "cache-control": "private, max-age=86400, immutable",
      "cross-origin-resource-policy": "same-origin",
      "content-security-policy": "default-src 'none'; sandbox",
    });
  });

  it("serves the sniffed type, refuses SVG, and answers 404 for an unknown cid", async () => {
    const { row } = await embedded();
    const liar = await call(`/api/messages/${row.id}/inline/liar%40customer.example`);
    expect(liar.headers.get("Content-Type")).toBe("image/gif");
    await liar.arrayBuffer();
    const svg = await json(`/api/messages/${row.id}/inline/svg%40customer.example`);
    expect([svg.status, svg.body.error.code]).toEqual([415, "not_an_image"]);
    expect(svg.response.headers.get("Cache-Control")).toBe("no-store");
    expect((await json(`/api/messages/${row.id}/inline/nope%40customer.example`)).status).toBe(404);
  });

  it("needs Access, and refuses a request another site started", async () => {
    const { row } = await embedded();
    expect((await call(`/api/messages/${row.id}/inline/logo%40customer.example`, { auth: false })).status).toBe(401);
    const cross = await json(`/api/messages/${row.id}/inline/logo%40customer.example`, { headers: { "Sec-Fetch-Site": "cross-site" } });
    expect([cross.status, cross.body.error.code]).toEqual([403, "cross_origin"]);
    const same = await call(`/api/messages/${row.id}/inline/logo%40customer.example`, { headers: { "Sec-Fetch-Site": "same-origin" } });
    expect(same.status).toBe(200);
    await same.arrayBuffer();
  });

  it("refuses a remote image that is not in the message, before fetching anything", async () => {
    const { row } = await remote('<img src="https://img.example/a.png">');
    const response = await json(`/api/messages/${row.id}/remote-image?url=${encodeURIComponent("https://elsewhere.example/x.png")}`);
    expect(response.status).toBe(404);
    expect((await json(`/api/messages/${row.id}/remote-image`)).status).toBe(400);
  });

  it("serves a proxied remote image with the same hardened headers", async () => {
    const { row } = await remote('<img src="https://img.example/route.png">');
    const { fetcher, requests } = fakeFetch({ "https://img.example/route.png": png });
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(fetcher);
    try {
      const response = await call(`/api/messages/${row.id}/remote-image?url=${encodeURIComponent("https://img.example/route.png")}`);
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
      expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
      // The owner's Access token never reaches the image host.
      expect(new Headers(requests[0]!.init.headers).has("Cf-Access-Jwt-Assertion")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("lists, adds and removes image senders", async () => {
    const { project } = await makeProject();
    const added = await json(`/api/projects/${project.id}/image-senders`, { method: "POST", body: { address: "news@shop.example" } });
    expect(added.status).toBe(201);
    expect(added.body.sender.address).toBe("news@shop.example");
    expect((await json(`/api/projects/${project.id}/image-senders`)).body.senders).toHaveLength(1);
    const removed = await call(`/api/projects/${project.id}/image-senders/${encodeURIComponent("news@shop.example")}`, { method: "DELETE" });
    expect(removed.status).toBe(204);
    expect((await json(`/api/projects/${project.id}/image-senders`)).body.senders).toEqual([]);
  });
});
