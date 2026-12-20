// Process settings. Typed keys come from settings.js (schemas/config.v1.json: defaults <
// environment < UI); PORT, DATA_DIR and PUBLIC_DIR are wiring set by the image and compose.
import { settings } from './settings.js';
import { effectiveRoots } from './volumes.js';

export { settings };
const int = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const config = {
  port: int(process.env.PORT, 8080),
  dataDir: process.env.DATA_DIR || '/data',
  publicDir: process.env.PUBLIC_DIR || new URL('../public', import.meta.url).pathname,
  // The places the app may read: the configured volumes, or the volumes chosen in Settings.
  roots: effectiveRoots(),
  // Hidden from listings unless ?hidden=1. #recycle stays visible on purpose.
  hiddenNames: new Set(settings.get('volumes.hidden_names')),
  // Never descended into by the crawler.
  crawlSkip: new Set(settings.get('volumes.crawl_skip')),
  get crawlConcurrency() {
    return settings.get('index.concurrency');
  },
  get crawlTime() {
    return settings.get('index.schedule');
  },
  get crawlMaxAgeHours() {
    return settings.get('index.max_age_h');
  },
  listStatConcurrency: int(process.env.LIST_STAT_CONCURRENCY, 48),
  textPreviewMaxBytes: int(process.env.TEXT_PREVIEW_MAX_BYTES, 10 * 1024 * 1024),
  thumbMaxInputBytes: int(process.env.THUMB_MAX_INPUT_BYTES, 80 * 1024 * 1024),
  thumbConcurrency: int(process.env.THUMB_CONCURRENCY, 2),
};
