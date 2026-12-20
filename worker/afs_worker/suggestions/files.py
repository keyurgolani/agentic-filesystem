"""The Files organizer's cards as generators, in the order their cross-card rules need (research section B):
duplicate files and folders first (the highest matching folder only), archives, wrappers, versions, loose
files, the optional suggested structure, then junk and empty folders (a folder another card fills is not
empty), and developer artefacts with the junk."""
import os

from . import SuggestionGenerator, register


def F():
    from .. import files_org
    return files_org


@register
class Duplicates(SuggestionGenerator):
    """Exact duplicate files, duplicate folders (Merkle) and contained numbered copies (`X (n)` inside `X`)."""
    id, order = 'duplicates', 10

    def generate(self, tree, units, rules, ctx):
        f = F()
        ctx.groups, ctx.unhashed = f.exact_groups([x for x in tree.files if not f.is_junk_name(x['name'])], ctx.budget, progress=ctx.hash_progress)
        fcards, ctx.reported = f.folder_cards(tree, ctx.groups, ctx.budget, ctx.stamp, ctx.tag, ctx.choices.get('contained', 'rename'), ctx.prefer)
        ctx.contained = {i['folder'] for c in fcards if c['type'] == 'contained' for i in c['items']}
        # Files inside a duplicate folder's extra copy or a contained numbered copy are that card's business.
        gone = ctx.contained | {x for c in fcards if c['type'] == 'dupfolders' for i in c['items'] for x in i['extras']}
        ctx.groups = [kept for kept in ([x for x in g if not any(f.paths.is_within(x['path'], y) for y in gone)] for g in ctx.groups) if len(kept) > 1]
        dup = f.duplicates_card(ctx.groups, ctx.stamp, ctx.tag, ctx.prefer)
        return ([dup] if dup else []) + fcards


@register
class Archives(SuggestionGenerator):
    """An archive next to the folder it was extracted into (central directory: name, size, CRC-32)."""
    id, order = 'archive', 20

    def generate(self, tree, units, rules, ctx):
        cards = F().archive_cards(tree, ctx.stamp, ctx.tag, ctx.choices.get('archive', 'folder'))
        ctx.skip |= set(ctx.reported) | ctx.contained | {i['folder'] for c in cards for i in c['items']} | ctx.excluded['wrappers']
        return cards


@register
class Wrappers(SuggestionGenerator):
    id, order = 'wrappers', 30

    def generate(self, tree, units, rules, ctx):
        return [F().wrappers_card(tree, ctx.choices.get('wrappers', 'rename'), ctx.stamp, ctx.tag, ctx.budget, ctx.skip)]


@register
class Versions(SuggestionGenerator):
    id, order = 'versions', 40

    def generate(self, tree, units, rules, ctx):
        vc = F().versions_card(tree, ctx.choices.get('versions', 'newest'), {x['path'] for g in ctx.groups for x in g} | ctx.excluded['versions'], ctx.ask)
        if vc:
            ctx.filled |= {os.path.dirname(o['dst']) for o in vc['ops'] if o.get('dst')}
        ctx.versions = vc
        return []   # listed after junk (order kept from phase 2)


@register
class Loose(SuggestionGenerator):
    id, order = 'loose', 50

    def generate(self, tree, units, rules, ctx):
        lc = F().loose_card(tree, ctx.choices.get('loose', 'type'), ctx.patterns) if ctx.choices.get('loose') != 'leave' else None
        if lc:
            ctx.filled |= {os.path.dirname(o['dst']) for o in lc['ops'] if o.get('dst')}
        ctx.loose = lc
        return []


@register
class Related(SuggestionGenerator):
    """Two folders that look like one project (F7): asked first; a "same" answer becomes this card."""
    id, order = 'related', 55

    def generate(self, tree, units, rules, ctx):
        from .. import structure
        return [structure.related_card(tree, rules, ctx)]


@register
class Structure(SuggestionGenerator):
    """Suggested structure (off by default; needs document embeddings): clusters of loose files, each named
    by a question (F9) before it becomes a folder."""
    id, order, requires = 'structure', 60, ('embed.text.doc',)

    def generate(self, tree, units, rules, ctx):
        if not ctx.options.get('structure'):
            return []
        from .. import structure
        return [structure.structure_card(tree, rules, ctx)]


@register
class Junk(SuggestionGenerator):
    id, order = 'junk', 70

    def generate(self, tree, units, rules, ctx):
        out = F().junk_cards(tree, ctx.stamp, ctx.tag, ctx.filled)
        return out + [c for c in (getattr(ctx, 'versions', None), getattr(ctx, 'loose', None)) if c]
