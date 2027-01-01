
import { startServer } from './fixture-server.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const server = await startServer(0);
const base = 'http://127.0.0.1:' + server.address().port;
const results = [];

async function run(name, input, storageDir) {
  const dir = path.join(root, 'test', 'storage', storageDir || name);
  if (!storageDir) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'key_value_stores', 'default'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'key_value_stores', 'default', 'INPUT.json'), JSON.stringify(input));
  const t0 = Date.now();
  const r = await new Promise((resolve) => {
    const ch = spawn('node', ['src/main.js'], { cwd: root, env: { ...process.env, CRAWLEE_STORAGE_DIR: dir, ALLOW_PRIVATE_HOSTS_FOR_TESTS: '1', APIFY_CLI_DISABLE_TELEMETRY: '1' } });
    let stderr = '';
    ch.stderr.on('data', (d) => { stderr += d; });
    ch.stdout.on('data', () => {});
    const timer = setTimeout(() => ch.kill('SIGKILL'), 180000);
    ch.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stderr }); });
  });
  const dsDir = path.join(dir, 'datasets', 'default');
  const rows = fs.existsSync(dsDir) ? fs.readdirSync(dsDir).filter((f) => f.endsWith('.json') && !f.startsWith('__')).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dsDir, f), 'utf8'))) : [];
  const sumPath = path.join(dir, 'key_value_stores', 'default', 'SUMMARY');
  const summary = fs.existsSync(sumPath) ? JSON.parse(fs.readFileSync(sumPath, 'utf8')) : null;
  const out = { name, exit: r.status, ms: Date.now() - t0, rows, summary, stderr: r.stderr };
  results.push(out);
  return out;
}

const checks = [];
const check = (label, cond, detail = '') => { checks.push({ label, pass: !!cond, detail }); };

// 1. Audit mode on fixture with gzip index, text sitemap, duplicates, issues.
const a = await run('audit', { startUrls: [base + '/'], maxRetries: 3 });
const byUrl = Object.fromEntries(a.rows.map((r) => [r.url.replace(base, ''), r]));
check('audit exits 0', a.exit === 0, a.stderr.slice(-500));
check('audit found 14 unique URLs (duplicate removed)', a.summary?.totals.urls_found === 14, 'found=' + a.summary?.totals.urls_found);
check('ok page indexable, only issue is http fixture URL', byUrl['/ok']?.indexable === true && JSON.stringify(byUrl['/ok']?.issues) === '["http_url_in_sitemap"]', JSON.stringify(byUrl['/ok']?.issues));
check('meta noindex detected', byUrl['/noindex']?.issues.includes('noindex'));
check('x-robots-tag noindex detected', byUrl['/xrobots']?.issues.includes('noindex'));
check('redirect detected', byUrl['/redirect']?.issues.includes('redirect') && byUrl['/redirect']?.status_code === 200, JSON.stringify(byUrl['/redirect']?.redirect_chain));
check('404 detected', byUrl['/broken']?.issues.includes('not_found'));
check('410 detected', byUrl['/gone']?.issues.includes('gone'));
check('500 detected', byUrl['/error']?.issues.includes('server_error'));
check('canonical to other URL detected', byUrl['/canonical-other']?.issues.includes('canonical_to_other_url'));
check('robots.txt disallow detected', byUrl['/private/secret']?.issues.includes('blocked_by_robots_txt'));
check('robots.txt Allow overrides Disallow', byUrl['/private/ok'] && !byUrl['/private/ok'].issues.includes('blocked_by_robots_txt'), JSON.stringify(byUrl['/private/ok']?.issues));
check('missing canonical + title flagged', byUrl['/no-canonical']?.issues.includes('missing_canonical') && byUrl['/no-canonical']?.issues.includes('missing_title'));
check('plain-text sitemap parsed', !!byUrl['/plain-a']);
check('redirect loop handled', byUrl['/loop'] && (byUrl['/loop'].issues.includes('too_many_redirects') || byUrl['/loop'].issues.includes('redirect')), JSON.stringify(byUrl['/loop']?.issues));
check('429 retried then succeeded', byUrl['/flaky']?.status_code === 200, JSON.stringify(byUrl['/flaky']));
check('charged audited count equals reachable rows', a.summary?.charged_events['sitemap-url-audited'] === a.rows.filter((r) => r.billable).length, JSON.stringify(a.summary?.charged_events));
check('lastmod captured', byUrl['/ok']?.lastmod === '2026-12-01');
check('broken child sitemap recorded', a.summary?.sites[0]?.sitemap_files.some((f) => f.sitemap_url.endsWith('/missing-child.xml') && f.error), JSON.stringify(a.summary?.sites[0]?.sitemap_files));

// 2. Extract mode
const ex = await run('extract', { startUrls: [{ url: base + '/sitemap_index.xml' }], mode: 'extract' });
check('extract exits 0', ex.exit === 0);
check('extract charges sitemap-url-found', ex.summary?.charged_events['sitemap-url-found'] === 14 && ex.summary?.charged_events['sitemap-url-audited'] === 0, JSON.stringify(ex.summary?.charged_events));
check('extract rows have no status', ex.rows.every((r) => r.record_type === 'sitemap_url' && r.status_code === undefined));

