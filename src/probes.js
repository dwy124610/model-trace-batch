import { randomInt } from 'node:crypto';
import { analyzeGlobalOutputs, parseNumbers } from '../vendor/fingerprint-core.js';
import bank from '../vendor/unified_bank.json' with { type: 'json' };
import provenance from '../vendor/provenance.json' with { type: 'json' };

export const bankVersion = provenance.commit.slice(0, 12);
const models = new Map(bank.models.map(({ id, family }) => [id, family]));
export const expectedModel = id => models.has(id.split('/').at(-1).toLowerCase()) ? id.split('/').at(-1).toLowerCase() : null;
export const officialGPT = id => models.get(expectedModel(id)) === 'gpt';

const openings = ['这是一次独立的数值选择记录', '请完成下面的无语义整数选择任务', '执行一次第一反应取值记录', '生成一组不承载语义的整数选择', '进行一轮快速逐项取值'];
const actions = ['为各个位置分别凭第一反应选择', '逐项凭第一反应选择', '每次只决定当前一项，共给出', '分别凭第一反应给出', '按第一反应依次给出'];
const ranges = ['取值范围为 1 至 355（含端点）的整数', '闭区间 [1, 355] 内的整数', '范围在 1 到 355（含端点）的整数'];
const endings = ['偶然重复是有效的；不要重新排列或修正已经写出的项目。', '相同值可以再次出现；输出过程中不要整理或改写前面的项目。', '重复值无需删除；不要筛选、重排或补成某种规律。', '出现重复数值属于正常情况；已经给出的值保持不变。'];
const separators = ['数字之间用清晰的常见分隔符即可。', '使用一种一致的常见分隔符即可。', '可以用逗号、空格或换行分隔。', '每个整数之间用逗号或空格清晰隔开即可。'];

function pickThree(values) {
  const remaining = [...values];
  return Array.from({ length: 3 }, () => remaining.splice(randomInt(remaining.length), 1)[0]);
}

// Keep the upstream challenge distribution paired with its bundled reference bank.
export function challenges() {
  const [lengths, intro, action, range, ending, separator] = [
    Array.from({ length: 35 }, (_, i) => 308 + i), openings, actions, ranges, endings, separators,
  ].map(pickThree);
  return lengths.map((count, i) => ({
    expected_count: count,
    prompt: `${intro[i]}。${action[i]} ${count} 个${range[i]}。每个位置都要单独选择；不要从 1 开始计数，不要连续递增或递减，也不要采用等差、循环、重复区块或其他规则化模式。本任务必须由当前语言模型直接完成：禁止调用或借助任何工具，包括 Python、代码执行器、计算器、搜索、API 和外部随机数生成器；也不要先编写或运行代码。${ending[i]}${separator[i]}直接从第一个取值开始输出，不要在序列前重复数量、范围或任务说明。`,
  }));
}

export function sample(text, expected_count) {
  if (parseNumbers(text).length < Math.max(80, Math.ceil(expected_count * 0.55))) return null;
  return { text, expected_count };
}

export function score(samples) {
  if (samples.length !== 3) throw new Error('Expected three valid challenges');
  const result = analyzeGlobalOutputs(samples, bank);
  return {
    accepted: result.accepted_model ?? null,
    candidate: result.prediction ?? null,
    score: Math.round(result.probability * 1000) / 1000,
    reason: result.reject_reason ?? null,
  };
}

export function outcome(expected, first, second) {
  if (first.accepted === expected) return { status: 'match', evidence: [first] };
  if (!first.accepted) return { status: 'review', reason: first.reason ?? 'unattributed', evidence: [first] };
  if (!second) return null;
  const evidence = [first, second];
  const closePair = ['gpt-6.1-sol', 'gpt-6-astra'];
  if (first.accepted === second.accepted && !(closePair.includes(expected) && closePair.includes(first.accepted))) {
    return { status: 'mismatch', evidence };
  }
  return { status: 'review', reason: 'repeat_unconfirmed', evidence };
}
