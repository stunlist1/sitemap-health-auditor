// Sitemap discovery and parsing: robots.txt Sitemap directives, common locations, sitemap indexes,
// gzip, plain-text sitemaps, RSS/Atom feeds, and soft-404 / HTML detection.

import { safeFetch } from './net.js';

const COMMON_PATHS = [
    '/sitemap.xml',
    '/sitemap_index.xml',
    '/sitemap-index.xml',
    '/wp-sitemap.xml',
    '/sitemap.xml.gz',
    '/sitemap/sitemap.xml',
    '/sitemaps.xml',
    '/post-sitemap.xml',
    '/page-sitemap.xml',
    '/sitemap1.xml',
    '/sitemap/index.xml',
];

export function decodeEntities(s) {
    return String(s)
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
        .trim();
}

export function parseRobots(text) {
    const sitemaps = [];
    const groups = []; // { agents: [], rules: [{allow, path}] }
    let current = null;
    let lastWasAgent = false;
    for (const rawLine of String(text).split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) continue;
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const key = line.slice(0, idx).trim().toLowerCase();
        const value = line.slice(idx + 1).trim();
        if (key === 'sitemap') {
            if (value) sitemaps.push(value);
        } else if (key === 'user-agent') {
            if (!current || !lastWasAgent) {
                current = { agents: [], rules: [] };
                groups.push(current);
            }
            current.agents.push(value.toLowerCase());
            lastWasAgent = true;
            continue;
        } else if ((key === 'allow' || key === 'disallow') && current) {
            current.rules.push({ allow: key === 'allow', path: value });
        }
        lastWasAgent = false;
    }
    return { sitemaps, groups };
}

function robotsPatternToRegex(pattern) {
    let anchored = false;
    let p = pattern;
    if (p.endsWith('$')) {
        anchored = true;
        p = p.slice(0, -1);
    }
    const esc = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp('^' + esc + (anchored ? '$' : ''));
}

/** Google-style robots.txt evaluation for user agent '*'. Longest match wins; allow wins ties. */
export function robotsAllows(robots, url) {
    if (!robots) return true;
    const star = robots.groups.filter((g) => g.agents.includes('*'));
    if (!star.length) return true;
    let path;
    try {
        const u = new URL(url);
        path = u.pathname + u.search;
    } catch {
        return true;
    }
    let best = null;
    for (const g of star) {
        for (const r of g.rules) {
            if (!r.path) continue; // empty Disallow means allow all
            let re;
            try {
                re = robotsPatternToRegex(r.path);
            } catch {
                continue;
            }
            if (re.test(path)) {
                const len = r.path.length;
                if (!best || len > best.len || (len === best.len && r.allow)) best = { len, allow: r.allow };
            }
        }
    }
    return best ? best.allow : true;
}

function looksLikeHtml(text) {
    const head = text.slice(0, 2000).toLowerCase();
    return /<!doctype html|<html[\s>]|<head[\s>]|<body[\s>]/.test(head) && !/<(urlset|sitemapindex|rss|feed)[\s>]/i.test(head);
}

