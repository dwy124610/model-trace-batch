const el = id => document.getElementById(id);
const key = document.querySelector('meta[name="modeltrace-page"]').content;
const labels = { pending: '检测中', match: '与参考一致', mismatch: '建议屏蔽', review: '待复核',
  failed: '检测失败', unsupported: '未收录', interrupted: '中断', cancelled: '已停止', completed: '已完成', running: '进行中' };
const reasons = { rate_limited: '供应商限流', forbidden: '权限不足', timeout: '请求超时', route_unverified: '未确认命中目标',
  admin_required: '本机尚未配置管理网关键', invalid_sample: '有效数字样本不足', repeat_unconfirmed: '复测未确认差异',
  outside_library_or_incompatible: '库外或条件不兼容', insufficient_margin_over_rival: '近似候选难区分',
  below_absolute_probability_floor: '相似度不足', gateway_unavailable: '网关暂不可用', no_targets: '暂无可检测账号',
  unattributed: '指纹置信度不可用', invalid_concurrency: '并发账号上限必须是正整数，留空使用全部账号。',
  run_busy: '当前有检测或账号操作，请完成后重试。', write_busy: '当前有检测或账号操作，请完成后重试。' };
const lunaReason = reason => reason === 'luna_timeout' ? '请求达到 120 秒'
  : reason === 'luna_request_error' ? '模型请求报错' : reason?.startsWith('luna_http_') ? 'HTTP ' + reason.slice(10) : '';
const format = value => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' }).format(value);
let state, selectedRun = '', cursor = 0, shown = [], busy = false, revision = 0, loadedRun = null, loadedBank, loadedMode, fixedSol = false;
const selected = new Set();
const notice = text => { el('notice').textContent = text; };
const scope = () => ({ provider: el('provider').value || undefined, model: el('model').value || undefined });

async function send(op, params) {
  const response = await fetch('v1/page', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ModelTrace-Page': key },
    body: JSON.stringify({ op, ...params }), signal: AbortSignal.timeout(45_000) });
  const data = await response.json();
  if (!response.ok) throw new Error(reasons[data.error] || '操作未完成，请检查 Magpie 连接与权限。');
  return data;
}
const safe = action => void action().catch(error => notice(error.message));

function options(select, values, initial) {
  const value = select.value;
  select.replaceChildren(new Option(initial, ''), ...values.map(v => new Option(v.name ?? v, v.id ?? v)));
  if ([...select.options].some(option => option.value === value)) select.value = value;
}

async function preview(refreshModels = true) {
  const generation = ++revision;
  const { provider, model } = scope();
  el('start').disabled = true;
  const data = await send('preview', { provider, model: refreshModels ? undefined : model });
  if (generation !== revision) return;
  if (!provider) options(el('provider'), data.providers, '全部供应商');
  if (refreshModels) options(el('model'), fixedSol ? [] : data.models, fixedSol ? 'GPT-6.1-Sol' : '全部模型');
  el('model').disabled = fixedSol;
  if (refreshModels && el('model').value) return preview(false);
  el('estimate').textContent = `${data.accounts} 个账号 · 并发 ${data.concurrency} 个 · ${data.supported}/${data.total} 个组合有参考指纹 · 首测 ${data.supported * 3} 条请求，异常可能追加复测`;
  el('start').disabled = !data.supported || Boolean(state?.active);
}

const canBlock = row => loadedMode !== 'disabled' && row.status === 'mismatch' && !row.blocked && loadedBank === state?.bank &&
  loadedRun === selectedRun && loadedRun !== state?.active;

function updateActions() {
  el('block').disabled = !state?.manage || selected.size === 0 || busy;
  el('block').textContent = selected.size ? `屏蔽选中账号（${new Set(shown.filter(row => selected.has(row.id)).map(row => row.accountId)).size}）` : '屏蔽选中账号';
  const eligible = shown.filter(canBlock);
  el('all').checked = Boolean(eligible.length && eligible.every(row => selected.has(row.id)));
  el('all').disabled = !eligible.length || !state?.manage;
}

function cell(row, value, sub) {
  const column = row.insertCell();
  column.className = 'wide';
  column.textContent = value;
  if (sub) {
    const detail = document.createElement('span');
    detail.className = 'sub'; detail.textContent = sub; column.append(detail);
  }
  return column;
}

