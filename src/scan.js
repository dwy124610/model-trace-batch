import { randomUUID } from 'node:crypto';
import { bankVersion, challenges, expectedModel, officialGPT, outcome, sample, score } from './probes.js';
import { exhaustedWindows, ProbeError } from './gateway.js';
import { outcomes } from './store.js';
import { currentSlot, defaultCron, parseCron } from './cron.js';
import { createLunaGuard } from './luna-guard.js';
import { validResultStatus } from './results.js';

export { currentSlot } from './cron.js';

const providerId = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const opaqueId = /^[a-z0-9_-]{43}$/i;
const jobId = /^[a-f0-9-]{36}$/i;
const scheduleConfigKey = 'officialGPTConfig';
const fixedSolKey = 'fixedSol';
const concurrencyKey = 'accountConcurrency';
const accountStartGap = 15_000;
const solModel = 'gpt-6.1-sol';
const modelId = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)*$/i;
const modelName = ref => expectedModel(ref) ?? ref.split('/').slice(1).join('/').toLowerCase();
const officialAccount = account => account.kind === 'account' && account.provider === 'codex';
const modelSelection = value => Array.isArray(value) && value.length <= 500 &&
  value.every(model => typeof model === 'string' && model.length <= 230 && modelId.test(model));
const accountSelection = value => value === null || Array.isArray(value) && value.length <= 500 &&
  value.every(id => typeof id === 'string' && opaqueId.test(id));
const rowSelection = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 500 &&
  ids.every(id => Number.isSafeInteger(id) && id > 0);

const errorCode = error => error instanceof ProbeError ? error.code : 'internal_error';

async function boundedScan(targets, signal, limit, providerLimit, inspect) {
  const inFlight = new Set();
  const providers = new Map();
  const accounts = new Set();
  while (targets.length || inFlight.size) {
    while (!signal.aborted && inFlight.size < limit) {
      let next = -1, fewest = Infinity;
      for (const [index, target] of targets.entries()) {
        const running = providers.get(target.provider) ?? 0;
        if (running >= fewest || running >= providerLimit(target.provider) || accounts.has(target.accountId)) continue;
        next = index;
        fewest = running;
        if (!running) break;
      }
      if (next < 0) break;
      const [target] = targets.splice(next, 1);
      accounts.add(target.accountId);
      providers.set(target.provider, (providers.get(target.provider) ?? 0) + 1);
      const work = inspect(target).finally(() => {
        accounts.delete(target.accountId);
        providers.set(target.provider, providers.get(target.provider) - 1);
        inFlight.delete(work);
      });
      inFlight.add(work);
    }
    if (!inFlight.size) return;
    try { await Promise.race(inFlight); }
    catch (error) {
      await Promise.allSettled(inFlight);
      throw error;
    }
  }
}

