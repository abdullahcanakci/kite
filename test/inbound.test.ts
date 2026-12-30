import { describe, expect, it, vi } from "vitest";
import { handleInbound, MAX_INBOUND_BYTES } from "../src/email/inbound";
import { first } from "../src/services/db";
import type { MessageRow } from "../src/services/messages";
import { env, makeProject } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";

const rowsFor = async (projectId: string) =>
  (await env.DB.prepare("SELECT * FROM messages WHERE project_id = ? ORDER BY created_at, id").bind(projectId).all<MessageRow>()).results;

async function deliver(raw: string, to: string, extra: { from?: string; rawSize?: number } = {}) {
  const message = fakeEmail(raw, { to, ...extra });
  await handleInbound(message, env);
  return message;
}

describe("handleInbound", () => {
  it("stores raw MIME and a body JSON in R2 under Kite's ids, and the metadata in D1", async () => {
    const { project } = await makeProject();
    const to = `hello@${project.domain}`;
    const raw = rawMessage({
      from: "Ada <ADA@outside.example>",
      to: `Hello <${to}>, other@outside.example`,
      subject: "Order question",
      messageId: "<order-1@outside.example>",
      text: "Where is my order?",
      html: "<p>Where is <b>my</b> order?</p>",
      attachment: { filename: "invoice.pdf", type: "application/pdf", content: "PDFDATA" },
    });
    const message = await deliver(raw, to.toUpperCase());
    expect(message.rejected).toBeNull();

    const [row] = await rowsFor(project.id);
    expect(row).toMatchObject({
      direction: "in",
      status: "received",
      author_kind: "external",
      envelope_to: to,
      from_addr: "ada@outside.example",
      subject: "Order question",
      preview: "Where is my order?",
      header_message_id: "<order-1@outside.example>",
      in_reply_to: null,
      has_attachments: 1,
      error: null,
    });
    expect(row!.thread_id).toBe(row!.id);
    expect(JSON.parse(row!.to_addrs)).toEqual([to, "other@outside.example"]);
    expect(row!.raw_key).toBe(`raw/${project.id}/${row!.id}.eml`);
    expect(row!.body_key).toBe(`body/${project.id}/${row!.id}.json`);
    expect(row!.size).toBe(new TextEncoder().encode(raw).length);

    expect(await (await env.MAIL.get(row!.raw_key!))!.text()).toBe(raw);
    const body = await (await env.MAIL.get(row!.body_key!))!.json<Record<string, unknown>>();
    // The parser keeps the line break before each MIME boundary.
    expect({ ...body, text: String(body.text).trim(), html: String(body.html).trim() }).toEqual({
      subject: "Order question",
      text: "Where is my order?",
      html: "<p>Where is <b>my</b> order?</p>",
      attachments: [{ filename: "invoice.pdf", type: "application/pdf", size: 7 }],
      // Embedded images the panel can show (none here); recorded since images in mail were added.
      inline: [],
    });
  });

  it("rejects a recipient Kite has no project or address for", async () => {
    const { project } = await makeProject({ addresses: ["hello"] });
    const unknownLocal = await deliver(rawMessage({}), `nobody@${project.domain}`);
    expect(unknownLocal.rejected).toBe("Address not found");
    const unknownDomain = await deliver(rawMessage({}), "hello@unknown-domain.example");
    expect(unknownDomain.rejected).toBe("Address not found");
    expect(await rowsFor(project.id)).toHaveLength(0);
  });

  it("delivers to the catch-all when there is no exact address", async () => {
    const { project } = await makeProject({ addresses: ["*"] });
    const message = await deliver(rawMessage({}), `anything@${project.domain}`);
    expect(message.rejected).toBeNull();
    expect(await rowsFor(project.id)).toHaveLength(1);
  });

  it("delivers a plus address to its base address without a catch-all, keeping the tag in envelope_to", async () => {
    const { project } = await makeProject({ addresses: [{ local_part: "signup", copy_to: "me@personal.example" }] });
    const message = await deliver(rawMessage({}), `Signup+Run1@${project.domain}`);
    expect(message.rejected).toBeNull();
    expect(message.forward).toHaveBeenCalledWith("me@personal.example"); // the base address's own settings apply
    expect((await rowsFor(project.id)).map((row) => row.envelope_to)).toEqual([`signup+run1@${project.domain}`]);
  });

  it("rejects a plus address with neither a base address nor a catch-all, and one that is only a tag", async () => {
    const { project } = await makeProject({ addresses: ["signup"] });
    for (const local of ["nobody+run1", "+signup"]) {
      expect((await deliver(rawMessage({}), `${local}@${project.domain}`)).rejected).toBe("Address not found");
    }
    expect(await rowsFor(project.id)).toHaveLength(0);
  });

  it("stores one message sent to two tags of an address twice, and each redelivery once", async () => {
    const { project } = await makeProject({ addresses: ["signup"] });
    const raw = rawMessage({ messageId: "<two-tags@outside.example>" });
    for (const tag of ["a", "b", "a"]) await deliver(raw, `signup+${tag}@${project.domain}`);
    const rows = await rowsFor(project.id);
    expect(rows.map((row) => row.envelope_to).sort()).toEqual([`signup+a@${project.domain}`, `signup+b@${project.domain}`]);
  });

  it("rejects messages over 25 MiB without reading them", async () => {
    const { project } = await makeProject();
    const message = await deliver(rawMessage({}), `hello@${project.domain}`, { rawSize: MAX_INBOUND_BYTES + 1 });
    expect(message.rejected).toBe("Message too large");
    expect(await rowsFor(project.id)).toHaveLength(0);
  });

  it("stores a redelivery once, per envelope recipient", async () => {
    const { project } = await makeProject();
    const raw = rawMessage({ messageId: "<same@outside.example>" });
    await deliver(raw, `hello@${project.domain}`);
    await deliver(raw, `hello@${project.domain}`);
    await deliver(raw, `billing@${project.domain}`);
    const rows = await rowsFor(project.id);
    expect(rows.map((row) => row.envelope_to).sort()).toEqual([`billing@${project.domain}`, `hello@${project.domain}`]);
    const objects = await env.MAIL.list({ prefix: `raw/${project.id}/` });
    expect(objects.objects).toHaveLength(2);
  });

  it("dedupes a message without a Message-ID on its bytes and recipient", async () => {
    const { project } = await makeProject();
    const raw = rawMessage({ messageId: null, text: "no id here" });
    await deliver(raw, `hello@${project.domain}`);
    await deliver(raw, `hello@${project.domain}`);
    await deliver(rawMessage({ messageId: null, text: "a different message" }), `hello@${project.domain}`);
    const rows = await rowsFor(project.id);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.header_message_id).toMatch(/^kite-sha256:[0-9a-f]{64}$/);
  });

  it("treats a lost insert race as already stored and removes its own objects", async () => {
    const { project } = await makeProject();
    const to = `hello@${project.domain}`;
    const raw = rawMessage({ messageId: "<race@outside.example>" });
    // A concurrent run stores the same delivery after this run's existence check, while it writes to R2.
    const put = env.MAIL.put.bind(env.MAIL);
    let competed = false;
    const spy = vi.spyOn(env.MAIL, "put").mockImplementation(async (...args: Parameters<R2Bucket["put"]>) => {
      if (!competed) {
        competed = true;
        await env.DB.prepare(
          `INSERT INTO messages (id, project_id, direction, status, from_addr, to_addrs, envelope_to, header_message_id, thread_id, author_kind, created_at)
           VALUES ('competitor', ?, 'in', 'received', 'x@outside.example', '[]', ?, '<race@outside.example>', 'competitor', 'external', ?)`,
        ).bind(project.id, to, new Date().toISOString()).run();
      }
      return put(...args);
    });
    try {
      await expect(deliver(raw, to)).resolves.toBeDefined();
    } finally {
      spy.mockRestore();
    }
    expect((await rowsFor(project.id)).map((row) => row.id)).toEqual(["competitor"]);
    expect((await env.MAIL.list({ prefix: `raw/${project.id}/` })).objects).toHaveLength(0);
    expect((await env.MAIL.list({ prefix: `body/${project.id}/` })).objects).toHaveLength(0);
  });

  it("threads a reply on In-Reply-To or References within the same project only", async () => {
    const { project } = await makeProject();
    const other = await makeProject();
    const to = `hello@${project.domain}`;
    await deliver(rawMessage({ messageId: "<root@outside.example>" }), to);
    await deliver(rawMessage({ messageId: "<reply1@outside.example>", inReplyTo: "<root@outside.example>" }), to);
    await deliver(
      rawMessage({ messageId: "<reply2@outside.example>", references: "<unknown@x.example> <root@outside.example> <reply1@outside.example>" }),
      to,
    );
    // Same ids in another project do not cross over.
    await deliver(rawMessage({ messageId: "<elsewhere@outside.example>", inReplyTo: "<root@outside.example>" }), `hello@${other.project.domain}`);

    const byId = Object.fromEntries((await rowsFor(project.id)).map((row) => [row.header_message_id, row]));
    const root = byId["<root@outside.example>"]!;
    expect(byId["<reply1@outside.example>"]).toMatchObject({ in_reply_to: root.id, thread_id: root.id });
    expect(byId["<reply2@outside.example>"]).toMatchObject({ in_reply_to: byId["<reply1@outside.example>"]!.id, thread_id: root.id });
    const [elsewhere] = await rowsFor(other.project.id);
    expect(elsewhere!.in_reply_to).toBeNull();
    expect(elsewhere!.thread_id).toBe(elsewhere!.id);
  });

  it("forwards to copy_to after storing", async () => {
    const { project } = await makeProject({ addresses: [{ local_part: "hello", copy_to: "me@personal.example" }] });
    const message = await deliver(rawMessage({}), `hello@${project.domain}`);
    expect(message.forward).toHaveBeenCalledWith("me@personal.example");
    const [row] = await rowsFor(project.id);
    expect(row!.error).toBeNull();
  });

  it("keeps the message and records the error when the copy_to forward fails", async () => {
    const { project } = await makeProject({ addresses: [{ local_part: "hello", copy_to: "unverified@personal.example" }] });
    const message = fakeEmail(rawMessage({}), { to: `hello@${project.domain}` }, async () => {
      throw new Error("destination address not verified");
    });
    await expect(handleInbound(message, env)).resolves.toBeUndefined();
    const [row] = await rowsFor(project.id);
    expect(row!.status).toBe("received");
    expect(row!.error).toContain("unverified@personal.example");
    expect(row!.error).toContain("destination address not verified");
    expect(await env.MAIL.get(row!.body_key!)).not.toBeNull();
  });

  it("never uses message content in storage keys", async () => {
    const { project } = await makeProject();
    await deliver(rawMessage({ messageId: "<../../etc/passwd@evil.example>", subject: "'; DROP TABLE messages; --" }), `hello@${project.domain}`);
    const [row] = await rowsFor(project.id);
    expect(row!.raw_key).toMatch(new RegExp(`^raw/${project.id}/[0-9a-f-]{36}\\.eml$`));
    expect(row!.subject).toBe("'; DROP TABLE messages; --");
    expect(await first(env.DB, "SELECT 1 FROM messages WHERE id = ?", row!.id)).not.toBeNull();
  });

  it("falls back to the envelope sender and derives text from html", async () => {
    const { project } = await makeProject();
    const raw = [
      "To: hello@x.example",
      "Subject: Html only",
      "Message-ID: <html-only@outside.example>",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Only <i>html</i></p>",
    ].join("\r\n");
    await deliver(raw, `hello@${project.domain}`, { from: "Envelope@Outside.example" });
    const [row] = await rowsFor(project.id);
    expect(row!.from_addr).toBe("envelope@outside.example");
    expect(row!.preview).toBe("Only html");
  });
});
