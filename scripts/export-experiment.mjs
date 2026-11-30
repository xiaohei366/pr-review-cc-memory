import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createRuntime } from 'arsi';
import { skillPath, atomicJson } from './hub-git.mjs';
import { redact } from '../src/ingest/common.mjs';

const { values } = parseArgs({
  options: { id: { type: 'string' }, out: { type: 'string' } },
});
const id = values.id;
if (!id || !/^[-a-zA-Z0-9]+$/.test(id))
  throw Error('Expected --id <completed experiment>');
const dir = resolve('.rsi/cc-memory/runs', id);
const output = resolve(values.out ?? 'experiments/' + id);
const result = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'));
const rt = await createRuntime({ homeDirectory: false });
try {
  const { facts, artifacts } = rt.manager;
  const calls = (await facts.list('calls')).filter(
    (c) => c.experimentId === id,
  );
  const measurements = [];
  for (const m of (await facts.list('measurements'))
    .filter((m) => m.experimentId === id)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
    const items = await artifacts.readJson(m.itemsRef);
    const cohort = [];
    for (const item of items.items) {
      const record = await artifacts.readJson(item.details.artifactRef);
      const { hits, confirmed, noise, duplicates, unacted, unsupported, findingCount, changedLines, findingLimit, unmatched } = record.verdict.details;
      const { headSha, mounted, loaded, trustedGuides, citedRuleIds, workspaceCalls } = record.solve.observations;
      const toolCounts = {};
      for (const call of workspaceCalls ?? []) {
        if (call.ok && ['list_files', 'read_file', 'search_text'].includes(call.tool))
          toolCounts[call.tool] = (toolCounts[call.tool] ?? 0) + 1;
      }
      cohort.push({ pr: item.id, hits, confirmed, noise, duplicates, unacted, unsupported,
        findingCount, changedLines, findingLimit, unmatched: unmatched?.map(({file,line,summary}) => ({file:redact(file),line,summary:redact(summary)})),
        headSha, mounted, loaded, trustedGuides, citedRuleIds, successfulWorkspaceToolCalls: workspaceCalls && toolCounts });
    }
    const attribution = m.extensions?.find(e => e.schemaId === 'cc-memory.rule-attribution/v1');
    measurements.push({
      ref: m.ref,
      candidate: m.candidateRef,
      started: m.startedAt,
      finished: m.finishedAt,
      comparisonKey: m.comparisonKey,
      metrics: Object.fromEntries(
        Object.entries(m.metrics).map(([k, v]) => [k, v.value.value]),
      ),
      conditions: await artifacts.readJson(m.conditions.artifactRef),
      provenance: await artifacts.readJson(m.provenance.artifactRef),
      ruleAttribution: attribution ? (await artifacts.readJson(attribution.artifactRef)).rules : [],
      cohort,
    });
  }
  const timeline = calls
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map(
      ({
        callId,
        parentCallId,
        pluginId,
        path,
        status,
        startedAt,
        finishedAt,
      }) => ({
        callId,
        parentCallId,
        pluginId,
        path,
        status,
        startedAt,
        finishedAt,
      }),
    );
  await atomicJson(join(output, 'trace.json'), {
    ...result,
    measurements,
    timeline,
    selection: result.decisionRef ? await artifacts.readJson(result.decisionRef) : null,
  });
  const selected = await artifacts.readJson(result.artifactRef);
  if (selected.kind !== 'file-tree') throw Error('Invalid selected artifact');
  for (const f of selected.files) {
    const dest = join(output, 'selected-skill', skillPath(f.path));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, Buffer.from(f.base64, 'base64'));
  }
  console.log(
    'Exported ' +
      measurements.length +
      ' native measurements and ' +
      timeline.length +
      ' call receipts.',
  );
} finally {
  await rt.dispose();
}
