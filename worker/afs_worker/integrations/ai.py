"""AI services as integrations, by protocol rather than by vendor (WP25; "more choices for every capability"):

- Ollama (its own API);
- the OpenAI protocol: any OpenAI-compatible server on this machine or the network (LM Studio, llama.cpp, vLLM,
  LocalAI, Jan, KoboldCpp, Xinference, Docker Model Runner, TEI) and the cloud services that speak it (OpenAI,
  Google Gemini's OpenAI endpoint, Mistral, Groq, OpenRouter, Together, Fireworks, DeepSeek, Azure OpenAI): chat with
  a JSON schema, vision (images as data URLs), embeddings and audio transcriptions;
- OpenAI-audio transcription services (Speaches, faster-whisper-server, whisper.cpp's server, LocalAI);
- the Anthropic Messages API (Claude): llm.chat and vlm.chat.

They feed the provider registry with offers. A cloud kind's offers are local=False: the registry uses them only for
a use the admin allowed the cloud for, never over a local offer, and never for sensitive items (providers/gate.py).
Cloud offers come only from the models the admin chose (settings.models) or the catalog's suggestion, never from a
vendor's whole model list. Ollama's cloud models (`remote_host`) are remote too."""
import base64
import json
import mimetypes
import os
import re
import uuid

from .. import config, paths
from . import http
from .base import Client

CHAT_CAPS = ('llm.chat', 'vlm.chat', 'embed.text.doc', 'asr.transcribe')
MAX_AUDIO = 200 * 1024 * 1024


def _offer(cap, provider, model, **kw):
    from ..providers.base import offer
    return offer(cap, provider, model, **kw)


def _remote_ok(cap):
    try:
        from ..providers.registry import remote_ok
        return remote_ok(cap)
    except Exception:
        return bool(config.ALLOW_REMOTE)


def parse_json(text):
    """The JSON object in a model's answer (a bare object, or one inside a ```json fence), or {}."""
    t = (text or '').strip()
    m = re.search(r'```(?:json)?\s*(\{.*\})\s*```', t, re.S)
    if m:
        t = m.group(1)
    try:
        v = json.loads(t)
        return v if isinstance(v, dict) else {}
    except ValueError:
        pass
    a, b = t.find('{'), t.rfind('}')
    if 0 <= a < b:
        try:
            v = json.loads(t[a:b + 1])
            return v if isinstance(v, dict) else {}
        except ValueError:
            return {}
    return {}


def read_for_upload(inst, host_path, limit=MAX_AUDIO):
    """A file's bytes for a service that reads content: never a protected file, only after the admin acknowledged that
    contents are sent (the card's notice, settings.send_content), and never one larger than `limit`."""
    if paths.content_protected(host_path):
        raise http.HttpError('this file is protected: its content is never sent')
    if not (inst.get('settings') or {}).get('send_content'):
        raise http.HttpError('sending file contents to this service is not enabled (Settings -> Connections)')
    with open(paths.to_fs(host_path), 'rb') as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise http.HttpError(f'the file is larger than {limit >> 20} MB')
    return data


def _data_url(img):
    mime = 'image/png' if img[:8] == b'\x89PNG\r\n\x1a\n' else 'image/jpeg'
    return f'data:{mime};base64,' + base64.b64encode(img).decode()


