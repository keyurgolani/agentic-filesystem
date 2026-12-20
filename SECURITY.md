# Security

Agentic Filesystem is a web file browser for the machine it runs on, with an AI agent that can read file names
and propose changes. It is built for one household or one admin on a private network. This page says what it
protects against, how, and where its limits are.

## Reporting a problem

Please report security issues privately, not in a public issue: use the repository's private vulnerability
reporting ("Report a vulnerability" under the Security tab), or contact the maintainers privately through the
repository. Include what you did, what happened and the version (`git rev-parse HEAD`). We aim to answer within
a week. Please give us time to ship a fix before you publish details.

## What it protects

- **Your files.** The web app and the worker only read. In both containers the host's `/` (or each chosen
  folder) is bind-mounted read-only, recursively. Each container checks `/proc/self/mountinfo` at start, in
  its health check and every 30 seconds: a data mount that turns writable (a share mounted on the host later)
  fails the health check, and the web app exits so that its restart mounts everything read-only again. Every change is a plan
  that a signed-in person approves in the app, bound to the plan file's SHA-256. Only the applier
  (`afs-apply`, Python standard library only) carries plans out, and only on the volumes listed in
  `AFS_WRITABLE_VOLUMES`. It renames: it never copies, overwrites or deletes. "Delete" means a move into a
  recycle folder, and every applied plan has an undo log.
- **Secrets on your disks.** Content protection (`manifests/protected-paths.json`, one rule set for the server,
  the worker and the agent's guard hook) lists names but never serves, thumbnails, summarizes or sends the
  content of keys, password stores, `.env` files, databases, SSH and cloud credentials, home dot-folders,
  `/root`, `/etc` and this app's own data folder.
- **The agent.** Claude works through the `afs` CLI with its own token. It can read, reply, annotate, ask and
  propose plans; it can never approve a plan, answer a download question, set an integration key or apply a
  change. Text from file names, file contents, metadata, local models and other services is fenced as untrusted
  data (`afs show --for-agent`), and a guard hook (`.claude/hooks/afs-guard.py`) denies reads of secrets and
  the commands reserved to the admin. The optional background agent runs in its own container with read-only
  volumes, no Docker socket, no web tools and spending limits.
- **Downloads.** Nothing is downloaded without an admin's yes in the app. Models and tools come only from
  URLs pinned in `manifests/` and are verified by SHA-256 and size; redirects must stay on the listed hosts.
- **Other services.** Integrations are found by a read-only scan and enabled by the admin. Keys go straight
  from the admin's browser to a write-only key store (`data/server/secrets/integrations/`, mode 0600) and are
  never logged or shown. Integration addresses must be on the machine or the LAN unless
  `AFS_INTEGRATIONS_ALLOW_REMOTE=true`; a cloud service (Settings -> Connections -> Cloud services) is called
  only on its vendor's own hosts over HTTPS, and only for a capability the admin chose it for. Before anything
  goes to one, a gate refuses protected, sensitive and Local only items, faces, scans and photos near home.
  No container gets the Docker socket.
- **The web app.** Sign-in uses an scrypt password hash; sessions are `HttpOnly; SameSite=Strict` cookies
  stored as SHA-256 hashes; failed sign-ins back off per address (5 tries, then a growing lock up to 15
  minutes); *Sign out everywhere* ends every session. Every `/api` write must be a JSON request from the same
  origin (an `Origin` check), and approvals and direct changes also need the page's CSRF token. Host names
  that could belong to a DNS-rebinding page are refused (see `AFS_ALLOWED_HOSTS`). Service tokens (agent,
  runner, applier, worker) are separate and scoped: each gets 403 outside its own routes.
- **No telemetry.** The app calls nothing outside your network except the downloads you approve and, when you
  turn them on, the background agent's model API and the cloud services you chose. ONNX Runtime's telemetry is
  switched off.

## Known limits

- **No sign-in means no protection on the LAN.** Without `AFS_PASSWORD_HASH` (or `AFS_PASSWORD`) anyone who can
  reach the port can browse, approve plans and change settings, and the CSRF token is handed to any page on
  the app's own origin. The `Origin` check and JSON-only writes still stop ordinary cross-site requests from
  other web pages, but nothing stops a client on your network. Set a password (`afs set-password`) before
  binding to anything other than `127.0.0.1`.
- **Plain HTTP.** The app speaks HTTP on the LAN (cookies are not `Secure`). Put it behind a reverse proxy with
  TLS if your network is not trusted, and never expose it to the internet.
- **Names are visible.** With *All volumes*, anyone who signs in sees the names of every file the container
  user (uid 1000) can read, and the content of every file that content protection does not cover. Choose
  *Only these folders* to narrow it.
- **One admin.** There is a single password and every signed-in session is the admin. Accounts are not built.
- **The agent reads what you show it.** File names and contents you ask Claude about are sent to the model
  provider of the Claude session you use (interactive or the background agent). Protected files are never
  sent. Prompt injection through file names or contents is mitigated (fencing, a guard hook, no approvals for
  agents), not impossible: review every plan before you approve it.
- **A cloud service sees what it is sent.** For a capability you chose a cloud service for, the prompt (a file's
  first text, names and facts) or a resized photo goes to that vendor under its own terms. The gate decides from
  names, places and the app's own reading of an item; a sensitive file it can't recognize as sensitive could
  still be sent. Mark folders Local only (Settings -> Places) to keep them out entirely.
- **The applier trusts its own host user.** It runs with your user's rights (host service) or as uid 1000 with
  only the writable volumes mounted (container). Anyone who can run `afs-apply` as that user can apply an
  approved plan or undo one.
- **Integration keys are as strong as the services allow.** Several services (Radarr, Sonarr, qBittorrent,
  Syncthing) have no read-only keys; the app only reads, but the key it holds could do more. Use
  least-privilege accounts where a service offers them (Paperless, Immich).
- **Docker Desktop (macOS, Windows) is not verified** by the maintainers' test runs: see docs/install.md.
