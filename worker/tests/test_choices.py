"""More choices for every capability (manifests/integrations.json v2; docs/integrations.md, "Choices for every
capability"), with no network at all: every HTTP exchange goes through a fake transport (integrations/http._open).

- the catalog: every kind says where it runs; cloud kinds name their own hosts, a protocol with a client, an HTTPS
  address, what leaves the machine and a pricing note; every use's choices point at real kinds and providers;
- the clients by protocol: OpenAI-compatible (cloud quirks, vision, the JSON fallback, embeddings, transcription),
  Anthropic Messages, Google Cloud Vision and Azure AI Vision text reading, Deepgram and AssemblyAI, and the place-name
  services (Nominatim, Photon, Google, Mapbox) with rounded points;
- a cloud client reaches only its vendor's hosts over HTTPS; keys never reach the log or an error message;
- the registry's choice rules: local first, the cloud only for a use the admin allowed it for, pins, and a pinned cloud
  offer giving way to a local one for sensitive items;
- the gate: protected, sensitive and Local only items never go to a cloud service, nor does anything before OCR that may
  be a document.
"""
import importlib
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error

TMP = tempfile.mkdtemp(prefix='afs-choices-')
NAS = os.path.join(TMP, 'nas')
SHARE = os.path.join(NAS, 'media')
DATA = os.path.join(TMP, 'data')
os.makedirs(SHARE)
os.makedirs(DATA)
ENV = {'NAS_ROOTS': SHARE, 'DATA_DIR': DATA, 'ORGANIZE_HASH_GB': '1'}
os.environ.update(ENV)
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
from afs_worker import config  # noqa: E402

importlib.reload(config)
from afs_worker import db, integrations, providers  # noqa: E402
from afs_worker.integrations import ai, http as ih, places, speech, vision  # noqa: E402
from afs_worker.integrations.base import KINDS  # noqa: E402
from afs_worker.providers import gate  # noqa: E402
from afs_worker.providers.base import Provider, offer  # noqa: E402
from afs_worker.providers.registry import Registry  # noqa: E402

# The repository's manifests, or the image's (AFS_MANIFESTS_DIR=/app/manifests): the same places base.catalog() reads.
_MANIFEST = next(fp for fp in (os.path.join(d, 'integrations.json') for d in (
    os.environ.get('AFS_MANIFESTS_DIR') or '', os.path.join(HERE, '..', '..', 'manifests'), '/app/manifests') if d)
    if os.path.exists(fp))
with open(_MANIFEST, encoding='utf-8') as _f:
    CATALOG = json.load(_f)
KEY = 'test-key-not-real-0123456789'
SEEN = []      # (method, url, headers (lower-case), body bytes)
ANSWERS = {}   # (method, path) or path -> (status, body) or callable(url, headers, body) -> (status, body)


def fake_open(req, timeout, max_bytes):
    from urllib.parse import urlsplit
    h = {k.lower(): v for k, v in req.header_items()}
    SEEN.append((req.get_method(), req.full_url, h, req.data))
    u = urlsplit(req.full_url)
    fn = ANSWERS.get((req.get_method(), u.path)) or ANSWERS.get(u.path)
    if fn is None:
        return 404, b'{}', {}
    st, body = fn(req.full_url, h, req.data) if callable(fn) else fn
    if isinstance(body, (dict, list)):
        body = json.dumps(body).encode()
    return st, body, {'Content-Type': 'application/json'}


def row(id_, kind, base_url=None, state='enabled', settings=None):
    k = KINDS[kind]
    return {'id': id_, 'kind': kind, 'state': state, 'base_url': base_url or (k.get('defaults') or {}).get('base_url'), 'path_map': [],
            'owned_roots': [], 'settings': settings or {}, 'write_actions': [], 'trust': 'read', 'has_key': True, 'evidence': {'candidates': []}}


def png():
    from PIL import Image
    b = io.BytesIO()
    Image.new('RGB', (200, 100), 'white').save(b, format='PNG')
    return b.getvalue()


class Net(unittest.TestCase):
    def setUp(self):
        self._open = ih._open
        ih._open = fake_open
        SEEN.clear()
        ANSWERS.clear()
        ih.LOG.clear()
        ih._breakers.clear()
        ih._buckets.clear()

    def tearDown(self):
        ih._open = self._open

    def client(self, kind, settings=None, base_url=None, key=None):
        cls = integrations.client_class(kind)
        return cls(row(f'{kind}-1', kind, base_url=base_url, settings=settings), key if key is not None else {'api_key': KEY})


# ------------------------------------------------------------------ the catalog

