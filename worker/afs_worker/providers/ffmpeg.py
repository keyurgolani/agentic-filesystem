"""ffprobe/ffmpeg (from the image or installed by the app into data/tools) as the video.probe and
video.keyframes provider. The binaries are found on PATH (data/tools/bin comes first)."""
import json
import os
import shutil
import subprocess

from .base import Provider, offer


def _which(name):
    tools = os.path.join(os.environ.get('AFS_TOOLS_DIR', '/data/tools'), 'bin')
    return shutil.which(name, path=os.pathsep.join([tools, os.environ.get('PATH', '')]))


class FFmpeg(Provider):
    id = 'ffmpeg'
    title = 'FFmpeg'

    def probe(self):
        p = _which('ffprobe')
        if not p:
            return {'ok': False, 'detail': 'not installed (Settings -> Tools)'}
        try:
            out = subprocess.run([p, '-version'], capture_output=True, text=True, timeout=5).stdout.split('\n')[0]
        except (OSError, subprocess.TimeoutExpired) as e:
            return {'ok': False, 'detail': str(e)}
        return {'ok': True, 'detail': out[:80], 'path': p}

    def capabilities(self):
        if not self.probe()['ok']:
            return []
        lic = 'LGPL-2.1-or-later (the app installs the LGPL build)'
        out = [offer('video.probe', self.id, 'ffprobe', device='cpu', licence=lic)]
        if _which('ffmpeg'):
            out.append(offer('video.keyframes', self.id, 'ffmpeg', device='cpu', licence=lic))
        return out

    def probe_file(self, fs_path, timeout=20):
        """ffprobe's format and streams for one file (JSON), or None."""
        p = _which('ffprobe')
        if not p:
            return None
        r = subprocess.run([p, '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', fs_path],
                           capture_output=True, text=True, timeout=timeout)
        return json.loads(r.stdout) if r.returncode == 0 and r.stdout else None
