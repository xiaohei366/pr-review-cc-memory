import { metricSelectorContract } from 'arsi';
import { validateSkill } from '../application-skill/index.mjs';

function scalar(m, name) {
  const item = m.metrics[name];
  if (item?.status !== 'available' || item.value.kind !== 'scalar' || !Number.isFinite(item.value.value))
    throw new Error('Missing scalar ' + name);
  return item.value.value;
}

export function gate(before, after, epsilon) {
  const recallLoss = after.recall < before.recall - epsilon;
  const noiseGain = after.noise > before.noise + epsilon;
  const biggerTie = after.recall === before.recall && after.noise === before.noise && after.bytes > before.bytes;
  const accepted = !recallLoss && !noiseGain && !biggerTie;
  return { accepted, recallLoss, noiseGain, biggerTie };
}

async function ruleImpact(measurement, context) {
  const ext = measurement.extensions?.find(e => e.schemaId === 'cc-memory.rule-attribution/v1');
  const candidate = await context.readCandidate(measurement.candidateRef);
  const files = validateSkill(await context.artifacts.readJson(candidate.artifactRef));
  const ids = new Set([...files.values()].flatMap(content => [...content.matchAll(/^### ([a-z0-9]+(?:-[a-z0-9]+)*)\s*$/gm)].map(m => m[1])));
  const rows = ext ? (await context.artifacts.readJson(ext.artifactRef)).rules : [];
  return new Map(rows.filter(r => ids.has(r.ruleId)).map(r => [r.ruleId, r]));
}

async function regressionFeedback(outcome, before, after, context) {
  const messages = [];
  if (outcome.biggerTie) messages.push('Both quality scores tied. Consolidate or prune redundant text to match the incumbent size.');
  if (outcome.recallLoss || outcome.noiseGain) {
    const old = await ruleImpact(before, context);
    const next = await ruleImpact(after, context);
    if (outcome.recallLoss) {
      const ids = [...old].filter(([id, row]) => row.matchedFixes > (next.get(id)?.matchedFixes ?? 0)).map(([id]) => id);
      messages.push('Recall regressed. Recheck lost coverage' + (ids.length ? ' for ' + ids.join(', ') : ' (no attributable rule ID)') + '.');
    }
    if (outcome.noiseGain) {
      const ids = [...next].filter(([id, row]) => row.excessNoise > (old.get(id)?.excessNoise ?? 0)).map(([id]) => id);
      messages.push('Noise regressed. Narrow noisy checks' + (ids.length ? ' for ' + ids.join(', ') : ' (no attributable rule ID)') + '.');
    }
  }
  messages.push('Incumbent skill size: ' + scalar(before, 'bytes') + ' bytes. Proposed size: ' + scalar(after, 'bytes') + ' bytes.');
  return messages.join(' ');
}

export const selectorDefinition = {
  id: 'selector.non-regression',
  contract: metricSelectorContract,
  configSchema: { type: 'object', additionalProperties: false, properties: { epsilon: { type: 'number', minimum: 0, maximum: 1, default: 0 } } },
  async create(config, services) {
    return {
      async execute({ incumbentMeasurementRef, candidateMeasurementRef }, context) {
        const [before, after] = await Promise.all([incumbentMeasurementRef, candidateMeasurementRef].map(ref => context.readMeasurement(ref)));
        for (const m of [before, after]) {
          if (m.experimentId !== context.experimentId || m.coverage !== 'complete' || m.status !== 'succeeded' || !m.comparisonKey)
            throw new Error('Only complete measurements from this experiment can be selected');
        }
        if (before.comparisonKey !== after.comparisonKey) throw new Error('Replay conditions changed between candidates');
        const metrics = m => Object.fromEntries(['recall', 'noise', 'bytes'].map(name => [name, scalar(m, name)]));
        const old = metrics(before), next = metrics(after);
        for (const name of Object.keys(old)) {
          if (!before.metrics[name].definitionRef || before.metrics[name].definitionRef !== after.metrics[name].definitionRef)
            throw new Error('Incomparable metric definitions for ' + name);
        }
        const epsilon = config.epsilon ?? 0;
        const result = gate(old, next, epsilon);
        const accepted = result.accepted && before.candidateRef !== after.candidateRef;
        const reason = accepted ? 'Both independent quality gates and the size tie-break passed.' :
          before.candidateRef === after.candidateRef ? 'Incumbent is unchanged.' : await regressionFeedback(result, before, after, context);
        const decisionRef = await services.artifacts.putJson({ schemaVersion: 'cc-memory.selection/v1', incumbentMeasurementRef, candidateMeasurementRef, before: old, after: next, epsilon, accepted, reason });
        return {
          accepted, reason, decisionRef, candidateFeasible: !result.recallLoss && !result.noiseGain,
          selectedCandidateRef: accepted ? after.candidateRef : before.candidateRef,
          measurementRef: accepted ? candidateMeasurementRef : incumbentMeasurementRef,
          metric: 'recall', incumbentValue: old.recall, candidateValue: next.recall, selectedValue: accepted ? next.recall : old.recall,
        };
      },
      async dispose() {},
    };
  },
};