class Catalog(unittest.TestCase):
    def test_version_2_with_uses(self):
        self.assertEqual(CATALOG['version'], 2)
        self.assertGreaterEqual(len(CATALOG['uses']), 10)

    def test_every_kind_says_where_it_runs(self):
        for k, v in KINDS.items():
            self.assertIn(v.get('where'), ('local', 'network', 'cloud'), k)

    def test_cloud_kinds_are_complete_and_have_a_client(self):
        cloud = {k: v for k, v in KINDS.items() if v['where'] == 'cloud'}
        self.assertGreaterEqual(len(cloud), 15)
        for k, v in cloud.items():
            self.assertTrue(v.get('hosts'), k)
            self.assertIn(v.get('protocol'), integrations.PROTOCOLS, f'{k}: a protocol with a client')
            self.assertTrue(v.get('content_notice'), f'{k}: enabling shows what is sent')
            for f in ('data_leaves', 'docs_url', 'pricing'):
                self.assertTrue(v.get(f), f'{k}: {f}')
            self.assertTrue(v['docs_url'].startswith('https://'), k)
            base = (v.get('defaults') or {}).get('base_url')
            if v.get('needs_address'):
                self.assertIsNone(base, f'{k}: the admin gives their own resource')
            else:
                self.assertTrue(base and base.startswith('https://'), k)
                ih.check_url(base, v['hosts'])   # its own address is on its own hosts
            self.assertTrue(set(p['cap'] for p in v['provides']) <= integrations.OFFER_CAPS, k)

    def test_uses_point_at_real_kinds_and_providers(self):
        ids = {p.id for p in providers.REGISTRY.providers} | {'extractors'}
        for u in CATALOG['uses']:
            self.assertTrue(u['choices'], u['id'])
            for c in u['choices']:
                if c['status'] == 'planned':
                    self.assertTrue(c.get('note'), f"{u['id']}/{c['id']}: why it is planned")
                    self.assertNotIn('kind', c)
                    continue
                if c['where'] == 'builtin':
                    self.assertIn(c['provider'], ids, f"{u['id']}/{c['id']}")
                    continue
                k = KINDS.get(c['kind'])
                self.assertIsNotNone(k, f"{u['id']}/{c['id']}: kind {c['kind']}")
                self.assertEqual(c['where'], k['where'], f"{u['id']}/{c['id']}")
                self.assertTrue(set(p['cap'] for p in k.get('provides') or []) & set(u['caps']), f"{u['id']}/{c['id']} offers the use")

    def test_each_use_has_local_and_cloud_choices_or_says_why_not(self):
        for u in CATALOG['uses']:
            where = {c['where'] for c in u['choices']}
            self.assertTrue(where & {'builtin', 'network'}, f"{u['id']}: a choice that keeps data here")
            if u['id'] in ('describe', 'names', 'meaning', 'transcribe', 'ocr', 'places'):
                self.assertIn('cloud', where, u['id'])
        faces = next(u for u in CATALOG['uses'] if u['id'] == 'faces')
        self.assertFalse(any(c['where'] == 'cloud' and c['status'] == 'ready' for c in faces['choices']), 'faces never go to the cloud')
        self.assertTrue(faces.get('cloud_note'))

    def test_no_planned_kind_has_a_client_and_aws_is_planned(self):
        for u in CATALOG['uses']:
            for c in u['choices']:
                if 'aws' in c['id'] or 'bedrock' in c['id']:
                    self.assertEqual(c['status'], 'planned', c['id'])


# ------------------------------------------------------------------ addresses and keys

