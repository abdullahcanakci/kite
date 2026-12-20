import { useMemo, useState } from "react";
import { FRAME_SANDBOX, prepareHtml, type RemoteImagePolicy } from "./messageHtml";

/*
 * Message and template HTML is hostile (see CLAUDE.md). It is shown only here, rewritten by
 * prepareHtml (messageHtml.ts) and put in an iframe whose sandbox allows no scripts, no same origin
 * and no forms, with a CSP that blocks every fetch. It never enters the panel's own DOM.
 */
export { FRAME_CSP, FRAME_SANDBOX, prepareHtml } from "./messageHtml";

interface MessageFrameProps {
  html: string;
  text: string;
  /** The iframe's accessible name, e.g. "Message body". */
  title: string;
  /**
   * `fill` grows with its container (the reading pane); `fixed` is a set height for cards and
   * previews. Either way the frame scrolls inside: a sandbox without scripts or same origin cannot
   * report its content height, so the frame cannot size itself to the message.
   */
  size?: "fill" | "fixed";
  /** Start in plain text even when there is HTML. */
  preferText?: boolean;
  /**
   * The seam for a later per-message "show images" action. Only "block" exists today; see
   * RemoteImagePolicy in messageHtml.ts before adding anything else.
   */
  remoteImages?: RemoteImagePolicy;
}

/** A message or template body, with a Plain text / HTML switch when both exist. */
export function MessageFrame({ html, text, title, size = "fill", preferText = false, remoteImages = "block" }: MessageFrameProps) {
  const hasHtml = html.trim().length > 0;
  const [mode, setMode] = useState<"html" | "text">(hasHtml && !preferText ? "html" : "text");
  const prepared = useMemo(() => (hasHtml ? prepareHtml(html, remoteImages) : null), [hasHtml, html, remoteImages]);
  const showHtml = mode === "html" && prepared !== null;

  return (
    <div className={`message-frame message-frame-${size}`}>
      {(hasHtml || (prepared?.blocked ?? 0) > 0) && (
        <div className="message-frame-bar">
          {showHtml && prepared.blocked > 0 ? (
            <span className="muted small">
              {prepared.blocked === 1 ? "1 remote image blocked" : `${prepared.blocked} remote images blocked`}
            </span>
          ) : (
            <span />
          )}
          {hasHtml && (
            <div role="group" aria-label="Body format" className="segmented">
              <button type="button" aria-pressed={mode === "html"} onClick={() => setMode("html")}>
                HTML
              </button>
              <button type="button" aria-pressed={mode === "text"} onClick={() => setMode("text")}>
                Plain text
              </button>
            </div>
          )}
        </div>
      )}
      {showHtml ? (
        <iframe className="message-frame-iframe" title={title} sandbox={FRAME_SANDBOX} srcDoc={prepared.doc} referrerPolicy="no-referrer" />
      ) : (
        <div className="message-frame-text" tabIndex={0} aria-label={title}>
          {text.trim() ? text : <span className="muted">No plain-text version.</span>}
        </div>
      )}
    </div>
  );
}
