const el = id => document.getElementById(id);
const key = document.querySelector('meta[name="modeltrace-page"]').content;
const labels = { pending: '排队中', running: '检测中', match: '与参考一致', mismatch: '建议屏蔽', review: '待复核',
  failed: '检测失败', unsupported: '未收录', interrupted: '中断', cancelled: '已停止', completed: '已完成', blocked: '已屏蔽' };
const reasons = { rate_limited: '账号限流', forbidden: '权限不足', timeout: '请求超时', route_unverified: '未确认命中目标',
  admin_required: '本机尚未配置管理网关键', invalid_sample: '有效数字样本不足', repeat_unconfirmed: '复测未确认差异',
  outside_library_or_incompatible: '库外或条件不兼容', insufficient_margin_over_rival: '近似候选难区分',
  below_absolute_probability_floor: '相似度不足', gateway_unavailable: '网关暂不可用', no_targets: '暂无可检测账号',
  invalid_cron: '请填写有效的五字段 Cron 表达式，例如 0 8,12,18 * * *。',
  invalid_inspection_models: '开启自动巡检时，请选择至少一个有参考指纹的 GPT 模型，或选择全部模型。',
  run_busy: '当前有检测或账号操作正在进行，请稍后再试。', invalid_selection: '检测范围无效，请重新选择。',
  host_restarted: 'Magpie 已重启', cancelled: '手动停止' };
const format = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' });
const chosen = new Set();
const selected = new Set();
let state, savedInspection, selectedRun = '', shownRun, shown = [], runningRows = new Set();
let modelOptions = [], supported = 0, pages = 1;
let accountOptions = [], selectedAccounts = null;
let busy = false, loadingMore = false, polling = false, stopping = '';
let previewRevision = 0, stateRevision = 0, detailsRevision = 0;
let detailsError = '';

function notice(text) {
  el('notice').textContent = text;
  el('notice').hidden = !text;
}

async function send(op, params) {
  const response = await fetch('v1/page', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ModelTrace-Page': key },
    body: JSON.stringify({ op, ...params }), signal: AbortSignal.timeout(45_000) });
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
const accountSelection = () => selectedAccounts === null ? null : [...selectedAccounts].sort();
const cronInput = () => el('cron').value.trim().replace(/\s+/g, ' ');
const scope = () => ({ models: modelSelection(), accountIds: accountSelection() });

function drawAccounts() {
  const list = el('accountOptions');
  if (list.children.length !== accountOptions.length || accountOptions.some((account, index) =>
    list.children[index].dataset.id !== account.id || list.children[index].textContent !== account.label)) {
    list.replaceChildren(...accountOptions.map(account => {
      const label = document.createElement('label');
      label.className = 'account-option'; label.dataset.id = account.id;
      const check = document.createElement('input');
      check.type = 'checkbox'; check.value = account.id;
      const text = document.createElement('span'); text.textContent = account.label;
      label.append(check, text);
      return label;
    }));
  }
  let count = 0;
  for (const check of list.querySelectorAll('input')) {
    check.checked = selectedAccounts === null || selectedAccounts.has(check.value);
    check.disabled = busy;
    if (check.checked) count++;
  }
  const all = el('allAccounts');
  all.checked = selectedAccounts === null || accountOptions.length > 0 && count === accountOptions.length;
  all.indeterminate = count > 0 && count < accountOptions.length;
  all.disabled = !accountOptions.length || busy;
  el('accountSummary').textContent = `检测账号 · 已选 ${count}/${accountOptions.length}`;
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
    drawAccounts();
    el('model').disabled = false;
    supported = data.supported;
    el('estimate').textContent = `${data.accounts} 个账号 · ${data.supported}/${data.total} 个组合有参考指纹 · 首测 ${data.supported * 3} 条请求`;
    connection(true);
    drawModelPicker();
  } catch (error) {
    if (revision !== previewRevision) return;
    connection(false);
    el('estimate').textContent = '暂时无法读取可检测范围。';
    throw error;
  } finally {
    if (revision === previewRevision) updateActions();
  }
}

