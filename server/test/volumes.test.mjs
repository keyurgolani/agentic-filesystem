// Volumes: discovery from mountinfo, the recursive read-only check, the places for each mode,
// settings refusals and the .env lock, Trash locations, write rules, content protection, and the
// listing rules (hidden dot-folders, excluded paths, read-only places) on the real server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-vol-'));
const HOST = path.join(tmp, 'host');
for (const d of ['home/me/.config/app', 'home/me/.local/share/Trash/files', 'home/me/Documents', 'mnt/data/stuff', 'srv/nas/media/x', 'etc'])
  fs.mkdirSync(path.join(HOST, d), { recursive: true });
fs.writeFileSync(path.join(HOST, 'home/me/.config/app/settings.json'), '{}');
fs.writeFileSync(path.join(HOST, 'home/me/Documents/a.txt'), 'hello');
fs.writeFileSync(path.join(HOST, 'home/me/.bashrc'), 'x');
Object.assign(process.env, {
  HOST_ROOT: HOST,
  DATA_DIR: path.join(tmp, 'data'),
  NAS_ROOTS: '/srv/nas/media',
  AFS_HOME_ROOTS: '/home,/srv/nas/homes',
  AFS_DATA_HOST: '/home/me/stacks/afs/data',
  AFS_PROTECTED: '/mnt/data/private',
});
fs.mkdirSync(process.env.DATA_DIR);
const V = await import('../src/volumes.js');
const { isSensitivePath } = await import('../src/paths.js');

const H = HOST;
const MOUNTINFO = [
  `22 1 8:2 / ${H} ro,relatime master:1 - ext4 /dev/sda2 rw`,
  `23 22 0:21 / ${H}/proc ro,nosuid - proc proc rw`,
  `24 22 8:1 / ${H}/boot/efi ro,relatime - vfat /dev/sda1 rw`,
  `25 22 8:17 / ${H}/mnt/data ro,relatime - ext4 /dev/sdb1 rw`,
  `26 22 0:40 / ${H}/srv/nas/media ro,relatime - autofs systemd-1 rw`,
  `27 26 0:52 / ${H}/srv/nas/media ro,relatime - cifs //192.0.2.5/media rw`,
  `28 22 0:60 / ${H}/var/lib/docker/overlay2/abc/merged ro - overlay overlay rw`,
  `29 22 7:3 / ${H}/snap/core/1 ro - squashfs /dev/loop3 ro`,
  `30 22 0:70 / ${H}/media/usb ro - exfat /dev/sdc1 rw`,
  `31 1 0:80 / /data rw - ext4 /dev/sda2 rw`,
].join('\n');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('discovery: real disks and shares only, the automount replaced by its share, system and excluded paths left out', () => {
  const v = V.discover(MOUNTINFO);
  assert.deepEqual(
    v.map((x) => [x.path, x.fstype, x.network]),
    [
      ['/', 'ext4', false],
      ['/media/usb', 'exfat', false],
      ['/mnt/data', 'ext4', false],
      ['/srv/nas/media', 'cifs', true],
    ],
  );
});

test('read-only check is recursive: one writable mount under the host mount fails it', () => {
  assert.equal(V.hostReadOnly(MOUNTINFO), true);
  assert.equal(V.hostReadOnly(MOUNTINFO + `\n40 22 8:33 / ${H}/mnt/disk2 rw,relatime - ext4 /dev/sdd1 rw`), false);
  assert.equal(V.hostReadOnly(''), false, 'no host mount at all is not "read-only"');
  assert.equal(V.hostReadOnly(MOUNTINFO + `\n41 22 0:5 net:[1] ${H}/run/docker/netns/x rw master:9 - nsfs nsfs rw`), true, 'runtime mounts carry no files');
  assert.equal(V.hostReadOnly(MOUNTINFO + `\n42 22 0:90 / ${H}/srv/nas/homes rw,relatime - cifs //192.0.2.5/homes rw`), false, 'a share mounted later, writable');
  // Docker Desktop: no / mount, only folder shares (fakeowner over virtiofs on macOS); they carry files and are checked.
  const DD = `50 40 0:120 /Users/me/Pictures ${H}/Users/me/Pictures ro,relatime - fakeowner fakeowner rw`;
  assert.equal(V.hostReadOnly(DD), true, 'a Docker Desktop folder share mounted read-only');
  assert.equal(V.hostReadOnly(DD.replace(' ro,relatime', ' rw,relatime')), false, 'a Docker Desktop folder share mounted writable');
});

test('places: folders mode lists the folders; all volumes opens the root filesystem at /home', () => {
  const vols = V.discover(MOUNTINFO);
  assert.deepEqual(V.rootsFor({ mode: 'folders', folders: ['/srv/nas/media', '/', '/proc/x', '/home/me/'] }, vols), ['/srv/nas/media', '/home/me']);
  assert.deepEqual(V.rootsFor({ mode: 'all', folders: [] }, vols), ['/home', '/media/usb', '/mnt/data', '/srv/nas/media']);
});

