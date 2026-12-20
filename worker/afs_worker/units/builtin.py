"""The built-in unit detectors. Each looks only at a folder's child names (nothing is opened), so they are
safe on hostile trees and cheap on network shares. Order: app-owned, then protected, then atomic."""
import fnmatch
import os
import re

from . import UnitDetector, register

AUDIO = set('mp3 flac aac m4a wav ogg opus wma aiff alac ape'.split())
PACKAGE_SUFFIXES = ('.app', '.framework', '.fcpbundle', '.logicx', '.rtfd', '.xcodeproj', '.xcworkspace', '.sparsebundle', '.bundle',
                    '.plugin', '.lrdata', '.lrlibrary', '.imovielibrary', '.band', '.musiclibrary', '.tvlibrary', '.pages', '.numbers',
                    '.key', '.scriv', '.backupbundle')
APP_LIBRARY_SUFFIXES = ('.photoslibrary', '.photolibrary', '.aplibrary', '.migratedphotolibrary')
PROJECT_MARKERS = {'package.json', 'pyproject.toml', 'setup.py', 'cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
                   'gemfile', 'composer.json', 'pubspec.yaml', 'mix.exs', 'deno.json', 'cmakelists.txt'}


def _ext(n):
    i = n.rfind('.')
    return n[i + 1:].lower() if i > 0 else ''


# ------------------------------------------------------------------ app-owned

@register
class AppLibrary(UnitDetector):
    """macOS Photos and Aperture libraries: never read inside, never touched."""
    id, policy, priority = 'photos-library', 'app-owned', 1

    def match(self, path, names, dirs):
        if os.path.basename(path).lower().endswith(APP_LIBRARY_SUFFIXES):
            return self.unit(path, 'a Photos library (managed by the Photos app)')


@register
class NextcloudData(UnitDetector):
    """Nextcloud's data folder: its files are tracked in Nextcloud's database, so moves outside it break it."""
    id, policy, priority = 'nextcloud-data', 'app-owned', 2

    def match(self, path, names, dirs):
        if '.ocdata' in names[1]:
            return self.unit(path, 'Nextcloud data (managed by Nextcloud)', ['.ocdata'])


@register
class FrigateMedia(UnitDetector):
    id, policy, priority = 'frigate', 'app-owned', 3

    def match(self, path, names, dirs):
        d = dirs[1]
        if 'recordings' in d and 'clips' in d and ('exports' in d or 'frigate.db' in names[1] or 'snapshots' in d):
            return self.unit(path, 'Frigate recordings (managed by Frigate)', ['recordings/', 'clips/'])


@register
class ImmichLibrary(UnitDetector):
    id, policy, priority = 'immich-library', 'app-owned', 4

    def match(self, path, names, dirs):
        d = dirs[1]
        if ('upload' in d or 'library' in d) and 'thumbs' in d and ('encoded-video' in d or 'profile' in d) or '.immich' in names[1] and 'upload' in d:
            return self.unit(path, 'an Immich library (managed by Immich)', ['upload/', 'thumbs/'])


@register
class PaperlessMedia(UnitDetector):
    id, policy, priority = 'paperless-media', 'app-owned', 5

    def match(self, path, names, dirs):
        if 'documents' in dirs[1] and os.path.basename(path).lower() in ('media', 'paperless') and \
                any(n.lower() in ('media.lock', '.index_version') for n in names[0]):
            return self.unit(path, 'Paperless documents (managed by Paperless-ngx)', ['documents/'])


# ------------------------------------------------------------------ protected: backups and databases

@register
class ResticRepo(UnitDetector):
    id, policy, priority = 'restic', 'protected', 10

    def match(self, path, names, dirs):
        if 'config' in names[1] and {'data', 'index', 'keys', 'snapshots'} <= dirs[1]:
            return self.unit(path, 'a restic backup repository', ['config', 'data/', 'keys/'])


@register
class BorgRepo(UnitDetector):
    id, policy, priority = 'borg', 'protected', 11

    def match(self, path, names, dirs):
        if 'config' in names[1] and 'readme' in names[1] and 'data' in dirs[1] and any(n.startswith(('index.', 'hints.')) for n in names[1]):
            return self.unit(path, 'a Borg backup repository', ['README', 'config', 'data/'])


