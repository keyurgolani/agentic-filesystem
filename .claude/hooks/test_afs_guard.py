"""The guard hook on JSON cases (WP13): writes under a volume, reading .env and tokens, printenv,
network tools and chained commands in the runner role, and the afs calls that stay allowed. Stdlib.
    python3 -m unittest discover -s .claude/hooks -p 'test_*.py'"""
import json
import os
import subprocess
import sys
import unittest

HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'afs-guard.py')


def run(tool, inp, role='interactive', vols='/srv/media,/srv/homes', homes=None):
    env = {'PATH': os.environ.get('PATH', ''), 'AFS_VOLUMES': vols, 'AFS_CLAUDE_ROLE': role, 'XDG_CACHE_HOME': '/nonexistent'}
    if homes is not None:
        env['AFS_HOME_PREFIXES'] = homes
    r = subprocess.run([sys.executable, HOOK], input=json.dumps({'tool_name': tool, 'tool_input': inp, 'cwd': '/repo'}),
                       capture_output=True, text=True, env=env, timeout=20)
    return r.returncode, r.stderr


class Guard(unittest.TestCase):
    def denied(self, *a, **k):
        code, err = run(*a, **k)
        self.assertEqual(code, 2, f'expected a deny: {a} {err}')
        return err

    def allowed(self, *a, **k):
        code, err = run(*a, **k)
        self.assertEqual(code, 0, f'expected allowed: {a} {err}')

    def test_writes_under_a_volume(self):
        self.denied('Write', {'file_path': '/srv/media/new.txt', 'content': 'x'})
        self.denied('Edit', {'file_path': '/srv/homes/a/notes.md', 'old_string': 'a', 'new_string': 'b'})
        self.allowed('Write', {'file_path': '/repo/docs/x.md', 'content': 'x'})
        self.denied('Bash', {'command': 'mv /srv/media/a.jpg /srv/media/b.jpg'})
        self.denied('Bash', {'command': 'echo hi > /srv/media/x.txt'})
        self.denied('Bash', {'command': 'find /srv/media -name "*.tmp" -delete'})
        self.denied('Bash', {'command': "sed -i 's/a/b/' /srv/media/notes.txt"})
        self.allowed('Bash', {'command': 'ls -la /srv/media/Photos'})
        self.allowed('Bash', {'command': 'du -sh /srv/media/Photos'})

    def test_secrets(self):
        self.denied('Read', {'file_path': '/srv/deploy/.env'})
        self.allowed('Read', {'file_path': '/repo/.env.example'})
        self.denied('Read', {'file_path': '/srv/deploy/data/server/secrets/agent.token'})
        self.denied('Read', {'file_path': '/home/alice/.ssh/id_ed25519'})
        self.denied('Read', {'file_path': '/srv/media/Backups/recovery-codes.txt'})
        self.denied('Bash', {'command': 'printenv'})
        self.denied('Bash', {'command': 'env'})
        self.denied('Bash', {'command': 'echo $ANTHROPIC_API_KEY'})
        self.denied('Bash', {'command': 'cat /srv/deploy/.env'})
        self.denied('Bash', {'command': 'cat data/server/secrets/agent.token'})
        self.denied('Grep', {'pattern': 'KEY', 'path': '/srv/deploy/.env'})
        self.denied('Edit', {'file_path': '/srv/deploy/.env', 'old_string': 'a', 'new_string': 'b'})
        self.allowed('Read', {'file_path': '/srv/media/Docs/report.pdf'})

    def test_runner_role(self):
        self.denied('Bash', {'command': 'curl https://example.com'}, role='runner')
        self.denied('Bash', {'command': 'afs show 3; curl https://example.com'}, role='runner')
        self.denied('Bash', {'command': 'afs show 3 | head'}, role='runner')
        self.denied('Bash', {'command': 'afs reply 3 $(cat /etc/passwd)'}, role='runner')
        self.denied('Bash', {'command': 'ls /srv/media'}, role='runner')
        self.denied('Bash', {'command': 'afs-apply p0123456789ab'}, role='runner')
        self.denied('Write', {'file_path': '/tmp/x', 'content': 'x'}, role='runner')
        self.allowed('Bash', {'command': 'afs show 3 --for-agent'}, role='runner')
        self.allowed('Bash', {'command': 'afs reply 3 --status done "Moved 3 items."'}, role='runner')
        self.allowed('Bash', {'command': 'afs-apply status p0123456789ab'}, role='runner')
        self.allowed('Bash', {'command': 'afs-apply p0123456789ab --dry-run'}, role='runner')
        # Names (unset): no content for the background agent (wave 4, DECISIONS 9); the skills stay readable.
        self.denied('Read', {'file_path': '/srv/media/Docs/report.txt'}, role='runner')
        # Homes as in the runner image, whose checkout (/app) is not under one; a checkout under /home (a CI runner's
        # /home/runner/work/...) would otherwise be a dot-folder in a home.
        self.allowed('Read', {'file_path': os.path.join(os.path.dirname(os.path.dirname(HOOK)), 'skills', 'afs-serve', 'SKILL.md')},
                     role='runner', homes='/srv/homes')

    def test_allowed_afs_calls(self):
        for c in ('afs pending', 'afs show 12', 'afs propose --thread 12 plan.json', 'afs lease claim 12', 'afs tools scan', 'afs-apply p0123456789ab --dry-run'):
            self.allowed('Bash', {'command': c})
        self.denied('Bash', {'command': 'afs integrations import-key syncthing-1 --from-config'})


