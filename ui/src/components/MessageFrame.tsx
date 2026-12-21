import { useMemo, useRef, useState } from "react";
import type { InlinePartInfo } from "../api/types";
import { Button } from "./Button";
import { collectImages, FRAME_SANDBOX, type ImageReferences, prepareHtml, type RemoteImagePolicy } from "./messageHtml";
import { useImageLoad, wantedImages } from "./messageImages";

/*
 * Message and template HTML is hostile (see CLAUDE.md). It is shown only here, rewritten by
 * prepareHtml (messageHtml.ts) and put in an iframe whose sandbox allows no scripts, no same origin
 * and no forms, with a CSP that blocks every fetch. It never enters the panel's own DOM.
 *
 * Images reach the frame only as data: URLs the panel fetched itself (messageImages.ts): embedded
 * (cid:) parts of a stored message automatically, remote images through Kite's proxy only when the
 * owner asks.
 */
export { FRAME_CSP, FRAME_SANDBOX, prepareHtml } from "./messageHtml";

/** A stored message's images: what lets the frame show them. Template and compose previews have none. */
export interface MessageImages {
  messageId: string;
  /** Embedded images recorded at ingest; undefined for mail received before (every cid: is asked for). */
  inline?: InlinePartInfo[];
  /** Load remote images without the click: the sender is on the project's always-show list. */
  autoRemote?: boolean;
  /** "Always show images from <address>", offered once remote images are shown. Omitted when it does not apply. */
  alwaysShow?: { address: string; onAdd: () => void; busy?: boolean };
}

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
   * Remote images without `images`: only "block" means anything there (there is no message to
   * fetch them for). With `images`, the owner's "Show images" decides.
   */
  remoteImages?: RemoteImagePolicy;
  images?: MessageImages;
}

const NO_IMAGES: ImageReferences = { cids: [], remote: [] };

/** A message or template body, with a Plain text / HTML switch when both exist. */
export function MessageFrame({ html, text, title, size = "fill", preferText = false, remoteImages = "block", images }: MessageFrameProps) {
  const hasHtml = html.trim().length > 0;
  const [mode, setMode] = useState<"html" | "text">(hasHtml && !preferText ? "html" : "text");
  // Per message view and never stored: which message the owner said "Show images" for.
  const [shownFor, setShownFor] = useState<string | null>(null);
  const messageId = images?.messageId ?? "";
  const showRemote = !!images && (images.autoRemote === true || shownFor === messageId);

  const withImages = !!images;
  const inline = images?.inline;
  const refs = useMemo(() => (hasHtml && withImages ? collectImages(html) : NO_IMAGES), [hasHtml, html, withImages]);
  const wanted = useMemo(
    () => (withImages ? wantedImages(messageId, refs, inline, showRemote) : []),
    [withImages, messageId, refs, inline, showRemote],
  );
  const load = useImageLoad(messageId, refs, wanted);
  const policy: RemoteImagePolicy = withImages ? (showRemote ? "show" : "block") : remoteImages;
  const prepared = useMemo(
    () => (hasHtml ? prepareHtml(html, withImages ? { remoteImages: policy, images: load.images } : { remoteImages: policy }) : null),
    [hasHtml, html, withImages, policy, load.images],
  );
  const showHtml = mode === "html" && prepared !== null;
  // A new iframe for every new document, instead of changing srcdoc on the one there. Seen in
  // Chromium 159 (local wrangler dev, 2026-12-21): when the images arrived within milliseconds of
  // the first document (a warm cache), the sandboxed frame kept showing nothing although its
  // srcdoc had changed. A fresh frame always renders the document it was created with.
  const versions = useRef({ doc: "", version: 0 });
  if (prepared && prepared.doc !== versions.current.doc) versions.current = { doc: prepared.doc, version: versions.current.version + 1 };
  const canShowRemote = refs.remote.length > 0;

  return (
    <div className={`message-frame message-frame-${size}`}>
      {(hasHtml || (prepared?.blocked ?? 0) > 0) && (
        <div className="message-frame-bar">
          {showHtml ? (
            <ImageNote
              blocked={prepared.blocked}
              images={images}
              canShowRemote={canShowRemote}
              showRemote={showRemote}
              loading={showRemote && load.loading}
              failed={load.failed}
              onShow={() => setShownFor(messageId)}
            />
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
        <iframe key={versions.current.version} className="message-frame-iframe" title={title} sandbox={FRAME_SANDBOX} srcDoc={prepared.doc} referrerPolicy="no-referrer" />
      ) : (
        <div className="message-frame-text" tabIndex={0} aria-label={title}>
          {text.trim() ? text : <span className="muted">No plain-text version.</span>}
        </div>
      )}
    </div>
  );
}

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** The line above the frame: what was blocked, the "Show images" action and what it reveals. */
function ImageNote(props: {
  blocked: number;
  images?: MessageImages;
  canShowRemote: boolean;
  showRemote: boolean;
  loading: boolean;
  failed: number;
  onShow: () => void;
}) {
  const { blocked, images, canShowRemote, showRemote, loading, failed, onShow } = props;
  if (!images || (!showRemote && !canShowRemote)) {
    return blocked > 0 ? <span className="muted small">{plural(blocked, "remote image blocked", "remote images blocked")}</span> : <span />;
  }
  if (!showRemote) {
    return (
      <div className="message-frame-note small">
        <span className="muted">{plural(blocked, "remote image blocked", "remote images blocked")}</span>
        <Button className="btn-inline" onClick={onShow}>
          Show images
        </Button>
        <span className="muted">Loading images tells the sender that you opened this message, when, and the domain Kite runs on.</span>
      </div>
    );
  }
  if (loading) return <span className="muted small" role="status">Loading images…</span>;
  return (
    <div className="message-frame-note small" role="status">
      {images.autoRemote ? (
        <span className="muted">Images from this sender load automatically.</span>
      ) : (
        <span className="muted">Images shown.</span>
      )}
      {failed > 0 && <span className="muted">{plural(failed, "image could not be loaded", "images could not be loaded")}</span>}
      {blocked > 0 && <span className="muted">{plural(blocked, "other remote item blocked", "other remote items blocked")}</span>}
      {images.alwaysShow && !images.autoRemote && (
        <Button className="btn-inline" onClick={images.alwaysShow.onAdd} busy={images.alwaysShow.busy}>
          Always show images from {images.alwaysShow.address}
        </Button>
      )}
    </div>
  );
}
