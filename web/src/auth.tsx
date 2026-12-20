// Sign-in gate, login page, the "no password set" banner, and sign-out actions.
import { useEffect, useRef, useState } from 'react';
import type React from 'react';
import { AppMark } from './ui/display';
import { Icon } from './icons';
import { lsGet, lsSet } from './util';

export interface AuthStatus {
  enabled: boolean;
  signedIn: boolean;
  open: boolean;
  csrf?: string;
}

// Every write from this page carries the session's CSRF token: the server needs it for approvals
// (sending a plan, a drag and drop, a rename, a trash) and refuses them from tokens.
let csrfToken = '';
if (typeof window !== 'undefined' && !(window as unknown as { __afsFetch?: boolean }).__afsFetch) {
  const native = window.fetch.bind(window);
  (window as unknown as { __afsFetch?: boolean }).__afsFetch = true;
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let res: Response;
    if (csrfToken && method !== 'GET' && method !== 'HEAD' && (url.startsWith('/') || url.startsWith(location.origin))) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set('x-afs-csrf', csrfToken);
      res = await native(input, { ...init, headers });
    } else res = await native(input, init);
    // A change in a synced folder (Syncthing and friends) repeats on every device: the server asks for an
    // explicit "go ahead" (409 needs_ack). Ask here, once, for every kind of approval; then send it again.
    if (res.status === 409 && method === 'POST' && typeof init?.body === 'string') {
      let data: { code?: string; ack?: string; error?: string } | null = null;
      try {
        data = await res.clone().json();
      } catch {
        data = null;
      }
      if (data?.code === 'needs_ack' && data.ack && window.confirm(`${data.error ?? 'This change needs a confirmation.'}\n\nGo ahead anyway?`)) {
        const b = JSON.parse(init.body) as { ack?: string[] };
        b.ack = [...new Set([...(b.ack ?? []), data.ack])];
        return wrapped(input, { ...init, body: JSON.stringify(b) });
      }
    }
    return res;
  };
  window.fetch = wrapped;
}

export const SIGNED_OUT_EVENT = 'afs-signed-out';

/** Called by the API clients when the server answers "sign in required". */
export function signalSignedOut() {
  window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
}

async function fetchStatus(): Promise<AuthStatus | null> {
  try {
    const r = await fetch('/api/auth/status');
    const s = (await r.json()) as AuthStatus;
    csrfToken = s.csrf ?? '';
    return s;
  } catch {
    return null;
  }
}

/** Renders the app only when it may: signed in, or no password configured. */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const [st, setSt] = useState<AuthStatus | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetchStatus().then((s) => {
        if (!alive) return;
        if (s) {
          setSt(s);
          setFailed(false);
        } else setFailed(true);
      });
    void load();
    const onOut = () => void load();
    window.addEventListener(SIGNED_OUT_EVENT, onOut);
    return () => {
      alive = false;
      window.removeEventListener(SIGNED_OUT_EVENT, onOut);
    };
  }, []);
  if (!st)
    return (
      <div className="auth-wait">
        {failed ? (
          <span>Can't reach the server. Retrying…</span>
        ) : (
          <span className="spinner" />
        )}
      </div>
    );
  // After signing in, fetch the status again: it carries this session's CSRF token, without which the first
  // approval (a proposal's Approve, a drop, a plan send) would be refused until the page reloads.
  if (st.enabled && !st.signedIn) return <Login onDone={() => void fetchStatus().then((s) => setSt(s ?? { ...st, signedIn: true }))} />;
  return (
    <>
      {st.open && <NoPasswordBanner />}
      {children}
    </>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState('');
  const [show, setShow] = useState(false);
  const [remember, setRemember] = useState(() => lsGet('afs.remember', true));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [wait, setWait] = useState(0);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pw || busy || wait > 0) return;
    setBusy(true);
    setErr('');
    lsSet('afs.remember', remember);
    try {
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: pw, remember }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        setPw('');
        onDone();
        return;
      }
      if (r.status === 429) setWait(Number(j.retryAfter) || 5);
      setErr(j.error || 'Could not sign in.');
      setPw('');
      ref.current?.focus();
    } catch {
      setErr("Can't reach the server.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="login">
      <form className="login-card" onSubmit={(e) => void submit(e)}>
        <div className="login-brand">
          <AppMark size={40} />
          <div>
            <h1>Agentic Filesystem</h1>
            <p className="login-sub">Sign in to your files</p>
          </div>
        </div>
        <label className={'login-field' + (err ? ' bad' : '')}>
          <span className="sr-only">Password</span>
          <Icon name="key" size={15} />
          <input
            ref={ref}
            type={show ? 'text' : 'password'}
            autoComplete="current-password"
            placeholder="Password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            aria-invalid={!!err}
            aria-describedby={err ? 'login-err' : undefined}
          />
          <button type="button" className="icon-btn sm" onClick={() => setShow(!show)} aria-label={show ? 'Hide password' : 'Show password'}>
            <Icon name={show ? 'eyeOff' : 'eye'} size={15} />
          </button>
        </label>
        <label className="login-check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>Keep me signed in on this device</span>
        </label>
        {err && (
          <div className="login-err" id="login-err" role="alert">
            <Icon name="alert" size={13} /> {wait > 0 ? err.replace(/\d+ s/, `${wait} s`) : err}
          </div>
        )}
        <button className="btn primary login-btn" disabled={!pw || busy || wait > 0}>
          {busy ? <span className="spinner" /> : null} Sign in
        </button>
        <p className="login-foot">{remember ? 'Stays signed in for 30 days on this device.' : 'Signs out when you close the browser.'}</p>
      </form>
    </div>
  );
}

function NoPasswordBanner() {
  const [hidden, setHidden] = useState(() => lsGet('afs.noPwBannerHidden', false));
  const [open, setOpen] = useState(false);
  if (hidden) return null;
  return (
    <div className="nopw-banner" role="status">
      <Icon name="key" size={13} />
      <span>
        No password set · <button className="link-btn" onClick={() => setOpen(!open)}>how to add one</button>
      </span>
      {open && (
        <span className="nopw-how">
          On the host: <code>bin/afs set-password</code> in the stack folder, then <code>docker compose up -d</code>.
        </span>
      )}
      <button
        className="icon-btn xs"
        aria-label="Dismiss"
        onClick={() => {
          lsSet('afs.noPwBannerHidden', true);
          setHidden(true);
        }}
      >
        <Icon name="x" size={11} />
      </button>
    </div>
  );
}

export async function signOut(everywhere = false) {
  try {
    await fetch(everywhere ? '/api/auth/logout-all' : '/api/auth/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
  } finally {
    location.reload();
  }
}

export function useAuthStatus() {
  const [st, setSt] = useState<AuthStatus | null>(null);
  useEffect(() => {
    void fetchStatus().then(setSt);
  }, []);
  return st;
}