class Ollama(Client):
    kind = 'ollama'

    def version_of(self, r):
        try:
            return {'version': str(r.json().get('version', ''))[:40]}
        except http.HttpError:
            return {}

    def models(self):
        d = self.get_json('/api/tags', timeout=5.0)
        out = []
        for m in (d or {}).get('models') or []:
            if not isinstance(m, dict):
                continue
            remote = bool(m.get('remote_host'))
            out.append({'name': str(m.get('name') or m.get('model') or '')[:120], 'capabilities': [str(c) for c in m.get('capabilities') or []][:10],
                        'remote': remote, 'size': m.get('size')})
        return out

    def offers(self):
        out = []
        for m in self.models():
            caps = set(m['capabilities'])

            def kw(cap):
                excluded = m['remote'] and not _remote_ok(cap)
                return dict(local=not m['remote'], healthy=not excluded, device='service',
                            note='cloud model: excluded (the cloud is not allowed for this use)' if excluded else None)
            if 'embedding' in caps:
                out.append(_offer('embed.text.doc', self.id, m['name'], **kw('embed.text.doc')))
            elif 'completion' in caps:
                out.append(_offer('llm.chat', self.id, m['name'], **kw('llm.chat')))
                if 'vision' in caps:
                    out.append(_offer('vlm.chat', self.id, m['name'], **kw('vlm.chat')))
        return out

    def complete(self, prompt, model, schema=None, max_tokens=300, images=None):
        msg = {'role': 'user', 'content': prompt}
        if images:
            msg['images'] = [base64.b64encode(i).decode() for i in images]
        body = {'model': model, 'stream': False, 'think': False, 'keep_alive': '5m', 'messages': [msg],
                'options': {'temperature': 0.2, 'num_predict': max_tokens}}
        if schema:
            body['format'] = schema
        d = self.call('POST', '/api/chat', body=body, timeout=120.0).json()
        text = ((d or {}).get('message') or {}).get('content') or ''
        return parse_json(text) if schema else text

    def embed(self, texts, model):
        d = self.call('POST', '/api/embed', body={'model': model, 'input': list(texts)}, timeout=60.0).json()
        return (d or {}).get('embeddings') or []


