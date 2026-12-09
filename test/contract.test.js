import { expect, test } from 'bun:test';
import { serveModelTrace } from '../src/index.js';

test('authenticated summary has an independent read-only capability', async () => {
  const socket = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = socket.port;
  socket.stop(true);
  const full = 'a'.repeat(43), summary = 'b'.repeat(43);
  const server = serveModelTrace({ port, fullToken: full, summaryToken: summary, scanner: {
    summary: () => ({ available: true, at: 1, total: 8, anomalies: 2 }),
    dispatch: (body, _, page, mobile) => ({ op: body.op, ...(page ? { page } : {}), ...(mobile ? { mobile } : {}) }),
  } });
  const call = (route, key, origin) => fetch(`http://127.0.0.1:${port}/v1/${route}`, { method: 'POST',
    headers: { 'X-ModelTrace-Service': key, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ input: { op: 'apply' } }) });
  try {
    const style = await fetch(`http://127.0.0.1:${port}/style.css`, { method: 'HEAD', headers: { Origin: 'null' } });
    expect(style.status).toBe(200);
    expect(style.headers.get('access-control-allow-origin')).toBe('null');
    expect(style.headers.get('content-security-policy')).toContain('wails: http://wails.localhost');
    expect(await (await call('summary', summary)).json()).toEqual({ available: true, at: 1, total: 8, anomalies: 2 });
    expect((await call('mobile', summary)).status).toBe(403);
    expect((await call('summary', full)).status).toBe(403);
    expect((await call('mobile', full, 'null')).status).toBe(403);
    expect(await (await call('mobile', full)).json()).toEqual({ op: 'apply', mobile: true });
    const root = `http://127.0.0.1:${port}`;
    const html = await (await fetch(root)).text();
    const pageKey = html.match(/name="modeltrace-page" content="([\w-]{43})"/)?.[1];
    const page = key => fetch(root + '/v1/page', { method: 'POST',
      headers: { 'X-ModelTrace-Page': key, 'Content-Type': 'application/json', Origin: 'null' },
      body: JSON.stringify({ op: 'inspection' }),
    });
    expect((await page(full)).status).toBe(403);
    expect(await (await page(full)).json()).toEqual({ error: 'page_expired' });
    const deniedOrigin = await fetch(root + '/v1/page', { method: 'POST',
      headers: { 'X-ModelTrace-Page': pageKey, 'Content-Type': 'application/json', Origin: 'https://untrusted.invalid' },
      body: JSON.stringify({ op: 'inspection' }),
    });
    expect(deniedOrigin.status).toBe(403);
    expect(await deniedOrigin.json()).toEqual({ error: 'forbidden' });
    expect(await (await page(pageKey)).json()).toEqual({ op: 'inspection', page: true });
  } finally { server.stop(true); }
});

test('a host restart expires old pages before dispatch and a fresh page can start once', async () => {
  const socket = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = socket.port;
  socket.stop(true);
  let starts = 0;
  const scanner = { dispatch: () => ({ starts: ++starts }) };
  let server = serveModelTrace({ port, scanner });
  const root = `http://127.0.0.1:${port}`;
  const key = async () => (await (await fetch(root)).text()).match(/name="modeltrace-page" content="([\w-]{43})"/)[1];
  const start = token => fetch(root + '/v1/page', { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-ModelTrace-Page': token, Origin: 'null',
  }, body: JSON.stringify({ op: 'start' }) });
  try {
    const previous = await key();
    server.stop(true);
    server = serveModelTrace({ port, scanner });
    const expired = await start(previous);
    expect(expired.status).toBe(403);
    expect(await expired.json()).toEqual({ error: 'page_expired' });
    expect(starts).toBe(0);
    const fresh = await key();
    expect(fresh).not.toBe(previous);
    expect(await (await start(fresh)).json()).toEqual({ starts: 1 });
    expect(starts).toBe(1);
    const document = await fetch(root, { headers: { Origin: 'null' } });
    expect(document.headers.get('access-control-allow-origin')).toBeNull();
  } finally { server.stop(true); }
});
