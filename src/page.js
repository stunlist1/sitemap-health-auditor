// Per-page SEO health checks for URLs listed in a sitemap.

import { safeFetch } from './net.js';
import { decodeEntities, robotsAllows } from './sitemap.js';

function attr(tag, name) {
    const re = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i');
    const m = tag.match(re);
    if (!m) return null;
    return decodeEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

export function analyzeHtml(html, pageUrl) {
    const headEnd = html.search(/<\/head\s*>/i);
    const head = headEnd > 0 ? html.slice(0, headEnd) : html.slice(0, 300000);
    const out = { title: null, meta_robots: null, canonical: null, canonical_count: 0, hreflang_count: 0, meta_refresh: false };

    const t = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (t) out.title = decodeEntities(t[1]).replace(/\s+/g, ' ').slice(0, 300) || null;

    const robotsParts = [];
    for (const m of head.matchAll(/<meta\s[^>]*>/gi)) {
        const tag = m[0];
        const name = (attr(tag, 'name') || '').toLowerCase();
        if (name === 'robots' || name === 'googlebot' || name === 'bingbot') {
            const c = attr(tag, 'content');
            if (c) robotsParts.push(name === 'robots' ? c : name + ':' + c);
        }
        if ((attr(tag, 'http-equiv') || '').toLowerCase() === 'refresh') out.meta_refresh = true;
    }
    out.meta_robots = robotsParts.length ? robotsParts.join(' | ') : null;

    for (const m of head.matchAll(/<link\s[^>]*>/gi)) {
        const tag = m[0];
        const rel = (attr(tag, 'rel') || '').toLowerCase().split(/\s+/);
        if (rel.includes('canonical')) {
            out.canonical_count++;
            if (!out.canonical) {
                const href = attr(tag, 'href');
                if (href) {
                    try {
                        out.canonical = new URL(href, pageUrl).toString();
                    } catch {
                        out.canonical = href;
                    }
                }
            }
        }
        if (rel.includes('alternate') && attr(tag, 'hreflang')) out.hreflang_count++;
    }
    return out;
}

function normForCompare(u) {
    try {
        const x = new URL(u);
        x.hash = '';
        let s = x.toString();
        if (x.pathname !== '/' && s.endsWith('/')) s = s.slice(0, -1);
        if (x.pathname === '/' && !x.search) s = s.replace(/\/$/, '');
        return s;
    } catch {
        return u;
    }
}

export const ISSUE_SEVERITY = {
    server_error: 'error',
    client_error: 'error',
    not_found: 'error',
    gone: 'error',
    unreachable: 'error',
    noindex: 'error',
    blocked_by_robots_txt: 'warning',
    redirect: 'warning',
    canonical_to_other_url: 'warning',
    missing_canonical: 'info',
    multiple_canonicals: 'warning',
    missing_title: 'warning',
    non_html: 'info',
    http_url_in_sitemap: 'warning',
    cross_host_url: 'info',
    meta_refresh: 'info',
    too_many_redirects: 'error',
};

/**
 * Check one sitemap URL. Returns a dataset row (without billing fields).
 */
export async function checkPage(url, ctx) {
    const { robots, siteHost, fetchOpts = {}, checkIndexability = true } = ctx;
    const row = {
        url,
        status_code: null,
        final_url: null,
        redirect_count: 0,
        redirect_chain: [],
        content_type: null,
        response_time_ms: null,
        x_robots_tag: null,
        meta_robots: null,
        canonical: null,
        title: null,
        hreflang_count: null,
        indexable: null,
        issues: [],
        severity: 'ok',
        error: null,
    };
    try {
        const u = new URL(url);
        if (u.protocol === 'http:') row.issues.push('http_url_in_sitemap');
        if (siteHost && u.hostname.replace(/^www\./, '') !== siteHost.replace(/^www\./, '')) row.issues.push('cross_host_url');
    } catch {
        row.error = 'Invalid URL in sitemap.';
        row.issues.push('unreachable');
        row.severity = 'error';
        return row;
    }
    if (!robotsAllows(robots, url)) row.issues.push('blocked_by_robots_txt');

    const resp = await safeFetch(url, { ...fetchOpts, maxBytes: 512 * 1024, stopAfterHtmlHead: true });
    row.response_time_ms = resp.elapsedMs ?? null;
    if (!resp.ok) {
        row.error = resp.error;
        row.redirect_chain = resp.redirectChain || [];
        row.issues.push(resp.errorCode === 'too_many_redirects' ? 'too_many_redirects' : 'unreachable');
        row.severity = 'error';
        row.indexable = false;
        return row;
    }
    row.status_code = resp.status;
    row.final_url = resp.finalUrl;
    row.redirect_chain = resp.redirectChain.map((r) => ({ url: r.url, status: r.status }));
    row.redirect_count = resp.redirectChain.length;
    row.content_type = (resp.headers.get('content-type') || '').split(';')[0].trim() || null;
    row.x_robots_tag = resp.headers.get('x-robots-tag');

    if (resp.errorCode === 'too_many_redirects') row.issues.push('too_many_redirects');
    else if (row.redirect_count > 0) row.issues.push('redirect');

    if (resp.status === 404) row.issues.push('not_found');
    else if (resp.status === 410) row.issues.push('gone');
    else if (resp.status >= 500) row.issues.push('server_error');
    else if (resp.status >= 400) row.issues.push('client_error');

    const isHtml = !row.content_type || /html|xhtml/i.test(row.content_type);
    if (resp.status >= 200 && resp.status < 300) {
        if (!isHtml) {
            row.issues.push('non_html');
        } else if (checkIndexability) {
            const html = resp.body.toString('utf8');
            const a = analyzeHtml(html, resp.finalUrl || url);
            row.title = a.title;
            row.meta_robots = a.meta_robots;
            row.canonical = a.canonical;
            row.hreflang_count = a.hreflang_count;
            const robotsCombined = ((row.x_robots_tag || '') + ' ' + (a.meta_robots || '')).toLowerCase();
            if (/\bnoindex\b|\bnone\b/.test(robotsCombined)) row.issues.push('noindex');
            if (a.canonical_count > 1) row.issues.push('multiple_canonicals');
            if (a.canonical) {
                if (normForCompare(a.canonical) !== normForCompare(resp.finalUrl || url)) row.issues.push('canonical_to_other_url');
            } else {
                row.issues.push('missing_canonical');
            }
            if (!a.title) row.issues.push('missing_title');
            if (a.meta_refresh) row.issues.push('meta_refresh');
        }
    }

    const blocking = ['not_found', 'gone', 'server_error', 'client_error', 'noindex', 'unreachable', 'too_many_redirects', 'redirect', 'canonical_to_other_url', 'blocked_by_robots_txt'];
    if (resp.status >= 200 && resp.status < 300) row.indexable = !row.issues.some((i) => blocking.includes(i));
    else row.indexable = false;

    const sev = row.issues.map((i) => ISSUE_SEVERITY[i] || 'info');
    row.severity = sev.includes('error') ? 'error' : sev.includes('warning') ? 'warning' : sev.includes('info') ? 'info' : 'ok';
    return row;
}