test('settings: system paths, / and missing folders are refused; saving writes volumes.json for the worker', () => {
  for (const bad of [{ mode: 'folders', folders: ['/'] }, { mode: 'folders', folders: ['/etc'] }, { mode: 'folders', folders: ['/proc'] }, { mode: 'folders', folders: ['rel/x'] }, { mode: 'folders', folders: ['/mnt/../etc'] }, { mode: 'folders', folders: ['/mnt/nope'] }, { mode: 'folders', folders: [] }])
    assert.throws(() => V.saveSettings(bad), undefined, JSON.stringify(bad));
  const s = V.saveSettings({ mode: 'folders', folders: ['/srv/nas/media', '/home/me/Documents'] });
  assert.deepEqual(s.roots, ['/srv/nas/media', '/home/me/Documents']);
  assert.deepEqual(JSON.parse(fs.readFileSync(V.VOLUMES_FILE, 'utf8')).roots, s.roots);
  assert.equal(V.readSettings().mode, 'folders');
});

test('Trash: #recycle on a share, the home Trash in a home, .Trash-<uid> on another disk', () => {
  const vols = V.discover(MOUNTINFO);
  assert.equal(V.trashFor('/srv/nas/media/x/y.jpg', vols).path, '/srv/nas/media/#recycle');
  assert.equal(V.trashFor('/home/me/Documents/a.txt', vols).path, '/home/me/.local/share/Trash');
  assert.equal(V.trashFor('/mnt/data/stuff/b', vols).path, '/mnt/data/.Trash-1000');
  assert.equal(V.trashFor('/media/usb/c', vols).path, '/media/usb/.Trash-1000');
});

test('write rules: only the NAS shares unless AFS_WRITE_ROOTS adds a place', () => {
  assert.equal(V.isWritable('/srv/nas/media/x'), true);
  assert.equal(V.isWritable('/mnt/data/stuff'), false);
  process.env.AFS_WRITE_ROOTS = '/mnt/data';
  assert.equal(V.isWritable('/mnt/data/stuff'), true);
  delete process.env.AFS_WRITE_ROOTS;
});

test('content protection: /root, /etc, home dot-folders (not the Trash), the app data folder, AFS_PROTECTED', () => {
  for (const p of [
    '/root/notes.txt',
    '/etc/passwd',
    '/etc/ssl/private/x.pem',
    '/home/me/.config/app/settings.json',
    '/home/me/.bashrc',
    '/home/me/.mozilla/firefox/x/places.sqlite',
    '/home/me/projects/.git/config',
    '/srv/nas/homes/bob/.ssh/id_rsa',
    '/srv/nas/homes/bob/.bash_history',
    '/home/me/stacks/afs/data/app.db',
    '/home/me/stacks/afs/data/thumbs/ab.webp',
    '/mnt/data/private/scan.pdf',
    '/home/me/stacks/other/.env',
  ])
    assert.equal(isSensitivePath(p), true, p);
  for (const p of ['/home/me/Documents/a.txt', '/home/me/.local/share/Trash/files/old.jpg', '/mnt/data/.Trash-1000/files/x.pdf', '/srv/nas/homes/bob/Photos/a.jpg', '/mnt/data/stuff/report.pdf'])
    assert.equal(isSensitivePath(p), false, p);
});

// ---------------------------------------------------------------- the real server, folders mode

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test('server: dot-folders hidden outside the shares, excluded paths refused, writes refused on read-only places', async () => {
  const data = path.join(tmp, 'data2');
  fs.mkdirSync(data);
  const port = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', new URL('../src/index.js', import.meta.url).pathname], {
    env: { PATH: process.env.PATH, HOST_ROOT: HOST, DATA_DIR: data, NAS_ROOTS: '/srv/nas/media', AFS_VOLUME_FOLDERS: '/srv/nas/media,/home/me', AFS_VOLUME_MODE: 'folders', AFS_VOLUMES_LOCK: '1', PORT: String(port), CRAWL_TIME: '04:44', WORKER_URL: 'http://127.0.0.1:9' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(base + '/api/health')).status) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    const h = { Host: `127.0.0.1:${port}`, Origin: base };
    const list = async (p, hidden = false) => (await fetch(`${base}/api/list?path=${encodeURIComponent(p)}${hidden ? '&hidden=1' : ''}`, { headers: h })).json();
    const home = await list('/home/me');
    assert.deepEqual(home.entries.map((e) => e.name).sort(), ['Documents'], log);
    assert.equal(home.hiddenCount, 3);
    assert.deepEqual((await list('/home/me', true)).entries.map((e) => e.name).sort(), ['.bashrc', '.config', '.local', 'Documents']);
    const preview = await fetch(`${base}/api/file?path=${encodeURIComponent('/home/me/.config/app/settings.json')}`, { headers: h });
    assert.equal(preview.status, 403, 'listed, never served');
    assert.equal((await fetch(`${base}/api/list?path=/etc`, { headers: h })).status, 403);
    const v = await (await fetch(`${base}/api/volumes`, { headers: h })).json();
    assert.equal(v.locked, true);
    assert.deepEqual(v.roots, ['/srv/nas/media', '/home/me']);
    const r = await fetch(`${base}/api/threads`, {
      method: 'POST',
      headers: { ...h, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '', action: { type: 'trash', sources: ['/home/me/Documents/a.txt'] } }),
    });
    assert.equal(r.status, 403, 'home is a read-only place');
    assert.match((await r.json()).error, /read-only place/);
    const save = await fetch(`${base}/api/volumes`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'all' }) });
    assert.equal(save.status, 409, 'locked by .env');
  } finally {
    child.kill('SIGTERM');
  }
});
