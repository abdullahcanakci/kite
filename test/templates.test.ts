import { describe, expect, it } from "vitest";
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  getTemplateByName,
  listTemplates,
  previewUnsavedTemplate,
  renderTemplate,
  updateTemplate,
  variablesOf,
} from "../src/services/templates";
import { agent, appError, appErrorSync, env, makeProject, owner } from "./helpers";

const receipt = {
  name: "receipt",
  subject: "Receipt {{ number }} for {{name}}",
  html: "<p>Hello {{name}},</p><p>You paid {{amount}}.</p>",
  text: "",
};

describe("variablesOf", () => {
  it("returns sorted unique names from subject, html and text, allowing spaces in the braces", () => {
    expect(variablesOf({ subject: "{{b}} {{ a }}", html: "{{  c_1 }}{{b}}", text: "{{A}} {{not valid}} {{x-y}} {single}" })).toEqual([
      "A",
      "a",
      "b",
      "c_1",
    ]);
    expect(variablesOf({ subject: "plain", html: "", text: "" })).toEqual([]);
  });
});

describe("renderTemplate", () => {
  it("fills every part", () => {
    const out = renderTemplate(
      { subject: "Hi {{name}}", html: "<b>{{name}}</b> owes {{ amount }}", text: "{{name}} owes {{amount}}" },
      { name: "Ada", amount: 12.5, unused: "ignored" },
    );
    expect(out).toEqual({ subject: "Hi Ada", html: "<b>Ada</b> owes 12.5", text: "Ada owes 12.5" });
  });

  it("escapes values in html, keeps them as-is in text, and keeps the subject on one line", () => {
    const value = `<script>alert("x")</script> & 'q'\r\nBcc: victim@mail.example`;
    const out = renderTemplate({ subject: "S {{v}}", html: "<p>{{v}}</p>", text: "T {{v}}" }, { v: value });
    expect(out.html).toBe(
      "<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;\r\nBcc: victim@mail.example</p>",
    );
    expect(out.text).toBe(`T ${value}`);
    expect(out.subject).toBe(`S <script>alert("x")</script> & 'q' Bcc: victim@mail.example`);
    expect(out.subject).not.toMatch(/[\r\n]/);
  });

  it("derives the text part from the rendered html when the template has none", () => {
    const out = renderTemplate({ subject: "S", html: "<p>Hello {{name}}</p><p>Line&nbsp;two</p>", text: "" }, { name: "<Ada>" });
    expect(out.text).toBe("Hello <Ada>\nLine two");
  });

  it("keeps entity-like text in a value intact in the derived text part", () => {
    const value = "&lt;b&gt; AT&amp;T &quot;q&quot;";
    const out = renderTemplate({ subject: "S", html: "<p>{{v}}</p>", text: "" }, { v: value });
    expect(out.text).toBe(value);
  });

  it("does not re-expand values or treat $ specially", () => {
    const out = renderTemplate({ subject: "{{a}}", html: "{{a}} {{b}}", text: "{{a}}" }, { a: "{{b}} $& $1 $$", b: "B" });
    expect(out.text).toBe("{{b}} $& $1 $$");
    expect(out.html).toBe("{{b}} $&amp; $1 $$ B");
  });

  it("lists every missing variable in a 422", () => {
    const error = appErrorSync(() =>
      renderTemplate({ subject: "{{a}}", html: "{{b}} {{c}}", text: "" }, { b: "x", c: null }),
    );
    expect(error.status).toBe(422);
    expect(error.code).toBe("missing_variables");
    expect(error.details).toEqual({ missing: ["a", "c"] });
    expect(error.message).toContain("a, c");
  });

  it("does not take values from the object prototype", () => {
    const error = appErrorSync(() => renderTemplate({ subject: "{{constructor}} {{toString}}", html: "", text: "x" }, {}));
    expect(error.details).toEqual({ missing: ["constructor", "toString"] });
  });

  it("coerces numbers and booleans and rejects objects and arrays", () => {
    expect(renderTemplate({ subject: "{{n}} {{b}}", html: "", text: "x" }, { n: 0, b: false }).subject).toBe("0 false");
    expect(appErrorSync(() => renderTemplate({ subject: "{{o}}", html: "", text: "" }, { o: { a: 1 } })).status).toBe(422);
    expect(appErrorSync(() => renderTemplate({ subject: "{{o}}", html: "", text: "" }, { o: ["a"] })).status).toBe(422);
  });
});