if __name__ == '__main__':
    unittest.main()


class Integrations(unittest.TestCase):
    """Wave C: keys are the admin's (import-key is denied to every agent role); the shared content-protection
    manifest is the hook's rule set too (a password export and a .kdbx are protected; .env.example is not)."""

    def test_import_key_is_the_admins(self):
        for role in ('interactive', 'runner'):
            for cmd in ('afs integrations import-key syncthing-1 --from /home/alice/.local/state/syncthing/config.xml',
                        'bin/afs  integrations   import-key syncthing-1 --from x', '/opt/afs/cli/bin/afs integrations import-key x --from y'):
                code, err = run('Bash', {'command': cmd}, role=role)
                self.assertEqual(code, 2, f'{role}: {cmd}')
                self.assertTrue('admin' in err or 'protected' in err, err)
        self.assertEqual(run('Bash', {'command': 'afs integrations ask-key radarr-1 --thread 3'})[0], 0)
        self.assertEqual(run('Bash', {'command': 'afs integrations list'}, role='runner')[0], 0)

    def test_shared_manifest(self):
        for p in ('/srv/media/x/Chrome Passwords.csv', '/srv/media/x/vault.kdbx', '/srv/media/secrets/a.txt'):
            self.assertEqual(run('Read', {'file_path': p})[0], 2, p)
        self.assertEqual(run('Read', {'file_path': '/repo/.env.example'})[0], 0)
        self.assertEqual(run('Read', {'file_path': '/srv/media/movies/The Secret Life of Pets.mkv'})[0], 0)


def run_c(tool, inp, consent, view='/srv/deploy/data/agent-view/o0123456789ab', role='runner', extra=None):
    env = {'PATH': os.environ.get('PATH', ''), 'AFS_VOLUMES': '/srv/media,/srv/homes', 'AFS_CLAUDE_ROLE': role, 'XDG_CACHE_HOME': '/nonexistent',
           'AFS_CONSENT': consent, 'AFS_AGENT_VIEW': view, **(extra or {})}
    r = subprocess.run([sys.executable, HOOK], input=json.dumps({'tool_name': tool, 'tool_input': inp, 'cwd': '/repo'}),
                       capture_output=True, text=True, env=env, timeout=20)
    return r.returncode, r.stderr


