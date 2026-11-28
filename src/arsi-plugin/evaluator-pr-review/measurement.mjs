import { typedArtifact, validateMeasurement } from 'arsi/contracts';
import { maxFindingsLimit } from '../../evaluator-plugin/benchmark.mjs';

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
  bytes: [
    'UTF-8 bytes',
    'Total UTF-8 byte length of the skill index and references',
  ],
};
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
          !Array.isArray(d.ruleCounts) || d.ruleCounts.some(row => !Number.isSafeInteger(row.count) || row.count < 1) ||
          d.ruleCounts.reduce((sum, row) => sum + row.count, 0) !== d.findingCount)
        throw Error('Inconsistent historical match or finding counts');
      perPr.push({
        prId: record.key.taskId,
        findingCount: d.findingCount,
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
  if (perPr.length && perPr.length !== records.length)
    throw Error('Cannot mix legacy and current verdicts');
  const maxFindingsPerPr = perPr.length ? Math.max(...perPr.map(row => row.findingCount)) : null;
  return {
    scoringProtocol: perPr.length ? 'historical-match/v2' : 'historical-support/v1',
    hits,
    confirmed,
    noiseCount: noise,
    recall: hits / confirmed,
    noise: noise / records.length,
    bytes,
    rules: [...rules.values()],
    ...(perPr.length ? {
      maxFindingsPerPr,
      findingSummary: {
        limit: maxFindingsLimit,
        maxFindingsPerPr,
        overLimitPrCount: perPr.filter(row => row.findingCount > maxFindingsLimit).length,
        unmatchedCount: perPr.reduce((count, row) => count + row.unmatched.length, 0),
        perPr,
      },
    } : {}),
  };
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
  if (!summary.findingSummary) throw Error('Legacy verdicts require a fresh measurement before selection');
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
        version: id === 'noise' ? 2 : 1,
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
      await typed('cc-memory.finding-summary/v2', summary.findingSummary),
    ],
  };
  validateMeasurement(measurement);
  return { measurementRef: await ctx.recordMeasurement(measurement) };
}
