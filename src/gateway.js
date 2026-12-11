import { createHmac, randomUUID } from 'node:crypto';

const providerPattern = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const accountPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const modelPattern = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._:-]*)+$/i;

export class ProbeError extends Error {
  constructor(code, httpStatus, retryAfter) {
    super(code);
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryAfter = retryAfter;
  }
}

export function loopback(address) {
  const url = new URL(address.includes('://') ? address : `http://${address}`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid gateway address');
  }
  url.hostname = '127.0.0.1';
  return url.origin;
}

function retryTime(header) {
  if (header && /^\d+$/.test(header)) return Number(header) * 1000;
  const timestamp = Date.parse(header ?? '');
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : 2_000;
}

const targetsRoute = (route, target) => route?.pinned === target.pin && (route.model ?? route.asked) === target.model;

function targetAttempt(route, target, allowRetries = false) {
  if (!targetsRoute(route, target) || !Array.isArray(route.tries)) return;
  const tries = route.tries.filter(turn => turn.id);
  if (!tries.length || (!allowRetries && tries.length !== 1) || !tries.every(trial => matchesSeat(route, trial, target))) return;
  return tries.at(-1);
}

function matchesSeat(route, trial, target) {
  if (trial.model && trial.model !== target.model && trial.model !== target.model.slice(target.provider.length + 1)) return false;
  const candidates = [...(route.order ?? []), ...(route.left ?? [])];
  const seat = candidates.find(entry => entry.id === trial.id && entry.provider === target.provider);
  if (!seat || (seat.model && seat.model !== target.model && seat.model !== target.model.slice(target.provider.length + 1))) return;
  if (target.kind === 'key') {
    // A provider with one live key is reported as the provider itself after native pin validation.
    return seat.id === `${target.provider}#${target.nativeId}` || (seat.id === target.provider && seat.kind === 'provider');
  }
  return seat.kind === 'account' && [seat.user, seat.who].some(user =>
    typeof user === 'string' && target.user && user.toLowerCase() === target.user.toLowerCase());
}

export function matchesRoute(route, target) {
  const trial = targetAttempt(route, target);
  return route?.done === true && trial?.done === true && trial.status >= 200 && trial.status < 300;
}

function safeLabel(user, kind, id) {
  if (kind === 'key') return `API Key · ${id.slice(-6)}`;
  if (typeof user !== 'string' || !user) return `订阅 · ${id.slice(-6)}`;
  const part = value => /^[\p{L}\p{N}]/u.test(value) ? Array.from(value)[0] : '•';
  const [login, domain] = user.split('@');
  return `${part(login)}••${domain ? '@' + part(domain) + '••' : ''} · ${id.slice(-6)}`;
}

export function exhaustedWindows(entry, nowMs = Date.now()) {
  if (!entry || !Array.isArray(entry.windows) || !entry.windows.length) return [];
  const exhausted = [];
  for (const win of entry.windows) {
    if (!win || win.unlimited === true) continue;
    const resetMs = typeof win.resetsAt === 'string' && win.resetsAt ? Date.parse(win.resetsAt) : NaN;
    if (Number.isFinite(resetMs) && resetMs <= nowMs) continue;
    const depleted = typeof win.remaining === 'number' && Number.isFinite(win.remaining)
      ? win.remaining <= 0
      : typeof win.used === 'number' && Number.isFinite(win.used) && win.used >= 100;
    if (depleted) exhausted.push(typeof win.name === 'string' && win.name ? win.name : '额度');
  }
  return exhausted;
}

