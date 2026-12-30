import { describe, expect, it } from "vitest";
import { listMessages } from "../src/services/messages";
import { createDraft } from "../src/services/outbound";
import { listProjectAccess, resolveProject } from "../src/services/projects";
import { createTemplate, deleteTemplateByName, getTemplateByName, saveTemplateByName } from "../src/services/templates";
import { agent, appError, env, makeAgent, makeProject, owner } from "./helpers";

// Services added for callers that name things (the MCP tools): projects by id or domain, templates by name.

describe("resolveProject", () => {
  it("finds a project by id or domain (any case); unknown and unreachable are the same 404", async () => {
    const tp = await makeProject();
    const other = await makeProject();
    const reader = agent({ [tp.project.id]: { permissions: ["email_read"] } });
    for (const ref of [tp.project.id, tp.project.domain, ` ${tp.project.domain.toUpperCase()} `]) {
      expect((await resolveProject(env, reader, ref)).id).toBe(tp.project.id);
    }
    const unknown = await appError(resolveProject(env, reader, "nothing.example"));
    const unreachable = await appError(resolveProject(env, reader, other.project.domain));
    expect([unknown.status, unknown.message]).toEqual([404, "Project not found"]);
    expect([unreachable.status, unreachable.message]).toEqual([unknown.status, unknown.message]);
    expect((await resolveProject(env, owner(), other.project.id)).id).toBe(other.project.id);
    expect((await appError(resolveProject(env, owner(), ""))).status).toBe(400);
  });
});

describe("listProjectAccess", () => {
  it("lists an agent's projects with its permissions and granted senders only", async () => {
    const tp = await makeProject({ addresses: ["hello", "billing", "*"] });
    await makeProject();
    const drafter = agent({ [tp.project.id]: { permissions: ["email_draft"], senders: [tp.addresses.billing!.id] } });
    expect(await listProjectAccess(env, drafter)).toEqual([
      { id: tp.project.id, name: tp.project.name, domain: tp.project.domain, notifications_muted: false, permissions: ["email_draft"], senders: [`billing@${tp.project.domain}`] },
    ]);
    expect(await listProjectAccess(env, agent())).toEqual([]);
    const all = await listProjectAccess(env, owner());
    const mine = all.find((project) => project.id === tp.project.id)!;
    expect(mine.permissions).toHaveLength(7);
    // The catch-all cannot send, so it is never a sender.
    expect(mine.senders).toEqual([`billing@${tp.project.domain}`, `hello@${tp.project.domain}`]);
  });
});

describe("saveTemplateByName and deleteTemplateByName", () => {
  it("create, then update only the given fields, then rename; templates_write is enough", async () => {
    const tp = await makeProject();
    const writer = agent({ [tp.project.id]: { permissions: ["templates_write"] } });
    const created = await saveTemplateByName(env, writer, tp.project.id, "notice", { subject: "Hi {{name}}", text: "Hello {{name}}" });
    expect(created.created).toBe(true);
    const updated = await saveTemplateByName(env, writer, tp.project.id, "notice", { html: "<p>{{name}}</p>" });
    expect(updated).toMatchObject({ created: false, template: { id: created.template.id, subject: "Hi {{name}}", html: "<p>{{name}}</p>" } });
    const renamed = await saveTemplateByName(env, writer, tp.project.id, "notice", { rename_to: "greeting" });
    expect(renamed.template).toMatchObject({ id: created.template.id, name: "greeting" });
    expect((await appError(saveTemplateByName(env, writer, tp.project.id, "notice", { rename_to: "x" }))).status).toBe(404);
    await deleteTemplateByName(env, writer, tp.project.id, "greeting");
    expect((await appError(getTemplateByName(env, owner(), tp.project.id, "greeting"))).status).toBe(404);
    expect((await appError(deleteTemplateByName(env, writer, tp.project.id, "greeting"))).status).toBe(404);
  });

  it("refuses an agent without templates_write, before anything is looked up", async () => {
    const tp = await makeProject();
    await createTemplate(env, owner(), tp.project.id, { name: "kept", subject: "S", text: "T" });
    const reader = agent({ [tp.project.id]: { permissions: ["templates_read"] } });
    expect((await appError(saveTemplateByName(env, reader, tp.project.id, "kept", { subject: "Changed" }))).status).toBe(403);
    expect((await appError(saveTemplateByName(env, reader, tp.project.id, "new", { subject: "S", text: "T" }))).status).toBe(403);
    expect((await appError(deleteTemplateByName(env, reader, tp.project.id, "kept"))).status).toBe(403);
    expect((await getTemplateByName(env, owner(), tp.project.id, "kept")).subject).toBe("S");
  });
});

describe("listMessages with mine", () => {
  it("lists only what the actor wrote, even for an agent that can read the whole project", async () => {
    const tp = await makeProject();
    const hello = tp.addresses.hello!.id;
    const me = await makeAgent({ [tp.project.id]: { permissions: ["email_read", "email_draft"], senders: [hello] } });
    const them = await makeAgent({ [tp.project.id]: { permissions: ["email_draft"], senders: [hello] } });
    const input = { project_id: tp.project.id, from: `hello@${tp.project.domain}`, to: ["x@outside.example"], subject: "S", text: "T" };
    const mine = await createDraft(env, me, input);
    const theirs = await createDraft(env, them, input);
    const ownerDraft = await createDraft(env, owner(), input);

    const all = await listMessages(env, me, { project_id: tp.project.id });
    expect(all.messages.map((m) => m.id).sort()).toEqual([mine.message.id, theirs.message.id, ownerDraft.message.id].sort());
    expect((await listMessages(env, me, { mine: true })).messages.map((m) => m.id)).toEqual([mine.message.id]);
    expect((await listMessages(env, owner(), { project_id: tp.project.id, mine: true })).messages.map((m) => m.id)).toEqual([ownerDraft.message.id]);
  });
});