describe("template CRUD", () => {
  it("creates, reads by id and by name, and lists", async () => {
    const { project } = await makeProject();
    const created = await createTemplate(env, owner(), project.id, { ...receipt, samples: { name: "Ada", amount: 10 } });
    expect(created).toMatchObject({
      project_id: project.id,
      name: "receipt",
      subject: receipt.subject,
      html: receipt.html,
      text: "",
      default_sender: null,
      samples: { name: "Ada", amount: "10" },
      variables: ["amount", "name", "number"],
    });
    expect(await getTemplate(env, owner(), project.id, created.id)).toEqual(created);
    expect(await getTemplateByName(env, owner(), project.id, "receipt")).toEqual(created);
    expect((await listTemplates(env, owner(), { project_id: project.id })).map((t) => t.id)).toEqual([created.id]);
    expect((await listTemplates(env, owner())).map((t) => t.id)).toContain(created.id);
  });

  it("validates names, subject, bodies and samples", async () => {
    const { project } = await makeProject();
    const bad = async (input: Record<string, unknown>) =>
      (await appError(createTemplate(env, owner(), project.id, { ...receipt, ...input }))).status;
    for (const name of ["", "Receipt", "with space", "under_score", "-lead", "trail-", "double--hyphen", "x".repeat(65)]) {
      expect(await bad({ name })).toBe(400);
    }
    expect(await bad({ subject: "" })).toBe(400);
    expect(await bad({ subject: "   " })).toBe(400);
    expect(await bad({ subject: "x".repeat(301) })).toBe(400);
    expect(await bad({ html: "", text: "" })).toBe(400);
    expect(await bad({ html: 5 })).toBe(400);
    expect(await bad({ html: "x".repeat(200 * 1024 + 1) })).toBe(413);
    expect(await bad({ text: "é".repeat(110 * 1024) })).toBe(413);
    expect(await bad({ samples: ["a"] })).toBe(400);
    expect(await bad({ samples: { "bad name": "x" } })).toBe(400);
    expect(await bad({ samples: { a: { nested: true } } })).toBe(400);
  });

  it("keeps the subject on one line when saving", async () => {
    const { project } = await makeProject();
    const created = await createTemplate(env, owner(), project.id, { ...receipt, subject: "Two\r\nlines" });
    expect(created.subject).toBe("Two lines");
  });

  it("keeps names unique per project, not across projects", async () => {
    const a = await makeProject();
    const b = await makeProject();
    await createTemplate(env, owner(), a.project.id, receipt);
    expect((await appError(createTemplate(env, owner(), a.project.id, receipt))).status).toBe(409);
    await expect(createTemplate(env, owner(), b.project.id, receipt)).resolves.toMatchObject({ name: "receipt" });
  });

  it("accepts a default sender of the project that can send, and nothing else", async () => {
    const { project } = await makeProject({ addresses: ["billing", { local_part: "noreply", can_send: false }, "*"] });
    const other = await makeProject({ addresses: ["billing"] });
    const created = await createTemplate(env, owner(), project.id, { ...receipt, default_sender: ` Billing@${project.domain.toUpperCase()}` });
    expect(created.default_sender).toBe(`billing@${project.domain}`);
    for (const sender of [`noreply@${project.domain}`, `*@${project.domain}`, `billing@${other.project.domain}`, `nobody@${project.domain}`, "not an address"]) {
      expect((await appError(createTemplate(env, owner(), project.id, { ...receipt, name: "other", default_sender: sender }))).status).toBe(400);
    }
  });

  it("updates only the given fields, allows a rename, and refuses a taken name", async () => {
    const { project } = await makeProject({ addresses: ["billing"] });
    const created = await createTemplate(env, owner(), project.id, receipt);
    await createTemplate(env, owner(), project.id, { ...receipt, name: "welcome" });

    const updated = await updateTemplate(env, owner(), project.id, created.id, {
      name: "invoice",
      text: "Plain {{name}}",
      default_sender: `billing@${project.domain}`,
    });
    expect(updated).toMatchObject({ id: created.id, name: "invoice", subject: receipt.subject, html: receipt.html, text: "Plain {{name}}" });
    expect(updated.default_sender).toBe(`billing@${project.domain}`);
    expect((await appError(getTemplateByName(env, owner(), project.id, "receipt"))).status).toBe(404);

    expect((await appError(updateTemplate(env, owner(), project.id, created.id, { name: "welcome" }))).status).toBe(409);
    // Saving under its own name is not a conflict.
    await expect(updateTemplate(env, owner(), project.id, created.id, { name: "invoice", subject: "New" })).resolves.toMatchObject({ subject: "New" });
    // Clearing the default sender.
    expect((await updateTemplate(env, owner(), project.id, created.id, { default_sender: null })).default_sender).toBeNull();
    // Cannot empty both bodies.
    expect((await appError(updateTemplate(env, owner(), project.id, created.id, { html: "", text: "" }))).status).toBe(400);
  });

  it("deletes, and 404s for unknown ids or an id from another project", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const created = await createTemplate(env, owner(), a.project.id, receipt);
    expect((await appError(getTemplate(env, owner(), b.project.id, created.id))).status).toBe(404);
    expect((await appError(updateTemplate(env, owner(), b.project.id, created.id, { subject: "x" }))).status).toBe(404);
    expect((await appError(deleteTemplate(env, owner(), b.project.id, created.id))).status).toBe(404);
    await deleteTemplate(env, owner(), a.project.id, created.id);
    expect((await appError(getTemplate(env, owner(), a.project.id, created.id))).status).toBe(404);
    expect((await appError(deleteTemplate(env, owner(), a.project.id, created.id))).status).toBe(404);
  });

  it("404s when creating in an unknown project", async () => {
    expect((await appError(createTemplate(env, owner(), crypto.randomUUID(), receipt))).status).toBe(404);
  });
});

