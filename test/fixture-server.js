
import http from 'node:http';
import { gzipSync } from 'node:zlib';

const page = (title, extraHead = '', body = 'Hello world') =>
  '<!doctype html><html><head>' + (title ? '<title>' + title + '</title>' : '') + extraHead + '</head><body><h1>' + body + '</h1></body></html>';

let hits429 = 0;
export function startServer(port = 0) {
  const server = http.createServer((req, res) => {
    const base = 'http://127.0.0.1:' + server.address().port;
    const u = new URL(req.url, base);
    const p = u.pathname;
    const send = (code, body, type = 'text/html', headers = {}) => { res.writeHead(code, { 'content-type': type, ...headers }); res.end(req.method === 'HEAD' ? undefined : body); };
    const xml = (s) => send(200, s, 'application/xml');
    switch (p) {
      case '/robots.txt': return send(200, 'User-agent: *\nDisallow: /private/\nAllow: /private/ok\nSitemap: ' + base + '/sitemap_index.xml\n', 'text/plain');
      case '/sitemap_index.xml': return xml('<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>' + base + '/pages.xml.gz</loc></sitemap><sitemap><loc>' + base + '/more.xml</loc></sitemap><sitemap><loc>' + base + '/missing-child.xml</loc></sitemap></sitemapindex>');
      case '/pages.xml.gz': {
        const s = '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
          '<url><loc>' + base + '/ok</loc><lastmod>2026-12-01</lastmod></url>' +
          '<url><loc>' + base + '/noindex</loc></url>' +
          '<url><loc>' + base + '/xrobots</loc></url>' +
          '<url><loc>' + base + '/redirect</loc></url>' +
          '<url><loc>' + base + '/broken</loc></url>' +
          '<url><loc>' + base + '/gone</loc></url>' +
          '<url><loc>' + base + '/error</loc></url>' +
          '<url><loc>' + base + '/canonical-other</loc></url>' +
          '<url><loc>' + base + '/private/secret</loc></url>' +
          '<url><loc>' + base + '/private/ok</loc></url>' +
          '<url><loc>' + base + '/no-canonical</loc></url>' +
          '<url><loc>' + base + '/ok</loc></url>' +
          '<url><loc>' + base + '/flaky</loc></url>' +
          '</urlset>';
        return send(200, gzipSync(s), 'application/gzip');
      }
      case '/more.xml': return send(200, base + '/plain-a\n' + base + '/loop\n', 'text/plain');
      case '/ok': return send(200, page('OK page', '<link rel="canonical" href="' + base + '/ok"><meta name="robots" content="index,follow">'));
      case '/noindex': return send(200, page('Noindex', '<meta name="robots" content="noindex, follow"><link rel="canonical" href="/noindex">'));
      case '/xrobots': return send(200, page('XRobots', '<link rel="canonical" href="/xrobots">'), 'text/html', { 'x-robots-tag': 'noindex' });
      case '/redirect': return send(301, '', 'text/plain', { location: '/ok' });
      case '/broken': return send(404, page('Not found'));
      case '/gone': return send(410, 'gone', 'text/plain');
      case '/error': return send(500, 'boom', 'text/plain');
      case '/canonical-other': return send(200, page('Canon', '<link rel="canonical" href="' + base + '/ok">'));
      case '/private/secret': return send(200, page('Secret', '<link rel="canonical" href="/private/secret">'));
      case '/private/ok': return send(200, page('Allowed', '<link rel="canonical" href="/private/ok">'));
      case '/no-canonical': return send(200, page('', ''));
      case '/plain-a': return send(200, page('Plain A', '<link rel="canonical" href="/plain-a">'));
      case '/loop': return send(302, '', 'text/plain', { location: '/loop' });
      case '/flaky':
        hits429++;
        if (hits429 <= 2) return send(429, 'slow down', 'text/plain', { 'retry-after': '1' });
        return send(200, page('Flaky', '<link rel="canonical" href="/flaky">'));
      case '/html-sitemap.xml': return send(200, page('Not a sitemap'));
      case '/nositemap-robots': return send(404, 'nope', 'text/plain');
      default: return send(404, 'not found', 'text/plain');
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