function draw() {
  const body = el('rows');
  body.replaceChildren();
  for (const entry of shown) {
    const row = body.insertRow();
    const select = row.insertCell();
    if (canBlock(entry) && state?.manage) {
      const check = document.createElement('input');
      check.type = 'checkbox'; check.checked = selected.has(entry.id);
      check.setAttribute('aria-label', `选择 ${entry.provider} ${entry.label} ${entry.model}`);
      check.onchange = () => { if (check.checked) selected.add(entry.id); else selected.delete(entry.id); updateActions(); };
      select.append(check);
    }
    cell(row, entry.provider, entry.label);
    cell(row, entry.model || '—', entry.expected ?? undefined);
    const evidence = entry.evidence?.at(-1);
    cell(row, evidence?.candidate ?? '—', evidence?.candidate ? `评分 ${(evidence.score * 100).toFixed(1)}%` : undefined);
    const anomaly = lunaReason(entry.reason);
    const lunaFingerprint = entry.status === 'mismatch' && entry.evidence?.length === 2 &&
      entry.evidence.every(item => /^gpt-[\d.]+-luna$/.test(item.accepted ?? ''));
    const result = anomaly || lunaFingerprint ? 'Luna 降智' : loadedMode === 'disabled'
      ? ({ match: '已验证非 Luna', mismatch: '已验证非 Luna', unsupported: '无法复检' }[entry.status] ?? labels[entry.status])
      : labels[entry.status];
    const recovery = entry.recovery === 'restored' ? '已恢复'
      : entry.recovery === 'restore_unconfirmed' ? '恢复未确认'
      : entry.blocked ? '已屏蔽' : loadedMode === 'disabled' ? '复检时未启用' : '';
    cell(row, result, [anomaly || reasons[entry.reason], recovery].filter(Boolean).join(' · '));
    const actions = row.insertCell();
    if (entry.expected && (!fixedSol || entry.expected === 'gpt-6.1-sol') && entry.status !== 'pending' && !state?.active) {
      const action = document.createElement('button'); action.textContent = '复测';
      action.onclick = () => safe(() => start({ provider: entry.provider, model: entry.model, accountId: entry.accountId }));
      actions.append(action);
    }
  }
  updateActions();
}

async function details(append = false) {
  const id = selectedRun;
  if (!id) { shown = []; draw(); return; }
  const status = el('status').value || undefined;
  const { run, rows } = await send('details', { runId: id, status, after: append ? cursor : 0 });
  if (id !== selectedRun || (el('status').value || undefined) !== status || !run) return;
  shown = append ? [...shown, ...rows] : rows;
  cursor = rows.at(-1)?.id ?? 0;
  loadedRun = id;
  loadedBank = run.bank;
  loadedMode = run.mode;
  el('more').hidden = rows.length !== 60;
  const running = run.status === 'running' && state?.active === id ? ` · 同时检测 ${state.running} 个账号` : '';
  const empty = run.mode === 'disabled' && run.reason === 'no_targets' ? '没有未启用的官方 ChatGPT 订阅账号' : reasons[run.reason];
  const outcomes = run.mode === 'disabled'
    ? `待复核 ${run.counts.review} · 请求异常 ${run.counts.failed} · 无法复检 ${run.counts.unsupported}`
    : `建议屏蔽 ${run.counts.mismatch} · 待复核 ${run.counts.review} · 失败 ${run.counts.failed} · 未收录 ${run.counts.unsupported}`;
  el('progress').textContent = `${labels[run.status]} · 已处理 ${run.total - run.counts.pending}/${run.total}${running} · ${outcomes}${empty ? ' · ' + empty : ''}`;
  draw();
}

async function refresh() {
  const previous = state;
  state = await send('state');
  el('lunaGuard').disabled = !state.manage;
  el('lunaGuard').checked = Boolean(state.guardEnabled);
  el('guardHistory').textContent = (state.guardHistory ?? []).slice(-3).reverse()
    .map(item => `${format(Date.parse(item.updatedAt))} · ${item.label} · HTTP ${item.statusCode} · ${item.detail}`).join(' ｜ ');
  el('cancel').hidden = !state.active;
  el('recheck').disabled = Boolean(state.active);
  if (state.active) el('start').disabled = true;
  else if (previous?.active) safe(preview);
  el('schedule').checked = state.scheduled;
  el('share').checked = state.shareSummary;
  const history = el('history');
  options(history, state.history.map(run => ({ id: run.id, name: `${format(run.startedAt)} · ${run.mode === 'disabled' ? '未启用复检' : run.origin === 'scheduled' ? '巡检' : '手动'} · ${labels[run.status]}` })), '选择批次');
  selectedRun = state.history.some(run => run.id === selectedRun) ? selectedRun : state.history[0]?.id ?? '';
  history.value = selectedRun;
  const blocked = el('blocked');
  blocked.replaceChildren(...state.blocked.map(entry => {
    const li = document.createElement('li');
    li.textContent = `${entry.provider} · ${entry.label} · ${format(entry.at)}`;
    const button = document.createElement('button'); button.textContent = '恢复账号'; button.disabled = !state.manage;
    button.onclick = () => safe(async () => { const { results } = await send('restore', { accountIds: [entry.accountId] });
      notice(results[0]?.status === 'restored' ? '账号已恢复。' : '未能确认账号恢复，请检查本机状态。'); await refresh(); await details(); await preview(); });
    li.append(button);
    return li;
  }));
  el('restoreSection').hidden = !state.blocked.length;
  if (loadedRun !== selectedRun || previous?.active && !state.active || state.active === selectedRun) await details();
  else updateActions();
}

