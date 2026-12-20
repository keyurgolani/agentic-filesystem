// The agent-provider contract (docs/agent.md, "Choosing the background agent"). One adapter per agent tool the
// background agent can run; afs-runner drives them all the same way:
//
//   id, title                       the manifests/agents.json id and name
//   sessionMode 'assign'|'capture'  the runner picks the session id (uuid) | the tool reports it (stored per thread)
//   costMode 'cumulative'|'run'|'none'  the reported USD is the session's total | this run's | not reported (tokens)
//   inlineInstructions              the tool has no native afs skills: the first prompt carries them (common.instructions)
//   limits {turns, usd}             'native' (a flag of the tool) | 'runner' (the runner stops the run) | 'none'
//   bin(env), versionArgs           the binary (CLAUDE_BIN, CODEX_BIN, OPENCODE_BIN, GEMINI_BIN override it)
//   home(dataDir)                   the tool's own folder in the runner's data folder (never the host's)
//   ownLogin(home)                  files that mean "a sign-in made for the runner" exists
//   keyEnv(key)                     the child env for a key typed into Settings
//   prepare(run)                    writes the tool's config (permissions, hooks, policy) before a run
//   argv(run), env(run)             the command line and the tool's environment variables
//   parser() -> {feed(event) -> [normalized], finish() -> result|null}
//
// Normalized events: {type:'init'|'session'|'step'|'usage'|'auth_error'}; a step is {kind:'tool'|'text'|'thinking',
// tool, summary}; the result is {text, is_error, turns, usd|null, tokens|null, denials, session}.
// The capability flags the Claude-first engine routes by (vision, structured output, tiers, cost) are in
// manifests/agents.json and reach it through GET /api/v1/agent/runner.
'use strict';
const PROVIDERS = {
  'claude-code': require('./claude-code'),
  codex: require('./codex'),
  opencode: require('./opencode'),
  'gemini-cli': require('./gemini'),
};
module.exports = { PROVIDERS, get: (id) => PROVIDERS[id] || null, ...require('./common') };
