import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  command,
  materializeIncumbent,
  publishSkill,
  updateBranch,
} from '../scripts/hub-git.mjs';
import { advancesWatermark, latestCutoff, organizerStatus, readSelection } from '../scripts/selection.mjs';

test('publishing a prepared historical comparison preserves a later ingestion cutoff', () => {
  assert.equal(latestCutoff('2026-11-19', '2026-11-15'), '2026-11-19');
  assert.equal(latestCutoff('2026-11-19', '2026-11-20'), '2026-11-20');
  assert.equal(latestCutoff('2026-11-19', undefined), '2026-11-19');
});
import { restoreSeedTopic, verifyRestorations } from '../scripts/restore-seed-topic.mjs';
import { fileURLToPath } from 'node:url';

test('watermark eligibility requires a successful completed comparison or a successful no-change round', async () => {
  for (const [accepted, status, expect] of [[true,'created',true],[false,'no-change',true],[false,'created',false],[false,null,false]]) {
    assert.equal(advancesWatermark(true, {accepted, organizerStatus:status}), expect);
    assert.equal(advancesWatermark(false, {accepted, organizerStatus:status}), false);
  }
  const legacy = {id:'old', output:{accepted:false}};
  const recorded = status => ({experimentId:'old',pluginId:'proposer.agent',status:'succeeded',output:{status},startedAt:status==='created'?'a':'b'});
  assert.equal(await organizerStatus(legacy,{list: async()=>[recorded('no-change'),recorded('created')]}),'no-change');
  assert.equal(await organizerStatus(legacy,{list: async()=>[]}),null);
  const measured = {
    experimentId: 'experiment',
    status: 'succeeded',
    coverage: 'complete',
    metrics: {
      recall: { status: 'available', value: { kind: 'scalar', value: 0.5 } },
    },
  };
  const refs = new Map([
    ['base', measured],
    ['trial', { ...measured, status: 'failed' }],
  ]);
  const facts = { read: async (_kind, ref) => refs.get(ref) };
  const record = {
    id: 'experiment',
    status: 'succeeded',
    output: {
      candidateRef: 'seed',
      accepted: false,
      measurementRef: 'base',
      baselineMeasurementRef: 'base',
      lastMeasurementRef: 'trial',
      decisionRef: 'decision',
    },
  };
  await assert.rejects(
    readSelection(record, facts),
    /complete successful measurement/,
  );
  await assert.rejects(
    readSelection({ ...record, status: 'failed' }, facts),
    /successful terminal/,
  );
  const noChange = {
    ...record,
    output: { ...record.output, lastMeasurementRef: null, decisionRef: null },
  };
  assert.deepEqual((await readSelection(noChange, facts)).selected, {
    recall: 0.5,
  });
  refs.set('trial', measured);
  assert.deepEqual((await readSelection(record, facts)).last, { recall: 0.5 });
});