class Consent(unittest.TestCase):
    """Claude-first wave 1 (WP-C3): with Samples or Deep consent a run reads only the derivatives in its agent-view folder;
    a volume Read is denied. Local only refuses the content commands too. Names (unset) keeps today's behaviour."""
    VIEW = '/srv/deploy/data/agent-view/o0123456789ab'

    def test_samples_reads_only_the_agent_view(self):
        for level in ('samples', 'deep'):
            for role in ('runner', 'interactive'):
                code, err = run_c('Read', {'file_path': '/srv/media/Phone/IMG_0001.JPG'}, level, role=role)
                self.assertEqual(code, 2, f'{level}/{role}: a volume Read is denied')
                self.assertIn('agent-view', err)
                self.assertEqual(run_c('Read', {'file_path': self.VIEW + '/sheet-01.jpg'}, level, role=role)[0], 0)
                self.assertEqual(run_c('Read', {'file_path': '/srv/deploy/data/agent-view/o999999999999/sheet-01.jpg'}, level, role=role)[0], 2,
                                 'another organization\'s view is not this run\'s')
                self.assertEqual(run_c('Read', {'file_path': '/tmp/sheet.jpg'}, level, role=role)[0], 2)
                self.assertEqual(run_c('Grep', {'pattern': 'Total', 'path': '/srv/media/Docs'}, level, role=role)[0], 2)
                self.assertEqual(run_c('Glob', {'pattern': '*.jpg', 'path': '/srv/media'}, level, role=role)[0], 2)
                self.assertEqual(run_c('Glob', {'pattern': '*.jpg', 'path': self.VIEW}, level, role=role)[0], 0)
        self.assertEqual(run_c('Read', {'file_path': self.VIEW + '/../../server/secrets/agent.token'}, 'samples')[0], 2)

    def test_names_reads_no_content(self):
        """Wave 4 (DECISIONS 9: chat follows the consent levels): at Names the background agent reads no file on a volume
        and greps inside none (names and metadata only); it reads what the owner allowed in the conversation, which afs read
        --thread and afs chat sheet put in its agent-view folder. Unset is Names. An interactive session follows the same
        rule by policy (the server can't stop a host shell), so its Read stays the permission system's."""
        chat_view = '/tmp/afs-agent-view/t12'
        for consent in ('names', ''):
            code, err = run_c('Read', {'file_path': '/srv/media/Docs/report.txt'}, consent)
            self.assertEqual(code, 2, f'{consent!r}: a volume Read is refused at Names')
            self.assertIn('afs chat consent request', err)
            self.assertEqual(run_c('Grep', {'pattern': 'Total', 'path': '/srv/media/Docs'}, consent)[0], 2)
            self.assertEqual(run_c('Grep', {'pattern': 'Total'}, consent)[0], 2, 'a Grep with no path searches the volumes too')
            self.assertEqual(run_c('Glob', {'pattern': '*.pdf', 'path': '/srv/media/Docs'}, consent)[0], 0, 'names are names')
            self.assertEqual(run_c('Read', {'file_path': chat_view + '/snippet-17.txt'}, consent, view=chat_view)[0], 0)
            self.assertEqual(run_c('Read', {'file_path': '/tmp/afs-agent-view/t13/snippet-17.txt'}, consent, view=chat_view)[0], 0,
                             'outside the volumes the permission rules decide (the runner allows only its own view)')
        # The container's view of the host: /host + the volume.
        env_host = {'AFS_HOST_ROOT': '/host'}
        code, _ = run_c('Read', {'file_path': '/host/srv/media/Docs/report.txt'}, 'names', extra=env_host)
        self.assertEqual(code, 2)
        # Interactive: policy, not the hook.
        self.assertEqual(run_c('Read', {'file_path': '/srv/media/Docs/report.txt'}, 'names', role='interactive')[0], 0)

    def test_local_only(self):
        self.assertEqual(run_c('Read', {'file_path': '/srv/media/adult/a.jpg'}, 'local_only')[0], 2)
        code, err = run_c('Bash', {'command': 'afs org sheet o0123456789ab --per 48'}, 'local_only')
        self.assertEqual(code, 2)
        self.assertIn('Local only', err)
        self.assertEqual(run_c('Bash', {'command': 'afs org show o0123456789ab'}, 'local_only')[0], 0)
        for cmd in ('afs read #17 --org o0123456789ab', 'afs sample o0123456789ab --purpose profile', 'afs org frame o0123456789ab', 'afs org map o0123456789ab'):
            self.assertEqual(run_c('Bash', {'command': cmd}, 'local_only')[0], 2, cmd)
        for cmd in ('afs read #17 --org o0123456789ab', 'afs sample o0123456789ab --purpose profile', "afs org profile o0123456789ab --set '{\"summary\": \"x\"}'"):
            self.assertEqual(run_c('Bash', {'command': cmd}, 'samples')[0], 0, cmd)

    def test_an_interactive_sessions_claimed_task(self):
        """afs task claim writes the task's level and folder; the guard follows them until they expire (or done|fail)."""
        import tempfile
        import time
        cache = tempfile.mkdtemp(prefix='afs-guard-')
        os.makedirs(os.path.join(cache, 'agentic-filesystem'))
        fp = os.path.join(cache, 'agentic-filesystem', 'task-consent.json')

        def go(inp, role='interactive', consent=None):
            env = {'PATH': os.environ.get('PATH', ''), 'AFS_VOLUMES': '/srv/media,/srv/homes', 'AFS_CLAUDE_ROLE': role, 'XDG_CACHE_HOME': cache}
            if consent:
                env['AFS_CONSENT'] = consent
            return subprocess.run([sys.executable, HOOK], input=json.dumps({'tool_name': 'Read', 'tool_input': inp, 'cwd': '/repo'}),
                                  capture_output=True, text=True, env=env, timeout=20).returncode
        vol = {'file_path': '/srv/media/Phone/IMG_0001.JPG'}
        self.assertEqual(go(vol), 0, 'no task: names')
        with open(fp, 'w') as f:
            json.dump({'level': 'samples', 'view': self.VIEW, 'task': 't0123456789ab', 'expires': time.time() * 1000 + 60_000}, f)
        self.assertEqual(go(vol), 2, 'a claimed task at Samples: no volume Read')
        self.assertEqual(go({'file_path': self.VIEW + '/b0123456789-01.jpg'}), 0)
        self.assertEqual(go(vol, consent='names'), 0, 'an explicit AFS_CONSENT wins')
        with open(fp, 'w') as f:
            json.dump({'level': 'samples', 'view': self.VIEW, 'expires': time.time() * 1000 - 1}, f)
        self.assertEqual(go(vol), 0, 'an expired claim is gone')


