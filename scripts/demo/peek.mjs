// Quick screenshots of a few routes on the demo instance, for design passes (not part of the checks).
//   node scripts/demo/peek.mjs <out dir> <name>=<hash route> ... [--dark] [--phone] [--rail] [--orgs]
import fs from 'node:fs';
import path from 'node:path';
import { openPage, login } from '../ui/cdp.mjs';

const BASE = process.env.AFS_TEST_URL || 'http://localhost:10991';
const [out, ...rest] = process.argv.slice(2);
const dark = rest.includes('--dark');
const phone = rest.includes('--phone');
fs.mkdirSync(out, { recursive: true });
const p = await openPage();
await login(p, BASE);
if (phone) await p.size(390, 844, true, true);
else await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
if (rest.includes('--orgs')) console.log(await p.eval(`fetch('/api/v1/organizations').then((r) => r.json()).then((d) => d.organizations.map((o) => [o.id, o.title, o.state, o.stage].join(' ')).join('\\n'))`));
for (const a of rest.filter((x) => !x.startsWith('--'))) {
  const i = a.indexOf('=');
  const name = a.slice(0, i);
  const route = a.slice(i + 1);
  await p.goto(BASE + '/api/health');
  await p.eval(`localStorage.setItem('nasb.theme', '${dark ? 'dark' : 'light'}'); localStorage.setItem('afs.welcome.v2', '1'); localStorage.setItem('afs.tidy.hint', '1'); localStorage.setItem('afs.v2.sidebar.collapsed', '${rest.includes('--rail') ? 'true' : 'false'}'); 1`);
  await p.goto(BASE + '/' + route);
  await p.wait(2500);
  await p.shot(path.join(out, `${name}${dark ? '-dark' : ''}.png`));
  console.log('wrote', name);
}
await p.close();
process.exit(0);
