import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import table from "../../test/fixtures/image-urls.json";
import { cidKey, collectImages, FRAME_CSP, FRAME_SANDBOX, prepareHtml } from "../src/components/messageHtml";
import { clearImageCache } from "../src/components/messageImages";
import { baseRoutes, detail, mockApi, projectA, projectDetail, renderApp, summary } from "./utils";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_DATA = `data:image/png;base64,${PNG_BASE64}`;
const pngResponse = () =>
  new Response(Uint8Array.from(atob(PNG_BASE64), (c) => c.charCodeAt(0)), { headers: { "Content-Type": "image/png" } });

/** The rewritten body, parsed again (inert) for assertions. */
const body = (doc: string) => new DOMParser().parseFromString(doc, "text/html").body;

beforeEach(() => clearImageCache());

describe("collectImages and the Worker agree (test/fixtures/image-urls.json)", () => {
  for (const testCase of table.cases) {
    it(testCase.name, () => {
      expect(collectImages(testCase.html).remote).toEqual(testCase.requested);
    });
  }

  it("lists cid: references by key, from src, srcset, background and CSS, each once", () => {
    const html = [
      '<img src="cid:a@x.example"><img srcset="cid:b@x.example 2x"><table background="cid:c@x.example"></table>',
      '<div style="background:url(cid:d@x.example)"></div><style>.e{background:url("cid:%3Ce@x.example%3E")}</style><img src="CID:a@x.example">',
    ].join("");
    expect(collectImages(html).cids).toEqual(["cid:a@x.example", "cid:b@x.example", "cid:c@x.example", "cid:d@x.example", "cid:e@x.example"]);
  });
});

describe("cidKey", () => {
  it("percent-decodes, drops brackets, and refuses control characters and long ids", () => {
    expect(cidKey(" cid:logo%40x.example ")).toBe("cid:logo@x.example");
    expect(cidKey("cid:<logo@x.example>")).toBe("cid:logo@x.example");
    expect(cidKey("cid:%E0%A4%A")).toBe("cid:%E0%A4%A");
    expect(cidKey("cid:a%0Ab")).toBeNull();
    expect(cidKey("cid:a\u0001b")).toBeNull();
    expect(cidKey(`cid:${"a".repeat(501)}`)).toBeNull();
    expect(cidKey("cid:")).toBeNull();
    expect(cidKey("https://x.example/a.png")).toBeNull();
  });
});

