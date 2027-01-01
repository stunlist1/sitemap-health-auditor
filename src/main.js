// Sitemap Health & Indexability Auditor - Apify Actor.
// Finds a site's sitemaps, lists every URL, checks each URL's HTTP status, redirects, robots.txt rules,
// meta robots / X-Robots-Tag noindex, canonical tags and titles, and reports sitemap changes between runs.
//
// Pay-per-event:
//   sitemap-url-found  - one unique URL discovered in the site's sitemaps (extract mode)
//   sitemap-url-audited - one unique sitemap URL whose health/indexability check completed (audit mode)
// URLs that could not be reached because of a network error are not charged. Discovery failures are not charged.

import { Actor, log } from 'apify';
import { createHash } from 'node:crypto';
import { validatePublicUrl, mapLimit } from './net.js';
import { collectSitemaps } from './sitemap.js';
import { checkPage } from './page.js';

const EVENT_FOUND = 'sitemap-url-found';
const EVENT_AUDITED = 'sitemap-url-audited';
const HARD_MAX_URLS = 50000;
const SNAPSHOT_STORE = 'sitemap-health-snapshots';

const onApifyPlatform = () => Boolean(process.env.APIFY_TOKEN || process.env.APIFY_IS_AT_HOME);

function normalizeStartUrls(input) {
    const raw = [];
    const push = (v) => {
        if (!v) return;
        if (typeof v === 'string') raw.push(v);
        else if (typeof v === 'object' && typeof v.url === 'string') raw.push(v.url);
    };
    if (Array.isArray(input.startUrls)) input.startUrls.forEach(push);
    if (typeof input.startUrls === 'string') input.startUrls.split(/[\s,]+/).forEach(push);
    if (Array.isArray(input.sitemaps)) input.sitemaps.forEach(push);
    if (typeof input.website === 'string') push(input.website);
    const seen = new Set();
    const out = [];
    for (const r of raw) {
        const t = String(r).trim();
        if (!t || seen.has(t)) continue;
        seen.add(t);
        out.push(t);
    }
    return out;
}

function compilePatterns(list, label) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const p of list) {
        if (typeof p !== 'string' || !p.trim()) continue;
        try {
            out.push(new RegExp(p.trim()));
        } catch (e) {
            throw new Error('Invalid ' + label + ' regex "' + p + '": ' + e.message);
        }
    }
    return out;
}

function clampInt(v, def, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.floor(n)));
}

