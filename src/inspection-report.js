import { resultOptions, resultStatus } from './results.js';

const kinds = ['restored', 'newLuna', 'continuing', 'modelRestored', 'incomparable'];
const key = row => JSON.stringify([row.accountId, row.model]);
const verdict = row => row && { status: resultStatus(row), reason: row.reason };
const conclusive = value => value.status === 'match' || value.status === 'luna';

export function inspectionReport(run, rows, baseline, previousRows) {
  const comparison = run.status !== 'completed' ? 'unfinished' : !rows.length ? 'no_targets'
    : !baseline ? 'no_baseline' : run.bank !== baseline.bank ? 'bank_changed' : 'compared';
  const current = new Map(rows.map(row => [key(row), row]));
  const previous = comparison === 'compared' ? new Map(previousRows.map(row => [key(row), row])) : new Map();
  const totalCounts = {};
  const affectedNow = new Set();
  const previousLuna = new Map();
  const resolved = new Map();
  const changes = [];

  for (const row of rows) {
    const status = resultStatus(row);
    totalCounts[status] = (totalCounts[status] ?? 0) + 1;
    if (status === 'luna') affectedNow.add(row.accountId);
  }
  for (const row of previous.values()) {
    if (resultStatus(row) === 'luna') previousLuna.set(row.accountId, (previousLuna.get(row.accountId) ?? 0) + 1);
  }

  for (const id of new Set([...current.keys(), ...previous.keys()])) {
    const before = previous.get(id);
    const after = current.get(id);
    const from = verdict(before) ?? null;
    const to = verdict(after) ?? null;
    const { accountId, label, model } = after ?? before;
    let kind = 'incomparable';
    let reason = null;
    if (comparison !== 'compared') {
      if (to.status === 'match') continue;
      reason = comparison;
    } else if (!before || !after) reason = before ? 'removed_scope' : 'new_scope';
    else if (!after.expected || before.expected !== after.expected) reason = 'model_changed';
    else if (!conclusive(from) || !conclusive(to)) reason = 'inconclusive';
    else if (from.status === 'match' && to.status === 'match') continue;
    else if (from.status === 'match') kind = 'newLuna';
    else if (to.status === 'luna') kind = 'continuing';
    else {
      kind = 'modelRestored';
      resolved.set(accountId, (resolved.get(accountId) ?? 0) + 1);
    }
    changes.push({ accountId, label, model, kind, reason, from, to });
  }

  const accountsByChange = Object.fromEntries(kinds.map(kind => [kind, new Set()]));
  for (const change of changes) {
    const { accountId } = change;
    if (change.kind === 'modelRestored' && resolved.get(accountId) === previousLuna.get(accountId) && !affectedNow.has(accountId)) {
      change.kind = 'restored';
    }
    accountsByChange[change.kind].add(accountId);
  }
  changes.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || a.label.localeCompare(b.label) ||
    a.accountId.localeCompare(b.accountId) || a.model.localeCompare(b.model));
  const counts = Object.fromEntries(kinds.map(kind => [kind, accountsByChange[kind].size]));
  return {
    summary: { runId: run.id, startedAt: run.startedAt, finishedAt: run.finishedAt, status: run.status, reason: run.reason,
      baseline: baseline ? { runId: baseline.id, startedAt: baseline.startedAt } : null,
      comparison, accounts: new Set(rows.map(row => row.accountId)).size, total: rows.length, counts,
      results: resultOptions(undefined, totalCounts, rows.length) },
    changes,
  };
}
