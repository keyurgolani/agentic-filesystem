#!/usr/bin/env node
// Generate openapi/afs.v1.yaml (OpenAPI 3.1) from the server's route table and the notes below.
// Every route must have a note here, or this fails: a new endpoint gets documented when it is added.
// server/test/openapi.test.mjs checks that the committed file matches the routes.
//   node scripts/gen-openapi.mjs            write openapi/afs.v1.yaml
//   node scripts/gen-openapi.mjs --check    exit 1 when the committed file is out of date
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = new URL('../', import.meta.url).pathname;
const OUT = path.join(REPO, 'openapi', 'afs.v1.yaml');

// "METHOD /api/v1/path": [summary, request body $def in schemas/api.v1.json or null]
export const NOTES = {
  'GET /api/v1/health': ['Health: read-only mounts, index state, presence (open)', null],
  'GET /api/v1/meta': ['API version, schema versions and features (open)', null],
  'GET /api/v1/roots': ['The places the browser shows, with sizes', null],
  'GET /api/v1/volumes': ['Settings -> Volumes, or the effective volume table (host paths, writability, recycle bin, move domain)', null],
  'GET /api/v1/agent/volumes': ['The effective volumes (agent)', null],
  'POST /api/v1/volumes': ['Save Settings -> Volumes (restarts the server)', null],
  'GET /api/v1/list': ['List a folder (?path=, ?hidden=1)', null],
  'GET /api/v1/file': ['Stream a file for preview (content protection applies)', null],
  'HEAD /api/v1/file': ['File headers for preview', null],
  'GET /api/v1/thumb': ['A WebP thumbnail (?path=&size=256|1600)', null],
  'GET /api/v1/index/status': ['Index state', null],
  'GET /api/v1/index/entry': ['One indexed entry with recursive totals', null],
  'GET /api/v1/search': ['Search names (?q=&under=&kind=&limit=)', null],
  'GET /api/v1/threads': ['Conversations (the signed-in user\'s)', null],
  'POST /api/v1/threads': ['Start a conversation; direct actions become approved plans', 'thread_create'],
  'GET /api/v1/threads/{id}': ['A conversation and its messages', null],
  'POST /api/v1/threads/{id}/messages': ['Add a message (or a direct action) to a conversation', 'thread_create'],
  'POST /api/v1/threads/{id}/read': ['Mark a conversation read', null],
  'DELETE /api/v1/threads/{id}': ['Delete a conversation', null],
  'GET /api/v1/events': ['Server-sent events for the UI; resumes after Last-Event-ID', null],
  'GET /api/v1/events/log': ['Event envelopes (schemas/event.v1.json) after an id', null],
  'GET /api/v1/agent/events': ['Event envelopes for agents', null],
  'GET /api/v1/auth/status': ['Sign-in state and the CSRF token (open)', null],
  'POST /api/v1/auth/login': ['Sign in (open)', 'login'],
  'POST /api/v1/auth/logout': ['Sign out (open)', null],
  'POST /api/v1/auth/logout-all': ['Sign out every session', null],
  'POST /api/v1/reindex': ['Re-crawl folders (UI)', 'reindex'],
  'POST /api/v1/agent/annotations': ['Write notes (JSON, {items}, or NDJSON)', null],
  'POST /api/v1/internal/annotations': ['Write notes as local-model:* (worker)', null],
  'POST /api/v1/agent/summarize': ['Start a local-model summary job', null],
  'GET /api/v1/agent/summaries': ['Summary jobs', null],
  'GET /api/v1/agent/annotations': ['Notes on a path (?path=&recursive=1)', null],
  'GET /api/v1/annotations': ['Notes on a path (UI)', null],
  'DELETE /api/v1/agent/annotations': ['Remove notes (?id= or ?path=&kind=&recursive=1)', null],
  'GET /api/v1/annotations/{id}': ['One note with its body', null],
  'POST /api/v1/annotations/{id}/{op}': ['Pin or dismiss a note', null],
  'POST /api/v1/internal/threads/{id}/progress': ['A job\'s progress message in a thread (worker)', null],
  'GET /api/v1/settings': ['Every setting with its source, lock and editability', null],
  'GET /api/v1/agent/settings': ['Every setting (agent; secrets show set/unset)', null],
  'GET /api/v1/internal/settings': ['Effective worker settings (worker)', null],
  'PUT /api/v1/settings/{key}': ['Set a UI value (403 when locked or env-only)', 'settings_put'],
  'GET /api/v1/applier/stream': ['plan.approved, plan.undo and install.run notifications; ?caps=undo,installs says what the applier does (applier token)', null],
  'GET /api/v1/applier/plans': ['Approved plans to apply (applier token)', null],
  'GET /api/v1/applier/plans/{plan}': ['A plan\'s exact bytes and its approval (applier token)', null],
  'POST /api/v1/applier/plans/{plan}/state': ['Mark a plan applying (applier token)', 'applier_state'],
  'POST /api/v1/applier/plans/{plan}/result': ['Report a run or an undo (applier token)', 'applier_result'],
  'POST /api/v1/applier/plans/{plan}/progress': ['Report progress from the journal (applier token); the reply asks to stop after the current file', 'applier_progress'],
  'POST /api/v1/applier/plans/{plan}/undo-failed': ['An undo asked for in the app could not be done (applier token)', 'applier_undo_failed'],
  'GET /api/v1/applier/installs/{id}': ['An approved install request the applier service was handed (applier token)', null],
  'POST /api/v1/applier/installs/{id}/result': ['How the installer container run ended on the host (applier token)', 'applier_install_result'],
  'POST /api/v1/plans/{plan}/undo': ['Undo an applied plan from the app: the applier service puts it back (UI session + CSRF)', null],
  'GET /api/v1/organizers': ['The sidebar\'s organizers: recent photos jobs and files runs with their status (running, needs_you, done, failed)', null],
  'GET /api/v1/home': ['Home: first-run checklist, suggested organizations from a quick scan (?fav= folders too), Worth a look, places with space by kind, protections', null],
  'POST /api/v1/welcome': ['The first-run page was seen (Just look around)', null],
  'POST /api/v1/internal/installer/heartbeat': ['The always-on installer service is alive (worker token)', 'installer_heartbeat'],
  'POST /api/v1/internal/installs/{id}/claim': ['An installer takes an approved install; a second runner gets 409 (worker token)', 'install_claim'],
  'GET /api/v1/activity': ['Activity: now (running, with progress), needs_you, history (paged with ?before=&limit=) and the sidebar summary', null],
  'GET /api/v1/organizations': ['Organizations (schemas/organization.v1.json): open ones, or every one with ?archived=1; each with its status line', null],
  'POST /api/v1/organizations': ['Start organizing folders (read-only until approved), or resume the open organization of that scope', 'organization_create'],
  'GET /api/v1/organizations/{organization}': ['One organization and its log of state changes', null],
  'GET /api/v1/organizations/{organization}/questions': ['Clarify: its questions (at most 7, best first, with evidence), the ones assumed, the ones answered', null],
  'POST /api/v1/organizations/{organization}/answer': ['Answer one of its questions (the worker makes it a rule and re-plans), or undo an answer (state undo)', 'organization_answer'],
  'POST /api/v1/organizations/{organization}/continue': ['Show me the proposal: the questions left use their defaults and it goes on to Propose', null],
  'GET /api/v1/organizations/{organization}/revisions/{id}': ['One revision with its stored proposal tree (per section) and whether it was approved', null],
  'POST /api/v1/organizations/{organization}/revise': ['Send the notes for Claude (refining; one message offered to an agent, kind revise), or cancel that', 'organization_revise'],
  'POST /api/v1/organizations/{organization}/comments': ['Add a note for Claude on a node or the whole proposal, change or delete a pending one', 'organization_comment'],
  'POST /api/v1/organizations/{organization}/restore': ['Go back to an earlier revision (its decisions become revision N+1)', 'organization_restore'],
  'POST /api/v1/organizations/{organization}/edit': ['A direct edit of the files proposal (a decision, or edits); kept for the folder across runs', 'organization_edit'],
  'POST /api/v1/organizations/{organization}/understanding': ['Correct how Understand treats a part of the folder (a rule for that path)', 'organization_understanding'],
  'GET /api/v1/organizations/{organization}/apply': ['Apply: each plan\'s progress from the applier\'s journal, folders filling up, recent and skipped changes', null],
  'POST /api/v1/organizations/{organization}/stop': ['Stop applying after the current file (UI session + CSRF), or resume from the journal', 'organization_stop'],
  'POST /api/v1/organizations/{organization}/approve': ['Approve the proposal (UI session + CSRF): one plan per section, bound to its sha256, to the applier', 'organization_approve'],
  'POST /api/v1/organizations/{organization}/undo': ['Undo the round\'s applied plans through the applier service (UI session + CSRF)', null],
  'POST /api/v1/organizations/{organization}/look-again': ['Read again what changed; answers, edits and notes stay', null],
  'POST /api/v1/organizations/{organization}/archive': ['Archive it (it leaves the sidebar; History keeps it)', null],
  'POST /api/v1/organizations/{organization}/{op}': ['Pause or resume its photo analysis', null],
  'GET /api/v1/agent/organizations/{organization}': ['An organization for an agent: scope, notes for Claude, revisions, answers', null],
  'GET /api/v1/agent/organizations': ['The open organizations, for an agent (afs org list)', null],
  'GET /api/v1/agent/organizations/{organization}/sheets': ['Numbered contact sheets of a photos proposal (JPEGs, base64) and the n -> photo map (?folder=, ?per=, ?start=)', null],
  'POST /api/v1/agent/organizations/{organization}/revisions': ['Claude\'s next revision: a plan draft or edits (files_edit, photos_edit) the shared validator checks; approved only in the app', 'organization_revision'],
  'GET /api/v1/plans/{plan}': ['A plan\'s summary and state (UI)', null],
  'POST /api/v1/plans/{plan}/approve': ['Approve a plan (UI session + CSRF only; bound to its sha256)', 'approve'],
  'GET /api/v1/agent/plans/{plan}': ['A plan\'s summary and first ops (agent)', null],
  'GET /api/v1/internal/volumes': ['The places and writability (worker)', null],
  'GET /api/v1/internal/plans/{plan}/moves': ['An applied plan\'s moves (worker)', null],
  'GET /api/v1/photos/suggest': ['Folders worth organizing as photos', null],
  'POST /api/v1/photos/jobs/{id}/send': ['Approve a photos plan from its preview', null],
  'GET /api/v1/photos/plans/{plan}': ['A photos plan\'s summary', null],
  'POST /api/v1/organize/runs/{id}/send': ['Approve a files-organizer plan from its preview', null],
  'POST /api/v1/agent/questions': ['Put a question on the owner\'s question stack', 'agent_question'],
  'GET /api/v1/agent/questions/{id}': ['A question and its answer', null],
  'POST /api/v1/internal/answers': ['Deliver an answer back to its thread (worker)', null],
  'GET /api/v1/tools': ['Settings -> Tools: the scan, the catalog and install requests', null],
  'GET /api/v1/agent/tools': ['The tools report (agent)', null],
  'POST /api/v1/tools/scan': ['Rescan tools, GPUs, models and AI servers', null],
  'POST /api/v1/agent/tools/scan': ['Rescan (agent)', null],
  'GET /api/v1/tools/recommend': ['Manifest entries that unlock a capability (?cap=)', null],
  'GET /api/v1/agent/tools/recommend': ['Recommendations (agent)', null],
  'GET /api/v1/capabilities': ['Per capability: offers, the chosen one, what would unlock more', null],
  'GET /api/v1/capabilities/choices': ['Settings -> AI & Tools: each use with every way to do it (built in, on your network, cloud, planned), its connections and what serves it now', null],
  'PUT /api/v1/capabilities/choice': ['Use this choice for a use; a cloud connection needs cloud: true (UI session + CSRF)', 'capability_choice'],
  'GET /api/v1/agent/capabilities': ['Capabilities (agent)', null],
  'POST /api/v1/agent/installs': ['Ask the admin to approve a download (a pending card; agents never answer)', 'install_request'],
  'GET /api/v1/agent/installs': ['Install requests, or ?entry= whether one is approved', null],
  'GET /api/v1/tools/installs': ['Install requests with their manifest entries (UI)', null],
  'POST /api/v1/tools/installs': ['Ask, or ask and approve, a download (UI session + CSRF)', 'install_request'],
  'POST /api/v1/tools/installs/{id}/decide': ['Answer a download question: approved, declined or never (UI session + CSRF); approved starts the installer on the host', 'install_decide'],
  'POST /api/v1/tools/installs/{id}/run': ['Install an approved request now on the host applier service (UI session + CSRF)', null],
  'POST /api/v1/tools/installs/{id}/checksum': ['Approve (or decline) the exact file a republished source published, by its sha256 (UI session + CSRF)', 'install_checksum'],
  'POST /api/v1/tools/installed/{entry}/remove': ['Remove what the app installed (UI session + CSRF)', null],
  'GET /api/v1/internal/installs': ['Approved (or to-remove) requests for the installer (worker token)', null],
  'POST /api/v1/internal/installs/{id}/state': ['The installer\'s report (worker token)', 'install_state'],
  'POST /api/v1/internal/events': ['Publish a worker event (job, photos, organize, question, tool types only)', 'internal_event'],
  'POST /api/v1/agent/plans': ['Propose a plan (afs propose): validated, stored, shown with Approve', 'propose'],
  'POST /api/v1/agent/plans/from-action': ['Propose the plan for a thread\'s move, rename, new folder or trash', 'propose_from_action'],
  'GET /api/v1/agent/runner': ['The background agent\'s switches and budgets', null],
  'POST /api/v1/agent/runner/notice': ['A one-line notice from the background agent in a thread (runner token)', 'runner_notice'],
  'POST /api/v1/agent/runner/pause': ['Pause the background agent (resume is the admin\'s, in the app)', 'runner_pause'],
  'GET /api/v1/agent/stream': ['NDJSON offers for agents (?mode=interactive|runner&agent=)', null],
  'POST /api/v1/agent/leases': ['Claim a thread (409 lease_held)', 'lease_claim'],
  'GET /api/v1/agent/leases': ['Live leases', null],
  'GET /api/v1/agent/leases/{id}': ['A thread\'s lease', null],
  'POST /api/v1/agent/leases/{id}/release': ['Release a lease (X-AFS-Lease)', null],
  'POST /api/v1/agent/leases/{id}/takeover': ['Take a thread over (interactive only; fences the runner)', null],
  'GET /api/v1/agent/pending': ['Open threads and undelivered messages', null],
  'GET /api/v1/agent/threads/{id}': ['A thread for an agent', null],
  'POST /api/v1/agent/threads/{id}/messages': ['Reply (fenced by X-AFS-Lease: 409 lease_lost)', 'reply'],
  'POST /api/v1/agent/threads/{id}/status': ['Set a thread\'s status (fenced)', 'status'],
  'POST /api/v1/agent/reindex': ['Re-crawl folders (agent)', 'reindex'],
  // The background agent's tools (docs/agent.md, "Choosing the background agent"): detection, the choice, keys, steps.
  'GET /api/v1/agents': ['Settings -> Claude -> Background agent: the agent tools, what the host scan and the runner found, readiness, capabilities', null],
  'GET /api/v1/agent/agents': ['The same for an agent (afs agents list; whether a key is set, never when)', null],
  'POST /api/v1/agent/agents/scan': ['Report the agent tools the host scan found (afs agents scan; agent token): describes only', 'agents_scan'],
  'PUT /api/v1/agents/{agent}/key': ['Store a background agent tool\'s key (write-only; UI session + CSRF; never returned)', 'agent_backend_key'],
  'DELETE /api/v1/agents/{agent}/key': ['Remove a background agent tool\'s key (UI session + CSRF)', null],
  'POST /api/v1/agent/runner/report': ['The runner\'s view: the agent tools in its image and which credential each has (runner token)', 'runner_report'],
  'GET /api/v1/agent/runner/credential': ['The chosen tool\'s key from Settings, for one run (runner token only)', null],
  'POST /api/v1/agent/runner/steps': ['A run\'s steps (tool calls, text, status), fenced by the lease; broadcast as agent.step (runner token)', 'runner_steps'],
  'GET /api/v1/threads/{id}/steps': ['The last 50 steps of a thread\'s background runs', null],
  // Integrations (docs/integrations.md): scans create `found` rows only; enabling, trust, keys and writes are the admin's.
  'GET /api/v1/integrations': ['Settings -> Integrations: every row, its protections, the last host scan and the catalog', null],
  'GET /api/v1/agent/integrations': ['Integrations for an agent (what was found and what it protects; never keys)', null],
  'GET /api/v1/integrations/{integration}/log': ['What the admin, scans and the worker did with an integration', null],
  'POST /api/v1/agent/integrations/scan': ['Report a host scan (afs integrations scan): found rows only', null],
  'POST /api/v1/applier/integrations/scan': ['Report the applier service\'s daily host scan: found rows only (applier token)', null],
  'POST /api/v1/integrations/probe': ['Probe the network for services (GET only; at most once an hour; UI session + CSRF)', null],
  'POST /api/v1/integrations/{integration}/{action}': ['Enable, disable, ignore, unignore or forget an integration (UI session + CSRF)', 'integration_action'],
  'PATCH /api/v1/integrations/{integration}': ['Change trust, opted-in write actions, settings, the address or the path map (UI session + CSRF)', 'integration_patch'],
  'POST /api/v1/integrations': ['Add an integration by kind and address: on the LAN, or a cloud service on its own hosts (UI session + CSRF)', 'integration_add'],
  'PUT /api/v1/integrations/{integration}/secret': ['Store a key (write-only; UI session + CSRF; never returned)', 'integration_secret'],
  'DELETE /api/v1/integrations/{integration}/secret': ['Remove a key (UI session + CSRF)', null],
  'POST /api/v1/integrations/{integration}/test': ['Check an integration\'s health now (UI session + CSRF)', null],
  'POST /api/v1/agent/integrations/{integration}/ask-key': ['Ask the admin for a key: a card in a thread (the key never passes the agent)', null],
  'GET /api/v1/internal/integrations': ['Rows without keys, and the protections (worker)', null],
  'GET /api/v1/internal/integrations/{integration}/secret': ['An enabled integration\'s key, for the worker\'s client (worker token)', null],
  'POST /api/v1/internal/integrations/{integration}/health': ['The worker\'s health check and the owned roots it read (worker)', null],
  'POST /api/v1/internal/integrations/{integration}/log': ['A worker note on an integration, such as a rescan (worker)', null],
  'POST /api/v1/internal/integrations/found': ['Network-probe and marker findings: found rows only (worker)', null],
  'POST /api/v1/applier/plans/{plan}/preflight': ['Sources that must not move now: owned, seeding, or unverified (applier token)', null],
  'GET /api/v1/plans/{plan}/facts': ['A plan preview\'s facts: blocked sources, snapshots, synced folders, acknowledgements', null],
  'POST /api/v1/plans/preview-facts': ['The same facts for a draft\'s ops (the Files and Photos previews)', null],
  'POST /api/v1/plans/{plan}/ack': ['Apply anyway while a protecting service is down, or acknowledge synced changes (UI session + CSRF; logged)', 'plan_ack'],
  'POST /api/v1/agent/action-plans': ['Propose an action plan (send_to Paperless): shown with Approve; nothing on a volume changes', 'action_plan'],
  'POST /api/v1/action-plans': ['Create an action plan from the app (UI session + CSRF)', 'action_plan'],
  'GET /api/v1/action-plans/{action_plan}': ['An action plan and its state', null],
  'POST /api/v1/action-plans/{action_plan}/approve': ['Approve an action plan (UI session + CSRF; bound to its sha256)', 'approve'],
  'GET /api/v1/internal/action-plans': ['Approved action plans to run (worker)', null],
  'GET /api/v1/internal/action-plans/{action_plan}': ['An action plan and whether its approval matches its bytes (worker)', null],
  'POST /api/v1/internal/action-plans/{action_plan}/result': ['The worker\'s report of an action plan run', null],
  'POST /api/v1/internal/worker/announce': ['The primary worker\'s address (several workers; worker token)', null],
  // Claude-first wave 1 (consent, the ledger, the agent work queue, attributes, breakdowns, your notes).
  'GET /api/v1/organizations/{organization}/consent': ['What an agent may see of this organization: the effective level, what it sends, the ledger summary', null],
  'PUT /api/v1/organizations/{organization}/consent': ['Set what an agent may see here: local_only, names or samples (session + CSRF)', 'consent_put'],
  'GET /api/v1/organizations/{organization}/ledger': ['What the agent was given here (agent_ledger rows, ?after=&limit=) and the summary', null],
  // Claude-first wave 2 (the work queue, spend, the library profile, the sampling frame and the read-only agent tools).
  'GET /api/v1/organizations/{organization}/tasks': ['The organization\'s agent work queue (agent-task.v1 rows), spend, the estimate per depth, the routing', null],
  'POST /api/v1/organizations/{organization}/tasks': ['Start the agent\'s work after the consent card: how thorough, an optional money limit (session + CSRF)', 'organization_tasks_start'],
  'POST /api/v1/organizations/{organization}/tasks/control': ['Pause, resume, cancel or retry the organization\'s agent work (session + CSRF)', 'organization_tasks_control'],
  'GET /api/v1/organizations/{organization}/spend': ['Spend so far (schemas/spend.v1.json), the estimate per depth and the limits (null = none, the default)', null],
  'PUT /api/v1/organizations/{organization}/budget': ['Set or remove the organization\'s money limit (null = none; session + CSRF)', 'organization_budget_put'],
  'GET /api/v1/organizations/{organization}/profile': ['What the agent learned about the library (profile.v1, versioned) and the library-wide people and entities', null],
  'POST /api/v1/organizations/{organization}/profile/correct': ['Confirm, rename or remove a person, entity or project the agent found (session + CSRF)', 'profile_correct'],
  'GET /api/v1/organizations/{organization}/consent/preview': ['What an agent would receive at Samples (one sheet, one redacted snippet), for the owner only; never sent', null],
  'GET /api/v1/threads/{id}/spend': ['A conversation\'s spend so far (schemas/spend.v1.json)', null],
  'GET /api/v1/spend': ['A day\'s spend (?day=YYYY-MM-DD) and the limits', null],
  'GET /api/v1/library': ['The people and entities agents found across the library, with the owner\'s confirmations', null],
  'GET /api/v1/routing': ['How agent work is routed by difficulty: the tiers, their models on the chosen agent, the easy tier\'s gate', null],
  'GET /api/v1/agent/routing': ['The routing table (agent)', null],
  'GET /api/v1/agent/tasks': ['Agent tasks (?org=&state=)', null],
  'GET /api/v1/agent/tasks/{task}': ['One agent task with its organization, consent, skill and steps (afs task show)', null],
  'POST /api/v1/agent/tasks/{task}/claim': ['Claim an offered task (the organization thread\'s lease)', null],
  'POST /api/v1/agent/tasks/{task}/finish': ['End an attempt; without a valid result the task goes back to the queue', 'agent_task_finish'],
  'GET /api/v1/agent/organizations/{organization}/frame': ['The sampling frame (afs org frame): families, strata, clusters, what was left out; names only', null],
  'GET /api/v1/agent/organizations/{organization}/map': ['The folder map with node ids (afs org map); names only', null],
  'POST /api/v1/agent/organizations/{organization}/samples': ['A stratified sample batch (afs sample; schemas/sample.v1.json); names only', 'agent_sample'],
  'GET /api/v1/agent/samples/{batch}': ['A sample batch', null],
  'GET /api/v1/agent/organizations/{organization}/samples/{batch}/sheets': ['Numbered contact sheets of a batch\'s images (Samples; every sheet and tile in the ledger)', null],
  'GET /api/v1/agent/read': ['A redacted snippet card of one item (afs read; Samples, sensitive at Deep as text; ?ref=&org=&pages=&lines=&chars=)', null],
  'GET /api/v1/agent/organizations/{organization}/profile': ['The library profile (afs org profile)', null],
  'PUT /api/v1/agent/organizations/{organization}/profile': ['Set the library profile (profile.v1): every claim cites evidence this organization gave the agent', 'agent_profile_put'],
  'GET /api/v1/agent/organizations/{organization}/budget': ['Spend so far, the estimate and the limits (afs org budget)', null],
  'POST /api/v1/agent/runner/spend': ['One background run\'s spend (runner token)', 'runner_spend'],
  'GET /api/v1/agent/spend': ['spend.v1 for a day, thread, organization or task (?scope=&id=)', null],
  'GET /api/v1/consent': ['The default level, every place\'s level and what each level sends', null],
  'PUT /api/v1/consent/places': ['Set or clear a place\'s level (Deep needs confirm_deep; session + CSRF)', 'place_consent_put'],
  'GET /api/v1/agent/organizations/{organization}/consent': ['What an agent may see here, read-only (afs org consent)', null],
  'GET /api/v1/attrs': ['An item\'s attributes with their sources (?path= | ?sha1= | ?id=)', null],
  'GET /api/v1/agent/attrs': ['An item\'s attributes with their sources (afs attrs)', null],
  'GET /api/v1/index/breakdown': ['A folder\'s files and bytes by kind, recursively, from the index (?path=)', null],
  'GET /api/v1/notes': ['Your note on a file or folder (?path=)', null],
  'PUT /api/v1/notes': ['Write your note on a file or folder', 'note_put'],
  'DELETE /api/v1/notes': ['Remove your note (?path=)', null],
  // Claude-first wave 3 (the composer, labels training the heads, the review and audit loop).
  'POST /api/v1/agent/organizations/{organization}/structure': ['Compile a recipe.v1 against the organization\'s items, or rank the built-in recipes (afs org propose-structure); names only', 'agent_structure_post'],
  'PUT /api/v1/agent/organizations/{organization}/structure': ['The recommended structure recipe and two alternatives (the structure task); the owner chooses', 'agent_structure_put'],
  'PUT /api/v1/agent/organizations/{organization}/labels': ['Training labels (labels.v1) for a batch, by tile or id (Samples; the label task)', 'agent_labels_put'],
  'POST /api/v1/agent/organizations/{organization}/review': ['The next review batch: the review band, hardest first, the proposed label on each item (Samples)', 'agent_review_post'],
  'POST /api/v1/agent/organizations/{organization}/audit': ['A blind audit batch: a uniform share of the auto placements, no label shown (Samples)', 'agent_review_post'],
  'PUT /api/v1/agent/organizations/{organization}/verdicts': ['Verdicts (verdicts.v1) for a review or blind audit batch (Samples; the review and audit tasks)', 'agent_verdicts_put'],
  'GET /api/v1/organizations/{organization}/review': ['What Claude\'s reviews changed and the blind audit\'s score with its Wilson interval', null],
  'GET /api/v1/organizations/{organization}/structure': ['The structure the proposals use, its alternatives and the compiled numbers (?compile=0: without)', null],
  'PUT /api/v1/organizations/{organization}/structure': ['Choose the structure for this organization\'s proposals (session + CSRF)', 'organization_structure_put'],
  // Wave 4: questions with evidence (WP-C10)
  'POST /api/v1/internal/profile-answers': ['The owner\'s answer to a profile question (who someone is, two names of one entity): corrects the profile (worker token)', 'profile_correct'],
  // Wave 4: narrative, rules that persist, Revise by looking (WP-C11)
  'GET /api/v1/organizations/{organization}/narrative': ['Claude\'s narrative of the proposal (narrative.v1): what each folder is, what was left in place, assumed, couldn\'t tell', null],
  'GET /api/v1/agent/organizations/{organization}/narrative': ['The organization\'s narrative (afs org narrative)', null],
  'PUT /api/v1/agent/organizations/{organization}/narrative': ['Post the narrative (narrative.v1; every claim cited; closes the narrative task)', 'agent_narrative_put'],
  'GET /api/v1/agent/organizations/{organization}/review': ['What the reviews changed and the audit score, for an agent (afs org review --results)', null],
  'GET /api/v1/agent/organizations/{organization}/rules': ['The rules (rule.v2): proposed, on and off (afs org rules list)', null],
  'POST /api/v1/agent/organizations/{organization}/rules/test': ['Simulate a rule on the organization\'s items: matched, changed, precision on labelled items', 'agent_rule_post'],
  'POST /api/v1/agent/organizations/{organization}/rules': ['Propose a rule (it changes nothing until the owner turns it on; asked at Clarify)', 'agent_rule_post'],
  'GET /api/v1/rules2': ['The rules Claude proposed and the owner turned on or off (What I\'ve learned)', null],
  'POST /api/v1/rules2/{rule}/{rule_op}': ['Turn a rule on, off, forget it (its values go), or simulate it again (session + CSRF but simulate)', 'rule2_act'],
  // Wave 4: live evaluation, drift, UI completion (WP-C13b, WP-C14b)
  'GET /api/v1/organizations/{organization}/metrics': ['How an organization went: corrections per 100 items by facet, the audit, questions and reach, revisions, cost against the estimate, drift', null],
  'GET /api/v1/agent/organizations/{organization}/metrics': ['The same for an agent (counts only)', null],
  'GET /api/v1/organizations/{organization}/left': ['What was left in place and why, and what was never looked at because it is sensitive (names; the owner\'s)', null],
  // Wave 4: cheaper bulk passes (WP-C12b)
  'POST /api/v1/agent/routing/easy-gate': ['Record the easy tier\'s gate from both tiers\' scores on the labelled set; the server decides pass or not', 'easy_gate_report'],
  // Wave 4: chat follows the consent levels (DECISIONS 9)
  'GET /api/v1/threads/{id}/consent': ['A conversation\'s level (its place\'s, Names by default), its grants, pending consent requests and What Claude saw', null],
  'GET /api/v1/threads/{id}/ledger': ['A conversation\'s ledger rows: grants and every derivative an agent was given in it', null],
  'POST /api/v1/threads/{id}/consent/{request}': ['The owner\'s answer to a consent card: once, folder (Samples for that place) or deny (session + CSRF)', 'chat_consent_answer'],
  'POST /api/v1/threads/{id}/consent/{request}/withdraw': ['Take a grant back (session + CSRF)', null],
  'GET /api/v1/agent/threads/{id}/consent': ['What an agent may see in a conversation: level, grants, pending requests (afs chat consent status)', null],
  'POST /api/v1/agent/threads/{id}/consent/requests': ['A consent card in the conversation: exactly which items would be read and what would be sent (fenced by the lease; afs chat consent request)', 'chat_consent_request'],
  'GET /api/v1/agent/consent/requests/{request}': ['One consent request and its answer (afs chat consent show)', null],
  'POST /api/v1/agent/threads/{id}/sheets': ['Contact sheets of a conversation\'s allowed images (afs chat sheet; every sheet and tile in the ledger)', 'chat_sheet'],
  'POST /api/v1/agent/threads/{id}/samples': ['A spread of a conversation\'s items, names only (afs sample --thread)', 'chat_sample'],
};

