import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createGateway } from '../src/gateway.js';
import { challenges, sample } from '../src/probes.js';

const magpie = process.env.MODEL_TRACE_MAGPIE_TEST_BIN;
if (!magpie) throw new Error('Set MODEL_TRACE_MAGPIE_TEST_BIN to the Magpie executable');
const repo = resolve(import.meta.dir, '..');
const spec = process.env.MODEL_TRACE_MAGPIE_TEST_SPEC ?? repo;
const mobileBridge = process.env.MODEL_TRACE_MAGPIE_TEST_MOBILE === '1';
const scratch = mkdtempSync(join(tmpdir(), 'magpie-modeltrace-'));
const directory = join(scratch, 'config/magpie');
mkdirSync(directory, { recursive: true, mode: 0o700 });
writeFileSync(join(directory, 'settings.json'), JSON.stringify({ noAccountDiscovery: true }));
const bunDirectory = join(scratch, 'cache/magpie/bun/1.4.2');
mkdirSync(bunDirectory, { recursive: true, mode: 0o700 });
symlinkSync(process.execPath, join(bunDirectory, 'magpie-bun'));
function freePort() {
  const socket = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const { port } = socket;
  socket.stop(true);
  return port;
}
const gatewayPort = freePort();
const pagePort = freePort();
const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
const env = { ...process.env, XDG_CONFIG_HOME: join(scratch, 'config'), XDG_CACHE_HOME: join(scratch, 'cache'),
  MAGPIE_ADDR: '127.0.0.1:' + gatewayPort, MAGPIE_PLUGIN_MARKET: 'off',
  PATH: join(process.execPath, '..') + ':' + process.env.PATH };
delete env.MAGPIE_MODEL_TRACE_ADMIN_KEY;

const seen = new Set();
const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  if (req.method !== 'POST') return Response.json({ object: 'list', data: [{ object: 'model', id: 'gpt-6-luna', owned_by: 'fixture' }] });
  const body = await req.json();
  seen.add(req.headers.get('authorization'));
  const prompt = body.messages?.at(-1)?.content ?? '';
  const count = Number(String(prompt).match(/(3[0-4][0-9]) 个/)?.[1] ?? 325);
  return Response.json({ id: 'chatcmpl-fixture-' + randomUUID(), object: 'chat.completion', created: 1, model: 'gpt-6-luna',
    choices: [{ index: 0, message: { role: 'assistant', content: Array.from({ length: count }, (_, i) => i * 133 % 355 + 1).join(', ') }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 180, completion_tokens: 900, total_tokens: 1080 } });
} });

async function cli(args, input) {
  const child = Bun.spawn([magpie, ...args], { env, stdout: 'pipe', stderr: 'ignore', stdin: input === undefined ? 'ignore' : new Blob([input]) });
  const stdout = await new Response(child.stdout).text();
  assert.equal(await child.exited, 0, `${args[0]} ${args[1]} failed in the isolated Magpie profile`);
  return stdout;
}

