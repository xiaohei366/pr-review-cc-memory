import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { metricDefinitionSchema } from 'arsi/contracts';
import { evaluatorDefinition } from '../src/arsi-plugin/evaluator-pr-review/index.mjs';
import { runCases } from '../src/arsi-plugin/evaluator-pr-review/case-cache.mjs';
import { git, sha256 } from '../src/evaluator-plugin/replay.mjs';
import { effectiveRoutes } from '../src/review-layout.mjs';

async function installOfflineCli(root, t) {
  const bin = join(root, 'bin');
  const shim =
    process.platform === 'win32'
      ? join(bin, 'node_modules/@openai/codex/bin/codex.js')
      : join(bin, 'codex');
  await mkdir(dirname(shim), { recursive: true });
  await writeFile(
    shim,
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs'); const path = require('node:path'); const assert = require('node:assert/strict');",
      "let prompt = ''; process.stdin.setEncoding('utf8').on('data', x => prompt += x).on('end', () => {",
      "const args = process.argv.slice(2); assert.ok(args.includes('shell_tool'));",
      "const cfg = args.find(x => x.startsWith('mcp_servers.workspace.args=')); const [, workspace] = JSON.parse(cfg.slice(cfg.indexOf('=')+1));",
      "assert.ok(!fs.existsSync(path.join(workspace,'.git'))); assert.ok(!fs.existsSync(path.join(workspace,'future-fix.txt')));",
      "const value = fs.readFileSync(path.join(workspace,'src/change.txt'),'utf8').trim(); assert.ok(prompt.includes('+'+value));",
      "assert.ok(!prompt.includes('hidden-label')); assert.match(prompt,/at most 3 findings/i);",
      "fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({findings:[]})); });",
    ].join('\n'),
    { mode: 0o755 },
  );
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + previous;
  t.after(() => {
    process.env.PATH = previous;
  });
}

test('Evaluator SDK runs only missing PRs across rolling cohorts and a promoted incumbent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cc-memory-rolling-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  await installOfflineCli(root, t);
  const repo = join(root, 'repo'),
    skill = join(root, 'skill');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(join(skill, 'references'), { recursive: true });
  await git(repo, ['init', '--template=']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  const commit = async (msg) => {
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-qm', msg]);
    return (await git(repo, ['rev-parse', 'HEAD'])).trim();
  };
  await writeFile(join(repo, 'README.md'), 'Fixture\n');
  let baseSha = await commit('base');
  const cases = [];
  for (const id of ['1', '2', '3', '4']) {
    await writeFile(join(repo, 'src/change.txt'), 'pre-fix-' + id + '\n');
    const headSha = await commit('review ' + id);
    cases.push({
      id,
      baseSha,
      headSha,
      labels: [
        {
          id: 'hidden-label',
          path: 'src/change.txt',
          kind: 'confirmed_fix',
          description: 'Review this regression',
        },
      ],
    });
    baseSha = headSha;
  }
  await writeFile(join(repo, 'future-fix.txt'), 'post-review truth');
  await commit('later correction');
  const entry =
    'Core review protocol\n\n## Team review knowledge\n- `src/` [Topic](references/topic.md)\n';
  await writeFile(join(skill, 'SKILL.md'), entry);
  await writeFile(
    join(skill, 'references/topic.md'),
    '### example-rule\nVerify the changed behavior.\n',
  );
  const config = {
    manifestPath: join(root, 'cases.json'),
    reviewContextPath: join(root, 'context.json'),
    repositoryPath: repo,
    cacheDirectory: join(root, 'cache'),
  };
  const evaluator = await evaluatorDefinition.create(config);
  const assets = new Map();
  const artifacts = {
    putJson: async (value) => {
      const ref = sha256(JSON.stringify(value));
      assets.set(ref, value);
      return ref;
    },
  };
  async function evaluate(name, selected, routes, incumbentIndex, guide = 'Guide') {
    await writeFile(config.manifestPath, JSON.stringify({ cases: selected }));
    await writeFile(
      config.reviewContextPath,
      JSON.stringify({ version: 1, routes, documents: { 'AGENTS.md': guide }, incumbentIndex }),
    );
    const charges = { evaluationRuns: 0, modelCalls: 0 };
    let measurement;
    const directory = join(root, name);
    const ctx = {
      directory,
      signal: new AbortController().signal,
      experimentId: name,
      callId: name,
      artifacts,
      withInstance: (_ref, _kind, use) => use({ directory: skill }),
      charge: async (key, amount) => {
        charges[key] += amount;
      },
      recordMeasurement: async (record) => {
        for (const metric of Object.values(record.metrics)) {
          assert.equal(assets.get(metric.definitionRef).version, metricDefinitionSchema.properties.version.const);
        }
        measurement = record;
        return 'measurement';
      },
    };
    await evaluator.execute(
      { candidateRef: 'candidate', taskIds: selected.map((item) => item.id) },
      ctx,
    );
    const provenance = assets.get(measurement.provenance.artifactRef);
    const ids = charges.evaluationRuns
      ? JSON.parse(await readFile(join(directory, 'replay.json'), 'utf8')).run.taskIds
      : [];
    assert.equal(charges.modelCalls, ids.length); // Empty solver output incurs no judge call.
    return { ids, charges, provenance, comparisonKey: measurement.comparisonKey };
  }
  const first = await evaluate('first', cases.slice(0, 3), [], 'Core review protocol');
  assert.deepEqual(first.ids, ['1', '2', '3']);
  assert.deepEqual(
    first.provenance.cases.map(({ changedLines, findingLimit }) => [changedLines, findingLimit]),
    [[1, 3], [2, 3], [2, 3]],
  );
  assert.deepEqual(
    first.provenance.cases.map((row) => row.cacheHit),
    [false, false, false],
  );
  const rolling = await evaluate('second', cases.slice(1), [], 'Core review protocol');
  assert.deepEqual(rolling.ids, ['4']);
  assert.deepEqual(
    rolling.provenance.cases.map((row) => row.cacheHit),
    [true, true, false],
  );
  assert.notEqual(first.comparisonKey, rolling.comparisonKey);
  assert.deepEqual(
    rolling.provenance.cases.slice(0, 2),
    first.provenance.cases.slice(1).map((receipt) => ({ ...receipt, cacheHit: true })),
  );
  assert.equal(rolling.provenance.cases[2].sdkRunId, rolling.provenance.sdkRunId);
  const promoted = await evaluate('promoted', cases.slice(1), effectiveRoutes([], entry), entry);
  assert.notEqual(promoted.comparisonKey, rolling.comparisonKey);
  assert.deepEqual(promoted.charges, { evaluationRuns: 0, modelCalls: 0 });
  assert.equal(promoted.provenance.sdkRunId, null);
  assert.deepEqual(
    promoted.provenance.cases,
    rolling.provenance.cases.map((receipt) => ({ ...receipt, cacheHit: true })),
  );
  const updatedLabels = structuredClone(cases.slice(1));
  updatedLabels[1].labels[0].description = 'A different verified behavior';
  const relabelled = await evaluate(
    'label-change',
    updatedLabels,
    effectiveRoutes([], entry),
    entry,
  );
  assert.deepEqual(relabelled.ids, ['3']);
  const newGuides = await evaluate(
    'guide-change',
    updatedLabels,
    effectiveRoutes([], entry),
    entry,
    'Changed authoritative guidance',
  );
  assert.deepEqual(newGuides.ids, ['2', '3', '4']);
});

