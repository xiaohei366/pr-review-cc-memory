import { metricSelectorContract } from 'arsi';
import { validateSkill } from '../application-skill/index.mjs';
import { findingSummarySchemaId, validateFindingSummary } from '../evaluator-pr-review/measurement.mjs';

function scalar(m, name) {
  const item = m.metrics[name];
  if (item?.status !== 'available' || item.value.kind !== 'scalar' || !Number.isFinite(item.value.value))
    throw new Error('Missing scalar ' + name);
  return item.value.value;
}

export function gate(before, after, epsilon) {
  if (!Number.isSafeInteger(after.overLimitPrCount) || after.overLimitPrCount < 0)
    throw Error('Missing or invalid overLimitPrCount');
  const recallLoss = after.recall < before.recall - epsilon;
  const noiseGain = after.noise > before.noise + epsilon;
  const overLimit = after.overLimitPrCount > 0;
  return { accepted: !recallLoss && !noiseGain && !overLimit, recallLoss, noiseGain, overLimit };
}

async function ruleImpact(measurement, context) {
  const ext = measurement.extensions?.find(e => e.schemaId === 'cc-memory.rule-attribution/v1');
  const candidate = await context.readCandidate(measurement.candidateRef);
  const files = validateSkill(await context.artifacts.readJson(candidate.artifactRef));
  const ids = new Set([...files.values()].flatMap(content => [...content.matchAll(/^### ([a-z0-9]+(?:-[a-z0-9]+)*)\s*$/gm)].map(m => m[1])));
  const rows = ext ? (await context.artifacts.readJson(ext.artifactRef)).rules : [];
  return new Map(rows.filter(r => ids.has(r.ruleId)).map(r => [r.ruleId, r]));
}

async function validatedSummary(measurement, context) {
  const extension = measurement.extensions?.find(item => item.schemaId === findingSummarySchemaId);
  if (!extension) throw Error('A fresh measurement with per-PR changed-line finding limits is required');
  const summary = validateFindingSummary(await context.artifacts.readJson(extension.artifactRef));
  if (summary.overLimitPrCount !== scalar(measurement, 'overLimitPrCount') ||
      summary.maxFindingsPerPr !== scalar(measurement, 'maxFindingsPerPr'))
    throw Error('Inconsistent per-PR finding limit metrics');
  return summary;
}

async function regressionFeedback(outcome, before, after, summary, context) {
  const messages = [];
  if (outcome.overLimit) {
    const breached = summary.perPr.filter(row => row.findingCount > row.findingLimit);
    const counts = new Map();
    for (const row of breached) {
      for (const {ruleId, count} of row.ruleCounts) {
        const id = ruleId || '(general review)';
        counts.set(id, (counts.get(id) ?? 0) + count);
      }
    }
    const attribution = [...counts].sort(([a], [b]) => a.localeCompare(b))
      .map(([id, count]) => id + ' (' + count + ')').join(', ');
    messages.push('Over-limit replay PRs: ' + breached.length +
      '. Findings/limit for each replay: ' + summary.perPr.map(row => row.findingCount + '/' + row.findingLimit).join(', ') +
      '. Findings attributed across over-limit PRs: ' + attribution +
      '. Narrow overlapping checks and prioritize the highest-impact distinct findings.');
  }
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
        const [incumbentSummary, candidateSummary] = await Promise.all([before, after].map(m => validatedSummary(m, context)));
        const changedLines = new Map(incumbentSummary.perPr.map(row => [row.prId, row.changedLines]));
        if (candidateSummary.perPr.some(row => changedLines.get(row.prId) !== row.changedLines))
          throw Error('Replay PRs or changed-line counts differ between candidates');
        const metrics = m => {
          const result = { recall: scalar(m, 'recall'), noise: scalar(m, 'noise'),
            maxFindingsPerPr: scalar(m, 'maxFindingsPerPr'), overLimitPrCount: scalar(m, 'overLimitPrCount') };
          const bytes = m.metrics.bytes;
          if (bytes?.status === 'available' && bytes.value.kind === 'scalar' && Number.isFinite(bytes.value.value))
            result.bytes = bytes.value.value;
          return result;
        };
        const old = metrics(before), next = metrics(after);
        for (const name of ['recall', 'noise', 'maxFindingsPerPr', 'overLimitPrCount']) {
          if (!before.metrics[name].definitionRef || before.metrics[name].definitionRef !== after.metrics[name].definitionRef)
            throw new Error('Incomparable metric definitions for ' + name);
        }
        const epsilon = config.epsilon ?? 0;
        const result = gate(old, next, epsilon);
        const accepted = result.accepted && before.candidateRef !== after.candidateRef;
        const reason = accepted ? 'Recall and noise passed their independent gates and every PR stayed within the finding limit.' :
          result.accepted ? 'Incumbent is unchanged.' : await regressionFeedback(result, before, after, candidateSummary, context);
        const decisionRef = await services.artifacts.putJson({ schemaVersion: 'cc-memory.selection/v1', incumbentMeasurementRef, candidateMeasurementRef, before: old, after: next, epsilon, accepted, reason });
        return {
          accepted, reason, decisionRef, candidateFeasible: result.accepted,
          selectedCandidateRef: accepted ? after.candidateRef : before.candidateRef,
          measurementRef: accepted ? candidateMeasurementRef : incumbentMeasurementRef,
          metric: 'recall', incumbentValue: old.recall, candidateValue: next.recall, selectedValue: accepted ? next.recall : old.recall,
        };
      },
      async dispose() {},
    };
  },
};
