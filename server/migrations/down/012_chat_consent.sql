-- Revert 012 (tests and manual rollback only). The ledger keeps its thread column (SQLite 3.35+ could drop it; the older
-- code ignores it).
DROP INDEX IF EXISTS agent_ledger_thread;
DROP TABLE IF EXISTS chat_consent;
