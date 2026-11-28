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
import { zstdCompressSync } from 'node:zlib';
import { collect } from '../scripts/collect-codex-notes.mjs';
import { noteFile, syncNotes } from '../scripts/sync-notes.mjs';
import { replayGroup } from '../scripts/collect-github.mjs';
import { git } from '../src/ingest/common.mjs';
import { repairEvidence } from '../src/ingest/repair-evidence.mjs';

const note = {
  scope: 'State recovery',
  check: 'Inspect recovery after a failed attempt.',
  exception: 'A fresh run has no prior state.',
  evidence: 'The report described a successful retry.',
};
test('complete repository dialogue reaches one isolated tool root in order and only normalized notes survive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cc-memory-notes-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const repo = join(root, 'repo'),
    sessions = join(root, 'sessions'),
    inbox = join(root, 'inbox'),
    tempDirectory = join(root, 'temporary');
  await Promise.all([repo, sessions, tempDirectory].map((p) => mkdir(p)));
  await git(repo, ['init', '--quiet']);
  const date = '2026-11-12T09:00:00Z',
    old = '2026-11-09T08:00:00Z';
  const meta = (id, cwd = repo) => ({
    type: 'session_meta',
    timestamp: old,
    payload: { id, cwd },
  });
  const item = (payload) => ({
    type: 'response_item',
    timestamp: old,
    payload,
  });
  const msg = (role, ...parts) =>
    item({
      type: 'message',
      role,
      content: parts.map((text) => ({
        type: role === 'assistant' ? 'output_text' : 'input_text',
        text,
      })),
    });
  const completion = {
    type: 'event_msg',
    timestamp: date,
    payload: { type: 'task_complete', last_agent_message: 'CANARY_SUMMARY' },
  };
  const ctx = (cwd) => ({ type: 'turn_context', payload: { cwd } });
  const large = 'frozen section '.repeat(1600) + 'end-of-long-message';
  const code =
    '\x60\x60\x60xml\n<example> keep formatting </example>\n\x60\x60\x60';
  const nested = Array.from({ length: 42 }, (_, i) =>
    msg('assistant', 'update ' + i),
  );
  async function fixture(name, records, compressed = false) {
    const text = records.map((row) => JSON.stringify(row)).join('\n');
    await writeFile(
      join(
        sessions,
        'rollout-' + name + (compressed ? '.jsonl.zst' : '.jsonl'),
      ),
      compressed ? zstdCompressSync(Buffer.from(text)) : text,
    );
  }
  await fixture(
    'eligible',
    [
      meta('same-unique-session'),
      msg(
        'user',
        '# AGENTS.md instructions for CANARY_HOSTPATH\n\n<INSTRUCTIONS>\nCANARY_RULES\n</INSTRUCTIONS><environment_',
        'context>\nCANARY_ENV\n<permissions>CANARY_PERMISSIONS</permissions>\n</environment_context>\nKeep the original request.',
        'first<subagent_notification>CANARY_SUB</subagent_notification><system-reminder>CANARY_SYSTEM</system-reminder>second part',
        '<environment_context>CANARY_UNCLOSED',
      ),
      item({
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'CANARY_DEVELOPER' }],
      }),
      item({ type: 'reasoning', summary: 'CANARY_REASONING' }),
      item({ type: 'function_call_output', output: 'CANARY_TOOL' }),
      item({ type: 'custom_tool_call_output', output: 'CANARY_CUSTOM' }),
      item({
        type: 'message',
        role: 'assistant',
        channel: 'analysis',
        content: [{ type: 'output_text', text: 'CANARY_PRIVATE' }],
      }),
      msg('assistant', code, large),
      ...nested,
      msg(
        'user',
        'GH_TOKEN=CANARY_SECRET\nContact somebody@example.invalid at C:/Users/Tester/secret.',
      ),
      ctx(root),
      msg('user', 'CANARY_OTHER_REPO'),
      ctx(repo),
      msg('assistant', 'The final observation.'),
      completion,
    ],
    true,
  );
  await fixture('wrong-repo', [
    meta('other', root),
    msg('user', 'CANARY_OTHER'),
    completion,
  ]);
  await fixture('unfinished', [
    meta('active'),
    msg('user', 'CANARY_ACTIVE'),
    completion,
    { type: 'event_msg', timestamp: date, payload: { type: 'task_started' } },
  ]);
  await fixture('late', [
    meta('late'),
    msg('user', 'CANARY_LATE'),
    { ...completion, timestamp: '2026-11-15T01:00:00Z' },
  ]);
  const opts = {
    repo,
    sessions,
    inbox,
    handle: 'tester',
    limit: 3,
    tempDirectory,
    since: '2026-11-11',
    before: '2026-11-14',
  };
  let calls = 0;
  const invoke = async ({ cwd, prompt, allowReadOnlyTools }) => {
    calls++;
    assert.equal(allowReadOnlyTools, true);
    assert.equal(cwd.startsWith(tempDirectory), true);
    assert.deepEqual(await readdir(cwd), ['conversation.jsonl']);
    assert.doesNotMatch(prompt, /original request|end-of-long-message|CANARY_/);
    const jsonl = await readFile(join(cwd, 'conversation.jsonl'), 'utf8');
    assert.doesNotMatch(jsonl, /CANARY_|somebody@example|Users[\\/]/);
    const rows = jsonl
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.deepEqual(rows[0], {
      role: 'user',
      content: ['\nKeep the original request.', 'firstsecond part'],
    });
    assert.deepEqual(rows[1], { role: 'assistant', content: [code, large] });
    assert.deepEqual(
      rows.slice(2, 44).map((x) => x.content[0]),
      nested.map((x) => x.payload.content[0].text),
    );
    assert.equal(rows.length, 46);
    assert.deepEqual(rows.at(-1), {
      role: 'assistant',
      content: ['The final observation.'],
    });
    return { notes: [note] };
  };
  for (const attempt of [
    async () => {
      throw Error('Interrupted');
    },
    async () => ({ notes: [{ ...note, evidence: 'token=CANARY_LEAK' }] }),
  ]) {
    await assert.rejects(collect(opts, attempt));
    assert.deepEqual(await readdir(tempDirectory), []);
  }
  assert.deepEqual(await collect(opts, invoke), {
    eligible: 1,
    processed: 1,
    written: 1,
  });
  assert.deepEqual(await readdir(tempDirectory), []);
  const day = '2026-11-12',
    name = (await readdir(join(inbox, day)))[0];
  const body = await readFile(join(inbox, day, name), 'utf8');
  assert.ok(noteFile(day, name, body));
  assert.doesNotMatch(body, /end-of-long-message|CANARY/);
  assert.equal((await collect(opts, invoke)).written, 0);
  assert.equal(calls, 1);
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
  const teamHead = await git(remote, ['rev-parse', 'main']);
  for (const sensitive of [
    'GH_TOKEN=CANARY_SECRET',
    '192.0.2.13',
    'Authorization: private',
  ]) {
    const modified = body.replace(note.evidence, sensitive);
    assert.equal(noteFile(day, name, modified), false);
    await writeFile(join(inbox, day, name), modified);
    await assert.rejects(
      syncNotes({ inbox, remote, branch: 'main' }),
      /Unexpected note format/,
    );
  }
  assert.equal(await git(remote, ['rev-parse', 'main']), teamHead);
});