/** Parse sitemap content. Returns { kind: 'index'|'urlset'|'text'|'feed'|'html'|'unknown', sitemaps: [], urls: [{loc,lastmod}], error } */
export function parseSitemap(buf, contentType = '') {
    let text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
    text = text.replace(/^\uFEFF/, '');
    const trimmed = text.trim();
    if (!trimmed) return { kind: 'unknown', sitemaps: [], urls: [], error: 'Empty response.' };
    if (looksLikeHtml(trimmed)) return { kind: 'html', sitemaps: [], urls: [], error: 'Server returned an HTML page instead of a sitemap.' };

    const isXml = trimmed.startsWith('<') || /xml/i.test(contentType);
    if (isXml) {
        const isIndex = /<sitemapindex[\s>]/i.test(trimmed);
        const isUrlset = /<urlset[\s>]/i.test(trimmed);
        const isFeed = /<(rss|feed)[\s>]/i.test(trimmed);
        if (isIndex) {
            const sitemaps = [];
            for (const m of trimmed.matchAll(/<sitemap[\s>][\s\S]*?<loc[^>]*>([\s\S]*?)<\/loc>/gi)) {
                const loc = decodeEntities(m[1]);
                if (loc) sitemaps.push(loc);
            }
            return { kind: 'index', sitemaps, urls: [] };
        }
        if (isUrlset) {
            const urls = [];
            for (const m of trimmed.matchAll(/<url(?:\s[^>]*)?>([\s\S]*?)<\/url>/gi)) {
                const block = m[1];
                const locM = block.match(/<loc[^>]*>([\s\S]*?)<\/loc>/i);
                if (!locM) continue;
                const loc = decodeEntities(locM[1]);
                if (!loc) continue;
                const lm = block.match(/<lastmod[^>]*>([\s\S]*?)<\/lastmod>/i);
                urls.push({ loc, lastmod: lm ? decodeEntities(lm[1]) : null });
            }
            // Some broken sitemaps list <loc> without <url> wrappers.
            if (!urls.length) {
                for (const m of trimmed.matchAll(/<loc[^>]*>([\s\S]*?)<\/loc>/gi)) {
                    const loc = decodeEntities(m[1]);
                    if (loc) urls.push({ loc, lastmod: null });
                }
            }
            return { kind: 'urlset', sitemaps: [], urls };
        }
        if (isFeed) {
            const urls = [];
            for (const m of trimmed.matchAll(/<item[\s>][\s\S]*?<link[^>]*>([\s\S]*?)<\/link>/gi)) {
                const loc = decodeEntities(m[1]);
                if (/^https?:\/\//i.test(loc)) urls.push({ loc, lastmod: null });
            }
            for (const m of trimmed.matchAll(/<entry[\s>][\s\S]*?<link[^>]*href=["']([^"']+)["']/gi)) {
                const loc = decodeEntities(m[1]);
                if (/^https?:\/\//i.test(loc)) urls.push({ loc, lastmod: null });
            }
            return { kind: 'feed', sitemaps: [], urls };
        }
        return { kind: 'unknown', sitemaps: [], urls: [], error: 'XML does not contain <urlset>, <sitemapindex>, <rss> or <feed>.' };
    }

    // Plain text sitemap: one URL per line.
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const urls = lines.filter((l) => /^https?:\/\/\S+$/i.test(l)).map((loc) => ({ loc, lastmod: null }));
    if (urls.length && urls.length >= lines.length * 0.8) return { kind: 'text', sitemaps: [], urls };
    return { kind: 'unknown', sitemaps: [], urls: [], error: 'Response is not a recognizable sitemap.' };
}

/**
 * Discover and read all sitemaps for one site.
 * Returns { site, origin, robots, sitemapFiles: [...], urls: Map(loc -> {lastmod, sitemap}), notes: [], discoveredVia }
 */
export async function collectSitemaps(startUrl, opts = {}) {
    const { maxUrls = 1000, maxSitemapFiles = 300, fetchOpts = {}, log = () => {}, followLinkedSitemaps = true } = opts;
    const notes = [];
    const start = new URL(startUrl);
    const origin = start.origin;
    const sitemapFiles = [];
    const urls = new Map();
    const visited = new Set();
    let robots = null;
    let robotsStatus = null;

    const robotsResp = await safeFetch(origin + '/robots.txt', { ...fetchOpts, maxBytes: 1024 * 1024, accept: 'text/plain,*/*;q=0.8' });
    let declared = [];
    if (robotsResp.ok) {
        robotsStatus = robotsResp.status;
        if (robotsResp.status === 200) {
            const txt = robotsResp.body.toString('utf8');
            if (!looksLikeHtml(txt)) {
                robots = parseRobots(txt);
                declared = robots.sitemaps
                    .map((s) => {
                        try {
                            return new URL(s, origin).toString();
                        } catch {
                            return null;
                        }
                    })
                    .filter(Boolean);
            }
        }
    } else {
        notes.push('robots.txt could not be fetched: ' + robotsResp.error);
    }

    const pathLooksLikeSitemap = /\.xml(\.gz)?$|sitemap|\.txt(\.gz)?$|rss|feed/i.test(start.pathname) && start.pathname !== '/';
    let queue = [];
    let discoveredVia = null;
    if (pathLooksLikeSitemap) {
        queue.push({ url: start.toString(), via: 'input' });
        discoveredVia = 'input';
    }
    for (const s of declared) queue.push({ url: s, via: 'robots.txt' });
    if (!pathLooksLikeSitemap) {
        for (const p of COMMON_PATHS) queue.push({ url: origin + p, via: 'guess' });
    } else {
        // Also consider robots-declared sitemaps; guesses only if nothing else works.
        for (const p of COMMON_PATHS) queue.push({ url: origin + p, via: 'guess' });
    }

    let foundAny = false;
    let filesRead = 0;
    const seenFiles = new Set();

    while (queue.length && filesRead < maxSitemapFiles && urls.size < maxUrls) {
        const { url, via } = queue.shift();
        const key = url.replace(/#.*$/, '');
        if (seenFiles.has(key)) continue;
        seenFiles.add(key);
        // Once we found real sitemaps, skip blind guesses that were not declared.
        if (via === 'guess' && foundAny && !pathLooksLikeSitemap) continue;
        if (via === 'guess' && foundAny && pathLooksLikeSitemap) continue;

        const resp = await safeFetch(url, { ...fetchOpts, maxBytes: 60 * 1024 * 1024, accept: 'application/xml,text/xml,application/gzip,text/plain;q=0.9,*/*;q=0.8' });
        filesRead++;
        const rec = { sitemap_url: url, discovered_via: via, http_status: resp.ok ? resp.status : null, final_url: resp.finalUrl || null, kind: null, url_count: 0, child_sitemap_count: 0, error: null };
        if (!resp.ok) {
            rec.error = resp.error;
            if (via !== 'guess') sitemapFiles.push(rec);
            continue;
        }
        if (resp.status !== 200) {
            rec.error = 'HTTP ' + resp.status;
            if (via !== 'guess') sitemapFiles.push(rec);
            continue;
        }
        const parsed = parseSitemap(resp.body, resp.headers.get('content-type') || '');
        rec.kind = parsed.kind;
        if (parsed.error) {
            rec.error = parsed.error;
            if (via !== 'guess') sitemapFiles.push(rec);
            continue;
        }
        foundAny = true;
        if (!discoveredVia || discoveredVia === 'guess') discoveredVia = via === 'guess' ? 'guess' : via;
        if (parsed.kind === 'index') {
            rec.child_sitemap_count = parsed.sitemaps.length;
            sitemapFiles.push(rec);
            const base = resp.finalUrl || url;
            const children = parsed.sitemaps
                .map((s) => {
                    try {
                        return new URL(s, base).toString();
                    } catch {
                        return null;
                    }
                })
                .filter(Boolean);
            if (followLinkedSitemaps) queue = [...children.map((c) => ({ url: c, via: 'index' })), ...queue];
            log('Sitemap index ' + url + ' lists ' + children.length + ' child sitemaps.');
            continue;
        }
        rec.url_count = parsed.urls.length;
        sitemapFiles.push(rec);
        const base = resp.finalUrl || url;
        for (const u of parsed.urls) {
            if (urls.size >= maxUrls) break;
            let abs;
            try {
                abs = new URL(u.loc, base).toString();
            } catch {
                continue;
            }
            if (!urls.has(abs)) urls.set(abs, { lastmod: u.lastmod, sitemap: url });
        }
        log('Read ' + parsed.kind + ' ' + url + ': ' + parsed.urls.length + ' URLs.');
    }
    if (queue.length && (filesRead >= maxSitemapFiles || urls.size >= maxUrls)) {
        notes.push('Stopped reading sitemaps after ' + filesRead + ' files / ' + urls.size + ' URLs (limits reached). ' + queue.length + ' sitemap files not read.');
    }
    if (!foundAny) notes.push('No sitemap found via the input URL, robots.txt, or common sitemap locations.');
    return { origin, robots, robotsStatus, sitemapFiles, urls, notes, discoveredVia, foundAny, visited };
}
