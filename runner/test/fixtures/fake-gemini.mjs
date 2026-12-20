#!/usr/bin/env node
process.env.FAKE_AGENT_FLAVOR = 'gemini';
await import('./fake-agent.mjs');
