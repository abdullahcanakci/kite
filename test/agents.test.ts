import { describe, expect, it } from "vitest";
import { actorFromKey, generateKey, hashKey, keyHint, looksLikeKey } from "../src/auth/keys";
import { sha256Hex } from "../src/lib/util";
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  revokeAgent,
  rotateAgentKey,
  updateAgent,
} from "../src/services/agents";
import { deleteProject, updateAddress } from "../src/services/projects";
import { agent, appError, env, makeProject, owner } from "./helpers";

const none = {
  email_read: false,
  email_draft: false,
  email_send_template: false,
  email_send_free: false,
  email_delete: false,
  templates_read: false,
  templates_write: false,
};

const row = (id: string) =>
  env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(id).first<Record<string, string | null>>();

describe("keys", () => {
  it("look like kite_ + 43 base64url characters and differ each time", () => {
    const a = generateKey();
    const b = generateKey();
    expect(a).toMatch(/^kite_[A-Za-z0-9_-]{43}$/);
    expect(looksLikeKey(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(keyHint(a)).toBe(a.slice(-4));
    expect(looksLikeKey("kite_short")).toBe(false);
    expect(looksLikeKey(`${a} `)).toBe(false);
  });
});

describe("createAgent", () => {
  it("stores the key's hash and hint, never the key, and returns the key once", async () => {
    const { project, addresses } = await makeProject();
    const { agent: created, key } = await createAgent(env, owner(), {
      name: " Billing bot ",
      grants: [{ project_id: project.id, permissions: { email_send_template: true }, sender_address_ids: [addresses.billing!.id] }],
    });
    expect(created.name).toBe("Billing bot");
    expect(created.kind).toBe("headless");
    expect(created.key_hint).toBe(key.slice(-4));
    expect(created).not.toHaveProperty("key_hash");
    expect(created).not.toHaveProperty("key");

    const stored = (await row(created.id))!;
    expect(stored.key_hash).toBe(await sha256Hex(key));
    expect(stored.key_hash).toBe(await hashKey(key));
    expect(Object.values(stored)).not.toContain(key);
    expect(JSON.stringify(await listAgents(env, owner()))).not.toContain(key);
    expect(JSON.stringify(await getAgent(env, owner(), created.id))).not.toContain(stored.key_hash);
  });

  it("returns grants per project with all permissions and sender ids", async () => {
    const { project, addresses } = await makeProject({ name: "Shop" });
    const { agent: created } = await createAgent(env, owner(), {
      name: "Shop bot",
      kind: "headless",
      grants: [
        {
          project_id: project.id,
          permissions: { email_read: true, templates_read: true, email_draft: false },
          sender_address_ids: [addresses.hello!.id, addresses.hello!.id],
        },
      ],
    });
    expect(created.kind).toBe("headless");
    expect(created.client).toBeNull();
    expect(created.connected).toBeNull();
    expect(created.grants).toEqual([
      {
        project_id: project.id,
        project_name: "Shop",
        project_domain: project.domain,
        permissions: { ...none, email_read: true, templates_read: true },
        sender_address_ids: [addresses.hello!.id],
      },
    ]);
  });

  it("allows a draft or send grant with no senders", async () => {
    const { project } = await makeProject();
    const { agent: created } = await createAgent(env, owner(), {
      name: "Drafter",
      grants: [{ project_id: project.id, permissions: { email_draft: true, email_send_free: true } }],
    });
    expect(created.grants[0]!.sender_address_ids).toEqual([]);
  });

  it("rejects a sender from another project, one that cannot send, and an unknown one, writing nothing", async () => {
    const a = await makeProject();
    const b = await makeProject({ addresses: ["hello", { local_part: "noreply", can_send: false }, "*"] });
    const before = (await listAgents(env, owner())).length;
    const attempt = (senderId: string) =>
      createAgent(env, owner(), {
        name: "Bad",
        grants: [
          { project_id: b.project.id, permissions: { email_read: true } },
          { project_id: a.project.id, permissions: { email_send_free: true }, sender_address_ids: [senderId] },
        ],
      });
    expect((await appError(attempt(b.addresses.hello!.id))).status).toBe(400);
    expect((await appError(attempt(b.addresses.noreply!.id))).status).toBe(400);
    expect((await appError(attempt(b.addresses["*"]!.id))).status).toBe(400);
    expect((await appError(attempt(crypto.randomUUID()))).status).toBe(400);
    expect((await listAgents(env, owner())).length).toBe(before);
  });

  it("validates name, kind, projects and permissions", async () => {
    const { project } = await makeProject();
    const bad = async (input: Record<string, unknown>) => (await appError(createAgent(env, owner(), { name: "A", ...input }))).status;
    expect(await bad({ name: " " })).toBe(400);
    expect(await bad({ name: "x".repeat(81) })).toBe(400);
    expect(await bad({ kind: "robot" })).toBe(400);
    // An oauth agent comes only from approving the app; it never gets a Kite key.
    expect(await bad({ kind: "oauth" })).toBe(400);
    expect(await bad({ grants: "all" })).toBe(400);
    expect(await bad({ grants: [{}] })).toBe(400);
    expect(await bad({ grants: [{ project_id: crypto.randomUUID() }] })).toBe(404);
    expect(await bad({ grants: [{ project_id: project.id }, { project_id: project.id }] })).toBe(400);
    expect(await bad({ grants: [{ project_id: project.id, permissions: { admin: true } }] })).toBe(400);
    expect(await bad({ grants: [{ project_id: project.id, permissions: { email_read: "yes" } }] })).toBe(400);
    expect(await bad({ grants: [{ project_id: project.id, permissions: ["email_read"] }] })).toBe(400);
    expect(await bad({ grants: [{ project_id: project.id, sender_address_ids: "x" }] })).toBe(400);
  });
});

describe("actorFromKey", () => {
  it("maps grants and senders into the Actor", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const { agent: created, key } = await createAgent(env, owner(), {
      name: "Mapper",
      grants: [
        {
          project_id: a.project.id,
          permissions: { email_read: true, email_send_template: true, templates_read: true },
          sender_address_ids: [a.addresses.billing!.id],
        },
        { project_id: b.project.id, permissions: { email_draft: true } },
      ],
    });
    const actor = await actorFromKey(env, key);
    expect(actor).not.toBeNull();
    if (actor?.kind !== "agent") throw new Error("expected an agent");
    expect(actor.agentId).toBe(created.id);
    expect(actor.name).toBe("Mapper");
    expect([...actor.grants.keys()].sort()).toEqual([a.project.id, b.project.id].sort());
    expect([...actor.grants.get(a.project.id)!.permissions].sort()).toEqual(["email_read", "email_send_template", "templates_read"]);
    expect([...actor.grants.get(a.project.id)!.senders]).toEqual([a.addresses.billing!.id]);
    expect([...actor.grants.get(b.project.id)!.permissions]).toEqual(["email_draft"]);
    expect(actor.grants.get(b.project.id)!.senders.size).toBe(0);
  });

  it("drops a sender whose address can no longer send", async () => {
    const { project, addresses } = await makeProject();
    const { key } = await createAgent(env, owner(), {
      name: "Sender",
      grants: [{ project_id: project.id, permissions: { email_send_free: true }, sender_address_ids: [addresses.hello!.id] }],
    });
    await updateAddress(env, owner(), addresses.hello!.id, { can_send: false });
    const actor = await actorFromKey(env, key);
    if (actor?.kind !== "agent") throw new Error("expected an agent");
    expect(actor.grants.get(project.id)!.senders.size).toBe(0);
  });

  it("returns null for unknown, malformed and revoked keys", async () => {
    expect(await actorFromKey(env, generateKey())).toBeNull();
    expect(await actorFromKey(env, "")).toBeNull();
    expect(await actorFromKey(env, "Bearer something")).toBeNull();
    const { agent: created, key } = await createAgent(env, owner(), { name: "Doomed" });
    expect(await actorFromKey(env, key)).not.toBeNull();
    await revokeAgent(env, owner(), created.id);
    expect(await actorFromKey(env, key)).toBeNull();
  });

  it("updates last_used_at at most once a minute", async () => {
    const { agent: created, key } = await createAgent(env, owner(), { name: "Busy" });
    expect((await row(created.id))!.last_used_at).toBeNull();

    await actorFromKey(env, key);
    const firstUse = (await row(created.id))!.last_used_at!;
    expect(firstUse).not.toBeNull();

    // A recent value is left alone.
    const recent = new Date(Date.now() - 30_000).toISOString();
    await env.DB.prepare("UPDATE agents SET last_used_at = ? WHERE id = ?").bind(recent, created.id).run();
    await actorFromKey(env, key);
    expect((await row(created.id))!.last_used_at).toBe(recent);

    // An older one is refreshed.
    const old = new Date(Date.now() - 120_000).toISOString();
    await env.DB.prepare("UPDATE agents SET last_used_at = ? WHERE id = ?").bind(old, created.id).run();
    await actorFromKey(env, key);
    expect((await row(created.id))!.last_used_at! > old).toBe(true);
  });
});

describe("updateAgent", () => {
  it("renames and replaces all grants and senders", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const { agent: created, key } = await createAgent(env, owner(), {
      name: "Old",
      grants: [{ project_id: a.project.id, permissions: { email_read: true }, sender_address_ids: [a.addresses.hello!.id] }],
    });
    const updated = await updateAgent(env, owner(), created.id, {
      name: "New",
      grants: [{ project_id: b.project.id, permissions: { templates_write: true }, sender_address_ids: [b.addresses.billing!.id] }],
    });
    expect(updated.name).toBe("New");
    expect(updated.grants.map((g) => g.project_id)).toEqual([b.project.id]);
    expect(updated.grants[0]!.permissions).toEqual({ ...none, templates_write: true });
    expect(updated.grants[0]!.sender_address_ids).toEqual([b.addresses.billing!.id]);
    const senders = await env.DB.prepare("SELECT address_id FROM agent_senders WHERE agent_id = ?").bind(created.id).all();
    expect(senders.results).toEqual([{ address_id: b.addresses.billing!.id }]);

    const actor = await actorFromKey(env, key);
    if (actor?.kind !== "agent") throw new Error("expected an agent");
    expect(actor.name).toBe("New");
    expect([...actor.grants.keys()]).toEqual([b.project.id]);
  });

  it("keeps grants when only the name changes, clears them with an empty list", async () => {
    const { project } = await makeProject();
    const { agent: created } = await createAgent(env, owner(), {
      name: "Keep",
      grants: [{ project_id: project.id, permissions: { email_read: true } }],
    });
    expect((await updateAgent(env, owner(), created.id, { name: "Kept" })).grants).toHaveLength(1);
    expect((await updateAgent(env, owner(), created.id, { grants: [] })).grants).toEqual([]);
  });

  it("changes nothing when a grant is invalid", async () => {
    const a = await makeProject();
    const b = await makeProject();
    const { agent: created } = await createAgent(env, owner(), {
      name: "Stable",
      grants: [{ project_id: a.project.id, permissions: { email_read: true } }],
    });
    const error = await appError(
      updateAgent(env, owner(), created.id, {
        name: "Changed",
        grants: [{ project_id: a.project.id, sender_address_ids: [b.addresses.hello!.id] }],
      }),
    );
    expect(error.status).toBe(400);
    const after = await getAgent(env, owner(), created.id);
    expect(after.name).toBe("Stable");
    expect(after.grants[0]!.permissions.email_read).toBe(true);
  });

  it("404s on an unknown agent", async () => {
    expect((await appError(updateAgent(env, owner(), crypto.randomUUID(), { name: "x" }))).status).toBe(404);
  });
});

