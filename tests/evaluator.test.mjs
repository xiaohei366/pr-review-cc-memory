import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Evaluator } from 'arsi-evaluator';
import { anchored } from '../scripts/verify-published-skill.mjs';
import { score } from '../src/evaluator-plugin/benchmark.mjs';
import { aggregate } from '../src/arsi-plugin/evaluator-pr-review/measurement.mjs';
import { git, routeSkill } from '../src/evaluator-plugin/replay.mjs';

test('noise counts unsupported, unacted and repeated findings independently of recall', () => {
  const labels = [
    { id: 'A', kind: 'confirmed_fix' },
    { id: 'B', kind: 'unacted_critique' },
    { id: 'C', kind: 'non_actionable' },
  ];
  const findings = Array.from({ length: 5 }, () => ({ ruleId: 'check-one' }));
  const decisions = ['A', 'B', 'A', 'unsupported', 'supported'].map(
    (id, index) => ({
      index,
      reason: 'source behavior',
      classification: id.length === 1 ? 'matched' : id,
      labelId: id.length === 1 ? id : '',
    }),
  );
  const result = score(labels, findings, decisions);
  assert.deepEqual([result.hits, result.noise, result.confirmed], [1, 3, 1]);
  assert.deepEqual(result.rules, [
    { ruleId: 'check-one', excessNoise: 3, matchedFixes: 1 },
  ]);
  assert.throws(
    () => score(labels, findings, decisions.slice(1)),
    /every finding/,
  );
  assert.throws(
    () =>
      score(labels, findings, [
        { ...decisions[0], labelId: 'C' },
        ...decisions.slice(1),
      ]),
    /unknown label/,
  );
});

test('skill routing includes index and matched linked topics', () => {
  const docs = new Map([
    [
      'SKILL.md',
      '- `lib/` [Core](references/core.md)\n- `web/` [UI](references/ui.md)',
    ],
    ['references/core.md', 'Core'],
    ['references/ui.md', 'UI'],
  ]);
  assert.deepEqual(
    [...routeSkill(docs, ['lib/a.ts']).keys()],
    ['SKILL.md', 'references/core.md'],
  );
});

