import { reportView } from './report.js';

const el = id => document.getElementById(id);
const key = document.querySelector('meta[name="modeltrace-page"]').content;
const labels = { pending: '排队中', running: '检测中', match: '与参考一致', mismatch: '建议屏蔽', review: '待复核',
  failed: '检测失败', unsupported: '未收录', interrupted: '中断', cancelled: '已停止', completed: '已完成', blocked: '已屏蔽' };
const reasons = { rate_limited: '账号限流', forbidden: '权限不足', timeout: '请求超时', route_unverified: '未确认命中目标',
  admin_required: '本机尚未配置管理网关键', invalid_sample: '有效数字样本不足', repeat_unconfirmed: '复测未确认差异',
  outside_library_or_incompatible: '库外或条件不兼容', insufficient_margin_over_rival: '近似候选难区分',
  below_absolute_probability_floor: '相似度不足', gateway_unavailable: '网关暂不可用', no_targets: '暂无可检测账号',
  invalid_cron: '请填写有效的五字段 Cron 表达式。',
  invalid_inspection_accounts: '开启巡检前，请先选择要检查的账号。', invalid_concurrency: '并发上限须为 1 到 6 的整数。',
  invalid_inspection_models: '开启自动巡检时，请选择至少一个有参考指纹的 GPT 模型，或选择全部模型。',
  run_busy: '当前有检测或账号操作正在进行，请稍后再试。', write_busy: '当前有账号启停或复检正在进行，请稍后再试。',
  invalid_selection: '检测范围无效，请重新选择。',
  host_restarted: 'Magpie 已重启', cancelled: '手动停止' };
const lunaReason = reason => reason === 'luna_timeout' ? '请求达到 120 秒'
  : reason === 'luna_request_error' ? '模型请求报错' : reason?.startsWith('luna_http_') ? 'HTTP ' + reason.slice(10) : '';
const format = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' });
const linkedId = new URL(location.href).searchParams.get('runId');
let linkedRun = /^[a-f0-9-]{36}$/i.test(linkedId ?? '') ? linkedId : '';
const chosen = new Set();
const selected = new Set();
let state, savedInspection, selectedRun = linkedRun, shownRun, shown = [];
let resultLabels = {}, nextAfter = null;
let modelOptions = [], supported = 0, pages = 1;
const accountsPerPage = 25;
let accountOptions = [], selectedAccounts = null, accountStatus = 'all', accountPage = 1, accountsLoaded = false;
let busy = false, loadingMore = false, polling = false, stopping = '';
let previewRevision = 0, stateRevision = 0, detailsRevision = 0;
let detailsError = '';

function notice(text) {
  el('notice').textContent = text;
  el('notice').hidden = !text;
}

async function send(op, params, timeout = 45_000) {
  const response = await fetch('v1/page', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ModelTrace-Page': key },
    body: JSON.stringify({ op, ...params }), signal: AbortSignal.timeout(timeout) });
  const data = await response.json();
  if (response.status === 403 && data.error === 'page_expired') {
    notice('插件服务已重启，正在重新连接页面。恢复后请重新开始检测。');
    location.reload();
    throw new Error('页面连接已更新，请重新开始检测。');
  }
  if (!response.ok) throw new Error(reasons[data.error] || '操作未完成，请检查 Magpie 连接与权限。');
  return data;
}

const safe = action => void action().catch(error => notice(error.message));
const modelSelection = () => [...chosen].sort();
const isAccountExhausted = id => accountOptions.some(account => account.id === id && account.quotaExhausted);
const accountSelection = () => selectedAccounts === null ? null : [...selectedAccounts].sort();
const selectableAccountSelection = () => selectedAccounts === null ? null : [...selectedAccounts].filter(id => !isAccountExhausted(id)).sort();
const cronInput = () => el('cron').value.trim().replace(/\s+/g, ' ');
const scope = () => ({ models: modelSelection(), accountIds: selectableAccountSelection() });

const isAccountSelected = id => !isAccountExhausted(id) && (selectedAccounts === null || selectedAccounts.has(id));
const exhaustedKey = account => account.quotaExhausted ? (account.exhaustedWindows?.join(',') || '1') : '';
const accountTitle = account => account.quotaExhausted
  ? `${account.label} · 额度已用完${account.exhaustedWindows?.length ? `（${account.exhaustedWindows.join(' / ')}）` : ''}`
  : account.label;

function matchingAccounts() {
  const keyword = el('accountQuery').value.trim().toLowerCase();
  return accountOptions.filter(account => (accountStatus === 'all' || account.enabled === (accountStatus === 'enabled')) &&
    account.label.toLowerCase().includes(keyword));
}

