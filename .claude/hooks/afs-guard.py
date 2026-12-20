#!/usr/bin/env python3
"""PreToolUse guard for Claude Code sessions in this repo (AGENT.md §2.3). Stdlib only.

Reads the hook JSON ({tool_name, tool_input, cwd, ...}) on stdin. Exit 0 lets the normal permission
rules decide; exit 2 with the reason on stderr denies the call. A guardrail, not a sandbox: the strong
boundary for unattended use is the runner container (read-only mounts, Bash limited to afs).

- Read / Grep / Glob: denied on protected paths (secrets, tokens, .env but not .env.example, keys,
  credentials, recovery codes, password exports): manifests/protected-paths.json.
- Edit / Write / MultiEdit / NotebookEdit: denied under any volume, on .env, and (role runner) always.
- Bash: denied when a volume path appears with a mutating verb or a redirection, when it reads
  secrets (.env, tokens, printenv, env, $..TOKEN/$..KEY), and (role runner) for network tools or
  anything that is not one plain command of manifests/runner-commands.json.
Role: AFS_CLAUDE_ROLE=interactive (default) | runner, or `--role runner` on the command line (the other agent
tools' hooks). Volumes: AFS_VOLUMES, else a cached `afs volumes --json` (5 minutes,
$XDG_CACHE_HOME/agentic-filesystem/volumes.json).

Every agent tool the background agent can run calls this hook with the same JSON shape ({tool_name,
tool_input}): Claude Code (PreToolUse), Codex (PreToolUse), Gemini CLI (BeforeTool) and OpenCode (the
runner's tool.execute.before plugin). Their tool names are mapped onto Claude Code's (run_shell_command ->
Bash, read_file -> Read, ...). In the runner role a tool this file doesn't know is denied (fail closed).

Content consent (Claude-first wave 1, WP-C3): AFS_CONSENT=local_only | names | samples | deep, set for a run by whoever
starts it from the organization's level (schemas/content-consent.v1.json), and AFS_AGENT_VIEW, that organization's
data/agent-view/<org>/ folder. Unset is names. Since wave 4 a conversation's run has them too (DECISIONS 9: chat follows
the consent levels): the thread's level and its agent-view folder (t<thread>), with AFS_THREAD.
- names (role runner): no Read of a volume and no Grep inside one (names and metadata only); Read of the agent-view folder
  (what the owner allowed in the conversation, through afs read --thread and afs chat sheet) and the skills. An interactive session that claimed an agent task
(afs task claim) follows that task's level and folder the same way until afs task done|fail (two hours at most).
- samples, deep: Read only under AFS_AGENT_VIEW (the derivatives the worker rendered: contact sheets, redacted
  snippets) and the repo's skills; no Read, Grep or Glob of a volume at all (derivatives only, never originals).
- local_only: nothing of a volume either, and no content commands (afs org sheet|frame|map|label|review|audit|verdict|
  propose-structure, afs read, afs sample).
- No role or level can approve or apply: approving stays in the app, applying with the applier.
"""
import fnmatch
import json
import os
import re
import shlex
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
MUTATING = {'mv', 'cp', 'rm', 'rmdir', 'mkdir', 'touch', 'ln', 'chmod', 'chown', 'chgrp', 'rsync', 'tee', 'dd', 'truncate',
            'unlink', 'install', 'shred', 'sed', 'perl', 'tar', 'unzip', 'rename', 'mktemp'}
CONSENT_LEVELS = ('local_only', 'names', 'samples', 'deep')
CONTENT_CMDS = re.compile(r'(^|\s)(org|organize|organization)\s+(sheet|sheets|frame|map|label|review|audit|verdict|verdicts|propose-structure|structure)\b|(^|\s)(read|sample)\s|(^|\s)chat\s+(sheet|consent\s+request)\b')
NETWORK = {'curl', 'wget', 'nc', 'ncat', 'netcat', 'scp', 'sftp', 'ssh', 'rsync', 'ftp', 'telnet', 'socat'}


ROLE_ARG = None


def role():
    if ROLE_ARG:
        return ROLE_ARG
    return 'runner' if os.environ.get('AFS_CLAUDE_ROLE', '').strip().lower() == 'runner' else 'interactive'


