#!/usr/bin/env node
process.env.FAKE_AGENT_FLAVOR = 'opencode';
await import('./fake-agent.mjs');
