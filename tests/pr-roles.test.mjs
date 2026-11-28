import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import {
  atomicJson,
  command,
  digest,
  git,
  readJson,
} from '../src/ingest/common.mjs';
import { defaultModel, defaultEffort } from '../src/codex.mjs';
import { replayGroup } from '../scripts/collect-github.mjs';
import {
  allows,
  collectionRoles,
  loadRoles,
  reserve,
  saveRoles,
} from '../scripts/pr-roles.mjs';

const target = 'Team/Project',
  history = 'Upstream/Project';
const sha = (n) => n.toString(16).padStart(40, '0');
const identity = (repository, number, n) => ({
  repository,
  number,
  mergeSha: sha(n),
});
const learning = identity(target, 7, 7),
  replay = identity(history, 3, 3);
const held = {
  cases: [
    { id: '3', baseSha: sha(30), headSha: sha(31), labels: [{ id: '401' }] },
  ],
};
const collection = {
  trainingRepository: target,
  repository: history,
  learning: [learning],
  replay: [{ ...replay, baseSha: sha(30), headSha: sha(31) }],
};
const empty = { learning: [], replay: [] };
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cc-memory-pr-roles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('learning and replay roles persist independently of consumption by target, number, and fork merge identity', async (t) => {
  const dir = await temp(t);
  const used = collectionRoles(
    collection,
    held,
    ['inbox/2026-11-28/test.md', target + '#7'],
    target,
  );
  const roles = reserve(empty, used);
  await saveRoles(dir, target, roles);
  const next = await loadRoles(dir, 'team/project', history);
  assert(allows(next, 'learning', learning));
  assert(allows(next, 'replay', replay));
  assert(!allows(next, 'replay', identity('TEAM/project', 7, 88)));
  assert(!allows(next, 'replay', identity('Mirror/Project', 70, 7)));
  assert(!allows(next, 'learning', identity(target, 80, 3)));
  assert(allows(next, 'replay', identity(history, 7, 90)));
  assert.deepEqual(await loadRoles(dir, 'Other/Target', history), empty);
  assert.deepEqual(reserve(next, used), next);
  const alias = identity('Mirror/Project', 70, 7),
    extended = reserve(next, { learning: [alias], replay: [] });
  assert(!allows(extended, 'replay', { ...alias, mergeSha: sha(999) }));
  assert.throws(
    () => reserve(next, { replay: [alias], learning: [] }),
    /opposite role/,
  );
  assert.throws(
    () => collectionRoles(collection, held, [target + '#8'], target),
    /Missing learning/,
  );
  assert.throws(
    () =>
      collectionRoles(
        collection,
        { cases: [{ ...held.cases[0], headSha: sha(99) }] },
        [],
        target,
      ),
    /Missing held-out/,
  );
  assert.throws(
    () => collectionRoles(collection, held, [], 'Other/Target'),
    /another training target/,
  );
});

test('legacy role migration uses watermarked and interrupted saved runs, validates old replay comments when input rolls', async (t) => {
  const dir = await temp(t),
    shards = [{ id: target + '#7', text: 'fixture' }];
  const input = join(dir, 'input'),
    saved = join(dir, 'runs', 'old');
  await mkdir(saved, { recursive: true });
  await atomicJson(join(saved, 'source.json'), {
    inputDigest: digest(JSON.stringify([target, shards, held])),
  });
  await writeFile(
    join(saved, 'recipe.yaml'),
    stringify({ policy: { config: { shards } } }),
  );
  await atomicJson(join(saved, 'replay.json'), held);
  await atomicJson(join(input, 'collection.json'), collection);
  await atomicJson(join(input, 'replay.json'), held);
  const localOnly = () => {
    throw Error('unexpected network request');
  };
  const roles = reserve(empty, { learning: [learning], replay: [replay] });
  assert.deepEqual(await loadRoles(dir, target, history, localOnly), roles);
  assert.deepEqual(
    await loadRoles(dir, 'Other/Target', history, localOnly),
    empty,
  );
  await atomicJson(join(saved, 'result.json'), {
    target,
    sources: [target + '#7'],
  });
  const watermark = join(
    dir,
    'watermark-' + digest(JSON.stringify(target)).slice(0, 12) + '.json',
  );
  await atomicJson(watermark, { lastRun: 'old', consumed: ['a hash'] });
  await atomicJson(join(input, 'replay.json'), {
    cases: [{ ...held.cases[0], labels: [{ id: 'different' }] }],
  });
  // A same-number/same-head PR from another mirror still needs the original comment.
  await atomicJson(join(input, 'collection.json'), {
    ...collection,
    learning: [],
    replay: [{ ...collection.replay[0], repository: 'Other/Mirror' }],
  });
  const queried = [];
  const lookup = async (endpoint) => {
    queried.push(endpoint);
    if (endpoint === 'repos/' + target + '/pulls/7')
      return { merge_commit_sha: learning.mergeSha };
    if (endpoint === 'repos/' + history + '/pulls/comments/401')
      return {
        id: 401,
        original_commit_id: sha(31),
        pull_request_url:
          'https://api.github.com/repos/' + history + '/pulls/3',
      };
    if (endpoint === 'repos/' + history + '/pulls/3')
      return { merge_commit_sha: replay.mergeSha };
  };
  assert.deepEqual(await loadRoles(dir, target, history, lookup), roles);
  assert.equal(queried.length, 3);
  await atomicJson(watermark, { lastRun: 'missing' });
  await assert.rejects(
    loadRoles(dir, target, history, localOnly),
    /Restore the saved run/,
  );
});