function drawAccounts() {
  const matches = matchingAccounts();
  const pageCount = Math.max(1, Math.ceil(matches.length / accountsPerPage));
  accountPage = Math.max(1, Math.min(accountPage, pageCount));
  const offset = (accountPage - 1) * accountsPerPage;
  const visible = matches.slice(offset, offset + accountsPerPage);
  const list = el('accountOptions');
  if (list.children.length !== visible.length || visible.some((account, index) =>
    list.children[index].dataset.id !== account.id || list.children[index].dataset.enabled !== String(account.enabled) ||
    list.children[index].dataset.exhausted !== exhaustedKey(account) || list.children[index].title !== accountTitle(account))) {
    const focused = list.contains(document.activeElement) ? document.activeElement.value : null;
    list.replaceChildren(...visible.map(account => {
      const label = document.createElement('label');
      label.className = 'account-option';
      label.dataset.id = account.id;
      label.dataset.enabled = account.enabled;
      label.dataset.exhausted = exhaustedKey(account);
      label.title = accountTitle(account);
      const check = document.createElement('input');
      check.type = 'checkbox'; check.value = account.id;
      const text = document.createElement('span');
      text.className = 'account-name';
      text.textContent = account.label;
      const badges = document.createElement('span');
      badges.className = 'account-badges';
      const status = document.createElement('span');
      status.className = 'account-badge';
      status.textContent = account.enabled ? '已启用' : '未启用';
      badges.append(status);
      if (account.quotaExhausted) {
        const quota = document.createElement('span');
        quota.className = 'account-badge account-badge-exhausted';
        quota.textContent = '额度已用完';
        badges.append(quota);
      }
      label.append(check, text, badges);
      return label;
    }));
    if (focused !== null) [...list.querySelectorAll('input')].find(check => check.value === focused)?.focus({ preventScroll: true });
  }
  for (const check of list.querySelectorAll('input')) {
    const exhausted = isAccountExhausted(check.value);
    check.checked = !exhausted && isAccountSelected(check.value);
    check.disabled = busy || exhausted;
    check.parentElement.toggleAttribute('data-selected', check.checked);
  }
  const selectable = accountOptions.filter(account => !account.quotaExhausted);
  const exhaustedCount = accountOptions.length - selectable.length;
  const selectableMatches = matches.filter(account => !account.quotaExhausted);
  const count = selectable.filter(account => isAccountSelected(account.id)).length;
  const matchedCount = selectableMatches.filter(account => isAccountSelected(account.id)).length;
  const all = el('allAccounts');
  all.checked = selectableMatches.length > 0 && matchedCount === selectableMatches.length;
  all.indeterminate = matchedCount > 0 && !all.checked;
  all.disabled = !selectableMatches.length || busy;
  el('clearAccountSelection').disabled = !accountsLoaded || !count || busy;
  el('accountCount').textContent = accountsLoaded
    ? (exhaustedCount ? `已选 ${count} / ${selectable.length}（${exhaustedCount} 个额度已用完）` : `已选 ${count} / ${accountOptions.length}`)
    : '正在读取…';
  const hasKeyword = el('accountQuery').value.length > 0;
  el('clearAccountQuery').hidden = !hasKeyword;
  el('resetAccountFilters').disabled = accountStatus === 'all' && !hasKeyword;
  for (const button of el('accountStatus').children) button.setAttribute('aria-pressed', String(button.value === accountStatus));
  el('accountEmpty').hidden = !accountsLoaded || matches.length > 0;
  el('accountEmpty').textContent = accountOptions.length ? '没有匹配的账号，请调整筛选条件。' : '暂无可检测账号。';
  const range = visible.length ? ` · 当前显示 ${offset + 1}–${offset + visible.length}` : '';
  const matchText = accountsLoaded ? `匹配 ${matches.length} 个${range}` : '';
  if (el('accountMatches').textContent !== matchText) el('accountMatches').textContent = matchText;
  el('accountPage').textContent = `${accountPage} / ${pageCount}`;
  el('previousAccounts').disabled = accountPage === 1;
  el('nextAccounts').disabled = accountPage === pageCount;
}

function options(select, items) {
  if (select.options.length === items.length && items.every(([value, label], index) =>
    select.options[index].value === value && select.options[index].text === label)) return;
  const value = select.value;
  select.replaceChildren(...items.map(([id, label]) => new Option(label, id)));
  if (items.some(([id]) => id === value)) select.value = value;
}

