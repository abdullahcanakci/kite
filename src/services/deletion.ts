import { type Actor, can, require } from "../auth/actor";
import type { Env } from "../env";
import { AppError, badRequest, conflict, notFound } from "../lib/util";
import { all } from "./db";
import { imageCachePrefix } from "./images";
import { canSee, type MessageRow } from "./messages";

/*
 * Deleting messages, for good: no trash, no restore and no record that the message existed, so a
 * delivery Cloudflare repeats afterwards is stored again. Replies keep their thread_id and
 * in_reply_to; every reader of those tolerates a message that is gone.
 */

/** Most messages one bulk delete takes. */
export const DELETE_MAX = 100;

/** What happened to one id of a bulk delete. */
export interface DeleteOutcome {
  id: string;
  deleted: boolean;
  /** Why it was not deleted: `not_found`, `forbidden` or `conflict` (being sent). */
  error?: { code: string; message: string };
}

export interface DeleteMessagesResult {
  /** How many were deleted. */
  deleted: number;
  /** One per distinct id, in the order given. */
  results: DeleteOutcome[];
}

type Target = Pick<MessageRow, "id" | "project_id" | "author_agent_id" | "status">;
type Deleted = Pick<MessageRow, "id" | "project_id" | "raw_key" | "body_key">;

// The ids go in as one JSON parameter: D1 allows 100 bound parameters per query.
const IDS = "id IN (SELECT value FROM json_each(?))";

const beingSent = () => conflict("This message is being sent. It can be deleted once the send has finished.");

/**
 * email_delete is enough by itself: it does not need email_read. A message the agent can neither
 * delete nor see is answered as a missing one, before its status is looked at.
 */
function checkDeletable(actor: Actor, row: Target | undefined): void {
  if (!row || !(can(actor, row.project_id, "email_delete") || canSee(actor, row))) throw notFound("Message");
  require(actor, row.project_id, "email_delete");
  if (row.status === "sending") throw beingSent();
}

const targets = async (env: Env, ids: string[]): Promise<Map<string, Target>> => {
  const rows = await all<Target>(env.DB, `SELECT id, project_id, author_agent_id, status FROM messages WHERE ${IDS}`, JSON.stringify(ids));
  return new Map(rows.map((row) => [row.id, row]));
};

/** Deletes what the actor may delete of distinct `ids`. Per id: null when deleted, else the reason it was not. */
async function remove(env: Env, actor: Actor, ids: string[]): Promise<Map<string, AppError | null>> {
  const outcomes = new Map<string, AppError | null>();
  const found = await targets(env, ids);
  for (const id of ids) {
    try {
      checkDeletable(actor, found.get(id));
      outcomes.set(id, null);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      outcomes.set(id, error);
    }
  }
  const allowed = ids.filter((id) => outcomes.get(id) === null);
  if (!allowed.length) return outcomes;

  // The status is checked again in the DELETE, so a send that has just claimed the row keeps it, and
  // the keys come from the row as deleted: an edit may have moved a draft to a new body object.
  // delivery_events go with the row (ON DELETE CASCADE).
  const deleted = await all<Deleted>(
    env.DB,
    `DELETE FROM messages WHERE ${IDS} AND status <> 'sending' RETURNING id, project_id, raw_key, body_key`,
    JSON.stringify(allowed),
  );
  const gone = new Set(deleted.map((row) => row.id));
  const missed = allowed.filter((id) => !gone.has(id));
  if (missed.length) {
    const left = await targets(env, missed);
    for (const id of missed) outcomes.set(id, left.has(id) ? beingSent() : notFound("Message"));
  }
  await removeObjects(env, deleted);
  return outcomes;
}

/**
 * The stored objects of rows already deleted. After the rows, so a failure leaves an object nothing
 * points at (deleting the project removes it), never a message without its body. It is logged and
 * does not fail the call: the message is gone, and trying again would only answer "not found".
 */
async function removeObjects(env: Env, rows: Deleted[]): Promise<void> {
  const attempt = async (what: string, task: () => Promise<void>) => {
    try {
      await task();
    } catch (error) {
      console.error(`Stored objects of deleted messages were left behind: ${what}`, error);
    }
  };
  const keys = rows.flatMap((row) => [row.raw_key, row.body_key]).filter((key): key is string => !!key);
  if (keys.length) await attempt(keys.join(", "), () => env.MAIL.delete(keys));
  await Promise.all(
    rows.map((row) => {
      const prefix = imageCachePrefix(row.project_id, row.id);
      return attempt(prefix, async () => {
        let cursor: string | undefined;
        do {
          const page = await env.MAIL.list({ prefix, cursor });
          if (page.objects.length) await env.MAIL.delete(page.objects.map((object) => object.key));
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
      });
    }),
  );
}

/**
 * Deletes one message for good, whatever its direction or status, except one being sent (409). The
 * owner may delete any; an agent needs email_delete in the message's project.
 */
export async function deleteMessage(env: Env, actor: Actor, id: string): Promise<void> {
  if (typeof id !== "string" || !id) throw notFound("Message");
  const refused = (await remove(env, actor, [id])).get(id);
  if (refused) throw refused;
}

/**
 * Deletes up to DELETE_MAX messages, each by the rules of `deleteMessage`, and reports per id: one
 * that is refused does not keep the others. Throws only when `ids` itself is not valid.
 */
export async function deleteMessages(env: Env, actor: Actor, ids: unknown): Promise<DeleteMessagesResult> {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !id)) {
    throw badRequest("ids must be a list of message ids");
  }
  if (ids.length > DELETE_MAX) throw badRequest(`At most ${DELETE_MAX} messages at a time`);
  const outcomes = await remove(env, actor, [...new Set(ids as string[])]);
  const results = [...outcomes].map(([id, refused]): DeleteOutcome =>
    refused ? { id, deleted: false, error: { code: refused.code, message: refused.message } } : { id, deleted: true },
  );
  return { deleted: results.filter((result) => result.deleted).length, results };
}
