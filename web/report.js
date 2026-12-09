const changeLabels = {
  restored: '已恢复', newLuna: '新增 Luna 降智', continuing: '持续 Luna 降智', modelRestored: '部分模型恢复', incomparable: '无法对比',
};
const comparisonLabels = {
  unfinished: '本轮未完成', no_targets: '本轮没有可检测的账号', no_baseline: '暂无可对比的历史巡检',
  bank_changed: '指纹库版本已变化', new_scope: '本轮新纳入', removed_scope: '本轮未覆盖',
  model_changed: '参考模型不可比', inconclusive: '检测结果待确认',
};

export function reportView(el, send, format, describeReason, appendDetail) {
  let key = '';
  let runId = '';
  let nextAfter = null;
  let loading = false;
  let failedAfter = 0;
  let revision = 0;

  async function read(after = 0) {
    if (!runId || loading) return;
    const current = ++revision;
    const more = el('reportMore');
    const retry = el('reportRetry');
    loading = true;
    more.disabled = true;
    retry.hidden = true;
    if (!after) el('reportStatus').textContent = '正在读取巡检报告…';
    try {
      const { report, changes, nextAfter: cursor } = await send('inspectionReport', { runId, after });
      if (current !== revision) return;
      if (!report) { el('reportStatus').textContent = '该巡检报告已过保留期或不存在。'; return; }
      const labels = Object.fromEntries(report.results.map(item => [item.status, item.label]));
      const verdict = value => value ? [labels[value.status] ?? value.status,
        describeReason(value.reason) || (value.status === 'luna' ? '两轮指纹命中 Luna' : '')].filter(Boolean).join(' · ') : '未覆盖';
      const baseline = report.baseline && `对比 ${format.format(report.baseline.startedAt)}`;
      el('reportStatus').textContent = [format.format(report.startedAt), `${report.accounts} 个账号 · ${report.total} 项检测`, baseline,
        comparisonLabels[report.comparison], report.comparison === 'unfinished' && describeReason(report.reason)].filter(Boolean).join(' · ');
      if (!after) {
        const currentLuna = report.results.find(item => item.status === 'luna').count;
        el('reportCounts').textContent = [report.comparison === 'compared' && ['restored', 'newLuna', 'continuing']
          .map(kind => `${changeLabels[kind]} ${report.counts[kind]} 个`).join(' · '), `本轮 Luna 降智 ${currentLuna} 项`].filter(Boolean).join(' · ');
      }
      for (const change of changes) {
        const item = document.createElement('li');
        const title = document.createElement('strong');
        title.textContent = [changeLabels[change.kind], change.label, change.model].filter(Boolean).join(' · ');
        item.append(title);
        const before = change.from && `上次 ${verdict(change.from)}`;
        appendDetail(item, [before, `本次 ${verdict(change.to)}`, comparisonLabels[change.reason]].filter(Boolean).join(' ｜ '));
        el('reportChanges').append(item);
      }
      el('reportDetails').hidden = !el('reportChanges').childElementCount;
      nextAfter = cursor;
      more.hidden = cursor === null;
    } catch (error) {
      if (current !== revision) return;
      failedAfter = after;
      el('reportStatus').textContent = `巡检报告读取失败。${error.message}`;
      retry.hidden = false;
    } finally {
      if (current === revision) { loading = false; more.disabled = false; }
    }
  }

  el('reportRetry').onclick = () => void read(failedAfter);
  el('reportMore').onclick = () => { if (nextAfter !== null) void read(nextAfter); };

  return run => {
    const visible = run?.origin === 'scheduled';
    const next = visible ? `${run.id}:${run.status}` : '';
    if (key === next) return;
    key = next;
    revision++;
    loading = false;
    runId = '';
    nextAfter = null;
    el('inspectionReport').hidden = !visible;
    el('reportStatus').textContent = visible ? '巡检结束后生成报告。' : '';
    el('reportCounts').textContent = '';
    el('reportDetails').hidden = true;
    el('reportDetails').open = false;
    el('reportChanges').replaceChildren();
    el('reportMore').hidden = el('reportRetry').hidden = true;
    if (visible && run.status !== 'running') { runId = run.id; void read(); }
  };
}