function drawModelPicker() {
  const values = modelSelection();
  const menu = el('modelOptions');
  const items = ['', ...new Set([...modelOptions, ...values])];
  el('modelValue').textContent = values.length > 1 ? `${values[0]} +${values.length - 1}` : values[0] ?? '全部模型';
  el('model').title = values.join('、');
  if (menu.children.length !== items.length || items.some((value, index) => menu.children[index].value !== value)) {
    const focus = menu.contains(document.activeElement) ? document.activeElement.value : null;
    menu.replaceChildren(...items.map(value => {
      const button = document.createElement('button');
      button.type = 'button'; button.value = value; button.textContent = value || '全部模型';
      return button;
    }));
    if (focus !== null) [...menu.children].find(item => item.value === focus)?.focus();
  }
  for (const item of menu.children) item.setAttribute('aria-pressed', item.value ? chosen.has(item.value) : !chosen.size);
}

function openModelPicker(open, focus = false) {
  const menu = el('modelOptions');
  menu.hidden = !open;
  el('model').setAttribute('aria-expanded', String(open));
  if (open && focus) (menu.querySelector('[aria-pressed="true"]') ?? menu.firstElementChild)?.focus();
}

function connection(available) {
  const badge = el('connection');
  badge.hidden = false;
  badge.dataset.status = available ? 'connected' : 'unavailable';
  badge.textContent = available ? '本机已连接' : '网关暂不可用';
}

async function preview() {
  const revision = ++previewRevision;
  supported = 0;
  updateActions();
  try {
    const data = await send('preview', scope());
    if (revision !== previewRevision) return;
    modelOptions = data.modelOptions;
    accountOptions = data.accountOptions;
    if (selectedAccounts === null) selectedAccounts = new Set(accountOptions.filter(account => !account.quotaExhausted).map(account => account.id));
    accountsLoaded = true;
    drawAccounts();
    el('model').disabled = false;
    supported = data.supported;
    el('estimate').textContent = `${data.accounts} 个账号 · ${data.supported}/${data.total} 个组合有参考指纹 · 首测 ${data.supported * 3} 条请求${data.quotaUnavailable ? ' · 额度状态暂未获取' : ''}`;
    connection(true);
    drawModelPicker();
  } catch (error) {
    if (revision !== previewRevision) return;
    connection(false);
    el('estimate').textContent = '暂时无法读取可检测范围。';
    throw error;
  } finally {
    if (revision === previewRevision) {
      if (shown.length) draw();
      else updateActions();
    }
  }
}

const chatGPT = row => row.provider === 'codex' && row.expected?.startsWith('gpt-');
const canReview = row => shownRun?.mode !== 'disabled' && chatGPT(row) && shownRun?.status !== 'running' && row.status === 'review' && row.expected && !isAccountExhausted(row.accountId);
const canBlock = row => shownRun?.mode !== 'disabled' && chatGPT(row) && shownRun?.status !== 'running' && row.status === 'mismatch' && !row.blocked && state?.manage;
const canEnable = row => chatGPT(row) && shownRun?.status !== 'running' && ['match', 'non_luna'].includes(row.resultStatus) && state?.manage;
const canSelectRow = row => canReview(row) || canBlock(row) || canEnable(row);

function updateActions() {
  const active = state?.active;
  const eligible = shown.filter(canSelectRow);
  const checked = eligible.filter(row => selected.has(row.id));
  const enables = checked.filter(canEnable);
  const reviews = checked.filter(canReview);
  const blocks = checked.filter(canBlock);
  const enableAccounts = new Set(enables.map(row => row.accountId)).size;
  const accounts = new Set(blocks.map(row => row.accountId)).size;
  const all = el('all');
  all.checked = Boolean(eligible.length && checked.length === eligible.length);
  all.indeterminate = checked.length > 0 && !all.checked;
  all.disabled = !eligible.length || busy;
  el('start').disabled = !supported || Boolean(active) || busy;
  el('recheck').disabled = !state?.disabledRecheck || Boolean(active) || busy;
  el('lunaGuard').disabled = !state?.manage || busy;
  el('cancel').disabled = !active || busy || stopping === active;
  el('cancel').textContent = active && stopping === active ? '正在停止…' : '停止检测';
  el('enableOnly').disabled = !enables.length || busy || enables.length > 500;
  el('enableOnly').textContent = enableAccounts ? `一键启用（${enableAccounts}）` : '一键启用';
  el('rerun').disabled = !reviews.length || Boolean(active) || busy || reviews.length > 500;
  el('rerun').textContent = reviews.length ? `二次校验（${reviews.length}）` : '二次校验';
  el('block').disabled = !blocks.length || busy || blocks.length > 500;
  el('block').textContent = accounts ? `屏蔽选中账号（${accounts}）` : '屏蔽选中账号';
  const dirty = savedInspection && (cronInput() !== savedInspection.cron ||
    modelSelection().join('\n') !== [...savedInspection.models].sort().join('\n') ||
    JSON.stringify(accountSelection()) !== JSON.stringify(savedInspection.accountIds === null ? null : [...savedInspection.accountIds].sort()));
  el('saveInspection').disabled = !dirty || busy;
  const count = el('selectedCount');
  const selections = [
    enableAccounts && `已选 ${enableAccounts} 个未降智账号（一键启用将禁用其余官方账号）`,
    reviews.length && `已选 ${reviews.length} 项待复核`,
    accounts && `已选 ${accounts} 个建议屏蔽账号`,
    (enables.length > 500 || reviews.length > 500 || blocks.length > 500) && '每次最多操作 500 项',
  ].filter(Boolean);
  count.textContent = selections.join(' · ');
  count.hidden = !selections.length;
  for (const button of el('rows').querySelectorAll('.row-action button')) {
    const exhausted = isAccountExhausted(button.dataset.accountId);
    button.disabled = Boolean(active) || busy || exhausted;
    button.title = exhausted ? '该账号额度已用完，暂不可测试' : '';
  }
  drawAccounts();
}