export function createScanner({ gateway, store, now = Date.now, scorer = score, sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const end = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); };
    const stop = () => { end(); reject(new ProbeError('cancelled')); };
    const timer = setTimeout(() => { end(); resolve(); }, ms);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  }) }) {
  let active;
  let changing = false;
  const cooldown = new Map();
  const displayLabels = new Map();
  store.repair(now());
  const guard = createLunaGuard({ store, gateway, now, inspect, selectModel });

  function inspection() {
    const saved = store.get(scheduleConfigKey);
    const accountIds = saved?.accountIds ?? null;
    return { cron: accountIds?.length ? saved.cron : '', enabledAt: accountIds?.length ? saved.enabledAt : null,
      models: saved?.models ?? (store.get(fixedSolKey) === true ? [solModel] : []), accountIds };
  }

  function saveInspection(cron, models, accountIds = inspection().accountIds) {
    const saved = inspection();
    const normalized = [...new Set(models.map(model => model.toLowerCase()))];
    const ids = accountIds === null ? null : [...new Set(accountIds)];
    store.set(scheduleConfigKey, { cron, models: normalized, accountIds: ids,
      enabledAt: cron ? (saved.cron === cron && JSON.stringify(saved.accountIds) === JSON.stringify(ids) ? saved.enabledAt : now()) : null });
  }

  const snapshotAccounts = async () => (await catalog('codex')).filter(officialAccount).map(account => account.accountId);

  function selectModel(account) {
    const { models } = inspection();
    const supported = account.models.filter(ref => officialGPT(ref) && !expectedModel(ref).endsWith('-luna'));
    return models.map(id => supported.find(ref => expectedModel(ref) === id)).find(Boolean)
      ?? supported.find(ref => expectedModel(ref) === solModel) ?? supported[0];
  }

  function disabledTargets(accounts) {
    return accounts.filter(account => officialAccount(account) && !account.enabled && !account.quotaExhausted).map(account => {
      const model = guard.recheckModel(account) ?? selectModel(account);
      return { ...account, recheck: true, model: model ?? '', expected: model ? expectedModel(model) : null };
    });
  }

  function attachQuotas(accounts, quotaEntries, nowMs) {
    const official = accounts.filter(officialAccount);
    const codexQuotas = quotaEntries.filter(entry => entry.provider === 'codex' && (!entry.kind || entry.kind === 'subscription'));
    const counts = new Map();
    for (const entry of codexQuotas) {
      const key = typeof entry.user === 'string' ? entry.user.trim().toLowerCase() : '';
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const byUser = new Map();
    for (const entry of codexQuotas) {
      const key = typeof entry.user === 'string' ? entry.user.trim().toLowerCase() : '';
      if (key && counts.get(key) === 1) byUser.set(key, entry);
    }
    const soleQuota = official.length === 1 && codexQuotas.length === 1 && !codexQuotas[0].user ? codexQuotas[0] : null;
    return accounts.map(account => {
      if (!officialAccount(account)) return account;
      const key = typeof account.user === 'string' ? account.user.trim().toLowerCase() : '';
      const entry = (key ? byUser.get(key) : null) ?? soleQuota;
      const windows = entry ? exhaustedWindows(entry, nowMs) : (Array.isArray(account.exhaustedWindows) ? account.exhaustedWindows : []);
      const quotaExhausted = Boolean(account.quotaExhausted || windows.length > 0);
      if (!quotaExhausted) return account;
      return { ...account, quotaExhausted: true, exhaustedWindows: windows };
    });
  }

  async function loadCatalog(provider, signal) {
    const accounts = await gateway.accounts(provider, true, signal);
    if (!provider) displayLabels.clear();
    else for (const [id, entry] of displayLabels) if (entry.provider === provider) displayLabels.delete(id);
    for (const { accountId, displayLabel, provider: id } of accounts) {
      if (displayLabel) displayLabels.set(accountId, { provider: id, label: displayLabel });
    }
    if (typeof gateway.quotas !== 'function' || (provider && provider !== 'codex') || !accounts.some(officialAccount)) {
      return { accounts: attachQuotas(accounts, [], now()), quotaUnavailable: false };
    }
    try {
      return { accounts: attachQuotas(accounts, await gateway.quotas('codex', signal), now()), quotaUnavailable: false };
    } catch (error) {
      if (signal?.aborted || (error instanceof ProbeError && error.code === 'cancelled')) throw error;
      if (error instanceof ProbeError) {
        return { accounts: attachQuotas(accounts, [], now()), quotaUnavailable: error.httpStatus !== 404 };
      }
      throw error;
    }
  }

  async function catalog(provider, signal) {
    return (await loadCatalog(provider, signal)).accounts;
  }

  function labelsForPage(rows) {
    return rows.map(row => ({ ...row, label: displayLabels.get(row.accountId)?.label ?? row.label }));
  }

  function targets(accounts, { provider, model, accountId, models, accountIds = null }) {
    const chosen = new Set(models);
    const selected = accounts.filter(a => officialAccount(a) && !a.quotaExhausted && (!provider || a.provider === provider) &&
      (accountId ? a.accountId === accountId : accountIds === null || accountIds.includes(a.accountId)));
    return selected.flatMap(account => {
      const refs = account.models.filter(ref => (!model || ref === model) &&
        /\/gpt-/i.test(ref) && (!chosen.size || chosen.has(modelName(ref))));
      if (!refs.length && !model && !chosen.size) return [{ ...account, model: '', expected: null }];
      return refs.map(ref => ({
        ...account, model: ref, expected: officialGPT(ref) ? expectedModel(ref) : null,
      }));
    });
  }

  async function preview(scope, page, includeAccounts) {
    const { accounts, quotaUnavailable } = await loadCatalog('codex');
    const available = targets(accounts, scope);
    const providers = [...new Set(available.map(item => item.provider))].sort();
    const models = [...new Set(available.map(item => item.model).filter(Boolean))].sort();
    const supported = available.filter(item => item.expected).length;
    const result = { providers, models, accounts: new Set(available.map(item => item.accountId)).size,
      total: available.length, supported };
    if (!page && !includeAccounts) return result;
    const relevant = accounts.filter(officialAccount);
    return { ...result,
      accountOptions: relevant.map(account => ({ id: account.accountId,
        label: account.displayLabel ?? account.label, enabled: account.enabled,
        ...(account.quotaExhausted ? { quotaExhausted: true, exhaustedWindows: account.exhaustedWindows } : {}) })),
      modelOptions: [...new Set(relevant.flatMap(account => account.models.filter(officialGPT).map(modelName)))].sort(),
      ...(quotaUnavailable ? { quotaUnavailable: true } : {}),
      ...(!page ? { selectedAccountIds: scope.accountIds } : {}) };
  }

  async function challenge(target, question, signal) {
    // A pinned subscription can hit its own quota while the other accounts still work.
    const cooldownKey = target.kind === 'account' ? `account:${target.accountId}` : `provider:${target.provider}`;
    if (signal.aborted) throw new ProbeError('cancelled');
    const wait = target.recheck ? 0 : (cooldown.get(cooldownKey)?.until ?? 0) - now();
    if (wait > 60_000) throw Object.assign(new ProbeError('rate_limited', 429), { probe: true });
    if (wait > 0) await sleep(wait, signal);
    try { return await gateway.probe(target, question, signal); }
    catch (error) {
      if (error instanceof ProbeError && error.probe && error.httpStatus === 429) {
        const time = now();
        const previous = cooldown.get(cooldownKey);
        cooldown.set(cooldownKey, {
          until: Math.max(previous?.until ?? 0, time + (error.retryAfter ?? 2_000)),
          strikes: previous?.until > time ? previous.strikes + 1 : 1,
        });
      }
      throw error;
    }
  }

  async function inspect(target, signal) {
    let first;
    async function round() {
      const outputs = [];
      for (const question of challenges()) {
        const valid = sample(await challenge(target, question, signal), question.expected_count);
        if (!valid) throw new ProbeError('invalid_sample');
        outputs.push(valid);
      }
      return scorer(outputs);
    }
    try {
      first = await round();
      return outcome(target.expected, first) ?? outcome(target.expected, first, await round());
    } catch (error) {
      const reason = errorCode(error);
      if (reason === 'cancelled' || signal.aborted) return { status: 'cancelled', reason: 'cancelled' };
      if (error instanceof ProbeError && error.probe && (reason !== 'gateway_unavailable' || error.attributed)) {
        const cause = error.httpStatus >= 400 && error.httpStatus <= 599 ? `http_${error.httpStatus}`
          : reason === 'timeout' ? 'timeout' : 'request_error';
        return { status: 'failed', reason: `luna_${cause}`, attributed: error.attributed, ...(first ? { evidence: [first] } : {}) };
      }
      return first ? { status: 'review', reason, evidence: [first] }
        : { status: ['invalid_sample', 'route_unverified'].includes(reason) ? 'review' : 'failed', reason };
    }
  }

  function start(loadTargets, slot = null, mode) {
    if (active) {
      if (active.mode !== mode) throw new ProbeError('run_busy');
      return { runId: active.id, reused: true };
    }
    if (changing || guard.busy()) throw new ProbeError('run_busy');
    const id = randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    store.create({ id, origin: slot ? 'scheduled' : 'manual', slot, mode, bank: bankVersion, startedAt: now() });
    const batch = active = { id, mode, controller, running: new Map() };
    async function work() {
      let restoring = Promise.resolve();
      try {
        const selected = await loadTargets(signal);
        const ids = store.addRows(id, selected);
        const modelIndex = new Map();
        const queued = selected.flatMap((target, index) => {
          if (!target.expected) return [];
          const pass = modelIndex.get(target.accountId) ?? 0;
          modelIndex.set(target.accountId, pass + 1);
          return [{ ...target, row: ids[index], pass }];
        }).sort((first, second) => first.pass - second.pass);
        const startedAccounts = new Set();
        let nextAccountStart = now();
        await boundedScan(queued, signal, Math.min(12, store.get(concurrencyKey) ?? 12), provider => {
          const rate = cooldown.get(`provider:${provider}`);
          return rate?.strikes >= 2 && rate.until > now() ? 3 : 6;
        }, async target => {
          batch.running.set(target.row, target.provider);
          try {
            if (!startedAccounts.has(target.accountId)) {
              const time = now();
              const startAt = Math.max(time, nextAccountStart);
              nextAccountStart = startAt + accountStartGap;
              startedAccounts.add(target.accountId);
              if (startAt > time) await sleep(startAt - time, signal);
            }
            const result = await inspect(target, signal);
            if (mode === 'disabled') {
              const recovery = restoring.then(() => guard.recheck(target, result, signal));
              restoring = recovery.then(() => {}, () => {});
              result.recovery = await recovery;
            }
            store.record(target.row, result);
          }
          finally { batch.running.delete(target.row); }
        });
        store.finish(id, signal.aborted ? 'cancelled' : 'completed', signal.aborted ? 'cancelled' : selected.length ? null : 'no_targets', now());
      } catch (error) {
        store.finish(id, signal.aborted ? 'cancelled' : 'failed', signal.aborted ? 'cancelled' : errorCode(error), now());
      } finally { active = undefined; }
    }
    batch.done = work();
    void batch.done.catch(() => console.error('Model fingerprints could not save a batch.'));
    return { runId: id, reused: false };
  }

  function tick() {
    const { cron, enabledAt, models, accountIds } = inspection();
    if (active || changing || guard.busy()) return;
    if (!cron || typeof enabledAt !== 'number') { guard.run(null); return; }
    const last = store.lastSlot();
    const since = last ? Math.max(enabledAt, Date.parse(last) + 60_000) : enabledAt;
    const slot = currentSlot(now(), cron, since);
    if (slot) start(async signal => targets(await catalog('codex', signal), { models, accountIds }), slot);
    else guard.run(last && Date.parse(last) >= enabledAt ? last : null, accountIds);
  }

  function progress() {
    if (!active) return null;
    const running = new Map();
    for (const provider of active.running.values()) running.set(provider, (running.get(provider) ?? 0) + 1);
    const providers = store.progress(active.id).map(lane => ({ ...lane, running: running.get(lane.provider) ?? 0 }));
    const total = providers.reduce((sum, lane) => sum + lane.total, 0);
    const completed = providers.reduce((sum, lane) => sum + lane.completed, 0);
    return { total, completed, running: active.running.size, pending: total - completed - active.running.size, providers };
  }

  async function rerun(runId, rowIds) {
    if (active || changing) throw new ProbeError('run_busy');
    const references = [...new Set(rowIds)];
    const accounts = new Map((await catalog('codex')).map(account => [account.accountId, account]));
    if (active || changing) throw new ProbeError('run_busy');
    const selected = [], stale = [];
    for (const rowId of references) {
      const row = store.actionable(runId, rowId, undefined, 'review');
      const account = accounts.get(row?.accountId);
      if (!row || row.bank !== bankVersion || !officialGPT(row.model) || !account || !officialAccount(account) || account.quotaExhausted || !account.models.includes(row.model) ||
          expectedModel(row.model) !== row.expected) {
        stale.push(rowId);
        continue;
      }
      selected.push({ ...account, model: row.model, expected: row.expected });
    }
    return { ...(selected.length ? start(() => selected) : { runId: null }), stale };
  }

  async function recoverBlocks() {
    const pending = store.blockPending();
    if (changing || active?.mode === 'disabled' || guard.busy() || !pending.length) return;
    changing = true;
    try {
      const accounts = new Map((await gateway.accounts(undefined, false)).map(account => [account.accountId, account.enabled]));
      for (const { accountId, at } of pending) {
        if (accounts.get(accountId) === false) store.confirmBlock(accountId);
        // A timed-out gateway write can still be settling when the first read arrives.
        if (accounts.get(accountId) === true && now() - at > 60_000) store.unblock(accountId);
      }
    } catch (error) {
      if (!(error instanceof ProbeError)) throw error;
    } finally { changing = false; }
  }

  async function change(input, scope, enabled) {
    if (changing || active?.mode === 'disabled' || guard.busy()) throw new ProbeError('write_busy');
    if (!gateway.canManage) throw new ProbeError('admin_required');
    changing = true;
    try {
      const blocked = [...store.blocks(scope.provider), ...guard.blocks()];
      const candidates = enabled ? input.accountIds.map(accountId => blocked.find(a => a.accountId === accountId))
        : input.rowIds.map(id => store.actionable(input.runId, id, scope.provider));
      const accounts = new Map((await gateway.accounts(scope.provider)).map(account => [account.accountId, account]));
      const touched = new Set();
      const results = [];
      for (const [index, target] of candidates.entries()) {
        const account = accounts.get(target?.accountId);
        const reference = enabled ? input.accountIds[index] : input.rowIds[index];
        if (!target || !account || (!enabled && (!officialAccount(account) || !officialGPT(target.model) || target.bank !== bankVersion ||
            !store.actionable(input.runId, reference, scope.provider) || !account.models.includes(target.model)))) {
          results.push({ reference, status: 'stale' });
          continue;
        }
        if (touched.has(account.accountId)) {
          results.push({ reference, accountId: account.accountId, status: 'duplicate' });
          continue;
        }
        touched.add(account.accountId);
        if (!enabled && !account.enabled && !blocked.some(item => item.accountId === account.accountId)) {
          results.push({ reference, accountId: account.accountId, status: 'stale' });
          continue;
        }
        try {
          if (!enabled) store.block(account, now());
          if (account.enabled !== enabled) await gateway.update(account, enabled);
          if (!enabled) store.confirmBlock(account.accountId);
          if (enabled) store.unblock(account.accountId);
          guard.manualOverride(account.accountId);
          results.push({ reference, accountId: account.accountId, status: enabled ? 'restored' : 'blocked' });
        } catch (error) {
          results.push({ reference, accountId: account.accountId, status: 'failed', reason: errorCode(error) });
        }
      }
      return { results };
    } finally { changing = false; }
  }

  async function enableOnly(runId, rowIds) {
    if (changing || active?.mode === 'disabled' || guard.busy()) throw new ProbeError('write_busy');
    if (!gateway.canManage) throw new ProbeError('admin_required');
    changing = true;
    try {
      const accounts = (await gateway.accounts('codex', false)).filter(officialAccount);
      const byId = new Map(accounts.map(account => [account.accountId, account]));
      const selectedIds = new Set();
      const stale = [];
      for (const rowId of [...new Set(rowIds)]) {
        const row = store.enableable(runId, rowId);
        const account = row && byId.get(row.accountId);
        if (!row || !account || !officialGPT(row.model)) {
          stale.push(rowId);
          continue;
        }
        selectedIds.add(account.accountId);
      }
      const enabled = [], alreadyEnabled = [], disabled = [], alreadyDisabled = [], failed = [];
      if (!selectedIds.size) {
        return { enabled, alreadyEnabled, disabled, alreadyDisabled, failed, stale, skippedDisable: true };
      }
      // Enable selected accounts first so Magpie never drops to zero active accounts.
      for (const account of accounts) {
        if (!selectedIds.has(account.accountId)) continue;
        try {
          if (account.enabled) {
            store.unblock(account.accountId);
            guard.manualOverride(account.accountId);
            alreadyEnabled.push(account.accountId);
          } else {
            await gateway.update(account, true);
            store.unblock(account.accountId);
            guard.manualOverride(account.accountId);
            enabled.push(account.accountId);
          }
        } catch (error) {
          failed.push({ accountId: account.accountId, action: 'enable', reason: errorCode(error) });
        }
      }
      if (!enabled.length && !alreadyEnabled.length) {
        return { enabled, alreadyEnabled, disabled, alreadyDisabled, failed, stale, skippedDisable: true };
      }
      for (const account of accounts) {
        if (selectedIds.has(account.accountId)) continue;
        if (!account.enabled) {
          alreadyDisabled.push(account.accountId);
          continue;
        }
        try {
          store.block(account, now());
          await gateway.update(account, false);
          store.confirmBlock(account.accountId);
          guard.manualOverride(account.accountId);
          disabled.push(account.accountId);
        } catch (error) {
          if (error instanceof ProbeError && ['account_unavailable', 'admin_required', 'request_rejected'].includes(error.code)) {
            store.unblock(account.accountId);
          }
          failed.push({ accountId: account.accountId, action: 'disable', reason: errorCode(error) });
        }
      }
      return { enabled, alreadyEnabled, disabled, alreadyDisabled, failed, stale, skippedDisable: false };
    } finally { changing = false; }
  }

  async function dispatch(input, providerLimit, page = false, mobile = false) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProbeError('invalid_request');
    const { op, runId, after = 0, model, accountId, status, resultStatus, mode, includeAccounts } = input;
    const provider = input.provider ?? providerLimit;
    const mobileControls = mobile && !providerLimit;
    const controls = page || mobileControls;
    if ((provider !== undefined && (typeof provider !== 'string' || !providerId.test(provider) || providerLimit && providerLimit !== provider)) ||
        (model !== undefined && (typeof model !== 'string' || model.length > 230 || !model.includes('/') || provider && !model.startsWith(provider + '/'))) ||
        (accountId !== undefined && (typeof accountId !== 'string' || !opaqueId.test(accountId)))) throw new ProbeError('invalid_selection');
    if (op === 'guardIncidents') {
      if (page || providerLimit) throw new ProbeError('forbidden');
      return guard.accept(input.events);
    }
    if (op === 'guardConfig') {
      if (!controls || providerLimit) throw new ProbeError('forbidden');
      return input.enabled === undefined ? { enabled: guard.enabled() } : guard.configure(input.enabled);
    }
    if (op === 'guardStop') {
      if (!controls || providerLimit || (!page && input.confirmed !== true)) throw new ProbeError('forbidden');
      if (active || changing || guard.busy()) throw new ProbeError('write_busy');
      changing = true;
      try { return { stopped: await guard.confirmStop(input.caseId) }; }
      finally { changing = false; }
    }
    if (mode !== undefined) {
      if (providerLimit) throw new ProbeError('forbidden');
      if (op !== 'start' || mode !== 'disabled' ||
          [provider, model, accountId, input.accountIds, input.models].some(value => value !== undefined)) {
        throw new ProbeError('invalid_selection');
      }
      return start(async signal => disabledTargets(await catalog('codex', signal)), null, mode);
    }
    if (includeAccounts !== undefined && (op !== 'preview' || typeof includeAccounts !== 'boolean')) throw new ProbeError('invalid_selection');
    if (providerLimit && includeAccounts) throw new ProbeError('forbidden');
    const settings = inspection();
    let models = settings.models;
    let accountIds = settings.accountIds;
    if (controls && (op === 'preview' || op === 'start')) {
      if (input.official !== undefined && typeof input.official !== 'boolean') throw new ProbeError('invalid_selection');
      if (input.models !== undefined) {
        if (!modelSelection(input.models)) throw new ProbeError('invalid_selection');
        models = input.models.map(value => value.toLowerCase());
      }
    }
    if (['preview', 'start'].includes(op) && input.accountIds !== undefined) {
      if (providerLimit) throw new ProbeError('forbidden');
      if (!accountSelection(input.accountIds)) throw new ProbeError('invalid_selection');
      accountIds = input.accountIds;
    }
    if (['preview', 'start'].includes(op) && (provider && provider !== 'codex' ||
        model && (!model.startsWith('codex/') || !officialGPT(model)))) {
      throw new ProbeError('invalid_selection');
    }
    const scope = { provider, model, accountId, models, accountIds };
    if (op === 'preview') return preview(scope, page, includeAccounts);
    if (op === 'state') {
      if (!providerLimit) await recoverBlocks();
      const blocked = [...store.blocks(provider), ...(!providerLimit ? guard.blocks() : [])];
      return { version: 1, manage: gateway.canManage && !providerLimit,
        accountPicker: !providerLimit, disabledRecheck: !providerLimit, resultViews: !providerLimit,
        active: providerLimit ? null : active?.id ?? null, history: store.history(provider),
        scheduled: !providerLimit && Boolean(settings.cron), shareSummary: false,
        blocked: page ? labelsForPage(blocked) : blocked,
        ...(mobileControls ? { mobileControls: true, progress: progress(), guardEnabled: guard.enabled(),
          guardHistory: guard.history().map(({ id, accountId, label, model, stage, at, detail }) =>
            ({ id, accountId, label, model, stage, at, detail })) } : {}),
        ...(page ? { progress: progress(), guardEnabled: guard.enabled(), guardHistory: labelsForPage(guard.history()) } : {}) };
    }
    if (op === 'details' && typeof runId === 'string' && jobId.test(runId) && Number.isSafeInteger(after) && after >= 0 &&
        (status === undefined || outcomes.includes(status)) &&
        (resultStatus === undefined || status === undefined && validResultStatus(resultStatus))) {
      if (resultStatus !== undefined && providerLimit) throw new ProbeError('forbidden');
      const runningRowIds = active?.id === runId ? [...active.running.keys()] : [];
      const display = resultStatus === undefined ? undefined : { status: resultStatus, running: new Set(runningRowIds) };
      const value = store.details(runId, after, provider, status, display);
      if (providerLimit && !value.run?.total) throw new ProbeError('invalid_selection');
      return page ? { ...value, rows: labelsForPage(value.rows), runningRowIds } : value;
    }
    if (op === 'inspectionReport' || op === 'inspectionReports') {
      if (provider || op === 'inspectionReports' && page) throw new ProbeError('forbidden');
      if (!Number.isSafeInteger(after) || after < 0) throw new ProbeError('invalid_request');
      if (op === 'inspectionReports') return store.inspectionReports(after);
      if (typeof runId !== 'string' || !jobId.test(runId)) throw new ProbeError('invalid_request');
      const value = store.inspectionReport(runId, after);
      return page ? { ...value, changes: labelsForPage(value.changes) } : value;
    }
    if (op === 'start') return start(async signal => targets(await catalog('codex', signal), scope));
    if (providerLimit || !controls && (op === 'inspection' || op === 'rerun')) throw new ProbeError('forbidden');
    if (op === 'inspection') {
      if (input.cron === undefined && input.models === undefined && input.accountIds === undefined) {
        return { cron: settings.cron, models: settings.models, accountIds: settings.accountIds };
      }
      const selectedAccounts = input.accountIds === undefined ? settings.accountIds : input.accountIds;
      if (typeof input.cron !== 'string' || input.cron.length > 128 || !modelSelection(input.models) || !accountSelection(selectedAccounts)) {
        throw new ProbeError('invalid_request');
      }
      const cron = input.cron.trim().replace(/\s+/g, ' ');
      if (cron && !parseCron(cron)) throw new ProbeError('invalid_cron');
      if (!input.models.every(officialGPT)) throw new ProbeError('invalid_inspection_models');
      const fixedAccounts = selectedAccounts ?? await snapshotAccounts();
      if (!accountSelection(fixedAccounts) || cron && !fixedAccounts.length) throw new ProbeError('invalid_inspection_accounts');
      saveInspection(cron, input.models, fixedAccounts);
      return { cron, models: inspection().models, accountIds: inspection().accountIds };
    }
    if (op === 'rerun' && typeof runId === 'string' && jobId.test(runId) && rowSelection(input.rowIds)) {
      return rerun(runId, input.rowIds);
    }
    if (op === 'modelScope') {
      const fixedSol = settings.models.length === 1 && settings.models[0] === solModel;
      if (input.fixedSol !== undefined) {
        if (typeof input.fixedSol !== 'boolean') throw new ProbeError('invalid_request');
        if (input.fixedSol !== fixedSol) saveInspection(settings.cron, input.fixedSol ? [solModel] : []);
        return { fixedSol: input.fixedSol };
      }
      return { fixedSol };
    }
    if (op === 'cancel' && active && active.id === runId) { active.controller.abort(); return { stopped: true }; }
    if (op === 'schedule' && typeof input.enabled === 'boolean') {
      const ids = input.enabled && settings.accountIds === null ? await snapshotAccounts() : settings.accountIds;
      if (input.enabled && (!accountSelection(ids) || !ids?.length)) throw new ProbeError('invalid_inspection_accounts');
      saveInspection(input.enabled ? settings.cron || defaultCron : '', settings.models, ids);
      return { enabled: input.enabled };
    }
    if (op === 'concurrency' && controls) {
      if (input.limit !== undefined) {
        if (input.limit !== null && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 6)) {
          throw new ProbeError('invalid_concurrency');
        }
        store.set(concurrencyKey, input.limit);
      }
      return { limit: store.get(concurrencyKey) ?? null };
    }
    if (op === 'share' && input.enabled === false) return { enabled: false };
    if (op === 'share' && input.enabled === true) throw new ProbeError('forbidden');
    if (op === 'scheduledResult') return store.latestScheduled();
    if (op === 'apply') {
      if (mobile && !page && input.confirmed !== true) throw new ProbeError('forbidden');
      if (controls && typeof runId === 'string' && jobId.test(runId) && rowSelection(input.rowIds) && input.rowIds.length === 1) {
        return change(input, scope, false);
      }
    }
    if (op === 'enableOnly') {
      if (mobile && !page && input.confirmed !== true) throw new ProbeError('forbidden');
      if (controls && typeof runId === 'string' && jobId.test(runId) && rowSelection(input.rowIds)) {
        return enableOnly(runId, input.rowIds);
      }
    }
    if (op === 'restore' && Array.isArray(input.accountIds) && input.accountIds.length > 0 && input.accountIds.length <= 500 &&
        input.accountIds.every(id => typeof id === 'string' && opaqueId.test(id))) return change(input, scope, true);
    throw new ProbeError('invalid_request');
  }

  async function reports(input) {
    const { op, runId, after, status, resultStatus } = input ?? {};
    if (op === 'state') {
      const history = store.inspectionHistory().map(value => store.details(value.id, Number.MAX_SAFE_INTEGER, 'codex').run);
      return { version: 1, readOnly: true, resultViews: true, manage: false, accountPicker: false, disabledRecheck: false,
        active: history.find(run => run.id === active?.id)?.id ?? null, scheduled: Boolean(inspection().cron), history, blocked: [] };
    }
    if (op === 'details') {
      if (typeof runId !== 'string' || !jobId.test(runId)) throw new ProbeError('invalid_request');
      if (!store.inspectionRun(runId)) return { run: null, rows: [], nextAfter: null };
      return dispatch({ op, runId, after, status, resultStatus, provider: 'codex' });
    }
    if (op === 'inspectionReport' || op === 'inspectionReports') return dispatch({ op, runId, after });
    throw new ProbeError('forbidden');
  }

  return { dispatch, reports, tick, idle: () => active?.done ?? guard.idle(), stop: () => { active?.controller.abort(); guard.stop(); },
    summary: () => ({ available: false }) };
}
