import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rm, open } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse, stringify } from 'yaml';
import { createRuntime } from 'arsi';
import { noteFile } from './sync-notes.mjs';
import {
  atomicJson,
  command,
  materializeIncumbent,
  publishSkill,
  sourceState,
} from './hub-git.mjs';
import { agentBinding, withExperimentEnv } from './experiment-env.mjs';
import { advancesWatermark, latestCutoff, organizerStatus, readSelection } from './selection.mjs';
import { defaultModel, defaultEffort } from '../src/codex.mjs';
import { restoreSeedTopic, verifyRestorations } from './restore-seed-topic.mjs';
import { collectionRoles, loadRoles, reserve, saveRoles } from './pr-roles.mjs';
import { reviewBaseline } from './review-baseline.mjs';
import { nativeTopics, reviewProtocol, skillRoot } from '../src/review-layout.mjs';
import { validateReplayCases } from '../src/evaluator-plugin/replay.mjs';
import { scoringProtocol } from '../src/evaluator-plugin/benchmark.mjs';
import { findingLimitSection, findingSummary, unmatchedSection } from './finding-report.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const cli = join(project, 'node_modules/arsi/dist/src/entries/cli/main.js');
const extension = join(project, 'src/arsi-plugin');
const { values: o } = parseArgs({
  options: Object.fromEntries([
    ...[
      'repo',
      'target',
      'history',
      'pins',
      'training-pins',
      'training-before',
      'id',
      'since',
      'before',
      'state-dir',
      'team-ref',
      'repeat-of',
      'restore-seed-topic',
    ].map((k) => [k, { type: 'string' }]),
    ...['prepared', 'publish', 'resume', 'pull-team', 'require-confirmed'].map((k) => [
      k,
      { type: 'boolean' },
    ]),
  ]),
});
if (!o.repo || !o.target)
  throw Error('Supply --repo <history checkout> and --target <owner/fork>.');
const local = resolve(o.repo),
  stateDir = resolve(o['state-dir'] ?? join(project, '.rsi/cc-memory')),
  input = join(stateDir, 'input');