test('native Evaluator runs three blind pre-fix replays and a private judge using its Cordis patch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-memory-sdk-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = join(dir, 'source'),
    skill = join(dir, 'skill');
  await mkdir(repo);
  await mkdir(skill);
  await git(repo, ['init', '--template=']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await writeFile(join(repo, 'src.js'), 'export const value = 1;\n');
  for (const name of ['.codex', '.agents']) {
    await mkdir(join(repo, name));
    await writeFile(join(repo, name, 'instruction.md'), 'untrusted instructions');
  }
  await writeFile(join(repo, 'caller.js'), "export {value} from './src.js';\n");
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'base']);
  const baseSha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await writeFile(join(repo, 'src.js'), 'export const value = 0;\n');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'pre-review']);
  const headSha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await writeFile(join(repo, 'later-fix.js'), 'post-review information');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'later fix']);
  const probe = { baseSha, headSha },
    diff = { paths: ['src.js'] };
  const inspection = {
    file: 'src.js',
    line: 1,
    side: 'RIGHT',
    sourceQuote: 'export const value = 0;',
  };
  assert.equal(await anchored(repo, probe, diff, inspection), true);
  assert.equal(
    await anchored(repo, probe, diff, { ...inspection, line: 2 }),
    false,
  );
  assert.equal(
    await anchored(repo, probe, diff, { ...inspection, side: 'LEFT' }),
    false,
  );
  await writeFile(join(skill, 'SKILL.md'), '### check-one\nCheck value.\n');
  const systemPromptPath = join(dir, 'system.md');
  await writeFile(systemPromptPath, 'Review changes.');
  const cases = ['1', '2', '3'].map((id) => ({
    id,
    baseSha,
    headSha,
    labels: [
      {
        id: 'private-truth',
        path: 'src.js',
        kind: 'confirmed_fix',
        description: 'value must be positive',
      },
    ],
  }));
  const manifestPath = join(dir, 'cases.json');
  await writeFile(manifestPath, JSON.stringify({ cases }));
  const benchmarkURL = new URL(
    '../src/evaluator-plugin/benchmark.mjs',
    import.meta.url,
  ).href;
  const solverURL = new URL(
    '../src/evaluator-plugin/solver.mjs',
    import.meta.url,
  ).href;
  const moduleSource = [
    "import {access,readFile} from 'node:fs/promises'; import {join} from 'node:path'; import assert from 'node:assert/strict';",
    'import {benchmark} from ' + JSON.stringify(benchmarkURL) + ';',
    'import {solver} from ' + JSON.stringify(solverURL) + ';',
    "export const inject=['evaluator']; export function apply(ctx){",
    "ctx.evaluator.register('benchmark','replay-fixture',v=>v,c=>benchmark(c,async ({prompt,allowReadOnlyTools})=>{assert.ok(!allowReadOnlyTools);assert.ok(prompt.includes('private-truth'));return {decisions:[{index:0,classification:'matched',labelId:'private-truth',reason:'direct match'}]};}));",
    "ctx.evaluator.register('solver','skill-fixture',v=>v,c=>solver(c,async ({prompt,cwd,allowReadOnlyTools})=>{",
    "assert.equal(allowReadOnlyTools,true); assert.ok(!prompt.includes('private-truth')); assert.ok(prompt.includes('export const value = 0;'));",
    "assert.equal((await readFile(join(cwd,'src.js'),'utf8')).trim(),'export const value = 0;');",
    "await access(join(cwd,'caller.js')); for(const path of ['.git','.agents','.codex','later-fix.js']) await assert.rejects(access(join(cwd,path)));",
    "return { findings:[{file:'src.js',line:1,severity:'Important',problem:'unexpected zero',evidence:'value changed to zero',ruleId:'check-one'}] };})); }",
  ].join('\n');
  await writeFile(join(dir, 'plugin.mjs'), moduleSource);
  const patchPath = join(dir, 'patch.yaml');
  await writeFile(
    patchPath,
    JSON.stringify([{ insert: [{ id: 'cc-test', name: './plugin.mjs' }] }]),
  );
  const configPath = join(dir, 'run.json');
  await writeFile(
    configPath,
    JSON.stringify({
      services: {
        default: {
          model: 'test',
          base_url: 'http://127.0.0.1:1',
          api_key: '${CC_FIXTURE_NATIVE}',
        },
      },
      benchmark: {
        name: 'replay-fixture',
        config: { manifestPath, repositoryPath: repo },
        solver: {
          name: 'skill-fixture',
          config: {
            skillDirectory: skill,
            repositoryPath: repo,
            systemPromptPath,
          },
        },
      },
      store: {
        name: 'local',
        config: { runIndexDirectory: join(dir, 'index') },
      },
      scheduler: { name: 'local', concurrency: 3 },
      environment: 'local',
      output: { directory: join(dir, 'out') },
      run: { timeoutSeconds: 60, onError: 'abort' },
    }),
  );
  const networkConfigPath = join(dir, 'network.yaml');
  await writeFile(networkConfigPath, '{}\n');
  const result = await new Evaluator().run({
    configPath,
    patchPath,
    networkConfigPath,
    env: { ...process.env, CC_FIXTURE_NATIVE: 'test-only' },
  });
  assert.equal(result.exitCode, 0);
  const summary = aggregate(result.snapshot.records, 30);
  assert.deepEqual(
    [summary.recall, summary.noise, summary.hits, summary.bytes],
    [1, 0, 3, 30],
  );
  assert.ok(
    result.snapshot.records.every(
      (r) =>
        r.solve.observations.suppliedRuleIds.includes('check-one') &&
        r.solve.observations.headSha === headSha &&
        r.cleanupStatus === 'cleaned',
    ),
  );
  assert.match(await readFile(result.reportPath, 'utf8'), /replay-fixture/);
});