test('a retry reuses completed PRs from an otherwise failed SDK run', async (t) => {
  const cache = await mkdtemp(join(tmpdir(), 'cc-partial-replay-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const requests = ['a', 'b'].map((id) => ({
    taskId: id,
    changedLines: 2,
    findingLimit: 3,
    cacheKey: sha256(id),
    baseSha: 'base',
    headSha: 'head',
    skillDigest: 'skill',
    promptDigest: 'prompt',
    patchDigest: 'patch',
  }));
  const sdk = (runId, exitCode, ids) => ({
    kind: 'local',
    runId,
    exitCode,
    snapshot: {
      run: { status: exitCode ? 'failed' : 'completed' },
      records: ids.map((taskId) => ({
        key: { runId, taskId, attemptId: 'attempt-' + taskId },
        executionStatus: 'completed',
        scoreStatus: 'valid',
        cleanupStatus: 'cleaned',
        solve: { observations: requests.find((r) => r.taskId === taskId) },
        verdict: { score: 1, details: { changedLines: 2, findingLimit: 3 } },
      })),
    },
  });
  await assert.rejects(
    runCases(requests, cache, async () => sdk('first', 1, ['a'])),
    /missing PR/,
  );
  const retry = await runCases(requests, cache, async (ids) => {
    assert.deepEqual(ids, ['b']);
    return sdk('retry', 0, ids);
  });
  assert.deepEqual(
    retry.receipts.map(({ cacheHit, sdkRunId }) => [cacheHit, sdkRunId]),
    [
      [true, 'first'],
      [false, 'retry'],
    ],
  );
  const file = join(cache, 'cases-v1', requests[0].cacheKey + '.json');
  const original = JSON.parse(await readFile(file, 'utf8'));
  for (const change of [
    (record) => { record.solve.observations.headSha = 'wrong review snapshot'; },
    (record) => { record.verdict.details.findingLimit = 6; },
    (record) => { record.solve.observations.changedLines = 1; },
  ]) {
    const wrong = structuredClone(original);
    change(wrong.record);
    wrong.recordDigest = sha256(JSON.stringify(wrong.record));
    await writeFile(file, JSON.stringify(wrong));
    await assert.rejects(
      runCases(requests, cache, () => assert.fail('Unexpected SDK invocation')),
      /Invalid replay cache entry for PR a/,
    );
  }
});
