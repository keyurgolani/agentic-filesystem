-- Revert 005 (tests and manual rollback only): integration rows, their log, scans, plan acks and action plans.
DROP TABLE IF EXISTS action_plans;
DROP TABLE IF EXISTS plan_acks;
DROP TABLE IF EXISTS integration_scans;
DROP TABLE IF EXISTS integration_log;
DROP INDEX IF EXISTS integrations_fp;
DROP TABLE IF EXISTS integrations;
