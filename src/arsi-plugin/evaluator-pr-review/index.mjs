import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentbenchContract } from 'arsi';
import { Evaluator } from 'arsi-evaluator';
import { defaultModel, defaultEffort } from '../../codex.mjs';
import { evaluationScope } from '../../evaluator-plugin/accounting.mjs';
import { readReviewInput } from '../../evaluator-plugin/review-input.mjs';
import { reviewProtocol } from '../../review-layout.mjs';
import {
  loadCases,
  readSkill,
  sha256,
} from '../../evaluator-plugin/replay.mjs';
import { recordResult } from './measurement.mjs';

const patchPath = fileURLToPath(
  new URL('../../evaluator-plugin/patch.yaml', import.meta.url),
);
const properties = Object.fromEntries(
  ['manifestPath', 'repositoryPath', 'reviewContextPath', 'systemPromptPath', 'cacheDirectory'].map(
    (k) => [k, { type: 'string', minLength: 1 }],
  ),
);
const configSchema = {
  type: 'object',
  properties,
  required: ['manifestPath', 'repositoryPath'],
  oneOf: [{required:['reviewContextPath']}, {required:['systemPromptPath']}],
  additionalProperties: false,
};
async function identity() {
  const sources = [
    './index.mjs',
    './measurement.mjs',
    '../../codex.mjs',
    '../../workspace-files.mjs',
    '../../review-layout.mjs',
    '../../evaluator-plugin/index.mjs',
    '../../evaluator-plugin/patch.yaml',
    '../../evaluator-plugin/accounting.mjs',
    '../../evaluator-plugin/replay.mjs',
    '../../evaluator-plugin/review-input.mjs',
    '../../evaluator-plugin/solver.mjs',
    '../../evaluator-plugin/benchmark.mjs',
    '../../../package.json',
  ];
  const content = await Promise.all(
    sources.map((s) => readFile(new URL(s, import.meta.url))),
  );
  return sha256(JSON.stringify(content.map(sha256)));
}

function completed(result, ids) {
  const { snapshot, runId } = result;
  if (
    result.kind !== 'local' ||
    result.exitCode !== 0 ||
    snapshot?.run.status !== 'completed'
  )
    throw Error('SDK evaluation did not complete successfully');
  const records = snapshot.records;
  if (
    records.length !== ids.length ||
    !ids.every((id) => records.some((r) => r.key.taskId === id)) ||
    records.some(
      (r) =>
        r.key.runId !== runId ||
        r.executionStatus !== 'completed' ||
        r.scoreStatus !== 'valid' ||
        r.cleanupStatus !== 'cleaned' ||
        !r.verdict,
    )
  )
    throw Error(
      'SDK did not return one valid and cleaned replay per selected PR',
    );
  return { records, runId };
}

async function executeSdk(config, ctx, ids, skillDirectory) {
  const directory = ctx.directory;
  await mkdir(directory, { recursive: true });
  const configPath = join(directory, 'replay.json'),
    networkConfigPath = join(directory, 'network.yaml');
  const sdkConfig = {
    services: {
      default: {
        model: defaultModel,
        base_url: 'http://127.0.0.1:1',
        api_key: '${CC_MEMORY_NATIVE_CLI}',
      },
    },
    benchmark: {
      name: 'pr-review-replay',
      config: {
        chargeTracked: true,
        manifestPath: config.manifestPath,
        repositoryPath: config.repositoryPath,
      },
      solver: {
        name: 'pr-review-skill',
        config: {
          chargeTracked: true,
          repositoryPath: config.repositoryPath,
          reviewContextPath: config.reviewContextPath,
          systemPromptPath: config.systemPromptPath,
          skillDirectory,
        },
      },
    },
    environment: 'local',
    scheduler: { name: 'local', concurrency: 3 },
    store: {
      name: 'local',
      config: { runIndexDirectory: join(directory, 'sdk-index') },
    },
    run: { onError: 'abort', timeoutSeconds: 1800, taskIds: ids },
    output: { directory: join(directory, 'sdk-output') },
  };
  await writeFile(configPath, JSON.stringify(sdkConfig), { mode: 0o600 });
  await writeFile(networkConfigPath, '{}\n');
  await ctx.charge('evaluationRuns', 1);
  const result = await evaluationScope.run(ctx, () =>
    new Evaluator().run({
      configPath,
      patchPath,
      networkConfigPath,
      env: { ...process.env, CC_MEMORY_NATIVE_CLI: 'native-codex-sign-in' },
      signal: ctx.signal,
    }),
  );
  return completed(result, ids);
}