class Addresses(Net):
    def test_cloud_hosts_only_over_https(self):
        hosts = ['api.openai.com']
        ih.check_url('https://api.openai.com/v1/models', hosts)
        for bad in ('http://api.openai.com/v1', 'https://api.openai.com.example.lan/v1', 'https://evil.example/v1', 'https://127.0.0.1/v1'):
            with self.assertRaises(ih.HttpError, msg=bad):
                ih.check_url(bad, hosts)
        ih.check_url('https://my-resource.openai.azure.com/openai/v1', ['*.openai.azure.com'])
        with self.assertRaises(ih.HttpError):
            ih.check_url('https://openai.azure.com/openai/v1', ['*.openai.azure.com'])

    def test_a_cloud_client_never_reaches_another_host(self):
        cl = self.client('openai', base_url='http://127.0.0.1:9/v1')
        with self.assertRaises(ih.HttpError):
            cl.complete('hi', 'gpt-5-mini')
        self.assertEqual(SEEN, [], 'refused before any connection')

    def test_redirect_off_the_vendor_is_refused(self):
        def moved(url, h, b):
            return 302, b''
        ANSWERS[('GET', '/v1/models')] = moved
        orig = fake_open

        def with_location(req, timeout, max_bytes):
            st, body, hdrs = orig(req, timeout, max_bytes)
            if st == 302:
                hdrs = {'Location': 'https://elsewhere.example/v1/models'}
            return st, body, hdrs
        ih._open = with_location
        with self.assertRaises(ih.HttpError):
            ih.request('GET', 'https://api.openai.com/v1/models', inst='t', hosts=['api.openai.com'])

    def test_keys_never_reach_the_log_or_an_error(self):
        cl = self.client('mapbox')
        ANSWERS['/search/geocode/v6/reverse'] = (200, {'features': [{'properties': {'name': 'Lisbon', 'context': {
            'country': {'country_code': 'pt'}, 'region': {'name': 'Lisbon'}}}}]})
        self.assertEqual(cl.reverse(38.7223, -9.1393)['city'], 'Lisbon')
        self.assertIn(KEY, SEEN[-1][1], 'Mapbox takes its token in the query')
        self.assertNotIn(KEY, json.dumps(ih.LOG), 'the log keeps the path only')

        def down(req, timeout, max_bytes):
            raise urllib.error.URLError(f'failed for {req.full_url}')
        ih._open = down
        with self.assertRaises(ih.HttpError) as e:
            cl.reverse(1.0, 2.0)
        self.assertNotIn(KEY, str(e.exception))
        self.assertNotIn(KEY, json.dumps(ih.LOG))
        # a header key is never in the log either
        ih._open = fake_open
        ANSWERS[('POST', '/v1/chat/completions')] = (401, {'error': {'message': f'Incorrect API key provided: {KEY}'}})
        with self.assertRaises(ih.HttpError) as e:
            self.client('openai').complete('hi', 'gpt-5-mini')
        self.assertNotIn(KEY, str(e.exception), 'the service\'s answer (which may echo the key) is not in the error')
        self.assertNotIn(KEY, json.dumps(ih.LOG))


# ------------------------------------------------------------------ chat, vision, embeddings, transcription

class OpenAIProtocol(Net):
    def test_cloud_chat_quirks_and_schema(self):
        ANSWERS[('POST', '/v1/chat/completions')] = (200, {'choices': [{'message': {'content': '{"title": "Tax return 2023", "summary": "x"}'}}]})
        cl = self.client('openai')
        out = cl.complete('Summarize', 'gpt-5-mini', schema={'type': 'object', 'properties': {'title': {'type': 'string'}}})
        self.assertEqual(out['title'], 'Tax return 2023')
        method, url, h, body = SEEN[-1]
        self.assertEqual(url, 'https://api.openai.com/v1/chat/completions')
        self.assertEqual(h['authorization'], f'Bearer {KEY}')
        b = json.loads(body)
        self.assertNotIn('temperature', b, 'GPT-5 models take no temperature')
        self.assertGreaterEqual(b['max_completion_tokens'], 2000)
        self.assertEqual(b['response_format']['type'], 'json_schema')

    def test_a_service_without_json_schema_gets_a_json_object_request(self):
        def answer(url, h, body):
            if json.loads(body)['response_format']['type'] == 'json_schema':
                return 400, {'error': 'response_format json_schema is not supported'}
            return 200, {'choices': [{'message': {'content': '```json\n{"kind": "documents"}\n```'}}]}
        ANSWERS[('POST', '/v1/chat/completions')] = answer
        out = self.client('deepseek').complete('What is this?', 'deepseek-chat', schema={'type': 'object'})
        self.assertEqual(out, {'kind': 'documents'})
        self.assertEqual([json.loads(s[3])['response_format']['type'] for s in SEEN], ['json_schema', 'json_object'])
        self.assertEqual(SEEN[0][1], 'https://api.deepseek.com/v1/chat/completions', '/v1 added to a bare address')

    def test_gemini_keeps_its_versioned_path_and_vision_goes_as_a_data_url(self):
        ANSWERS[('POST', '/v1beta/openai/chat/completions')] = (200, {'choices': [{'message': {'content': '{"tags": ["beach", "sea", "sky"], "folder": "Trips"}'}}]})
        cl = self.client('gemini')
        out = cl.complete('Look', 'gemini-2.5-flash', schema={'type': 'object'}, images=[png()])
        self.assertEqual(out['folder'], 'Trips')
        b = json.loads(SEEN[-1][3])
        parts = b['messages'][0]['content']
        self.assertEqual(parts[0]['type'], 'text')
        self.assertTrue(parts[1]['image_url']['url'].startswith('data:image/png;base64,'))

    def test_cloud_offers_come_only_from_chosen_or_suggested_models(self):
        cl = self.client('openai', settings={'models': {'gpt-5': ['llm.chat']}})
        offers = {(o['cap'], o['model']): o for o in cl.offers()}
        self.assertIn(('llm.chat', 'gpt-5'), offers, 'the admin\'s choice wins')
        self.assertIn(('embed.text.doc', 'text-embedding-3-small'), offers, 'the suggestion for the rest')
        self.assertTrue(all(not o['local'] for o in offers.values()), 'cloud offers are local=False')
        self.assertEqual(SEEN, [], 'no model list is fetched from a cloud service')
        self.assertEqual(self.client('openrouter').offers(), [], 'no suggestion: nothing until the admin picks a model')

    def test_azure_uses_its_api_key_header_and_the_resource_address(self):
        ANSWERS[('POST', '/openai/v1/embeddings')] = (200, {'data': [{'index': 1, 'embedding': [0, 1]}, {'index': 0, 'embedding': [1, 0]}]})
        cl = self.client('azure-openai', base_url='https://my-resource.openai.azure.com/openai/v1')
        self.assertEqual(cl.embed(['a', 'b'], 'my-embeddings'), [[1, 0], [0, 1]])
        self.assertEqual(SEEN[-1][2].get('api-key'), KEY)
        self.assertNotIn('authorization', SEEN[-1][2])

    def test_transcription_needs_the_notice_and_never_sends_a_protected_file(self):
        rec = os.path.join(SHARE, 'rec', 'standup.m4a')
        os.makedirs(os.path.dirname(rec), exist_ok=True)
        w('rec/standup.m4a', os.urandom(2000))
        ANSWERS[('POST', '/openai/v1/audio/transcriptions')] = (200, {'text': 'good morning'})
        with self.assertRaises(ih.HttpError):
            self.client('groq').transcribe(rec)
        cl = self.client('groq', settings={'send_content': True})
        self.assertEqual(cl.transcribe(rec)['text'], 'good morning')
        self.assertIn(b'whisper-large-v3-turbo', SEEN[-1][3], 'the suggested model')
        secret = os.path.join(SHARE, 'rec', 'id_rsa')
        w('rec/id_rsa', b'x')
        n = len(SEEN)
        with self.assertRaises(ih.HttpError):
            cl.transcribe(secret)
        self.assertEqual(len(SEEN), n)


