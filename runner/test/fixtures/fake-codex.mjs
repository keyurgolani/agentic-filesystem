#!/usr/bin/env node
process.env.FAKE_AGENT_FLAVOR = 'codex';
await import('./fake-agent.mjs');
