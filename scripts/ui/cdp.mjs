// A minimal Chrome DevTools Protocol driver (no dependencies; Node 22+ WebSocket) for the UI checks.
// CDP_PORT: a Chrome started with --remote-debugging-port (for example the alpine-chrome image, see check.mjs).
import fs from 'node:fs';

const PORT = process.env.CDP_PORT || 9222;

export async function openPage() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
  const t = await res.json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  const logs = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    } else if (msg.method) {
      if (msg.method === 'Runtime.consoleAPICalled') logs.push(msg.params.type + ': ' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
      if (msg.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION: ' + JSON.stringify(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      (listeners.get(msg.method) || []).forEach((fn) => fn(msg.params));
    }
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = ++id;
      const timer = setTimeout(() => rej(new Error('CDP timeout: ' + method + ' ' + JSON.stringify(params).slice(0, 120))), 15000);
      pending.set(i, { res: (v) => (clearTimeout(timer), res(v)), rej: (e) => (clearTimeout(timer), rej(e)) });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const on = (method, fn) => listeners.set(method, [...(listeners.get(method) || []), fn]);
  const once = (method) => new Promise((r) => on(method, r));
  await send('Page.enable');
  await send('Runtime.enable');
  // A background tab gets no animation frames: bring it to the front so motion (and its absence) is real.
  await send('Page.bringToFront').catch(() => {});
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  const page = {
    send,
    on,
    logs,
    async size(w, h, mobile = false, touch = false) {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await send('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    },
    /** Touch input (needs size(..., touch = true) before the page loads): a tap, a long press, a swipe. */
    async touch(type, x, y) {
      await send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
    },
    async tap(x, y) {
      await page.touch('touchStart', x, y);
      await page.wait(40);
      await page.touch('touchEnd', x, y);
    },
    async longPress(x, y, ms = 700) {
      await page.touch('touchStart', x, y);
      await page.wait(ms);
      await page.touch('touchEnd', x, y);
    },
    async swipe(x1, y1, x2, y2, steps = 10, ms = 220) {
      await page.touch('touchStart', x1, y1);
      for (let i = 1; i <= steps; i++) {
        await page.wait(ms / steps);
        await page.touch('touchMove', x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps);
      }
      await page.touch('touchEnd', x2, y2);
    },
    async dark(on) {
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: on ? 'dark' : 'light' }] });
    },
    async goto(url) {
      const loaded = once('Page.loadEventFired');
      await send('Page.navigate', { url });
      await loaded;
    },
    async reload() {
      const loaded = once('Page.loadEventFired');
      await send('Page.reload', {});
      await loaded;
    },
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    async wait(ms) {
      await new Promise((r) => setTimeout(r, ms));
    },
    async waitFor(expr, timeout = 8000) {
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        if (await page.eval(expr).catch(() => false)) return true;
        await page.wait(100);
      }
      throw new Error('timeout waiting for ' + expr);
    },
    async rect(sel) {
      return page.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, left: r.left, top: r.top }; })()`);
    },
    async mouse(type, x, y, opts = {}) {
      await send('Input.dispatchMouseEvent', { type, x, y, button: opts.button ?? 'left', buttons: opts.buttons ?? (type === 'mouseReleased' ? 0 : 1), clickCount: opts.clickCount ?? 1, modifiers: opts.modifiers ?? 0 });
    },
    async click(x, y, opts = {}) {
      await page.mouse('mouseMoved', x, y, { ...opts, buttons: 0 });
      await page.mouse('mousePressed', x, y, opts);
      await page.mouse('mouseReleased', x, y, opts);
    },
    async clickSel(sel, opts = {}) {
      const r = await page.rect(sel);
      if (!r) throw new Error('no element ' + sel);
      await page.click(r.x, r.y, opts);
      return r;
    },
    async key(key, opts = {}) {
      const map = { Enter: 13, Escape: 27, ' ': 32, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Backspace: 8, a: 65, F2: 113, F10: 121, Tab: 9, Home: 36, End: 35, ContextMenu: 93 };
      const code = map[key] ?? key.charCodeAt(0);
      const text = key.length === 1 ? key : key === 'Enter' ? '\r' : undefined;
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key, windowsVirtualKeyCode: code, modifiers: opts.modifiers ?? 0, text: opts.modifiers ? undefined : text });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code, modifiers: opts.modifiers ?? 0 });
    },
    async type(text) {
      await send('Input.insertText', { text });
    },
    async shot(file) {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    },
    async close() {
      ws.close();
      await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`).catch(() => {});
    },
  };
  return page;
}

export const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

/** Sign in on a test instance: AFS_TEST_URL and the throwaway password in the file AFS_TEST_PASSWORD_FILE. */
export async function login(p, base = process.env.AFS_TEST_URL || 'http://localhost:10991') {
  const pw = fs.readFileSync(process.env.AFS_TEST_PASSWORD_FILE, 'utf8').trim();
  await p.goto(base + '/api/health');
  const ok = await p.eval(`fetch('/api/auth/login', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({password: ${JSON.stringify(pw)}, remember: true})}).then(r => r.status)`);
  if (ok !== 200) throw new Error('login failed ' + ok);
}