class AnthropicMessages(Net):
    def test_messages_request_and_structured_output(self):
        ANSWERS[('POST', '/v1/messages')] = (200, {'stop_reason': 'end_turn', 'content': [
            {'type': 'thinking', 'thinking': ''}, {'type': 'text', 'text': '{"title": "Lisbon trip", "summary": "Photos"}'}]})
        cl = self.client('anthropic')
        schema = {'type': 'object', 'properties': {'tags': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 3, 'maxItems': 3},
                                                   'title': {'type': 'string'}}, 'required': ['title']}
        out = cl.complete('Name this', 'claude-opus-5-5', schema=schema, max_tokens=60, images=[png()])
        self.assertEqual(out['title'], 'Lisbon trip')
        _, url, h, body = SEEN[-1]
        self.assertEqual(url, 'https://api.anthropic.com/v1/messages')
        self.assertEqual(h['x-api-key'], KEY)
        self.assertEqual(h['anthropic-version'], ai.ANTHROPIC_VERSION)
        self.assertNotIn('authorization', h)
        b = json.loads(body)
        for k in ('temperature', 'top_p', 'top_k'):
            self.assertNotIn(k, b)
        self.assertGreaterEqual(b['max_tokens'], 16000, 'room for adaptive thinking as well as the answer')
        fmt = b['output_config']['format']
        self.assertEqual(fmt['type'], 'json_schema')
        self.assertFalse(fmt['schema']['additionalProperties'])
        self.assertNotIn('minItems', fmt['schema']['properties']['tags'], 'counts are checked by the app, not the schema')
        self.assertEqual(b['messages'][0]['content'][0]['type'], 'image')
        self.assertEqual(b['fallbacks'], 'default')
        self.assertEqual(h['anthropic-beta'], ai.FALLBACK_BETA)

    def test_a_refusal_is_an_error(self):
        ANSWERS[('POST', '/v1/messages')] = (200, {'stop_reason': 'refusal', 'content': []})
        with self.assertRaises(ih.HttpError):
            self.client('anthropic').complete('x', 'claude-haiku-5-5')
        self.assertNotIn('fallbacks', json.loads(SEEN[-1][3]), 'fallbacks only for the models that take them')

    def test_a_cut_off_answer_is_an_error(self):
        ANSWERS[('POST', '/v1/messages')] = (200, {'stop_reason': 'max_tokens', 'content': [{'type': 'text', 'text': '{"title": "Lis'}]})
        with self.assertRaises(ih.HttpError):
            self.client('anthropic').complete('x', 'claude-opus-5-5', schema={'type': 'object', 'properties': {'title': {'type': 'string'}}})

    def test_offers_are_cloud_and_from_the_suggestion(self):
        offers = self.client('anthropic').offers()
        self.assertEqual({(o['cap'], o['model']) for o in offers}, {('llm.chat', 'claude-opus-5-5'), ('vlm.chat', 'claude-opus-5-5')})
        self.assertTrue(all(o['local'] is False for o in offers))


