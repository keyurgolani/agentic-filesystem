// Home's statistics (WP-H1), computed in a worker thread so the server never blocks on a big index: space by kind
// per place, and a quick scan of likely folders for "Where should we start?" (loose files, same-size files, photo
// density). Read-only connections to the per-volume index files; every query is capped.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const { shards, candidates: extra = [], names, maxScan = 200_000 } = workerData;
const KIND_GROUP = { video: 'video', image: 'photos', code: 'code', doc: 'docs', audio: 'audio', archive: 'archives' };
const out = { places: {}, folders: [], at: Date.now() };

for (const s of shards) {
  let db;
  try {
    db = new DatabaseSync(s.dbFile, { readOnly: true });
  } catch {
    continue;
  }
  try {
    for (const root of s.roots) {
      const base = root === '/' ? '/' : root + '/';
      const end = root === '/' ? '0' : root + '0';
      const kinds = {};
      for (const r of db.prepare(`SELECT kind, sum(size) AS b FROM (SELECT kind, size FROM entries WHERE path >= ? AND path < ? AND is_dir = 0 LIMIT ${maxScan * 5}) GROUP BY kind`).all(base, end)) {
        const g = KIND_GROUP[r.kind] ?? 'other';
        kinds[g] = (kinds[g] ?? 0) + (r.b ?? 0);
      }
      out.places[root] = kinds;
    }
    // Likely folders: well-known names a few levels down, plus what the page asked about (favorites).
    const found = db
      .prepare(`SELECT path, depth FROM entries WHERE is_dir = 1 AND depth <= 5 AND lower(name) IN (${names.map(() => '?').join(',')}) LIMIT 60`)
      .all(...names.map((n) => n.toLowerCase()))
      .map((r) => r.path)
      .filter((p) => !/\/[.#@]/.test(p));
    const mine = extra.filter((p) => s.roots.some((r) => p === r || p.startsWith(r === '/' ? '/' : r + '/')));
    for (const folder of [...new Set([...found, ...mine])].slice(0, 40)) out.folders.push(scan(db, folder));
  } catch (e) {
    out.error = String(e.message || e);
  } finally {
    db.close();
  }
}
parentPort.postMessage(out);

function scan(db, folder) {
  const row = db.prepare('SELECT id, total_size, file_count FROM entries WHERE path = ?').get(folder);
  const kids = row ? db.prepare('SELECT name, is_dir, size, kind, mtime FROM entries WHERE parent_id = ?').all(row.id) : [];
  const loose = kids.filter((k) => !k.is_dir).length;
  const sub = folder + '/';
  const end = folder + '0';
  const files = db.prepare(`SELECT size, kind, mtime FROM entries WHERE path >= ? AND path < ? AND is_dir = 0 LIMIT ${maxScan}`).all(sub, end);
  const bySize = new Map();
  let images = 0;
  let installers = 0;
  let docs = 0;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const f of files) {
    if (f.size >= 64 * 1024) bySize.set(f.size, (bySize.get(f.size) ?? 0) + 1);
    if (f.kind === 'image' && f.size >= 150_000) {
      images++;
      if (f.mtime) {
        const y = new Date(f.mtime).getFullYear();
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
    if (f.kind === 'doc') docs++;
  }
  for (const k of kids) if (!k.is_dir && /\.(dmg|exe|msi|pkg|deb|rpm|appimage)$/i.test(k.name)) installers++;
  let dupGroups = 0;
  let dupBytes = 0;
  for (const [size, n] of bySize) {
    if (n > 1) {
      dupGroups++;
      dupBytes += size * (n - 1);
    }
  }
  return {
    path: folder, files: row?.file_count ?? files.length, bytes: row?.total_size ?? null, loose, subfolders: kids.length - loose, images, docs, installers,
    dup_groups: dupGroups, dup_bytes: dupBytes, years: Number.isFinite(minY) ? [minY, maxY] : null, capped: files.length >= maxScan,
  };
}