// 3. onlyIssues
const oi = await run('onlyissues', { startUrls: [base], onlyIssues: true });
check('onlyIssues outputs only error/warning rows but charges all audited', oi.rows.length > 0 && oi.rows.every((r) => r.severity === 'error' || r.severity === 'warning') && oi.summary?.charged_events['sitemap-url-audited'] === 14, 'rows=' + oi.rows.length + ' charged=' + JSON.stringify(oi.summary?.charged_events));

// 4. filters
const fl = await run('filter', { startUrls: [base], urlContains: ['/private/'], mode: 'extract' });
check('urlContains filter', fl.rows.length === 2, 'rows=' + fl.rows.length);
const fx = await run('filter-regex', { startUrls: [base], excludeUrlPatterns: ['/private/'], mode: 'extract' });
check('excludeUrlPatterns filter', fx.rows.length === 12, 'rows=' + fx.rows.length);

// 5. change detection: second run on same storage sees baseline; simulate change by editing snapshot.
const c1 = await run('changes', { startUrls: [base], mode: 'extract' }, 'changes');
const snapDir = path.join(root, 'test', 'storage', 'changes', 'key_value_stores', 'sitemap-health-snapshots');
const snapFiles = fs.existsSync(snapDir) ? fs.readdirSync(snapDir).filter((f) => f.startsWith('site-') && !f.includes('metadata')) : [];
check('snapshot saved', snapFiles.length === 1, snapFiles.join(','));
if (snapFiles.length) {
  const sp = path.join(snapDir, snapFiles[0]);
  const snap = JSON.parse(fs.readFileSync(sp, 'utf8'));
  snap.urls = snap.urls.filter((u) => !u.endsWith('/plain-a')).concat([base + '/old-removed-page']);
  fs.writeFileSync(sp, JSON.stringify(snap));
}
fs.rmSync(path.join(root, 'test', 'storage', 'changes', 'datasets'), { recursive: true, force: true });
const c2 = await run('changes2', { startUrls: [base], mode: 'extract' }, 'changes');
const addedRow = c2.rows.find((r) => r.url.endsWith('/plain-a'));
const removedRow = c2.rows.find((r) => r.record_type === 'removed_url');
check('added URL flagged', addedRow?.change === 'added', JSON.stringify(addedRow?.change));
check('removed URL reported', removedRow?.url.endsWith('/old-removed-page') && removedRow?.billable === false, JSON.stringify(removedRow));

// 6. Error handling
const bad = await run('invalid', { startUrls: ['http://localhost:1/', 'not a url at all ::', 'ftp://example.com/sitemap.xml'] });
check('invalid/private inputs exit 0 with site_error rows, nothing charged', bad.exit === 0 && bad.rows.every((r) => r.record_type === 'site_error') && bad.summary?.charged_events['sitemap-url-audited'] === 0, JSON.stringify(bad.rows.map((r) => r.error)));
const empty = await run('empty', { startUrls: [] });
check('empty input fails cleanly', empty.exit !== 0 && /No website or sitemap/.test(empty.stderr + JSON.stringify(empty.summary)), 'exit=' + empty.exit);
const nosm = await run('nositemap', { startUrls: ['https://example.com/'] });
// fixture returns 404 for robots and guesses -> no sitemap
check('no sitemap -> uncharged site_error', nosm.rows.length === 1 && nosm.rows[0].issues.includes('no_sitemap') && nosm.summary?.charged_events['sitemap-url-audited'] === 0, JSON.stringify(nosm.rows[0]?.error));
const badRe = await run('badregex', { startUrls: [base], includeUrlPatterns: ['('] });
check('bad regex fails cleanly', badRe.exit !== 0 && /Invalid include regex/.test(badRe.stderr), 'exit=' + badRe.exit);
const dead = await run('deadhost', { startUrls: ['https://nonexistent-domain-for-sitemap-test-1231.invalid/'], requestTimeoutSecs: 5 });
check('dead host -> clean site_error', dead.exit === 0 && dead.rows[0]?.record_type === 'site_error', JSON.stringify(dead.rows[0]?.error));

server.close();
let fails = 0;
for (const c of checks) { if (!c.pass) fails++; console.log((c.pass ? 'PASS ' : 'FAIL ') + c.label + (c.pass ? '' : '  -> ' + c.detail)); }
console.log(checks.length - fails + '/' + checks.length + ' checks passed');
fs.writeFileSync(path.join(root, 'test', 'fixture-results.json'), JSON.stringify({ checks, runs: results.map((r) => ({ name: r.name, exit: r.exit, ms: r.ms, totals: r.summary?.totals, charged: r.summary?.charged_events })) }, null, 2));
process.exit(fails ? 1 : 0);
