-- Cloudflare setup automation (src/services/setup.ts). Kite stores the ids of what it created or
-- adopted in Cloudflare, so a second run changes nothing and Kite only ever removes its own rules.
-- receiving_status and sending_status stay owned by the DNS check.
ALTER TABLE projects ADD COLUMN sending_subdomain_id TEXT;   -- Email Sending subdomain (its `tag`)
ALTER TABLE projects ADD COLUMN events_subscription_id TEXT; -- event subscription to the events queue
ALTER TABLE projects ADD COLUMN setup_steps TEXT;            -- JSON: SetupStep[] from the last run
ALTER TABLE projects ADD COLUMN setup_at TEXT;               -- when setup last ran

-- The routing rule Kite created for an address. For the catch-all ('*') it is the zone's catch-all
-- rule, which Kite points at the Worker only with the owner's confirmation.
ALTER TABLE addresses ADD COLUMN routing_rule_id TEXT;
ALTER TABLE addresses ADD COLUMN routing_rule_status TEXT;   -- NULL when automation is off; else a SetupStatus
ALTER TABLE addresses ADD COLUMN routing_rule_detail TEXT;   -- what went wrong or what to do, scrubbed
