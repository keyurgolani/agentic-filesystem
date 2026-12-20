"""The applier's side of the web API (applier token): fetch approved plans, report state and results.
The applier hashes the exact bytes it receives and applies them only when that sha256 matches an
approval made in the app, so a plan file changed after approval is refused."""
import json
import urllib.error
import urllib.request

from .plan import Refused, parse, sha256


class Api:
    def __init__(self, cfg, timeout=30):
        self.url = cfg.url
        self.timeout = timeout
        try:
            with open(cfg.token_file('applier'), encoding='utf-8') as f:
                self.token = f.read().strip()
        except OSError as e:
            raise Refused(f'cannot read the applier token ({cfg.token_file("applier")}): {e.strerror}', 'no_token')

    def _req(self, method, path, body=None, timeout=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url + path, data=data, method=method,
                                     headers={'authorization': 'Bearer ' + self.token, **({'content-type': 'application/json'} if data else {})})
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as r:
                return json.loads(r.read() or b'{}')
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read() or b'{}').get('error') or str(e)
            except ValueError:
                msg = str(e)
            raise Refused(f'{method} {path}: {e.code} {msg}', 'http_%d' % e.code)
        except (urllib.error.URLError, OSError) as e:
            raise Refused(f'the server is unreachable at {self.url} ({getattr(e, "reason", e)}); approvals are checked there', 'unreachable')

    def plan(self, plan_id):
        """The plan as stored (bytes hashed here), with its approval (or None) and state."""
        r = self._req('GET', f'/api/v1/applier/plans/{plan_id}')
        data = r['plan_json'].encode('utf-8')
        plan = parse(data, plan_id)
        plan['_sha256'] = sha256(data)
        plan['_approval'] = r.get('approval')
        plan['_state'] = r.get('state')
        plan['_mode'] = r.get('mode')
        plan['_undo'] = r.get('undo')
        return plan

    def approved(self):
        return self._req('GET', '/api/v1/applier/plans')

    def set_state(self, plan_id, state, via):
        return self._req('POST', f'/api/v1/applier/plans/{plan_id}/state', {'state': state, 'via': via})

    def result(self, plan_id, result, via):
        return self._req('POST', f'/api/v1/applier/plans/{plan_id}/result', {**result, 'via': via}, timeout=120)

    def progress(self, plan_id, body):
        """Report progress from the journal (done of total, counts, folders, recent, skipped). Returns {stop: bool}: the
        admin pressed "Stop after this file". A server without the route answers 404: no progress, never a stop."""
        try:
            return self._req('POST', f'/api/v1/applier/plans/{plan_id}/progress', body, timeout=10)
        except Refused as e:
            if e.code in ('http_404', 'http_405'):
                return {}
            raise

    def preflight(self, plan_id):
        """{src: reason} for the sources that must not move now (the server asks the integrations; the applier
        never talks to them). Raises Refused when it can't be asked: the plan then waits."""
        r = self._req('POST', f'/api/v1/applier/plans/{plan_id}/preflight', {}, timeout=60)
        return {b['src']: b.get('reason') or 'in use' for b in r.get('blocked') or [] if isinstance(b, dict) and b.get('src')}

    def report_scan(self, report):
        return self._req('POST', '/api/v1/applier/integrations/scan', report, timeout=60)

    def undo_failed(self, plan_id, error):
        return self._req('POST', f'/api/v1/applier/plans/{plan_id}/undo-failed', {'error': str(error)[:2000]})

    def install(self, install_id):
        """An install request the server handed over: {id, kind, entry_id, state, consented}."""
        return self._req('GET', f'/api/v1/applier/installs/{int(install_id)}')['install']

    def install_result(self, install_id, ok, error=None, exit_code=None):
        body = {'ok': bool(ok), 'exit_code': exit_code}
        if error:
            body['error'] = str(error)[:2000]
        return self._req('POST', f'/api/v1/applier/installs/{int(install_id)}/result', body)

    def stream(self, caps=()):
        """The NDJSON stream of plan.approved (and plan.undo, install.run) events (a file-like response).
        `caps`: what this applier does besides plans (undo, installs)."""
        q = ('?caps=' + ','.join(caps)) if caps else ''
        req = urllib.request.Request(self.url + '/api/v1/applier/stream' + q, headers={'authorization': 'Bearer ' + self.token, 'accept': 'application/x-ndjson'})
        return urllib.request.urlopen(req, timeout=45)


def check_approved(plan):
    """Refuse a plan that isn't approved, or whose bytes differ from what was approved."""
    a = plan.get('_approval')
    if not a:
        raise Refused(f"plan {plan['id']} is not approved: approve it in the app first", 'not_approved')
    if a.get('sha256') != plan.get('_sha256'):
        raise Refused(f"plan {plan['id']} changed after it was approved (sha256 mismatch); it is refused", 'tampered')