describe("revoke, rotate, delete", () => {
  it("rotating returns a new key once; the old key stops working", async () => {
    const { agent: created, key } = await createAgent(env, owner(), { name: "Rotor" });
    const rotated = await rotateAgentKey(env, owner(), created.id);
    expect(rotated.key).not.toBe(key);
    expect(rotated.agent.key_hint).toBe(rotated.key.slice(-4));
    expect((await row(created.id))!.key_hash).toBe(await hashKey(rotated.key));
    expect(await actorFromKey(env, key)).toBeNull();
    expect(await actorFromKey(env, rotated.key)).not.toBeNull();
  });

  it("revoking keeps the record and its first revoked_at; a revoked agent cannot be rotated", async () => {
    const { agent: created } = await createAgent(env, owner(), { name: "Gone" });
    const revoked = await revokeAgent(env, owner(), created.id);
    expect(revoked.revoked_at).not.toBeNull();
    expect((await revokeAgent(env, owner(), created.id)).revoked_at).toBe(revoked.revoked_at);
    expect((await appError(rotateAgentKey(env, owner(), created.id))).status).toBe(409);
  });

  it("deleting removes the agent, its grants and senders", async () => {
    const { project, addresses } = await makeProject();
    const { agent: created, key } = await createAgent(env, owner(), {
      name: "Temp",
      grants: [{ project_id: project.id, permissions: { email_read: true }, sender_address_ids: [addresses.hello!.id] }],
    });
    await deleteAgent(env, owner(), created.id);
    expect(await actorFromKey(env, key)).toBeNull();
    expect((await appError(getAgent(env, owner(), created.id))).status).toBe(404);
    for (const table of ["agent_grants", "agent_senders"]) {
      expect(await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE agent_id = ?`).bind(created.id).first("n")).toBe(0);
    }
    expect((await appError(deleteAgent(env, owner(), created.id))).status).toBe(404);
  });

  it("deleting a project drops the agent's grant there", async () => {
    const { project } = await makeProject();
    const { agent: created } = await createAgent(env, owner(), {
      name: "Orphan",
      grants: [{ project_id: project.id, permissions: { email_read: true } }],
    });
    await deleteProject(env, owner(), project.id);
    expect((await getAgent(env, owner(), created.id)).grants).toEqual([]);
  });
});

describe("only the owner manages agents", () => {
  it("refuses every operation to an agent, even one with every permission", async () => {
    const { project } = await makeProject();
    const { agent: created } = await createAgent(env, owner(), { name: "Target" });
    const strong = agent({
      [project.id]: {
        permissions: ["email_read", "email_draft", "email_send_template", "email_send_free", "email_delete", "templates_read", "templates_write"],
      },
    });
    const calls: (() => Promise<unknown>)[] = [
      () => listAgents(env, strong),
      () => getAgent(env, strong, created.id),
      () => createAgent(env, strong, { name: "x" }),
      () => updateAgent(env, strong, created.id, { name: "x" }),
      () => revokeAgent(env, strong, created.id),
      () => rotateAgentKey(env, strong, created.id),
      () => deleteAgent(env, strong, created.id),
    ];
    for (const call of calls) expect((await appError(call())).status).toBe(403);
    expect((await getAgent(env, owner(), created.id)).revoked_at).toBeNull();
  });
});
