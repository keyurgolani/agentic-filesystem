-- Integrations (INTEGRATIONS.md §1): services and markers the app detected, and what the admin allowed.
-- A host scan, a network probe or a marker only ever creates or refreshes `found` rows; only an admin
-- session enables one, grants trust or opts into a write action. Keys are never stored here: they are
-- files in secrets/integrations/<id>.json (0600), written by the admin's card or `afs integrations import-key`.
CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,                 -- "radarr-1"
  kind TEXT NOT NULL,
  title TEXT,
  base_url TEXT,                       -- null for marker and host-only kinds
  state TEXT NOT NULL,                 -- found | enabled | needs_key | degraded | error | ignored
  found_by TEXT NOT NULL,              -- host-scan | net-probe | marker | mdns | admin | env
  fingerprint TEXT NOT NULL,           -- stable identity: container:<name>, snap:<name>, localhost:<port>, marker:<path>, url:<url>
  evidence TEXT NOT NULL DEFAULT '{}', -- JSON: container, image, ports, mounts, marker paths, probe answers
  trust TEXT NOT NULL DEFAULT 'read',  -- read | metadata | write
  write_actions TEXT NOT NULL DEFAULT '[]',
  path_map TEXT NOT NULL DEFAULT '[]', -- [{service, host, rw}]
  owned_roots TEXT NOT NULL DEFAULT '[]', -- from the service's own API (worker): [{host_path, label, accept_new}]
  settings TEXT NOT NULL DEFAULT '{}', -- e.g. {"send_content": true, "faces_ack": true}
  last_health TEXT,                    -- {ok, at, status, version?, error?, failures}
  user_id TEXT NOT NULL DEFAULT 'admin',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  seen_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS integrations_fp ON integrations (kind, fingerprint);
-- Every admin change and every "apply anyway", for the record.
CREATE TABLE IF NOT EXISTS integration_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  integration_id TEXT,
  plan_id TEXT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT
);
-- The latest host scan's facts that no single integration row holds (the Docker mounts above all).
CREATE TABLE IF NOT EXISTS integration_scans (
  source TEXT PRIMARY KEY,             -- host-scan | net-probe | marker
  at INTEGER NOT NULL,
  report TEXT NOT NULL
);
-- Plan-level decisions an admin made in the app: "apply anyway" while a protecting service is down
-- (kind unverified), and the acknowledgement that changes in a synced folder propagate (kind synced).
CREATE TABLE IF NOT EXISTS plan_acks (
  plan_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  user_id TEXT NOT NULL DEFAULT 'admin',
  PRIMARY KEY (plan_id, kind)
);
-- Action plans (schemas/action-plan.v1.json): writes to another service (send to Paperless). Approved in
-- the app like file plans, run by the worker; a follow-up recycle is a separate file plan.
CREATE TABLE IF NOT EXISTS action_plans (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  body TEXT NOT NULL,
  state TEXT NOT NULL,                 -- proposed | approved | running | done | partial | failed
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  thread_id INTEGER,
  approved_at INTEGER,
  approved_sha256 TEXT,
  done_at INTEGER,
  result TEXT,
  user_id TEXT NOT NULL DEFAULT 'admin'
);