# Tool names of the other agent tools, mapped onto Claude Code's (docs/agent.md, "Choosing the background agent").
SHELL = {'Bash', 'run_shell_command', 'bash', 'shell', 'exec_command', 'local_shell', 'shell_command', 'container.exec'}
READ = {'Read', 'NotebookRead', 'read_file', 'read', 'view_image', 'read_many_files'}
SEARCH = {'Grep', 'Glob', 'glob', 'grep', 'grep_search', 'search_file_content', 'list_directory', 'list', 'ls', 'LS'}
WRITE = {'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write_file', 'replace', 'edit', 'write', 'patch'}
# Tools that neither read files nor reach out: loading a skill, a to-do list, a plan, ending a turn.
HARMLESS = {'Skill', 'skill', 'activate_skill', 'TodoWrite', 'todowrite', 'todoread', 'write_todos', 'update_plan', 'complete_task',
            'update_topic', 'invalid'}
PATH_KEYS = ('file_path', 'notebook_path', 'absolute_path', 'filePath', 'path', 'dir_path', 'directory')


def kind_of(tool):
    if tool in SHELL:
        return 'shell'
    if tool in READ:
        return 'read'
    if tool in SEARCH:
        return 'search'
    if tool in WRITE:
        return 'write'
    if tool in HARMLESS:
        return 'harmless'
    return None


def runner_commands():
    """manifests/runner-commands.json: the plain commands the background agent may run ({allow, deny})."""
    for d in (os.path.join(REPO, 'manifests'), '/app/manifests'):
        try:
            with open(os.path.join(d, 'runner-commands.json'), encoding='utf-8') as f:
                m = json.load(f)
            return [p.split() for p in m.get('allow', [])], [p.split() for p in m.get('deny', [])]
        except (OSError, ValueError):
            continue
    return None, None


def pattern_hit(pat, words):
    """'afs show *' matches afs show with any arguments (and alone); 'afs pending' matches exactly."""
    if pat and pat[-1] == '*':
        head = pat[:-1]
        return len(words) >= len(head) and words[:len(head)] == head
    return words == pat


