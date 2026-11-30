import { typedArtifact, validateMeasurement } from 'arsi/contracts';
import { findingLimit, scoringProtocol } from '../../evaluator-plugin/benchmark.mjs';

export const findingSummarySchemaId = 'cc-memory.finding-summary/v3';
const fixedLimitProtocol = 'historical-label-match/v2';
const historicalFindingLimit = 6;

const jsonSchema = { type: 'object' };
const metricInfo = {
  recall: [
    'ratio',
    'Unique confirmed fixes detected / eligible confirmed fixes',
  ],
  noise: [
    'findings/PR',
    'Matched unacted critiques plus duplicate matches to a historical label per PR',
  ],
  maxFindingsPerPr: ['findings', 'Maximum number of findings returned on any one replay PR'],
  overLimitPrCount: ['PRs', 'Number of replay PRs whose finding count exceeds their changed-line limit'],
  bytes: [
    'UTF-8 bytes',
    'Total UTF-8 byte length of the skill index and references',
  ],
};

const nonnegativeInteger = n => Number.isSafeInteger(n) && n >= 0;

function validRuleCounts(rows, findingCount) {
  return Array.isArray(rows) && rows.every(row => row && typeof row.ruleId === 'string' &&
    (row.ruleId === '' || /^[a-z][a-z0-9-]*$/.test(row.ruleId)) &&
    Number.isSafeInteger(row.count) && row.count > 0) &&
    rows.reduce((sum, row) => sum + row.count, 0) === findingCount;
}

export function validateFindingSummary(summary) {
  const rows = summary?.perPr;
  if (!Array.isArray(rows) || rows.length !== 3 ||
      rows.some(row => !row || typeof row.prId !== 'string' || !row.prId ||
        !nonnegativeInteger(row.findingCount) || !nonnegativeInteger(row.changedLines) ||
        row.findingLimit !== findingLimit(row.changedLines) || !Array.isArray(row.unmatched) ||
        !validRuleCounts(row.ruleCounts, row.findingCount)) ||
      new Set(rows.map(row => row.prId)).size !== rows.length ||
      Math.max(...rows.map(row => row.findingCount)) !== summary.maxFindingsPerPr ||
      rows.filter(row => row.findingCount > row.findingLimit).length !== summary.overLimitPrCount ||
      rows.reduce((sum, row) => sum + row.unmatched.length, 0) !== summary.unmatchedCount)
    throw Error('Inconsistent per-PR finding limit summary');
  return summary;
}
export function aggregate(records, bytes) {
  let hits = 0,
    confirmed = 0,
    noise = 0;
  const rules = new Map();
  const perPr = [];
  for (const record of records) {
    const d = record.verdict.details;
    for (const key of ['confirmed', 'hits', 'noise'])
      if (!Number.isSafeInteger(d[key]) || d[key] < 0)
        throw Error('Malformed verdict counts');
    if (d.hits > d.confirmed) throw Error('Invalid hit count');
    hits += d.hits;
    confirmed += d.confirmed;
    noise += d.noise;
    if (Object.hasOwn(d, 'findingCount')) {
      const findings = JSON.parse(record.solve.finalText).findings;
      if (!Array.isArray(findings) || findings.length !== d.findingCount ||
          ![d.unacted, d.duplicates].every(n => Number.isSafeInteger(n) && n >= 0) ||
          !Array.isArray(d.unmatched) || d.noise !== d.unacted + d.duplicates ||
          d.findingCount !== d.hits + d.noise + d.unmatched.length ||
          !validRuleCounts(d.ruleCounts, d.findingCount))
        throw Error('Inconsistent historical match or finding counts');
      const hasLimit = Object.hasOwn(d, 'findingLimit') || Object.hasOwn(d, 'changedLines');
      if (hasLimit && (!nonnegativeInteger(d.changedLines) || d.findingLimit !== findingLimit(d.changedLines)))
        throw Error('Invalid changed-line finding limit in replay verdict');
      perPr.push({
        prId: record.key.taskId,
        findingCount: d.findingCount,
        ...(hasLimit ? { changedLines: d.changedLines, findingLimit: d.findingLimit } : {}),
        ruleCounts: d.ruleCounts,
        unmatched: d.unmatched,
      });
    } else if (!Object.hasOwn(d, 'unsupported')) {
      throw Error('Missing finding count in replay verdict');
    }
    for (const r of d.rules) {
      const row = rules.get(r.ruleId) ?? {
        ruleId: r.ruleId,
        matchedFixes: 0,
        excessNoise: 0,
      };
      row.matchedFixes += r.matchedFixes;
      row.excessNoise += r.excessNoise;
      rules.set(r.ruleId, row);
    }
  }
  if (!confirmed || records.length !== 3)
    throw Error('Incomplete regression cohort');
  const sizeAware = perPr.filter(row => Object.hasOwn(row, 'findingLimit')).length;
  if ((perPr.length && perPr.length !== records.length) || (sizeAware && sizeAware !== perPr.length))
    throw Error('Cannot mix legacy and current verdicts');
  const result = {
    scoringProtocol: 'historical-support/v1',
    hits,
    confirmed,
    noiseCount: noise,
    recall: hits / confirmed,
    noise: noise / records.length,
    bytes,
    rules: [...rules.values()],
  };
  if (!perPr.length) return result;
  const maxFindingsPerPr = Math.max(...perPr.map(row => row.findingCount));
  const overLimitPrCount = perPr.filter(row => row.findingCount > (row.findingLimit ?? historicalFindingLimit)).length;
  const findingSummary = {
    maxFindingsPerPr,
    overLimitPrCount,
    unmatchedCount: perPr.reduce((count, row) => count + row.unmatched.length, 0),
    perPr,
  };
  if (!sizeAware) return { ...result, scoringProtocol: fixedLimitProtocol, maxFindingsPerPr,
    findingSummary: { limit: historicalFindingLimit, ...findingSummary } };
  return { ...result, scoringProtocol, maxFindingsPerPr, overLimitPrCount, findingSummary: validateFindingSummary(findingSummary) };
}

