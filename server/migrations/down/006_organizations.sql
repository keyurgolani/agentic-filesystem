-- Revert 006 (tests and manual rollback only): organizations and their log. The worker's runs and the plans
-- they wrapped are untouched; the next start imports them again.
DROP TABLE IF EXISTS organization_log;
DROP INDEX IF EXISTS organizations_plan;
DROP INDEX IF EXISTS organizations_updated;
DROP INDEX IF EXISTS organizations_open_scope;
DROP TABLE IF EXISTS organizations;
