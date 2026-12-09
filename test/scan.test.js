import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { currentSlot, createScanner } from '../src/scan.js';
import { createStore } from '../src/store.js';
import { matchesRoute, ProbeError } from '../src/gateway.js';
import { challenges, expectedModel, officialGPT, outcome, sample, score } from '../src/probes.js';
import provenance from '../vendor/provenance.json' with { type: 'json' };

const accepted = model => ({ accepted: model, candidate: model, score: 0.94, reason: null });
const managed = (provider, suffix, models, kind = 'key') => ({
  accountId: suffix.repeat(43), provider, nativeId: suffix.repeat(10), pin: `${provider}/${suffix.repeat(10)}`,
  enabled: true, kind, label: `Account ${suffix}`, models,
});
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
  expect(score(generated.map(q => sample(output(q), q.expected_count))).score).toEqual(expect.any(Number));
  expect(score(generated.map(q => ({ text: '2, 3', expected_count: q.expected_count }))))
    .toEqual({ accepted: null, candidate: null, score: 0, reason: 'invalid_sample' });
  expect(outcome('gpt-6-luna', accepted('gpt-6-sol'))).toBeNull();
  expect(outcome('gpt-6-luna', accepted('gpt-6-sol'), accepted('gpt-6-sol')).status).toBe('mismatch');
  expect(outcome('gpt-6-luna', accepted('gpt-6-sol'), accepted('gpt-6-luna')).status).toBe('review');
  expect(expectedModel('codex/gpt-6.1-sol')).toBe('gpt-6.1-sol');
  expect(officialGPT('codex/gpt-6.1-sol')).toBe(true);
  expect(outcome('gpt-6.1-sol', accepted('gpt-6-astra/6.1-sol')).status).toBe('match');
  const lowConfidence = { candidate: 'gpt-5.6-luna', accepted: null, score: 0.94, reason: 'insufficient_margin_over_rival' };
  expect(outcome('gpt-6.1-sol', lowConfidence).status).toBe('review');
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

