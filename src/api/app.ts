import { type Context, Hono } from "hono";
import { ownerFromRequest } from "../auth/access";
import type { Actor } from "../auth/actor";
import type { Env } from "../env";
import { imageHeaders } from "../lib/images";
import { AppError, badRequest } from "../lib/util";
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  revokeAgent,
  rotateAgentKey,
  updateAgent,
} from "../services/agents";
import { approveConnect, beginConnect, denyConnect, type ServiceResult } from "../services/connect";
import { clearBounced, listBounced } from "../services/delivery";
import { deleteMessage, deleteMessages } from "../services/deletion";
import { checkProjectDns } from "../services/dns";
import {
  addImageSender,
  getInlineImage,
  getRemoteImage,
  listImageSenders,
  removeImageSender,
  type ServedImage,
} from "../services/images";
import {
  countMessages,
  getMessage,
  getRawMessage,
  listMessages,
  type MessageFilter,
  type MessageStatus,
} from "../services/messages";
import {
  approveDraft,
  createDraft,
  discardDraft,
  type OutboundResult,
  resolveStuck,
  retryFailed,
  sendNow,
  updateDraft,
} from "../services/outbound";
import {
  createAddress,
  createProject,
  deleteAddress,
  deleteProject,
  getProjectDetail,
  listProjects,
  updateAddress,
  updateProject,
} from "../services/projects";
import { deletePushSubscription, pushStatus, subscribePush, testPushSubscription, updatePushSubscription } from "../services/push";
import { listZones, runSetup, setupAvailability, setupStatus } from "../services/setup";
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  previewTemplate,
  previewUnsavedTemplate,
  updateTemplate,
} from "../services/templates";
import type {
  ApiError,
  DeleteMessagesResponse,
  DnsCheckResponse,
  ImageSenderListResponse,
  ImageSenderResponse,
  ProjectSetupResponse,
  PushStatusResponse,
  PushSubscriptionResponse,
  PushTestResponse,
  RunSetupResponse,
  SendResponse,
  SetupAvailabilityResponse,
  ZoneListResponse,
} from "./types";

type ApiEnv = { Bindings: Env; Variables: { actor: Actor } };
type Ctx = Context<ApiEnv>;

const errorBody = (code: string, message: string, details?: unknown): ApiError => ({
  error: details === undefined ? { code, message } : { code, message, details },
});

