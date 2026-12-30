import { describe, expect, it } from "vitest";
import {
  createAddress,
  createProject,
  deleteAddress,
  deleteProject,
  getProject,
  listAddresses,
  listProjects,
  routeFor,
  senderAddress,
  updateAddress,
  updateProject,
} from "../src/services/projects";
import { agent, appError, env, makeProject, owner, uniqueDomain } from "./helpers";

describe("createProject", () => {
  it("creates a project with a lower-case domain and defaults", async () => {
    const domain = uniqueDomain();
    const project = await createProject(env, owner(), { domain: `  ${domain.toUpperCase()} ` });
    expect(project.domain).toBe(domain);
    expect(project.name).toBe(domain);
    expect(project.color).toBe("#1F4FD8");
    expect(project.receiving_status).toBe("unknown");
    expect(await getProject(env, project.id)).toEqual(project);
  });

  it("rejects what is not a domain", async () => {
    for (const domain of ["", "localhost", "no spaces.example", "-bad.example", "a..example", "x.example/path"]) {
      expect((await appError(createProject(env, owner(), { domain }))).status).toBe(400);
    }
  });

  it("rejects a bad colour", async () => {
    const error = await appError(createProject(env, owner(), { domain: uniqueDomain(), color: "blue" }));
    expect(error.status).toBe(400);
  });

  it("refuses a domain another project uses", async () => {
    const { project } = await makeProject();
    const error = await appError(createProject(env, owner(), { domain: project.domain.toUpperCase() }));
    expect(error.status).toBe(409);
    expect(error.code).toBe("conflict");
  });

  it("is owner-only", async () => {
    const error = await appError(createProject(env, agent(), { domain: uniqueDomain() }));
    expect(error.status).toBe(403);
  });
});

describe("updateProject", () => {
  it("mutes and unmutes notifications: off by default, kept by other updates, booleans only, owner only", async () => {
    const { project } = await makeProject();
    expect(project.notifications_muted).toBe(false);
    expect((await updateProject(env, owner(), project.id, { notifications_muted: true })).notifications_muted).toBe(true);
    const renamed = await updateProject(env, owner(), project.id, { name: "Staging" });
    expect(renamed).toMatchObject({ name: "Staging", notifications_muted: true });
    expect((await listProjects(env, owner())).find((p) => p.id === project.id)!.notifications_muted).toBe(true);

    for (const notifications_muted of ["false", 0, 1, null, {}]) {
      expect((await appError(updateProject(env, owner(), project.id, { notifications_muted }))).status).toBe(400);
    }
    const robot = agent({ [project.id]: { permissions: ["email_read", "email_draft", "email_send_free", "templates_write"] } });
    expect((await appError(updateProject(env, robot, project.id, { notifications_muted: false }))).status).toBe(403);
    expect((await getProject(env, project.id)).notifications_muted).toBe(true);
    expect((await updateProject(env, owner(), project.id, { notifications_muted: false })).notifications_muted).toBe(false);
  });

  it("changes name and colour", async () => {
    const { project } = await makeProject();
    const updated = await updateProject(env, owner(), project.id, { name: " Renamed ", color: "#00aa00" });
    expect(updated).toMatchObject({ name: "Renamed", color: "#00aa00", receiving_status: "unknown", sending_status: "unknown" });
    expect(updated.domain).toBe(project.domain);
  });

  // The statuses say what DNS showed; only checkProjectDns writes them (test/dns.test.ts).
  it("refuses to set a status by hand, valid or not, and changes nothing", async () => {
    const { project } = await makeProject();
    for (const input of [{ receiving_status: "working" }, { sending_status: "broken" }, { name: "x", sending_status: "fine" }]) {
      expect((await appError(updateProject(env, owner(), project.id, input))).status).toBe(400);
    }
    expect(await getProject(env, project.id)).toEqual(project);
  });

  it("rejects an empty name and a missing project", async () => {
    const { project } = await makeProject();
    expect((await appError(updateProject(env, owner(), project.id, { name: "  " }))).status).toBe(400);
    expect((await appError(updateProject(env, owner(), project.id, { name: null }))).status).toBe(400);
    expect((await appError(updateProject(env, owner(), crypto.randomUUID(), { name: "x" }))).status).toBe(404);
  });

  it("is owner-only", async () => {
    const { project } = await makeProject();
    const error = await appError(updateProject(env, agent({ [project.id]: { permissions: ["email_read"] } }), project.id, { name: "x" }));
    expect(error.status).toBe(403);
  });
});

