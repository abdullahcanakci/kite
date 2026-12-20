import { fireEvent, render, screen } from "@testing-library/react";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FRAME_CSP, FRAME_SANDBOX, MessageFrame, prepareHtml } from "../src/components/MessageFrame";

const HOSTILE = [
  '<div id="evil-marker" onclick="steal()">Hello</div>',
  "<script>window.pwned = true</script>",
  '<img src="https://tracker.example/pixel.gif" onerror="steal()">',
  '<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline">',
  '<a href="https://site.example/offer">Offer</a>',
  '<a href="javascript:alert(1)">Click</a>',
  '<meta http-equiv="refresh" content="0;url=https://phish.example">',
  '<form action="https://phish.example"><input name="password"></form>',
].join("");

function frame(): HTMLIFrameElement {
  const element = document.querySelector("iframe");
  if (!element) throw new Error("no iframe");
  return element;
}

describe("MessageFrame", () => {
  it("renders HTML only in a sandboxed iframe without scripts, same origin or forms", () => {
    render(<MessageFrame html={HOSTILE} text="Hello" title="Message body" />);
    expect(frame().getAttribute("sandbox")).toBe(FRAME_SANDBOX);
    expect(frame().getAttribute("title")).toBe("Message body");
  });

  it("never puts message HTML in the panel's DOM", () => {
    const { container } = render(<MessageFrame html={HOSTILE} text="Hello" title="Message body" />);
    expect(document.getElementById("evil-marker")).toBeNull();
    expect(container.querySelector("script, form, meta, [onclick], [onerror]")).toBeNull();
    expect(document.querySelectorAll("script")).toHaveLength(0);
    expect((window as unknown as { pwned?: boolean }).pwned).toBeUndefined();
  });

  it("puts the CSP and no-referrer first in the frame's head, and no <base>", () => {
    render(<MessageFrame html={HOSTILE} text="" title="Message body" />);
    const doc = frame().getAttribute("srcdoc") ?? "";
    expect(FRAME_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data: cid:; form-action 'none'; base-uri 'none'");
    expect(doc.indexOf(`content="${FRAME_CSP}"`)).toBeGreaterThan(-1);
    expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(doc.indexOf("<body>"));
    expect(doc).toContain('<meta name="referrer" content="no-referrer">');
    expect(doc).not.toContain("<base");
  });

  it("says how many remote images were blocked", () => {
    render(<MessageFrame html={HOSTILE} text="" title="Message body" />);
    expect(screen.getByText("1 remote image blocked")).toBeTruthy();
  });

  it("switches to plain text, shown as text", () => {
    render(<MessageFrame html="<p>Rich</p>" text={"Plain <b>not bold</b>"} title="Message body" />);
    fireEvent.click(screen.getByRole("button", { name: "Plain text" }));
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByText("Plain <b>not bold</b>")).toBeTruthy();
    expect(document.querySelector("b")).toBeNull();
  });

  it("shows only text when there is no HTML", () => {
    render(<MessageFrame html="" text="Just text" title="Message body" />);
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.queryByRole("group", { name: "Body format" })).toBeNull();
    expect(screen.getByText("Just text")).toBeTruthy();
  });
});

describe("the panel's source", () => {
  it("never uses dangerouslySetInnerHTML", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name)) files.push(path);
      }
    };
    walk(join(__dirname, "../src"));
    expect(files.length).toBeGreaterThan(10);
    const offenders = files.filter((file) => readFileSync(file, "utf8").includes("dangerouslySetInnerHTML"));
    expect(offenders).toEqual([]);
  });
});

describe("the sandbox value", () => {
  it("allows popups only, and never scripts or same origin", () => {
    expect(FRAME_SANDBOX).toBe("allow-popups allow-popups-to-escape-sandbox");
    const flags = FRAME_SANDBOX.split(/\s+/);
    for (const forbidden of ["allow-scripts", "allow-same-origin", "allow-forms", "allow-modals", "allow-downloads"]) {
      expect(flags).not.toContain(forbidden);
    }
    expect(flags.some((flag) => flag.startsWith("allow-top-navigation"))).toBe(false);
  });
});

