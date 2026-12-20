// Run the indexer in this process, wait until it is idle (and done migrating), run the queries in
// QUERIES (JSON), print {status, results} as JSON. Used by index-per-volume.test.mjs.
const ix = await import('../../src/indexer.js');
ix.startIndexer();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
for (;;) {
  const st = ix.indexStatus();
  if (st.state === 'idle' && st.lastFullAt && !st.migration) break;
  if (Date.now() - t0 > 30_000) break;
  await sleep(100);
}
await sleep(200);
const queries = JSON.parse(process.env.QUERIES || '[]');
const results = queries.map((q) => ix.search(q).map((r) => r.path).sort());
const st = ix.indexStatus();
process.stdout.write(JSON.stringify({ status: { layout: st.layout, items: st.items, switchedAt: st.switchedAt ?? null, volumes: st.volumes.map((v) => v.id) }, results, entry: ix.indexEntry(process.env.ENTRY || '/') }) + '\n');
process.exit(0);