@register
class KopiaRepo(UnitDetector):
    id, policy, priority = 'kopia', 'protected', 12

    def match(self, path, names, dirs):
        if 'kopia.repository.f' in names[1] or 'kopia.repository' in names[1]:
            return self.unit(path, 'a Kopia backup repository', ['kopia.repository.f'])


@register
class DuplicatiRepo(UnitDetector):
    id, policy, priority = 'duplicati', 'protected', 13

    def match(self, path, names, dirs):
        if any(fnmatch.fnmatch(n, 'duplicati-*.dlist.zip*') for n in names[1]):
            return self.unit(path, 'a Duplicati backup', ['duplicati-*.dlist.zip'])


@register
class TimeMachine(UnitDetector):
    id, policy, priority = 'time-machine', 'protected', 14

    def match(self, path, names, dirs):
        if 'backups.backupdb' in dirs[1] or os.path.basename(path).lower() == 'backups.backupdb':
            return self.unit(path, 'a Time Machine backup', ['Backups.backupdb'])


@register
class HyperBackup(UnitDetector):
    id, policy, priority = 'hyper-backup', 'protected', 15

    def match(self, path, names, dirs):
        if os.path.basename(path).lower().endswith('.hbk'):
            return self.unit(path, 'a Synology Hyper Backup task', ['*.hbk'])


@register
class Postgres(UnitDetector):
    id, policy, priority = 'postgres', 'protected', 20

    def match(self, path, names, dirs):
        if 'pg_version' in names[1] and ('base' in dirs[1] or 'global' in dirs[1] or 'pg_wal' in dirs[1]):
            return self.unit(path, 'a PostgreSQL data folder', ['PG_VERSION'])


@register
class MySQL(UnitDetector):
    id, policy, priority = 'mysql', 'protected', 21

    def match(self, path, names, dirs):
        if 'ibdata1' in names[1] or ('mysql' in dirs[1] and any(n.endswith('.ibd') or n.startswith('ib_logfile') for n in names[1])):
            return self.unit(path, 'a MySQL or MariaDB data folder', ['ibdata1'])


@register
class MongoDB(UnitDetector):
    id, policy, priority = 'mongodb', 'protected', 22

    def match(self, path, names, dirs):
        if 'wiredtiger' in names[1] and ('wiredtiger.wt' in names[1] or any(n.endswith('.wt') for n in names[1])):
            return self.unit(path, 'a MongoDB data folder', ['WiredTiger'])


@register
class Redis(UnitDetector):
    id, policy, priority = 'redis', 'protected', 23

    def match(self, path, names, dirs):
        if 'dump.rdb' in names[1] or 'appendonly.aof' in names[1] or 'appendonlydir' in dirs[1]:
            return self.unit(path, 'a Redis data folder', ['dump.rdb'])


@register
class LiveSQLite(UnitDetector):
    """An SQLite database with its write-ahead log next to it: an app is using it right now."""
    id, policy, priority = 'sqlite-live', 'protected', 24

    def match(self, path, names, dirs):
        low = names[1]
        for n in low:
            if n.endswith(('-wal', '-shm')) and n[:-4] in low and _ext(n[:-4]) in ('db', 'sqlite', 'sqlite3', ''):
                return self.unit(path, 'an app folder with a database in use', [n[:-4], n])


@register
class ComposeStack(UnitDetector):
    id, policy, priority = 'compose-stack', 'protected', 25

    def match(self, path, names, dirs):
        low = names[1]
        if low & {'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'} and (dirs[1] & {'data', 'config', 'db', 'appdata'} or '.env' in low):
            return self.unit(path, 'a Docker Compose stack with its data', ['docker-compose.yml', 'data/'])


# ------------------------------------------------------------------ atomic

@register
class Package(UnitDetector):
    id, policy, priority = 'package', 'atomic', 30

    def match(self, path, names, dirs):
        if os.path.basename(path).lower().endswith(PACKAGE_SUFFIXES):
            return self.unit(path, 'package', type_='package')


@register
class ObsidianVault(UnitDetector):
    id, policy, priority = 'obsidian', 'atomic', 31

    def match(self, path, names, dirs):
        if '.obsidian' in dirs[1]:
            return self.unit(path, 'an Obsidian vault', ['.obsidian/'])