export async function recordResult(
  ctx,
  candidateRef,
  startedAt,
  conditions,
  comparisonKey,
  evaluation,
  skill,
) {
  const { records, executedRunId, receipts } = evaluation;
  const summary = aggregate(records, skill.bytes);
  if (summary.scoringProtocol !== scoringProtocol) throw Error('Legacy verdicts require a fresh measurement before selection');
  const put = (x) => ctx.artifacts.putJson(x);
  const typed = async (id, x) => typedArtifact(id, jsonSchema, await put(x));
  const totalsRef = await put(summary);
  const metrics = {};
  for (const [id, [unit, description]] of Object.entries(metricInfo)) {
    metrics[id] = {
      definitionRef: await put({
        id,
        description,
        unit,
        valueKind: 'scalar',
        version: 1,
        aggregation: 'three-PR cohort',
        mapping: description,
      }),
      status: 'available',
      value: { kind: 'scalar', value: summary[id] },
      source: { artifactRef: totalsRef, pointer: '/' + id },
    };
  }
  const entries = [],
    items = [];
  for (const record of records) {
    const itemId = record.key.taskId,
      attemptId = record.key.attemptId;
    const details = await typed('cc-memory.replay-case/v1', record);
    const entry = {
      id: 'replay-' + itemId,
      kind: 'native-replay',
      artifactRef: details.artifactRef,
      mediaType: 'application/json',
      sizeBytes: null,
      itemId,
      attemptId,
      access: 'private',
      integrity: 'complete',
    };
    entries.push(entry);
    items.push({
      id: itemId,
      subject: { kind: 'github-pr', id: itemId, parameters: null },
      status: 'succeeded',
      coverage: 'complete',
      comparisonKey,
      metrics: {},
      evaluation: null,
      details,
      evidenceIndexRef: await put({
        schemaVersion: 'rsi.measurement-evidence/v1',
        entries: [entry],
      }),
    });
  }
  const measurement = {
    schemaVersion: 'rsi.measurement/v1',
    ref: 'pending',
    experimentId: ctx.experimentId,
    callId: ctx.callId,
    candidateRef,
    evaluator: {
      pluginId: 'evaluator.pr-review',
      implementationDigest: conditions.implementationDigest,
    },
    startedAt,
    finishedAt: new Date().toISOString(),
    status: 'succeeded',
    coverage: 'complete',
    comparisonKey,
    metrics,
    conditions: await typed('cc-memory.replay-conditions/v1', conditions),
    provenance: await typed('cc-memory.replay-provenance/v1', {
      sdkRunId: executedRunId,
      skillDigest: skill.digest,
      cacheHit: receipts.every(receipt => receipt.cacheHit),
      cases: receipts,
      caseCount: records.length,
    }),
    itemsRef: await put({ schemaVersion: 'rsi.measurement-items/v1', items }),
    evidenceIndexRef: await put({
      schemaVersion: 'rsi.measurement-evidence/v1',
      entries,
    }),
    profile: await typed('cc-memory.replay-profile/v1', {
      kind: 'historical-review',
      sdk: 'arsi-evaluator',
    }),
    diagnosticsRef: null,
    extensions: [
      await typed('cc-memory.rule-attribution/v1', { rules: summary.rules }),
      await typed(findingSummarySchemaId, summary.findingSummary),
    ],
  };
  validateMeasurement(measurement);
  return { measurementRef: await ctx.recordMeasurement(measurement) };
}