const chatGPT = row => row.provider === 'codex' && row.expected?.startsWith('gpt-');
const canReview = row => chatGPT(row) && shownRun?.status !== 'running' && row.status === 'review' && !row.blocked && row.expected;
const canBlock = row => chatGPT(row) && shownRun?.status !== 'running' && row.status === 'mismatch' && !row.blocked && state?.manage;

function updateActions() {
  const active = state?.active;
  const eligible = shown.filter(row => canReview(row) || canBlock(row));
  const checked = eligible.filter(row => selected.has(row.id));
  const reviews = checked.filter(canReview);
  const blocks = checked.filter(canBlock);
  const accounts = new Set(blocks.map(row => row.accountId)).size;
  const all = el('all');
  all.checked = Boolean(eligible.length && checked.length === eligible.length);
  all.indeterminate = checked.length > 0 && !all.checked;
  all.disabled = !eligible.length || busy;
  el('start').disabled = !supported || Boolean(active) || busy;
  el('cancel').disabled = !active || busy || stopping === active;
  el('cancel').textContent = active && stopping === active ? '正在停止…' : '停止检测';
  el('rerun').disabled = !reviews.length || Boolean(active) || busy || reviews.length > 500;
  el('rerun').textContent = reviews.length ? `二次校验（${reviews.length}）` : '二次校验';
  el('block').disabled = !blocks.length || busy || blocks.length > 500;
  el('block').textContent = accounts ? `屏蔽选中账号（${accounts}）` : '屏蔽选中账号';
  const dirty = savedInspection && (cronInput() !== savedInspection.cron ||
    modelSelection().join('\n') !== [...savedInspection.models].sort().join('\n') ||
    JSON.stringify(accountSelection()) !== JSON.stringify(savedInspection.accountIds === null ? null : [...savedInspection.accountIds].sort()));
  el('saveInspection').disabled = !dirty || busy;
  const count = el('selectedCount');
  const selections = [reviews.length && `已选 ${reviews.length} 项待复核`, accounts && `已选 ${accounts} 个建议屏蔽账号`,
    (reviews.length > 500 || blocks.length > 500) && '每次最多操作 500 项'].filter(Boolean);
  count.textContent = selections.join(' · ');
  count.hidden = !selections.length;
  for (const button of el('rows').querySelectorAll('.row-action button')) button.disabled = Boolean(active) || busy;
  drawAccounts();
}