describe("template permissions for agents", () => {
  it("needs templates_read to read, and sees only its projects in a list", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const inA = await createTemplate(env, owner(), a.project.id, receipt);
    await createTemplate(env, owner(), b.project.id, receipt);

    const reader = agent({ [a.project.id]: { permissions: ["templates_read"] }, [b.project.id]: { permissions: ["email_read"] } });
    expect((await listTemplates(env, reader)).map((t) => t.id)).toEqual([inA.id]);
    expect((await getTemplate(env, reader, a.project.id, inA.id)).id).toBe(inA.id);
    expect((await getTemplateByName(env, reader, a.project.id, "receipt")).id).toBe(inA.id);
    expect((await appError(listTemplates(env, reader, { project_id: b.project.id }))).status).toBe(403);
    expect((await appError(getTemplateByName(env, reader, b.project.id, "receipt"))).status).toBe(403);
    expect(await listTemplates(env, agent())).toEqual([]);
  });

  it("answers 403 before looking up the template, so ids cannot be probed", async () => {
    const a = await makeProject();
    const created = await createTemplate(env, owner(), a.project.id, receipt);
    const outsider = agent();
    expect((await appError(getTemplate(env, outsider, a.project.id, created.id))).status).toBe(403);
    expect((await appError(getTemplate(env, outsider, a.project.id, crypto.randomUUID()))).status).toBe(403);
  });

  it("needs templates_write to create, update and delete", async () => {
    const { project } = await makeProject();
    const created = await createTemplate(env, owner(), project.id, receipt);
    const reader = agent({ [project.id]: { permissions: ["templates_read"] } });
    expect((await appError(createTemplate(env, reader, project.id, { ...receipt, name: "x" }))).status).toBe(403);
    expect((await appError(updateTemplate(env, reader, project.id, created.id, { subject: "x" }))).status).toBe(403);
    expect((await appError(deleteTemplate(env, reader, project.id, created.id))).status).toBe(403);

    const writer = agent({ [project.id]: { permissions: ["templates_write"] } });
    const made = await createTemplate(env, writer, project.id, { ...receipt, name: "by-agent" });
    await updateTemplate(env, writer, project.id, made.id, { subject: "Changed" });
    await deleteTemplate(env, writer, project.id, made.id);
  });
});

describe("previewUnsavedTemplate", () => {
  it("renders content that was never saved, escaping values in html, and stores nothing", async () => {
    const { project } = await makeProject();
    const rendered = await previewUnsavedTemplate(env, owner(), {
      project_id: project.id,
      subject: "Hi {{name}}",
      html: "<p>Hello {{name}}, plan {{plan}}</p>",
      samples: { plan: "Pro", name: "Sample" },
      variables: { name: "<b>\nAda" },
      use_samples: true,
    });
    expect(rendered).toEqual({ subject: "Hi <b> Ada", html: "<p>Hello &lt;b&gt;\nAda, plan Pro</p>", text: expect.any(String) });
    expect(await listTemplates(env, owner(), { project_id: project.id })).toEqual([]);
  });

  it("validates as a saved template would and reports missing variables without samples", async () => {
    const { project } = await makeProject();
    const base = { project_id: project.id, subject: "Hi {{name}}", text: "Hello {{name}}" };
    const missing = await appError(previewUnsavedTemplate(env, owner(), base));
    expect(missing.code).toBe("missing_variables");
    expect(missing.details).toEqual({ missing: ["name"] });
    expect((await appError(previewUnsavedTemplate(env, owner(), { ...base, subject: "" }))).status).toBe(400);
    expect((await appError(previewUnsavedTemplate(env, owner(), { ...base, text: "" }))).status).toBe(400);
    expect((await appError(previewUnsavedTemplate(env, owner(), { ...base, samples: { "bad name": "x" } }))).status).toBe(400);
    expect((await appError(previewUnsavedTemplate(env, owner(), { ...base, variables: ["x"] }))).status).toBe(400);
    expect((await appError(previewUnsavedTemplate(env, owner(), { ...base, html: "x".repeat(201 * 1024) }))).status).toBe(413);
    expect((await appError(previewUnsavedTemplate(env, owner(), { ...base, project_id: undefined }))).status).toBe(400);
    expect((await appError(previewUnsavedTemplate(env, owner(), { ...base, project_id: crypto.randomUUID() }))).status).toBe(404);
  });

  it("needs templates_read in the project", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const input = { subject: "S", text: "T" };
    const reader = agent({ [a.project.id]: { permissions: ["templates_read"] }, [b.project.id]: { permissions: ["templates_write"] } });
    expect((await previewUnsavedTemplate(env, reader, { ...input, project_id: a.project.id })).text).toBe("T");
    expect((await appError(previewUnsavedTemplate(env, reader, { ...input, project_id: b.project.id }))).status).toBe(403);
    expect((await appError(previewUnsavedTemplate(env, agent(), { ...input, project_id: crypto.randomUUID() }))).status).toBe(403);
  });
});