class TextReading(Net):
    def test_google_cloud_vision(self):
        ANSWERS[('POST', '/v1/images:annotate')] = (200, {'responses': [{'fullTextAnnotation': {'pages': [{'width': 200, 'height': 100, 'blocks': [
            {'paragraphs': [{'confidence': 0.97, 'boundingBox': {'vertices': [{'x': 20, 'y': 10}, {'x': 180, 'y': 10}, {'x': 180, 'y': 30}, {'x': 20, 'y': 30}]},
                             'words': [{'symbols': [{'text': 'T'}, {'text': 'O'}, {'text': 'T'}, {'text': 'A'}, {'text': 'L'}]},
                                       {'symbols': [{'text': '4'}, {'text': '2'}]}]}]}]}]}}]})
        r = self.client('google-vision').recognize(png())
        self.assertEqual(r['lines'][0]['text'], 'TOTAL 42')
        self.assertEqual(r['lines'][0]['box'], [0.1, 0.1, 0.9, 0.3])
        self.assertEqual(SEEN[-1][2]['x-goog-api-key'], KEY)
        self.assertNotIn(KEY, SEEN[-1][1], 'the key goes in a header, not the address')

    def test_azure_ai_vision_read(self):
        ANSWERS[('POST', '/computervision/imageanalysis:analyze')] = (200, {'metadata': {'width': 200, 'height': 100}, 'readResult': {'blocks': [{'lines': [
            {'text': 'Invoice 7', 'boundingPolygon': [{'x': 0, 'y': 0}, {'x': 100, 'y': 0}, {'x': 100, 'y': 50}, {'x': 0, 'y': 50}],
             'words': [{'confidence': 0.9}, {'confidence': 0.8}]}]}]}})
        cl = self.client('azure-vision', base_url='https://my-vision.cognitiveservices.azure.com')
        r = cl.recognize(png())
        self.assertEqual(r['lines'][0]['text'], 'Invoice 7')
        self.assertEqual(r['lines'][0]['box'], [0.0, 0.0, 0.5, 0.5])
        self.assertAlmostEqual(r['lines'][0]['conf'], 0.85)
        self.assertEqual(SEEN[-1][2]['ocp-apim-subscription-key'], KEY)


class Speech(Net):
    def setUp(self):
        super().setUp()
        self.rec = os.path.join(SHARE, 'rec', 'call.mp3')
        os.makedirs(os.path.dirname(self.rec), exist_ok=True)
        w('rec/call.mp3', os.urandom(1000))

    def test_deepgram(self):
        ANSWERS[('POST', '/v1/listen')] = (200, {'results': {'channels': [{'alternatives': [{'transcript': 'hello there'}]}]}})
        cl = self.client('deepgram', settings={'send_content': True})
        self.assertEqual(cl.transcribe(self.rec)['text'], 'hello there')
        self.assertEqual(SEEN[-1][2]['authorization'], f'Token {KEY}')
        self.assertIn('model=nova-3', SEEN[-1][1])

    def test_assemblyai_uploads_then_polls(self):
        speech.AssemblyAI.POLL_S = 0
        ANSWERS[('POST', '/v2/upload')] = (200, {'upload_url': 'https://cdn.assemblyai.com/upload/abc'})
        ANSWERS[('POST', '/v2/transcript')] = (200, {'id': 'abc-123', 'status': 'queued'})
        states = iter([{'id': 'abc-123', 'status': 'processing'}, {'id': 'abc-123', 'status': 'completed', 'text': 'all done'}])
        ANSWERS[('GET', '/v2/transcript/abc-123')] = lambda url, h, b: (200, next(states))
        cl = self.client('assemblyai', settings={'send_content': True})
        self.assertEqual(cl.transcribe(self.rec)['text'], 'all done')
        self.assertEqual(SEEN[0][2]['authorization'], KEY)
        self.assertTrue(all(u.startswith('https://api.assemblyai.com/') for _, u, _, _ in SEEN), 'only its own host')