async function start(filter) {
  if (busy) return;
  busy = true;
  el('start').disabled = el('recheck').disabled = true;
  try {
    const result = await send('start', filter);
    selectedRun = result.runId;
    el('status').value = '';
    selected.clear();
    await refresh();
  } finally {
    busy = false;
    el('recheck').disabled = Boolean(state?.active);
    if (!state?.active) safe(preview);
  }
}
el('start').onclick = () => safe(() => start(scope()));
el('recheck').onclick = () => safe(() => start({ mode: 'disabled' }));
el('cancel').onclick = () => safe(async () => { await send('cancel', { runId: state.active }); await refresh(); });
el('provider').onchange = () => { el('model').value = ''; safe(preview); };
el('model').onchange = () => safe(() => preview(false));
el('concurrency').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) el('saveConcurrency').click();
};
el('saveConcurrency').onclick = () => safe(async () => {
  const field = el('concurrency');
  if (busy || !field.reportValidity()) return;
  const button = el('saveConcurrency');
  field.disabled = button.disabled = true;
  try {
    const { limit } = await send('concurrency', { limit: field.value === '' ? null : field.valueAsNumber });
    field.value = limit ?? '';
    notice('已保存并发设置。');
    await preview(false);
  } finally { field.disabled = button.disabled = false; }
});
el('history').onchange = () => { selectedRun = el('history').value; selected.clear(); safe(() => details()); };
el('status').onchange = () => { selected.clear(); safe(() => details()); };
el('more').onclick = () => safe(() => details(true));
el('lunaGuard').onchange = () => safe(async () => {
  try { await send('guardConfig', {enabled: el('lunaGuard').checked}); } finally { await refresh(); }
});
el('schedule').onchange = () => safe(async () => { await send('schedule', { enabled: el('schedule').checked }); await refresh(); });
el('fixedSol').onchange = () => safe(async () => {
  const control = el('fixedSol');
  if (busy) { control.checked = fixedSol; return; }
  busy = true;
  control.disabled = true;
  try {
    ({ fixedSol } = await send('modelScope', { fixedSol: control.checked }));
    el('model').value = '';
    await preview();
    draw();
  } finally {
    control.checked = fixedSol;
    control.disabled = false;
    busy = false;
  }
});
el('share').onchange = () => safe(async () => { await send('share', { enabled: el('share').checked }); await refresh(); });
el('all').onchange = () => {
  for (const row of shown) if (canBlock(row)) {
    if (el('all').checked) selected.add(row.id); else selected.delete(row.id);
  }
  draw();
};
el('block').onclick = () => safe(async () => {
  if (busy || !selected.size) return;
  busy = true; updateActions();
  try {
    const { results } = await send('apply', { runId: selectedRun, rowIds: [...selected] });
    selected.clear();
    notice(`已确认屏蔽 ${results.filter(r => r.status === 'blocked').length} 个账号，${results.filter(r => ['stale', 'failed'].includes(r.status)).length} 项需核查。`);
    await refresh(); await details(); await preview();
  } finally { busy = false; updateActions(); }
});
safe(async () => {
  const [scope, { limit }] = await Promise.all([send('modelScope'), send('concurrency')]);
  fixedSol = scope.fixedSol;
  el('concurrency').value = limit ?? '';
  el('concurrency').disabled = el('saveConcurrency').disabled = false;
  el('fixedSol').checked = fixedSol;
  el('fixedSol').disabled = false;
  await refresh();
  await preview();
});
setInterval(() => { if (!document.hidden && !busy) safe(refresh); }, 3000);
