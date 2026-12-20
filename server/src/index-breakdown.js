// A folder's recursive breakdown by kind (Claude-first wave 1: the inspector's "What's inside" and Home's place meters),
// computed in a worker thread from the per-volume index so the server never blocks on a big folder. Read-only.
//   bands   the inspector's groups (pdf, doc, sheet, image, video, audio, code, archive, subtitle, other), by extension
//   kinds   Home's groups (video, photos, code, docs, audio, archives, other), by the index's kind
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

// The same groups as web/src/icons.tsx bandOf (EXT_BAND first, then the index's kind).
const EXT_BAND = {
  pdf: 'pdf', doc: 'doc', docx: 'doc', odt: 'doc', rtf: 'doc', pages: 'doc', key: 'doc', epub: 'doc',
  xls: 'sheet', xlsx: 'sheet', csv: 'sheet', ods: 'sheet', numbers: 'sheet', tsv: 'sheet',
  zip: 'archive', rar: 'archive', '7z': 'archive', tar: 'archive', gz: 'archive', tgz: 'archive', bz2: 'archive', xz: 'archive', dmg: 'archive', pkg: 'archive', exe: 'archive', msi: 'archive', iso: 'archive', deb: 'archive', apk: 'archive',
  ppt: 'video', pptx: 'video', odp: 'video',
  md: 'other', txt: 'other', log: 'other',
};
const KIND_BAND = new Set(['video', 'audio', 'image', 'subtitle', 'doc', 'archive', 'code']);
const KIND_GROUP = { video: 'video', image: 'photos', code: 'code', doc: 'docs', audio: 'audio', archive: 'archives' };

const { dbFile, path: p, maxRows = 5_000_000, budgetMs = 20_000 } = workerData;
const out = { path: p, files: 0, bytes: 0, bands: {}, kinds: {}, folders: 0, capped: false, ms: 0 };
const t0 = Date.now();
let db;
try {
  db = new DatabaseSync(dbFile, { readOnly: true });
  const base = p === '/' ? '/' : p + '/';
  const end = p === '/' ? '0' : p + '0';
  out.folders = db.prepare('SELECT count(*) AS n FROM entries WHERE path >= ? AND path < ? AND is_dir = 1').get(base, end).n;
  const st = db.prepare('SELECT name, size, kind FROM entries WHERE path >= ? AND path < ? AND is_dir = 0');
  let n = 0;
  for (const r of st.iterate(base, end)) {
    const size = r.size ?? 0;
    const dot = r.name.lastIndexOf('.');
    const ext = dot > 0 ? r.name.slice(dot + 1).toLowerCase() : '';
    const band = EXT_BAND[ext] ?? (KIND_BAND.has(r.kind) ? r.kind : 'other');
    const b = (out.bands[band] ??= { files: 0, bytes: 0 });
    b.files++;
    b.bytes += size;
    const g = KIND_GROUP[r.kind] ?? 'other';
    out.kinds[g] = (out.kinds[g] ?? 0) + size;
    out.files++;
    out.bytes += size;
    if (++n >= maxRows || (n % 50_000 === 0 && Date.now() - t0 > budgetMs)) {
      out.capped = true;
      break;
    }
  }
} catch (e) {
  out.error = String(e.message || e);
} finally {
  db?.close();
}
out.ms = Date.now() - t0;
parentPort.postMessage(out);
