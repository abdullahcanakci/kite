-- Claude apps that connect by OAuth (docs/mcp-oauth.md). They are agents of kind 'oauth' with the
-- same grants and senders as any other agent; these columns say which OAuth client the owner
-- approved. Additive only: headless agents leave them NULL.
--
-- An oauth agent has no Kite key. Its key_hash (NOT NULL UNIQUE since 0001) holds 'oauth:' and the
-- agent id, which no SHA-256 hex digest can equal, and key_hint is empty.

ALTER TABLE agents ADD COLUMN oauth_client_id TEXT;      -- the OAuth client_id: an opaque id (registered) or an https URL (metadata document)
ALTER TABLE agents ADD COLUMN oauth_client_name TEXT;    -- the name the client gave, as shown on the approval page; self-asserted
ALTER TABLE agents ADD COLUMN oauth_redirect_host TEXT;  -- where its tokens were sent when approved, e.g. claude.ai or localhost

-- One live agent per registered client: a client that authorizes again updates its agent.
-- (Clients identified by a metadata URL get a new agent per approval; see docs/mcp-oauth.md.)
CREATE INDEX agents_oauth_client ON agents (oauth_client_id) WHERE oauth_client_id IS NOT NULL;
