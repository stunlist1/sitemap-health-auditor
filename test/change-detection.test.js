
import { startServer } from './fixture-server.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(new URL('..', import.meta.url).pathname);
const server = await startServer(0);
const base = 'http://127.0.0.1:' + server.address().port;
const dir = path.join(root, 'test', 'storage', 'changes-isolated');
fs.rmSync(dir, { recursive: true, force: true });
function run() {
  fs.mkdirSync(path.join(dir, 'key_value_stores', 'default'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'key_value_stores', 'default', 'INPUT.json'), JSON.stringify({ startUrls: [base], mode: 'extract' }));
  fs.rmSync(path.join(dir, 'datasets'), { recursive: true, force: true });
  return new Promise((res) => {
    const ch = spawn('node', ['src/main.js'], { cwd: root, env: { ...process.env, CRAWLEE_STORAGE_DIR: dir, ALLOW_PRIVATE_HOSTS_FOR_TESTS: '1' } });
    ch.stdout.on('data', () => {}); ch.stderr.on('data', () => {});
    ch.on('close', (code) => {
      const ds = path.join(dir, 'datasets', 'default');
      const rows = fs.readdirSync(ds).filter((f) => /^\d+\.json$/.test(f)).sort().map((f) => JSON.parse(fs.readFileSync(path.join(ds, f), 'utf8')));
      res({ code, rows, summary: JSON.parse(fs.readFileSync(path.join(dir, 'key_value_stores', 'default', 'SUMMARY'), 'utf8')) });
    });
  });
}
const r1 = await run();
const snapDir = path.join(dir, 'key_value_stores', 'sitemap-health-snapshots');
const snaps = fs.readdirSync(snapDir).filter((f) => f.startsWith('site-') && !f.includes('metadata'));
const sp = path.join(snapDir, snaps[0]);
const snap = JSON.parse(fs.readFileSync(sp, 'utf8'));
snap.urls = snap.urls.filter((u) => !u.endsWith('/plain-a')).concat([base + '/old-removed-page']);
fs.writeFileSync(sp, JSON.stringify(snap));
const r2 = await run();
const r3 = await run();
server.close();
const checks = [
  ['run 1 baseline saved', r1.code === 0 && snaps.length === 1 && r1.summary.sites[0].changes?.note?.startsWith('First run')],
  ['run 2 marks previously missing URL as added', r2.rows.find((r) => r.url.endsWith('/plain-a'))?.change === 'added'],
  ['run 2 reports removed URL uncharged', r2.rows.some((r) => r.record_type === 'removed_url' && r.url.endsWith('/old-removed-page') && r.billable === false)],
  ['run 2 other URLs unchanged', r2.rows.find((r) => r.url.endsWith('/ok'))?.change === 'unchanged'],
  ['run 3 stable: nothing added or removed', r3.summary.totals.added_since_last_run === 0 && r3.summary.totals.removed_since_last_run === 0],
];
let fail = 0;
for (const [l, ok] of checks) { if (!ok) fail++; console.log((ok ? 'PASS ' : 'FAIL ') + l); }
console.log((checks.length - fail) + '/' + checks.length + ' change-detection checks passed');
console.log('run2 changes:', JSON.stringify(r2.summary.sites[0].changes));
