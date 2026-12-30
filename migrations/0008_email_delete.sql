-- Deleting mail (src/services/deletion.ts). Off for every existing grant: the owner turns it on per
-- agent and project.
ALTER TABLE agent_grants ADD COLUMN email_delete INTEGER NOT NULL DEFAULT 0;