describe("prepareHtml with fetched images", () => {
  it("puts embedded images in as data: URLs in src, srcset, background and CSS", () => {
    const images = new Map([
      ["cid:a@x.example", PNG_DATA],
      ["cid:b@x.example", PNG_DATA],
      ["cid:c@x.example", PNG_DATA],
      ["cid:d@x.example", PNG_DATA],
      ["cid:e@x.example", PNG_DATA],
    ]);
    const { doc, blocked } = prepareHtml(
      '<style>.e{background:url("cid:e@x.example")}</style><img src="cid:a@x.example" width="120" height="40"><img srcset="cid:b@x.example 2x"><table background="cid:c@x.example"><tr><td style="background:url(cid:d@x.example)">x</td></tr></table>',
      { images },
    );
    const result = body(doc);
    const [a, b] = [...result.querySelectorAll("img")];
    expect(a!.getAttribute("src")).toBe(PNG_DATA);
    expect([a!.getAttribute("width"), a!.getAttribute("height")]).toEqual(["120", "40"]);
    expect(b!.getAttribute("src")).toBe(PNG_DATA);
    expect(b!.hasAttribute("srcset")).toBe(false);
    expect(result.querySelector("table")!.getAttribute("background")).toBe(PNG_DATA);
    expect(result.querySelector("td")!.getAttribute("style")).toBe(`background:url("${PNG_DATA}")`);
    expect(doc).toContain(`.e{background:url("${PNG_DATA}")}`);
    // The only cid: left is the one in the frame's own CSP.
    expect(doc.replace(FRAME_CSP, "")).not.toContain("cid:");
    expect(blocked).toBe(0);
    // The frame's CSP is the same as ever.
    expect(doc).toContain(`content="${FRAME_CSP}"`);
  });

  it("shows a failed embedded image as its alt text, and one still loading as an empty box", () => {
    const { doc } = prepareHtml('<img src="cid:gone@x.example" alt="Logo"><img src="cid:later@x.example" width="10">', {
      images: new Map([["cid:gone@x.example", null]]),
    });
    const [gone, later] = [...body(doc).querySelectorAll("img")];
    expect(gone!.hasAttribute("src")).toBe(false);
    expect(gone!.getAttribute("alt")).toBe("Logo");
    expect(gone!.hasAttribute("data-kite-missing")).toBe(true);
    expect(later!.hasAttribute("src")).toBe(false);
    expect(later!.hasAttribute("data-kite-missing")).toBe(false);
    expect(later!.getAttribute("width")).toBe("10");
  });

  it("a hostile Content-ID never reaches the frame: it is only a lookup key", () => {
    const hostile = `cid:x"><script>alert(1)</script><img src="https://tracker.example/p.gif`;
    const html = `<img src='${hostile}' alt="Logo"><div style="background:url('cid:y&quot;);background:url(https://tracker.example/q.gif')">t</div>`;
    const refs = collectImages(html);
    expect(refs.remote).toEqual([]);
    for (const map of [new Map(refs.cids.map((key) => [key, PNG_DATA])), new Map<string, string | null>()]) {
      const { doc } = prepareHtml(html, { images: map });
      const result = body(doc);
      expect(result.querySelector("script")).toBeNull();
      const images = [...result.querySelectorAll("img")];
      expect(images).toHaveLength(1);
      // The attribute holds our data: URL or nothing, never the Content-ID or anything from it.
      const src = images[0]!.getAttribute("src");
      expect(src === null || src === PNG_DATA).toBe(true);
      expect(doc).not.toContain("tracker.example");
      expect(doc).not.toContain("alert(1)");
    }
  });

  it("keeps a data: src and blocks its remote srcset, shown or not", () => {
    const html = '<img src="data:image/png;base64,AAAA" srcset="https://img.example/2x.png 2x">';
    expect(collectImages(html).remote).toEqual([]);
    for (const remoteImages of ["block", "show"] as const) {
      const { doc, blocked } = prepareHtml(html, { images: new Map([["https://img.example/2x.png", PNG_DATA]]), remoteImages });
      const image = body(doc).querySelector("img")!;
      expect(image.getAttribute("src")).toBe("data:image/png;base64,AAAA");
      expect(image.hasAttribute("srcset")).toBe(false);
      expect(blocked).toBe(1);
    }
  });

  it("puts in remote images only when shown, keeps width and height, and shows alt text for a failed one", () => {
    const html =
      '<img src="https://img.example/a.png" width="200" height="50" alt="Banner"><img src="https://img.example/b.png" alt="Pixel"><video src="https://img.example/v.mp4"></video>';
    const images = new Map([
      ["https://img.example/a.png", PNG_DATA],
      ["https://img.example/b.png", null],
    ]);
    const hidden = prepareHtml(html, { images, remoteImages: "block" });
    expect(hidden.doc).not.toContain(PNG_DATA);
    expect(hidden.doc).not.toContain("img.example");
    expect(hidden.blocked).toBe(3);

    const shown = prepareHtml(html, { images, remoteImages: "show" });
    const [a, b] = [...body(shown.doc).querySelectorAll("img")];
    expect(a!.getAttribute("src")).toBe(PNG_DATA);
    expect([a!.getAttribute("width"), a!.getAttribute("height")]).toEqual(["200", "50"]);
    expect(b!.getAttribute("alt")).toBe("Pixel");
    expect(b!.hasAttribute("src")).toBe(false);
    // Only the video is still blocked; nothing in the frame points outside it.
    expect(shown.blocked).toBe(1);
    expect(shown.doc).not.toContain("img.example");
  });
});

/** A received message with the given HTML, as the API returns it. */
function received(html: string, over: Parameters<typeof detail>[0] = {}) {
  return detail({ body: { subject: "s", text: "Hi", html, attachments: [], inline: [] }, ...over });
}

const routesFor = (message: ReturnType<typeof detail>, extra: Parameters<typeof mockApi>[0] = {}) => ({
  ...baseRoutes,
  "GET /api/projects": { body: { projects: [projectA] } },
  "GET /api/messages\\?direction=in&limit=50": { body: { messages: [summary()], next_cursor: null } },
  "GET /api/messages\\?thread_id=th1&limit=50": { body: { messages: [summary()], next_cursor: null } },
  "GET /api/messages/m1": { body: { message } },
  ...extra,
});

const srcdoc = () => document.querySelector("iframe")?.getAttribute("srcdoc") ?? "";

