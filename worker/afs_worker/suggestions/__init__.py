"""Suggestion generators (ARCHITECTURE §7.7): each one turns a scanned tree, its units and the learned rules
into suggestion cards (mini-plans). The Files organizer runs the registered generators in order over one
shared context, so a later card can leave alone what an earlier one already handles (files inside a
duplicate folder belong to that card; a folder another card fills is not "empty").

Card = {id: stable signature of members, type, title, effect, why, bytes, count, ops[], choices?, items,
        keep_groups (keeper invariants), rules (the rules it cites), ...}. Ops target unit roots only; rules
shape cards and never accept one; dismissals are negative rules (questions.py, kind dismiss).

Adding one: a class with `id`, `order`, `requires` (capabilities; missing ones skip it) and
generate(tree, units, rules, ctx) -> [card], decorated with @register.
"""

GENERATORS = []


class GenContext:
    """What generators share in one run: stamp and tag (recycle folder names), the hash budget, the owner's
    choices (from cards and rules), preferences, and the paths earlier cards took."""

    def __init__(self, **kw):
        self.ask = []          # question requests (F6 versions, trimmed zips, F7 pairs, F9 clusters)
        self.groups = []       # exact duplicate groups
        self.unhashed = 0
        self.reported = set()  # duplicate folders reported (highest only)
        self.contained = set()
        self.skip = set()
        self.filled = set()
        self.cards = []
        self.options = {}
        self.hash_progress = None   # (done, total, bytes) while duplicates are compared
        self.__dict__.update(kw)


class SuggestionGenerator:
    id = 'base'
    order = 100
    requires = ()

    def available(self):
        if not self.requires:
            return True
        try:
            from .. import providers
            return all(providers.REGISTRY.resolve(c) for c in self.requires)
        except Exception:
            return False

    def generate(self, tree, units, rules, ctx):
        raise NotImplementedError


def register(cls):
    GENERATORS.append(cls())
    GENERATORS.sort(key=lambda g: (g.order, g.id))
    return cls


def run(tree, units, rules, ctx, only=None, on_step=None):
    """Every generator in order (or `only` ids); each appends to ctx.cards. Returns ctx.cards.
    on_step(generator id) is called before each one (the run's progress)."""
    for g in GENERATORS:
        if only and g.id not in only:
            continue
        if not g.available():
            continue
        if on_step:
            on_step(g.id)
        ctx.cards += [c for c in (g.generate(tree, units, rules, ctx) or []) if c]
    return ctx.cards


def generators():
    return [{'id': g.id, 'order': g.order, 'requires': list(g.requires), 'available': g.available()} for g in GENERATORS]


from . import files  # noqa: E402,F401  (registers the Files organizer's generators)