/** The request's JSON body as an object; {} when there is none. */
async function body(c: Ctx): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AppError(400, "invalid_json", "The request body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AppError(400, "invalid_json", "The request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

/**
 * Anything that sends answers 200 when Cloudflare accepted the message and 502 when it did not, with
 * `sent: false` and an `error` too, so a client cannot read a failed send as a success.
 */
function sendResponse(c: Ctx, result: OutboundResult) {
  if (result.message.status === "failed") {
    const failed: SendResponse = {
      ...result,
      sent: false,
      ...errorBody("send_failed", result.message.error ?? "The message could not be sent"),
    };
    return c.json(failed, 502);
  }
  const ok: SendResponse = { ...result, sent: true };
  return c.json(ok, 200);
}

function messageFilter(c: Ctx): MessageFilter {
  const query = c.req.query();
  const filter: MessageFilter = {};
  if (query.project_id) filter.project_id = query.project_id;
  if (query.direction) filter.direction = query.direction as MessageFilter["direction"];
  if (query.status) filter.status = query.status.split(",").map((status) => status.trim()).filter(Boolean) as MessageStatus[];
  if (query.author_kind) filter.author_kind = query.author_kind as MessageFilter["author_kind"];
  if (query.thread_id) filter.thread_id = query.thread_id;
  if (query.q) filter.q = query.q;
  // An empty `to` is refused by the service, not ignored: the caller asked for one recipient's mail.
  if (query.to !== undefined) filter.to = query.to;
  if (query.limit) {
    const limit = Number(query.limit);
    if (!Number.isFinite(limit)) throw badRequest("limit must be a number");
    filter.limit = limit;
  }
  if (query.cursor) filter.cursor = query.cursor;
  return filter;
}

export const api = new Hono<ApiEnv>().basePath("/api");

// Registered first, so every response gets them: errors, 401s and 404s included.
api.use("*", async (c, next) => {
  await next();
  // Only the image routes set their own (private, immutable content); everything else is no-store.
  if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Content-Type-Options", "nosniff");
});

// The panel's only login. Nothing under /api runs without it; agent keys are not accepted here.
// Runs before the body is read, so an unauthenticated caller cannot make the Worker read one.
api.use("*", async (c, next) => {
  c.set("actor", await ownerFromRequest(c.req.raw, c.env));
  await next();
});

/*
 * Cross-site requests. Access signs the browser in with a cookie and turns it into the
 * Cf-Access-Jwt-Assertion header at the edge, so a page on another site that makes the owner's
 * browser post here would arrive with a valid token. Two checks stop that: a state-changing request
 * that carries an Origin must come from this origin, and a body must be JSON, which a plain HTML form
 * cannot send and which makes browsers ask first (CORS preflight, which this API never grants).
 */
api.use("*", async (c, next) => {
  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") {
    const origin = c.req.header("Origin");
    if (origin !== undefined && origin !== new URL(c.req.url).origin) {
      throw new AppError(403, "cross_origin", "Cross-site requests are not allowed");
    }
    // Read here (Hono keeps it for the route): a header can be missing or wrong, the body cannot.
    if ((await c.req.text()).length) {
      const type = (c.req.header("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (type !== "application/json") throw new AppError(415, "unsupported_media_type", "Send the body as application/json");
    }
  }
  await next();
});

api.onError((error, c) => {
  if (error instanceof AppError) {
    return c.json(errorBody(error.code, error.message, error.details), error.status);
  }
  console.error("Unhandled API error", error);
  return c.json(errorBody("internal", "Something went wrong"), 500);
});

api.notFound((c) => c.json(errorBody("not_found", "No such API route"), 404));

// ---- Me

api.get("/me", (c) => {
  const actor = c.get("actor");
  return c.json({ email: actor.kind === "owner" ? actor.email : "" });
});

api.get("/counts", async (c) => c.json(await countMessages(c.env, c.get("actor"))));

// ---- Projects and addresses

api.get("/projects", async (c) => c.json({ projects: await listProjects(c.env, c.get("actor")) }));
api.post("/projects", async (c) => c.json({ project: await createProject(c.env, c.get("actor"), await body(c)) }, 201));
api.get("/projects/:id", async (c) => c.json({ project: await getProjectDetail(c.env, c.get("actor"), c.req.param("id")) }));
api.patch("/projects/:id", async (c) =>
  c.json({ project: await updateProject(c.env, c.get("actor"), c.req.param("id"), await body(c)) }),
);
api.delete("/projects/:id", async (c) => {
  await deleteProject(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});
api.post("/projects/:id/dns-check", async (c) => {
  const result: DnsCheckResponse = await checkProjectDns(c.env, c.get("actor"), c.req.param("id"));
  return c.json(result);
});

// ---- Cloudflare setup (owner only; no MCP tool)

api.get("/setup", (c) => {
  const result: SetupAvailabilityResponse = setupAvailability(c.env, c.get("actor"));
  return c.json(result);
});
api.get("/zones", async (c) => {
  const result: ZoneListResponse = await listZones(c.env, c.get("actor"));
  return c.json(result);
});
api.get("/projects/:id/setup", async (c) => {
  const result: ProjectSetupResponse = { setup: await setupStatus(c.env, c.get("actor"), c.req.param("id")) };
  return c.json(result);
});
api.post("/projects/:id/setup", async (c) => {
  const result: RunSetupResponse = await runSetup(c.env, c.get("actor"), c.req.param("id"), await body(c));
  return c.json(result);
});

api.post("/projects/:id/addresses", async (c) =>
  c.json({ address: await createAddress(c.env, c.get("actor"), c.req.param("id"), await body(c)) }, 201),
);
api.patch("/addresses/:id", async (c) =>
  c.json({ address: await updateAddress(c.env, c.get("actor"), c.req.param("id"), await body(c)) }),
);
api.delete("/addresses/:id", async (c) => {
  await deleteAddress(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});

// ---- Templates

api.get("/templates", async (c) => {
  const projectId = c.req.query("project_id");
  return c.json({ templates: await listTemplates(c.env, c.get("actor"), projectId ? { project_id: projectId } : {}) });
});
api.post("/templates/preview", async (c) =>
  c.json({ rendered: await previewUnsavedTemplate(c.env, c.get("actor"), await body(c)) }),
);
api.post("/projects/:id/templates", async (c) =>
  c.json({ template: await createTemplate(c.env, c.get("actor"), c.req.param("id"), await body(c)) }, 201),
);
api.get("/projects/:id/templates/:templateId", async (c) =>
  c.json({ template: await getTemplate(c.env, c.get("actor"), c.req.param("id"), c.req.param("templateId")) }),
);
api.patch("/projects/:id/templates/:templateId", async (c) =>
  c.json({
    template: await updateTemplate(c.env, c.get("actor"), c.req.param("id"), c.req.param("templateId"), await body(c)),
  }),
);
api.delete("/projects/:id/templates/:templateId", async (c) => {
  await deleteTemplate(c.env, c.get("actor"), c.req.param("id"), c.req.param("templateId"));
  return c.body(null, 204);
});
api.post("/projects/:id/templates/:templateId/render", async (c) =>
  c.json({
    rendered: await previewTemplate(c.env, c.get("actor"), c.req.param("id"), c.req.param("templateId"), await body(c)),
  }),
);

// ---- Messages

/**
 * An image response. The image routes are GETs that make the Worker fetch or parse something, so a
 * request another site started (an <img> on its page) is refused when the browser says so.
 */
function imageResponse(image: ServedImage): Response {
  return new Response(image.bytes, { headers: imageHeaders(image.type, image.bytes.byteLength) });
}

function refuseCrossSite(c: Ctx) {
  const site = c.req.header("Sec-Fetch-Site");
  if (site !== undefined && site !== "same-origin" && site !== "none") {
    throw new AppError(403, "cross_origin", "Cross-site requests are not allowed");
  }
}

api.get("/messages", async (c) => c.json(await listMessages(c.env, c.get("actor"), messageFilter(c))));
api.get("/messages/:id", async (c) => c.json({ message: await getMessage(c.env, c.get("actor"), c.req.param("id")) }));
api.get("/messages/:id/raw", async (c) => {
  const { message, raw } = await getRawMessage(c.env, c.get("actor"), c.req.param("id"));
  // Always a download, never shown inline: the content is whatever the sender wrote.
  return new Response(raw, {
    headers: {
      "Content-Type": "message/rfc822",
      "Content-Disposition": `attachment; filename="message-${message.id}.eml"`,
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
});

api.get("/messages/:id/inline/:cid", async (c) => {
  refuseCrossSite(c);
  return imageResponse(await getInlineImage(c.env, c.get("actor"), c.req.param("id"), c.req.param("cid")));
});
api.get("/messages/:id/remote-image", async (c) => {
  refuseCrossSite(c);
  return imageResponse(await getRemoteImage(c.env, c.get("actor"), c.req.param("id"), c.req.query("url")));
});

api.post("/messages", async (c) => {
  const { mode, ...input } = await body(c);
  if (mode === "draft") return c.json(await createDraft(c.env, c.get("actor"), input), 201);
  if (mode === "send") return sendResponse(c, await sendNow(c.env, c.get("actor"), input));
  throw badRequest('mode is "send" or "draft"');
});
api.patch("/messages/:id", async (c) => c.json(await updateDraft(c.env, c.get("actor"), c.req.param("id"), await body(c))));
api.delete("/messages/:id", async (c) => {
  await deleteMessage(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});
// Bulk. A POST: many clients and proxies drop the body of a DELETE.
api.post("/messages/delete", async (c) => {
  const result: DeleteMessagesResponse = await deleteMessages(c.env, c.get("actor"), (await body(c)).ids);
  return c.json(result);
});
api.post("/messages/:id/approve", async (c) => {
  const { version } = await body(c);
  // The panel must say which version the owner looked at, so an agent's later edit is not sent unseen.
  if (typeof version !== "string" || !version) throw badRequest("Give the version of the draft you are approving");
  return sendResponse(c, await approveDraft(c.env, c.get("actor"), c.req.param("id"), { expected_version: version }));
});
api.post("/messages/:id/discard", async (c) => c.json(await discardDraft(c.env, c.get("actor"), c.req.param("id"))));
api.post("/messages/:id/retry", async (c) => sendResponse(c, await retryFailed(c.env, c.get("actor"), c.req.param("id"))));
api.post("/messages/:id/resolve", async (c) => {
  const { outcome } = await body(c);
  return c.json(await resolveStuck(c.env, c.get("actor"), c.req.param("id"), outcome as "sent" | "failed"));
});

// ---- Agents

api.get("/agents", async (c) => c.json({ agents: await listAgents(c.env, c.get("actor")) }));
api.post("/agents", async (c) => c.json(await createAgent(c.env, c.get("actor"), await body(c)), 201));
api.get("/agents/:id", async (c) => c.json({ agent: await getAgent(c.env, c.get("actor"), c.req.param("id")) }));
api.patch("/agents/:id", async (c) => c.json({ agent: await updateAgent(c.env, c.get("actor"), c.req.param("id"), await body(c)) }));
api.delete("/agents/:id", async (c) => {
  await deleteAgent(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});
api.post("/agents/:id/revoke", async (c) => c.json({ agent: await revokeAgent(c.env, c.get("actor"), c.req.param("id")) }));
api.post("/agents/:id/rotate", async (c) => c.json(await rotateAgentKey(c.env, c.get("actor"), c.req.param("id"))));

// ---- Connecting an app (the OAuth approval page, docs/mcp-oauth.md)

/** A JSON answer with the consent binding cookie the service set or cleared. */
function withCookies<T>(c: Ctx, result: ServiceResult<T>): Response {
  const response = c.json(result.body as object);
  for (const cookie of result.cookies) response.headers.append("Set-Cookie", cookie);
  return response;
}

api.post("/oauth/authorize", async (c) => withCookies(c, await beginConnect(c.env, c.get("actor"), c.req.raw, (await body(c)).query)));
api.post("/oauth/approve", async (c) => withCookies(c, await approveConnect(c.env, c.get("actor"), c.req.raw, await body(c))));
api.post("/oauth/deny", async (c) => withCookies(c, await denyConnect(c.env, c.get("actor"), c.req.raw, await body(c))));

// ---- Senders whose remote images load automatically (owner only; no MCP tool)

api.get("/projects/:id/image-senders", async (c) => {
  const result: ImageSenderListResponse = { senders: await listImageSenders(c.env, c.get("actor"), c.req.param("id")) };
  return c.json(result);
});
api.post("/projects/:id/image-senders", async (c) => {
  const result: ImageSenderResponse = { sender: await addImageSender(c.env, c.get("actor"), c.req.param("id"), await body(c)) };
  return c.json(result, 201);
});
api.delete("/projects/:id/image-senders/:address", async (c) => {
  await removeImageSender(c.env, c.get("actor"), c.req.param("id"), c.req.param("address"));
  return c.body(null, 204);
});

// ---- Bounces

api.get("/projects/:id/bounced", async (c) => c.json({ bounced: await listBounced(c.env, c.get("actor"), c.req.param("id")) }));
api.delete("/projects/:id/bounced/:address", async (c) => {
  await clearBounced(c.env, c.get("actor"), c.req.param("id"), c.req.param("address"));
  return c.body(null, 204);
});

// ---- Push notifications (owner only; no MCP tool)

api.get("/push", async (c) => {
  const result: PushStatusResponse = await pushStatus(c.env, c.get("actor"));
  return c.json(result);
});
api.post("/push/subscriptions", async (c) => {
  const result: PushSubscriptionResponse = { subscription: await subscribePush(c.env, c.get("actor"), await body(c)) };
  return c.json(result, 201);
});
api.patch("/push/subscriptions/:id", async (c) => {
  const result: PushSubscriptionResponse = {
    subscription: await updatePushSubscription(c.env, c.get("actor"), c.req.param("id"), await body(c)),
  };
  return c.json(result);
});
api.delete("/push/subscriptions/:id", async (c) => {
  await deletePushSubscription(c.env, c.get("actor"), c.req.param("id"));
  return c.body(null, 204);
});
api.post("/push/subscriptions/:id/test", async (c) => {
  const result: PushTestResponse = await testPushSubscription(c.env, c.get("actor"), c.req.param("id"));
  return c.json(result);
});