const PARAMS = [
  [/\(\\d\+\)/g, '{id}'],
  [/\(p\[0-9a-f\]\{6\}\(\?:\[0-9a-f\]\{6\}\)\?\)/g, '{plan}'],
  [/\(\[a-z0-9_\.\]\+\)/g, '{key}'],
  [/\(pin\|dismiss\)/g, '{op}'],
  [/\(\[a-z0-9\]\[a-z0-9\._-\]\{0,80\}\)/g, '{entry}'],
  [/\(\[a-z0-9\]\[a-z0-9-\]\{0,60\}\)/g, '{integration}'],
  [/\(enable\|disable\|ignore\|unignore\|forget\)/g, '{action}'],
  [/\(a\[0-9a-f\]\{12\}\)/g, '{action_plan}'],
  [/\(o\[0-9a-f\]\{12\}\)/g, '{organization}'],
  [/\(t\[0-9a-f\]\{12\}\)/g, '{task}'],
  [/\(b\[0-9a-f\]\{10\}\)/g, '{batch}'],
  [/\(c\[0-9a-f\]\{10\}\)/g, '{request}'],
  [/\(r\[0-9a-f\]\{10\}\)/g, '{rule}'],
  [/\(approve\|off\|forget\|simulate\)/g, '{rule_op}'],
  [/\(pause\|resume\)/g, '{op}'],
  [/\(\[a-z0-9\]\[a-z0-9-\]\{0,40\}\)/g, '{agent}'],
];
export function template(src) {
  let p = src.replace(/^\^/, '').replace(/\$$/, '');
  for (const [re, t] of PARAMS) p = p.replace(re, t);
  p = p.replace(/\\\//g, '/').replace(/\\\./g, '.');
  return p.replace(/^\/api\/(?!v1\/)/, '/api/v1/');
}

export function dumpRoutes() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-routes-'));
  const out = path.join(tmp, 'routes.json');
  execFileSync(process.execPath, [path.join(REPO, 'server/src/init.js')], { env: { PATH: process.env.PATH, DATA_ROOT: tmp }, stdio: 'ignore' });
  try {
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(REPO, 'server/src/index.js')], {
      env: { PATH: process.env.PATH, DATA_DIR: path.join(tmp, 'server'), AFS_ROUTE_DUMP: out, PORT: '0', AFS_VOLUMES: tmp, AFS_VOLUME_MODE: 'folders', AFS_EXIT_AFTER_DUMP: '1' },
      stdio: 'ignore', timeout: 15000,
    });
  } catch {
    /* the server keeps running until the timeout unless it exits after the dump */
  }
  const r = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.rmSync(tmp, { recursive: true, force: true });
  return r;
}

