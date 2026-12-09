const labels = {
  all: '全部结果', luna: 'Luna 降智', review: '待复核', mismatch: '建议屏蔽', failed: '检测失败',
  unsupported: '未收录', match: '与参考一致', non_luna: '已验证非 Luna', recheck_unavailable: '无法复检',
  pending: '排队中', running: '检测中', interrupted: '中断', cancelled: '已停止',
};

export const validResultStatus = status => typeof status === 'string' && Object.hasOwn(labels, status);

export function resultStatus(row, mode, running = false) {
  if (running) return 'running';
  if (row.reason === 'luna_timeout' || row.reason === 'luna_request_error' || row.reason?.startsWith('luna_http_') ||
      row.status === 'mismatch' && row.evidence?.length === 2 &&
      row.evidence.every(item => /^gpt-[\d.]+-luna$/.test(item.accepted ?? ''))) return 'luna';
  if (mode === 'disabled') {
    if (row.status === 'match' || row.status === 'mismatch') return 'non_luna';
    if (row.status === 'unsupported') return 'recheck_unavailable';
  }
  return row.status;
}

export function resultOptions(mode, counts, total) {
  const inapplicable = mode === 'disabled' ? ['match', 'mismatch', 'unsupported'] : ['non_luna', 'recheck_unavailable'];
  return Object.entries(labels).filter(([status]) => !inapplicable.includes(status)).map(([status, label]) => ({
    status, label, count: status === 'all' ? total : counts[status] ?? 0,
  }));
}
