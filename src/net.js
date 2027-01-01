// Safe HTTP fetching: SSRF guard (adapted from PagePulse's engine), manual redirects with
// per-hop re-validation, timeouts, retries with backoff, and a streamed size cap.

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { gunzipSync, brotliDecompressSync, inflateSync } from 'node:zlib';

export const USER_AGENT =
    'Mozilla/5.0 (compatible; SitemapHealthAuditor/1.0; +https://apify.com) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPrivateIPv4(parts) {
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    // 198.18.0.0/15 is intentionally not blocked: some egress resolvers map public hosts there.
    if (a >= 224) return true;
    return false;
}

function parseIPv4(host) {
    const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const nums = m.slice(1).map((x) => parseInt(x, 10));
    if (nums.some((n) => n < 0 || n > 255)) return null;
    return nums;
}

function isBlockedIPv6(host) {
    const h = host.replace(/^\[|\]$/g, '').toLowerCase();
    if (h === '::1' || h === '::') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('ff')) return true;
    if (h.startsWith('::ffff:')) {
        const tail = h.slice(7);
        const v4 = parseIPv4(tail);
        if (v4 && isPrivateIPv4(v4)) return true;
        const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (hex) {
            const hi = parseInt(hex[1], 16);
            const lo = parseInt(hex[2], 16);
            if (isPrivateIPv4([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255])) return true;
        }
    }
    return false;
}

export function isPrivateAddress(ip) {
    const v = isIP(ip);
    if (v === 4) return isPrivateIPv4(ip.split('.').map(Number));
    if (v === 6) return isBlockedIPv6(ip);
    return true;
}

/** Normalize user input: add https:// when missing, reject non-http(s), credentials, internal hosts. */
export function validatePublicUrl(rawUrl, { allowPrivate = false } = {}) {
    if (!rawUrl || typeof rawUrl !== 'string') return { ok: false, error: 'URL is required.' };
    let trimmed = rawUrl.trim();
    if (!trimmed) return { ok: false, error: 'URL is empty.' };
    if (trimmed.length > 2048) return { ok: false, error: 'URL exceeds maximum length (2048 chars).' };
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) trimmed = 'https://' + trimmed.replace(/^\/+/, '');
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return { ok: false, error: 'Invalid URL format.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'Only http:// and https:// URLs are permitted.' };
    }
    if (parsed.username || parsed.password) return { ok: false, error: 'URLs with embedded credentials are not permitted.' };
    const host = parsed.hostname.toLowerCase();
    if (!host) return { ok: false, error: 'URL hostname is missing.' };
    if (!allowPrivate) {
        if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.arpa')) {
            return { ok: false, error: 'Blocked: internal or localhost hostname.' };
        }
        const bare = host.replace(/^\[|\]$/g, '');
        if (isIP(bare)) {
            if (isPrivateAddress(bare)) return { ok: false, error: 'Blocked: private, loopback, or metadata IP address.' };
        } else if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) {
            return { ok: false, error: 'Blocked: obfuscated IP address.' };
        } else if (!host.includes('.')) {
            return { ok: false, error: 'Blocked: non-public hostname.' };
        }
    }
    parsed.hash = '';
    return { ok: true, url: parsed.toString(), hostname: host };
}

const dnsCache = new Map();
async function resolvesToPrivate(hostname, allowPrivate) {
    if (allowPrivate) return false;
    const bare = hostname.replace(/^\[|\]$/g, '');
    if (isIP(bare)) return isPrivateAddress(bare);
    if (!dnsCache.has(bare)) {
        dnsCache.set(
            bare,
            lookup(bare, { all: true })
                .then((addrs) => addrs.some((a) => isPrivateAddress(a.address)))
                .catch(() => false), // let fetch report DNS failure itself
        );
    }
    return dnsCache.get(bare);
}

async function readCapped(resp, maxBytes) {
    if (!resp.body) return { buf: Buffer.alloc(0), truncated: false };
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    let truncated = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
                total += value.byteLength;
                chunks.push(Buffer.from(value));
                if (total >= maxBytes) {
                    truncated = true;
                    break;
                }
            }
        }
    } finally {
        try {
            await reader.cancel();
        } catch {
            /* ignore */
        }
    }
    let buf = Buffer.concat(chunks);
    if (buf.length > maxBytes) buf = buf.subarray(0, maxBytes);
    return { buf, truncated };
}

function maybeDecompress(buf, url) {
    // fetch transparently decodes Content-Encoding; this handles raw .gz sitemap files.
    const gzMagic = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
    if (gzMagic) {
        try {
            return gunzipSync(buf);
        } catch {
            return buf;
        }
    }
    if (/\.br$/i.test(url)) {
        try {
            return brotliDecompressSync(buf);
        } catch {
            return buf;
        }
    }
    if (/\.zz$/i.test(url)) {
        try {
            return inflateSync(buf);
        } catch {
            return buf;
        }
    }
    return buf;
}

/**
 * Fetch a URL safely.
 * Returns { ok, status, finalUrl, redirectChain, headers, body(Buffer), truncated, error, errorCode, attempts, elapsedMs }
 * ok=true means an HTTP response was received (any status). ok=false means network failure / blocked / timeout.
 */
