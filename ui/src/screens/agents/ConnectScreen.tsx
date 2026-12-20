import { type FormEvent, type ReactNode, useId, useState } from "react";
import { useLocation } from "react-router";
import { ApiRequestError } from "../../api/client";
import { useApproveConnect, useConnectRequest, useDenyConnect, useProjectDetails } from "../../api/hooks";
import type { ConnectRequestView, ProjectDetail } from "../../api/types";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { TextField } from "../../components/Field";
import { LogoMark } from "../../components/Icons";
import { Spinner } from "../../components/Spinner";
import { errorText } from "../../lib/errors";
import { useOwner } from "../../shell/AuthGate";
import { type GrantDrafts, grantDrafts, grantRequests, PermissionsEditor } from "./permissions";

/** Leaving the panel for the app's redirect URI. An object, so tests can replace it. */
export const browser = {
  leave(url: string) {
    window.location.assign(url);
  },
};

/** The redirect URI the API handed back, as long as it is an absolute http(s) URL. */
function safeRedirect(details: unknown): string | null {
  const url = typeof details === "object" && details !== null ? (details as { redirect_to?: unknown }).redirect_to : undefined;
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * "Claude Code wants to connect": the OAuth approval page, at /oauth/authorize (behind Access, like
 * the whole panel). The app sent the browser here; the page asks the API about the request, the
 * owner picks projects, permissions and senders, and Allow or Deny sends the browser back to the
 * app. Everything about the app (its name, where it sends tokens) comes from the app and is shown
 * as plain text only.
 */
export function ConnectScreen() {
  const { search } = useLocation();
  const query = search.replace(/^\?/, "");
  const request = useConnectRequest(query);
  const projects = useProjectDetails();

  if (!query) {
    return (
      <ConnectFrame>
        <h1 className="connect-title">Nothing to approve</h1>
        <p className="muted">This page opens when an app such as Claude asks to connect to Kite. Add Kite in the app to start.</p>
      </ConnectFrame>
    );
  }
  if (request.isError || projects.isError) {
    const error = request.error ?? projects.error;
    const back = error instanceof ApiRequestError ? safeRedirect(error.details) : null;
    return (
      <ConnectFrame>
        <h1 className="connect-title">This connection cannot be approved</h1>
        <Banner>{errorText(error)}</Banner>
        <p className="muted small">Start again from the app. Approval pages work once, for ten minutes, in the browser that opened them.</p>
        {back && (
          <div className="connect-actions">
            <Button onClick={() => browser.leave(back)}>Tell the app and return</Button>
          </div>
        )}
      </ConnectFrame>
    );
  }
  if (!request.data || !projects.data) {
    return (
      <div className="full-page" role="status">
        <Spinner size={22} />
        <span className="visually-hidden">Loading the connection request</span>
      </div>
    );
  }
  return <ConnectForm view={request.data} projects={projects.data} />;
}

function ConnectFrame({ children }: { children: ReactNode }) {
  return (
    <main className="connect-page">
      <div className="connect-card">
        <div className="connect-brand">
          <LogoMark size={22} />
          <span>Kite</span>
        </div>
        {children}
      </div>
    </main>
  );
}

function ConnectForm({ view, projects }: { view: ConnectRequestView; projects: ProjectDetail[] }) {
  const owner = useOwner();
  const approve = useApproveConnect();
  const deny = useDenyConnect();
  const [name, setName] = useState(view.agent?.name ?? view.client.name);
  const [grants, setGrants] = useState<GrantDrafts>(() => grantDrafts(projects, view.agent?.grants));
  const [leaving, setLeaving] = useState(false);
  const formId = useId();
  const { client } = view;

  async function allow(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || leaving) return;
    try {
      const result = await approve.mutateAsync({ handle: view.handle, name: name.trim(), grants: grantRequests(grants) });
      setLeaving(true);
      browser.leave(result.redirect_to);
    } catch {
      // Shown below from approve.error.
    }
  }

  async function refuse() {
    if (leaving) return;
    try {
      const result = await deny.mutateAsync(view.handle);
      setLeaving(true);
      browser.leave(result.redirect_to);
    } catch {
      // Shown below from deny.error.
    }
  }

  const error = approve.error ?? deny.error;
  return (
    <ConnectFrame>
      <h1 className="connect-title">{client.name} wants to connect</h1>
      <div className="connect-client">
        <p>
          {client.verified_domain ? (
            <>
              Published by <strong className="mono">{client.verified_domain}</strong>.{" "}
            </>
          ) : (
            <>The app gave itself this name; Kite cannot check it. </>
          )}
          Access goes to <strong className="mono">{client.redirect_host}</strong>.
        </p>
        {client.redirect_is_loopback && (
          <p className="connect-warning">
            That is a program on this computer. Allow only if you just started connecting from it, for example with Claude Code.
          </p>
        )}
        {view.agent && <p className="muted small">This app is already connected as {view.agent.name}; approving again updates it.</p>}
      </div>
      <p className="muted">
        Tick the projects this connection can reach, and open a project to set what it may do there. You can change or disconnect it
        under Agents.
      </p>
      <form id={formId} className="stack" onSubmit={(event) => void allow(event)}>
        <TextField label="Name for this connection" value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" maxLength={80} />
        <PermissionsEditor projects={projects} value={grants} onChange={setGrants} />
      </form>
      {error && <Banner>{errorText(error)}</Banner>}
      {owner.email && (
        <p className="muted small">
          Signed in through Cloudflare Access as <span className="mono">{owner.email}</span>
        </p>
      )}
      <div className="connect-actions">
        <Button onClick={() => void refuse()} busy={deny.isPending} disabled={leaving || approve.isPending}>
          Deny
        </Button>
        <Button variant="filled" type="submit" form={formId} busy={approve.isPending} disabled={!name.trim() || leaving || deny.isPending}>
          Allow connection
        </Button>
      </div>
      {leaving && (
        <p className="muted small" role="status">
          Returning to the app…
        </p>
      )}
    </ConnectFrame>
  );
}
