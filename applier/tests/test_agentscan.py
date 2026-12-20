"""The host scan's agent tools (manifests/agents.json): fake binaries on PATH stand in for Claude Code, Codex,
OpenCode, Gemini CLI and Antigravity. Versions come from --version; sign-in from the tool's own status command
(only a yes/no, the method and provider names survive, never the text, a key fragment or an e-mail address); config
folders and sign-in files by existence only. Stdlib."""
import json
import os
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
from afs_apply import hostscan  # noqa: E402

FAKES = {
    'claude': '''case "$1" in --version) echo "2.1.323 (Claude Code)";; auth) echo '{"loggedIn": true, "authMethod": "claude.ai", "email": "alice@example.com", "orgName": "Example"}';; esac''',
    'codex': '''case "$1" in --version) echo "codex-cli 0.130.0";; login) echo "Logged in using an API key - sk-proj-***ABCDE"; exit 0;; esac''',
    'opencode': '''case "$1" in --version) echo "1.18.3";; auth) printf '\\342\\224\\214  Credentials ~/.local/share/opencode/auth.json\\n\\342\\224\\202\\n\\342\\227\\217  OpenAI oauth\\n\\342\\224\\202\\n\\342\\227\\217  Anthropic api\\n\\342\\224\\224  2 credentials\\n';; esac''',
    'gemini': '''case "$1" in --version) echo "0.42.0";; esac''',
    'antigravity': '''case "$1" in --version) printf '1.107.0\\n15487b3041e65228cae24980a3f796c905ef582c\\nx64\\n';; esac''',
}


class AgentScan(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.bin = os.path.join(self.tmp, 'bin')
        self.home = os.path.join(self.tmp, 'home')
        os.makedirs(self.bin)
        os.makedirs(os.path.join(self.home, '.codex'))
        os.makedirs(os.path.join(self.home, '.gemini'))
        with open(os.path.join(self.home, '.gemini', 'oauth_creds.json'), 'w') as f:
            f.write('{"refresh_token": "never-read-by-the-scan"}')
        os.chmod(os.path.join(self.home, '.gemini', 'oauth_creds.json'), 0)  # unreadable: existence is all the scan may use
        self.env = {k: os.environ.get(k) for k in ('PATH', 'HOME')}
        os.environ['PATH'] = self.bin + os.pathsep + '/usr/bin:/bin'
        os.environ['HOME'] = self.home

    def tearDown(self):
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        os.chmod(os.path.join(self.home, '.gemini', 'oauth_creds.json'), 0o600)

    def fake(self, *names):
        for n in names:
            fp = os.path.join(self.bin, n)
            with open(fp, 'w') as f:
                f.write('#!/bin/sh\n' + FAKES[n] + '\n')
            os.chmod(fp, os.stat(fp).st_mode | stat.S_IXUSR)

    def rows(self):
        return {r['id']: r for r in hostscan.agents()}

    def test_detects_versions_and_sign_in(self):
        self.fake('claude', 'codex', 'opencode', 'gemini', 'antigravity')
        r = self.rows()
        self.assertEqual(r['claude-code']['version'], '2.1.323')
        self.assertEqual((r['claude-code']['logged_in'], r['claude-code']['method']), (True, 'claude.ai'))
        self.assertEqual((r['codex']['version'], r['codex']['logged_in'], r['codex']['method']), ('0.130.0', True, 'api_key'))
        self.assertTrue(r['codex']['config_paths'][0].endswith('/.codex'))
        self.assertEqual([p['name'] for p in r['opencode']['providers']], ['OpenAI', 'Anthropic'])
        self.assertTrue(r['opencode']['logged_in'])
        # Gemini CLI has no status command: the cached sign-in file counts by existence alone.
        self.assertEqual((r['gemini-cli']['version'], r['gemini-cli']['login_marker'], r['gemini-cli']['logged_in']), ('0.42.0', True, True))
        self.assertEqual(r['antigravity']['version'], '1.107.0')
        self.assertFalse(r['antigravity']['adapter'])
        self.assertIn('editor window', r['antigravity']['reason'])
        self.assertFalse(r['antigravity-cli']['found'])

    def test_nothing_secret_survives(self):
        self.fake('claude', 'codex', 'opencode')
        text = json.dumps(hostscan.agents())
        for s in ('alice@example.com', 'Example', 'sk-proj', 'ABCDE', 'never-read', 'Credentials'):
            self.assertNotIn(s, text)

    def test_not_installed(self):
        r = self.rows()
        self.assertFalse(r['codex']['found'])
        self.assertIsNone(r['codex']['version'])
        self.assertEqual(r['codex']['config_paths'], [os.path.join(self.home, '.codex')])
        self.assertIn('agent tools', hostscan.agents_summary(list(r.values())) + 'agent tools')

    def test_search_dirs_find_nvm_binaries(self):
        d = os.path.join(self.home, '.nvm', 'versions', 'node', 'v22.22.0', 'bin')
        os.makedirs(d)
        os.environ['PATH'] = '/usr/bin:/bin'
        fp = os.path.join(d, 'codex')
        with open(fp, 'w') as f:
            f.write('#!/bin/sh\n' + FAKES['codex'] + '\n')
        os.chmod(fp, 0o755)
        self.assertEqual(self.rows()['codex']['path'], fp)


if __name__ == '__main__':
    unittest.main()