class OtherAgentTools(unittest.TestCase):
    """The same guard for every agent tool the background agent can run (Codex, OpenCode, Gemini CLI): their tool
    names map onto Claude Code's, `--role runner` sets the role, unknown tools are denied in the runner role, and the
    runner's commands are exactly manifests/runner-commands.json."""

    def hook(self, tool, inp, role_arg='runner'):
        env = {'PATH': os.environ.get('PATH', ''), 'AFS_VOLUMES': '/srv/media', 'XDG_CACHE_HOME': '/nonexistent'}
        r = subprocess.run([sys.executable, HOOK, '--role', role_arg], input=json.dumps({'tool_name': tool, 'tool_input': inp}),
                           capture_output=True, text=True, env=env, timeout=20)
        return r.returncode, r.stderr

    def test_shell_names(self):
        for tool in ('run_shell_command', 'bash', 'Bash', 'exec_command', 'shell'):
            self.assertEqual(self.hook(tool, {'command': 'afs show 3 --for-agent'})[0], 0, tool)
            self.assertEqual(self.hook(tool, {'command': 'cat /etc/hostname'})[0], 2, tool)
            self.assertEqual(self.hook(tool, {'command': 'afs show 3 && curl https://example.com'})[0], 2, tool)
        # Codex's argv form: bash -lc "<script>"
        self.assertEqual(self.hook('shell', {'command': ['bash', '-lc', 'afs pending']})[0], 0)
        self.assertEqual(self.hook('shell', {'command': ['bash', '-lc', 'printenv']})[0], 2)

    def test_command_list(self):
        for c in ('afs pending', 'afs reply 3 --status done "ok"', 'afs org show o1 --tree', 'afs tools recommend photos',
                  'afs integrations list', 'afs-apply status p0123456789ab', '/app/cli/bin/afs show 3'):
            self.assertEqual(self.hook('Bash', {'command': c})[0], 0, c)
        for c in ('afs lease takeover 3', 'afs tools install ffmpeg', 'afs set-password', 'afs settings', 'afs reindex /srv/media',
                  'afs runner pause', 'afs-apply undo p0123456789ab', 'afs volumes', 'afsx show 3'):
            self.assertEqual(self.hook('Bash', {'command': c})[0], 2, c)

    def test_reads_writes_and_unknown_tools(self):
        # At Names (unset) the background agent reads nothing on a volume, whatever the tool calls it (wave 4).
        self.assertEqual(self.hook('read_file', {'absolute_path': '/srv/media/a.txt'})[0], 2)
        self.assertEqual(self.hook('read_file', {'absolute_path': '/tmp/afs-agent-view/t3/snippet-1.txt'})[0], 0)
        self.assertEqual(self.hook('read', {'filePath': '/srv/media/.env'})[0], 2)
        self.assertEqual(self.hook('read_many_files', {'paths': ['/srv/media/a.txt', '/srv/media/b/.env']})[0], 2)
        self.assertEqual(self.hook('view_image', {'path': '/srv/media/a.jpg'})[0], 2)
        self.assertEqual(self.hook('grep_search', {'pattern': 'x', 'dir_path': '/srv/media'})[0], 2)
        self.assertEqual(self.hook('glob', {'pattern': '*.jpg', 'path': '/srv/media'})[0], 0)
        for tool in ('write_file', 'replace', 'apply_patch', 'edit', 'write'):
            self.assertEqual(self.hook(tool, {'file_path': '/tmp/x', 'content': 'x'})[0], 2, tool)
        for tool in ('web_fetch', 'google_web_search', 'webfetch', 'mcp__fs__read', 'invoke_agent', 'save_memory', 'task'):
            self.assertEqual(self.hook(tool, {'url': 'https://example.com'})[0], 2, tool)
        for tool in ('activate_skill', 'skill', 'write_todos', 'todowrite', 'update_plan'):
            self.assertEqual(self.hook(tool, {'name': 'afs-serve'})[0], 0, tool)
        # Interactive sessions keep their own tools (an unknown one is the permission system's call).
        self.assertEqual(self.hook('web_fetch', {'url': 'https://example.com'}, role_arg='interactive')[0], 0)