describe("listProjects", () => {
  it("shows the owner every project and an agent only its granted ones", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const ownerIds = (await listProjects(env, owner())).map((p) => p.id);
    expect(ownerIds).toEqual(expect.arrayContaining([a.project.id, b.project.id]));

    const agentIds = (await listProjects(env, agent({ [a.project.id]: { permissions: ["email_read"] } }))).map((p) => p.id);
    expect(agentIds).toEqual([a.project.id]);
    expect(await listProjects(env, agent())).toEqual([]);
  });
});

describe("addresses", () => {
  it("creates lower-case addresses that can send by default", async () => {
    const { project } = await makeProject({ addresses: [] });
    const address = await createAddress(env, owner(), project.id, { local_part: " Hello " });
    expect(address).toMatchObject({ project_id: project.id, local_part: "hello", can_send: 1, copy_to: null });
    const quiet = await createAddress(env, owner(), project.id, { local_part: "noreply", can_send: false });
    expect(quiet.can_send).toBe(0);
  });

  it("never lets the catch-all send, on create or update", async () => {
    const { project } = await makeProject({ addresses: [] });
    const catchAll = await createAddress(env, owner(), project.id, { local_part: "*", can_send: true });
    expect(catchAll.can_send).toBe(0);
    expect((await updateAddress(env, owner(), catchAll.id, { can_send: true })).can_send).toBe(0);
  });

  it("validates the local part and copy_to, and refuses duplicates", async () => {
    const { project } = await makeProject({ addresses: ["hello"] });
    for (const local_part of ["", "two words", "a@b", "x".repeat(65)]) {
      expect((await appError(createAddress(env, owner(), project.id, { local_part }))).status).toBe(400);
    }
    expect((await appError(createAddress(env, owner(), project.id, { local_part: "ops", copy_to: "nope" }))).status).toBe(400);
    const duplicate = await appError(createAddress(env, owner(), project.id, { local_part: "HELLO" }));
    expect(duplicate.status).toBe(409);
  });

  it("updates can_send and copy_to, and clears copy_to with null", async () => {
    const { addresses } = await makeProject({ addresses: ["hello"] });
    const updated = await updateAddress(env, owner(), addresses.hello!.id, { can_send: false, copy_to: "Me@Elsewhere.example" });
    expect(updated).toMatchObject({ can_send: 0, copy_to: "me@elsewhere.example" });
    expect((await updateAddress(env, owner(), addresses.hello!.id, { copy_to: null })).copy_to).toBeNull();
  });

  it("deletes an address, and 404s on an unknown one", async () => {
    const { project, addresses } = await makeProject({ addresses: ["hello"] });
    await deleteAddress(env, owner(), addresses.hello!.id);
    expect(await listAddresses(env, owner(), project.id)).toEqual([]);
    expect((await appError(deleteAddress(env, owner(), addresses.hello!.id))).status).toBe(404);
  });

  it("lists addresses for the owner and for an agent with a grant, not for other agents", async () => {
    const { project } = await makeProject({ addresses: ["hello", "billing"] });
    expect((await listAddresses(env, owner(), project.id)).map((a) => a.local_part)).toEqual(["billing", "hello"]);
    const granted = agent({ [project.id]: { permissions: ["email_read"] } });
    expect(await listAddresses(env, granted, project.id)).toHaveLength(2);
    expect((await appError(listAddresses(env, agent(), project.id))).status).toBe(404);
  });

  it("address changes are owner-only", async () => {
    const { project, addresses } = await makeProject({ addresses: ["hello"] });
    const granted = agent({ [project.id]: { permissions: ["email_read", "templates_write"] } });
    expect((await appError(createAddress(env, granted, project.id, { local_part: "x" }))).status).toBe(403);
    expect((await appError(updateAddress(env, granted, addresses.hello!.id, { can_send: false }))).status).toBe(403);
    expect((await appError(deleteAddress(env, granted, addresses.hello!.id))).status).toBe(403);
  });
});

describe("routeFor", () => {
  it("prefers the exact address over the catch-all", async () => {
    const { project, addresses } = await makeProject({ addresses: ["hello", "*"] });
    const exact = await routeFor(env, ` Hello@${project.domain.toUpperCase()} `);
    expect(exact?.project.id).toBe(project.id);
    expect(exact?.address.id).toBe(addresses.hello!.id);
    const caught = await routeFor(env, `someone@${project.domain}`);
    expect(caught?.address.id).toBe(addresses["*"]!.id);
  });

  it("returns null for an unknown address without a catch-all, and for an unknown domain", async () => {
    const { project } = await makeProject({ addresses: ["hello"] });
    expect(await routeFor(env, `someone@${project.domain}`)).toBeNull();
    expect(await routeFor(env, `hello@${uniqueDomain("unknown")}`)).toBeNull();
  });
});