@register
class LogseqGraph(UnitDetector):
    id, policy, priority = 'logseq', 'atomic', 32

    def match(self, path, names, dirs):
        if 'logseq' in dirs[1] and ('pages' in dirs[1] or 'journals' in dirs[1]):
            return self.unit(path, 'a Logseq graph', ['logseq/', 'pages/'])


@register
class JoplinTarget(UnitDetector):
    id, policy, priority = 'joplin', 'atomic', 33

    def match(self, path, names, dirs):
        if '.resource' in dirs[1] and 'info.json' in names[1] and 'locks' in dirs[1]:
            return self.unit(path, 'a Joplin sync target', ['.resource/', 'info.json'])


@register
class ZoteroData(UnitDetector):
    id, policy, priority = 'zotero', 'atomic', 34

    def match(self, path, names, dirs):
        if 'zotero.sqlite' in names[1] and 'storage' in dirs[1]:
            return self.unit(path, 'a Zotero data folder', ['zotero.sqlite', 'storage/'])


@register
class Git(UnitDetector):
    id, policy, priority = 'git', 'atomic', 40

    def match(self, path, names, dirs):
        if '.git' in names[1]:   # a .git folder, or a .git file (worktree / submodule: "gitdir: …")
            return self.unit(path, 'git repo', ['.git'], type_='git repo')
        if 'head' in names[1] and 'objects' in dirs[1] and 'refs' in dirs[1]:
            return self.unit(path, 'bare git repo', ['HEAD', 'objects/', 'refs/'], type_='bare git repo')


@register
class Lightroom(UnitDetector):
    id, policy, priority = 'lightroom', 'atomic', 41

    def match(self, path, names, dirs):
        if any(n.endswith('.lrcat') for n in names[1]):
            return self.unit(path, 'Lightroom catalog', ['*.lrcat'], type_='Lightroom catalog')


@register
class Calibre(UnitDetector):
    id, policy, priority = 'calibre', 'atomic', 42

    def match(self, path, names, dirs):
        if 'metadata.db' in names[1] and dirs[0]:
            return self.unit(path, 'Calibre library', ['metadata.db'], type_='Calibre library')


@register
class Project(UnitDetector):
    id, policy, priority = 'project', 'atomic', 43

    def match(self, path, names, dirs):
        if PROJECT_MARKERS & names[1] or any(n.endswith(('.sln', '.csproj')) for n in names[1]):
            return self.unit(path, 'project', sorted(PROJECT_MARKERS & names[1])[:3], type_='project')


@register
class TVSeason(UnitDetector):
    id, policy, priority = 'tv-season', 'atomic', 44

    def match(self, path, names, dirs):
        if re.match(r'^(season|series) ?\d{1,3}$|^specials$', os.path.basename(path).lower()):
            return self.unit(path, 'TV season', type_='TV season')


@register
class Album(UnitDetector):
    """A leaf folder of tracks (beets' rule); CD1/Disc 1 folders join their parent."""
    id, policy, priority = 'album', 'atomic', 45

    def match(self, path, names, dirs):
        tracks = sum(1 for n in names[0] if _ext(n) in AUDIO)
        discs = dirs[0] and all(re.match(r'^(cd|disc|disk) ?\d+$', x, re.I) for x in dirs[0])
        if (tracks >= 3 and (not dirs[0] or discs)) or (not tracks and discs):
            return self.unit(path, 'album', type_='album')


# ------------------------------------------------------------------ sync markers (facts, not units)

SYNC_MARKERS = [
    ('.stfolder', 'Syncthing'), ('.sync', 'Resilio Sync'), ('.dropbox', 'Dropbox'), ('.dropbox.cache', 'Dropbox'),
    ('.synologyworkingdirectory', 'Synology Drive'),
]


def sync_marker(names_low, dirs_low):
    """Which sync client keeps this folder in sync (its marker), or None."""
    for m, who in SYNC_MARKERS:
        if m in names_low or m in dirs_low:
            return who
    if any(re.match(r'^\._?sync_[0-9a-f]+\.db$', n) for n in names_low):
        return 'Nextcloud desktop'
    return None
