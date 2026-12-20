// 256 px webp thumbnails, cached under /data/thumbs. Reads the NAS only.
import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { HttpError } from './paths.js';

sharp.cache(false);
sharp.concurrency(2);

const dir = path.join(config.dataDir, 'thumbs');
const inflight = new Map();
let running = 0;
const waiting = [];

async function slot(fn) {
  if (running >= config.thumbConcurrency) await new Promise((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/** Returns the cached thumbnail file path, creating it if needed. */
export async function thumbnail(real, size) {
  const s = await fs.stat(real);
  if (!s.isFile()) throw new HttpError(400, 'not a file');
  if (s.size > config.thumbMaxInputBytes) throw new HttpError(413, 'image too large to thumbnail');
  const key = crypto.createHash('sha1').update(`${real}|${s.mtimeMs}|${s.size}|${size}`).digest('hex');
  const file = path.join(dir, key.slice(0, 2), key + '.webp');
  const fail = file + '.fail';
  try {
    await fs.access(file);
    return file;
  } catch {}
  try {
    await fs.access(fail);
    throw new HttpError(415, 'cannot thumbnail this image');
  } catch (e) {
    if (e instanceof HttpError) throw e;
  }
  if (inflight.has(key)) return inflight.get(key);
  const p = slot(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    try {
      await sharp(real, { failOn: 'none', limitInputPixels: 268_000_000, sequentialRead: true })
        .rotate()
        .resize(size, size, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: size > 256 ? 82 : 74, effort: 3 })
        .toFile(tmp);
      await fs.rename(tmp, file);
      return file;
    } catch {
      await fs.rm(tmp, { force: true });
      await fs.writeFile(fail, '');
      throw new HttpError(415, 'cannot thumbnail this image');
    }
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Delete cached thumbnails not written for `days` days (they are re-made on demand). */
export async function pruneThumbs(days = Number(process.env.THUMB_MAX_AGE_DAYS) || 60) {
  const cutoff = Date.now() - days * 86_400_000;
  let removed = 0;
  let subdirs = [];
  try {
    subdirs = await fs.readdir(dir);
  } catch {
    return 0;
  }
  for (const sub of subdirs) {
    const d = path.join(dir, sub);
    let files = [];
    try {
      files = await fs.readdir(d);
    } catch {
      continue;
    }
    for (const f of files) {
      const p = path.join(d, f);
      try {
        const s = await fs.stat(p);
        if (s.mtimeMs < cutoff || f.endsWith('.tmp')) {
          await fs.rm(p, { force: true });
          removed++;
        }
      } catch {}
    }
  }
  return removed;
}
