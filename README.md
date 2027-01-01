# Sitemap Health & Indexability Auditor: Broken URLs, Noindex, Redirects

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-stunlist1-sitemap-health-auditor-c7d5d668/badge.svg)](https://www.tensorblock.co/mcp/servers/github-stunlist1-sitemap-health-auditor-c7d5d668)

**Run it on Apify:** [Sitemap Health & Indexability Auditor](https://apify.com/prompt_teak/sitemap-health-auditor?utm_source=github.com&utm_medium=referral) · **Try it free in your browser:** [Free Sitemap Checker](https://sitemap.stunlist.com/?ref=github) (checks up to 25 sitemap URLs, no signup)

Find any website's XML sitemaps automatically, list every URL in them, and audit each URL for the problems that quietly keep pages out of Google and Bing: **404 and 5xx errors, redirects, noindex tags, robots.txt blocks, and canonical tags that point somewhere else**. Schedule it to see which sitemap URLs were **added or removed** since the last run.

Give it a domain like `https://example.com` or a direct sitemap URL. It reads `robots.txt`, follows sitemap indexes (including nested ones), opens gzipped sitemaps, and falls back to common sitemap locations when `robots.txt` doesn't list one.

## What it checks

For every URL found in the sitemaps (audit mode, the default):

| Check | Issue code | Severity |
| --- | --- | --- |
| Page returns 404 | `not_found` | error |
| Page returns 410 Gone | `gone` | error |
| Server error (5xx) | `server_error` | error |
| Other 4xx (403, 401, ...) | `client_error` | error |
| Page could not be reached (DNS, timeout, TLS) after retries | `unreachable` | error, not charged |
| Redirect loop or more than 10 redirects | `too_many_redirects` | error |
| `noindex` in meta robots or the `X-Robots-Tag` header | `noindex` | error |
| Sitemap URL redirects somewhere else | `redirect` | warning |
| Blocked by `robots.txt` (Google-style rules, Allow overrides Disallow) | `blocked_by_robots_txt` | warning |
| Canonical tag points to a different URL | `canonical_to_other_url` | warning |
| More than one canonical tag | `multiple_canonicals` | warning |
| `http://` URL in the sitemap | `http_url_in_sitemap` | warning |
| Missing title | `missing_title` | warning |
| Missing canonical tag | `missing_canonical` | info |
| Not an HTML page (PDF, text file, ...) | `non_html` | info |
| Meta refresh | `meta_refresh` | info |
| URL on a different host than the site | `cross_host_url` | info |

Each row also gets `indexable` (true when the URL returns 200 without a redirect, is not noindex, is not blocked by robots.txt, and doesn't canonicalize to another URL) and a `severity` of ok, info, warning, or error.

It also reports sitemap-level problems in the run summary: child sitemaps that return errors, sitemaps that return an HTML page instead of XML, and sites with no sitemap at all.

## Use cases

- **SEO audits:** find sitemap URLs that are broken, redirected, noindexed, blocked, or canonicalized elsewhere, which waste crawl budget and send mixed signals to search engines.
- **Site migrations and redesigns:** check that every URL in the new sitemap resolves with 200 and is indexable.
- **Agencies:** run the same audit across many client sites in one run and export the issues to CSV, Excel, or JSON.
- **Sitemap monitoring:** schedule daily or weekly runs to catch new pages and pages that disappeared from the sitemap.
- **Crawl preparation:** use extract mode to get a clean, deduplicated list of a site's URLs before a larger crawl.
- **AI agents:** call it through the Apify API or MCP to answer "which pages of this site have SEO problems?" with structured data.

## Input

| Field | Default | Description |
| --- | --- | --- |
| `startUrls` | required | Websites or sitemap URLs, up to 100 per run. |
| `mode` | `audit` | `audit` checks every URL. `extract` only lists sitemap URLs. |
| `maxUrlsPerSite` | 500 | Maximum unique sitemap URLs per site (up to 50,000). |
| `onlyIssues` | false | Audit mode: output only rows with errors or warnings, plus newly added URLs. |
| `detectChanges` | true | Compare with the previous run for the same site and report added and removed URLs. |
| `checkIndexability` | true | Read each page's HTML head for noindex, canonical, and title. |
| `urlContains`, `urlNotContains` | none | Keep or skip URLs containing given strings (wildcards allowed). |
| `includeUrlPatterns`, `excludeUrlPatterns` | none | Keep or skip URLs by regular expression. |
| `concurrency` | 8 | Parallel page checks, 1 to 30. |
| `requestTimeoutSecs` | 20 | Timeout per request. |
| `maxRetries` | 2 | Retries for timeouts, network errors, HTTP 429 and gateway errors. |
| `maxSitemapFiles` | 300 | Maximum sitemap files read per site. |
| `proxyConfiguration` | no proxy | Optional Apify Proxy or custom proxies. |

Example input:

```json
{
  "startUrls": [
    { "url": "https://wordpress.org" },
    { "url": "https://stripe.com/sitemap/sitemap.xml" }
  ],
  "mode": "audit",
  "maxUrlsPerSite": 500,
  "onlyIssues": true
}
```

## Output

One dataset row per sitemap URL. The run summary, including the sitemap files read, issue counts, status counts, and changes since the last run, is stored in the key-value store under `SUMMARY`.

Sample rows from a local run on December 31, 2026 against wordpress.org (audit mode, first 40 sitemap URLs):

```json
{
  "record_type": "page_audit",
  "site": "https://wordpress.org/",
  "url": "https://wordpress.org/enterprise/media/",
  "status_code": 200,
  "final_url": "https://wordpress.org/enterprise/media/",
  "redirect_count": 0,
  "content_type": "text/html",
  "meta_robots": "max-image-preview:large | noindex,follow",
  "canonical": "https://wordpress.org/enterprise/media/",
  "title": "Media | WordPress.org",
  "indexable": false,
  "issues": ["noindex"],
  "severity": "error",
  "lastmod": "2022-03-28T20:20:42Z",
  "source_sitemap": "https://wordpress.org/sitemap-1.xml",
  "billable": true
}
```

```json
{
  "record_type": "page_audit",
  "site": "https://wordpress.org/",
  "url": "https://wordpress.org/search/",
  "status_code": 200,
  "meta_robots": "max-image-preview:large",
  "canonical": "https://wordpress.org/search/",
  "title": "Search | WordPress.org",
  "indexable": false,
  "issues": ["blocked_by_robots_txt"],
  "severity": "warning",
  "source_sitemap": "https://wordpress.org/sitemap-1.xml",
  "billable": true
}
```

```json
{
  "record_type": "page_audit",
  "site": "https://wordpress.org/",
  "url": "https://wordpress.org/about/privacy/cookies/",
  "status_code": 200,
  "canonical": "https://wordpress.org/about/privacy/cookies/",
  "title": "Cookie Policy | WordPress.org",
  "indexable": true,
  "issues": [],
  "severity": "ok",
  "lastmod": "2026-11-06T16:16:33Z",
  "source_sitemap": "https://wordpress.org/sitemap-1.xml",
  "billable": true
}
```

Other row types: `sitemap_url` (extract mode), `removed_url` (a URL that was in the sitemap on the previous run but is gone now, not charged), and `site_error` (invalid input or no sitemap found, not charged).

## Pricing

This Actor uses pay-per-event pricing. You pay only for results:

| Event | Price | When it is charged |
| --- | --- | --- |
| `sitemap-url-audited` | $0.001 per URL ($1.00 per 1,000) | Audit mode: once for each unique sitemap URL whose check completed, including pages that return 404 or 500, because those are results. |
| `sitemap-url-found` | $0.0003 per URL ($0.30 per 1,000) | Extract mode: once for each unique URL listed from the sitemaps. |

Not charged: sites where no sitemap could be found, invalid input URLs, URLs that could not be reached because of a network error or timeout, removed-URL rows, and duplicate URLs.

Example: auditing 1,000 sitemap URLs costs about $1.00. Listing 10,000 sitemap URLs in extract mode costs about $3.00. You can cap spending with the maximum cost per run setting; the Actor stops cleanly and keeps the results it already saved.

## FAQ

**Do I need to know the sitemap URL?**
No. Enter the domain and the Actor looks in `robots.txt`, then tries common locations such as `/sitemap.xml`, `/sitemap_index.xml`, and `/wp-sitemap.xml`.

**Does it support sitemap indexes and gzipped sitemaps?**
Yes. Sitemap indexes are followed recursively, and `.xml.gz` files and gzip-compressed responses are decompressed automatically. Plain-text sitemaps and RSS/Atom sitemap feeds are also read.

**Does "indexable" mean Google has indexed the page?**
No. It means the page is technically eligible: it returns 200 without redirects, has no noindex directive, is not blocked by robots.txt, and does not canonicalize to another URL. Only search engines know whether a page is actually indexed.

**Why is a page marked noindex when it returns 200?**
Because the page or its response headers tell search engines not to index it. If that page is in the sitemap, it is usually a mistake worth fixing.

**How does change detection work?**
After each run, the Actor stores the list of sitemap URLs for each site in a named key-value store. The next run for the same site marks new URLs as `added` and outputs `removed_url` rows for URLs that disappeared. Removed URLs are only reported when the full sitemap was read (no URL limit or filter cut it short).

**Does it respect robots.txt?**
The Actor reports URLs blocked by robots.txt instead of hiding them. It fetches pages with limited parallelism (8 at a time by default, configurable down to 1) and backs off when a server returns HTTP 429.

**Can I audit sites that block bots?**
Turn on Apify Proxy or add custom proxies in the proxy configuration.

**Is there a limit on site size?**
Up to 50,000 URLs per site and 100 sites per run. Very large sites can be split with the URL filters.