const digest = (x) =>
  createHash('sha256').update(JSON.stringify(x)).digest('hex');
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
async function optional(path) {
  try {
    return await json(path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return null;
  }
}
const git = (dir, ...args) => command('git', ['-C', dir, ...args]).trimEnd();
const checkpoint = join(
  stateDir,
  'watermark-' + digest(o.target).slice(0, 12) + '.json',
);
const seed = join(project, skillRoot);

async function normalizedNotes() {
  if (o['pull-team']) git(project, 'pull', '--ff-only');
  const teamSha = git(
    project,
    'rev-parse',
    '--verify',
    '--end-of-options',
    (o['team-ref'] ?? 'HEAD') + '^{commit}',
  );
  const entries = git(project, 'ls-tree', '-rz', teamSha, '--', 'inbox')
    .split('\0')
    .filter(Boolean);
  const notes = [];
  for (const entry of entries) {
    const match =
      /^100644 blob ([a-f0-9]+)\t(inbox\/\d{4}-\d{2}-\d{2}\/[\w-]+\.md)$/.exec(
        entry,
      );
    if (!match) throw Error('Unexpected file in the team notes inbox.');
    const text = command('git', ['-C', project, 'cat-file', 'blob', match[1]]);
    const [, day, filename] = match[2].split('/');
    if (!noteFile(day, filename, text))
      throw Error('Malformed normalized note ' + match[2]);
    notes.push({ id: match[2], text });
  }
  return { teamSha, notes };
}

async function main() {
  const watermark = await optional(checkpoint);
  const roles = await loadRoles(stateDir, o.target, o.history ?? o.target);
  // Preserve migrated identities before a fresh collection replaces its metadata.
  await saveRoles(stateDir, o.target, roles);
  if (!o.prepared) {
    const args = [
      '--repo',
      local,
      '--github',
      o.history ?? o.target,
      '--training-github',
      o.target,
      '--out',
      input,
      '--state-dir',
      stateDir,
    ];
    if (o['require-confirmed']) args.push('--require-confirmed');
    for (const [flag, value] of [
      ['pins', o.pins],
      ['training-pins', o['training-pins']],
      ['training-before', o['training-before']],
      ['since', o.since ?? watermark?.mergeCutoff],
      ['before', o.before],
    ])
      if (value) args.push('--' + flag, value);
    command(
      process.execPath,
      [join(project, 'scripts/collect-github.mjs'), ...args],
      { timeout: 3600000, stdio: 'inherit' },
    );
  }
  const { teamSha, notes } = await normalizedNotes(),
    githubShards = await json(join(input, 'github-shards.json'));
  const restoration = o['restore-seed-topic'] ? await restoreSeedTopic(seed, o['restore-seed-topic']) : null;
  const manual = restoration ? [{id: restoration.id, text: JSON.stringify(restoration)}] : [];
  const inputs = [...notes, ...githubShards, ...manual];
  if (
    inputs.some(
      (s) => typeof s.id !== 'string' || typeof s.text !== 'string',
    ) ||
    new Set(inputs.map((s) => s.id)).size !== inputs.length
  )
    throw Error('Invalid or duplicate learning shard');
  const consumed = new Set(watermark?.consumed ?? []);
  let shards = inputs.filter((s) => !consumed.has(digest(s)));
  let previousPlan;
  if (o['repeat-of']) {
    const previous = o['repeat-of'];
    if (!o.prepared || !o.id || previous === o.id || !/^[\w-]+$/.test(previous))
      throw Error('A controlled repeat requires --prepared, an earlier run and a new --id.');
    const prior = join(stateDir, 'runs', previous);
    const result = await json(join(prior, 'result.json'));
    if (result.accepted || result.target !== o.target) throw Error('Expected an unpromoted run on the same target.');
    previousPlan = await json(join(prior, 'source.json'));
    shards = result.sources.map(id => {
      const shard = inputs.find(s => s.id === id);
      if (!shard) throw Error('Missing original learning source: ' + id);
      return shard;
    });
  }
  if (!shards.length) {
    console.log('No new learning evidence.');
    return;
  }
  const manifestPath = join(input, 'replay.json'),
    held = await json(manifestPath),
    metadata = await json(join(input, 'collection.json'));
  validateReplayCases(held.cases, o['require-confirmed']);
  let id =
    o.id ?? 'cc-memory-' + digest([reviewProtocol, scoringProtocol, o.target, shards, held]).slice(0, 16);
  if (!o.id) {
    const original = id;
    let attempt = 1;
    let prior;
    while ((prior = await optional(join(stateDir, 'runs', id, 'result.json'))) &&
      prior.accepted === false && prior.organizerStatus === 'created') {
      id = original + '-retry-' + (++attempt);
    }
  }
  if (!/^[a-zA-Z0-9][\w-]{0,100}$/.test(id))
    throw Error('Invalid experiment ID');
  const dir = join(stateDir, 'runs', id);
  await mkdir(dir, { recursive: true });
  const source = await sourceState(stateDir, o.target);
  const recipePath = join(dir, 'recipe.yaml'),
    planPath = join(dir, 'source.json');
  const plan = await optional(planPath);
  const inputDigest = digest([o.target, shards, held]);
  if (o.publish && plan && plan.reviewProtocol !== reviewProtocol)
    throw Error('Publishing requires a run measured with the target review Skill. Use a new experiment ID.');
  if (o.publish && plan && plan.scoringProtocol !== scoringProtocol)
    throw Error('Publishing requires the current objective noise rubric and finding limit. Use a new experiment ID.');
  if (previousPlan && (previousPlan.inputDigest !== inputDigest || previousPlan.reviewProtocol !== reviewProtocol || previousPlan.scoringProtocol !== scoringProtocol ||
      previousPlan.trustedSha !== (plan?.trustedSha ?? source.trustedSha) || previousPlan.parent !== (plan?.parent ?? source.parent)))
    throw Error('Controlled repeat requires the original learning inputs, cohort, trusted protocol and incumbent.');
  if (plan && plan.inputDigest !== inputDigest)
    throw Error('Run ID belongs to different inputs');
  const frozenCollection = await optional(join(dir, 'collection.json'));
  const prRoles = collectionRoles(frozenCollection ?? metadata, held, shards.filter(s => s.id !== restoration?.id).map(s => s.id), o.target);
  const reserved = reserve(roles, prRoles);
  const maintainerRestorations = restoration && shards.some(s => s.id === restoration.id) ? [restoration] : [];
  const solver = plan?.solver ?? {model: defaultModel, effort: defaultEffort};
  const skillDir = join(dir, 'incumbent');
  if (!plan) {
    const {files, trustedEntry, context} = reviewBaseline(source.git, source.trustedSha, source.parent);
    const trustedEntryPath = join(dir, 'trusted-entry.md');
    const reviewContextPath = join(dir, 'review-context.json');
    // A failed preparation may have left files behind before source.json was committed.
    await rm(skillDir, {recursive: true, force: true});
    await materializeIncumbent(source.git, files, skillDir);
    await writeFile(trustedEntryPath, trustedEntry);
    await atomicJson(reviewContextPath, context);
    const recipe = parse(
      await readFile(
        join(project, 'recipes/daily-cc-memory.recipe.yaml'),
        'utf8',
      ),
    );
    Object.assign(recipe.application.config, {directory: skillDir, trustedEntryPath, routedTopics: nativeTopics(context.routes)});
    const taskIds = held.cases.map((c) => String(c.id));
    const currentPaths = source
      .git(['ls-tree', '-r', '--name-only', '-z', source.parent])
      .split('\0')
      .filter(Boolean);
    const repositoryPaths = [
      ...new Set(currentPaths.map((p) => p.split('/').slice(0, 3).join('/'))),
    ].sort();
    Object.assign(recipe.policy.config, { shards, taskIds, repositoryPaths, maintainerRestorations });
    const policy = parse(await readFile(join(extension, 'policies/cc-memory/policy.yaml'), 'utf8'));
    recipe.bindings.agent = agentBinding(policy.defaults.bindings.agent, solver.model, solver.effort);
    Object.assign(recipe.bindings.evaluator.config, {
      manifestPath: join(dir, 'replay.json'),
      repositoryPath: local,
      reviewContextPath,
      cacheDirectory: join(stateDir, 'replay-cache'),
    });
    await atomicJson(join(dir, 'replay.json'), held);
    await atomicJson(join(dir, 'collection.json'), metadata);
    await writeFile(recipePath, stringify(recipe));
    await atomicJson(planPath, {
      reviewProtocol,
      scoringProtocol,
      trustedSha: source.trustedSha,
      parent: source.parent,
      oldBranch: source.oldBranch,
      base: source.base,
      prNumber: source.pr?.number ?? null,
      inputDigest,
      target: o.target,
      prRoles,
      solver,
    });
  }
  // Even an interrupted or unpublished run can expose its inputs to a model.
  // Claim roles independently of the success-only learning watermark.
  await saveRoles(stateDir, o.target, reserved);
  const runtime = await createRuntime({
    rootDirectory: project,
    homeDirectory: false,
  });
  try {
    let record = (await runtime.manager.list()).find((x) => x.id === id);
    if (!record?.output?.candidateRef) {
      if (record && !o.resume)
        throw Error(
          'Existing incomplete run. Retry with --resume and the same ID.',
        );
      await withExperimentEnv(dir, (env) =>
        command(
          process.execPath,
          [
            cli,
            '--plugin-dir',
            extension,
            'run',
            recipePath,
            '--id',
            id,
            ...(record ? ['--resume'] : []),
          ],
          { cwd: project, env: {...env, CC_MEMORY_MODEL: solver.model, CC_MEMORY_EFFORT: solver.effort}, stdio: 'inherit', timeout: 7 * 3600000 },
        ),
      );
    }
    record = await runtime.manager.get(id);
    const measured = await readSelection(record, runtime.manager.facts);
    const out = {...record.output, organizerStatus: await organizerStatus(record, runtime.manager.facts)};
    const result = {
      experimentId: id,
      target: o.target,
      parent: (plan ?? (await json(planPath))).parent,
      ...out,
      ...measured,
      sources: shards.map((s) => s.id),
      cases: held.cases.map((c) => String(c.id)),
      usage: record.usage,
    };
    const fact = await runtime.manager.facts.read(
      'candidates',
      out.candidateRef,
    );
    result.artifactRef = fact.artifactRef;
    const tree = await runtime.manager.artifacts.readJson(fact.artifactRef);
    if (tree.kind !== 'file-tree') throw Error('Invalid candidate snapshot');
    const selectedFindings = await findingSummary(out.measurementRef, runtime.manager, {includeHistorical: !o.publish});
    if (selectedFindings) result.unmatchedCount = selectedFindings.unmatchedCount;
    if (maintainerRestorations.length) {
      const routes = !plan || plan.reviewProtocol === reviewProtocol
        ? (await json(join(dir, 'review-context.json'))).routes : undefined;
      result.restorations = verifyRestorations(maintainerRestorations, tree.files, routes);
    }
    await atomicJson(join(dir, 'result.json'), result);
    if ((out.accepted || out.organizerStatus === 'no-change') && result.restorations?.some(r => !r.contentRetained || !r.routesRetained))
      throw Error('Selected skill did not satisfy the explicit maintainer restoration. Inspect result.json before publication.');
    if (out.accepted && o.publish) {
      if (!selectedFindings || selectedFindings.overLimitPrCount !== 0 || result.selected.overLimitPrCount !== 0 ||
          result.selected.maxFindingsPerPr !== selectedFindings.maxFindingsPerPr)
        throw Error('Publication requires a feasible measurement under the objective noise rubric.');
      const previously = await optional(join(dir, 'publication.json'));
      if (previously) result.publication = previously;
      else {
        const body = [
          'ARSI selected a review skill for human review.',
          '',
          'Experiment `' + id + '`.',
          '',
          '| Metric | Incumbent | Candidate |',
          '| --- | ---: | ---: |',
          ...Object.keys(result.baseline).map(
            (k) =>
              '| ' +
              k +
              ' | ' +
              result.baseline[k] +
              ' | ' +
              result.selected[k] +
              ' |',
          ),
          '',
          'Changed skill bundle compared against `' +
            result.parent.slice(0, 12) +
            '`. Selected artifact `' +
            fact.artifactRef +
            '`.',
          '',
          'Learning inputs: ' +
            result.sources
              .map((x) => '`' + x.replace(/[^\w./#-]/g, '_') + '`')
              .join(', ') +
            '.',
          'Replay PRs: ' + result.cases.join(', ') + '.',
          '',
          findingLimitSection(selectedFindings),
          '',
          unmatchedSection(selectedFindings, (frozenCollection ?? metadata).repository),
        ].join('\n');
        result.publication = await publishSkill(
          source,
          tree.files,
          id,
          body,
          stateDir,
          plan ?? (await json(planPath)),
        );
        await atomicJson(join(dir, 'publication.json'), result.publication);
      }
      await atomicJson(join(dir, 'result.json'), result);
    }
    if (advancesWatermark(o.publish, out)) {
      for (const shard of shards) consumed.add(digest(shard));
      await atomicJson(checkpoint, {
        lastRun: id,
        teamSha,
        mergeCutoff: latestCutoff(watermark?.mergeCutoff,
          metadata.trainingBefore ?? metadata.before ?? o['training-before'] ?? o.before),
        consumed: [...consumed],
      });
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await runtime.dispose();
  }
}

await mkdir(stateDir, { recursive: true });
const lockPath = join(stateDir, 'hub.lock');
const lock = await open(lockPath, 'wx').catch((err) => {
  if (err.code === 'EEXIST')
    throw Error(
      'Hub is locked. Verify the previous owner has exited before removing its lock.',
    );
  throw err;
});
try {
  await lock.writeFile(
    JSON.stringify({ pid: process.pid, started: new Date().toISOString() }),
  );
  await main();
} finally {
  await lock.close();
  await rm(lockPath, { force: true });
}
