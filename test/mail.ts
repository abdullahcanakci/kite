import { vi } from "vitest";

/** A raw RFC 5322 message. Header values are used as given, so tests can include odd ones. */
export function rawMessage(options: {
  from?: string;
  to?: string;
  subject?: string;
  messageId?: string | null;
  inReplyTo?: string;
  references?: string;
  text?: string;
  html?: string;
  attachment?: { filename: string; type: string; content: string };
  /**
   * Embedded parts: the HTML and these go in a multipart/related, as mail clients send images the
   * HTML refers to with cid:. `contentId` is written as given (normally "<id@host>").
   */
  inline?: { contentId: string; type: string; base64: string; disposition?: string }[];
  extraHeaders?: string[];
}): string {
  const headers = [
    `From: ${options.from ?? "Sender <sender@outside.example>"}`,
    `To: ${options.to ?? "hello@project.example"}`,
    `Subject: ${options.subject ?? "Hello"}`,
    "Date: Sun, 20 Dec 2026 10:00:00 +0000",
    "MIME-Version: 1.0",
  ];
  if (options.messageId !== null) headers.push(`Message-ID: ${options.messageId ?? `<${crypto.randomUUID()}@outside.example>`}`);
  if (options.inReplyTo) headers.push(`In-Reply-To: ${options.inReplyTo}`);
  if (options.references) headers.push(`References: ${options.references}`);
  headers.push(...(options.extraHeaders ?? []));

  const text = options.text ?? "Hi there,\r\nthis is a test.";
  // The HTML entity, alone or with its embedded parts.
  const htmlEntity = options.inline?.length
    ? [
        'Content-Type: multipart/related; boundary="kite-rel"',
        "",
        "--kite-rel",
        "Content-Type: text/html; charset=utf-8",
        "",
        options.html ?? "",
        ...options.inline.flatMap((part) => [
          "--kite-rel",
          `Content-Type: ${part.type}`,
          `Content-ID: ${part.contentId}`,
          ...(part.disposition ? [`Content-Disposition: ${part.disposition}`] : []),
          "Content-Transfer-Encoding: base64",
          "",
          part.base64,
        ]),
        "--kite-rel--",
      ]
    : ["Content-Type: text/html; charset=utf-8", "", options.html ?? ""];
  // The body entity: plain text, or text and html as alternatives.
  const entity = options.html
    ? [
        'Content-Type: multipart/alternative; boundary="kite-alt"',
        "",
        "--kite-alt",
        "Content-Type: text/plain; charset=utf-8",
        "",
        text,
        "--kite-alt",
        ...htmlEntity,
        "--kite-alt--",
        "",
      ]
    : ["Content-Type: text/plain; charset=utf-8", "", text, ""];
  if (!options.attachment) return [...headers, ...entity].join("\r\n");
  return [
    ...headers,
    'Content-Type: multipart/mixed; boundary="kite-mixed"',
    "",
    "--kite-mixed",
    ...entity,
    "--kite-mixed",
    `Content-Type: ${options.attachment.type}`,
    `Content-Disposition: attachment; filename="${options.attachment.filename}"`,
    "Content-Transfer-Encoding: base64",
    "",
    btoa(options.attachment.content),
    "--kite-mixed--",
    "",
  ].join("\r\n");
}

export interface FakeEmail extends ForwardableEmailMessage {
  rejected: string | null;
  forward: ReturnType<typeof vi.fn<ForwardableEmailMessage["forward"]>>;
}

/**
 * A stand-in for the ForwardableEmailMessage Cloudflare passes to email(); there is no official
 * helper to invoke the handler. `raw` is a fresh single-use stream, as in production.
 */
export function fakeEmail(
  raw: string,
  envelope: { from?: string; to: string; rawSize?: number },
  forward?: ForwardableEmailMessage["forward"],
): FakeEmail {
  const bytes = new TextEncoder().encode(raw);
  const headerBlock = raw.split(/\r?\n\r?\n/)[0] ?? "";
  const headers = new Headers();
  for (const line of headerBlock.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      try {
        headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
      } catch {
        // invalid header characters: leave out of the Headers object, the raw still has them
      }
    }
  }
  const message = {
    from: envelope.from ?? "bounce@outside.example",
    to: envelope.to,
    headers,
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    rawSize: envelope.rawSize ?? bytes.length,
    canBeForwarded: true,
    rejected: null as string | null,
    setReject(reason: string) {
      message.rejected = reason;
    },
    forward: vi.fn<ForwardableEmailMessage["forward"]>(forward ?? (async () => ({ messageId: "<fwd@kite.example>" }))),
    reply: vi.fn(async () => ({ messageId: "<reply@kite.example>" })),
  };
  return message as unknown as FakeEmail;
}