async function create(config) {
  for (const [key, value] of Object.entries(config))
    if (!isAbsolute(value)) throw Error(key + ' must be absolute');
  return {
    async execute({ candidateRef, taskIds }, ctx) {
      const startedAt = new Date().toISOString();
      const cohort = await loadCases(config.manifestPath);
      if (
        taskIds.length !== 3 ||
        !cohort.cases.every((c) => taskIds.includes(c.id))
      )
        throw Error(
          'Exactly the three configured replay PRs must be evaluated',
        );
      const review = await readReviewInput(config);
      const useSkill = review.protocol === reviewProtocol;
      const conditions = {
        cohortDigest: cohort.digest,
        reviewProtocol: review.protocol,
        ...(useSkill ? {reviewContextDigest: sha256(review.raw)} : {promptDigest: sha256(review.raw)}),
        model: defaultModel,
        effort: defaultEffort,
        temperature: 'native-cli-default',
        implementationDigest: await identity(),
      };
      const comparisonKey = sha256(JSON.stringify(conditions));
      return ctx.withInstance(
        candidateRef,
        'pr-review-skill',
        async (instance) => {
          const skill = await readSkill(instance.directory);
          const key = sha256(JSON.stringify([comparisonKey, skill.digest]));
          const file =
            config.cacheDirectory && join(config.cacheDirectory, key + '.json');
          let data,
            hit = false;
          if (file) {
            try {
              const cached = JSON.parse(await readFile(file, 'utf8'));
              if (
                cached.key !== key ||
                !Array.isArray(cached.data?.records) ||
                cached.data.records.length !== 3
              )
                throw Error('Invalid cached replay result');
              data = cached.data;
              hit = true;
            } catch (error) {
              if (error.code !== 'ENOENT') throw error;
            }
          }
          if (!hit) {
            // Freeze inputs under this private call directory before the SDK initializes.
            await mkdir(ctx.directory, { recursive: true });
            const manifestPath = join(ctx.directory, 'held-out.json');
            const frozen = join(ctx.directory, useSkill ? 'review-context.json' : 'review-prompt.md');
            await writeFile(manifestPath, cohort.raw, { mode: 0o600 });
            await writeFile(frozen, review.raw, { mode: 0o600 });
            data = await executeSdk(
              { ...config, manifestPath, [useSkill ? 'reviewContextPath' : 'systemPromptPath']: frozen },
              ctx,
              taskIds,
              instance.directory,
            );
            if (file) {
              await mkdir(dirname(file), { recursive: true });
              const temp = file + '.' + randomUUID() + '.tmp';
              try {
                await writeFile(temp, JSON.stringify({ key, data }), {
                  flag: 'wx',
                  mode: 0o600,
                });
                await rename(temp, file);
              } finally {
                await rm(temp, { force: true });
              }
            }
          }
          return recordResult(
            ctx,
            candidateRef,
            startedAt,
            conditions,
            comparisonKey,
            data,
            hit,
            skill,
          );
        },
      );
    },
    async dispose() {},
  };
}

export const evaluatorDefinition = {
  id: 'evaluator.pr-review',
  contract: agentbenchContract,
  configSchema,
  create,
};
