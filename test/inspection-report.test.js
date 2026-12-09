import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScanner } from '../src/scan.js';
import { createStore } from '../src/store.js';

const started = Date.parse('2026-12-09T08:00:00+08:00');
const minute = 60_000;
const target = (accountId, model = 'codex/gpt-6-sol') => ({ accountId, provider: 'codex', label: accountId, model, expected: model.split('/')[1] });
const luna = { status: 'failed', reason: 'luna_http_529' };
const fingerprint = { status: 'mismatch', evidence: [{ accepted: 'gpt-6-luna' }, { accepted: 'gpt-6-luna' }] };
const match = { status: 'match' };

function batch(store, number, rows, { origin = 'scheduled', status = 'completed', bank = 'reference' } = {}) {
  const id = randomUUID();
  const startedAt = started + number * minute;
  const slot = origin === 'scheduled' ? new Date(startedAt).toISOString() : null;
  store.create({ id, origin, slot, bank, startedAt });
  const ids = store.addRows(id, rows.map(([row]) => row));
  rows.forEach(([, value], index) => { if (value) store.record(ids[index], value); });
  if (status !== 'running') store.finish(id, status, status === 'cancelled' ? 'cancelled' : null, startedAt + 100);
  return id;
}

test('display status filters and counts match both kinds of Luna across the full result set', async () => {
  const store = createStore(':memory:');
  try {
    const rows = Array.from({ length: 125 }, (_, index) => [target(`account-${index}`),
      index % 2 ? { status: 'failed', reason: 'gateway_unavailable' } : index % 4 ? luna : fingerprint]);
    const runId = batch(store, 0, rows);
    const scanner = createScanner({ store, gateway: {}, now: () => started });
    const details = (filters, page = true) => scanner.dispatch({ op: 'details', runId, ...filters }, undefined, page);
    const first = await details({ resultStatus: 'luna' });
    expect(first.rows).toHaveLength(60);
    expect(first.rows.every(row => row.resultStatus === 'luna')).toBe(true);
    expect(first.resultOptions.find(item => item.status === 'luna')).toEqual({ status: 'luna', label: 'Luna 降智', count: 63 });
    expect(first.resultOptions.find(item => item.status === 'failed').count).toBe(62);
    expect(first.resultOptions.find(item => item.status === 'mismatch').count).toBe(0);
    const last = await details({ resultStatus: 'luna', after: first.nextAfter }, false);
    expect(last.rows).toHaveLength(3);
    expect(last.rows.every(row => row.id > first.nextAfter && row.resultStatus === 'luna')).toBe(true);
    expect(last.nextAfter).toBeNull();
    expect((await details({ resultStatus: 'failed' })).rows.every(row => row.reason === 'gateway_unavailable')).toBe(true);
    expect((await details({ status: 'mismatch' }, false)).rows.every(row => row.status === 'mismatch' && !row.resultStatus)).toBe(true);
    await expect(details({ resultStatus: 'invalid' })).rejects.toMatchObject({ code: 'invalid_request' });
  } finally { store.close(); }
});

test('reports compare the previous completed inspection, deduplicate accounts and distinguish changed coverage', async () => {
  const store = createStore(':memory:');
  const two = 'codex/gpt-6.1-sol';
  try {
    const first = batch(store, 0, [[target('a'), luna], [target('a', two), fingerprint], [target('b'), match],
      [target('c'), luna], [target('d'), luna], [target('e'), luna], [target('e', two), luna], [target('f'), luna]]);
    const manual = batch(store, 1, [[target('b'), luna]], { origin: 'manual' });
    const cancelled = batch(store, 2, [[target('b'), luna]], { status: 'cancelled' });
    const second = batch(store, 3, [[target('a'), match], [target('a', two), match], [target('b'), luna], [target('c'), fingerprint],
      [target('e'), match], [target('e', two), luna], [target('f'), { status: 'review' }], [target('new'), luna]]);
    expect(store.inspectionReport(first, 0).report.comparison).toBe('no_baseline');
    expect(store.inspectionReport(cancelled, 0).report.comparison).toBe('unfinished');
    const { report, changes } = store.inspectionReport(second, 0);
    expect(report).toMatchObject({ baseline: { runId: first }, comparison: 'compared',
      counts: { restored: 1, newLuna: 1, continuing: 2, modelRestored: 1, incomparable: 3 } });
    expect(changes.filter(row => row.kind === 'restored').map(row => row.accountId)).toEqual(['a', 'a']);
    expect(changes.find(row => row.accountId === 'b').to).toEqual({ status: 'luna', reason: 'luna_http_529' });
    expect(changes.find(row => row.accountId === 'new').reason).toBe('new_scope');
    expect(changes.find(row => row.accountId === 'd').reason).toBe('removed_scope');
    expect(changes.find(row => row.accountId === 'f').reason).toBe('inconclusive');
    const changedBank = batch(store, 4, [[target('b'), match]], { bank: 'new-reference' });
    expect(store.inspectionReport(changedBank, 0).report).toMatchObject({ comparison: 'bank_changed', counts: { restored: 0 } });
    const interrupted = batch(store, 5, [[target('b')]], { status: 'running' });
    const scanner = createScanner({ store, gateway: {}, now: () => started + 6 * minute });
    const { reports } = await scanner.dispatch({ op: 'inspectionReports', after: 0 });
    expect(reports.map(item => item.runId)).toEqual([first, cancelled, second, changedBank, interrupted]);
    expect(reports.at(-1)).toMatchObject({ status: 'interrupted', comparison: 'unfinished' });
    const page = (op, providerLimit) => scanner.dispatch({ op, runId: second }, providerLimit, true);
    await expect(page('inspectionReports')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(page('inspectionReport', 'codex')).rejects.toMatchObject({ code: 'forbidden' });
    expect((await page('inspectionReport')).report.runId).toBe(second);
    const readonly = await scanner.reports({ op: 'state' });
    expect(readonly).toMatchObject({ manage: false, readOnly: true, blocked: [] });
    expect(readonly.history.every(run => run.origin === 'scheduled')).toBe(true);
    expect((await scanner.reports({ op: 'details', runId: manual })).run).toBeNull();
    expect((await scanner.reports({ op: 'details', runId: second, resultStatus: 'luna' })).rows).toHaveLength(4);
    await expect(scanner.reports({ op: 'start', runId: second })).rejects.toMatchObject({ code: 'forbidden' });
  } finally { store.close(); }
});

test('old history is readable and new report snapshots survive loss of the baseline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'modeltrace-report-'));
  const file = join(dir, 'history.sqlite');
  let store = createStore(file);
  try {
    const first = batch(store, 0, [[target('a'), luna]]);
    const second = batch(store, 1, [[target('a'), match]]);
    store.close();
    const db = new Database(file);
    db.query('DELETE FROM inspection_reports WHERE runId = ?').run(first);
    db.close();
    store = createStore(file);
    expect(store.inspectionReport(first, 0).report.comparison).toBe('no_baseline');
    expect(store.inspectionReports(0).reports.map(item => item.runId)).toEqual([second]);
    store.close();
    const cleanup = new Database(file);
    cleanup.query('DELETE FROM runs WHERE id = ?').run(first);
    cleanup.close();
    store = createStore(file);
    expect(store.inspectionReport(first, 0).report).toBeNull();
    expect(store.inspectionReport(second, 0).report).toMatchObject({ baseline: { runId: first }, counts: { restored: 1 } });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