test('explicit seed restoration verifies wording, original topic and effective route prefixes in the selected tree', async () => {
  const request=await restoreSeedTopic(fileURLToPath(new URL('../skills/team-pr-review',import.meta.url)), 'evidence');
  assert.match(request.text,/^### reported-outcome$/m);
  const file=(path,text)=>({path,base64:Buffer.from(text).toString('base64')});
  const candidate=(text,prefixes)=>[file(request.path,text),file('SKILL.md', prefixes.map(p=>'`'+p+'` [Evidence]('+request.path+')').join('\n'))];
  assert.deepEqual(verifyRestorations([request],candidate(request.text,request.prefixes)),[{path:request.path,contentRetained:true,routesRetained:true}]);
  assert.equal(verifyRestorations([request],candidate('### reported-outcome',request.prefixes))[0].contentRetained,false);
  assert.equal(verifyRestorations([request],candidate(request.text,request.prefixes.slice(1)))[0].routesRetained,false);
});

test('skill publications preserve unrelated blobs and reuse the current PR head', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cc-memory-publish-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = join(root, 'target.git'),
    work = join(root, 'work');
  command('git', ['init', '--bare', '--quiet', repo]);
  command('git', ['init', '--quiet', '-b', 'main', work]);
  const git = (args, opts = {}) =>
    command('git', ['--git-dir', repo, ...args], {
      ...opts,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
        ...opts.env,
      },
    });
  await writeFile(join(work, 'README.md'), 'original\n');
  command('git', ['-C', work, 'add', '.']);
  command('git', [
    '-C',
    work,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '--quiet',
    '-m',
    'Seed',
  ]);
  command('git', ['-C', work, 'push', repo, 'main']);
  let open, lastBody;
  const get = (branch) =>
    git(['ls-remote', '--heads', repo, 'refs/heads/' + branch])
      .trim()
      .split(/\s/)[0];
  const api = {
    open: () => open,
    writePr: (_prior, _base, body) => {
      lastBody = body;
      open = { number: 1, url: 'fixture', headRefOid: get(updateBranch) };
    },
  };
  const seed = join(root, 'seed');
  await mkdir(seed);
  await writeFile(join(seed, 'SKILL.md'), 'seed');
  const src = {
    repo: 'example/fork',
    api,
    git,
    remote: repo,
    base: 'main',
    get,
    parent: get('main'),
    oldBranch: '',
    files: [],
  };
  await materializeIncumbent(src, join(root, 'incumbent'), seed);
  assert.equal(
    await readFile(join(root, 'incumbent', 'SKILL.md'), 'utf8'),
    'seed',
  );
  const file = (path, content) => ({
    path,
    base64: Buffer.from(content).toString('base64'),
  });
  const input = [file('SKILL.md', 'first'), file('references/topic.md', 'one')];
  const plan = {
    parent: src.parent,
    oldBranch: '',
    prNumber: null,
    base: 'main',
  };
  const failingApi = {
    ...api,
    writePr: () => {
      throw Error('interrupted after pushing branch');
    },
  };
  await assert.rejects(
    publishSkill({ ...src, api: failingApi }, input, 'one', 'body', root, plan),
    /interrupted/,
  );
  const pushed = get(updateBranch);
  assert.ok(pushed);
  const afterPush = { ...src, oldBranch: pushed };
  const first = await publishSkill(afterPush, input, 'one', 'body', root, plan);
  assert.equal(first.head, pushed);
  assert.equal(first.url, 'fixture');
  assert.match(lastBody, /Added `skills\/team-pr-review\/references\/topic\.md`/);
  const afterPr = { ...afterPush, pr: open, parent: pushed };
  assert.deepEqual(
    await publishSkill(afterPr, input, 'one', 'body', root, plan),
    first,
  );
  await assert.rejects(
    publishSkill(
      afterPr,
      [file('SKILL.md', 'different')],
      'one',
      'body',
      root,
      plan,
    ),
    /branch changed/,
  );
  const closed = {
    ...afterPush,
    api: { ...api, open: () => undefined, alreadyClosed: () => true },
  };
  await assert.rejects(
    publishSkill(closed, input, 'one', 'body', root, plan),
    /was closed/,
  );
  assert.equal(git(['show', first.head + ':README.md']), 'original\n');
  const next = {
    ...src,
    pr: open,
    parent: first.head,
    oldBranch: first.head,
    files: [{ path: 'SKILL.md' }, { path: 'references/topic.md' }],
  };
  const second = await publishSkill(
    next,
    [file('SKILL.md', 'second')],
    'two',
    'body',
    root,
  );
  assert.equal(git(['rev-parse', second.head + '^']).trim(), first.head);
  assert.equal(
    git(['ls-tree', '-r', '--name-only', second.head, '--', 'skills/']).trim(),
    'skills/team-pr-review/SKILL.md',
  );
  assert.equal(open.number, 1);
  assert.match(lastBody, /Updated `skills\/team-pr-review\/SKILL\.md`/);
  assert.match(lastBody, /Removed `skills\/team-pr-review\/references\/topic\.md`/);
  await assert.rejects(
    () =>
      publishSkill(
        next,
        [file('SKILL.md', 'second'), file('../outside', 'no')],
        'bad',
        'body',
        root,
      ),
    /Unexpected/,
  );
});
