-- Web Push subscriptions: the owner's devices (src/services/push.ts). Push reaches a device outside
-- Cloudflare Access, so the owner can see and remove every row in the panel, and a row is deleted as
-- soon as the push service says the subscription is gone (404 or 410).
CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,          -- the push service URL; its host is on an allowlist
  p256dh TEXT NOT NULL,                   -- the browser's ECDH public key, base64url (65 bytes)
  auth TEXT NOT NULL,                     -- the browser's authentication secret, base64url (16 bytes)
  label TEXT NOT NULL DEFAULT '',         -- e.g. "Chrome on Android", from the panel; shown in the device list
  notify_inbound INTEGER NOT NULL DEFAULT 1,   -- new inbound mail
  notify_drafts INTEGER NOT NULL DEFAULT 1,    -- an agent draft waiting for approval
  notify_delivery INTEGER NOT NULL DEFAULT 1,  -- an outbound message bounced or failed
  hide_details INTEGER NOT NULL DEFAULT 0,     -- 1: no sender or subject in the notification
  created_at TEXT NOT NULL,
  last_success_at TEXT,
  last_error TEXT,                        -- short, e.g. "HTTP 429"; never the push service's body
  failure_count INTEGER NOT NULL DEFAULT 0
);
