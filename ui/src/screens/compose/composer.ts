import { useMemo, useState } from "react";
import { ApiRequestError } from "../../api/client";
import { useCreateDraft, useRetryMessage, useSendMessage } from "../../api/hooks";
import type { ComposeFields, DraftResponse, SendResponse, Template } from "../../api/types";
import { errorText } from "../../lib/errors";
import { type Sender, splitAddresses } from "../../lib/senders";

/**
 * What the owner is writing. Plain JSON, so it can travel in router state between the inline reply
 * and the enlarged one.
 *
 * With a template, the API takes the template and its variables and renders subject and body
 * itself; it refuses subject, text or html next to a template. So in template mode `subject` and
 * `text` are kept (the X brings them back) but not sent.
 */
export interface ComposeValues {
  from: string;
  to: string;
  subject: string;
  text: string;
  /**
   * HTML that came with a draft an agent wrote. The composer edits plain text only, so this is
   * sent unchanged while `text` is untouched and dropped once the owner edits the text.
   */
  html: string;
  template: Template | null;
  variables: Record<string, string>;
  /** Kite id of the message this answers. */
  inReplyTo: string | null;
}

export const emptyValues = (over: Partial<ComposeValues> = {}): ComposeValues => ({
  from: "",
  to: "",
  subject: "",
  text: "",
  html: "",
  template: null,
  variables: {},
  inReplyTo: null,
  ...over,
});

/** The body of a compose or draft request for these values. */
export function composeFields(values: ComposeValues): ComposeFields {
  const common: ComposeFields = { from: values.from, to: splitAddresses(values.to) };
  if (values.inReplyTo) common.in_reply_to = values.inReplyTo;
  if (values.template) {
    const variables: Record<string, string> = {};
    for (const name of values.template.variables) variables[name] = values.variables[name] ?? "";
    return { ...common, template_id: values.template.id, variables };
  }
  return { ...common, subject: values.subject, text: values.text, ...(values.html ? { html: values.html } : {}) };
}

/** Template variables still empty. Every variable of a template is required by the API. */
export function missingVariables(values: ComposeValues): string[] {
  return (values.template?.variables ?? []).filter((name) => !(values.variables[name] ?? "").trim());
}

/** Why the message cannot go yet, in the owner's words; null when it can. */
export function composeProblem(values: ComposeValues, sender: Sender | undefined): string | null {
  if (!sender) return "Choose who it is from.";
  if (!splitAddresses(values.to).length) return "Add a recipient.";
  if (values.template) {
    const missing = missingVariables(values);
    if (missing.length) return `Fill in ${missing.join(", ")}.`;
    return null;
  }
  if (!values.subject.trim()) return "Add a subject.";
  if (!values.text.trim() && !values.html.trim()) return "Write a message.";
  return null;
}

/** A send Cloudflare refused. The message is stored as failed; retrying it does not duplicate it. */
export interface SendFailure {
  messageId: string;
  reason: string;
  /** The form as it was sent. While the form still matches, Try again retries that message. */
  snapshot: string;
}

type SendOutcome = { kind: "sent"; result: SendResponse } | { kind: "failed" } | { kind: "error" };

/**
 * Sending from the composer: a new send, or a retry of the message that just failed while the form
 * is unchanged. A refused send keeps everything on screen and says why. Validation errors (4xx)
 * are shown the same way but leave nothing stored.
 */
export function useSendFlow(values: ComposeValues, projectId: string | undefined) {
  const send = useSendMessage();
  const retry = useRetryMessage();
  const createDraft = useCreateDraft();
  const [failure, setFailure] = useState<SendFailure | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const snapshot = useMemo(() => JSON.stringify({ projectId, ...composeFields(values) }), [projectId, values]);
  const willRetry = failure !== null && failure.snapshot === snapshot;

  async function sendNow(): Promise<SendOutcome> {
    if (!projectId) return { kind: "error" };
    setError(null);
    try {
      const result = willRetry
        ? await retry.mutateAsync(failure.messageId)
        : await send.mutateAsync({ mode: "send", project_id: projectId, ...composeFields(values) });
      setWarnings(result.warnings);
      if (result.sent) {
        setFailure(null);
        return { kind: "sent", result };
      }
      setFailure({
        messageId: result.message.id,
        reason: result.error?.message ?? result.message.error ?? "Cloudflare did not accept the message.",
        snapshot,
      });
      return { kind: "failed" };
    } catch (caught) {
      setError(errorText(caught));
      return { kind: "error" };
    }
  }

  async function saveDraft(): Promise<DraftResponse | null> {
    if (!projectId) return null;
    setError(null);
    try {
      const result = await createDraft.mutateAsync({ mode: "draft", project_id: projectId, ...composeFields(values) });
      setWarnings(result.warnings);
      return result;
    } catch (caught) {
      setError(errorText(caught));
      return null;
    }
  }

  return {
    sendNow,
    saveDraft,
    failure,
    error,
    warnings,
    willRetry,
    sending: send.isPending || retry.isPending,
    saving: createDraft.isPending,
  };
}

/** True for the API's "these variables are missing" answer. */
export const isMissingVariables = (error: unknown) => error instanceof ApiRequestError && error.code === "missing_variables";