function globMatch(pattern, url) {
    // simple substring / wildcard filter: "*.pdf" or "/blog/"
    if (pattern.includes('*')) {
        const re = new RegExp(pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*'));
        return re.test(url);
    }
    return url.includes(pattern);
}

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const startedAt = new Date().toISOString();
const allowPrivate = process.env.ALLOW_PRIVATE_HOSTS_FOR_TESTS === '1';

const summary = {
    ok: true,
    started_at: startedAt,
    finished_at: null,
    mode: null,
    sites: [],
    totals: {
        sites: 0,
        urls_found: 0,
        urls_output: 0,
        urls_audited: 0,
        indexable: 0,
        errors: 0,
        warnings: 0,
        unreachable: 0,
        added_since_last_run: 0,
        removed_since_last_run: 0,
    },
    charged_events: { [EVENT_FOUND]: 0, [EVENT_AUDITED]: 0 },
    charge_limit_reached: false,
    notes: [],
};

async function finish(exitCodeMessage) {
    summary.finished_at = new Date().toISOString();
    await Actor.setValue('SUMMARY', summary);
    if (exitCodeMessage) await Actor.fail(exitCodeMessage);
    await Actor.exit();
}

let startUrls;
let includePatterns;
let excludePatterns;
try {
    startUrls = normalizeStartUrls(input);
    if (!startUrls.length) throw new Error('No website or sitemap URL provided. Add at least one URL to "startUrls", e.g. https://example.com');
    if (startUrls.length > 100) throw new Error('Too many start URLs (' + startUrls.length + '). Maximum is 100 per run.');
    includePatterns = compilePatterns(input.includeUrlPatterns, 'include');
    excludePatterns = compilePatterns(input.excludeUrlPatterns, 'exclude');
} catch (err) {
    summary.ok = false;
    summary.notes.push(err.message);
    await finish(err.message);
}

const mode = input.mode === 'extract' ? 'extract' : 'audit';
summary.mode = mode;
const maxUrlsPerSite = clampInt(input.maxUrlsPerSite, 500, 1, HARD_MAX_URLS);
const maxSitemapFiles = clampInt(input.maxSitemapFiles, 300, 1, 5000);
const concurrency = clampInt(input.concurrency, 8, 1, 30);
const timeoutMs = clampInt(input.requestTimeoutSecs, 20, 3, 120) * 1000;
const retries = clampInt(input.maxRetries, 2, 0, 5);
const onlyIssues = input.onlyIssues === true;
const detectChanges = input.detectChanges !== false;
const checkIndexability = input.checkIndexability !== false;
const includePatternsGlob = Array.isArray(input.urlContains) ? input.urlContains.filter((s) => typeof s === 'string' && s) : [];
const excludeGlob = Array.isArray(input.urlNotContains) ? input.urlNotContains.filter((s) => typeof s === 'string' && s) : [];

let proxyConfiguration = null;
if (input.proxyConfiguration && (input.proxyConfiguration.useApifyProxy || (input.proxyConfiguration.proxyUrls || []).length)) {
    try {
        proxyConfiguration = await Actor.createProxyConfiguration(input.proxyConfiguration);
        if (!proxyConfiguration) log.warning('Proxy configuration was provided but no proxy is available; continuing without a proxy.');
    } catch (err) {
        log.warning('Proxy configuration could not be used (' + (err?.message || err) + '); continuing without a proxy.');
        summary.notes.push('Proxy not used: ' + (err?.message || err));
    }
}
const fetchOpts = { timeoutMs, retries, allowPrivate, proxyConfiguration };

let snapshotStore = null;
if (detectChanges) {
    try {
        snapshotStore = await Actor.openKeyValueStore(SNAPSHOT_STORE);
    } catch (err) {
        log.warning('Change detection disabled: ' + (err?.message || err));
    }
}

let stopCharging = false;
async function charge(eventName, count) {
    if (count <= 0 || stopCharging) return 0;
    if (!onApifyPlatform()) {
        summary.charged_events[eventName] += count; // local accounting only; nothing is billed locally
        return count;
    }
    try {
        const res = await Actor.charge({ eventName, count });
        const charged = typeof res?.chargedCount === 'number' ? res.chargedCount : count;
        summary.charged_events[eventName] += charged;
        if (res?.eventChargeLimitReached) {
            stopCharging = true;
            summary.charge_limit_reached = true;
            log.warning('The user\'s maximum cost per run was reached. Stopping and saving partial results.');
        }
        return charged;
    } catch (err) {
        log.warning('Charge for ' + eventName + ' failed: ' + (err?.message || err));
        return 0;
    }
}

function snapshotKey(site) {
    return 'site-' + createHash('sha256').update(site).digest('hex').slice(0, 32);
}

for (const rawSite of startUrls) {
    if (stopCharging) {
        summary.notes.push('Skipped ' + rawSite + ' because the maximum cost per run was reached.');
        continue;
    }
    const siteSummary = {
        input: rawSite,
        ok: false,
        site: null,
        discovered_via: null,
        robots_txt_status: null,
        sitemap_files: [],
        urls_found: 0,
        urls_after_filters: 0,
        urls_output: 0,
        audited: 0,
        indexable: 0,
        issue_counts: {},
        status_counts: {},
        changes: null,
        notes: [],
    };
    summary.sites.push(siteSummary);
    summary.totals.sites++;

    const v = validatePublicUrl(rawSite, { allowPrivate });
    if (!v.ok) {
        siteSummary.notes.push(v.error);
        await Actor.pushData({ record_type: 'site_error', site: rawSite, url: rawSite, error: v.error, issues: ['invalid_input'], severity: 'error', billable: false });
        continue;
    }
    siteSummary.site = v.url;
    log.info('Discovering sitemaps for ' + v.url);
    let collected;
    try {
        collected = await collectSitemaps(v.url, { maxUrls: maxUrlsPerSite, maxSitemapFiles, fetchOpts, log: (m) => log.debug(m) });
    } catch (err) {
        siteSummary.notes.push('Sitemap discovery failed: ' + (err?.message || err));
        await Actor.pushData({ record_type: 'site_error', site: v.url, url: v.url, error: 'Sitemap discovery failed: ' + (err?.message || err), issues: ['discovery_failed'], severity: 'error', billable: false });
        continue;
    }
    siteSummary.robots_txt_status = collected.robotsStatus;
    siteSummary.discovered_via = collected.discoveredVia;
    siteSummary.sitemap_files = collected.sitemapFiles;
    siteSummary.notes.push(...collected.notes);
    siteSummary.urls_found = collected.urls.size;
    summary.totals.urls_found += collected.urls.size;

    if (!collected.foundAny || collected.urls.size === 0) {
        const msg = collected.urls.size === 0 && collected.foundAny ? 'Sitemaps were found but contained no URLs.' : 'No sitemap found for ' + v.url + '.';
        siteSummary.notes.push(msg + ' Nothing was charged for this site.');
        await Actor.pushData({
            record_type: 'site_error',
            site: v.url,
            url: v.url,
            error: msg,
            sitemap_files_tried: collected.sitemapFiles.map((f) => ({ sitemap_url: f.sitemap_url, http_status: f.http_status, error: f.error })),
            issues: ['no_sitemap'],
            severity: 'error',
            billable: false,
        });
        continue;
    }
    siteSummary.ok = true;

    // Filter URLs.
    let entries = [...collected.urls.entries()].map(([url, meta]) => ({ url, ...meta }));
    if (includePatterns.length) entries = entries.filter((e) => includePatterns.some((re) => re.test(e.url)));
    if (excludePatterns.length) entries = entries.filter((e) => !excludePatterns.some((re) => re.test(e.url)));
    if (includePatternsGlob.length) entries = entries.filter((e) => includePatternsGlob.some((p) => globMatch(p, e.url)));
    if (excludeGlob.length) entries = entries.filter((e) => !excludeGlob.some((p) => globMatch(p, e.url)));
    siteSummary.urls_after_filters = entries.length;

    // Change detection against the previous run for the same site.
    let previous = null;
    const snapKey = snapshotKey(new URL(v.url).origin + (new URL(v.url).pathname !== '/' ? new URL(v.url).pathname : ''));
    if (snapshotStore) {
        try {
            previous = await snapshotStore.getValue(snapKey);
        } catch {
            previous = null;
        }
    }
    const currentSet = new Set([...collected.urls.keys()]);
    let added = new Set();
    let removed = [];
    const filtersActive = includePatterns.length || excludePatterns.length || includePatternsGlob.length || excludeGlob.length;
    const truncated = collected.notes.some((n) => n.startsWith('Stopped reading sitemaps'));
    if (previous && Array.isArray(previous.urls)) {
        const prevSet = new Set(previous.urls);
        for (const u of currentSet) if (!prevSet.has(u)) added.add(u);
        if (!truncated && !filtersActive) removed = previous.urls.filter((u) => !currentSet.has(u));
        siteSummary.changes = {
            previous_run_at: previous.saved_at || null,
            added: added.size,
            removed: removed.length,
            unchanged: currentSet.size - added.size,
            removed_urls_sample: removed.slice(0, 200),
            note: truncated || filtersActive ? 'Removed-URL detection skipped because the URL list was truncated by limits or filters.' : null,
        };
        summary.totals.added_since_last_run += added.size;
        summary.totals.removed_since_last_run += removed.length;
    } else if (snapshotStore) {
        siteSummary.changes = { previous_run_at: null, added: 0, removed: 0, unchanged: 0, note: 'First run for this site: baseline saved.' };
    }

    const siteHost = new URL(v.url).hostname;
    let pendingChargeFound = 0;
    let pendingChargeAudited = 0;
    let processed = 0;

    const rows = await mapLimit(entries, mode === 'audit' ? concurrency : 1, async (e) => {
        if (stopCharging) return null;
        let row;
        if (mode === 'audit') {
            try {
                row = await checkPage(e.url, { robots: collected.robots, siteHost, fetchOpts, checkIndexability });
            } catch (err) {
                row = { url: e.url, status_code: null, issues: ['unreachable'], severity: 'error', error: 'Check failed: ' + (err?.message || err), indexable: false };
            }
        } else {
            row = { url: e.url, issues: [], severity: 'ok' };
        }
        processed++;
        if (processed % 100 === 0) log.info(v.url + ': processed ' + processed + '/' + entries.length + ' URLs');
        return {
            record_type: mode === 'audit' ? 'page_audit' : 'sitemap_url',
            site: v.url,
            ...row,
            lastmod: e.lastmod ?? null,
            source_sitemap: e.sitemap ?? null,
            change: previous ? (added.has(e.url) ? 'added' : 'unchanged') : null,
            checked_at: new Date().toISOString(),
        };
    });

    for (const row of rows) {
        if (!row) continue;
        const reached = mode === 'extract' ? true : !(row.issues || []).includes('unreachable');
        row.billable = reached;
        if (mode === 'audit') {
            siteSummary.audited += reached ? 1 : 0;
            summary.totals.urls_audited += reached ? 1 : 0;
            if (!reached) summary.totals.unreachable++;
            if (row.indexable) {
                siteSummary.indexable++;
                summary.totals.indexable++;
            }
            const sc = row.status_code == null ? 'unreachable' : String(row.status_code);
            siteSummary.status_counts[sc] = (siteSummary.status_counts[sc] || 0) + 1;
            for (const i of row.issues || []) siteSummary.issue_counts[i] = (siteSummary.issue_counts[i] || 0) + 1;
            if (row.severity === 'error') summary.totals.errors++;
            if (row.severity === 'warning') summary.totals.warnings++;
        }
        if (onlyIssues && mode === 'audit' && (row.severity === 'ok' || row.severity === 'info') && row.change !== 'added') {
            if (reached) pendingChargeAudited++;
            continue;
        }
        await Actor.pushData(row);
        siteSummary.urls_output++;
        summary.totals.urls_output++;
        if (reached) {
            if (mode === 'audit') pendingChargeAudited++;
            else pendingChargeFound++;
        }
        // Charge in small batches to limit API calls.
        if (pendingChargeAudited >= 50) {
            await charge(EVENT_AUDITED, pendingChargeAudited);
            pendingChargeAudited = 0;
        }
        if (pendingChargeFound >= 200) {
            await charge(EVENT_FOUND, pendingChargeFound);
            pendingChargeFound = 0;
        }
    }
    if (pendingChargeAudited) await charge(EVENT_AUDITED, pendingChargeAudited);
    if (pendingChargeFound) await charge(EVENT_FOUND, pendingChargeFound);

    for (const u of removed) {
        await Actor.pushData({ record_type: 'removed_url', site: v.url, url: u, change: 'removed', issues: [], severity: 'info', billable: false, checked_at: new Date().toISOString() });
    }

    if (snapshotStore && !filtersActive) {
        try {
            await snapshotStore.setValue(snapKey, { site: v.url, saved_at: new Date().toISOString(), urls: [...currentSet] });
        } catch (err) {
            log.warning('Could not save snapshot: ' + (err?.message || err));
        }
    }
    log.info(v.url + ': ' + collected.urls.size + ' URLs found, ' + siteSummary.urls_output + ' rows saved.');
}

const anyOk = summary.sites.some((s) => s.ok);
summary.ok = anyOk;
if (!anyOk) summary.notes.push('No sitemap could be read for any input URL.');
log.info('Done. ' + JSON.stringify(summary.totals) + ' charged events (local runs are not billed): ' + JSON.stringify(summary.charged_events));
await finish();