describe("routeFor with a plus address", () => {
  const routed = async (recipient: string) => (await routeFor(env, recipient))?.address.local_part ?? null;

  it("prefers the exact row, then the base address, then the catch-all", async () => {
    const { project } = await makeProject({ addresses: ["signup", "signup+vip", "*"] });
    expect(await routed(`signup+vip@${project.domain}`)).toBe("signup+vip");
    expect(await routed(`Signup+Other@${project.domain}`)).toBe("signup");
    expect(await routed(`signup+@${project.domain}`)).toBe("signup");
    expect(await routed(`nobody+x@${project.domain}`)).toBe("*");
  });

  it("strips from the first plus", async () => {
    const { project } = await makeProject({ addresses: ["signup", "signup+a"] });
    expect(await routed(`signup+a+b@${project.domain}`)).toBe("signup");
  });

  it("finds nothing without a base address or catch-all, or when only a tag is left", async () => {
    const { project } = await makeProject({ addresses: ["signup"] });
    expect(await routed(`nobody+x@${project.domain}`)).toBeNull();
    expect(await routed(`+signup@${project.domain}`)).toBeNull();
  });

  it("sends a leading-plus recipient to the catch-all", async () => {
    const { project } = await makeProject({ addresses: ["signup", "*"] });
    expect(await routed(`+signup@${project.domain}`)).toBe("*");
  });
});

describe("senderAddress", () => {
  it("finds a sending address of the project, ignoring case and spaces", async () => {
    const { project, addresses } = await makeProject({ addresses: ["hello"] });
    expect((await senderAddress(env, project.id, `hello@${project.domain}`))?.id).toBe(addresses.hello!.id);
    expect((await senderAddress(env, project.id, ` HELLO@${project.domain.toUpperCase()}`))?.id).toBe(addresses.hello!.id);
  });

  it("returns null for another domain, an address that cannot send, the catch-all, and an unknown address", async () => {
    const other = await makeProject({ addresses: ["hello"] });
    const { project } = await makeProject({ addresses: ["hello", { local_part: "noreply", can_send: false }, "*"] });
    expect(await senderAddress(env, project.id, `hello@${other.project.domain}`)).toBeNull();
    expect(await senderAddress(env, project.id, `noreply@${project.domain}`)).toBeNull();
    expect(await senderAddress(env, project.id, `*@${project.domain}`)).toBeNull();
    expect(await senderAddress(env, project.id, `nobody@${project.domain}`)).toBeNull();
  });

  it("does not accept a plus address of a sender", async () => {
    const { project } = await makeProject({ addresses: ["hello"] });
    expect(await senderAddress(env, project.id, `hello+tag@${project.domain}`)).toBeNull();
  });

  it("404s on an unknown project", async () => {
    expect((await appError(senderAddress(env, crypto.randomUUID(), "a@b.example"))).status).toBe(404);
  });
});

describe("deleteProject", () => {
  it("removes the project, its rows, and its R2 objects under raw/<id>/ and body/<id>/ only", async () => {
    const { project } = await makeProject({ addresses: ["hello"] });
    const other = await makeProject();
    const keys = [`raw/${project.id}/a.eml`, `raw/${project.id}/b.eml`, `body/${project.id}/a.json`];
    for (const key of keys) await env.MAIL.put(key, "x");
    await env.MAIL.put(`raw/${other.project.id}/keep.eml`, "x");

    await deleteProject(env, owner(), project.id);

    for (const key of keys) expect(await env.MAIL.head(key)).toBeNull();
    expect(await env.MAIL.head(`raw/${other.project.id}/keep.eml`)).not.toBeNull();
    expect((await appError(getProject(env, project.id))).status).toBe(404);
    const left = await env.DB.prepare("SELECT count(*) AS n FROM addresses WHERE project_id = ?").bind(project.id).first("n");
    expect(left).toBe(0);
  });

  it("deletes more than one page of R2 objects", async () => {
    const { project } = await makeProject();
    const keys = Array.from({ length: 1005 }, (_, i) => `raw/${project.id}/${String(i).padStart(4, "0")}.eml`);
    for (let i = 0; i < keys.length; i += 100) await Promise.all(keys.slice(i, i + 100).map((key) => env.MAIL.put(key, "x")));
    await deleteProject(env, owner(), project.id);
    expect((await env.MAIL.list({ prefix: `raw/${project.id}/` })).objects).toHaveLength(0);
  });

  it("404s on an unknown project and is owner-only", async () => {
    const { project } = await makeProject();
    expect((await appError(deleteProject(env, owner(), crypto.randomUUID()))).status).toBe(404);
    expect((await appError(deleteProject(env, agent({ [project.id]: { permissions: ["email_read"] } }), project.id))).status).toBe(403);
  });
});
