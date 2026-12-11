import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, chmodSync, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createGateway, ProbeError } from './gateway.js';
import { createScanner } from './scan.js';
import { createStore } from './store.js';

const token = () => randomBytes(32).toString('base64url');
const matches = (presented, known) => known?.length === 43 && typeof presented === 'string' && /^[a-z0-9_-]{43}$/i.test(presented) &&
  timingSafeEqual(Buffer.from(presented), Buffer.from(known));

function writePrivate(path, data) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

function readPrivate(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
      throw new Error('Expected a private ModelTrace file');
    }
    return readFileSync(fd, 'utf8').trim();
  } finally { closeSync(fd); }
}

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/report.js': ['report.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

export function serveModelTrace({ port, scanner, fullToken, summaryToken, reportsToken }) {
  const pageToken = token();
  const origin = `http://127.0.0.1:${port}`;
  const headers = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; script-src 'self' ${origin}; style-src 'self' ${origin}; connect-src 'self' ${origin}; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* app: wails: http://wails.localhost; base-uri 'none'; form-action 'none'`,
  };
  return Bun.serve({
    hostname: '127.0.0.1', port, idleTimeout: 120, maxRequestBodySize: 160_000,
    async fetch(request) {
      if (request.headers.get('host') !== `127.0.0.1:${port}`) return new Response('Forbidden', { status: 403 });
      const { pathname } = new URL(request.url);
      const from = request.headers.get('origin');
      const cors = from === 'null' ? { 'Access-Control-Allow-Origin': 'null', Vary: 'Origin' } : {};
      const json = (value, status = 200) => Response.json(value, { status, headers: { ...headers, ...cors } });
      if (pathname === '/v1/page' && request.method === 'OPTIONS' && from === 'null') {
        return new Response(null, { status: 204, headers: { ...headers, ...cors, 'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type, X-ModelTrace-Page' } });
      }
      if (['/v1/summary', '/v1/mobile', '/v1/page', '/v1/reports'].includes(pathname)) {
        if (request.method !== 'POST') return json({ error: 'method' }, 405);
        if (pathname === '/v1/page') {
          if (from !== null && from !== 'null' && from !== origin) {
            return json({ error: 'forbidden' }, 403);
          }
          if (!matches(request.headers.get('x-modeltrace-page'), pageToken)) return json({ error: 'page_expired' }, 403);
        } else if (from || request.headers.has('sec-fetch-site') || !matches(request.headers.get('x-modeltrace-service'),
          pathname === '/v1/summary' ? summaryToken : pathname === '/v1/reports' ? reportsToken : fullToken)) {
          return json({ error: 'forbidden' }, 403);
        }
        if (pathname === '/v1/summary') return json(scanner.summary());
        if (!request.headers.get('content-type')?.startsWith('application/json')) return json({ error: 'content_type' }, 415);
        try {
          const body = await request.json();
          if (pathname === '/v1/reports') return json(await scanner.reports(body?.input));
          return json(await scanner.dispatch(pathname === '/v1/mobile' ? body?.input : body,
            pathname === '/v1/mobile' ? body?.providerLimit : undefined, pathname === '/v1/page', pathname === '/v1/mobile'));
        } catch (error) {
          if (error instanceof ProbeError) {
            const status = ['admin_required', 'forbidden'].includes(error.code) ? 403 : ['run_busy', 'write_busy'].includes(error.code) ? 409
              : error.code.startsWith('invalid_') ? 400 : 503;
            return json({ error: error.code }, status);
          }
          return json({ error: error instanceof SyntaxError ? 'invalid_request' : 'internal_error' }, error instanceof SyntaxError ? 400 : 503);
        }
      }
      const asset = Object.hasOwn(assets, pathname) && assets[pathname];
      if (!asset || !['GET', 'HEAD'].includes(request.method)) return new Response('Not found', { status: 404, headers });
      const file = Bun.file(new URL('../web/' + asset[0], import.meta.url));
      if (pathname === '/') {
        if (from && from !== 'null' && from !== origin) return new Response('Forbidden', { status: 403, headers });
        return new Response(request.method === 'HEAD' ? null : (await file.text()).replace('__PAGE_KEY__', pageToken),
          { headers: { ...headers, 'Content-Type': asset[1] } });
      }
      return new Response(request.method === 'HEAD' ? null : file, { headers: { ...headers, ...cors, 'Content-Type': asset[1] } });
    },
  });
}

let server;
function start(directory, port, mobileBridge, remaining) {
  if (server) return;
  const later = () => { if (remaining > 0) setTimeout(() => start(directory, port, mobileBridge, remaining - 1), 500).unref(); };
  let gateway;
  try { gateway = JSON.parse(readFileSync(join(directory, 'gateway.json'), 'utf8')); }
  catch { later(); return; }
  if (gateway.pid !== process.ppid) { later(); return; }

  let store;
  try {
    const folder = join(directory, 'model-trace-batch');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory()) throw new Error('Invalid ModelTrace data directory');
    if (process.getuid) chmodSync(folder, 0o700);
    const secretPath = join(folder, 'identity');
    if (!readPrivate(secretPath)) writePrivate(secretPath, token());
    const adminKey = process.env.MAGPIE_MODEL_TRACE_ADMIN_KEY ?? readPrivate(join(folder, 'admin-key'));
    const host = createGateway({ url: gateway.addr || '127.0.0.1:3425', adminKey, secret: readPrivate(secretPath) });
    const fullToken = mobileBridge ? token() : undefined;
    const summaryToken = mobileBridge ? token() : undefined;
    const reportsToken = mobileBridge ? token() : undefined;
    let scanner;
    // Take the one service port before recovering persisted runs.
    server = serveModelTrace({ port, fullToken, summaryToken, reportsToken, scanner: {
      dispatch: (...args) => scanner?.dispatch(...args) ?? Promise.reject(new ProbeError('gateway_unavailable')),
      reports: input => scanner?.reports(input) ?? Promise.reject(new ProbeError('gateway_unavailable')),
      summary: () => scanner?.summary() ?? { available: false },
    } });
    store = createStore(join(folder, 'history.sqlite'));
    scanner = createScanner({ gateway: host, store });
    for (const [name, key] of [['mobile-v1.json', fullToken], ['summary-v1.json', summaryToken], ['reports-v1.json', reportsToken]]) {
      const path = join(folder, name);
      if (key) writePrivate(path, JSON.stringify({ version: 1, port, key }));
      else rmSync(path, { force: true });
    }
    function poll() {
      try { scanner.tick(); }
      catch { console.error('Model fingerprints could not schedule the next batch.'); }
    }
    setInterval(poll, 15_000).unref();
    poll();
  } catch (error) {
    server?.stop(true);
    server = undefined;
    store?.close();
    if (error?.code === 'EADDRINUSE' && remaining > 0) { later(); return; }
    console.error('Model fingerprints could not start. Check the local gateway and plugin port.');
  }
}

export default {
  id: 'magpie-plugin-model-trace-batch',
  async server(input, options = {}) {
    const port = Number(options.port ?? 45676);
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
      setTimeout(() => start(input.directory || process.cwd(), port, options.mobileBridge === true, 24), 0).unref();
    }
    return {};
  },
};