function appendDetail(element, text) {
  if (!text) return;
  const detail = document.createElement('span');
  detail.className = 'sub'; detail.textContent = text;
  element.append(detail);
}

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
    if (canBlock(entry) || canReview(entry)) {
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
    const status = entry.blocked ? 'blocked' : runningRows.has(entry.id) ? 'running' : entry.status;
    const result = cell(row, '');
    const pill = document.createElement('span');
    pill.className = 'pill'; pill.dataset.status = status; pill.textContent = labels[status] ?? '—';
    result.append(pill);
    appendDetail(result, reasons[entry.reason]);
    const actions = row.insertCell();
    actions.className = 'row-action';
    if (chatGPT(entry) && shownRun?.status !== 'running' && entry.expected && !entry.blocked) {
      const action = document.createElement('button');
      action.type = 'button'; action.textContent = canReview(entry) ? '二次校验' : '复测';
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
  const status = el('status').value || undefined;
  let cursor = append ? shown.at(-1)?.id ?? 0 : 0;
  const collected = [];
  let result, loaded = 0;
  do {
    try {
      result = await send('details', { runId: id, status, after: cursor });
    } catch (error) {
      if (revision !== detailsRevision || id !== selectedRun) return;
      detailsError = error.name === 'TimeoutError' ? '读取超时，请重新选择批次重试。' : error.message;
      el('progress').textContent = '检测结果读取失败，请重新选择批次重试。';
      draw();
      throw new Error(detailsError);
    }
    if (revision !== detailsRevision || id !== selectedRun) return;
    collected.push(...result.rows);
    cursor = result.rows.at(-1)?.id;
    loaded++;
  } while (!append && loaded < pages && result.rows.length === 60);
  shownRun = result.run;
  if (detailsError && el('notice').textContent === detailsError) notice('');
  detailsError = '';
  shown = append ? [...shown, ...collected] : collected;
  runningRows = new Set(result.runningRowIds);
  if (append && collected.length) pages++;
  el('more').hidden = result.rows.length !== 60;
  if (shownRun) {
    const { counts, total, reason } = shownRun;
    const text = [labels[shownRun.status], `已处理 ${total - counts.pending}/${total}`, `建议屏蔽 ${counts.mismatch}`,
      `待复核 ${counts.review}`, `失败 ${counts.failed}`, `未收录 ${counts.unsupported}`, reasons[reason]].filter(Boolean).join(' · ');
    if (el('progress').textContent !== text) el('progress').textContent = text;
  }
  draw();
}

function selectRun(id) {
  if (id === selectedRun) return;
  selectedRun = id;
  resetResults();
}

function resetResults() {
  selected.clear(); shown = []; shownRun = null; pages = 1;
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

async function refresh() {
  const revision = ++stateRevision;
  const previous = state;
  const data = await send('state');
  if (revision !== stateRevision) return;
  state = data;
  if (stopping !== state.active) stopping = '';
  drawProgress(state.progress);
  const history = el('history');
  options(history, state.history.length ? state.history.map(run => [run.id,
    `${format.format(run.startedAt)} · ${run.origin === 'scheduled' ? '巡检' : '手动'} · ${labels[run.status]}`]) : [['', '暂无记录']]);
  const latest = state.history[0]?.id ?? '';
  if (!state.history.some(run => run.id === selectedRun) || (previous?.history[0]?.id === selectedRun && latest !== selectedRun)) {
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

async function openRun(id) {
  el('status').value = '';
  selectRun(id);
  await refresh();
}

function runScan(filter) {
  perform(async () => {
    const { runId, reused } = await send('start', filter);
    notice(reused ? '已有批次正在检测，已打开该批次。' : '');
    await openRun(runId);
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

el('allAccounts').onchange = () => {
  selectedAccounts = el('allAccounts').checked ? null : new Set();
  drawAccounts();
  safe(preview);
};
el('accountOptions').onchange = event => {
  const check = event.target;
  if (check.type !== 'checkbox') return;
  if (selectedAccounts === null) selectedAccounts = new Set(accountOptions.map(account => account.id));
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
el('cancel').onclick = () => perform(async () => {
  const runId = state.active;
  await send('cancel', { runId });
  stopping = runId;
  await refresh();
});
el('history').onchange = () => { selectRun(el('history').value); safe(() => details()); };
el('status').onchange = () => { resetResults(); safe(() => details()); };
el('more').onclick = () => safe(async () => {
  loadingMore = true; el('more').disabled = true;
  try { await details(true); }
  finally { loadingMore = false; el('more').disabled = false; }
});
el('all').onchange = () => {
  for (const row of shown) if (canReview(row) || canBlock(row)) {
    if (el('all').checked) selected.add(row.id); else selected.delete(row.id);
  }
  draw();
};
el('rerun').onclick = () => runReview(shown.filter(row => selected.has(row.id) && canReview(row)).map(row => row.id));
el('block').onclick = () => perform(async () => {
  const rowIds = shown.filter(row => selected.has(row.id) && canBlock(row)).map(row => row.id);
  const { results } = await send('apply', { runId: selectedRun, rowIds });
  rowIds.forEach(id => selected.delete(id));
  notice(`已确认屏蔽 ${results.filter(row => row.status === 'blocked').length} 个账号，${results.filter(row => ['stale', 'failed'].includes(row.status)).length} 项需核查。`);
  await preview(); await refresh(); await details();
});

safe(async () => {
  savedInspection = await send('inspection');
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