let serving;
try {
  await cli(['provider', 'add', 'modeltrace-fixture', 'url=' + upstream.url + 'v1', 'key=synthetic-trace-one', 'models=gpt-6-luna']);
  await cli(['provider', 'keys', 'modeltrace-fixture', 'add', 'synthetic-trace-two']);
  const adminKey = randomBytes(24).toString('base64url');
  await cli(['gateway-key', 'add', 'modeltrace-fixture-admin', '--key', '-'], adminKey);
  const keys = await cli(['gateway-key', 'list']);
  const adminId = keys.split('\n').find(line => line.split(/\s+/)[1] === 'modeltrace-fixture-admin')?.split(/\s+/)[0];
  assert(adminId);
  await cli(['gateway-key', 'admin', adminId, 'local']);
  const dataDir = join(directory, 'model-trace-batch');
  mkdirSync(dataDir, { mode: 0o700 });
  writeFileSync(join(dataDir, 'admin-key'), adminKey, { mode: 0o600 });
  await cli(['plugin', 'add', spec]);
  await cli(['plugin', 'options', spec, JSON.stringify({ port: pagePort, mobileBridge })]);
  serving = Bun.spawn([magpie, 'serve'], { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  const page = `http://127.0.0.1:${pagePort}`;
  let html;
  for (let attempt = 0; attempt < 140; attempt++) {
    try {
      const response = await fetch(page);
      if (response.ok) { html = await response.text(); break; }
    } catch { /* The Magpie host starts the service asynchronously. */ }
    await Bun.sleep(100);
  }
  assert(html, 'Plugin must load in the native Magpie host');
  const gateway = createGateway({ url: gatewayUrl, adminKey, secret: 'synthetic-trace-session' });
  const accounts = await gateway.accounts('modeltrace-fixture', false);
  assert.equal(accounts.length, 2);
  const model = 'modeltrace-fixture/gpt-6-luna';
  const question = challenges()[0];
  for (const account of accounts) assert(sample(await gateway.probe({ ...account, model }, question), question.expected_count));
  assert.equal(seen.size, 2, 'Native pinning must send requests on different keys');
  assert.equal(await gateway.update(accounts[0], false), false);
  const disabled = (await gateway.accounts('modeltrace-fixture', false)).find(account => account.accountId === accounts[0].accountId);
  assert.equal(disabled.enabled, false);
  assert(sample(await gateway.probe({ ...disabled, model }, question), question.expected_count),
    'Native pinning must probe a disabled account without enabling it');
  assert.equal((await gateway.accounts('modeltrace-fixture', false)).find(account => account.accountId === disabled.accountId).enabled, false);
  assert.equal(await gateway.update(disabled, true), true);
  for (const name of ['mobile-v1.json', 'summary-v1.json', 'reports-v1.json']) {
    assert.equal(existsSync(join(dataDir, name)), mobileBridge, name);
  }
  const descriptor = join(dataDir, 'mobile-v1.json');
  const endpoint = mobileBridge ? JSON.parse(readFileSync(descriptor, 'utf8')) : { key: 'a'.repeat(43) };
  const mobileState = await fetch(page + '/v1/mobile', { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-ModelTrace-Service': endpoint.key,
  }, body: JSON.stringify({ input: {op: 'state'} }) });
  assert.equal(mobileState.status, mobileBridge ? 200 : 403);
  if (mobileBridge) assert.equal((await mobileState.json()).manage, true);
  const reportsEndpoint = mobileBridge ? JSON.parse(readFileSync(join(dataDir, 'reports-v1.json'), 'utf8')) : endpoint;
  async function reports(op, key = reportsEndpoint.key) {
    return fetch(page + '/v1/reports', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-ModelTrace-Service': key,
    }, body: JSON.stringify({ input: { op } }) });
  }
  const reportsState = await reports('state');
  assert.equal(reportsState.status, mobileBridge ? 200 : 403);
  if (mobileBridge) {
    assert.equal((await reportsState.json()).readOnly, true);
    assert.equal((await reports('start')).status, 403);
    assert.equal((await reports('state', endpoint.key)).status, 403);
  }
  const pageKey = html.match(/name="modeltrace-page" content="([\w-]{43})"/)?.[1];
  assert(pageKey, 'The page must receive its own service key');
  async function desktop(input, status = 200) {
    const response = await fetch(page + '/v1/page', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-ModelTrace-Page': pageKey, Origin: 'null',
    }, body: JSON.stringify(input) });
    assert.equal(response.status, status);
    return response.json();
  }
  assert.equal((await desktop({ op: 'state' })).manage, true);
  assert.deepEqual(await desktop({ op: 'start', provider: 'modeltrace-fixture', model }, 400), { error: 'invalid_selection' });
  assert.equal((await desktop({ op: 'preview' })).total, 0);
  assert.deepEqual(await desktop({ op: 'inspection' }), { cron: '', models: [], accountIds: null });
  const inspected = { cron: '', models: ['gpt-6-luna'], accountIds: [] };
  assert.deepEqual(await desktop({ op: 'inspection', ...inspected }), inspected);
  assert.deepEqual(await desktop({ op: 'inspection' }), inspected);
  seen.clear();
  const { runId } = await desktop({ op: 'start' });
  let detail;
  for (let attempt = 0; attempt < 70; attempt++) {
    detail = await desktop({ op: 'details', runId });
    if (detail.run?.status !== 'running') break;
    await Bun.sleep(100);
  }
  assert.equal(detail.run?.status, 'completed');
  assert.equal(detail.rows.length, 0);
  assert.equal(detail.run.reason, 'no_targets');
  assert.equal(seen.size, 0, 'The plugin must not probe API keys or other providers');
  const preview = await desktop({ op: 'preview' });
  assert.equal(preview.total, 0);
  assert.deepEqual(preview.modelOptions, []);
  assert.deepEqual(preview.accountOptions, []);
  const named = await desktop({ op: 'details', runId });
  assert.equal(named.rows.length, 0);
  console.log(`Verified native installation, page settings, disabled-account pinning, disable/restore readbacks, excluded API keys, and read-only reports with the mobile bridge ${mobileBridge ? 'enabled' : 'off'}.`);
} finally {
  upstream.stop(true);
  if (serving) { serving.kill(); await serving.exited; }
  rmSync(scratch, { recursive: true, force: true });
}