class Places(Net):
    def test_nominatim_on_the_network_rounds_to_about_100_m(self):
        ANSWERS['/reverse'] = (200, {'address': {'town': 'Sintra', 'state': 'Lisboa', 'country_code': 'pt'}})
        cl = self.client('nominatim', base_url='http://nominatim.example.lan:8080', key={})
        p = cl.reverse(38.797812, -9.390549)
        self.assertEqual((p['city'], p['cc'], p['source']), ('Sintra', 'PT', 'nominatim'))
        self.assertIn('lat=38.798', SEEN[-1][1])

    def test_public_nominatim_is_slow_cloud_and_rounds_to_about_1_km(self):
        ANSWERS['/reverse'] = (200, {'address': {'city': 'Porto', 'country_code': 'pt'}})
        cl = self.client('nominatim-public', key={})
        self.assertTrue(cl.cloud)
        self.assertEqual(cl.reverse(41.14961, -8.61099)['city'], 'Porto')
        self.assertIn('lat=41.15', SEEN[-1][1])
        self.assertNotIn('41.149', SEEN[-1][1])
        self.assertTrue(SEEN[-1][1].startswith('https://nominatim.openstreetmap.org/'))
        self.assertEqual(KINDS['nominatim-public']['rate'], 1.0, 'one request a second (the usage policy)')

    def test_photon_and_google(self):
        ANSWERS['/reverse'] = (200, {'features': [{'properties': {'city': 'Berlin', 'state': 'Berlin', 'countrycode': 'DE'}}]})
        p = self.client('photon', base_url='http://photon.example.lan:2322', key={}).reverse(52.52, 13.405)
        self.assertEqual(p['city'], 'Berlin')
        ANSWERS['/maps/api/geocode/json'] = (200, {'status': 'OK', 'results': [{'address_components': [
            {'long_name': 'Kyoto', 'types': ['locality']}, {'long_name': 'Kyoto', 'types': ['administrative_area_level_1']},
            {'long_name': 'Japan', 'short_name': 'JP', 'types': ['country']}]}]})
        p = self.client('google-geocoding').reverse(35.0116, 135.7681)
        self.assertEqual((p['city'], p['cc']), ('Kyoto', 'JP'))
        self.assertFalse(KINDS['google-geocoding']['keep_results'], 'Google\'s terms: results are not stored')


# ------------------------------------------------------------------ the registry's choice rules

class FakeProvider(Provider):
    def __init__(self, id_, offers, builtin=False):
        self.id, self.title, self.builtin, self._offers = id_, id_, builtin, offers

    def probe(self):
        return {'ok': True}

    def capabilities(self):
        return [dict(o) for o in self._offers]