test('collector rejects a pinned learned PR from a fork by merge SHA before classification', async (t) => {
  const dir = await temp(t);
  await saveRoles(
    dir,
    target,
    reserve(empty, { learning: [learning], replay: [] }),
  );
  const pr = {
    number: 41,
    merge_commit_sha: learning.mergeSha,
    merged_at: '2026-11-01T00:00:00Z',
  };
  // Node serves as the fixture gh executable on Windows and POSIX.
  await writeFile(
    join(dir, 'api'),
    "if (process.argv[2] !== 'repos/Upstream/Project/pulls/41') process.exit(33);\nconsole.log(" +
      JSON.stringify(JSON.stringify(pr)) +
      ');\n',
  );
  const collector = fileURLToPath(
    new URL('../scripts/collect-github.mjs', import.meta.url),
  );
  await assert.rejects(
    command(
      process.execPath,
      [
        collector,
        '--repo',
        dir,
        '--github',
        history,
        '--training-github',
        target,
        '--pins',
        '41',
        '--before',
        '2026-11-02',
        '--state-dir',
        dir,
      ],
      { cwd: dir, env: { ...process.env, GH_PATH: process.execPath } },
    ),
    /previously used for learning/,
  );
});

test('rolling CLI fills the replay window and training shards from distinct historical roles', async (t) => {
  const dir = await temp(t),
    out = join(dir, 'input');
  await saveRoles(
    dir,
    target,
    reserve(empty, { learning: [learning], replay: [replay] }),
  );
  await git(dir, ['init', '--quiet']);
  await git(dir, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture',
  ]);
  const head = (await git(dir, ['rev-parse', 'HEAD'])).trim(),
    timestamp = '2026-11-01T12:00:00Z';
  const responses = {};
  for (const [repo, numbers] of [
    [history, [40, 41, 45, 42, 43, 44]],
    [target, [50, 51]],
  ]) {
    responses[
      'repos/' +
        repo +
        '/pulls/comments?sort=updated&direction=desc&per_page=100&page=1'
    ] = numbers.filter(n => n !== 40).map((n) => ({
      pull_request_url: 'https://api.github.com/repos/' + repo + '/pulls/' + n,
    }));
    for (const n of numbers) {
      const endpoint = 'repos/' + repo + '/pulls/' + n;
      const merge =
        n === 41 ? learning.mergeSha : n === 50 ? replay.mergeSha : sha(n);
      responses[endpoint] = {
        number: n,
        merged_at: timestamp,
        merge_commit_sha: merge,
        base: { sha: head },
        head: { sha: head },
        comments: n === 40 ? 1 : 0,
        review_comments: n === 40 ? 0 : 1,
      };
      if (n === 40) {
        // PR discussion is available but has no inline review comment.
        responses[endpoint + '/comments?per_page=100'] = [[]];
        responses['repos/' + repo + '/issues/40/comments?per_page=100'] = [[{id:4001, body:'General discussion'}]];
        continue;
      }
      if (n === 41 || n === 50) continue; // No comment endpoint: even triage would fail.
      const c = {
        id: n * 100,
        updated_at: timestamp,
        created_at: timestamp,
        original_commit_id: head,
        commit_id: head,
        body: 'fixture',
        path: 'src/a.js',
        ...(n === 45 ? {in_reply_to_id: 4499} : {}),
      };
      responses[endpoint + '/comments?per_page=100'] = [[c]];
      const key = digest(
        JSON.stringify([
          'review-outcome/v2',
          defaultModel,
          defaultEffort,
          merge,
          [
            [
              c.id,
              c.updated_at,
              c.original_commit_id,
              c.commit_id,
              c.body,
              c.path,
            ],
          ],
        ]),
      );
      await atomicJson(
        join(out, 'triage-cache', repo, String(n), key + '.json'),
        {
          labels: [
            {
              id: String(c.id),
              kind: 'unacted_critique',
              path: c.path,
              description: 'fixture',
              reviewSha: head,
            },
          ],
        },
      );
    }
  }
  await atomicJson(join(dir, 'responses.json'), responses);
  await writeFile(
    join(dir, 'api'),
    "const all=require('./responses.json');const value=all[process.argv[2]];if(!value)process.exit(33);console.log(JSON.stringify(value));\n",
  );
  const cli = fileURLToPath(
    new URL('../scripts/collect-github.mjs', import.meta.url),
  );
  const collect = (...extra) => command(
    process.execPath,
    [
      cli,
      '--repo',
      dir,
      '--github',
      history,
      '--training-github',
      target,
      '--out',
      out,
      '--state-dir',
      dir,
      '--before',
      '2026-11-02',
      ...extra,
    ],
    { cwd: dir, env: { ...process.env, GH_PATH: process.execPath } },
  );
  await collect();
  const collected = await readJson(join(out, 'collection.json'));
  assert.deepEqual(
    collected.replay.map((p) => p.number),
    [42, 43, 44],
  );
  assert.deepEqual(
    collected.learning.map((p) => p.number),
    [51],
  );
  await t.test('explicit pins require an inline root rather than a discussion or a reply', async () => {
    for (const number of [40, 45]) {
      await assert.rejects(
        collect('--pins', String(number)),
        error => error.stderr.includes('No inline review comments for pinned PR #' + number),
      );
    }
  });
});
test('confirmed-only replay picks one pre-fix snapshot and retains its noise examples', () => {
  const noise = { reviewSha: 'before-fix', kind: 'unacted_critique' };
  const fix = { reviewSha: 'before-fix', kind: 'confirmed_fix' };
  const later = { reviewSha: 'later', kind: 'unacted_critique' };
  assert.deepEqual(replayGroup([later, later, later, noise, fix], true), [noise, fix]);
  assert.deepEqual(replayGroup([later], true), []);
});
