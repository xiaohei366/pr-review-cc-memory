import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collect,
  projectSignals,
  sessionInput,
} from '../scripts/collect-codex-notes.mjs';
import { noteFile, syncNotes } from '../scripts/sync-notes.mjs';
import { replayGroup } from '../scripts/collect-github.mjs';
import { git } from '../src/ingest/common.mjs';
import { repairEvidence } from '../src/ingest/repair-evidence.mjs';

const canary = 'NEVER_EXPORT_THIS_VALUE';
const summary =
  'Tests reproduced recovery failures for src/manager.ts. Retrying restored the expected state.\nAuthorization: Bearer ' +
  canary +
  '\n\x60\x60\x60sh\necho ' +
  canary +
  '\n\x60\x60\x60';
const note = {
  scope: 'State recovery',
  check: 'Inspect recovery after a failed attempt.',
  exception: 'A fresh run has no prior state.',
  evidence: 'The report described a successful retry.',
};
test('distillation admits scoped completed session reports and excludes tool transcripts and secrets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cc-memory-notes-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const sessions = join(root, 'sessions'),
    inbox = join(root, 'inbox'),
    repo = join(root, 'checkout');
  await mkdir(sessions);
  await mkdir(repo);
  await git(repo, ['init', '--quiet']);
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, 'src/manager.ts'), '');
  await git(repo, ['add', '--', 'src/manager.ts']);
  const time = '2026-11-10T10:00:00.000Z';
  const meta = (cwd) => ({
    type: 'session_meta',
    payload: { id: 'completed-session', cwd },
  });
  const event = (type, payload = {}) => ({
    type: 'event_msg',
    timestamp: time,
    payload: { type, ...payload },
  });
  const complete = event('task_complete', { last_agent_message: summary });
  async function fixture(name, records) {
    const p = join(sessions, 'rollout-' + name + '.jsonl');
    await writeFile(p, records.map((x) => JSON.stringify(x)).join('\n'));
    return p;
  }
  const valid = await fixture('a', [
    meta(repo),
    { type: 'response_item', payload: { output: canary } },
    complete,
  ]);
  await fixture('b', [meta(root), complete]);
  await fixture('c', [meta(repo), complete, event('task_started')]);
  const tracked = new Set(['src/manager.ts']);
  assert.ok(
    projectSignals(summary, tracked).some((x) =>
      x.paths.includes('src/manager.ts'),
    ),
  );
  assert.equal(
    await sessionInput(valid, repo, tracked, undefined, time),
    undefined,
  );
  const invocations = [];
  const invoke = async (args) => {
    invocations.push(args.prompt);
    return { notes: [note] };
  };
  const opts = { repo, handle: 'tester', sessions, inbox, limit: 3 };
  assert.deepEqual(await collect(opts, invoke), {
    eligible: 1,
    processed: 1,
    written: 1,
  });
  assert.equal(invocations.length, 1);
  assert.doesNotMatch(invocations[0], new RegExp(canary));
  assert.match(invocations[0], /Tests reproduced recovery failures/);
  const day = '2026-11-10',
    name = (await readdir(join(inbox, day)))[0];
  const body = await readFile(join(inbox, day, name), 'utf8');
  assert.ok(noteFile(day, name, body));
  assert.ok(!noteFile(day, name, body + canary));
  assert.equal((await collect(opts, invoke)).written, 0);
  assert.equal(invocations.length, 1);
});
test('replay selection keeps every included label on exactly one review snapshot', () => {
  const a = { reviewSha: 'old', id: 'a', kind: 'confirmed_fix' },
    b = { reviewSha: 'new', id: 'b', kind: 'non_actionable' };
  assert.deepEqual(replayGroup([b, a]), [a]);
  assert.deepEqual(replayGroup([b, { ...b, id: 'q' }, a]), [a]);
});
test('repair evidence includes caller fixes and excludes concurrent upstream edits', async (t) => {
  const repo = await mkdtemp(join(tmpdir(), 'cc-memory-deltas-'));
  t.after(() => rm(repo, { recursive: true, force: true, maxRetries: 4 }));
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  async function commit(file, body) {
    await writeFile(join(repo, file), body + '\n');
    await git(repo, ['add', '--', file]);
    await git(repo, ['commit', '-m', 'fixture']);
    return (await git(repo, ['rev-parse', 'HEAD'])).trim();
  }
  const review = await commit('lib.txt', 'a reviewed file');
  await git(repo, ['switch', '-c', 'topic']);
  const fixed = await commit('caller.txt', 'repair in different file');
  await git(repo, ['switch', 'main']);
  await commit('unrelated.txt', 'independent change in upstream');
  await git(repo, ['merge', '--no-edit', 'topic']);
  const merged = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  const records = await repairEvidence(repo, review, fixed, merged);
  assert.deepEqual(
    records.map((x) => x.path),
    ['caller.txt'],
  );
  assert.match(records[0].finalPr, /repair in different file/);
  assert.deepEqual(await repairEvidence(repo, review, review, merged), []);
});
test('note synchronization appends canonical notes to a disposable team repository and reconciles repeats', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cc-memory-sync-test-'));
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 4 }));
  const remote = join(root, 'team.git'),
    repo = join(root, 'checkout'),
    inbox = join(root, 'outbox');
  await mkdir(repo);
  await git(root, ['init', '--bare', '-b', 'main', remote]);
  await git(repo, ['init', '-b', 'main']);
  const names = [
    'GIT_AUTHOR_NAME',
    'GIT_COMMITTER_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_EMAIL',
  ];
  const previous = names.map((k) => process.env[k]);
  t.after(() =>
    names.forEach((k, i) => {
      if (previous[i] === undefined) delete process.env[k];
      else process.env[k] = previous[i];
    }),
  );
  for (const k of names)
    process.env[k] = k.endsWith('EMAIL')
      ? 'fixture@example.invalid'
      : 'Fixture';
  await git(repo, ['commit', '--allow-empty', '-m', 'seed']);
  await git(repo, ['push', remote, 'main']);
  const day = '2026-11-10',
    id = 'a'.repeat(16),
    name = 'tester-' + id + '.md';
  const header =
    '# Candidate review notes\n\nSource: Codex session ' +
    id +
    ' (' +
    day +
    ').\n\n';
  const body =
    header +
    '## ' +
    note.scope +
    '\n\n- Check: ' +
    note.check +
    '\n- Exception: ' +
    note.exception +
    '\n- Evidence: ' +
    note.evidence +
    '\n';
  await mkdir(join(inbox, day), { recursive: true });
  await writeFile(join(inbox, day, name), body);
  assert.deepEqual(await syncNotes({ inbox, remote, branch: 'main' }), {
    added: 1,
  });
  assert.deepEqual(await syncNotes({ inbox, remote, branch: 'main' }), {
    added: 0,
  });
  await writeFile(
    join(inbox, day, name),
    body.replace('successful retry', 'second attempt'),
  );
  await assert.rejects(
    syncNotes({ inbox, remote, branch: 'main' }),
    /Append-only note conflict/,
  );
});
