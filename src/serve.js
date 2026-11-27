'use strict';
require('dotenv').config();
/**
 * src/serve.js
 * Lightweight local HTTP static server for dist/
 * Zero dependencies, works on any modern Node.js
 */
const http = require('http');
const fs   = require('fs');
const path = require('path');
const { handleReviewRequest } = require('./review/server');
const { initApplicationDatabase } = require('./db/startup');

const PORT = process.env.PORT || 3000;
const DIST = path.resolve(__dirname, '../dist');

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

const server = http.createServer(async (req, res) => {
  let reqPath = decodeURI(req.url.split('?')[0]);

  // Dynamic Level 4 Review Portal & Editorial Admin
  if (reqPath.startsWith('/review') || reqPath.startsWith('/admin')) {
    try {
      const handled = await handleReviewRequest(req, res);
      if (handled) return;
    } catch (err) {
      console.error('[Server Error in Review Handler]:', err);
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('500 Internal Server Error');
      return;
    }
  }

  if (reqPath === '/') reqPath = '/index.html';

  let filePath = path.join(DIST, reqPath);

  // Security: prevent path traversal out of dist
  if (!filePath.startsWith(DIST)) {
    res.writeHead(403);
    res.end('403 Forbidden');
    return;
  }

  // Directory handling: look for index.html
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }

  // Dedicated handler/fallback for /robots.txt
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

  // Dedicated handler/fallback for /sitemap.xml
  if (reqPath === '/sitemap.xml') {
    if (fs.existsSync(filePath)) {
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      fs.createReadStream(filePath).pipe(res);
      return;
    }
  }

  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<h1>404 Not Found</h1><p>Cannot find ${reqPath}</p><p><a href="/">&larr; Back to Home</a></p>`);
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  res.writeHead(200, { 'Content-Type': contentType });
  fs.createReadStream(filePath).pipe(res);
});

// Initialize application database before listening for requests
(async () => {
  try {
    const startupRes = await initApplicationDatabase();
    // If dist/index.html is missing or if DB was newly hydrated from R2 snapshot or seed, rebuild dist
    const indexPath = path.join(DIST, 'index.html');
    if (!fs.existsSync(indexPath) || startupRes?.hydrated || startupRes?.seeded) {
      console.log('[Startup] Building static site in dist/ from database...');
      const { build } = require('./build');
      await build();
    }

    server.listen(PORT, '0.0.0.0', () => {
      console.log(`\n==================================================`);
      console.log(`  AI Atlas India — CRM Local Server Running!`);
      console.log(`  URL: http://localhost:${PORT}`);
      console.log(`  Serving folder: ${DIST}`);
      console.log(`==================================================\n`);
    });
  } catch (err) {
    console.error('[Fatal Startup Failure]:', err.message);
    process.exit(1);
  }
})();
