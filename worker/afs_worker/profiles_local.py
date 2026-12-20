"""The library's people and entities as the worker knows them (Claude-first wave 3, WP-C7): the server pushes them
(PUT /agent/library) whenever the profile or the owner's corrections change, so the composer maps raw mentions to the
profile's names ("JPMORGAN CHASE BANK, N.A." -> Chase) and names a folder after a person only once the owner confirmed
them. Names-level facts only, kept in photos.db meta."""
from . import db

KEY = 'library.profile'


def put(library):
    """library: {'people': [{label, aliases?, confirm}], 'entities': [{name, aliases, removed?}]} (the server's view)."""
    people = [{'label': str(p.get('label') or '')[:80], 'aliases': [str(a)[:80] for a in (p.get('aliases') or [])][:10],
               'confirm': bool(p.get('confirm', True)), 'removed': bool(p.get('removed'))} for p in (library.get('people') or [])][:200]
    ents = [{'name': str(e.get('name') or '')[:80], 'aliases': [str(a)[:120] for a in (e.get('aliases') or [])][:20], 'removed': bool(e.get('removed'))}
            for e in (library.get('entities') or [])][:1000]
    db.set_meta(KEY, {'people': people, 'entities': ents, 'at': db.now_ms()})
    return {'people': len(people), 'entities': len(ents)}


def get():
    try:
        return db.get_meta(KEY) or {}
    except Exception:
        return {}


def for_folder(folder=None):
    """The profile the composer uses (one library: the same for every folder)."""
    return get()
