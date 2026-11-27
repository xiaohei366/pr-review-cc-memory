import { typedArtifact, validateMeasurement } from 'arsi/contracts';

const jsonSchema = { type: 'object' };
const metricInfo = {
  recall: [
    'ratio',
    'Unique confirmed fixes detected / eligible confirmed fixes',
  ],
  noise: [
    'findings/PR',
    'Matched unacted critiques, duplicate and unsupported findings per PR',
  ],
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
  for (const record of records) {
    const d = record.verdict.details;
    for (const key of ['confirmed', 'hits', 'noise'])
      if (!Number.isSafeInteger(d[key]) || d[key] < 0)
        throw Error('Malformed verdict counts');
    if (d.hits > d.confirmed) throw Error('Invalid hit count');
    hits += d.hits;
    confirmed += d.confirmed;
    noise += d.noise;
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
  return {
    hits,
    confirmed,
    noiseCount: noise,
    recall: hits / confirmed,
    noise: noise / records.length,
    bytes,
    rules: [...rules.values()],
  };
}

export async function recordResult(
  ctx,
  candidateRef,
  startedAt,
  conditions,
  comparisonKey,
  cached,
  hit,
  skill,
) {
  const { records, runId } = cached;
  const summary = aggregate(records, skill.bytes);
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
      sdkRunId: runId,
      skillDigest: skill.digest,
      cacheHit: hit,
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
    ],
  };
  validateMeasurement(measurement);
  return { measurementRef: await ctx.recordMeasurement(measurement) };
}
