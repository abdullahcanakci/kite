import { createContext, type ReactNode, useContext } from "react";
import { ApiRequestError } from "../api/client";
import { useMe } from "../api/hooks";
import type { MeResponse } from "../api/types";
import { Banner } from "../components/Banner";
import { Button } from "../components/Button";
import { Spinner } from "../components/Spinner";

const MeContext = createContext<MeResponse>({ email: "" });

/** The signed-in owner. Only available under AuthGate. */
export const useOwner = () => useContext(MeContext);

/**
 * Asks GET /api/me before showing anything. A 401 means Access did not let this request through
 * (or is not configured), so there is nothing to show but how to sign in.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const me = useMe();
  if (me.isPending) {
    return (
      <div className="full-page" role="status">
        <Spinner size={22} />
        <span className="visually-hidden">Loading Kite</span>
      </div>
    );
  }
  // Signed in before, now no answer: keep the screen (and anything half-written) and say so above it.
  const lostConnection = me.isError && !!me.data && me.error instanceof ApiRequestError && me.error.status === 0;
  if (me.isError && !lostConnection) {
    const error = me.error;
    if (error instanceof ApiRequestError && error.status === 401) return <NotSignedIn message={error.message} />;
    return (
      <div className="full-page">
        <div className="full-page-card" role="alert">
          <h1 className="full-page-title">Kite is not answering</h1>
          <p className="muted">{error.message}</p>
          {error instanceof ApiRequestError && error.status === 0 && (
            <p className="muted">If your Cloudflare Access session has ended, sign in again.</p>
          )}
          <div className="row-actions">
            <Button variant="filled" onClick={() => void me.refetch()} busy={me.isFetching}>
              Try again
            </Button>
            {error instanceof ApiRequestError && error.status === 0 && <Button onClick={signInAgain}>Sign in again</Button>}
          </div>
        </div>
      </div>
    );
  }
  // One shape whether or not the banner shows (the slot stays), so the screen is never remounted.
  return (
    <MeContext.Provider value={me.data!}>
      {lostConnection && (
        <div className="session-banner">
          <Banner
            tone="warning"
            title="Kite is not answering"
            actions={
              <>
                <Button onClick={() => void me.refetch()} busy={me.isFetching}>
                  Try again
                </Button>
                <Button onClick={signInAgain}>Sign in again</Button>
              </>
            }
          >
            Check your connection. If your Cloudflare Access session has ended, sign in again; anything not yet saved on this screen is
            lost then.
          </Banner>
        </div>
      )}
      {children}
    </MeContext.Provider>
  );
}

const NOT_CONFIGURED = /not configured/i;

/**
 * A full reload of this page, so the browser goes through Cloudflare Access again (its login when
 * the session has ended). Not `location.assign(href)`: with a #fragment that would only scroll. The
 * installed app has no reload button or address bar; this is its way back in.
 */
export function signInAgain() {
  window.location.reload();
}

export function NotSignedIn({ message }: { message: string }) {
  const notConfigured = NOT_CONFIGURED.test(message);
  return (
    <div className="full-page">
      <div className="full-page-card" role="alert">
        <h1 className="full-page-title">{notConfigured ? "Cloudflare Access is not set up" : "You are not signed in"}</h1>
        {notConfigured ? (
          <>
            <p>Kite lets people in only through Cloudflare Access, and this Worker has no Access application configured yet.</p>
            <p className="muted">
              Set <span className="mono">ACCESS_TEAM_DOMAIN</span> and <span className="mono">ACCESS_AUD</span> for the Worker. For local
              development, leave both empty and set <span className="mono">DEV_OWNER_EMAIL</span> in <span className="mono">.dev.vars</span>
              ; it works on localhost only.
            </p>
          </>
        ) : (
          <p>Kite signs you in through Cloudflare Access. Your session may have ended: sign in again to go back through Access.</p>
        )}
        <p className="muted small">Server said: {message}</p>
        <div>
          <Button variant="filled" onClick={signInAgain}>
            Sign in again
          </Button>
        </div>
      </div>
    </div>
  );
}
