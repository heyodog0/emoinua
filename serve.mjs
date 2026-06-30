/* serve.mjs — zero-dependency local dev server that sets the COOP/COEP headers
 * needed for cross-origin isolation (SharedArrayBuffer -> threads + run-ahead).
 * A plain `python -m http.server` will NOT set these, so threads stay off.
 *
 *   node serve.mjs            # http://localhost:8080
 *   PORT=3000 node serve.mjs
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

const root = process.cwd();
const port = Number(process.env.PORT) || 8080;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bps': 'application/octet-stream',
  '.ips': 'application/octet-stream',
  '.ups': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const ISO_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'cross-origin'
};

createServer(async (req, res) => {
  const headers = { ...ISO_HEADERS };
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400, headers); return res.end('bad request');
  }
  if (pathname === '/' || pathname.endsWith('/')) pathname += 'index.html';
  else if (!extname(pathname)) pathname += '/index.html';   // /path-b -> /path-b/index.html

  const file = normalize(join(root, pathname));
  if (!file.startsWith(root + sep) && file !== root) {
    res.writeHead(403, headers); return res.end('forbidden');
  }
  try {
    const data = await readFile(file);
    headers['Content-Type'] = TYPES[extname(file)] || 'application/octet-stream';
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    res.writeHead(404, headers);
    res.end('not found: ' + pathname);
  }
}).listen(port, () => {
  console.log(`serving ${root}`);
  console.log(`→ http://localhost:${port}  (COOP/COEP enabled — crossOriginIsolated should be true)`);
});