describe("images in the reading pane", () => {
  it("shows embedded images without a click, fetched by the panel with its own credentials", async () => {
    const html = '<p>Logo:</p><img src="cid:logo@customer.example" width="120" height="40"><img src="cid:other@customer.example" alt="Other">';
    const message = detail({ body: { subject: "s", text: "Hi", html, inline: [{ cid: "logo@customer.example", type: "image/png", size: 70 }] } });
    const { calls } = mockApi(routesFor(message, { "GET /api/messages/m1/inline/logo%40customer.example": { response: pngResponse } }));
    renderApp("/inbox/m1");
    await waitFor(() => expect(srcdoc()).toContain(PNG_DATA));
    const fetched = calls.filter((call) => call.path.includes("/inline/"));
    // Only the part the message has; the other is shown as missing without asking.
    expect(fetched.map((call) => call.path)).toEqual(["/api/messages/m1/inline/logo%40customer.example"]);
    expect(fetched[0]!.credentials).toBe("same-origin");
    const [logo, other] = [...body(srcdoc()).querySelectorAll("img")];
    expect([logo!.getAttribute("width"), logo!.getAttribute("height")]).toEqual(["120", "40"]);
    expect(other!.getAttribute("alt")).toBe("Other");
    expect(screen.queryByRole("button", { name: "Show images" })).toBeNull();
    expect(document.querySelector("iframe")!.getAttribute("sandbox")).toBe(FRAME_SANDBOX);
  });

  it("loads remote images through the API only after Show images, and offers to always show them", async () => {
    const message = received('<img src="https://img.example/a.png?x=1&amp;y=2" width="10" height="10" alt="Logo"><img src="https://img.example/gone.png" alt="Gone">');
    const { calls } = mockApi(
      routesFor(message, {
        "GET /api/messages/m1/remote-image\\?url=https%3A%2F%2Fimg.example%2Fa.png%3Fx%3D1%26y%3D2": { response: pngResponse },
        "GET /api/messages/m1/remote-image\\?url=https%3A%2F%2Fimg.example%2Fgone.png": { status: 502, body: { error: { code: "image_fetch_failed", message: "x" } } },
        "POST /api/projects/p1/image-senders": (call) => ({ status: 201, body: { sender: { project_id: "p1", address: (call.body as { address: string }).address, created_at: "2026-12-21T00:00:00.000Z" } } }),
      }),
    );
    renderApp("/inbox/m1");
    expect(await screen.findByText("2 remote images blocked")).toBeTruthy();
    expect(screen.getByText("Loading images tells the sender that you opened this message, when, and the domain Kite runs on.")).toBeTruthy();
    expect(srcdoc()).not.toContain("img.example");
    expect(calls.some((call) => call.path.includes("remote-image"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Show images" }));
    await waitFor(() => expect(srcdoc()).toContain(PNG_DATA));
    expect(calls.filter((call) => call.path.includes("remote-image"))).toHaveLength(2);
    const [logo, gone] = [...body(srcdoc()).querySelectorAll("img")];
    expect([logo!.getAttribute("width"), logo!.getAttribute("height")]).toEqual(["10", "10"]);
    expect(gone!.getAttribute("alt")).toBe("Gone");
    expect(srcdoc()).not.toContain("img.example");
    expect(screen.getByText("1 image could not be loaded")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Always show images from dana@customer.example" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/api/projects/p1/image-senders")).toBe(true));
    expect(calls.find((call) => call.method === "POST")!.body).toEqual({ address: "dana@customer.example" });
  });

  it("loads remote images without the click for a sender on the always-show list", async () => {
    const message = received('<img src="https://img.example/a.png">');
    const { calls } = mockApi(
      routesFor(message, {
        "GET /api/projects/[^/]+/image-senders": { body: { senders: [{ project_id: "p1", address: "dana@customer.example", created_at: "2026-12-21T00:00:00.000Z" }] } },
        "GET /api/messages/m1/remote-image\\?url=.*": { response: pngResponse },
      }),
    );
    renderApp("/inbox/m1");
    await waitFor(() => expect(srcdoc()).toContain(PNG_DATA));
    expect(screen.getByText("Images from this sender load automatically.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show images" })).toBeNull();
    expect(calls.some((call) => call.path.startsWith("/api/messages/m1/remote-image"))).toBe(true);
  });

  it("lists the always-show senders on the project page, warns that From can be forged, and removes one", async () => {
    const { calls } = mockApi({
      ...baseRoutes,
      "GET /api/projects": { body: { projects: [projectA] } },
      "GET /api/projects/p1": { body: { project: projectDetail() } },
      "GET /api/projects/[^/]+/image-senders": { body: { senders: [{ project_id: "p1", address: "news@shop.example", created_at: "2026-12-21T00:00:00.000Z" }] } },
      "DELETE /api/projects/p1/image-senders/news%40shop.example": { status: 204 },
    });
    renderApp("/projects/p1");
    const list = await screen.findByRole("list", { name: "Senders whose images load automatically" });
    expect(within(list).getByText("news@shop.example")).toBeTruthy();
    expect(screen.getByText(/Anyone can write a From address/)).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: "Stop loading images from news@shop.example automatically" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path === "/api/projects/p1/image-senders/news%40shop.example")).toBe(true));
  });

  it("keeps template previews blocked, with no Show images (there is no message to fetch them for)", async () => {
    const { MessageFrame } = await import("../src/components/MessageFrame");
    const { render } = await import("@testing-library/react");
    render(<MessageFrame html='<img src="https://img.example/t.png">' text="" title="Preview" size="fixed" />);
    expect(screen.getByText("1 remote image blocked")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show images" })).toBeNull();
  });
});