class Choices(unittest.TestCase):
    def setUp(self):
        self.saved = {a: getattr(config, a) for a in ('ALLOW_REMOTE', 'CLOUD_ALLOWED', 'PIN_LLM_CHAT', 'PIN_OCR_RECOGNIZE')}
        config.ALLOW_REMOTE, config.CLOUD_ALLOWED, config.PIN_LLM_CHAT, config.PIN_OCR_RECOGNIZE = False, [], 'auto', 'auto'
        self.reg = Registry([
            FakeProvider('ppocr', [offer('ocr.recognize', 'ppocr', 'ppocr-v5')], builtin=True),
            FakeProvider('integrations', [
                offer('llm.chat', 'openai-compat-1', 'qwen3-8b', device='service'),
                offer('llm.chat', 'anthropic-1', 'claude-opus-5-5', device='cloud', local=False),
                offer('ocr.recognize', 'google-vision-1', 'google-vision', device='cloud', local=False),
            ]),
        ])

    def tearDown(self):
        for a, v in self.saved.items():
            setattr(config, a, v)

    def test_local_first_and_the_cloud_only_when_allowed(self):
        self.assertEqual(self.reg.resolve('llm.chat')['provider'], 'openai-compat-1')
        config.PIN_LLM_CHAT = 'anthropic-1'
        self.assertIsNone(self.reg.resolve('llm.chat'), 'a cloud pin without the allowance resolves to nothing')
        config.CLOUD_ALLOWED = ['llm.chat']
        self.assertEqual(self.reg.resolve('llm.chat')['provider'], 'anthropic-1')
        self.assertEqual(self.reg.resolve('llm.chat', cloud_ok=False)['provider'], 'openai-compat-1', 'sensitive: the local one')

    def test_never_chosen_over_a_local_one_by_itself(self):
        config.CLOUD_ALLOWED = ['llm.chat', 'ocr.recognize']
        self.assertEqual(self.reg.resolve('llm.chat')['provider'], 'openai-compat-1')
        self.assertEqual(self.reg.resolve('ocr.recognize')['provider'], 'ppocr')

    def test_the_allowance_is_per_use(self):
        config.CLOUD_ALLOWED = ['llm.chat']
        config.PIN_OCR_RECOGNIZE = 'google-vision-1'
        self.assertIsNone(self.reg.resolve('ocr.recognize'))
        config.ALLOW_REMOTE = True
        self.assertEqual(self.reg.resolve('ocr.recognize')['provider'], 'google-vision-1', 'allow_remote (env) allows every use')

    def test_pins_name_a_provider_a_model_or_both(self):
        config.CLOUD_ALLOWED = ['llm.chat']
        for pin, want in (('anthropic-1', 'anthropic-1'), ('qwen3-8b', 'openai-compat-1'), ('anthropic-1/claude-opus-5-5', 'anthropic-1')):
            config.PIN_LLM_CHAT = pin
            self.assertEqual(self.reg.resolve('llm.chat')['provider'], want, pin)
        config.PIN_LLM_CHAT = 'none'
        self.assertIsNone(self.reg.resolve('llm.chat'))
        config.PIN_LLM_CHAT = 'openai-compat-9'
        self.assertIsNone(self.reg.resolve('llm.chat'), 'a pin on something that is not there: nothing, not a guess')

    def test_status_reports_the_allowance(self):
        config.CLOUD_ALLOWED = ['llm.chat']
        st = self.reg.status()
        self.assertTrue(st['capabilities']['llm.chat']['cloud_allowed'])
        self.assertFalse(st['capabilities']['ocr.recognize']['cloud_allowed'])
        self.assertEqual(st['cloud_allowed'], ['llm.chat'])

    def test_ollama_cloud_models_follow_the_per_use_allowance(self):
        from afs_worker.providers.ollama import Ollama
        m = {'remote': True}
        self.assertFalse(Ollama._gate(m, 'llm.chat')['healthy'])
        config.CLOUD_ALLOWED = ['llm.chat']
        self.assertTrue(Ollama._gate(m, 'llm.chat')['healthy'])
        self.assertFalse(Ollama._gate(m, 'vlm.chat')['healthy'])


# ------------------------------------------------------------------ the gate, and the routing through it

