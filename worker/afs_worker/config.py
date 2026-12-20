"""Settings: schemas/config.v1.json through afs_apply.settings (defaults < environment < UI).

The module attributes below are what the rest of the worker reads (config.X at call time), so UI
values that the web app reports (apply_ui) take effect without a restart.
"""
import os
import sys

try:
    from afs_apply import settings as _settings
except ImportError:  # running from the repo: the applier package sits next to the worker
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), 'applier'))
    from afs_apply import settings as _settings


def _env(key, default):
    v = os.environ.get(key)
    return default if v is None or v.strip() == '' else v.strip()


def _int(key, default):
    try:
        return int(_env(key, str(default)))
    except ValueError:
        return default


def _float(key, default):
    try:
        return float(_env(key, str(default)))
    except ValueError:
        return default


def _list(key, default):
    return [s.strip() for s in _env(key, default).split(',') if s.strip()]


_V = _settings.values()
_paths = lambda xs: [str(x).rstrip('/') or '/' for x in xs]  # noqa: E731

DATA_DIR = _env('DATA_DIR', '/data')
PHOTOS_DIR = os.path.join(DATA_DIR, 'photos')
THUMBS_DIR = os.path.join(PHOTOS_DIR, 'thumbs')
PREVIEWS_DIR = os.path.join(PHOTOS_DIR, 'previews')
PLANS_DIR = os.path.join(DATA_DIR, 'plans')
# The worker token: written into <data>/worker.token by the init service (a copy of the server's
# secrets/worker.token); in a pre-split shared data folder, the server's secrets/worker.token.
TOKEN_FILE = next((p for p in (os.path.join(DATA_DIR, 'worker.token'), os.path.join(DATA_DIR, 'secrets', 'worker.token'))
                   if os.path.exists(p)), os.path.join(DATA_DIR, 'worker.token'))
WEB_URL = _env('WEB_URL', 'http://afs-web:8080').rstrip('/')

# The configured volumes (AFS_VOLUMES, formerly NAS_ROOTS). No default: nothing is browsable until configured.
SHARES = _paths(_V['volumes.folders'])
# The places the app may read: the shares, or the volumes chosen in Settings (<data>/volumes.json,
# written by the web app). The list object is updated in place, so every module sees changes.
NAS_ROOTS = list(SHARES)
# Where plans may change things (AFS_WRITABLE_VOLUMES; formerly the shares plus AFS_WRITE_ROOTS).
WRITE_ROOTS = _paths(_V['volumes.writable'])
RECYCLE = _V['volumes.recycle']
HOME_ROOTS = _paths(_V['volumes.home_prefixes'])
PROTECTED = _paths(_V['volumes.protected'])
VOLUMES_FILE = os.path.join(DATA_DIR, 'volumes.json')


def set_roots(roots):
    """Take the places the web app shows. Returns True when they changed."""
    roots = [str(r).rstrip('/') for r in roots or [] if str(r).startswith('/')]
    if roots and roots != NAS_ROOTS:
        NAS_ROOTS[:] = roots
        return True
    return False


def reload_roots(fetch=None):
    """Follow Settings -> Volumes: GET /api/internal/volumes from the web app (`fetch`), or
    <data>/volumes.json in a pre-split shared data folder. Returns True when the places changed."""
    import json
    if fetch is not None:
        try:
            return set_roots(fetch('/api/internal/volumes').get('roots'))
        except Exception:
            pass
    try:
        with open(VOLUMES_FILE) as f:
            return set_roots(json.load(f).get('roots'))
    except (OSError, ValueError):
        return False


PORT = _int('PORT', 8090)

# Providers (providers/): which one embeds photos and finds faces ("auto" = built-in first).
PIN_EMBED_IMAGE = _V['providers.embed.image']
PIN_FACE_DETECT = _V['providers.face.detect']
# The admin's choice per use (Settings -> AI & Tools -> Choices): auto, a provider id or an integration's id.
PIN_LLM_CHAT = _V['providers.llm.chat']
PIN_VLM_CHAT = _V['providers.vlm.chat']
PIN_EMBED_TEXT_DOC = _V['providers.embed.text.doc']
PIN_OCR_RECOGNIZE = _V['providers.ocr.recognize']
PIN_ASR_TRANSCRIBE = _V['providers.asr.transcribe']
PIN_GEO_REVERSE = _V['providers.geo.reverse']
# The uses a cloud service may serve (each chosen in the app); ALLOW_REMOTE (env only) allows them all.
CLOUD_ALLOWED = list(_V['providers.cloud_allowed'] or [])
ALLOW_REMOTE = _V['providers.allow_remote']
YUNET_MIN_SCORE = _V['photos.yunet_min_score']
DOWNLOAD_CACHE = _V['tools.download_cache']
WORKER_RESOURCES = _V['worker.resources']
MODELS_DIR = _env('AFS_MODELS_DIR', '/data/models')
TOOLS_DIR = _env('AFS_TOOLS_DIR', '/data/tools')

# Immich's machine-learning service (optional, never the default), with Immich's model names.
IMMICH_ML_URL = _V['providers.immich_ml_url'].rstrip('/')  # empty = not configured
CLIP_MODEL = _V['photos.clip_model']
FACE_MODEL = _V['photos.face_model']
FACE_MIN_SCORE = _V['photos.face_min_score']
ML_CONCURRENCY = _V['photos.ml_concurrency']
ML_TIMEOUT = _int('ML_TIMEOUT', 180)

