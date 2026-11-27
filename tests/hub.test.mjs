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
import { readSelection } from '../scripts/selection.mjs';

test('watermark eligibility requires a successful completed comparison or a successful no-change round', async () => {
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
