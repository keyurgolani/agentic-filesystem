// OpenCode plugin (loaded by the runner's config, docs/agent.md): every tool call of the background agent goes
// through the guard hook (.claude/hooks/afs-guard.py --role runner) first, as Claude Code's PreToolUse hook does.
// A deny (exit 2) throws, so OpenCode refuses the call with the guard's reason. A guard that can't run denies.
import { spawnSync } from 'node:child_process';

const GUARD = process.env.AFS_GUARD || '/app/.claude/hooks/afs-guard.py';

export const AfsGuard = async () => ({
  'tool.execute.before': async (input, output) => {
    const r = spawnSync('python3', [GUARD, '--role', 'runner'], {
      input: JSON.stringify({ tool_name: input?.tool ?? '', tool_input: output?.args ?? {} }),
      encoding: 'utf8',
      timeout: 30000,
    });
    if (r.status !== 0) throw new Error(String(r.stderr || 'afs-guard: the guard could not run, so the call is refused').trim().slice(0, 500));
  },
});
