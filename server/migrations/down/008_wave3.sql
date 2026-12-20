-- Revert 008 (tests and manual rollback only).
DROP TABLE IF EXISTS plan_progress;
ALTER TABLE organization_trees DROP COLUMN state;
