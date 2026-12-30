-- Muting a project's push notifications (src/services/push.ts). Off for every existing project.
ALTER TABLE projects ADD COLUMN notifications_muted INTEGER NOT NULL DEFAULT 0;