class OpenAICompat(Client):
    """The OpenAI protocol. Self-hosted servers: GET /v1/models, and the admin tags what each model is for
    (settings.models: {id: [caps]}); otherwise a model whose name says "embed" offers embed.text.doc, "whisper"
    asr.transcribe, and every other one llm.chat. Cloud services: only the chosen (or suggested) model per capability."""
    kind = 'openai-compat'

    # ---- addresses: a base with its API version (…/v1, …/v1beta/openai, …/openai/v1) is used as it is, else /v1 is added
    def root(self):
        return '' if re.search(r'/v\d+[a-z0-9]*(/openai)?$', self.base) else '/v1'

    def api(self, method, path, **kw):
        return self.call(method, self.root() + path, **kw)

    def health(self):
        if not self.cloud:
            return super().health()
        try:
            r = self.api('GET', '/models', timeout=10.0)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        n = len((r.json() or {}).get('data') or []) if r.status == 200 else 0
        return {'ok': True, 'status': r.status, 'detail': f'the key works{f" ({n} models)" if n else ""}'}

    def models(self):
        d = self.api('GET', '/models', timeout=5.0 if not self.cloud else 15.0, max_bytes=4 << 20).json()
        return [str(m.get('id'))[:160] for m in (d or {}).get('data') or [] if isinstance(m, dict) and m.get('id')]

    def tags(self, model):
        t = ((self.inst.get('settings') or {}).get('models') or {}).get(model)
        if t:
            return [c for c in t if c in CHAT_CAPS]
        low = model.lower()
        if 'embed' in low or low.startswith(('bge', 'e5-', 'gte-', 'nomic')):
            return ['embed.text.doc']
        if 'whisper' in low:
            return ['asr.transcribe']
        return ['llm.chat']

    def cloud_offers(self):
        out = []
        for cap in CHAT_CAPS:
            if not self.offers_cap(cap):
                continue
            m = self.model_for(cap)
            if m:
                out.append(_offer(cap, self.id, m, device='cloud', local=False, licence=self.spec.get('pricing')))
        return out

    def offers(self):
        if self.cloud:
            return self.cloud_offers()
        return [_offer(c, self.id, m, device='service', local=True) for m in self.models() for c in self.tags(m)]

    # ---- the calls
    def embed(self, texts, model):
        d = self.api('POST', '/embeddings', body={'model': model, 'input': list(texts)}, timeout=60.0, max_bytes=32 << 20).json()
        return [x.get('embedding') for x in sorted(d.get('data') or [], key=lambda x: x.get('index', 0))]

    def complete(self, prompt, model, schema=None, max_tokens=300, images=None):
        """A JSON object (with a schema) or text. Images go as data URLs (vision). Some services take no
        temperature or want max_completion_tokens (the catalog's `chat` quirks); a service that refuses a JSON schema
        is asked for a plain JSON object instead."""
        q = self.spec.get('chat') or {}
        content = prompt
        if images:
            content = [{'type': 'text', 'text': prompt}] + [{'type': 'image_url', 'image_url': {'url': _data_url(i)}} for i in images]
        body = {'model': model, 'messages': [{'role': 'user', 'content': content}]}
        body[q.get('max_tokens_field', 'max_tokens')] = max(max_tokens, int(q.get('min_tokens', 0)))
        if q.get('temperature', True):
            body['temperature'] = 0.2
        if schema:
            body['response_format'] = {'type': 'json_schema', 'json_schema': {'name': 'out', 'schema': schema}}
        timeout = 180.0 if self.cloud else 60.0
        try:
            d = self.api('POST', '/chat/completions', body=body, timeout=timeout, max_bytes=4 << 20).json()
        except http.HttpError as e:
            if not schema or e.status not in (400, 422):
                raise
            hint = '\n\nReply with one JSON object only, matching this JSON schema: ' + json.dumps(schema)
            body['response_format'] = {'type': 'json_object'}
            if isinstance(content, str):
                body['messages'][0]['content'] = content + hint
            else:
                body['messages'][0]['content'] = [{'type': 'text', 'text': prompt + hint}] + content[1:]
            d = self.api('POST', '/chat/completions', body=body, timeout=timeout, max_bytes=4 << 20).json()
        text = ((d.get('choices') or [{}])[0].get('message') or {}).get('content') or ''
        if isinstance(text, list):   # some servers answer with content parts
            text = ''.join(p.get('text', '') for p in text if isinstance(p, dict))
        return parse_json(text) if schema else text

    def transcribe(self, host_path, model=None, language=None):
        data = read_for_upload(self.inst, host_path)
        fields = {'model': model or self.model_for('asr.transcribe') or 'whisper-1', 'response_format': 'json', **({'language': language} if language else {})}
        body, ctype = multipart(fields, 'file', os.path.basename(host_path), data)
        d = self.api('POST', '/audio/transcriptions', body=body, headers={'content-type': ctype}, timeout=600.0, max_bytes=8 << 20).json()
        return {'text': str(d.get('text') or '')[:200000], 'segments': d.get('segments') if isinstance(d.get('segments'), list) else None}


class OpenAIAudio(OpenAICompat):
    """asr.transcribe through POST /v1/audio/transcriptions (multipart)."""
    kind = 'openai-audio'

    def health(self):
        h = super().health()
        if h.get('ok') and self.key:
            try:   # with credentials, the models list must answer too (basic auth works)
                self.api('GET', '/models', timeout=3.0)
            except http.HttpError as e:
                return {'ok': False, 'status': e.status, 'error': f'models: {e}'}
        return h

    def offers(self):
        chosen = self.model_for('asr.transcribe')
        if chosen:
            return [_offer('asr.transcribe', self.id, chosen, device='service', local=True)]
        try:
            ms = self.models()
        except http.HttpError:
            ms = []
        return [_offer('asr.transcribe', self.id, m or 'default', device='service', local=True) for m in (ms or [''])[:4]]


# ------------------------------------------------------------------ the Anthropic Messages API (Claude)

ANTHROPIC_VERSION = '2026-10-21'
# Models that take the server-side fallback on a refusal ("fallbacks": "default", beta header below).
FALLBACK_MODELS = ('claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5')
FALLBACK_BETA = 'server-side-fallback-2026-07-01'
_SCHEMA_KEEP = {'type', 'properties', 'required', 'items', 'enum', 'description', 'anyOf', 'additionalProperties', 'const'}


