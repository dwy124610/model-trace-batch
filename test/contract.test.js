import { expect, test } from 'bun:test';
import { serveModelTrace } from '../src/index.js';

test('authenticated summary has an independent read-only capability', async () => {
  const socket = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = socket.port;
  socket.stop(true);
  const full = 'a'.repeat(43), summary = 'b'.repeat(43);
  const server = serveModelTrace({ port, fullToken: full, summaryToken: summary, scanner: {
    summary: () => ({ available: true, at: 1, total: 8, anomalies: 2 }),
    dispatch: body => ({ op: body.op }),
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
    expect(await (await call('mobile', full)).json()).toEqual({ op: 'apply' });
  } finally { server.stop(true); }
});