function yaml(v, ind = 0) {
  const pad = ' '.repeat(ind);
  if (Array.isArray(v)) return v.length ? v.map((x) => `\n${pad}- ${yaml(x, ind + 2).replace(/^\n\s*/, '').replace(/^ /, '')}`).join('') : ' []';
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (!keys.length) return ' {}';
    return keys.map((k) => `\n${pad}${/^[A-Za-z0-9_$./{}-]+$/.test(k) && !/^\d/.test(k) ? k : JSON.stringify(k)}:${yaml(v[k], ind + 2)}`).join('');
  }
  return ' ' + JSON.stringify(v);
}

export function build(routes) {
  const paths = {};
  const missing = [];
  for (const r of routes) {
    const t = template(r.pattern);
    const key = `${r.method} ${t}`;
    const note = NOTES[key];
    if (!note) {
      missing.push(key);
      continue;
    }
    const rest = t.replace(/^\/api\/v1\//, '');
    const area = rest.startsWith('agent/') ? 'agent' : rest.startsWith('applier/') ? 'applier' : rest.startsWith('internal/') ? 'worker' : 'session';
    const open = ['health', 'meta', 'auth/status', 'auth/login', 'auth/logout'].includes(rest);
    const op = {
      summary: note[0],
      operationId: (r.method + '_' + rest.replace(/[{}]/g, '').replace(/[^A-Za-z0-9]+/g, '_')).toLowerCase(),
      'x-aliases': [t.replace(/^\/api\/v1\//, '/api/')],
      security: open ? [] : [{ [{ agent: 'agentToken', applier: 'applierToken', worker: 'workerToken', session: 'session' }[area]]: [] }],
      parameters: [...t.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: m[1] === 'id' ? 'integer' : 'string' } })),
      responses: { 200: { description: 'OK' }, 400: { description: 'Invalid request (schema)' }, 401: { description: 'Credentials needed' }, 403: { description: 'Not for this credential' } },
    };
    if (!op.parameters.length) delete op.parameters;
    if (note[1]) op.requestBody = { required: true, content: { 'application/json': { schema: { $ref: `../schemas/api.v1.json#/$defs/${note[1]}` } } } };
    paths[t] = paths[t] ?? {};
    paths[t][r.method.toLowerCase()] = op;
  }
  if (missing.length) throw new Error(`routes without a note in scripts/gen-openapi.mjs:\n  ${missing.join('\n  ')}`);
  const doc = {
    openapi: '3.1.0',
    info: {
      title: 'Agentic Filesystem API', version: '1.0',
      description: 'Every path also answers without /v1 (the phase 1 aliases, kept for one release). Request bodies are JSON Schema 2020-12 in ../schemas. Generated by scripts/gen-openapi.mjs.',
    },
    servers: [{ url: 'http://127.0.0.1:10109' }],
    components: {
      securitySchemes: {
        session: { type: 'apiKey', in: 'cookie', name: 'afs_session', description: 'A signed-in session; writes need the x-afs-csrf header too' },
        agentToken: { type: 'http', scheme: 'bearer', description: 'data/server/secrets/agent.token or runner.token' },
        applierToken: { type: 'http', scheme: 'bearer', description: 'data/server/secrets/applier.token' },
        workerToken: { type: 'apiKey', in: 'header', name: 'x-afs-token', description: 'data/worker/worker.token' },
      },
    },
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
  };
  return '# Generated by scripts/gen-openapi.mjs from the server\'s routes. Do not edit by hand.' + yaml(doc) + '\n';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const text = build(dumpRoutes());
  if (process.argv.includes('--check')) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (cur !== text) {
      console.error('openapi/afs.v1.yaml is out of date: run node scripts/gen-openapi.mjs');
      process.exit(1);
    }
    console.log('openapi/afs.v1.yaml is up to date');
  } else {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, text);
    console.log(`wrote ${path.relative(REPO, OUT)}`);
  }
}