def protected_rules():
    """The shared rule set (manifests/protected-paths.json), evaluated exactly as the worker does
    (worker/afs_worker/protect.py), plus the hook-only agent_name_allow (the repo's .env.example)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location('afs_protect', os.path.join(REPO, 'worker', 'afs_worker', 'protect.py'))
    mod = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(mod)
        with open(os.path.join(REPO, 'manifests', 'protected-paths.json'), encoding='utf-8') as f:
            return mod.Rules(json.load(f))
    except (OSError, ValueError, AttributeError):
        return None


def is_protected(p, rules=None):
    if not p:
        return False
    rules = rules or protected_rules()
    p = os.path.normpath(os.path.expanduser(str(p)))
    if rules is None:   # the manifest can't be read: fail closed on the obvious secrets
        name = os.path.basename(p).lower()
        return name != '.env.example' and (name.startswith('.env') or name.endswith(('.token', '.key', '.pem')) or '/.ssh/' in p + '/')
    # Dot-folders in homes are protected for the background agent; an interactive session on the host
    # keeps reading its own ~/.cache, ~/.local/state (the applier journal) and ~/.config as before.
    homes = [h.strip() for h in os.environ.get('AFS_HOME_PREFIXES', '/home').split(',') if h.strip()] if role() == 'runner' else []
    return rules.protected(p, homes=homes, agent=True)


def volumes():
    env = os.environ.get('AFS_VOLUMES', '')
    vols = [v.split('=')[0].strip().rstrip('/') for v in env.split(',') if v.strip().startswith('/')]
    if vols:
        # The runner container sees the host's paths under AFS_HOST_ROOT (/host) too.
        host = os.environ.get('AFS_HOST_ROOT', '').strip().rstrip('/')
        return vols + [host + v for v in vols if host and not v.startswith(host + '/')]
    cache = os.path.join(os.environ.get('XDG_CACHE_HOME') or os.path.expanduser('~/.cache'), 'agentic-filesystem', 'volumes.json')
    try:
        if time.time() - os.path.getmtime(cache) < 300:
            with open(cache) as f:
                return json.load(f)
    except (OSError, ValueError):
        pass
    exe = os.path.join(REPO, 'cli', 'bin', 'afs')
    try:
        r = subprocess.run(['node', exe, 'volumes', '--json'], capture_output=True, text=True, timeout=6)
        vols = [v['host_path'] for v in json.loads(r.stdout).get('volumes', []) if v.get('host_path', '/') != '/']
    except Exception:
        return []
    try:
        os.makedirs(os.path.dirname(cache), exist_ok=True)
        with open(cache, 'w') as f:
            json.dump(vols, f)
    except OSError:
        pass
    return vols


def under_volume(p, vols):
    if not p:
        return False
    p = os.path.normpath(os.path.expanduser(str(p)))
    return any(p == v or p.startswith(v + '/') for v in vols if v and v != '/')


def task_consent():
    """An interactive session's claimed agent task (afs task claim writes it; afs task done|fail removes it; two hours at
    most): {level, view}. The runner sets AFS_CONSENT and AFS_AGENT_VIEW itself, so this is read only when they are unset."""
    if os.environ.get('AFS_CONSENT', '').strip() or role() == 'runner':
        return {}
    fp = os.path.join(os.environ.get('XDG_CACHE_HOME') or os.path.join(os.path.expanduser('~'), '.cache'), 'agentic-filesystem', 'task-consent.json')
    try:
        with open(fp, encoding='utf-8') as f:
            t = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(t, dict) or not isinstance(t.get('expires'), (int, float)) or t['expires'] < time.time() * 1000:
        return {}
    return t


def consent():
    c = os.environ.get('AFS_CONSENT', '').strip().lower() or str(task_consent().get('level') or '').lower()
    return c if c in CONSENT_LEVELS else 'names'


def agent_view():
    v = os.environ.get('AFS_AGENT_VIEW', '').strip() or str(task_consent().get('view') or '')
    return os.path.normpath(os.path.expanduser(v)) if v.startswith('/') or v.startswith('~') else ''


def in_view(p):
    """Under this run's agent-view folder (the only place a Samples or Deep run reads content from), or the repo's skills."""
    if not p:
        return False
    p = os.path.normpath(os.path.expanduser(str(p)))
    view = agent_view()
    skills = os.path.join(REPO, '.claude', 'skills')
    return bool(view) and (p == view or p.startswith(view + '/')) or p == skills or p.startswith(skills + '/')


def deny(reason):
    sys.stderr.write(f'afs-guard: {reason}\n')
    sys.exit(2)


OPERATORS = set(';&|<>()')
EXPANSIONS = re.compile(r'\$\(|`|\$\{|<\(|>\(')


def shell_words(c):
    """Split a command the way a POSIX shell quotes it: (words with their quotes removed, the control and redirection
    operators found OUTSIDE quotes, well_formed). Single quotes keep everything; double quotes end only at an unescaped
    double quote; a backslash outside single quotes escapes the next character; a newline outside quotes separates
    commands (an operator). An unterminated quote or a trailing backslash is not well formed. Expansions ($(, `, ${,
    <(, >() are judged on the raw string by the caller, wherever they are."""
    words, ops, cur, have = [], [], [], False
    i, n = 0, len(c)
    while i < n:
        ch = c[i]
        if ch == '\\':
            if i + 1 >= n:
                return words, ops, False
            if c[i + 1] != '\n':  # backslash-newline is a line continuation
                cur.append(c[i + 1])
                have = True
            i += 2
            continue
        if ch == "'":
            j = c.find("'", i + 1)
            if j < 0:
                return words, ops, False
            cur.append(c[i + 1:j])
            have = True
            i = j + 1
            continue
        if ch == '"':
            j = i + 1
            buf = []
            while j < n and c[j] != '"':
                if c[j] == '\\' and j + 1 < n:
                    buf.append(c[j + 1] if c[j + 1] in '"\\$`\n' else c[j:j + 2])
                    j += 2
                    continue
                buf.append(c[j])
                j += 1
            if j >= n:
                return words, ops, False
            cur.append(''.join(buf))
            have = True
            i = j + 1
            continue
        if ch in OPERATORS or ch == '\n':
            if have:
                words.append(''.join(cur))
                cur, have = [], False
            ops.append(ch)
            i += 1
            continue
        if ch in ' \t\r':
            if have:
                words.append(''.join(cur))
                cur, have = [], False
            i += 1
            continue
        cur.append(ch)
        have = True
        i += 1
    if have:
        words.append(''.join(cur))
    return words, ops, True


def check_bash(cmd, r, vols, rules):
    c = cmd or ''
    low = c.lower()
    # Secrets: never read or print them.
    if re.search(r'(^|[\s;|&(])(printenv|env)(\s*$|\s*[;|&)])', c) or re.search(r'\$\{?\w*(TOKEN|KEY|SECRET|PASSWORD)\w*', c):
        deny('reading environment secrets is not allowed (printenv, env, $..TOKEN/KEY)')
    try:
        words = shlex.split(c, posix=True)
    except ValueError:
        words = c.split()
    for w in words:
        if (w.startswith('/') or w.startswith('~') or w.startswith('.')) and is_protected(w, rules):
            deny(f'{w} is protected (secrets are never read)')
    if re.search(r'(^|/)\.env(\s|$|\.local)|agent\.token|runner\.token|applier\.token|worker\.token|\.credentials\.json', c):
        deny('reading .env or tokens is not allowed')
    # Importing a key from a config file is the admin's own command (Q29), for every role.
    if 'import-key' in words and any(w == 'integrations' or w.endswith('/afs') or w == 'afs' for w in words) or 'integrations import-key' in re.sub(r'\s+', ' ', low):
        deny('importing keys is the admin\'s own command (afs integrations import-key); ask for a key with afs integrations ask-key')
    if r == 'runner':
        # A quoted folder name may hold & ; | < > ("Family & friends"); outside quotes they chain or redirect. Command
        # and process substitution and parameter expansion are refused everywhere, quoted or not.
        if EXPANSIONS.search(c):
            deny('the background agent runs one plain afs command at a time: no $( ), ` `, ${ } or <( ) anywhere')
        words, ops, ok = shell_words(c)
        if not ok:
            deny('the background agent runs one plain afs command at a time: an unterminated quote or escape')
        if ops:
            deny('the background agent runs one plain afs command at a time (no ; && || | & or redirection outside quotes, no second line)')
        if not words or words[0] not in ('afs', 'afs-apply') and not words[0].endswith('/afs') and not words[0].endswith('/afs-apply'):
            deny('the background agent may only run afs and afs-apply')
        if words[0].endswith('afs-apply') and '--dry-run' not in words and (len(words) < 2 or words[1] != 'status'):
            deny('the background agent never applies plans (afs-apply status or --dry-run only)')
        if any(w in NETWORK for w in words):
            deny('no network tools for the background agent')
        allow, deny_pats = runner_commands()
        if allow is None:
            deny('the list of the background agent\'s commands (manifests/runner-commands.json) can not be read')
        plain = [os.path.basename(words[0])] + words[1:]
        if any(pattern_hit(p, plain) for p in deny_pats):
            deny(f'{" ".join(plain[:3])} is the admin\'s own command, never the background agent\'s')
        dry = plain[0] == 'afs-apply' and '--dry-run' in plain
        if not dry and not any(pattern_hit(p, plain) for p in allow):
            deny(f'the background agent may not run {" ".join(plain[:3])} (manifests/runner-commands.json lists its commands)')
        return
    # Interactive: a volume path with a mutating verb or a redirection is a write to the user's files.
    if vols and any(under_volume(w, vols) for w in words):
        verbs = {os.path.basename(w) for w in words}
        if verbs & MUTATING or re.search(r'(^|[^<>&0-9])>{1,2}', c) or re.search(r'\bfind\b.*\s-(delete|exec|execdir|ok)\b', c) or re.search(r'\bsed\b[^|;]*\s-i', c):
            deny('changes to files on a volume go through a plan (afs propose), applied by afs-apply after the user approves it')


def first_path(inp):
    for k in PATH_KEYS:
        v = inp.get(k)
        if isinstance(v, str) and v:
            return v
    return None


def command_of(inp):
    c = inp.get('command', inp.get('cmd'))
    if isinstance(c, list):
        # An argv (Codex's shell tool): `bash -lc "<script>"` is the script; anything else is joined.
        if len(c) >= 3 and os.path.basename(str(c[0])) in ('bash', 'sh', 'zsh') and c[1] in ('-c', '-lc', '-cl'):
            return str(c[2])
        return ' '.join(shlex.quote(str(x)) for x in c)
    return c if isinstance(c, str) else ''


def main(argv=None):
    global ROLE_ARG
    argv = list(sys.argv[1:] if argv is None else argv)
    if '--role' in argv and argv.index('--role') + 1 < len(argv):
        ROLE_ARG = 'runner' if argv[argv.index('--role') + 1] == 'runner' else 'interactive'
    try:
        ev = json.load(sys.stdin)
    except ValueError:
        return 0
    tool = ev.get('tool_name') or ev.get('tool') or ''
    inp = ev.get('tool_input') or ev.get('args') or {}
    if not isinstance(inp, dict):
        inp = {}
    r = role()
    rules = protected_rules()
    level = consent()
    kind = kind_of(tool)
    if kind == 'read':
        fps = [first_path(inp)] + [p for p in (inp.get('paths') or inp.get('include') or []) if isinstance(p, str)]
        for i, fp in enumerate(fps):
            if not fp or i > 0 and not ('/' in fp or fp.startswith('.')):
                continue
            if is_protected(fp, rules):
                deny(f"{fp} is protected: its content is never read")
            if level in ('samples', 'deep') and not in_view(fp):
                deny(f'under {level} consent an agent reads only the derivatives in its agent-view folder ({agent_view() or "unset"}), never originals')
            if level == 'local_only' and under_volume(fp, volumes()):
                deny(f'{fp}: this organization is Local only; an agent sees nothing of its content')
            # Names (every place's default, chat included: DECISIONS 9): no content at all for the background agent. What
            # the owner allows in a conversation comes through afs read --thread and afs chat sheet, into the agent-view.
            if level == 'names' and r == 'runner' and under_volume(fp, volumes()) and not in_view(fp):
                deny(f'{fp}: at Names an agent reads no content (names and metadata only). Ask the owner first: afs chat consent request '
                     f'{os.environ.get("AFS_THREAD") or "<thread>"} --items <item> --reason "…"')
    elif kind == 'search':
        for k in ('path', 'dir_path', 'directory', 'glob', 'pattern', 'include'):
            v = inp.get(k)
            if isinstance(v, str) and ('/' in v or v.startswith('.')) and is_protected(v, rules):
                deny(f'{v} is protected')
        if level in ('samples', 'deep', 'local_only'):
            target = inp.get('path') or inp.get('dir_path') or inp.get('directory') or inp.get('glob') or ''
            if not target or under_volume(target, volumes()) or (level != 'local_only' and not in_view(target)):
                deny(f'under {level} consent an agent searches only its agent-view folder, never a volume')
        elif level == 'names' and r == 'runner' and tool in ('Grep', 'grep', 'grep_search', 'search_file_content'):
            # Grep reads what files say: content. Glob and listings are names, allowed at Names.
            target = inp.get('path') or inp.get('dir_path') or inp.get('directory') or ''
            if not target or under_volume(target, volumes()):
                deny('at Names an agent reads no content: searching inside files on a volume is refused (names and metadata only)')
    elif kind == 'write':
        p = first_path(inp)
        if r == 'runner':
            deny('the background agent never edits files; it proposes plans')
        if p and os.path.basename(p) in ('.env', '.env.local'):
            deny('.env is the admin\'s; it is never edited by an agent')
        if under_volume(p, volumes()):
            deny(f'{p} is on a volume: changes go through a plan (afs propose) the user approves')
    elif kind == 'shell':
        cmd = command_of(inp)
        if level == 'local_only' and CONTENT_CMDS.search(cmd) and re.search(r'(^|/|\s)afs(\s|$)', cmd):
            deny('this organization is Local only: no contact sheets or snippets for an agent')
        check_bash(cmd, r, volumes() if r == 'interactive' else [], rules)
    elif kind is None and r == 'runner':
        deny(f'the background agent may not use {tool or "this tool"} (only the afs commands and the read tools)')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001 - the background agent fails closed: a guard that breaks denies
        if role() == 'runner' or '--role' in sys.argv and 'runner' in sys.argv:
            deny(f'the guard could not check this call ({type(e).__name__}), so it is refused')
        raise
