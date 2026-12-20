import { afterEach, describe, expect, it, vi } from "vitest";
import { sendMail } from "../src/email/mailer";
import { appError, env } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const mail = { from: "hello@kite.example", to: ["c@outside.example"], subject: "S", text: "T" };

describe("sendMail", () => {
  it("passes only the fields given and returns Cloudflare's id", async () => {
    const send = vi.spyOn(env.EMAIL, "send").mockResolvedValue({ messageId: "<abc@kite.example>" });
    expect(await sendMail(env, { ...mail, headers: {} })).toEqual({ providerId: "<abc@kite.example>" });
    expect(send).toHaveBeenCalledWith({ from: "hello@kite.example", to: ["c@outside.example"], subject: "S", text: "T" });
  });

  it("works against the local simulated binding", async () => {
    const result = await sendMail(env, mail);
    expect(result.providerId).toMatch(/^<.+@kite\.example>$/);
  });

  it("turns a Cloudflare error into a 502 with the code, without Cloudflare's text", async () => {
    vi.spyOn(env.EMAIL, "send").mockRejectedValue(Object.assign(new Error("secret internals"), { code: "E_SENDER_NOT_VERIFIED" }));
    const error = await appError(sendMail(env, mail));
    expect(error.status).toBe(502);
    expect(error.code).toBe("e_sender_not_verified");
    expect(error.message).toContain("not verified");
    expect(error.message).not.toContain("secret internals");
  });

  it("uses send_failed for errors without a code", async () => {
    vi.spyOn(env.EMAIL, "send").mockRejectedValue(new TypeError("bad argument"));
    const error = await appError(sendMail(env, mail));
    expect(error).toMatchObject({ status: 502, code: "send_failed" });
    vi.spyOn(env.EMAIL, "send").mockRejectedValue(Object.assign(new Error("x"), { code: "E_HEADER_NOT_ALLOWED" }));
    expect((await appError(sendMail(env, mail))).code).toBe("e_header_not_allowed");
  });
});