function appendDetail(element, text) {
  if (!text) return;
  const detail = document.createElement('span');
  detail.className = 'sub'; detail.textContent = text;
  element.append(detail);
}

const drawReport = reportView(el, send, format, reason => lunaReason(reason) || reasons[reason], appendDetail);

function cell(row, value, detail, className = 'wide') {
  const column = row.insertCell();
  column.className = className; column.textContent = value;
  appendDetail(column, detail);
  return column;
}

function draw() {
  const body = el('rows');
  body.replaceChildren();
  if (!shown.length) {
    const empty = body.insertRow().insertCell();
    empty.colSpan = 6; empty.className = 'empty';
    empty.textContent = !selectedRun ? '暂无检测批次' : detailsError ? `检测结果读取失败：${detailsError}`
      : shownRun ? '没有符合条件的结果' : '正在读取检测结果…';
  }
  for (const entry of shown) {
    const row = body.insertRow();
    const select = row.insertCell();
    if (canSelectRow(entry)) {
      const check = document.createElement('input');
      check.type = 'checkbox'; check.checked = selected.has(entry.id);
      check.setAttribute('aria-label', `选择 ${entry.provider} ${entry.label} ${entry.model}`);
      row.toggleAttribute('data-selected', check.checked);
      check.onchange = () => {
        if (check.checked) selected.add(entry.id); else selected.delete(entry.id);
        row.toggleAttribute('data-selected', check.checked);
        updateActions();
      };
      select.append(check);
    }
    cell(row, entry.label, entry.provider === 'codex' ? 'ChatGPT 订阅' : entry.provider, 'wide identity');
    cell(row, entry.expected ?? (entry.model || '—'), entry.model !== entry.expected && entry.model ? entry.model : undefined);
    const evidence = entry.evidence?.at(-1);
    cell(row, evidence?.candidate ?? '—', evidence ? `评分 ${(evidence.score * 100).toFixed(1)}%` : undefined);
    const status = entry.resultStatus;
    const anomaly = lunaReason(entry.reason);
    const recheck = shownRun?.mode === 'disabled';
    const result = cell(row, '');
    const pill = document.createElement('span');
    pill.className = 'pill';
    pill.dataset.status = status;
    pill.textContent = resultLabels[status] ?? labels[entry.status] ?? '—';
    result.append(pill);
    if (entry.recovery === 'restored') appendDetail(result, '已恢复');
    else if (entry.recovery === 'restore_unconfirmed') appendDetail(result, '恢复未确认');
    else if (entry.blocked) appendDetail(result, '账号已屏蔽');
    else if (recheck) appendDetail(result, '复检时未启用');
    appendDetail(result, anomaly || reasons[entry.reason]);
    const actions = row.insertCell();
    actions.className = 'row-action';
    if (chatGPT(entry) && shownRun?.status !== 'running' && entry.expected) {
      const action = document.createElement('button');
      action.type = 'button'; action.textContent = canReview(entry) ? '二次校验' : '复测';
      action.dataset.accountId = entry.accountId;
      action.onclick = canReview(entry) ? () => runReview([entry.id]) :
        () => runScan({ provider: entry.provider, model: entry.model, accountId: entry.accountId, models: [] });
      actions.append(action);
    }
  }
  updateActions();
}

