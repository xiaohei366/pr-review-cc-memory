import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { createRuntime } from 'arsi';
import { parse } from 'yaml';
import { withExperimentEnv } from './experiment-env.mjs';
import { effectiveRoutes, reviewProtocol } from '../src/review-layout.mjs';

const script = fileURLToPath(import.meta.url);
const project = dirname(dirname(script));
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const save = (path, value) =>
  writeFile(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const { values } = parseArgs({
  options: {
    run: { type: 'string' },
    replacement: { type: 'string' },
    pr: { type: 'string' },
    replace: { type: 'string' },
    output: { type: 'string' },
    help: { type: 'boolean' },
  },
});
if (values.help || !values.run || !values.replacement || !values.pr) {
  console.log(
    'node scripts/verify-replay-cache.mjs --run <completed-run-directory> --replacement <real-case-or-manifest.json> --pr <new-PR> [--replace <old-PR>] [--output <new-directory>]',
  );
  process.exit(values.help ? 0 : 2);
}
const run = resolve(values.run),
  plan = await json(join(run, 'source.json'));
if (plan.reviewProtocol !== reviewProtocol || !plan.solver?.model || !plan.solver?.effort)
  throw Error('Expected a completed run using the target review skill');

if (process.env.CC_MEMORY_CACHE_PROBE !== 'worker') {
  const output = values.output ? resolve(values.output) : await mkdtemp(join(run, 'cache-proof-'));
  if (values.output) await mkdir(output); // Each invocation has independent evidence.
  console.log('Cache proof directory ' + output);
  const args = process.argv.slice(2);
  if (!values.output) args.push('--output', output);
  await withExperimentEnv(output, (env) =>
    execFileSync(process.execPath, [script, ...args], {
      env: {
        ...env,
        CC_MEMORY_CACHE_PROBE: 'worker',
        CC_MEMORY_MODEL: plan.solver.model,
        CC_MEMORY_EFFORT: plan.solver.effort,
      },
      stdio: 'inherit',
      windowsHide: true,
    }),
  );
} else {
  await verify(resolve(values.output));
}

async function verify(output) {
  // Load the evaluator only after the worker has the run's model and effort.
  const { evaluatorDefinition } = await import('../src/arsi-plugin/evaluator-pr-review/index.mjs');
  const { readSkill, sha256, validateReplayCases } = await import(
    '../src/evaluator-plugin/replay.mjs'
  );
  const runtime = await createRuntime({ rootDirectory: project, homeDirectory: false });
  const sink = await createRuntime({ rootDirectory: output, homeDirectory: false });
  try {
    const { manager } = runtime;
    const result = await json(join(run, 'result.json'));
    const experiment = await manager.get(result.experimentId);
    assert.equal(experiment.status, 'succeeded');
    const candidateRef = experiment.output.candidateRef;
    const candidate = await manager.facts.read('candidates', candidateRef);
    assert.equal(result.artifactRef, candidate.artifactRef);
    const measurement = await manager.facts.read('measurements', experiment.output.measurementRef);
    assert.equal(measurement.candidateRef, candidateRef);
    const provenance = await manager.artifacts.readJson(measurement.provenance.artifactRef);
    const conditions = await manager.artifacts.readJson(measurement.conditions.artifactRef);
    const recipe = parse(await readFile(join(run, 'recipe.yaml'), 'utf8'));
    const config = recipe.bindings.evaluator.config;
    const contextRaw = await readFile(join(run, 'review-context.json'));
    const cohortRaw = await readFile(join(run, 'replay.json'));
    assert.equal(sha256(cohortRaw), conditions.cohortDigest);
    assert.equal(sha256(contextRaw), conditions.reviewContextDigest);
    assert.equal(conditions.model, plan.solver.model);
    assert.equal(conditions.effort, plan.solver.effort);
    const context = JSON.parse(contextRaw),
      { cases } = JSON.parse(cohortRaw);
    if (!Array.isArray(provenance.cases))
      throw Error('Selected run predates per-PR cache receipts');
    const originals = new Map(provenance.cases.map((r) => [r.taskId, r]));
    assert.deepEqual([...originals.keys()].sort(), cases.map((c) => c.id).sort());
    const other = await json(resolve(values.replacement));
    const next = (other.cases ?? [other]).find((c) => c.id === values.pr);
    if (!next || cases.some((c) => c.id === next.id || c.headSha === next.headSha))
      throw Error('Expected one distinct additional historical PR');
    const replace = values.replace ?? cases[0].id;
    if (!cases.some((c) => c.id === replace))
      throw Error('Replacement PR is absent from original cohort');
    const rolling = cases.map((c) => (c.id === replace ? next : c));
    validateReplayCases(rolling);
    const cacheDirectory = join(output, 'cache'),
      entries = join(cacheDirectory, 'cases-v1');
    await mkdir(entries, { recursive: true });
    for (const { cacheKey: key } of originals.values()) {
      if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid recorded cache key');
      await copyFile(
        join(config.cacheDirectory, 'cases-v1', key + '.json'),
        join(entries, key + '.json'),
      );
    }
    const workspace = await manager.workspaces.create(candidate.artifactRef);
    try {
      const skill = await readSkill(workspace.directory);
      assert.equal(skill.digest, provenance.skillDigest);
      const entry = skill.docs.get('SKILL.md');
      const reviewContextPath = join(output, 'review-context.json');
      await save(reviewContextPath, {
        ...context,
        routes: effectiveRoutes(context.routes, entry),
        incumbentIndex: entry,
      });
      const proof = {
        experimentId: experiment.id,
        selectedMeasurement: measurement.ref,
        candidateRef,
        artifactRef: candidate.artifactRef,
        skillDigest: skill.digest,
        model: conditions.model,
        effort: conditions.effort,
      };
      for (const [stage, cohort, expectedMisses] of [
        ['incumbent', cases, []],
        ['rolling', rolling, [next.id]],
      ]) {
        const directory = join(output, stage),
          manifestPath = join(directory, 'cohort.json');
        await mkdir(directory);
        await save(manifestPath, { cases: cohort });
        const evaluator = await evaluatorDefinition.create({
          ...config,
          cacheDirectory,
          reviewContextPath,
          manifestPath,
        });
        const usage = { modelCalls: 0, evaluationRuns: 0 };
        let measured;
        try {
          await evaluator.execute(
            { candidateRef, taskIds: cohort.map((c) => c.id) },
            {
              directory,
              signal: AbortSignal.timeout(1800000),
              experimentId: 'cache-proof-' + stage,
              callId: stage,
              artifacts: sink.manager.artifacts,
              withInstance: async (ref, kind, use) => {
                assert.equal(ref, candidateRef);
                assert.equal(kind, 'pr-review-skill');
                return use({
                  kind,
                  directory: workspace.directory,
                  artifactDigest: candidate.artifactRef,
                });
              },
              charge: async (unit, count) => {
                usage[unit] += count;
                const maximum =
                  unit === 'modelCalls' ? 2 * expectedMisses.length : expectedMisses.length;
                if (usage[unit] > maximum) throw Error('Unexpected ' + unit + ' for ' + stage);
              },
              recordMeasurement: async (value) => {
                measured = value;
                const ref = await sink.manager.artifacts.putJson(value);
                await save(join(directory, 'measurement.json'), value);
                return ref;
              },
            },
          );
        } finally {
          await evaluator.dispose();
        }
        const receipt = await sink.manager.artifacts.readJson(measured.provenance.artifactRef);
        const executed = usage.evaluationRuns
          ? (await json(join(directory, 'replay.json'))).run.taskIds
          : [];
        assert.deepEqual(executed, expectedMisses);
        assert.deepEqual(
          receipt.cases.filter((r) => !r.cacheHit).map((r) => r.taskId),
          expectedMisses,
        );
        for (const row of receipt.cases.filter((r) => r.cacheHit)) {
          const original = originals.get(row.taskId);
          for (const key of ['cacheKey', 'sdkRunId', 'attemptId'])
            assert.equal(row[key], original[key]);
        }
        if (expectedMisses.length) {
          assert.ok(usage.modelCalls >= 1);
          assert.equal(receipt.cases.find((row) => !row.cacheHit).sdkRunId, receipt.sdkRunId);
        }
        proof[stage] = {
          comparisonKey: measured.comparisonKey,
          usage,
          executed,
          receipts: receipt.cases,
        };
        await save(join(directory, 'receipt.json'), proof[stage]);
      }
      await save(join(output, 'proof.json'), proof);
      console.log(
        JSON.stringify({
          file: join(output, 'proof.json'),
          incumbent: proof.incumbent.usage,
          rolling: proof.rolling.usage,
        }),
      );
    } finally {
      await manager.workspaces.release(workspace.ref);
    }
  } finally {
    await Promise.all([runtime.dispose(), sink.dispose()]);
  }
}
