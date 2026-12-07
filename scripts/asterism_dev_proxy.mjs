#!/usr/bin/env node
// Local test server: the dashboard and a remote Asterism server on ONE origin.
//
// A locally served dashboard cannot call a production Asterism server
// directly: the server's CORS_ORIGIN does not list localhost, so the browser
// hides every answer. This server listens on one port and
//   /api/v1/*      -> proxies to the Asterism server (default: production)
//   anything else  -> serves the built dashboard (default: dist-dash/)
// so the page and the API share an origin and CORS never comes into play.
// In the Asterism panel, enter this server's address (http://localhost:8020)
// as the server; asterism.js accepts http for localhost.
//
// It serves the files itself rather than proxying `python -m http.server`:
// that server's listen backlog is 5, and the kernel's burst of parallel
// package downloads overflowed it (ECONNRESET, then a kernel that never
// started).
//
// Usage (after `pixi run -e dash build-dash`):
//   pixi run node --use-system-ca scripts/asterism_dev_proxy.mjs \
//       [--port 8020] [--upstream https://scheduler.first-light-systems.com] \
//       [--root dist-dash]
// --use-system-ca: this machine's TLS chain only verifies against the Windows
// store. Verification stays on.
//
// Development only: it listens on 127.0.0.1, and credentials pass through it
// in the clear on loopback before going out over TLS.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8020' },
    upstream: { type: 'string', default: 'https://scheduler.first-light-systems.com' },
    root: { type: 'string', default: 'dist-dash' },
  },
});
const upstream = new URL(values.upstream);
const root = path.resolve(values.root);
const port = Number(values.port);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.ipynb': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.py': 'text/x-python; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.gz': 'application/gzip',
  '.zip': 'application/zip',
  '.whl': 'application/zip',
};

function serveStatic(req, res) {
  let rel;
  try {
    rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  let file = path.join(root, rel);
  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) {
      if (!rel.endsWith('/')) {
        res.writeHead(301, { location: rel + '/' }).end();
        return;
      }
      file = path.join(file, 'index.html');
      st = fs.existsSync(file) ? fs.statSync(file) : null;
    }
    if (err || !st || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
      return;
    }
    const etag = `"${st.size}-${Math.floor(st.mtimeMs)}"`;
    const headers = {
      'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'last-modified': st.mtime.toUTCString(),
      etag,
      'cache-control': 'no-cache',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers).end();
      return;
    }
    headers['content-length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(file).pipe(res);
  });
}

// Hop-by-hop headers, plus the browser's origin headers: the upstream sees a
// plain server-to-server request, not a cross-origin one from localhost.
const DROP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade',
  'te', 'trailer', 'host', 'origin', 'referer',
]);

function proxyApi(req, res) {
  const url = new URL(req.url, upstream);
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!DROP.has(name)) headers[name] = value;
  }
  headers.host = url.host;
  const started = Date.now();
  const out = https.request(url, { method: req.method, headers }, (up) => {
    const back = {};
    for (const [name, value] of Object.entries(up.headers)) {
      if (!DROP.has(name) && !name.startsWith('access-control-')) back[name] = value;
    }
    const expected = Number(up.headers['content-length']) || 0;
    let sent = 0;
    up.on('data', (chunk) => { sent += chunk.length; });
    res.writeHead(up.statusCode, up.statusMessage, back);
    up.pipe(res);
    const secs = () => ((Date.now() - started) / 1000).toFixed(1);
    const of = () => (expected ? ` of ${expected}` : '');
    up.on('end', () => {
      console.log(`${req.method} ${url.pathname} ${up.statusCode} end: ${sent}${of()} bytes in ${secs()}s`);
    });
    // A plain pipe does not end `res` when the source errors or closes early,
    // so the browser hangs. Destroy `res` instead: the fetch then fails and
    // the page can retry. Log where the bytes stopped, to place the blame.
    up.on('error', (err) => {
      console.error(`${req.method} ${url.pathname} upstream error after ${sent}${of()} bytes in ${secs()}s: ${err.code || err.message}`);
      res.destroy(err);
    });
    up.on('close', () => {
      if (!up.complete && !res.writableEnded) {
        console.error(`${req.method} ${url.pathname} upstream closed early: ${sent}${of()} bytes in ${secs()}s`);
        res.destroy(new Error('upstream closed before the response was complete'));
      }
    });
  });
  out.on('error', (err) => {
    console.error(`${req.method} ${req.url} -> ${url.origin}: ${err.message}`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end(`proxy error: ${err.message}\n`);
  });
  // If the browser goes away (tab closed, or the page's Abort button), stop
  // pulling from upstream rather than finishing the download into a void.
  res.on('close', () => { if (!res.writableEnded) out.destroy(); });
  req.pipe(out);
}

if (upstream.protocol !== 'https:') throw new Error('--upstream must be https');
if (!fs.existsSync(path.join(root, 'index.html'))) {
  throw new Error(`${root} has no index.html: run \`pixi run -e dash build-dash\` first`);
}

http
  .createServer((req, res) => {
    if (req.url.startsWith('/api/v1/')) {
      console.log(`${req.method} ${req.url.split('?')[0]} -> ${upstream.origin}`);
      proxyApi(req, res);
    } else {
      serveStatic(req, res);
    }
  })
  .listen(port, '127.0.0.1', () => {
    console.log(`http://localhost:${port}  (/api/v1 -> ${upstream.origin}, files from ${root})`);
  });
