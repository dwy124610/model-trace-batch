import { fileURLToPath } from 'node:url';
import { generateChallenges, loadDetector, parseNumbers } from '../vendor/dubias/index.js';
import bank from '../vendor/dubias/unified_bank.json' with { type: 'json' };
import provenance from '../vendor/provenance.json' with { type: 'json' };

const detector = await loadDetector({ source: fileURLToPath(new URL('../vendor/dubias/', import.meta.url)) });
export const bankVersion = 'dubias-' + provenance.commit.slice(0, 12);
const models = new Map(bank.models.map(({ id, family }) => [id, family]));
const combined = 'gpt-6-astra/6.1-sol';
const fingerprintClass = id => id === 'gpt-6.1-sol' || id === combined ? 'gpt-6-astra' : id;

export function expectedModel(ref) {
  const id = ref.split('/').at(-1).toLowerCase();
  return models.has(fingerprintClass(id)) ? id : null;
}

export const officialGPT = ref => models.get(fingerprintClass(expectedModel(ref))) === 'gpt';
export const challenges = () => generateChallenges();

export function sample(text, expected_count) {
  if (parseNumbers(text).length < Math.max(80, Math.ceil(expected_count * 0.55))) return null;
  return { text, expected_count };
}

export function score(samples) {
  const result = detector.analyze(samples, { strict: true });
  const candidate = result.prediction === 'gpt-6-astra' ? combined : result.prediction;
  const confidence = result.probability_status === 'reference_calibrated' ? result.probability : null;
  // Require a clear ranking before a second round can make a result actionable.
  const accepted = result.decision === 'scored' && confidence >= 0.95 ? candidate : null;
  const reason = accepted ? null : result.decision === 'not_model' ? 'outside_library_or_incompatible'
    : result.decision !== 'scored' ? 'invalid_sample'
    : confidence === null ? 'unattributed' : 'insufficient_margin_over_rival';
  return { accepted, candidate: confidence === null ? null : candidate, score: confidence ?? 0, reason };
}

export function outcome(expected, first, second) {
  if (!first.accepted) return { status: 'review', reason: first.reason ?? 'unattributed', evidence: [first] };
  if (fingerprintClass(first.accepted) === fingerprintClass(expected)) return { status: 'match', evidence: [first] };
  if (!second) return null;
  const evidence = [first, second];
  if (second.accepted && fingerprintClass(first.accepted) === fingerprintClass(second.accepted)) {
    return { status: 'mismatch', evidence };
  }
  return { status: 'review', reason: 'repeat_unconfirmed', evidence };
}