/** The rewritten body, parsed again (inert) for assertions. */
function body(html: string): HTMLElement {
  return new DOMParser().parseFromString(prepareHtml(html).doc, "text/html").body;
}

const head = (html: string) => new DOMParser().parseFromString(prepareHtml(html).doc, "text/html").head;

describe("prepareHtml", () => {
  it("keeps http, https and mailto links and opens them in a new tab without opener or referrer", () => {
    const links = body(
      '<a href="https://site.example/a">a</a><a href=" HTTP://site.example/b">b</a><a href="mailto:dana@customer.example">c</a><map><area href="https://site.example/d"></map>',
    );
    const anchors = [...links.querySelectorAll("a, area")];
    expect(anchors).toHaveLength(4);
    for (const link of anchors) {
      expect(link.getAttribute("href")).toBeTruthy();
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }
  });

  it("drops every other link scheme, and relative links, on <a> and <area>", () => {
    const hrefs = [
      "javascript:alert(1)",
      "JaVa\tScRiPt:alert(1)",
      " java\nscript:alert(1)",
      "data:text/html,<b>x</b>",
      "vbscript:x",
      "blob:https://site.example/1",
      "file:///etc/passwd",
      "ftp://site.example",
      "/relative",
      "page.html",
    ];
    const html = hrefs.map((href) => `<a href="${href}">x</a><map><area href="${href}"></map>`).join("");
    const result = body(html);
    for (const link of result.querySelectorAll("a, area")) {
      expect(link.hasAttribute("href")).toBe(false);
      expect(link.hasAttribute("target")).toBe(false);
    }
  });

  it("drops #fragment links: in a srcdoc they resolve against the panel's own address", () => {
    const link = body('<a href="#part-2" target="_top">Jump</a>').querySelector("a")!;
    expect(link.hasAttribute("href")).toBe(false);
    expect(link.hasAttribute("target")).toBe(false);
  });

  it("treats SVG links the same, including xlink:href", () => {
    const result = body(
      '<svg><a xlink:href="javascript:alert(1)"><text>bad</text></a><a xlink:href="https://site.example/svg"><text>ok</text></a></svg>',
    );
    const [bad, ok] = [...result.querySelectorAll("a")];
    expect(bad!.hasAttribute("xlink:href")).toBe(false);
    expect(bad!.hasAttribute("target")).toBe(false);
    expect(ok!.getAttribute("xlink:href")).toBe("https://site.example/svg");
    expect(ok!.getAttribute("target")).toBe("_blank");
    expect(ok!.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("removes every <base> and every <meta>, including refresh", () => {
    const html =
      '<head><base href="https://phish.example/"><meta http-equiv="refresh" content="0;url=https://phish.example"><meta http-equiv="set-cookie" content="a=b"></head><body><base href="https://phish.example/"><p>Hi</p></body>';
    const result = prepareHtml(html).doc;
    expect(result).not.toContain("<base");
    expect(result).not.toContain("phish.example");
    expect(result).not.toContain("refresh");
    // Only our own two meta elements: the CSP and the referrer policy.
    expect(head(html).querySelectorAll("meta")).toHaveLength(2);
  });

  it("removes scripts, frames, objects, embeds and <link>, and form addresses", () => {
    const html =
      '<script>x()</script><iframe src="https://site.example"></iframe><frame src="https://site.example"><object data="https://site.example/x"></object><embed src="https://site.example/x"><link rel="stylesheet" href="https://site.example/x.css"><form action="https://phish.example"><button formaction="https://phish.example">Go</button></form>';
    const result = body(html);
    expect(result.querySelector("script, iframe, frame, object, embed, link")).toBeNull();
    expect(result.querySelector("form")).toBeNull();
    expect(result.querySelector("button")?.hasAttribute("formaction")).toBe(false);
    expect(prepareHtml(html).doc).not.toContain("site.example");
  });

  it("blocks remote images, media, SVG references and backgrounds, keeps data: and cid:, and counts them", () => {
    const html = [
      '<img src="https://tracker.example/1.gif">',
      '<img src="data:image/png;base64,AAAA" srcset="https://tracker.example/2x.png 2x">',
      '<img src="cid:logo@customer.example">',
      '<picture><source srcset="https://tracker.example/3.webp"><img src="data:image/png;base64,AAAA"></picture>',
      '<video src="https://tracker.example/v.mp4" poster="https://tracker.example/p.jpg"><track src="https://tracker.example/t.vtt"></video>',
      '<audio src="https://tracker.example/a.mp3"></audio>',
      '<svg><image href="https://tracker.example/s.png"></image><use xlink:href="https://tracker.example/s.svg#i"></use><use href="#local"></use></svg>',
      '<table background="https://tracker.example/bg.png"><tr><td background="cid:bg@customer.example">x</td></tr></table>',
    ].join("");
    const { doc, blocked } = prepareHtml(html);
    expect(doc).not.toContain("tracker.example");
    expect(doc).toContain("data:image/png");
    expect(doc).toContain("cid:logo@customer.example");
    expect(doc).toContain("cid:bg@customer.example");
    expect(doc).toContain('href="#local"');
    // 1.gif, srcset, source, video src, poster, track, audio, svg image, use, table background
    expect(blocked).toBe(10);
  });

  it("removes remote url(...) and @import from style attributes and <style> blocks", () => {
    const html = [
      "<head><style>@import url(https://tracker.example/a.css); body { background: url('https://tracker.example/b.png') } .k { background: url(data:image/png;base64,AAAA) }</style></head>",
      '<body><div style="background-image: url(&quot;https://tracker.example/c.png&quot;); color: red">x</div>',
      '<div style="background: url(//tracker.example/d.png)">y</div><style>.z { background: url(cid:z@customer.example) }</style></body>',
    ].join("");
    const { doc, blocked } = prepareHtml(html);
    expect(doc).not.toContain("tracker.example");
    expect(doc).not.toContain("@import");
    expect(doc).toContain("url(data:image/png;base64,AAAA)");
    expect(doc).toContain("url(cid:z@customer.example)");
    expect(doc).toContain("color: red");
    expect(blocked).toBe(4);
  });
});

describe("prepareHtml, more hostile input", () => {
  it("puts the CSP meta first in the head, then no-referrer", () => {
    const first = head("<p>Hi</p>").firstElementChild!;
    expect(first.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(first.getAttribute("content")).toBe(FRAME_CSP);
    expect(first.nextElementSibling?.getAttribute("name")).toBe("referrer");
    expect(first.nextElementSibling?.getAttribute("content")).toBe("no-referrer");
  });

  it("removes every on* attribute", () => {
    const { doc } = prepareHtml(
      '<body onload="x()"><div onclick="x()" OnMouseOver="x()">a</div><img src="data:image/png;base64,AAAA" onerror="x()"><svg onload="x()"><a onfocus="x()" href="https://site.example">l</a></svg></body>',
    );
    expect(doc).not.toMatch(/\son[a-z]+=/i);
  });

  it("unwraps forms, keeping their text and controls", () => {
    const result = body('<form action="https://phish.example" method="post"><p>Your password</p><input name="password"></form>');
    expect(result.querySelector("form")).toBeNull();
    expect(result.querySelector("input")).not.toBeNull();
    expect(result.textContent).toContain("Your password");
  });

  it("survives a frameset document instead of crashing the reading pane", () => {
    expect(() => prepareHtml('<frameset><frame src="https://site.example/x"></frameset>')).not.toThrow();
    expect(prepareHtml('<frameset><frame src="https://site.example/x"></frameset>').doc).not.toContain("site.example");
  });

  it("passes the remote image policy through MessageFrame (block is the only one)", () => {
    render(<MessageFrame html='<img src="https://tracker.example/x.gif">' text="" title="Body" remoteImages="block" />);
    expect(frame().getAttribute("srcdoc")).not.toContain("tracker.example");
  });
});
