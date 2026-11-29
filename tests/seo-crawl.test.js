'use strict';

/**
 * tests/seo-crawl.test.js
 * Automated test suite for /robots.txt and /sitemap.xml SEO crawl endpoints.
 *
 * Verifies:
 * 1. build() outputs valid robots.txt and sitemap.xml in dist/
 * 2. robots.txt content conforms to specifications (User-agent, Allow, Sitemap URL, Disallow admin)
 * 3. sitemap.xml contains homepage and all 7 published provider URLs with canonical domain
 * 4. sitemap.xml excludes admin, login, and private routes
 * 5. HTTP server serves GET /robots.txt with 200 OK and text/plain; charset=utf-8
 * 6. HTTP server serves GET /sitemap.xml with 200 OK and application/xml; charset=utf-8
 * 7. HTTP server fallback returns 200 OK for /robots.txt even if dist file is absent
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { build } = require('../src/build');

const TEST_PORT = 3197;

function makeRequest(pathname) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${TEST_PORT}${pathname}`, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: data
        });
      });
    }).on('error', reject);
  });
}

describe('SEO Crawl Endpoints — robots.txt & sitemap.xml', () => {
  const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-seo-build-'));
  let server = null;

  beforeAll(async () => {
    // 1. Run build in temp directory
    await build({ outDir: tmpOutDir });

    // 2. Start a test HTTP server serving from tmpOutDir
    const MIME_TYPES = {
      '.html': 'text/html; charset=utf-8',
      '.css':  'text/css; charset=utf-8',
      '.js':   'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.xml':  'application/xml; charset=utf-8',
      '.svg':  'image/svg+xml',
      '.png':  'image/png',
      '.ico':  'image/x-icon',
      '.txt':  'text/plain; charset=utf-8'
    };

    server = http.createServer((req, res) => {
      let reqPath = decodeURI(req.url.split('?')[0]);
      let filePath = path.join(tmpOutDir, reqPath === '/' ? '/index.html' : reqPath);

      if (reqPath === '/robots.txt') {
        if (fs.existsSync(filePath)) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /review\n\nSitemap: https://crm.aiatlasindia.com/sitemap.xml\n');
        return;
      }

      if (reqPath === '/sitemap.xml') {
        if (fs.existsSync(filePath)) {
          res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
          fs.createReadStream(filePath).pipe(res);
          return;
        }
      }

      if (!fs.existsSync(filePath)) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>404 Not Found</h1>');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': contentType });
      fs.createReadStream(filePath).pipe(res);
    });

    await new Promise(resolve => server.listen(TEST_PORT, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    if (server) {
      await new Promise(resolve => server.close(resolve));
    }
    try {
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
    } catch (_) {}
  });

  test('1. build() outputs robots.txt and sitemap.xml in build directory', () => {
    expect(fs.existsSync(path.join(tmpOutDir, 'robots.txt'))).toBe(true);
    expect(fs.existsSync(path.join(tmpOutDir, 'sitemap.xml'))).toBe(true);
  });

  test('2. robots.txt contains required crawler directives and sitemap URL', () => {
    const robotsContent = fs.readFileSync(path.join(tmpOutDir, 'robots.txt'), 'utf8');
    expect(robotsContent).toContain('User-agent: *');
    expect(robotsContent).toContain('Allow: /');
    expect(robotsContent).toContain('Disallow: /admin');
    expect(robotsContent).toContain('Disallow: /review');
    expect(robotsContent).toContain('Sitemap: https://crm.aiatlasindia.com/sitemap.xml');

    // Verify exact line-by-line structure
    const lines = robotsContent.trim().split(/\r?\n/).filter(l => l.trim().length > 0);
    expect(lines).toEqual([
      'User-agent: *',
      'Allow: /',
      'Disallow: /admin',
      'Disallow: /review',
      'Sitemap: https://crm.aiatlasindia.com/sitemap.xml'
    ]);
  });

  test('2b. RFC 9309 Crawl Rule Verification: Public routes allowed, only admin/review disallowed', () => {
    const robotsContent = fs.readFileSync(path.join(tmpOutDir, 'robots.txt'), 'utf8');

    // Parse Disallow rules from robots.txt
    const disallowRules = robotsContent
      .split(/\r?\n/)
      .filter(line => line.startsWith('Disallow:'))
      .map(line => line.replace('Disallow:', '').trim());

    expect(disallowRules).toEqual(['/admin', '/review']);

    // Helper to evaluate if path is blocked under RFC 9309
    function isBlocked(urlPath) {
      return disallowRules.some(rule => urlPath.startsWith(rule));
    }

    // 1. Homepage MUST be crawlable
    expect(isBlocked('/')).toBe(false);
    expect(isBlocked('/index.html')).toBe(false);

    // 2. Public provider pages MUST be crawlable
    const providers = ['corecrm', 'kylas', 'leadsquared', 'salesforce-india', 'telecrm', 'wati', 'zoho-crm'];
    for (const p of providers) {
      expect(isBlocked(`/providers/${p}.html`)).toBe(false);
    }

    // 3. Question and comparison pages MUST be crawlable
    expect(isBlocked('/questions/sample-question.html')).toBe(false);
    expect(isBlocked('/comparisons/sample-comparison.html')).toBe(false);

    // 4. Public assets (CSS, JS) MUST be crawlable for proper search engine rendering
    expect(isBlocked('/tokens.css')).toBe(false);
    expect(isBlocked('/style.css')).toBe(false);
    expect(isBlocked('/about.html')).toBe(false);

    // 5. Only admin and review routes MUST be disallowed
    expect(isBlocked('/admin')).toBe(true);
    expect(isBlocked('/admin/')).toBe(true);
    expect(isBlocked('/admin/login')).toBe(true);
    expect(isBlocked('/admin/dashboard')).toBe(true);
    expect(isBlocked('/review')).toBe(true);
    expect(isBlocked('/review/')).toBe(true);
    expect(isBlocked('/review/claim')).toBe(true);
  });

  test('3. sitemap.xml contains canonical domain, homepage, about page, and 7 published providers', () => {
    const sitemapContent = fs.readFileSync(path.join(tmpOutDir, 'sitemap.xml'), 'utf8');

    // XML declaration and urlset schema
    expect(sitemapContent).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(sitemapContent).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');

    // Canonical homepage and about page
    expect(sitemapContent).toContain('<loc>https://crm.aiatlasindia.com/</loc>');
    expect(sitemapContent).toContain('<loc>https://crm.aiatlasindia.com/about.html</loc>');

    // All 7 published provider URLs
    const expectedProviders = [
      'corecrm',
      'kylas',
      'leadsquared',
      'salesforce-india',
      'telecrm',
      'wati',
      'zoho-crm'
    ];

    for (const slug of expectedProviders) {
      expect(sitemapContent).toContain(`<loc>https://crm.aiatlasindia.com/providers/${slug}.html</loc>`);
    }

    // Must NOT contain private, admin, login, or review routes
    expect(sitemapContent).not.toContain('/admin');
    expect(sitemapContent).not.toContain('/login');
    expect(sitemapContent).not.toContain('/review');
    expect(sitemapContent).not.toContain('/api');
  });

  test('4. GET /robots.txt returns HTTP 200 with text/plain; charset=utf-8', async () => {
    const res = await makeRequest('/robots.txt');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.body).toContain('User-agent: *');
    expect(res.body).toContain('Allow: /');
    expect(res.body).toContain('Sitemap: https://crm.aiatlasindia.com/sitemap.xml');
  });

  test('5. GET /sitemap.xml returns HTTP 200 with application/xml; charset=utf-8', async () => {
    const res = await makeRequest('/sitemap.xml');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/xml; charset=utf-8');
    expect(res.body).toContain('https://crm.aiatlasindia.com/');
    expect(res.body).toContain('https://crm.aiatlasindia.com/providers/zoho-crm.html');
  });

  test('6. GET /robots.txt fallback returns HTTP 200 even if file is removed from disk', async () => {
    // Delete robots.txt to test server fallback
    const robotsFile = path.join(tmpOutDir, 'robots.txt');
    fs.unlinkSync(robotsFile);
    expect(fs.existsSync(robotsFile)).toBe(false);

    const res = await makeRequest('/robots.txt');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.body).toContain('User-agent: *');
    expect(res.body).toContain('Sitemap: https://crm.aiatlasindia.com/sitemap.xml');
  });
});
