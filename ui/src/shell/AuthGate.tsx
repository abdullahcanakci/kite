import { createContext, type ReactNode, useContext } from "react";
import { ApiRequestError } from "../api/client";
import { useMe } from "../api/hooks";
import type { MeResponse } from "../api/types";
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
  if (me.isError) {
    const error = me.error;
    if (error instanceof ApiRequestError && error.status === 401) return <NotSignedIn message={error.message} />;
    return (
      <div className="full-page">
        <div className="full-page-card" role="alert">
          <h1 className="full-page-title">Kite is not answering</h1>
          <p className="muted">{error.message}</p>
          <div>
            <Button variant="filled" onClick={() => void me.refetch()} busy={me.isFetching}>
              Try again
            </Button>
          </div>
        </div>
      </div>
    );
  }
  return <MeContext.Provider value={me.data}>{children}</MeContext.Provider>;
}

const NOT_CONFIGURED = /not configured/i;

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
          <p>Kite signs you in through Cloudflare Access. Reload the page to go through Access again.</p>
        )}
        <p className="muted small">Server said: {message}</p>
        <div>
          <Button variant="filled" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </div>
      </div>
    </div>
  );
}
