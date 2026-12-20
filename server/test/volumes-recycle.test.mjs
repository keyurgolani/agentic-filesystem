// Volumes, generalised: per-volume recycle strategies (.afs-recycle, Synology #recycle, the desktop
// Trash), writability from AFS_WRITABLE_VOLUMES only, the volume table, the host-mode fallback and the
// per-volume read-only check. Runs in its own process (it sets the environment before importing).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afs-vr-'));
const H = path.join(tmp, 'host');
for (const d of ['srv/media/a', 'srv/nas/media/x', 'srv/archive', 'home/me/Documents']) fs.mkdirSync(path.join(H, d), { recursive: true });
Object.assign(process.env, {
  HOST_ROOT: H,
  DATA_DIR: path.join(tmp, 'data'),
  AFS_VOLUMES: '/srv/media,/srv/nas/media,/srv/archive',
  AFS_WRITABLE_VOLUMES: '/srv/media,/srv/nas/media',
  AFS_RECYCLE: 'volume,/srv/nas=synology',
});
for (const k of ['NAS_ROOTS', 'AFS_WRITE_ROOTS', 'AFS_VOLUMES_LOCK', 'AFS_LOCKED']) delete process.env[k];
fs.mkdirSync(process.env.DATA_DIR);
const V = await import('../src/volumes.js');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const MI = [
  `22 1 8:2 / ${H} ro,relatime master:1 - ext4 /dev/sda2 rw`,
  `27 22 0:52 / ${H}/srv/nas/media ro,relatime - cifs //192.0.2.5/media rw`,
  `28 22 0:53 / ${H}/srv/media ro,relatime - xfs /dev/sdb1 rw`,
].join('\n');

test('writability comes from AFS_WRITABLE_VOLUMES only; the archive volume stays read-only', () => {
  assert.equal(V.isWritable('/srv/media/a/b.txt'), true);
  assert.equal(V.isWritable('/srv/nas/media/x'), true);
  assert.equal(V.isWritable('/srv/archive/old'), false);
  assert.equal(V.isWritable('/home/me/Documents'), false);
});

test('recycle: .afs-recycle on a plain volume, #recycle on the Synology share, per plan', () => {
  assert.deepEqual(V.recycleRules(), { def: 'volume', per: [['/srv/nas', 'synology']] });
  const a = V.recycleTarget('/srv/media/a/b.txt', '2026-11-21', 'p0123456789ab');
  assert.equal(a.path, '/srv/media/.afs-recycle/2026-11-21-p0123456789ab/a/b.txt');
  assert.equal(a.strategy, 'volume');
  const s = V.recycleTarget('/srv/nas/media/x/y.jpg', '2026-11-21', 'p0123456789ab');
  assert.equal(s.path, '/srv/nas/media/#recycle/agentic-filesystem-2026-11-21-p0123456789ab/x/y.jpg');
  assert.equal(V.trashFor('/srv/media/a').path, '/srv/media/.afs-recycle');
  assert.equal(V.inABin('/srv/media/.afs-recycle/2026-11-21-p1/a'), true);
  assert.equal(V.inABin('/srv/nas/media/#recycle/x'), true);
  assert.equal(V.inABin('/srv/media/a/recycle'), false);
  assert.throws(() => V.recycleRules('trash'), /unknown recycle strategy/);
});

test('the volume table maps host paths to container paths, with the recycle bin and move domain', () => {
  const t = V.volumeTable(['/srv/media', '/srv/nas/media', '/srv/archive']);
  const m = t.find((v) => v.host_path === '/srv/media');
  assert.equal(m.id, 'srv-media');
  assert.equal(m.container_path, H + '/srv/media');
  assert.equal(m.writable, true);
  assert.deepEqual(m.recycle, { strategy: 'volume', path: '/srv/media/.afs-recycle' });
  assert.match(m.move_domain, /^st_dev:\d+$/);
  assert.equal(t.find((v) => v.host_path === '/srv/archive').writable, false);
  assert.equal(t.find((v) => v.host_path === '/srv/nas/media').recycle.strategy, 'synology');
});

test('host mode falls back where the host can’t be mounted whole (no /host, Docker Desktop shares)', () => {
  assert.equal(V.hostModeUsable(MI).ok, true);
  assert.equal(V.hostModeUsable(`22 1 0:2 / ${H} ro - virtiofs mount0 rw`).ok, false);
  assert.match(V.hostModeUsable(`22 1 0:2 / ${H} ro - fakeowner mount0 rw`).reason, /Docker Desktop/);
  assert.match(V.hostModeUsable(`22 1 0:2 /x /elsewhere ro - ext4 /dev/sda rw`).reason, /not mounted/);
});

test('one read-only check per volume: the mount it sits on and every mount below it', () => {
  assert.deepEqual(V.writableMounts('/srv/media', MI), []);
  assert.deepEqual(V.writableMounts('/srv/media', MI.replace(`${H}/srv/media ro,`, `${H}/srv/media rw,`)), [`${H}/srv/media`]);
  assert.deepEqual(V.writableMounts('/srv/archive', MI.replace(`${H} ro,`, `${H} rw,`)), [H], 'archive sits on the writable root mount');
  assert.deepEqual(V.writableMounts('/srv/nas', MI + `\n29 27 0:54 / ${H}/srv/nas/media/sub rw - nfs4 nas:/x rw`), [`${H}/srv/nas/media/sub`]);
});
