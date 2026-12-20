#!/bin/sh
# Private-data scan: fails when files (or a commit message) contain data that belongs to one
# installation rather than the product. Runs as the pre-commit and commit-msg hooks and in
# `scripts/dev.sh check`.
#
#   scripts/check-private.sh            every tracked file (working tree)
#   scripts/check-private.sh --staged   the staged version of every staged file (pre-commit)
#   scripts/check-private.sh --message F  a commit message file (commit-msg)
#   scripts/check-private.sh FILE...    these files
#
# Rules: private-range IPv4 addresses (127.0.0.1 and documentation ranges are fine), NAS and
# second-disk mount paths, home folders other than the example users, the site's network name,
# API keys, private keys and JWT-shaped strings, URLs to hosts outside scripts/allowed-hosts.txt,
# files over 5 MB, and every word in the untracked .private-words file (names, handles, domains,
# container names; one per line, case-insensitive). The patterns below are written so that they
# do not match themselves.
set -eu
cd "$(git rev-parse --show-toplevel)"
exec python3 - "$@" <<'PY'
import os, re, subprocess, sys

ROOT = os.getcwd()
MAX_BYTES = 5 * 1024 * 1024
EXAMPLE_USERS = {'me', 'alice', 'bob', 'user', 'you', 'example', 'admin', 'node', 'runner'}
RULES = [
    ('private IPv4 address', re.compile(r'(?<![\d.])(10\.\d{1,3}|192\.' r'168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![\d.])')),
    ('site mount path', re.compile(r'/mnt/' r'(nas|disk1)\b')),
    ('site network name', re.compile(r'home' r'lab', re.I)),
    ('Anthropic API key', re.compile(r'sk-' r'ant-')),
    ('private key', re.compile(r'-----' r'BEGIN [A-Z ]*PRIVATE KEY')),
    ('JWT-shaped token', re.compile(r'\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}')),
]
HOME_RE = re.compile(r'/home/([a-z][a-z0-9_.-]*)')
URL_RE = re.compile(r'https?://([A-Za-z0-9.-]+)')


def allowed_hosts():
    p = os.path.join(ROOT, 'scripts', 'allowed-hosts.txt')
    out = set()
    try:
        for line in open(p, encoding='utf-8'):
            line = line.split('#', 1)[0].strip().lower()
            if line:
                out.add(line)
    except OSError:
        pass
    return out


def private_words():
    p = os.path.join(ROOT, '.private-words')
    try:
        return [w.strip().lower() for w in open(p, encoding='utf-8') if w.strip() and not w.startswith('#')]
    except OSError:
        return []


HOSTS = allowed_hosts()
WORDS = private_words()


REQ_PIN = re.compile(r'^[A-Za-z0-9_.\[\],-]+==[0-9][0-9A-Za-z.+!-]*(\s+\\)?$')


def host_ok(h):
    h = h.lower().rstrip('.')
    if h in ('localhost', '127.0.0.1') or h.endswith('.localhost'):
        return True
    if re.match(r'^(.+\.)?example(\.[a-z]+)+$', h) or h.endswith('.example') or h.endswith('.invalid') or h.endswith('.test'):
        return True
    if re.match(r'^[\d.]+$', h):
        return True   # bare IPs are judged by the IP rule
    if '.' not in h:
        return True   # container names and placeholders like http://worker:8090
    return any(h == a or h.endswith('.' + a) for a in HOSTS)


def scan_text(name, text):
    bad = []
    for no, line in enumerate(text.splitlines(), 1):
        for label, rx in RULES:
            # A version pin in a requirements file (name==1x.y.z.w) is not an address.
            if label == 'private IPv4 address' and REQ_PIN.match(line):
                continue
            if rx.search(line):
                bad.append((name, no, label))
        for m in HOME_RE.finditer(line):
            if m.group(1) not in EXAMPLE_USERS:
                bad.append((name, no, 'home folder of a real user'))
        for m in URL_RE.finditer(line):
            if not host_ok(m.group(1)):
                bad.append((name, no, f'URL host not in scripts/allowed-hosts.txt: {m.group(1)}'))
        low = line.lower()
        for w in WORDS:
            if w in low:
                bad.append((name, no, 'a word from .private-words'))
    return bad


def git(*args):
    return subprocess.run(['git', *args], capture_output=True, check=True).stdout


def main(argv):
    findings = []
    if argv[:1] == ['--message']:
        findings += scan_text('commit message', open(argv[1], encoding='utf-8').read())
    else:
        if argv[:1] == ['--staged']:
            names = [n for n in git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z').decode().split('\0') if n]
            read = lambda n: git('show', ':' + n)  # noqa: E731
        elif argv:
            names, read = argv, (lambda n: open(n, 'rb').read())
        else:
            names = [n for n in git('ls-files', '-z').decode().split('\0') if n]
            read = lambda n: open(n, 'rb').read() if os.path.exists(n) else b''  # noqa: E731
        for n in names:
            data = read(n)
            if len(data) > MAX_BYTES:
                findings.append((n, 0, f'file over 5 MB ({len(data)} bytes)'))
                continue
            if b'\0' in data[:8192]:
                continue   # binary: only the size rule
            findings += scan_text(n, data.decode('utf-8', 'replace'))
            findings += [(n, 0, 'a word from .private-words (file name)')] if any(w in n.lower() for w in WORDS) else []
    for f, no, label in findings:
        print(f'check-private: {f}:{no}: {label}', file=sys.stderr)
    if findings:
        print(f'check-private: {len(findings)} finding(s); nothing private may be committed', file=sys.stderr)
        return 1
    if not WORDS:
        print('check-private: note: no .private-words file, so names and domains were not checked', file=sys.stderr)
    return 0


sys.exit(main(sys.argv[1:]))
PY
