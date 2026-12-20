-- The outcome of the last DNS check (src/services/dns.ts). receiving_status and sending_status are
-- written only by that check. The per-record detail is kept so the project page can say which record
-- is missing without querying DNS again; it is small, public DNS data, never message content.
ALTER TABLE projects ADD COLUMN dns_checked_at TEXT;
ALTER TABLE projects ADD COLUMN dns_checks TEXT;          -- JSON: DnsCheck[] from the last check
