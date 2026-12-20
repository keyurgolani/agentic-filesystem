-- Reverts 004_users.sql (tested on a copy in server/test/multiuser.test.mjs). SQLite >= 3.35 drops columns.
DROP INDEX IF EXISTS threads_user;
ALTER TABLE events DROP COLUMN user_id;
ALTER TABLE plans DROP COLUMN user_id;
ALTER TABLE sessions DROP COLUMN user_id;
ALTER TABLE annotations DROP COLUMN user_id;
ALTER TABLE messages DROP COLUMN on_behalf_of;
ALTER TABLE threads DROP COLUMN user_id;
DROP TABLE IF EXISTS volume_acl;
DROP TABLE IF EXISTS users;