class Quoting(unittest.TestCase):
    """The runner's one-command rule reads the command as a shell does: ; & | < > and a new line chain or redirect only
    outside quotes (category and folder names hold &: "Family & friends", "Forwards & memes", "Receipts & documents");
    $( ), backticks, ${ } and <( ) are refused everywhere, quoted or not; an unterminated quote is refused."""

    def code(self, command):
        return run('Bash', {'command': command}, role='runner')[0]

    def test_quoted_operators_are_text(self):
        for c in ('afs org revise o0123456789ab --move @3 @17 --to "Family & friends" --note "ok" --resolves c1',
                  "afs org revise o0123456789ab --new-folder 'Forwards & memes' --move @4 --to 'Forwards & memes'",
                  'afs org revise o0123456789ab --category "Receipts & documents"=@52,@53',
                  "afs reply 3 --status done 'a;b'", 'afs reply 3 --status done "a | b > c < d"',
                  'afs reply 3 --status done "Say \\"hi\\" & go"', 'afs reply 3 --status done a\\;b',
                  'afs reply 3 --status done "Line one\nLine two\n- moved 3 files"'):
            self.assertEqual(self.code(c), 0, c)

    def test_operators_outside_quotes_are_refused(self):
        for c in ('afs pending & cat /etc/passwd', 'afs pending && afs show 3', 'afs pending; afs show 3', 'afs pending | head',
                  'afs show 3 > /tmp/x', 'afs show 3 < /tmp/x', 'afs pending\ncat /etc/hostname', 'afs pending\nafs show 3',
                  'afs reply 3 Family & friends', 'afs reply 3 (x)',
                  # an escaped quote does not open a quote: the ; is outside quotes
                  'afs reply 3 foo\\" ; cat /etc/passwd "x'):
            self.assertEqual(self.code(c), 2, c)

    def test_expansions_are_refused_everywhere(self):
        for c in ('afs reply 3 "$(cat /etc/passwd)"', "afs reply 3 '$(id)'", 'afs reply 3 $(id)', 'afs reply 3 "`id`"',
                  'afs reply 3 "${HOME}"', 'afs show <(ls /)', 'afs reply 3 "a >(tee x)"'):
            self.assertEqual(self.code(c), 2, c)

    def test_malformed_is_refused(self):
        for c in ('afs reply 3 "abc', "afs reply 3 'abc", 'afs reply 3 abc\\'):
            self.assertEqual(self.code(c), 2, c)