async function details(append = false) {
  const revision = ++detailsRevision;
  const id = selectedRun;
  if (!id) { el('progress').textContent = ''; draw(); return; }
  const status = el('status').value || 'all';
  let cursor = append ? nextAfter : 0;
  if (cursor === null) return;
  const collected = [];
  let result, filters, loaded = 0;
  do {
    try {
      result = await send('details', { runId: id, resultStatus: status, after: cursor });
    } catch (error) {
      if (revision !== detailsRevision || id !== selectedRun) return;
      detailsError = error.name === 'TimeoutError' ? '读取超时，请重新选择批次重试。' : error.message;
      el('progress').textContent = '检测结果读取失败，请重新选择批次重试。';
      draw();
      throw new Error(detailsError);
    }
    if (revision !== detailsRevision || id !== selectedRun) return;
    collected.push(...result.rows);
    filters ??= result.resultOptions;
    cursor = result.nextAfter;
    loaded++;
  } while (!append && loaded < pages && cursor !== null);
  shownRun = result.run;
  if (detailsError && el('notice').textContent === detailsError) notice('');
  detailsError = shownRun ? '' : '该批次已过保留期或不存在。';
  shown = append ? [...shown, ...collected] : collected;
  nextAfter = cursor;
  if (filters) {
    options(el('status'), filters.map(item => [item.status, item.label]));
    resultLabels = Object.fromEntries(filters.map(item => [item.status, item.label]));
  }
  if (append && collected.length) pages++;
  el('more').hidden = nextAfter === null;
  if (shownRun && filters) {
    const { counts, total, reason, mode } = shownRun;
    const summary = filters.filter(item => ['luna', 'mismatch', 'review', 'failed', 'unsupported', 'recheck_unavailable'].includes(item.status))
      .map(item => `${item.label} ${item.count}`);
    const message = mode === 'disabled' && reason === 'no_targets' ? '没有未启用的官方 ChatGPT 订阅账号' : reasons[reason];
    const text = [labels[shownRun.status], `已处理 ${total - counts.pending}/${total}`, ...summary, message].filter(Boolean).join(' · ');
    if (el('progress').textContent !== text) el('progress').textContent = text;
  }
  if (!shownRun) el('progress').textContent = detailsError;
  drawReport(shownRun);
  if (id === linkedRun && shownRun) el('history').selectedOptions[0].text = batchLabel(shownRun);
  draw();
}

function selectRun(id) {
  if (id === selectedRun) return;
  selectedRun = id;
  el('status').value = 'all';
  drawReport(null);
  resetResults();
}

function resetResults() {
  selected.clear(); shown = []; shownRun = null; pages = 1; nextAfter = null;
  if (detailsError && el('notice').textContent === detailsError) notice('');
  detailsError = '';
  el('progress').textContent = '';
  el('more').hidden = true;
  draw();
}

function drawProgress(progress) {
  el('liveScan').hidden = !progress;
  if (!progress) return;
  const { total, completed, running, pending, providers } = progress;
  const message = total ? `并行检测中 ${running} · 已处理 ${completed}/${total} · 排队 ${pending}` : '正在准备检测…';
  if (el('liveSummary').textContent !== message) el('liveSummary').textContent = message;
  const bar = el('liveBar');
  bar.max = total || 1;
  if (total) bar.value = completed; else bar.removeAttribute('value');
  el('lanes').replaceChildren(...providers.map(lane => {
    const item = document.createElement('li');
    const line = document.createElement('p');
    const title = document.createElement('strong'); title.textContent = 'ChatGPT 订阅';
    const count = document.createElement('span');
    count.className = 'muted'; count.textContent = `${lane.running} 检测中 · ${lane.completed}/${lane.total}`;
    line.append(title, count);
    const laneBar = document.createElement('progress'); laneBar.max = lane.total; laneBar.value = lane.completed;
    laneBar.setAttribute('aria-label', 'ChatGPT 订阅检测进度');
    item.append(line, laneBar);
    return item;
  }));
}

const batchLabel = run => `${format.format(run.startedAt)} · ${run.mode === 'disabled' ? '未启用复检' : run.origin === 'scheduled' ? '巡检' : '手动'} · ${labels[run.status]}`;

