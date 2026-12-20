"""Cloud transcription services by protocol: Deepgram (one call: the audio in the body) and AssemblyAI (upload, then a
transcript that is polled until it is done). OpenAI, Groq and Azure OpenAI transcribe through the OpenAI protocol
(integrations/ai.py). Audio is sent only for files the admin's notice covers (settings.send_content), never a
protected one, and only for a use the cloud is allowed for (providers/gate.py)."""
import mimetypes
import os
import time
import urllib.parse

from . import http
from .ai import read_for_upload
from .base import Client


def _offers(cl):
    from ..providers.base import offer
    m = cl.model_for('asr.transcribe') or 'default'
    return [offer('asr.transcribe', cl.id, m, device='cloud', local=False, licence=cl.spec.get('pricing'))] if cl.offers_cap('asr.transcribe') else []


class Deepgram(Client):
    kind = 'deepgram'

    def health(self):
        try:
            r = self.call('GET', '/v1/projects', timeout=10.0)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': r.status, 'detail': 'the key works'}

    def offers(self):
        return _offers(self)

    def transcribe(self, host_path, model=None, language=None):
        data = read_for_upload(self.inst, host_path)
        m = model if model and model != 'default' else self.model_for('asr.transcribe')
        q = {'model': m if m and m != 'default' else 'nova-3', 'smart_format': 'true'}
        if language:
            q['language'] = language
        else:
            q['detect_language'] = 'true'
        ctype = mimetypes.guess_type(host_path)[0] or 'application/octet-stream'
        d = self.call('POST', '/v1/listen?' + urllib.parse.urlencode(q), body=data, headers={'content-type': ctype}, timeout=600.0, max_bytes=16 << 20).json()
        alt = ((((d or {}).get('results') or {}).get('channels') or [{}])[0].get('alternatives') or [{}])[0]
        return {'text': str(alt.get('transcript') or '')[:200000], 'segments': None}


class AssemblyAI(Client):
    kind = 'assemblyai'
    POLL_S = 3.0
    WAIT_S = 1800.0

    def health(self):
        try:
            r = self.call('GET', '/v2/transcript?limit=1', timeout=10.0)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': r.status, 'detail': 'the key works'}

    def offers(self):
        return _offers(self)

    def transcribe(self, host_path, model=None, language=None):
        data = read_for_upload(self.inst, host_path)
        up = self.call('POST', '/v2/upload', body=data, headers={'content-type': 'application/octet-stream'}, timeout=600.0).json()
        url = (up or {}).get('upload_url')
        if not url:
            raise http.HttpError('AssemblyAI did not accept the upload')
        job = {'audio_url': url, **({'language_code': language} if language else {'language_detection': True})}
        m = model or self.model_for('asr.transcribe')
        if m and m != 'default':
            job['speech_model'] = m
        t = self.call('POST', '/v2/transcript', body=job, timeout=30.0).json() or {}
        tid = str(t.get('id') or '')
        if not tid.replace('-', '').isalnum():
            raise http.HttpError('AssemblyAI did not start a transcript')
        t0 = time.time()
        while t.get('status') not in ('completed', 'error'):
            if time.time() - t0 > self.WAIT_S:
                raise http.HttpError('AssemblyAI took too long')
            time.sleep(self.POLL_S)
            t = self.call('GET', f'/v2/transcript/{tid}', timeout=30.0, max_bytes=16 << 20).json() or {}
        if t.get('status') == 'error':
            raise http.HttpError(f"AssemblyAI: {str(t.get('error') or 'failed')[:160]}")
        return {'text': str(t.get('text') or '')[:200000], 'segments': None, 'file': os.path.basename(host_path)}
