import { createLunaGuard } from './luna-guard.js';
import { randomUUID } from 'node:crypto';
import { bankVersion, challenges, expectedModel, officialGPT, outcome, sample, score } from './probes.js';
import { ProbeError } from './gateway.js';
import { outcomes } from './store.js';

const clock = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
const providerId = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const opaqueId = /^[a-z0-9_-]{43}$/i;
const jobId = /^[a-f0-9-]{36}$/i;
const scheduleKey = 'officialGPT';
const shareKey = 'shareSummary';
const fixedSolKey = 'fixedSol';
const concurrencyKey = 'accountConcurrency';
const solModel = 'gpt-6.1-sol';

export function currentSlot(now) {
  const parts = time => Object.fromEntries(clock.formatToParts(time).map(({ type, value }) => [type, value]));
  let date = parts(now);
  const hour = ['18', '12', '08'].find(candidate => Number(date.hour) >= Number(candidate)) ?? '18';
  if (Number(date.hour) < 8) date = parts(now - 86_400_000);
  return `${date.year}-${date.month}-${date.day}T${hour}:00:00+08:00`;
}

const errorCode = error => error instanceof ProbeError ? error.code : 'internal_error';

async function boundedScan(targets, signal, limit, inspect) {
  const inFlight = new Set();
  const accounts = new Set();
  while (targets.length || inFlight.size) {
    while (!signal.aborted && inFlight.size < limit) {
      const next = targets.findIndex(target => !accounts.has(target.accountId));
      if (next < 0) break;
      const [target] = targets.splice(next, 1);
      accounts.add(target.accountId);
      const work = inspect(target).finally(() => {
        accounts.delete(target.accountId);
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
  store.repair(now());
  function selectModel(account) {
    const configured = store.get('officialGPTConfig')?.models ?? (store.get(fixedSolKey) ? [solModel] : []);
    const allowed = account.models.filter(ref => officialGPT(ref) && !expectedModel(ref)?.endsWith('-luna'));
    if (configured.length) return configured.map(id => allowed.find(ref => expectedModel(ref) === id)).find(Boolean);
    return allowed.find(ref => expectedModel(ref) === solModel) ?? allowed[0];
  }
  const guard = createLunaGuard({ store, gateway, now, inspect, selectModel });

  async function targets({ provider, model, accountId, scheduled, mode }) {
    if (mode === 'disabled') {
      return (await gateway.accounts('codex')).filter(a => a.provider === 'codex' && a.kind === 'account' && !a.enabled)
        .map(account => {
          const preferred = guard.recheckModel(account);
          const chosen = preferred ?? selectModel(account) ?? account.models
            .filter(ref => officialGPT(ref) && !expectedModel(ref)?.endsWith('-luna')).sort()[0];
          return { ...account, recheck: true, model: chosen ?? '', expected: chosen ? expectedModel(chosen) : null };
        });
    }
    const fixedSol = store.get(fixedSolKey) === true;
    const accounts = await gateway.accounts(scheduled ? 'codex' : provider);
    const selected = accounts.filter(a => (!scheduled || a.kind === 'account' && a.provider === 'codex') &&
      (accountId ? a.accountId === accountId : a.enabled));
    return selected.flatMap(account => {
      const models = account.models.filter(ref => (!model || ref === model) &&
        (!scheduled || /\/gpt-/i.test(ref)) && (!fixedSol || expectedModel(ref) === solModel));
      if (!models.length && !model && !fixedSol) return [{ ...account, model: '', expected: null }];
      return models.map(ref => ({
        ...account, model: ref, expected: scheduled && !officialGPT(ref) ? null : expectedModel(ref),
      }));
    });
  }

  async function preview(scope) {
    const available = await targets(scope);
    const providers = [...new Set(available.map(item => item.provider))].sort();
    const models = [...new Set(available.map(item => item.model).filter(Boolean))].sort();
    const supported = available.filter(item => item.expected);
    return { providers, models, accounts: new Set(available.map(item => item.accountId)).size,
      total: available.length, supported: supported.length,
      concurrency: Math.min(new Set(supported.map(item => item.accountId)).size, store.get(concurrencyKey) ?? Infinity) };
  }

  async function challenge(target, question, signal) {
    // A pinned subscription can hit its own quota while the other accounts still work.
    const cooldownKey = target.kind === 'account' ? `account:${target.accountId}` : `provider:${target.provider}`;
    if (signal.aborted) throw new ProbeError('cancelled');
    const wait = target.recheck ? 0 : (cooldown.get(cooldownKey) ?? 0) - now();
    if (wait > 60_000) throw Object.assign(new ProbeError('rate_limited', 429), { probe: true });
    if (wait > 0) await sleep(wait, signal);
    try { return await gateway.probe(target, question, signal); }
    catch (error) {
      if (error instanceof ProbeError && error.probe && error.httpStatus === 429) {
        cooldown.set(cooldownKey, Math.max(cooldown.get(cooldownKey) ?? 0, now() + (error.retryAfter ?? 2_000)));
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

  function start(scope, slot = null) {
    if (active) {
      if (active.mode !== scope.mode) throw new ProbeError('run_busy');
      return { runId: active.id, reused: true };
    }
    if (guard.busy() || changing) throw new ProbeError('run_busy');
    const id = randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    const requestedConcurrency = store.get(concurrencyKey) ?? Infinity;
    const { mode } = scope;
    store.create({ id, origin: slot ? 'scheduled' : 'manual', mode, slot, bank: bankVersion, startedAt: now() });
    const batch = active = { id, mode, controller, running: 0 };
    async function work() {
      let restoring = Promise.resolve();
      try {
        const selected = await targets({ ...scope, scheduled: Boolean(slot) });
        const ids = store.addRows(id, selected);
        const modelIndex = new Map();
        const queued = selected.flatMap((target, index) => {
          if (!target.expected) return [];
          const pass = modelIndex.get(target.accountId) ?? 0;
          modelIndex.set(target.accountId, pass + 1);
          return [{ ...target, row: ids[index], pass }];
        }).sort((first, second) => first.pass - second.pass);
        await boundedScan(queued, signal, Math.min(modelIndex.size, requestedConcurrency), async target => {
          batch.running++;
          try {
            const result = await inspect(target, signal);
            if (mode === 'disabled') {
              const recovery = restoring.then(() => guard.recheck(target, result, signal));
              restoring = recovery.then(() => {}, () => {});
              result.recovery = await recovery;
            }
            store.record(target.row, result);
          }
          finally { batch.running--; }
        });
        store.finish(id, signal.aborted ? 'cancelled' : 'completed', signal.aborted ? 'cancelled' : selected.length ? null : 'no_targets', now());
      } catch (error) {
        store.finish(id, 'failed', errorCode(error), now());
      } finally { active = undefined; }
    }
    batch.done = work();
    void batch.done.catch(() => console.error('Model fingerprints could not save a batch.'));
    return { runId: id, reused: false };
  }

  function tick() {
    const enabledAt = store.get(scheduleKey);
    if (active || changing || guard.busy()) return;
    if (typeof enabledAt !== 'number') { guard.run(null); return; }
    const slot = currentSlot(now());
    if (Date.parse(slot) >= enabledAt && !store.hasSlot(slot)) start({}, slot);
    else guard.run(Date.parse(slot) >= enabledAt ? slot : null);
  }

  async function recoverBlocks() {
    const pending = store.blockPending();
    if (changing || active?.mode === 'disabled' || !pending.length) return;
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
    if (changing || guard.busy() || active?.mode === 'disabled') throw new ProbeError('write_busy');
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
        if (!target || !account || (!enabled && (target.bank !== bankVersion ||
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

  async function dispatch(input, providerLimit, page = false) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProbeError('invalid_request');
    const { op, runId, after = 0, model, accountId, status, mode } = input;
    const provider = input.provider ?? providerLimit;
    if ((provider !== undefined && (typeof provider !== 'string' || !providerId.test(provider) || providerLimit && providerLimit !== provider)) ||
        (model !== undefined && (typeof model !== 'string' || model.length > 230 || !model.includes('/') || provider && !model.startsWith(provider + '/'))) ||
        (accountId !== undefined && (typeof accountId !== 'string' || !opaqueId.test(accountId)))) throw new ProbeError('invalid_selection');
    if (mode !== undefined) {
      if (providerLimit) throw new ProbeError('forbidden');
      if (mode !== 'disabled' || !['start', 'preview'].includes(op) ||
          [provider, model, accountId].some(value => value !== undefined)) throw new ProbeError('invalid_selection');
    }
    const scope = { provider, model, accountId, mode };
    if (op === 'guardIncidents') {
      if (page || providerLimit) throw new ProbeError('forbidden');
      return guard.accept(input.events);
    }
    if (op === 'guardConfig') {
      if (!page || providerLimit) throw new ProbeError('forbidden');
      return input.enabled === undefined ? { enabled: guard.enabled() } : guard.configure(input.enabled);
    }
    if (op === 'preview') return preview(scope);
    if (op === 'state') {
      if (!providerLimit) await recoverBlocks();
      return { version: 1, manage: gateway.canManage && !providerLimit,
        disabledRecheck: !providerLimit,
        active: providerLimit ? null : active?.id ?? null, history: store.history(provider),
        scheduled: !providerLimit && store.get(scheduleKey) !== null, shareSummary: !providerLimit && store.get(shareKey) === true,
        blocked: [...store.blocks(provider), ...(!providerLimit ? guard.blocks() : [])],
        ...(page ? { guardEnabled:guard.enabled(), guardHistory:guard.history() } : {}), bank: bankVersion, running: providerLimit ? 0 : active?.running ?? 0 };
    }
    if (op === 'details' && typeof runId === 'string' && jobId.test(runId) && Number.isSafeInteger(after) && after >= 0 &&
        (status === undefined || outcomes.includes(status))) {
      const value = store.details(runId, after, provider, status);
      if (providerLimit && !value.run?.total) throw new ProbeError('invalid_selection');
      return value;
    }
    if (op === 'start') return start(scope);
    if (providerLimit) throw new ProbeError('forbidden');
    if (op === 'concurrency') {
      if (input.limit !== undefined) {
        if (input.limit !== null && (!Number.isSafeInteger(input.limit) || input.limit < 1)) {
          throw new ProbeError('invalid_concurrency');
        }
        store.set(concurrencyKey, input.limit);
      }
      return { limit: store.get(concurrencyKey) };
    }
    if (op === 'modelScope') {
      if (input.fixedSol !== undefined) {
        if (typeof input.fixedSol !== 'boolean') throw new ProbeError('invalid_request');
        store.set(fixedSolKey, input.fixedSol);
      }
      return { fixedSol: store.get(fixedSolKey) === true };
    }
    if (op === 'cancel' && active && active.id === runId) { active.controller.abort(); return { stopped: true }; }
    if (op === 'schedule' && typeof input.enabled === 'boolean') {
      if (input.enabled && store.get(scheduleKey) === null) store.set(scheduleKey, now());
      if (!input.enabled) store.set(scheduleKey, null);
      return { enabled: input.enabled };
    }
    if (op === 'share' && typeof input.enabled === 'boolean') { store.set(shareKey, input.enabled); return { enabled: input.enabled }; }
    if (op === 'scheduledResult') return store.latestScheduled();
    if (op === 'apply' && typeof runId === 'string' && jobId.test(runId) &&
        Array.isArray(input.rowIds) && input.rowIds.length > 0 && input.rowIds.length <= 500 &&
        input.rowIds.every(id => Number.isSafeInteger(id) && id > 0)) return change(input, scope, false);
    if (op === 'restore' && Array.isArray(input.accountIds) && input.accountIds.length > 0 && input.accountIds.length <= 500 &&
        input.accountIds.every(id => typeof id === 'string' && opaqueId.test(id))) return change(input, scope, true);
    throw new ProbeError('invalid_request');
  }

  return { dispatch, tick, idle: () => active?.done ?? guard.idle(), stop: () => { active?.controller.abort(); guard.stop(); },
    summary: () => store.get(shareKey) === true ? store.publicSummary() : { available: false } };
}