async function refresh() {
  const revision = ++stateRevision;
  const previous = state;
  const data = await send('state');
  if (revision !== stateRevision) return;
  state = data;
  el('lunaGuard').checked = Boolean(state.guardEnabled);
  const guardHistory = (state.guardHistory ?? []).slice(-3).reverse()
    .map(item => `${format.format(Date.parse(item.updatedAt))} · ${item.label} · ${item.detail}`).join(' ｜ ');
  if (el('guardHistory').textContent !== guardHistory) el('guardHistory').textContent = guardHistory;
  if (state.manage !== previous?.manage || state.guardEnabled !== previous?.guardEnabled ||
      JSON.stringify(state.guardHistory) !== JSON.stringify(previous?.guardHistory)) {
    const pending = state.manage && state.guardEnabled ? (state.guardHistory ?? []).filter(item => item.stage === 'pending_off') : [];
    el('guardActions').replaceChildren(...pending.map(entry => {
      const item = document.createElement('li');
      const description = document.createElement('span');
      description.textContent = entry.label;
      appendDetail(description, entry.detail);
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = '停用账号';
      button.onclick = () => perform(async () => {
        if (!await confirmAccount(entry.label)) return;
        const { stopped } = await send('guardStop', { caseId: entry.id });
        notice(stopped ? '账号已停用。' : '未能确认停用，请检查本机状态。');
        await preview(); await refresh(); await details();
      });
      item.append(description, button);
      return item;
    }));
  }
  if (stopping !== state.active) stopping = '';
  drawProgress(state.progress);
  const history = el('history');
  const batches = state.history.map(run => [run.id, batchLabel(run)]);
  if (linkedRun && !batches.some(([id]) => id === linkedRun)) batches.unshift([linkedRun, shownRun ? batchLabel(shownRun) : '指定巡检批次']);
  options(history, batches.length ? batches : [['', '暂无记录']]);
  if (previous?.active && !state.active && state.history.some(run => run.id === previous.active && run.mode === 'disabled')) safe(preview);
  const latest = state.history[0]?.id ?? '';
  if (!linkedRun && (!state.history.some(run => run.id === selectedRun) || (previous?.history[0]?.id === selectedRun && latest !== selectedRun))) {
    selectRun(latest);
  }
  history.value = selectedRun;
  if (JSON.stringify(previous?.blocked) !== JSON.stringify(state.blocked) || previous?.manage !== state.manage) {
    el('blocked').replaceChildren(...state.blocked.map(entry => {
      const item = document.createElement('li');
      const identity = document.createElement('span');
      identity.textContent = `${entry.provider} · ${entry.label}`;
      appendDetail(identity, format.format(entry.at));
      const button = document.createElement('button'); button.type = 'button'; button.textContent = '恢复账号'; button.disabled = !state.manage;
      button.onclick = () => perform(async () => {
        const { results } = await send('restore', { accountIds: [entry.accountId] });
        notice(results[0]?.status === 'restored' ? '账号已恢复。' : '未能确认账号恢复，请检查本机状态。');
        await preview(); await refresh(); await details();
      });
      item.append(identity, button);
      return item;
    }));
  }
  el('restoreSection').hidden = !state.blocked.length;
  if (!selectedRun || !shownRun || state.active === selectedRun || previous?.active === selectedRun) await details();
  else updateActions();
}

function perform(action) {
  if (busy) return;
  busy = true;
  updateActions();
  safe(async () => {
    try { await action(); }
    finally { busy = false; updateActions(); }
  });
}

function confirmAccount(label) {
  const dialog = el('confirmAccount');
  el('confirmAccountLabel').textContent = label;
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'stop'), { once: true });
    dialog.returnValue = '';
    dialog.showModal();
  });
}

el('skipAccount').onclick = () => el('confirmAccount').close();
el('stopAccount').onclick = () => el('confirmAccount').close('stop');

function confirmEnableOnly(rows) {
  const dialog = el('confirmEnableOnly');
  const accounts = new Map(rows.map(row => [row.accountId, row.label]));
  const selectedIds = new Set(accounts.keys());
  if (accountsLoaded) {
    const toEnable = [...selectedIds].filter(id => accountOptions.some(account => account.id === id && !account.enabled)).length;
    const toDisable = accountOptions.filter(account => !selectedIds.has(account.id) && account.enabled).length;
    el('confirmEnableSummary').textContent =
      `将保持或启用选中的 ${selectedIds.size} 个账号（其中 ${toEnable} 个将新启用），并禁用其余 ${toDisable} 个当前已启用的官方 ChatGPT 订阅账号。`;
  } else {
    el('confirmEnableSummary').textContent =
      `将启用选中的 ${selectedIds.size} 个账号，并禁用其余所有官方 ChatGPT 订阅账号。`;
  }
  el('confirmEnableDetail').textContent = '此操作仅影响官方 ChatGPT 订阅账号，被禁用的账号后续可在「已屏蔽账号」中恢复。';
  el('confirmEnableList').replaceChildren(...[...accounts.values()].map(label => {
    const item = document.createElement('li');
    item.textContent = label;
    return item;
  }));
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'enable'), { once: true });
    dialog.returnValue = '';
    dialog.showModal();
  });
}