# Optional vision-model tags (Unsure photos and one photo per stack only).
OLLAMA_URL = _V['providers.ollama_url'].rstrip('/')
VLM_MODEL = _V['photos.vlm_model']
# Back off while another Ollama model this large (GB, VRAM) is loaded.
VLM_BUSY_GB = _V['photos.vlm_busy_gb']

READ_THREADS = _V['photos.read_threads']
MIN_SHORT_SIDE = _V['photos.min_short_side']
MAX_INPUT_BYTES = _int('MAX_INPUT_BYTES', 300 * 1024 * 1024)
# Folders never scanned (exact names, case-insensitive) and package suffixes.
SKIP_DIRS = {s.lower() for s in _list(
    'PHOTO_SKIP_DIRS',
    '@eaDir,#snapshot,#recycle,node_modules,.git,__pycache__,site-packages,.venv,venv,'
    'cache,caches,thumbnails,thumbs,.trashes,$recycle.bin,lost+found',
)}
SKIP_DIR_SUFFIXES = tuple(s.lower() for s in _list(
    'PHOTO_SKIP_SUFFIXES',
    '.photoslibrary,.photolibrary,.aplibrary,.migratedphotolibrary,.lrdata,.app,.imovielibrary,.fcpbundle,.tvlibrary',
))
# Left out of folder suggestions; choosing it shows a warning (AFS_WARN_PREFIXES).
SENSITIVE_PREFIXES = _paths(_V['volumes.warn_prefixes'])

# Bump when decoding, resizing or hashing changes: cached analyses are keyed on it.
PREP_VERSION = 'v1-1024q85'

# Classifier defaults (the trained head replaces the zero-shot thresholds per folder).
LOGIT_SCALE = _float('ZS_LOGIT_SCALE', 100.0)
ZS_MIN_PROB = _V['photos.zs_min_prob']
UNSURE_MARGIN = _V['photos.unsure_margin']
HEAD_MIN_LABELS = _V['photos.head_min_labels']
HEAD_TARGET_PRECISION = _float('HEAD_TARGET_PRECISION', 0.95)

# Duplicates and similar shots.
PHASH_MAX_DISTANCE = _V['photos.phash_max_distance']  # of 256 bits
ASPECT_TOLERANCE = _float('ASPECT_TOLERANCE', 0.04)
SIMILAR_COSINE = _V['photos.similar_cosine']
SIMILAR_WINDOW_S = _V['photos.similar_window_s']

# Local-model summaries, the files organizer and the question stack.
SUMMARY_MODEL = _V['summaries.model']
SUMMARY_FAST_MODEL = _V['summaries.fast_model']
ORGANIZE_HASH_GB = _V['files.organize_hash_gb']
SUGGEST_ROOTS = _paths(_V['files.suggest_roots'])
SWEEP_EXCLUDE = _paths(_V['files.sweep_exclude'])
SWEEP_TIME = _V['files.sweep_time']
SWEEP_HASH_GB = _V['files.sweep_hash_gb']
QUESTIONS_PER_SESSION = _V['questions.per_session']

# Integrations (integrations/): LAN-only unless allowed in .env; protections from found no-key ones; probes.
INTEGRATIONS_ALLOW_REMOTE = _V['integrations.allow_remote']
INTEGRATIONS_PROTECT_FOUND = _V['integrations.protect_found']
INTEGRATIONS_NET_PROBES = _V['integrations.net_probes']

# setting key -> module attribute, for the UI-editable keys the worker reads.
UI_ATTRS = {
    'photos.vlm_model': 'VLM_MODEL', 'photos.zs_min_prob': 'ZS_MIN_PROB', 'photos.unsure_margin': 'UNSURE_MARGIN',
    'photos.head_min_labels': 'HEAD_MIN_LABELS', 'photos.similar_cosine': 'SIMILAR_COSINE',
    'summaries.model': 'SUMMARY_MODEL', 'summaries.fast_model': 'SUMMARY_FAST_MODEL',
    'files.organize_hash_gb': 'ORGANIZE_HASH_GB', 'files.sweep_time': 'SWEEP_TIME', 'files.sweep_hash_gb': 'SWEEP_HASH_GB',
    'questions.per_session': 'QUESTIONS_PER_SESSION',
    'providers.embed.image': 'PIN_EMBED_IMAGE', 'providers.face.detect': 'PIN_FACE_DETECT',
    'providers.llm.chat': 'PIN_LLM_CHAT', 'providers.vlm.chat': 'PIN_VLM_CHAT', 'providers.embed.text.doc': 'PIN_EMBED_TEXT_DOC',
    'providers.ocr.recognize': 'PIN_OCR_RECOGNIZE', 'providers.asr.transcribe': 'PIN_ASR_TRANSCRIBE', 'providers.geo.reverse': 'PIN_GEO_REVERSE',
    'providers.cloud_allowed': 'CLOUD_ALLOWED',
    'integrations.protect_found': 'INTEGRATIONS_PROTECT_FOUND', 'integrations.net_probes': 'INTEGRATIONS_NET_PROBES',
}


def apply_ui(values):
    """Take the effective values the web app reports (GET /api/internal/settings). Returns the changed keys."""
    changed = []
    keys = _settings.keys()
    for key, attr in UI_ATTRS.items():
        if key not in values:
            continue
        try:
            v = _settings.parse(keys[key], values[key])
        except _settings.SettingError:
            continue
        if globals().get(attr) != v:
            globals()[attr] = v
            changed.append(key)
    return changed
