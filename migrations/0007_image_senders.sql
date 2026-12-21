-- Senders whose remote images load automatically in the panel (src/services/images.ts). Off by
-- default: a row exists only after the owner chose "Always show images from <address>" on a message.
-- Matched exactly against messages.from_addr, which comes from the From header and can be forged;
-- the panel says so next to the list. Additive only.
CREATE TABLE image_senders (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  address TEXT NOT NULL,                  -- normalised as from_addr is: trimmed, lower case
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, address)
);