el('cancelEnableOnly').onclick = () => el('confirmEnableOnly').close();
el('applyEnableOnly').onclick = () => el('confirmEnableOnly').close('enable');

function clearLinkedRun() {
  if (!linkedRun) return;
  linkedRun = '';
  const url = new URL(location.href);
  url.searchParams.delete('runId');
  window.history.replaceState(null, '', url);
}

async function openRun(id) {
  clearLinkedRun();
  el('status').value = 'all';
  selectRun(id);
  await refresh();
}

function runScan(filter) {
  perform(async () => {
    const { runId, reused } = await send('start', filter);
    notice(reused ? '已有批次正在检测，已打开该批次。' : '');
    await openRun(runId);
    if (filter.mode === 'disabled' && !state?.active) await preview();
  });
}

function runReview(rowIds) {
  if (!rowIds.length) return;
  perform(async () => {
    const { runId, stale } = await send('rerun', { runId: selectedRun, rowIds });
    if (!runId) { notice('选中的项目已过期或账号、模型已不可用。'); return; }
    notice(`已发起 ${rowIds.length - stale.length} 项二次校验。${stale.length ? `另有 ${stale.length} 项已过期或不可用。` : ''}`);
    await openRun(runId);
  });
}

el('model').onclick = () => openModelPicker(el('modelOptions').hidden, true);
el('model').onkeydown = event => {
  if (event.key === 'ArrowDown') { event.preventDefault(); openModelPicker(true, true); }
};
el('modelPicker').onkeydown = event => {
  const menu = el('modelOptions');
  if (menu.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault(); openModelPicker(false); el('model').focus();
  } else if (menu.contains(event.target) && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const items = [...menu.children];
    const index = items.indexOf(event.target);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
      Math.max(0, Math.min(items.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
    items[next]?.focus();
  }
};
el('modelPicker').onfocusout = event => {
  if (event.relatedTarget && !el('modelPicker').contains(event.relatedTarget)) openModelPicker(false);
};
document.addEventListener('pointerdown', event => {
  if (!el('modelPicker').contains(event.target)) openModelPicker(false);
});
el('modelOptions').onclick = event => {
  const item = event.target.closest('button');
  if (!item) return;
  if (!item.value) chosen.clear(); else if (chosen.has(item.value)) chosen.delete(item.value); else chosen.add(item.value);
  drawModelPicker();
  safe(preview);
};

function filterAccounts() {
  accountPage = 1;
  drawAccounts();
}

el('accountStatus').onclick = event => {
  const button = event.target.closest('button');
  if (!button) return;
  accountStatus = button.value;
  filterAccounts();
};
el('accountQuery').oninput = filterAccounts;
el('clearAccountQuery').onclick = () => {
  el('accountQuery').value = '';
  filterAccounts();
  el('accountQuery').focus();
};
el('resetAccountFilters').onclick = () => {
  accountStatus = 'all';
  el('accountQuery').value = '';
  filterAccounts();
  el('accountQuery').focus();
};
el('previousAccounts').onclick = () => { accountPage--; drawAccounts(); };
el('nextAccounts').onclick = () => { accountPage++; drawAccounts(); };
el('clearAccountSelection').onclick = () => {
  selectedAccounts = new Set();
  drawAccounts();
  safe(preview);
};
el('allAccounts').onchange = () => {
  const checked = el('allAccounts').checked;
  const matches = matchingAccounts().filter(account => !account.quotaExhausted);
  selectedAccounts ??= new Set(accountOptions.filter(account => !account.quotaExhausted).map(account => account.id));
  for (const { id } of matches) {
    if (checked) selectedAccounts.add(id); else selectedAccounts.delete(id);
  }
  drawAccounts();
  safe(preview);
};
el('accountOptions').onchange = event => {
  const check = event.target;
  if (check.type !== 'checkbox' || isAccountExhausted(check.value)) return;
  if (selectedAccounts === null) selectedAccounts = new Set(accountOptions.filter(account => !account.quotaExhausted).map(account => account.id));
  if (check.checked) selectedAccounts.add(check.value); else selectedAccounts.delete(check.value);
  drawAccounts();
  safe(preview);
};

el('cron').oninput = updateActions;
el('cron').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) el('saveInspection').click();
};
el('saveInspection').onclick = () => {
  if (el('saveInspection').disabled) return;
  perform(async () => {
    const value = el('cron').value;
    savedInspection = await send('inspection', { cron: cronInput(), models: modelSelection(), accountIds: accountSelection() });
    if (el('cron').value === value) el('cron').value = savedInspection.cron;
    notice(savedInspection.cron ? '自动巡检设置已保存。' : '已保存，可手动开始检测。');
  });
};
el('start').onclick = () => runScan(scope());
el('saveConcurrency').onclick = () => perform(async () => {
  const field = el('concurrency');
  if (!field.reportValidity()) return;
  const { limit } = await send('concurrency', { limit: field.value === '' ? null : field.valueAsNumber });
  field.value = limit ?? '';
  notice('并发设置已保存。');
});
el('recheck').onclick = () => runScan({ mode: 'disabled' });
el('lunaGuard').onchange = () => {
  const enabled = el('lunaGuard').checked;
  perform(async () => {
    try { await send('guardConfig', { enabled }); }
    finally { await refresh(); }
  });
};
el('cancel').onclick = () => perform(async () => {
  const runId = state.active;
  await send('cancel', { runId });
  stopping = runId;
  await refresh();
});
el('history').onchange = () => { clearLinkedRun(); selectRun(el('history').value); safe(() => details()); };
el('status').onchange = () => { resetResults(); safe(() => details()); };
el('more').onclick = () => safe(async () => {
  loadingMore = true; el('more').disabled = true;
  try { await details(true); }
  finally { loadingMore = false; el('more').disabled = false; }
});
el('all').onchange = () => {
  for (const row of shown) if (canSelectRow(row)) {
    if (el('all').checked) selected.add(row.id); else selected.delete(row.id);
  }
  draw();
};
el('enableOnly').onclick = () => perform(async () => {
  const runId = selectedRun;
  const rows = shown.filter(row => selected.has(row.id) && canEnable(row));
  if (!rows.length) return;
  await preview();
  if (!await confirmEnableOnly(rows)) return;
  const result = await send('enableOnly', { runId, rowIds: rows.map(row => row.id) }, 120_000);
  const activeSelected = new Set([...result.enabled, ...result.alreadyEnabled]);
  for (const row of rows) if (activeSelected.has(row.accountId)) selected.delete(row.id);
  if (result.skippedDisable) {
    notice(result.failed.length
      ? `选中的账号均未能启用（${result.failed.length} 项失败），为避免全部停用，已跳过禁用其余账号。`
      : '选中的账号已不可用，未执行启停操作。');
  } else {
    const parts = [
      `已启用 ${result.enabled.length} 个账号`,
      result.alreadyEnabled.length && `保持启用 ${result.alreadyEnabled.length} 个`,
      `已禁用其余 ${result.disabled.length} 个账号`,
      result.alreadyDisabled.length && `原已禁用 ${result.alreadyDisabled.length} 个`,
      result.stale.length && `${result.stale.length} 项已过期`,
      result.failed.length && `${result.failed.length} 项失败需核查`,
    ].filter(Boolean);
    notice(`${parts.join('，')}。`);
  }
  await preview(); await refresh(); await details();
});
el('rerun').onclick = () => runReview(shown.filter(row => selected.has(row.id) && canReview(row)).map(row => row.id));
el('block').onclick = () => perform(async () => {
  const runId = selectedRun;
  const rows = shown.filter(row => selected.has(row.id) && canBlock(row));
  const accounts = new Map(rows.map(row => [row.accountId, row]));
  let stopped = 0, failed = 0;
  for (const row of accounts.values()) {
    if (!await confirmAccount(row.label)) break;
    const { results } = await send('apply', { runId, rowIds: [row.id] });
    if (results[0]?.status === 'blocked') {
      stopped++;
      for (const entry of rows) if (entry.accountId === row.accountId) selected.delete(entry.id);
    } else failed++;
  }
  notice(`已确认屏蔽 ${stopped} 个账号，${failed} 项需核查。`);
  await preview(); await refresh(); await details();
});

safe(async () => {
  const [inspection, { limit }] = await Promise.all([send('inspection'), send('concurrency')]);
  savedInspection = inspection;
  el('concurrency').value = limit ?? '';
  el('concurrency').disabled = el('saveConcurrency').disabled = false;
  el('cron').value = savedInspection.cron;
  el('cron').disabled = false;
  for (const model of savedInspection.models) chosen.add(model);
  selectedAccounts = savedInspection.accountIds === null ? null : new Set(savedInspection.accountIds);
  drawModelPicker();
  try { await preview(); }
  finally { await refresh(); }
});
setInterval(() => {
  if (document.hidden || busy || loadingMore || polling) return;
  polling = true;
  safe(async () => { try { await refresh(); } finally { polling = false; } });
}, 3000);