export function createGateway({ url, secret, adminKey, fetcher = fetch, probeTimeout = 120_000 }) {
  const origin = loopback(url);
  const keyShape = /^[\x21-\x7e]{12,512}$/;
  const canManage = keyShape.test(adminKey ?? '');

  async function request(path, { body, headers, timeout = 12_000, signal } = {}) {
    const stop = AbortSignal.timeout(timeout);
    let response;
    try {
      response = await fetcher(origin + path, { method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        proxy: false, redirect: 'error', signal: signal ? AbortSignal.any([stop, signal]) : stop });
    } catch {
      throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'gateway_unavailable');
    }
    if (!response.ok) {
      const code = response.status === 429 ? 'rate_limited' : [401, 403].includes(response.status) ? 'forbidden'
        : response.status >= 500 ? 'upstream_error' : 'request_rejected';
      throw new ProbeError(code, response.status, response.status === 429 ? retryTime(response.headers.get('retry-after')) : undefined);
    }
    if (response.status === 204) return {};
    try { return await response.json(); }
    catch { throw new ProbeError(signal?.aborted ? 'cancelled' : stop.aborted ? 'timeout' : 'invalid_response'); }
  }

  async function accounts(provider, withModels = true, signal) {
    if (provider && !providerPattern.test(provider)) throw new ProbeError('invalid_selection');
    const query = new URLSearchParams();
    if (withModels) query.set('models', 'full');
    if (provider) query.set('provider', provider);
    const response = await request(`/v1/magpie/accounts?${query}`, { signal });
    if (!Array.isArray(response?.data)) throw new ProbeError('invalid_catalog');
    const counts = new Map();
    const rows = response.data.flatMap(item => {
      const { provider: pid, id, pin, kind, user } = item ?? {};
      if (typeof pid !== 'string' || !providerPattern.test(pid) || (provider && pid !== provider) ||
          typeof id !== 'string' || !accountPattern.test(id) || pin !== `${pid}/${id}` || !['account', 'key'].includes(kind)) return [];
      const accountId = createHmac('sha256', secret).update(pin).digest('base64url');
      counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
      const modelRows = Array.isArray(item.models) ? item.models.flatMap(model => {
        const name = typeof model === 'string' ? model : model?.id;
        if (typeof name !== 'string' || name.length > 230) return [];
        const ref = name.startsWith(pid + '/') ? name : `${pid}/${name}`;
        return modelPattern.test(ref) ? [{ ref, low: Array.isArray(model.reasoning_levels) && model.reasoning_levels.includes('low') }] : [];
      }) : [];
      const models = [...new Set(modelRows.map(({ ref }) => ref))];
      const lowEffort = new Set(modelRows.filter(({ low }) => low).map(({ ref }) => ref));
      const login = typeof user === 'string' && user.length <= 320 && user.trim() && !/[\p{Cc}\p{Cf}]/u.test(user) ? user.trim() : null;
      const displayLabel = kind === 'key' ? `API Key · ${id}` : login || `订阅 · ${id}`;
      return [{ accountId, nativeId: id, pin, provider: pid, kind, user: typeof user === 'string' ? user : undefined,
        label: safeLabel(user, kind, id), displayLabel, enabled: item.on === true, models, lowEffort }];
    });
    return rows.filter(item => counts.get(item.accountId) === 1);
  }

  let traceCursor = 0;
  async function readTrace(after, signal) {
    const trace = await request(`/v1/magpie/trace?after=${after}`, { signal, timeout: 4_000 });
    if (!Number.isSafeInteger(trace?.seq) || !Number.isSafeInteger(trace.pid) || !Array.isArray(trace.routes)) {
      throw new ProbeError('route_unverified');
    }
    traceCursor = Math.max(traceCursor, trace.seq);
    return trace;
  }

  async function probe(target, challenge, signal) {
    const cursor = await readTrace(traceCursor, signal);
    const session = 'magpie-modeltrace-' + randomUUID();
    let response;
    try {
      response = await request('/v1/chat/completions', {
        body: { model: target.model, messages: [{ role: 'user', content: challenge.prompt }], max_tokens: 4096, stream: false,
          ...(target.lowEffort?.has(target.model) ? { reasoning_effort: 'low' } : {}) },
        headers: { 'User-Agent': 'Magpie-ModelTrace', 'X-Magpie-Account': target.pin, 'X-Magpie-Session': session },
        timeout: probeTimeout, signal,
      });
      if (response?.error || !response?.choices?.[0]) throw new ProbeError('invalid_response');
    } catch (error) {
      if (!(error instanceof ProbeError) || error.code === 'cancelled' || signal?.aborted) throw error;
      error.probe = true;
      try {
        const trace = await readTrace(cursor.seq, signal);
        const matching = trace.routes.filter(route => route.seq > cursor.seq && route.session === session);
        // A failure has no completion ID. Correlate the request session and verify its actual account attempt.
        if (trace.pid === cursor.pid && matching.length === 1) {
          const route = matching[0];
          const trial = targetAttempt(route, target, true);
          error.attributed = Boolean(trial && (error.httpStatus
            ? route.done === true && route.status === error.httpStatus && trial.done === true && trial.status >= 400
            : error.code === 'timeout' || error.code === 'invalid_response' ||
              route.done === true && trial.done === true && trial.status >= 400));
        }
      } catch {
        // Keep the request diagnosis when trace evidence is unavailable.
      }
      throw error;
    }
    const choice = response?.choices?.[0];
    if (choice?.message?.refusal || choice?.finish_reason !== 'stop') throw new ProbeError('invalid_sample');
    const content = choice.message?.content;
    const output = typeof content === 'string' ? content : Array.isArray(content) ?
      content.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('') : '';
    if (!output || output.length > 16_000) throw new ProbeError('invalid_sample');
    if (typeof response.id !== 'string' || !response.id || response.id.length > 256) {
      throw new ProbeError('route_unverified');
    }
    // Match the trace to the successful completion being scored.
    const trace = await readTrace(cursor.seq, signal);
    const matching = trace.routes.filter(route => route.responseId === response.id && route.seq > cursor.seq);
    if (trace.pid !== cursor.pid || matching.length !== 1 || !matchesRoute(matching[0], target)) {
      throw new ProbeError('route_unverified');
    }
    return output;
  }

  async function update(account, enabled) {
    if (!canManage) throw new ProbeError('admin_required');
    if (account.enabled === enabled) return enabled;
    const mode = enabled ? 'on' : 'off';
    const login = account.kind === 'account';
    if (login && (!account.user || account.user !== account.user.trim() || /[\p{Cc}\p{Cf}]/u.test(account.user))) {
      throw new ProbeError('account_unavailable');
    }
    const route = login ? `/login/${mode}` : `/keys/${mode}`;
    const body = login ? { agent: account.provider, user: account.user } : { id: account.provider, ref: account.nativeId };
    await request('/v1/magpie/admin' + route, { body, headers: { Authorization: `Bearer ${adminKey}` }, timeout: 25_000 });
    const current = (await accounts(account.provider, false)).find(item => item.accountId === account.accountId);
    if (current?.enabled !== enabled) throw new ProbeError('write_unverified');
    return current.enabled;
  }

  async function quotas(provider, signal) {
    if (provider && !providerPattern.test(provider)) throw new ProbeError('invalid_selection');
    const response = await request('/v1/magpie/quotas', { signal, timeout: 15_000 });
    const list = Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : null;
    if (!list) throw new ProbeError('invalid_catalog');
    return list.flatMap(item => {
      const pid = item?.provider;
      if (typeof pid !== 'string' || !providerPattern.test(pid) || (provider && pid !== provider)) return [];
      const windows = Array.isArray(item.windows) ? item.windows.flatMap(win => {
        if (!win || typeof win !== 'object') return [];
        return [{
          name: typeof win.name === 'string' ? win.name : '',
          remaining: typeof win.remaining === 'number' && Number.isFinite(win.remaining) ? win.remaining : null,
          used: typeof win.used === 'number' && Number.isFinite(win.used) ? win.used : null,
          unlimited: win.unlimited === true,
          resetsAt: typeof win.resetsAt === 'string' ? win.resetsAt : null,
        }];
      }) : [];
      return [{
        provider: pid,
        kind: typeof item.kind === 'string' ? item.kind : '',
        user: typeof item.user === 'string' ? item.user : undefined,
        error: typeof item.error === 'string' && item.error ? item.error : undefined,
        windows,
      }];
    });
  }

  return { accounts, quotas, probe, update, canManage };
}