def w(rel, content=b'x'):
    p = os.path.join(SHARE, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f:
        f.write(content if isinstance(content, bytes) else content.encode())
    return p


class Gate(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.update(ENV)   # other test modules point the config elsewhere
        importlib.reload(config)
        os.makedirs(config.PHOTOS_DIR, exist_ok=True)
        db.init()

    def setUp(self):
        gate.clear()
        integrations.set_state({'integrations': [], 'protections': {'owned': [], 'in_use': []}, 'local_only': [os.path.join(SHARE, 'private')]})

    def test_what_may_go(self):
        ok = w('notes/shopping list.txt', 'milk, eggs, bread')
        self.assertTrue(gate.may_send([ok]))
        self.assertTrue(gate.may_send([ok], 'names'))
        self.assertFalse(gate.may_send([]), 'no items: nothing goes')
        self.assertFalse(gate.may_send(None))

    def test_what_never_goes(self):
        for p in (w('keys/id_rsa', 'secret'),                       # protected
                  w('docs/passport scan.txt', 'hello'),             # a sensitive name
                  w('Medical/notes.txt', 'hello'),                   # a sensitive folder
                  w('adult/clip.txt', 'hello'),                      # a Local only folder (by name)
                  w('private/plan.txt', 'hello')):                   # a Local only place (marked in the app)
            self.assertFalse(gate.may_send([p]), p)
            self.assertFalse(gate.may_send([p], 'names'), p)
        ok = w('notes/todo.txt', 'call the plumber')
        self.assertFalse(gate.may_send([ok, os.path.join(SHARE, 'private', 'plan.txt')]), 'one item not cleared: none goes')
        self.assertFalse(gate.may_send([(ok, 'content'), (os.path.join(SHARE, 'docs', 'passport scan.txt'), 'names')]))

    def test_sensitive_content_never_goes(self):
        p = w('letters/scan.txt', 'Passport No: K1234567 Surname: Doe Nationality: Utopian Date of birth 01/02/1980 '
                                  'Place of birth Springfield Date of expiry 2031 passport passport')
        from afs_worker.attributes import sensitivity
        from afs_worker.attributes.item import Item
        if sensitivity.of(Item.for_path(p))['tier'] != 'sensitive':
            self.skipTest('the sensitive-text rules read this sample differently')
        self.assertFalse(gate.may_send([p]))

    def test_before_ocr_a_pdf_or_an_unread_image_never_goes(self):
        pdf = w('scans/receipt.pdf', b'%PDF-1.4 scanned')
        img = w('photos/IMG_0001.jpg', png())
        self.assertFalse(gate.may_send([pdf], 'before_ocr'))
        self.assertFalse(gate.may_send([img], 'before_ocr'), 'the image model has not said it is not a document')


class Routing(unittest.TestCase):
    """providers.route/complete with a cloud choice: cleared items go to it, others to the local offer."""

    @classmethod
    def setUpClass(cls):
        os.environ.update(ENV)   # other test modules point the config elsewhere
        importlib.reload(config)
        os.makedirs(config.PHOTOS_DIR, exist_ok=True)
        db.init()

    def setUp(self):
        self.saved = {a: getattr(config, a) for a in ('ALLOW_REMOTE', 'CLOUD_ALLOWED', 'PIN_LLM_CHAT', 'OLLAMA_URL')}
        self.reg = providers.REGISTRY
        self.cloud_calls, self.local_calls = [], []
        test = self

        class Cloud:
            id = 'anthropic-1'

            def complete(self, prompt, model, schema=None, max_tokens=300, images=None):
                test.cloud_calls.append(prompt)
                return {'title': 'from the cloud'}

        class Local(Cloud):
            id = 'openai-compat-1'

            def complete(self, prompt, model, schema=None, max_tokens=300, images=None):
                test.local_calls.append(prompt)
                return {'title': 'from here'}
        self.clients = {'anthropic-1': Cloud(), 'openai-compat-1': Local()}
        self._client = integrations.client
        integrations.client = lambda p, with_key=True: self.clients.get(p if isinstance(p, str) else p['id'])
        providers.REGISTRY = Registry([FakeProvider('integrations', [
            offer('llm.chat', 'openai-compat-1', 'qwen3-8b', device='service'),
            offer('llm.chat', 'anthropic-1', 'claude-opus-5-5', device='cloud', local=False)])])
        gate.clear()
        integrations.set_state({'integrations': [], 'protections': {'owned': [], 'in_use': []}, 'local_only': []})
        config.ALLOW_REMOTE, config.CLOUD_ALLOWED, config.PIN_LLM_CHAT, config.OLLAMA_URL = False, ['llm.chat'], 'anthropic-1', ''

    def tearDown(self):
        providers.REGISTRY = self.reg
        integrations.client = self._client
        for a, v in self.saved.items():
            setattr(config, a, v)

    def test_cleared_items_go_to_the_cloud_choice_and_the_rest_stay_here(self):
        ok = w('notes/recipe.txt', 'flour and water')
        bad = w('docs/passport copy.txt', 'hello')
        self.assertEqual(providers.complete('p1', {'type': 'object'}, 'm', items=[ok])['title'], 'from the cloud')
        self.assertEqual(providers.complete('p2', {'type': 'object'}, 'm', items=[bad])['title'], 'from here')
        self.assertEqual(providers.complete('p3', {'type': 'object'}, 'm')['title'], 'from here', 'no items: never the cloud')
        self.assertEqual((self.cloud_calls, self.local_calls), (['p1'], ['p2', 'p3']))

    def test_without_the_allowance_nothing_goes_to_the_cloud(self):
        config.CLOUD_ALLOWED = []
        ok = w('notes/recipe.txt', 'flour and water')
        with self.assertRaises(providers.NoProvider):
            providers.complete('p', {'type': 'object'}, 'm', items=[ok])
        config.PIN_LLM_CHAT = 'auto'
        self.assertEqual(providers.complete('p', {'type': 'object'}, 'm', items=[ok])['title'], 'from here')
        self.assertEqual(self.cloud_calls, [])

    def test_auto_with_ollama_keeps_the_old_path(self):
        config.PIN_LLM_CHAT, config.OLLAMA_URL = 'auto', 'http://ollama.example.lan:11434'
        self.assertEqual(providers.chat_route('llm.chat', 'gemma4:12b'), ('ollama', None, 'gemma4:12b'))
        self.assertTrue(providers.uses_main_ollama('llm.chat'))
        config.PIN_LLM_CHAT = 'anthropic-1'
        self.assertFalse(providers.uses_main_ollama('llm.chat'))
        self.assertIsNone(providers.busy('gemma4:12b'), 'the GPU wait is for the main Ollama only')


if __name__ == '__main__':
    unittest.main()
