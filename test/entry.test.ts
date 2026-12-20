import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { env, makeProject } from "./helpers";
import { fakeEmail, rawMessage } from "./mail";

describe("Worker entry", () => {
  it("routes email() to the inbound handler", async () => {
    const { project } = await makeProject();
    const unknown = fakeEmail(rawMessage({}), { to: `nobody@${project.domain}` });
    await worker.email(unknown, env, createExecutionContext());
    expect(unknown.rejected).toBe("Address not found");
    await worker.email(fakeEmail(rawMessage({}), { to: `hello@${project.domain}` }), env, createExecutionContext());
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE project_id = ?").bind(project.id).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("routes queue() to the delivery handler", async () => {
    const batch = createMessageBatch("kite-email-events", [{ id: "q1", timestamp: new Date(), attempts: 1, body: { type: "unknown" } }]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["q1"]);
  });
});