def strict_schema(s):
    """A JSON schema as structured outputs take it: objects closed (additionalProperties false), and no numeric,
    length or count constraints (the app checks those itself)."""
    if isinstance(s, list):
        return [strict_schema(x) for x in s]
    if not isinstance(s, dict):
        return s
    out = {}
    for k, v in s.items():
        if k not in _SCHEMA_KEEP:
            continue
        if k == 'properties' and isinstance(v, dict):
            out[k] = {p: strict_schema(x) for p, x in v.items()}
        elif k in ('items', 'anyOf'):
            out[k] = strict_schema(v)
        else:
            out[k] = v
    if out.get('type') == 'object':
        out['additionalProperties'] = False
    return out


class Anthropic(Client):
    """Claude through POST /v1/messages (x-api-key, anthropic-version). No sampling settings are sent (the API version
    refuses them); JSON comes from structured outputs (output_config.format); a refusal is an error, not an answer."""
    kind = 'anthropic'

    def headers(self):
        h = {'anthropic-version': ANTHROPIC_VERSION}
        if self.key.get('api_key'):
            h['x-api-key'] = self.key['api_key']
        return h

    def health(self):
        try:
            r = self.call('GET', '/v1/models', timeout=10.0)
        except http.HttpError as e:
            return {'ok': False, 'status': e.status, 'error': str(e)[:200]}
        return {'ok': True, 'status': r.status, 'detail': 'the key works'}

    def offers(self):
        out = []
        for cap in ('llm.chat', 'vlm.chat'):
            m = self.model_for(cap)
            if m and self.offers_cap(cap):
                out.append(_offer(cap, self.id, m, device='cloud', local=False, licence=self.spec.get('pricing')))
        return out

    def complete(self, prompt, model, schema=None, max_tokens=300, images=None):
        content = [{'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/png' if i[:8] == b'\x89PNG\r\n\x1a\n' else 'image/jpeg',
                                                 'data': base64.b64encode(i).decode()}} for i in images or []]
        content.append({'type': 'text', 'text': prompt})
        # Current Claude models always think (adaptive), and thinking shares max_tokens with the answer, so the
        # app's small answer budgets (60-300 tokens) would cut the answer off: give the reply room.
        body = {'model': model, 'max_tokens': max(16000, int(max_tokens or 0)), 'messages': [{'role': 'user', 'content': content}]}
        if schema:
            body['output_config'] = {'format': {'type': 'json_schema', 'schema': strict_schema(schema)}}
        headers = {}
        if model in FALLBACK_MODELS:
            body['fallbacks'] = 'default'
            headers['anthropic-beta'] = FALLBACK_BETA
        d = self.call('POST', '/v1/messages', body=body, headers=headers, timeout=300.0, max_bytes=4 << 20).json()
        stop = (d or {}).get('stop_reason')
        if stop == 'refusal':
            raise http.HttpError('the model declined this request')
        if stop == 'max_tokens':
            raise http.HttpError('the answer was cut off (max_tokens)')
        text = ''.join(b.get('text', '') for b in (d or {}).get('content') or [] if isinstance(b, dict) and b.get('type') == 'text')
        return parse_json(text) if schema else text


def multipart(fields, file_field, filename, data, ctype=None):
    b = uuid.uuid4().hex
    out = []
    for k, v in fields.items():
        out.append(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    safe = filename.replace('"', '_').replace('\r', '_').replace('\n', '_')
    ct = ctype or mimetypes.guess_type(filename)[0] or 'application/octet-stream'
    out.append(f'--{b}\r\nContent-Disposition: form-data; name="{file_field}"; filename="{safe}"\r\nContent-Type: {ct}\r\n\r\n'.encode())
    out.append(data)
    out.append(f'\r\n--{b}--\r\n'.encode())
    return b''.join(out), f'multipart/form-data; boundary={b}'
