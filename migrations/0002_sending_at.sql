-- When a message last moved to 'sending' (a direct send, an approval or a retry). A message stuck in
-- 'sending' can be resolved by the owner only some time after this, so a send that is still in
-- flight is never marked failed and retried, which could deliver it twice.
ALTER TABLE messages ADD COLUMN sending_at TEXT;
