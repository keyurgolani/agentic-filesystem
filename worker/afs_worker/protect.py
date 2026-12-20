"""Content protection from manifests/protected-paths.json, the one rule set the server, the worker and
the agent guard hook share. Names may be listed; content is never read for a preview, a summary, an
embedding, a question snippet, a model or an integration (extractors, uploads).

The manifest is required: without it the worker refuses to start rather than run unprotected.
"""
import fnmatch
import json
import os
import re

_HERE = os.path.dirname(os.path.abspath(__file__))


def manifest_path():
    cands = [os.environ.get('AFS_MANIFESTS_DIR') or '', os.path.join(_HERE, '..', '..', 'manifests'), '/app/manifests']
    for d in cands:
        if d and os.path.exists(os.path.join(d, 'protected-paths.json')):
            return os.path.join(d, 'protected-paths.json')
    raise RuntimeError('manifests/protected-paths.json is missing: content protection cannot run')


class Rules:
    def __init__(self, m):
        self.version = m.get('version')
        self.prefixes = [p.rstrip('/') for p in m.get('prefixes') or []]
        self.home_dot = bool(m.get('home_dot_folders', True))
        self.home_allow = re.compile(m.get('home_dot_allow') or r'(?!x)x')
        self.dir_names = {d.lower() for d in m.get('dir_names') or []}
        self.dir_words = re.compile(m['dir_words'], re.I) if m.get('dir_words') else None
        self.name_globs = [g.lower() for g in m.get('name_globs') or []]
        self.name_regex = [re.compile(r, re.I) for r in m.get('name_regex') or []]
        self.name_words = re.compile(m['name_words'], re.I) if m.get('name_words') else None
        self.exempt = {e.lower() for e in m.get('word_exempt_ext') or []}
        self.path_globs = [g.lower() for g in m.get('path_globs') or []]
        self.agent_allow = [g.lower() for g in m.get('agent_name_allow') or []]

    def protected(self, p, homes=(), extra_prefixes=(), agent=False):
        """True when the content of host path `p` must never be read."""
        if not p:
            return False
        p = p.rstrip('/') or '/'
        low = p.lower()
        segs = [s for s in p.split('/') if s]
        base = segs[-1] if segs else ''
        lbase = base.lower()
        if agent and any(fnmatch.fnmatchcase(lbase, g) for g in self.agent_allow):
            return False
        for pre in list(self.prefixes) + [x.rstrip('/') for x in extra_prefixes if x and x.strip()]:
            if pre and (p == pre or p.startswith(pre + '/')):
                return True
        if self.home_dot:
            for h in list(homes) + ([] if agent and not homes else ['/root']):
                h = h.rstrip('/')
                if h and p.startswith(h + '/'):
                    rest = p[len(h) + 1:].split('/')[1:]   # below the user's own folder
                    if any(s.startswith('.') for s in rest) and not self.home_allow.search(p):
                        return True
        for s in segs[:-1]:
            if s.lower() in self.dir_names or (self.dir_words and self.dir_words.search(s)):
                return True
        if lbase in self.dir_names:
            return True
        if any(fnmatch.fnmatchcase(lbase, g) for g in self.name_globs):
            return True
        if any(rx.search(base) for rx in self.name_regex):
            return True
        if any(fnmatch.fnmatchcase(low, g) for g in self.path_globs):
            return True
        i = lbase.rfind('.')
        if i > 0 and lbase[i + 1:] in self.exempt:
            return False
        return bool(self.name_words and self.name_words.search(base))


_rules = None


def rules():
    global _rules
    if _rules is None:
        with open(manifest_path(), encoding='utf-8') as f:
            _rules = Rules(json.load(f))
    return _rules
