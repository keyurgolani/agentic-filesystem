-- Revert 007 (tests and manual rollback only): the stored revision trees. Organizations keep their revisions.
DROP TABLE IF EXISTS organization_trees;
