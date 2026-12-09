import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { currentSlot, createScanner } from '../src/scan.js';
import { createStore } from '../src/store.js';
import { createGateway, matchesRoute, ProbeError } from '../src/gateway.js';
import { bankVersion, challenges, outcome, sample, score } from '../src/probes.js';
import provenance from '../vendor/provenance.json' with { type: 'json' };

const accepted = model => ({ accepted: model, candidate: model, score: 0.94, reason: null });
const managed = (provider, suffix, models, kind = 'key') => ({
  accountId: suffix.repeat(43), provider, nativeId: suffix.repeat(10), pin: `${provider}/${suffix.repeat(10)}`,
  enabled: true, kind, label: `Account ${suffix}`, models,
});
const skipDelay = async () => {};
const output = question => Array.from({ length: question.expected_count }, (_, i) => (i * 133) % 355 + 1).join(', ');

test('bundled reference matches its origin and valid three-challenge scoring', () => {
  for (const entry of provenance.files) {
    const actual = readFileSync(new URL('../vendor/' + entry.local, import.meta.url));
    expect(createHash('sha256').update(actual).digest('hex')).toBe(entry.sha256);
  }
  const generated = challenges();
  expect(new Set(generated.map(q => q.expected_count)).size).toBe(3);
  expect(sample('explanation, 2, 3', 330)).toBeNull();
  expect(sample('356, 1', 330)).toBeNull();
  expect(score(generated.map(q => sample(output(q), q.expected_count)))).toHaveProperty('score');
  expect(outcome('gpt-6-luna', accepted('gpt-6-sol'))).toBeNull();
  expect(outcome('gpt-6-luna', accepted('gpt-6-sol'), accepted('gpt-6-sol')).status).toBe('mismatch');
  expect(outcome('gpt-6-luna', accepted('gpt-6-sol'), accepted('gpt-6-luna')).status).toBe('review');
  expect(outcome('gpt-6.1-sol', accepted('gpt-6-astra'), accepted('gpt-6-astra')).status).toBe('review');
});

test('route proof requires the requested model, completed single try and pinned account', () => {
  const target = { ...managed('fixture', 'a', []), model: 'fixture/gpt-6-luna' };
  const seat = { id: 'fixture#aaaaaaaaaa', model: target.model, provider: target.provider, kind: 'key' };
  const route = { done: true, asked: target.model, pinned: target.pin, order: [seat], tries: [{ ...seat, done: true, status: 200 }] };
  expect(matchesRoute(route, target)).toBe(true);
  expect(matchesRoute({ ...route, pinned: 'fixture/other' }, target)).toBe(false);
  expect(matchesRoute({ ...route, order: [{ ...seat, id: 'fixture#bbbbbbbbbb' }] }, target)).toBe(false);
  expect(matchesRoute({ ...route, tries: [...route.tries, { ...route.tries[0], status: 429 }] }, target)).toBe(false);
  const login = { ...target, kind: 'account', user: 'known@example.invalid' };
  expect(matchesRoute({ ...route, order: [{ ...seat, kind: 'account', who: login.user }] }, login)).toBe(true);
});

test('five-field cron matches Beijing minutes, ranges, steps and calendar-day rules', () => {
  const at = value => Date.parse(`${value}+08:00`);
  const now = at('2026-12-09T09:40:00');
  expect(currentSlot(now, '*/15 9-10 * * 1-5')).toBe('2026-12-09T09:30:00+08:00');
  expect(currentSlot(now, '0 9 1 * 3')).toBe('2026-12-09T09:00:00+08:00');
  expect(currentSlot(now, '0 9 * * 7')).toBe('2026-12-06T09:00:00+08:00');
  expect(currentSlot(now, '0 9 * * 7', at('2026-12-07T00:00:00'))).toBeNull();
  expect(currentSlot(now, '0 9 29 2 *')).toBe('2024-02-29T09:00:00+08:00');
  for (const cron of ['60 9 * * *', '0 9, * * *', '0/0 9 * * *', '0 11-9 * * *', '0 9 * * */1/2']) {
    expect(currentSlot(now, cron)).toBeNull();
  }
});