export async function safeFetch(rawUrl, opts = {}) {
    const {
        timeoutMs = 20000,
        retries = 2,
        maxBytes = 10 * 1024 * 1024,
        method = 'GET',
        allowPrivate = false,
        proxyConfiguration = null,
        accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,text/xml;q=0.9,*/*;q=0.8',
        maxRedirects = 10,
        stopAfterHtmlHead = false,
    } = opts;
    const started = Date.now();
    const first = validatePublicUrl(rawUrl, { allowPrivate });
    if (!first.ok) return { ok: false, error: first.error, errorCode: 'invalid_url', attempts: 0, elapsedMs: 0, redirectChain: [] };

    let lastError = null;
    let lastCode = null;
    let attempts = 0;
    for (let attempt = 0; attempt <= retries; attempt++) {
        attempts = attempt + 1;
        if (attempt > 0) await sleep(Math.min(8000, 700 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 300));
        let currentUrl = first.url;
        const redirectChain = [];
        let proxyUrl;
        if (proxyConfiguration) {
            try {
                proxyUrl = await proxyConfiguration.newUrl();
            } catch {
                proxyUrl = undefined;
            }
        }
        try {
            for (let hop = 0; hop <= maxRedirects; hop++) {
                const host = new URL(currentUrl).hostname;
                if (await resolvesToPrivate(host, allowPrivate)) {
                    return { ok: false, error: 'Blocked: hostname resolves to a private or internal address.', errorCode: 'blocked_private', attempts, elapsedMs: Date.now() - started, redirectChain };
                }
                const init = {
                    method,
                    redirect: 'manual',
                    headers: {
                        'User-Agent': USER_AGENT,
                        Accept: accept,
                        'Accept-Language': 'en-US,en;q=0.9',
                    },
                    signal: AbortSignal.timeout(timeoutMs),
                };
                if (proxyUrl) {
                    const { ProxyAgent } = await import('undici');
                    init.dispatcher = new ProxyAgent(proxyUrl);
                }
                const resp = await fetch(currentUrl, init);
                if ([301, 302, 303, 307, 308].includes(resp.status)) {
                    const loc = resp.headers.get('location');
                    try {
                        await resp.body?.cancel();
                    } catch {
                        /* ignore */
                    }
                    if (!loc) {
                        return { ok: true, status: resp.status, finalUrl: currentUrl, redirectChain, headers: resp.headers, body: Buffer.alloc(0), truncated: false, attempts, elapsedMs: Date.now() - started };
                    }
                    let next;
                    try {
                        next = new URL(loc, currentUrl).toString();
                    } catch {
                        return { ok: true, status: resp.status, finalUrl: currentUrl, redirectChain, headers: resp.headers, body: Buffer.alloc(0), truncated: false, attempts, elapsedMs: Date.now() - started, error: 'Invalid redirect location.' };
                    }
                    const chk = validatePublicUrl(next, { allowPrivate });
                    if (!chk.ok) {
                        return { ok: false, error: 'Redirect blocked: ' + chk.error, errorCode: 'blocked_redirect', attempts, elapsedMs: Date.now() - started, redirectChain };
                    }
                    redirectChain.push({ url: currentUrl, status: resp.status, location: chk.url });
                    currentUrl = chk.url;
                    if (hop === maxRedirects) {
                        return { ok: true, status: resp.status, finalUrl: currentUrl, redirectChain, headers: resp.headers, body: Buffer.alloc(0), truncated: false, attempts, elapsedMs: Date.now() - started, error: 'Too many redirects.', errorCode: 'too_many_redirects' };
                    }
                    continue;
                }
                let body = Buffer.alloc(0);
                let truncated = false;
                if (method !== 'HEAD') {
                    const cap = stopAfterHtmlHead ? Math.min(maxBytes, 512 * 1024) : maxBytes;
                    ({ buf: body, truncated } = await readCapped(resp, cap));
                    body = maybeDecompress(body, currentUrl);
                }
                const retryable = resp.status === 429 || resp.status === 502 || resp.status === 503 || resp.status === 504;
                if (retryable && attempt < retries) {
                    lastError = 'HTTP ' + resp.status;
                    lastCode = 'http_' + resp.status;
                    const ra = parseInt(resp.headers.get('retry-after') || '', 10);
                    if (Number.isFinite(ra) && ra > 0) await sleep(Math.min(ra, 10) * 1000);
                    break; // retry outer loop
                }
                return {
                    ok: true,
                    status: resp.status,
                    finalUrl: currentUrl,
                    redirectChain,
                    headers: resp.headers,
                    body,
                    truncated,
                    attempts,
                    elapsedMs: Date.now() - started,
                };
            }
        } catch (err) {
            const cause = err?.cause?.code || err?.cause?.message || '';
            lastError = (err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'Timed out after ' + timeoutMs + ' ms' : err?.message || String(err)) + (cause ? ' (' + cause + ')' : '');
            lastCode = err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'network_error';
        }
    }
    return { ok: false, error: lastError || 'Request failed.', errorCode: lastCode || 'network_error', attempts, elapsedMs: Date.now() - started, redirectChain: [] };
}

/** Run async tasks with bounded concurrency, preserving order of results. */
export async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
        for (;;) {
            const i = next++;
            if (i >= items.length) return;
            results[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return results;
}