describe('batch service', () => {
  test('full concurrency starts all 31 accounts even when every account has a second model queued', async () => {
    const store = createStore(':memory:');
    const accounts = Array.from({ length: 31 }, (_, i) => managed('codex', i.toString(36), ['codex/gpt-6-luna', 'codex/gpt-6-sol'], 'account'));
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const probes = [];
    const scanner = createScanner({ store, scorer: () => accepted('gpt-6-luna'), gateway: {
      accounts: async () => accounts,
      async probe(target, question) { probes.push(target.accountId); await gate; return output(question); },
    } });
    try {
      expect(await scanner.dispatch({ op: 'concurrency' })).toEqual({ limit: null });
      await expect(scanner.dispatch({ op: 'concurrency', limit: 0 })).rejects.toMatchObject({ code: 'invalid_concurrency' });
      await expect(scanner.dispatch({ op: 'concurrency', limit: 2 }, 'codex')).rejects.toMatchObject({ code: 'forbidden' });
      await scanner.dispatch({ op: 'concurrency', limit: 100 });
      expect((await scanner.dispatch({ op: 'preview' })).concurrency).toBe(31);
      await scanner.dispatch({ op: 'concurrency', limit: null });
      const { runId } = await scanner.dispatch({ op: 'start' });
      expect((await scanner.dispatch({ op: 'state' })).running).toBe(31);
      expect(probes).toHaveLength(31);
      expect(new Set(probes).size).toBe(31);
      await scanner.dispatch({ op: 'cancel', runId });
      release();
      await scanner.idle();
      expect(probes).toHaveLength(31);
      expect((await scanner.dispatch({ op: 'details', runId })).run.counts.cancelled).toBe(62);
    } finally { release(); await scanner.idle(); store.close(); }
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
    const config = { store, now: () => now, scorer: () => accepted('gpt-6.1-sol'), gateway: {
      accounts: async provider => accounts.filter(account => !provider || account.provider === provider),
      async probe(target, question) { probed.push(target.model); return output(question); },
    } };
    try {
      const initial = createScanner(config);
      expect((await initial.dispatch({ op: 'preview' })).total).toBe(4);
      await expect(initial.dispatch({ op: 'modelScope', fixedSol: true }, 'codex')).rejects.toMatchObject({ code: 'forbidden' });
      expect(await initial.dispatch({ op: 'modelScope', fixedSol: true })).toEqual({ fixedSol: true });
      const scanner = createScanner(config);
      expect(await scanner.dispatch({ op: 'modelScope' })).toEqual({ fixedSol: true });
      expect((await scanner.dispatch({ op: 'preview' })).models).toEqual(['codex/gpt-6.1-sol', 'other/gpt-6.1-sol']);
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
      expect((await scanner.dispatch({ op: 'preview' })).total).toBe(4);
    } finally { store.close(); }
  });

  test('one exhausted subscription leaves the rest of its provider testable', async () => {
    const store = createStore(':memory:');
    const exhausted = managed('codex', 'a', ['codex/gpt-6-luna', 'codex/gpt-6-sol'], 'account');
    const available = managed('codex', 'b', ['codex/gpt-6-luna'], 'account');
    const attempts = [];
    const scanner = createScanner({ store, scorer: () => accepted('gpt-6-luna'), gateway: {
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
    const scanner = createScanner({ gateway, store, now: () => now, scorer: () => accepted('gpt-6-sol') });
    expect(await scanner.dispatch({ op: 'concurrency', limit: 2 })).toEqual({ limit: 2 });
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
    expect(highWater).toBe(2);
    expect(scanner.summary()).toEqual({ available: false });
    await scanner.dispatch({ op: 'share', enabled: true });
    expect(scanner.summary()).toEqual({ available: true, at: now, total: 4, anomalies: 4 });
    const { rows } = await scanner.dispatch({ op: 'details', runId: scheduled.id, status: 'mismatch' });
    expect(rows).toHaveLength(4);
    expect(JSON.stringify(rows)).not.toContain('nativeId');
    const apply = await scanner.dispatch({ op: 'apply', runId: scheduled.id, rowIds: [rows[0].id, rows[0].id, 9999] });
    expect(apply.results.map(r => r.status)).toEqual(['blocked', 'duplicate', 'stale']);
    expect(accounts[0].enabled).toBe(false);
    await expect(scanner.dispatch({ op: 'restore', accountIds: [rows[0].accountId] }, 'codex')).rejects.toThrow('forbidden');
    const restore = await scanner.dispatch({ op: 'restore', accountIds: [rows[0].accountId] });
    expect(restore.results[0].status).toBe('restored');
    expect(updates).toEqual([[accounts[0].accountId, false], [accounts[0].accountId, true]]);
    accounts[2].enabled = false;
    loseWriteResponse = true;
    const partial = await scanner.dispatch({ op: 'apply', runId: scheduled.id, rowIds: [rows[1].id, rows[2].id] });
    expect(partial.results.map(row => row.status)).toEqual(['failed', 'stale']);
    const restarted = createScanner({ gateway, store, now: () => now });
    expect((await restarted.dispatch({ op: 'state' })).blocked.map(row => row.accountId)).toEqual([accounts[1].accountId]);
    loseWriteResponse = false;
    await restarted.dispatch({ op: 'restore', accountIds: [accounts[1].accountId] });
    expect(accounts[1].enabled).toBe(true);
    expect(accounts[2].enabled).toBe(false);
    const manual = await scanner.dispatch({ op: 'start', provider: 'other' });
    await scanner.idle();
    const detail = await scanner.dispatch({ op: 'details', runId: manual.runId });
    expect(detail.run.counts.unsupported).toBe(1);
    expect(detail.run.counts.mismatch).toBe(1);
    expect(currentSlot(Date.parse('2026-12-10T02:00:00+08:00'))).toBe('2026-12-09T18:00:00+08:00');
    store.close();
  });
});