describe('batch service', () => {
  test('account selection includes disabled subscriptions in manual, mobile and cron scans without enabling them', async () => {
    const store = createStore(':memory:');
    let now = Date.parse('2026-12-09T07:00:00+08:00');
    const accounts = [
      ...'abc'.split('').map(id => ({ ...managed('codex', id, ['codex/gpt-6-luna'], 'account'), displayLabel: `${id}@example.invalid` })),
      managed('codex', 'd', ['codex/gpt-6-luna']),
      managed('other', 'e', ['other/gpt-6-luna'], 'account'),
      { ...managed('codex', 'f', ['codex/gpt-6-luna'], 'account'), enabled: false },
    ];
    const probed = [];
    store.block(accounts[5], now);
    store.confirmBlock(accounts[5].accountId);
    const config = { store, sleep: skipDelay, now: () => now, scorer: () => accepted('gpt-6-luna'), gateway: {
      accounts: async () => accounts,
      async probe(target, question) { probed.push(target.accountId); return output(question); },
    } };
    store.set('officialGPTConfig', { cron: '0 8 * * *', models: [], enabledAt: now - 86_400_000, accountIds: null });
    let scanner = createScanner(config);
    const page = input => scanner.dispatch(input, undefined, true);
    try {
      expect(await page({ op: 'inspection' })).toMatchObject({ accountIds: null, cron: '' });
      scanner.tick();
      expect(scanner.idle()).toBeUndefined();
      const preview = await page({ op: 'preview' });
      expect(preview.accounts).toBe(4);
      expect(preview.accountOptions).toEqual([...accounts.slice(0, 3), accounts[5]].map(account => ({ id: account.accountId,
        label: account.displayLabel ?? account.label, enabled: account.enabled })));
      expect(await scanner.dispatch({ op: 'preview' })).not.toHaveProperty('accountOptions');
      const mobilePreview = await scanner.dispatch({ op: 'preview', includeAccounts: true, accountIds: [accounts[5].accountId] });
      expect(mobilePreview).toMatchObject({accounts: 1, accountOptions: preview.accountOptions, selectedAccountIds: [accounts[5].accountId]});
      await expect(scanner.dispatch({ op: 'preview', includeAccounts: true }, 'codex')).rejects.toMatchObject({ code: 'forbidden' });
      await expect(scanner.dispatch({ op: 'start', accountIds: [accounts[5].accountId] }, 'codex')).rejects.toMatchObject({ code: 'forbidden' });
      for (const accountIds of ['all', ['bad-id'], Array(501).fill(accounts[0].accountId)]) {
        await expect(page({ op: 'preview', accountIds })).rejects.toMatchObject({ code: 'invalid_selection' });
        await expect(page({ op: 'inspection', cron: '', models: [], accountIds })).rejects.toMatchObject({ code: 'invalid_request' });
      }
      expect((await page({ op: 'preview', accountIds: accounts.slice(3, 5).map(account => account.accountId) })).total).toBe(0);
      expect((await page({ op: 'preview', accountIds: ['z'.repeat(43)] })).total).toBe(0);
      const chosen = [accounts[0].accountId, accounts[5].accountId];
      const manual = await page({ op: 'start', accountIds: chosen });
      await scanner.idle();
      expect((await page({ op: 'details', runId: manual.runId })).rows.map(row => row.accountId)).toEqual(chosen);
      expect((await page({ op: 'details', runId: manual.runId })).rows[1]).toMatchObject({ status: 'match', blocked: 1 });
      const saved = { cron: '0 8 * * *', models: [], accountIds: [accounts[5].accountId] };
      expect(await page({ op: 'inspection', ...saved })).toEqual(saved);
      scanner = createScanner(config);
      await scanner.dispatch({ op: 'modelScope', fixedSol: true });
      await scanner.dispatch({ op: 'modelScope', fixedSol: false });
      expect(await page({ op: 'inspection' })).toEqual(saved);
      const mobile = await scanner.dispatch({ op: 'start' });
      await scanner.idle();
      expect((await page({ op: 'details', runId: mobile.runId })).rows.map(row => row.accountId)).toEqual(saved.accountIds);
      now = Date.parse('2026-12-09T08:00:00+08:00');
      scanner.tick(); await scanner.idle();
      const scheduled = await page({ op: 'scheduledResult' });
      expect((await page({ op: 'details', runId: scheduled.id })).rows.map(row => row.accountId)).toEqual(saved.accountIds);
      expect(probed).toHaveLength(12);
      expect(probed.filter(id => id === accounts[5].accountId)).toHaveLength(9);
      expect(accounts[5].enabled).toBe(false);
      await expect(page({ op: 'inspection', ...saved, accountIds: [] })).rejects.toMatchObject({ code: 'invalid_inspection_accounts' });
      await page({ op: 'inspection', ...saved, cron: '', accountIds: [] });
      expect((await page({ op: 'preview' })).total).toBe(0);
      const empty = await page({ op: 'start' }); await scanner.idle();
      expect((await page({ op: 'details', runId: empty.runId })).rows).toHaveLength(0);
      expect(probed).toHaveLength(12);
      const fixed = await page({ op: 'inspection', ...saved, accountIds: null });
      expect(fixed.accountIds).toHaveLength(4);
      accounts.push(managed('codex', 'g', ['codex/gpt-6-luna'], 'account'));
      expect((await page({ op: 'preview' })).accounts).toBe(4);
      now += 86_400_000;
      scanner.tick(); await scanner.idle();
      const next = await page({ op: 'scheduledResult' });
      expect((await page({ op: 'details', runId: next.id })).rows.map(row => row.accountId)).toEqual(fixed.accountIds);
    } finally { store.close(); }
  });

  test('desktop, mobile and review restrict new probes to official ChatGPT subscriptions while retaining history', async () => {
    const store = createStore(':memory:');
    const accounts = [
      managed('codex', 'a', ['codex/gpt-6-luna', 'codex/claude-fable-5-2'], 'account'),
      managed('codex', 'b', ['codex/gpt-6-luna']),
      managed('other', 'c', ['other/gpt-6-luna'], 'account'),
      { ...managed('codex', 'd', ['codex/gpt-6-luna'], 'account'), enabled: false },
    ];
    const probed = [];
    const scanner = createScanner({ store, sleep: skipDelay, scorer: () => accepted('gpt-6-luna'), gateway: {
      accounts: async () => accounts,
      async probe(target, question) { probed.push(target.accountId); return output(question); },
    } });
    try {
      for (const page of [false, true]) {
        const dispatch = input => scanner.dispatch(input, undefined, page);
        const preview = await dispatch({ op: 'preview', official: false });
        expect(preview).toMatchObject({ providers: ['codex'], models: ['codex/gpt-6-luna'], accounts: 2, total: 2, supported: 2 });
        if (page) expect(preview.modelOptions).toEqual(['gpt-6-luna']);
        for (const input of [{ provider: 'other' }, { model: 'other/gpt-6-luna' }, { model: 'codex/claude-fable-5-2' }]) {
          await expect(dispatch({ op: 'start', ...input })).rejects.toMatchObject({ code: 'invalid_selection' });
        }
        const { runId } = await dispatch({ op: 'start', official: false });
        await scanner.idle();
        expect((await dispatch({ op: 'details', runId })).rows.map(row => row.accountId)).toEqual([accounts[0].accountId, accounts[3].accountId]);
      }
      expect(probed).toHaveLength(12);
      for (const index of [0, 3]) expect(probed.filter(id => id === accounts[index].accountId)).toHaveLength(6);
      await expect(scanner.dispatch({ op: 'inspection', cron: '', models: ['claude-fable-5-2'] }, undefined, true))
        .rejects.toMatchObject({ code: 'invalid_inspection_models' });
      const historyId = randomUUID();
      store.create({ id: historyId, origin: 'manual', bank: bankVersion, startedAt: Date.now() });
      const oldRows = store.addRows(historyId, accounts.slice(1, 3).map(account => ({ ...account,
        model: account.models[0], expected: 'gpt-6-luna' })));
      for (const id of oldRows) store.record(id, { status: 'review' });
      store.finish(historyId, 'completed', null, Date.now());
      expect(await scanner.dispatch({ op: 'rerun', runId: historyId, rowIds: oldRows }, undefined, true))
        .toEqual({ runId: null, stale: oldRows });
      expect((await scanner.dispatch({ op: 'details', runId: historyId })).rows).toHaveLength(2);
      expect(probed).toHaveLength(12);
    } finally { store.close(); }
  });

  test('the saved GPT-6.1-Sol scope constrains manual and scheduled batches', async () => {
    const store = createStore(':memory:');
    let now = Date.parse('2026-12-09T07:00:00+08:00');
    const accounts = [
      managed('codex', 'a', ['codex/gpt-6.1-sol', 'codex/gpt-6.2-sol'], 'account'),
      managed('codex', 'b', ['codex/gpt-6.2-sol'], 'account'),
      managed('other', 'c', ['other/gpt-6.1-sol']),
    ];
    const probed = [];
    const config = { store, sleep: skipDelay, now: () => now, scorer: () => accepted('gpt-6.1-sol'), gateway: {
      accounts: async provider => accounts.filter(account => !provider || account.provider === provider),
      async probe(target, question) { probed.push(target.model); return output(question); },
    } };
    try {
      const initial = createScanner(config);
      expect((await initial.dispatch({ op: 'preview' })).total).toBe(3);
      await expect(initial.dispatch({ op: 'modelScope', fixedSol: true }, 'codex')).rejects.toMatchObject({ code: 'forbidden' });
      expect(await initial.dispatch({ op: 'modelScope', fixedSol: true })).toEqual({ fixedSol: true });
      const scanner = createScanner(config);
      expect(await scanner.dispatch({ op: 'modelScope' })).toEqual({ fixedSol: true });
      expect((await scanner.dispatch({ op: 'preview' })).models).toEqual(['codex/gpt-6.1-sol']);
      expect((await scanner.dispatch({ op: 'preview', model: 'codex/gpt-6.2-sol' })).total).toBe(0);
      const { runId } = await scanner.dispatch({ op: 'start', provider: 'codex' });
      await scanner.idle();
      expect((await scanner.dispatch({ op: 'details', runId })).run.total).toBe(1);
      await scanner.dispatch({ op: 'schedule', enabled: true });
      now = Date.parse('2026-12-09T08:00:00+08:00');
      scanner.tick();
      await scanner.idle();
      expect((await scanner.dispatch({ op: 'scheduledResult' })).counts.match).toBe(1);
      expect(probed).toEqual(Array(6).fill('codex/gpt-6.1-sol'));
      await scanner.dispatch({ op: 'modelScope', fixedSol: false });
      expect((await scanner.dispatch({ op: 'preview' })).total).toBe(3);
    } finally { store.close(); }
  });

  test('one exhausted subscription leaves the rest of its provider testable', async () => {
    const store = createStore(':memory:');
    const exhausted = managed('codex', 'a', ['codex/gpt-6-luna', 'codex/gpt-6-sol'], 'account');
    const available = managed('codex', 'b', ['codex/gpt-6-luna'], 'account');
    const attempts = [];
    const scanner = createScanner({ store, sleep: skipDelay, scorer: () => accepted('gpt-6-luna'), gateway: {
      accounts: async () => [exhausted, available],
      async probe(target, question) {
        attempts.push(target.accountId);
        if (target.accountId === exhausted.accountId) throw Object.assign(new ProbeError('rate_limited', 429, 120_000), { probe: true });
        await Bun.sleep(2);
        return output(question);
      },
    } });
    try {
      const { runId } = await scanner.dispatch({ op: 'start', provider: 'codex' });
      await scanner.idle();
      const { rows } = await scanner.dispatch({ op: 'details', runId });
      expect(rows.map(row => [row.status, row.reason])).toEqual([
        ['failed', 'luna_http_429'], ['failed', 'luna_http_429'], ['match', null],
      ]);
      expect(attempts.filter(id => id === exhausted.accountId)).toHaveLength(1);
      expect(attempts.filter(id => id === available.accountId)).toHaveLength(3);
    } finally { store.close(); }
  });

  test('concurrency, schedule catch-up, new evidence, partial writes and restoration', async () => {
    const store = createStore(':memory:');
    let now = Date.parse('2026-12-09T07:00:00+08:00');
    const accounts = [
      ...'abcd'.split('').map(suffix => managed('codex', suffix, ['codex/gpt-6-luna'], 'account')),
      managed('codex', 'e', ['codex/gpt-6-luna']),
      managed('other', 'f', ['other/gpt-6-luna', 'other/unlisted']),
    ];
    let inFlight = 0, highWater = 0, total = 0;
    const updates = [];
    let loseWriteResponse = false;
    const gateway = {
      canManage: true,
      accounts: async provider => accounts.filter(a => !provider || a.provider === provider),
      async probe(_target, question) {
        inFlight++; total++;
        highWater = Math.max(highWater, inFlight);
        await Bun.sleep(3);
        inFlight--;
        return output(question);
      },
      async update(item, enabled) {
        updates.push([item.accountId, enabled]);
        item.enabled = enabled;
        if (loseWriteResponse) throw new ProbeError('write_unverified');
      },
    };
    const starts = [];
    const scanner = createScanner({ gateway, store, now: () => now, sleep: async ms => { starts.push(ms); }, scorer: () => accepted('gpt-6-sol') });
    await scanner.dispatch({ op: 'schedule', enabled: true });
    scanner.tick();
    expect(scanner.idle()).toBeUndefined();
    now = Date.parse('2026-12-09T14:20:00+08:00');
    scanner.tick();
    await scanner.idle();
    scanner.tick();
    expect(scanner.idle()).toBeUndefined();
    const scheduled = await scanner.dispatch({ op: 'scheduledResult' });
    expect(scheduled.slot).toEqual(currentSlot(now));
    expect(scheduled.counts.mismatch).toBe(4);
    expect(total).toBe(24);
    expect(highWater).toBe(4);
    expect(starts).toEqual([15_000, 30_000, 45_000]);
    expect(scanner.summary()).toEqual({ available: false });
    store.set('shareSummary', true);
    await expect(scanner.dispatch({ op: 'share', enabled: true })).rejects.toMatchObject({ code: 'forbidden' });
    expect(scanner.summary()).toEqual({ available: false });
    const { rows } = await scanner.dispatch({ op: 'details', runId: scheduled.id, status: 'mismatch' });
    expect(rows).toHaveLength(4);
    expect(JSON.stringify(rows)).not.toContain('nativeId');
    const block = rowIds => scanner.dispatch({ op: 'apply', runId: scheduled.id, rowIds }, undefined, true);
    const mobileBlock = (rowIds, confirmed, provider) =>
      scanner.dispatch({ op: 'apply', runId: scheduled.id, rowIds, confirmed }, provider, false, true);
    await expect(block([rows[0].id, rows[1].id])).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(scanner.dispatch({ op: 'apply', runId: scheduled.id, rowIds: [rows[0].id] })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(mobileBlock([rows[0].id], undefined)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(mobileBlock([rows[0].id, rows[1].id], true)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(mobileBlock([rows[0].id], true, 'codex')).rejects.toMatchObject({ code: 'forbidden' });
    expect(updates).toHaveLength(0);
    expect((await mobileBlock([rows[0].id], true)).results[0].status).toBe('blocked');
    expect((await block([9999])).results[0].status).toBe('stale');
    expect(accounts[0].enabled).toBe(false);
    await expect(scanner.dispatch({ op: 'restore', accountIds: [rows[0].accountId] }, 'codex')).rejects.toThrow('forbidden');
    const restore = await scanner.dispatch({ op: 'restore', accountIds: [rows[0].accountId] });
    expect(restore.results[0].status).toBe('restored');
    expect(updates).toEqual([[accounts[0].accountId, false], [accounts[0].accountId, true]]);
    accounts[2].enabled = false;
    loseWriteResponse = true;
    expect((await block([rows[1].id])).results[0].status).toBe('failed');
    expect((await block([rows[2].id])).results[0].status).toBe('stale');
    const restarted = createScanner({ gateway, store, now: () => now });
    expect((await restarted.dispatch({ op: 'state' })).blocked.map(row => row.accountId)).toEqual([accounts[1].accountId]);
    loseWriteResponse = false;
    await restarted.dispatch({ op: 'restore', accountIds: [accounts[1].accountId] });
    expect(accounts[1].enabled).toBe(true);
    expect(accounts[2].enabled).toBe(false);
    await expect(scanner.dispatch({ op: 'start', provider: 'other' })).rejects.toMatchObject({ code: 'invalid_selection' });
    expect(currentSlot(Date.parse('2026-12-10T02:00:00+08:00'))).toBe('2026-12-09T18:00:00+08:00');
    store.close();
  });

  test('authorized mobile controls use the same model scope, settings and batches as the desktop', async () => {
    const store = createStore(':memory:');
    const account = managed('codex', 'a', ['codex/gpt-6-luna', 'codex/gpt-6.1-sol'], 'account');
    const scanner = createScanner({ store, sleep: skipDelay, scorer: () => accepted('gpt-6-luna'),
      gateway: { accounts: async () => [account], probe: async (_, question) => output(question) } });
    const call = (input, scope) => scanner.dispatch(input, scope, false, true);
    try {
      expect(await call({ op: 'state' })).toHaveProperty('mobileControls', true);
      expect(await call({ op: 'state' }, 'codex')).not.toHaveProperty('mobileControls');
      await expect(scanner.reports({ op: 'inspection', cron: '', models: [] })).rejects.toMatchObject({ code: 'forbidden' });
      await expect(call({ op: 'concurrency', limit: 1 }, 'codex')).rejects.toMatchObject({ code: 'forbidden' });
      await expect(call({ op: 'inspection', cron: 'not a cron', models: [], accountIds: [account.accountId] }))
        .rejects.toMatchObject({ code: 'invalid_cron' });
      expect(await call({ op: 'concurrency', limit: 2 })).toEqual({ limit: 2 });
      expect(await scanner.dispatch({ op: 'concurrency' }, undefined, true)).toEqual({ limit: 2 });
      await call({ op: 'inspection', cron: '0 8 * * *', models: ['gpt-6-luna'], accountIds: [account.accountId] });
      const scope = { models: ['gpt-6.1-sol'], accountIds: [account.accountId] };
      expect(await call({ op: 'preview', includeAccounts: true, ...scope })).toMatchObject({
        total: 1, modelOptions: ['gpt-6-luna', 'gpt-6.1-sol'], models: ['codex/gpt-6.1-sol'],
      });
      const { runId } = await call({ op: 'start', ...scope });
      expect(await call({ op: 'start', ...scope })).toEqual({ runId, reused: true });
      await scanner.idle();
      expect(await call({ op: 'details', runId })).toMatchObject({ rows: [{ model: 'codex/gpt-6.1-sol' }] });
      expect(await call({ op: 'rerun', runId, rowIds: [999] })).toEqual({ runId: null, stale: [999] });
      expect(await scanner.dispatch({ op: 'inspection' }, undefined, true)).toMatchObject({ models: ['gpt-6-luna'] });
    } finally { await scanner.idle(); store.close(); }
  });

  test('manual and cron batches use saved model choices and expose only ten recent batches', async () => {
    const store = createStore(':memory:');
    let now = Date.parse('2026-12-09T09:00:00+08:00');
    const models = ['gpt-6-luna', 'gpt-6-sol'];
    const allModels = provider => [...models, 'gpt-6.1-sol'].map(model => `${provider}/${model}`);
    const accounts = [managed('codex', 'a', allModels('codex'), 'account'), managed('codex', 'b', allModels('codex')),
      managed('other', 'c', allModels('other'))];
    const config = { store, sleep: skipDelay, now: () => now, scorer: () => accepted('gpt-6-luna'), gateway: {
      accounts: async provider => accounts.filter(account => !provider || provider === account.provider),
      probe: async (_, question) => output(question),
    } };
    let scanner = createScanner(config);
    const page = input => scanner.dispatch(input, undefined, true);
    try {
      expect(await page({ op: 'inspection' })).toEqual({ cron: '', models: [], accountIds: null });
      await expect(page({ op: 'inspection', cron: '60 9 * * *', models })).rejects.toMatchObject({ code: 'invalid_cron' });
      await expect(page({ op: 'inspection', cron: '15 9 * * *', models: ['unlisted'] }))
        .rejects.toMatchObject({ code: 'invalid_inspection_models' });
      expect(await page({ op: 'inspection', cron: '15,45 9 * * 1-5', models })).toEqual({ cron: '15,45 9 * * 1-5', models, accountIds: [accounts[0].accountId] });
      await expect(page({ op: 'preview', provider: 'other' })).rejects.toMatchObject({ code: 'invalid_selection' });
      expect((await page({ op: 'preview' })).supported).toBe(2);
      const manual = await page({ op: 'start', official: true });
      await scanner.idle();
      const manualDetails = await page({ op: 'details', runId: manual.runId });
      expect(manualDetails.rows.map(row => [row.accountId, row.expected])).toEqual(models.map(model => [accounts[0].accountId, model]));
      scanner = createScanner(config);
      expect(await page({ op: 'inspection' })).toEqual({ cron: '15,45 9 * * 1-5', models, accountIds: [accounts[0].accountId] });
      now = Date.parse('2026-12-09T09:48:00+08:00');
      scanner.tick();
      await scanner.idle();
      const scheduled = await page({ op: 'scheduledResult' });
      expect(scheduled.slot).toBe('2026-12-09T09:45:00+08:00');
      expect((await page({ op: 'details', runId: scheduled.id })).rows.map(row => [row.accountId, row.expected]))
        .toEqual(models.map(model => [accounts[0].accountId, model]));
      scanner.tick();
      expect(scanner.idle()).toBeUndefined();
      await page({ op: 'inspection', cron: '', models });
      now += 86_400_000;
      scanner.tick();
      expect(scanner.idle()).toBeUndefined();
      await page({ op: 'inspection', cron: '0 10 * * *', models: [] });
      now = Date.parse('2026-12-10T10:00:00+08:00');
      scanner.tick();
      await scanner.idle();
      const unfiltered = await page({ op: 'scheduledResult' });
      expect((await page({ op: 'details', runId: unfiltered.id })).rows.map(row => [row.accountId, row.expected]))
        .toEqual([...models, 'gpt-6.1-sol'].map(model => [accounts[0].accountId, model]));
      const batches = [];
      for (let i = 0; i < 11; i++) {
        batches.push((await page({ op: 'start', models: ['gpt-6-luna'] })).runId);
        await scanner.idle();
      }
      expect((await page({ op: 'state' })).history.map(batch => batch.id)).toEqual(batches.slice(-10).reverse());
      expect((await scanner.dispatch({ op: 'state' }, 'codex')).history).toHaveLength(10);
    } finally { store.close(); }
  });

  test('parallel ChatGPT scans run six subscriptions with one model per account', async () => {
    const store = createStore(':memory:');
    const accounts = Array.from({ length: 14 }, (_, j) =>
      managed('codex', String.fromCharCode(97 + j), ['codex/gpt-6-luna', 'codex/gpt-6-sol'], 'account'));
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const requests = [];
    const scanner = createScanner({ store, sleep: skipDelay, scorer: () => accepted('gpt-6-luna'), gateway: { accounts: async () => accounts,
      async probe(target, question) { requests.push(target.accountId); await gate; return output(question); },
    } });
    const page = input => scanner.dispatch(input, undefined, true);
    try {
      const { runId } = await page({ op: 'start' });
      await Bun.sleep(0);
      const { progress } = await page({ op: 'state' });
      expect(progress).toEqual({ total: 28, completed: 0, pending: 22, running: 6, providers: [
        { provider: 'codex', total: 28, completed: 0, running: 6 },
      ] });
      expect(new Set(requests).size).toBe(6);
      expect((await page({ op: 'details', runId })).runningRowIds).toHaveLength(6);
      await expect(page({ op: 'rerun', runId, rowIds: [1] })).rejects.toMatchObject({ code: 'run_busy' });
      await page({ op: 'cancel', runId });
      release();
      await scanner.idle();
      expect(requests).toHaveLength(6);
      expect((await page({ op: 'details', runId })).run.counts.cancelled).toBe(28);
    } finally { release(); await scanner.idle(); store.close(); }
  });

  test('exhausted subscriptions do not throttle other ChatGPT accounts', async () => {
    const store = createStore(':memory:');
    const accounts = [...'abcdefghi'].map(id => managed('codex', id, ['codex/gpt-6-luna'], 'account'));
    const limited = new Set(accounts.slice(0, 2).map(account => account.accountId));
    let now = Date.now(), release;
    const gate = new Promise(resolve => { release = resolve; });
    const scanner = createScanner({ store, sleep: skipDelay, now: () => now, scorer: () => accepted('gpt-6-luna'), gateway: {
      accounts: async () => accounts,
      async probe(target, question) {
        if (limited.has(target.accountId)) throw Object.assign(new ProbeError('rate_limited', 429, 120_000), { probe: true });
        await gate;
        return output(question);
      },
    } });
    const page = input => scanner.dispatch(input, undefined, true);
    try {
      const { runId } = await page({ op: 'start' });
      await Bun.sleep(0);
      expect((await page({ op: 'state' })).progress).toMatchObject({ completed: 2, running: 6, pending: 1 });
      now += 121_000;
      release();
      await scanner.idle();
      expect((await page({ op: 'details', runId })).run.counts).toMatchObject({ match: 7, failed: 2 });
    } finally { release(); await scanner.idle(); store.close(); }
  });

  test('bulk review makes a new batch of the exact eligible rows and preserves source evidence', async () => {
    const store = createStore(':memory:');
    const accounts = [managed('codex', 'a', ['codex/gpt-6-luna', 'codex/gpt-6-sol'], 'account'),
      managed('codex', 'b', ['codex/gpt-6-luna', 'codex/gpt-6-sol'], 'account')];
    let probes = [];
    const scanner = createScanner({ store, sleep: skipDelay,
      scorer: () => ({ accepted: null, candidate: 'gpt-6-sol', score: 0.54, reason: 'insufficient_margin_over_rival' }),
      gateway: { accounts: async () => accounts, async probe(target, question) {
        probes.push([target.accountId, target.model]);
        return output(question);
      } },
    });
    const page = input => scanner.dispatch(input, undefined, true);
    try {
      const { runId } = await page({ op: 'start' });
      await scanner.idle();
      const { rows } = await page({ op: 'details', runId, status: 'review' });
      expect(rows).toHaveLength(4);
      accounts[0].models = ['codex/gpt-6-luna'];
      accounts[1].enabled = false;
      const request = { op: 'rerun', runId, rowIds: [rows[0].id, rows[1].id, rows[3].id, rows[3].id, 9999] };
      await expect(scanner.dispatch(request)).rejects.toMatchObject({ code: 'forbidden' });
      probes = [];
      const result = await page(request);
      await scanner.idle();
      expect(result.stale).toEqual([rows[1].id, 9999]);
      expect(result.runId).not.toBe(runId);
      const rerun = await page({ op: 'details', runId: result.runId });
      const exact = [rows[0], rows[3]].map(row => [row.accountId, row.model]);
      expect(rerun.run.origin).toBe('manual');
      expect(rerun.rows.map(row => [row.accountId, row.model])).toEqual(exact);
      expect(probes).toHaveLength(6);
      expect(accounts[1].enabled).toBe(false);
      expect([...new Set(probes.map(pair => pair.join('/')))].sort()).toEqual(exact.map(pair => pair.join('/')).sort());
      expect((await page({ op: 'details', runId })).rows).toEqual(rows);
      expect(await page({ op: 'rerun', runId, rowIds: [rows[1].id] })).toEqual({ runId: null, stale: [rows[1].id] });
    } finally { store.close(); }
  });

  test('desktop resolves existing inventory labels by opaque ID without updating the paired response', async () => {
    const store = createStore(':memory:');
    let entries = [
      { provider: 'codex', id: 'subscription-reference', pin: 'codex/subscription-reference', kind: 'account', user: 'tester@example.invalid', on: true },
      { provider: 'codex', id: 'full-key-reference', pin: 'codex/full-key-reference', kind: 'key', key: 'synthetic-should-not-be-returned', on: false },
    ];
    const gateway = createGateway({ url: '127.0.0.1:3425', secret: 'fixture', fetcher: async () => Response.json({ data: entries }) });
    const scanner = createScanner({ store, sleep: skipDelay, gateway });
    const page = input => scanner.dispatch(input, undefined, true);
    try {
      const accounts = await gateway.accounts();
      const { runId } = await page({ op: 'start' });
      await scanner.idle();
      store.block(accounts[1], Date.now()); store.confirmBlock(accounts[1].accountId);
      expect((await page({ op: 'details', runId })).rows[0].label).toBe('tester@example.invalid');
      expect((await page({ op: 'state' })).blocked[0].label).toBe('API Key · full-key-reference');
      expect((await scanner.dispatch({ op: 'details', runId })).rows[0].label).toBe(accounts[0].label);
      const desktop = JSON.stringify(await page({ op: 'state' }));
      expect(desktop).not.toContain('synthetic-should-not-be-returned');
      expect(desktop).not.toContain('nativeId');
      entries = entries.slice(1);
      await page({ op: 'preview' });
      expect((await page({ op: 'details', runId })).rows[0].label).toBe(accounts[0].label);
    } finally { store.close(); }
  });
});
