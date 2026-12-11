import { Database } from 'bun:sqlite';
import { chmodSync } from 'node:fs';
import { inspectionReport } from './inspection-report.js';
import { guardJournal } from './luna-guard.js';
import { resultOptions, resultStatus } from './results.js';

export const outcomes = ['pending', 'match', 'mismatch', 'review', 'failed', 'unsupported', 'cancelled', 'interrupted'];

export function createStore(path) {
  const db = new Database(path, { strict: true });
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, origin TEXT NOT NULL, slot TEXT UNIQUE, bank TEXT NOT NULL,
      startedAt INTEGER NOT NULL, finishedAt INTEGER, status TEXT NOT NULL,
      reason TEXT, mode TEXT
    );
    CREATE TABLE IF NOT EXISTS rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      accountId TEXT NOT NULL, provider TEXT NOT NULL, label TEXT NOT NULL, model TEXT NOT NULL, expected TEXT,
      status TEXT NOT NULL, reason TEXT, evidence TEXT, recovery TEXT, UNIQUE(runId, accountId, model)
    );
    CREATE INDEX IF NOT EXISTS rows_run ON rows(runId, id);
    CREATE INDEX IF NOT EXISTS rows_account ON rows(accountId, model, id DESC);
    CREATE TABLE IF NOT EXISTS inspection_reports (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
      summary TEXT NOT NULL, changes TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS blocked (
      accountId TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL, at INTEGER NOT NULL,
      confirmed INTEGER NOT NULL DEFAULT 1
    );
  `);
  if (!db.query('PRAGMA table_info(blocked)').all().some(column => column.name === 'confirmed')) {
    db.exec('ALTER TABLE blocked ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 1');
  }
  if (!db.query('PRAGMA table_info(runs)').all().some(column => column.name === 'mode')) db.exec('ALTER TABLE runs ADD COLUMN mode TEXT');
  if (!db.query('PRAGMA table_info(rows)').all().some(column => column.name === 'recovery')) db.exec('ALTER TABLE rows ADD COLUMN recovery TEXT');
  const get = (sql, ...args) => db.query(sql).get(...args);
  const all = (sql, ...args) => db.query(sql).all(...args);
  const run = (sql, ...args) => db.query(sql).run(...args);
  const stored = value => value && ({ ...value, evidence: value.evidence ? JSON.parse(value.evidence) : undefined });
  const filter = provider => provider ? [' AND provider = ?', [provider]] : ['', []];

  function summary(value, provider) {
    if (!value) return null;
    const [restriction, args] = filter(provider);
    const counts = Object.fromEntries(outcomes.map(status => [status, 0]));
    for (const { status, count } of all(`SELECT status, COUNT(*) AS count FROM rows WHERE runId = ?${restriction} GROUP BY status`, value.id, ...args)) {
      counts[status] = count;
    }
    return { ...value, counts, total: Object.values(counts).reduce((sum, count) => sum + count, 0) };
  }

  const finishedScheduled = () => get("SELECT * FROM runs WHERE origin = 'scheduled' AND status != 'running' ORDER BY startedAt DESC LIMIT 1");

  function buildReport(value) {
    const baseline = get(`SELECT * FROM runs WHERE origin = 'scheduled' AND status = 'completed' AND reason IS NULL
      AND (startedAt < ? OR (startedAt = ? AND rowid < (SELECT rowid FROM runs WHERE id = ?)))
      AND EXISTS (SELECT 1 FROM rows WHERE rows.runId = runs.id AND provider = 'codex')
      ORDER BY startedAt DESC, rowid DESC LIMIT 1`, value.startedAt, value.startedAt, value.id);
    const reportRows = id => all("SELECT accountId, label, model, expected, status, reason, evidence FROM rows WHERE runId = ? AND provider = 'codex' ORDER BY id", id).map(stored);
    return inspectionReport(value, reportRows(value.id), baseline, baseline ? reportRows(baseline.id) : []);
  }

  function saveReport(id) {
    const value = get("SELECT * FROM runs WHERE id = ? AND origin = 'scheduled'", id);
    if (!value) return;
    const { summary, changes } = buildReport(value);
    run('INSERT INTO inspection_reports (runId, summary, changes) VALUES (?, ?, ?)', id, JSON.stringify(summary), JSON.stringify(changes));
  }

  return {
    guard: guardJournal(db),
    close: () => db.close(),
    get(key) { const value = get('SELECT value FROM settings WHERE key = ?', key); return value ? JSON.parse(value.value) : null; },
    set(key, value) { run('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value)); },
    repair(now) {
      db.transaction(() => {
        const interrupted = all("SELECT id FROM runs WHERE status = 'running' AND origin = 'scheduled' ORDER BY rowid");
        run("UPDATE rows SET status = 'interrupted', reason = 'host_restarted' WHERE status = 'pending' AND runId IN (SELECT id FROM runs WHERE status = 'running')");
        run("UPDATE runs SET status = 'interrupted', reason = 'host_restarted', finishedAt = ? WHERE status = 'running'", now);
        for (const { id } of interrupted) saveReport(id);
      })();
    },
    lastSlot() {
      const saved = get("SELECT value FROM settings WHERE key = 'lastScheduledSlot'");
      return saved ? JSON.parse(saved.value) : get('SELECT MAX(slot) AS value FROM runs').value;
    },
    create(value) {
      db.transaction(() => {
        run("INSERT INTO runs (id, origin, slot, bank, startedAt, status, mode) VALUES (?, ?, ?, ?, ?, 'running', ?)",
          value.id, value.origin, value.slot, value.bank, value.startedAt, value.mode ?? null);
        if (value.slot) run("INSERT INTO settings VALUES ('lastScheduledSlot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(value.slot));
      })();
    },
    addRows(id, targets) {
      const insert = db.query('INSERT INTO rows (runId, accountId, provider, label, model, expected, status, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id');
      return db.transaction(() => targets.map(t => insert.get(id, t.accountId, t.provider, t.label, t.model, t.expected,
        t.expected ? 'pending' : 'unsupported', t.expected ? null : 'not_in_bank').id))();
    },
    record(id, result) {
      run("UPDATE rows SET status = ?, reason = ?, evidence = ?, recovery = ? WHERE id = ? AND status = 'pending'", result.status,
        result.reason ?? null, result.evidence ? JSON.stringify(result.evidence) : null, result.recovery ?? null, id);
    },
    finish(id, status, reason, now) {
      db.transaction(() => {
        run("UPDATE rows SET status = ?, reason = ? WHERE runId = ? AND status = 'pending'",
          status === 'cancelled' ? 'cancelled' : 'failed', reason, id);
        const finished = run("UPDATE runs SET status = ?, reason = ?, finishedAt = ? WHERE id = ? AND status = 'running'", status, reason, now, id);
        if (finished.changes) saveReport(id);
        run('DELETE FROM runs WHERE finishedAt < ?', now - 30 * 86_400_000);
      })();
    },
    history(provider) {
      const list = provider ? all('SELECT * FROM runs WHERE id IN (SELECT runId FROM rows WHERE provider = ?) ORDER BY startedAt DESC, rowid DESC LIMIT 10', provider)
        : all('SELECT * FROM runs ORDER BY startedAt DESC, rowid DESC LIMIT 10');
      return list.map(value => summary(value, provider));
    },
    inspectionHistory: () => all("SELECT * FROM runs WHERE origin = 'scheduled' ORDER BY startedAt DESC, rowid DESC LIMIT 10"),
    inspectionRun: id => get("SELECT id FROM runs WHERE id = ? AND origin = 'scheduled'", id),
    progress: id => all("SELECT provider, COUNT(*) AS total, SUM(status != 'pending') AS completed FROM rows WHERE runId = ? GROUP BY provider ORDER BY provider", id),
    details(id, after, provider, status, display) {
      const [restriction, args] = filter(provider);
      const value = summary(get('SELECT * FROM runs WHERE id = ?', id), provider);
      const query = `SELECT rows.*, COALESCE(blocked.confirmed, 0) AS blocked FROM rows LEFT JOIN blocked USING (accountId)
        WHERE runId = ? AND id > ?${restriction.replace('provider', 'rows.provider')}${status ? ' AND rows.status = ?' : ''} ORDER BY id`;
      const params = [id, after, ...args, ...(status ? [status] : [])];
      if (!display) return { run: value, rows: all(`${query} LIMIT 60`, ...params).map(stored) };

      const rows = [];
      const counts = {};
      for (const data of db.query(query).iterate(...params)) {
        const row = stored(data);
        const kind = resultStatus(row, value.mode, display.running.has(row.id));
        if (!after) counts[kind] = (counts[kind] ?? 0) + 1;
        if (rows.length <= 60 && (display.status === 'all' || display.status === kind)) rows.push({ ...row, resultStatus: kind });
        if (after && rows.length > 60) break;
      }
      return { run: value, rows: rows.slice(0, 60), nextAfter: rows.length > 60 ? rows[59].id : null,
        ...(!after ? { resultOptions: resultOptions(value?.mode, counts, value?.total ?? 0) } : {}) };
    },
    inspectionReport(id, after) {
      const saved = get('SELECT summary, changes FROM inspection_reports WHERE runId = ?', id);
      const value = saved ? null : get("SELECT * FROM runs WHERE id = ? AND origin = 'scheduled' AND status != 'running'", id);
      const report = saved ? JSON.parse(saved.summary) : value ? buildReport(value) : null;
      if (!report) return { report: null, changes: [], nextAfter: null };
      const changes = saved ? JSON.parse(saved.changes) : report.changes;
      const end = after + 40;
      return { report: saved ? report : report.summary, changes: changes.slice(after, end), nextAfter: changes.length > end ? end : null };
    },
    inspectionReports(after) {
      const records = all('SELECT sequence, summary FROM inspection_reports WHERE sequence > ? ORDER BY sequence LIMIT 41', after);
      const reports = records.slice(0, 40).map(({ sequence, summary }) => ({ sequence, ...JSON.parse(summary) }));
      return { reports, nextAfter: records.length > 40 ? reports.at(-1).sequence : null };
    },
    actionable(id, rowId, provider, status = 'mismatch') {
      const found = get('SELECT rows.*, runs.bank, runs.status AS runStatus FROM rows JOIN runs ON runs.id = rows.runId WHERE rows.id = ? AND rows.runId = ?', rowId, id);
      if (!found || found.status !== status || (provider && found.provider !== provider) || found.runStatus === 'running') return null;
      if (status === 'mismatch' &&
          get('SELECT id FROM rows WHERE accountId = ? AND model = ? ORDER BY id DESC LIMIT 1', found.accountId, found.model)?.id !== rowId) return null;
      return found;
    },
    enableable(id, rowId) {
      const found = get('SELECT rows.*, runs.mode AS runMode, runs.status AS runStatus FROM rows JOIN runs ON runs.id = rows.runId WHERE rows.id = ? AND rows.runId = ?', rowId, id);
      if (!found || found.provider !== 'codex' || found.runStatus === 'running') return null;
      const row = stored(found);
      const kind = resultStatus(row, found.runMode);
      return kind === 'match' || kind === 'non_luna' ? row : null;
    },
    blocks(provider) {
      const [sql, args] = filter(provider);
      return all(`SELECT accountId, provider, label, at FROM blocked WHERE confirmed = 1${sql} ORDER BY at DESC`, ...args);
    },
    blockPending: () => all('SELECT accountId, at FROM blocked WHERE confirmed = 0'),
    block(account, at) {
      run('INSERT INTO blocked VALUES (?, ?, ?, ?, 0) ON CONFLICT(accountId) DO UPDATE SET confirmed = 0, at = excluded.at',
        account.accountId, account.provider, account.label, at);
    },
    confirmBlock(accountId) { run('UPDATE blocked SET confirmed = 1 WHERE accountId = ?', accountId); },
    unblock(accountId) { run('DELETE FROM blocked WHERE accountId = ?', accountId); },
    latestScheduled: () => summary(finishedScheduled()),
  };
}
