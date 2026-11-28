import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { atomicJson, command } from '../src/ingest/common.mjs';
import { runWorker } from '../scripts/pre-push-worker.mjs';

const installer = fileURLToPath(
  new URL('../scripts/install-pre-push.mjs', import.meta.url),
);
const worker = fileURLToPath(
  new URL('../scripts/pre-push-worker.mjs', import.meta.url),
);
const entries = (text) =>
  text
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x));
const identity = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cc-memory-hook-'));
  t.after(() =>
    rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }),
  );
  return dir;
}
async function until(read, test) {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    try {
      const value = await read();
      if (test(value)) return value;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await delay(50);
  }
  throw Error('The detached worker did not finish');
}

test('installed pre-push preserves existing hooks and asynchronously syncs validated notes to the team Git repository', async (t) => {
  const root = await temp(t),
    repo = join(root, 'business'),
    team = join(root, 'team.git'),
    remote = join(root, 'business.git'),
    sessions = join(root, 'sessions');
  const env = { ...process.env, ...identity };
  const git = (dir, args, extra = {}) =>
    command('git', ['-C', dir, ...args], { env: { ...env, ...extra } });
  await mkdir(sessions);
  await git(root, ['init', '--quiet', '--bare', team]);
  await git(root, ['init', '--quiet', '--bare', remote]);
  await git(root, ['init', '--quiet', '-b', 'main', repo]);
  await git(repo, [
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'fixture',
  ]);
  await git(repo, ['push', '--quiet', team, 'main']);
  await git(repo, ['remote', 'add', 'origin', remote]);
  const originalDir = join(repo, '.git', "existing hooks 'private'"),
    original = join(originalDir, 'pre-push');
  await mkdir(originalDir);
  const script =
    '#!/bin/sh\nprintf "%s\\n" "$@" >.git/test-hook-args\ncat >.git/test-hook-stdin\nif test -f .git/reject-push; then exit 17; fi\n';
  await writeFile(original, script, { mode: 0o755 });
  await chmod(original, 0o755);
  await git(repo, ['config', 'core.hooksPath', originalDir]);
  const invoke = (...args) =>
    command(process.execPath, [installer, '--repo', repo, ...args], { env });
  const options = [
    '--handle',
    'fixture',
    '--remote',
    team,
    '--sessions',
    sessions,
  ];
  await invoke(...options);
  await invoke(...options);
  const state = join(repo, '.git', 'pr-review-cc-memory'),
    day = '2026-11-01',
    id = '1234567890abcdef',
    name = 'fixture-' + id + '.md';
  const note =
    '# Candidate review notes\n\nSource: Codex session ' +
    id +
    ' (' +
    day +
    ').\n\n## Recovery checks\n\n- Check: Check the retry owner.\n- Exception: Fresh runs own their leases.\n- Evidence: A prior retry lost a lease.\n';
  await mkdir(join(state, 'inbox', day), { recursive: true });
  await writeFile(join(state, 'inbox', day, name), note);
  await git(repo, ['push', '--quiet', 'origin', 'main']);
  const log = await until(
    () => readFile(join(state, 'worker.log'), 'utf8'),
    (x) => entries(x).some((row) => row.status === 'succeeded'),
  );
  assert.equal(entries(log).at(-1).added, 1);
  assert.equal(
    await git(team, ['show', 'main:inbox/' + day + '/' + name]),
    note,
  );
  assert.equal(
    (await git(remote, ['ls-tree', '--name-only', '-r', 'main'])).trim(),
    '',
  );
  assert.match(
    await readFile(join(repo, '.git/test-hook-stdin'), 'utf8'),
    /^refs\/heads\/main [0-9a-f]+ refs\/heads\/main /,
  );
  assert.equal(
    (await readFile(join(repo, '.git/test-hook-args'), 'utf8')).split('\n')[0],
    'origin',
  );
  await writeFile(join(repo, '.git/reject-push'), '');
  await git(repo, [
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'second',
  ]);
  await assert.rejects(git(repo, ['push', 'origin', 'main']));
  assert.notEqual(
    await git(repo, ['rev-parse', 'main']),
    await git(remote, ['rev-parse', 'main']),
  );
  assert.equal(await readFile(original, 'utf8'), script);
  await invoke('--uninstall');
  assert.equal(
    (await git(repo, ['config', '--get', 'core.hooksPath'])).trim(),
    originalDir,
  );
  await assert.rejects(git(repo, ['push', 'origin', 'main']));
  assert.equal(await readFile(join(state, 'worker.log'), 'utf8'), log);
});

test('a concurrent worker exits, after failure attempts throttle and local logs contain only status/counts', async (t) => {
  const state = await temp(t);
  await writeFile(join(state, 'enabled'), '1\n');
  await atomicJson(join(state, 'config.json'), {
    repo: process.cwd(),
    sessions: state,
    handle: 'fixture',
    branch: 'main',
    remote: state,
    limit: 1,
    intervalMinutes: 60,
  });
  let begin,
    finish,
    count = 0;
  const running = new Promise((ok) => (begin = ok)),
    continued = new Promise((ok) => (finish = ok));
  const actions = {
    collect: async () => {
      count++;
      begin();
      await continued;
      throw Error('Codex authentication failed (PRIVATE_SESSION_CANARY)');
    },
  };
  const first = runWorker(state, actions);
  await running;
  assert.equal(await runWorker(state, actions), undefined);
  finish();
  assert.deepEqual(await first, {
    status: 'failed',
    stage: 'collect',
    reason: 'authentication',
  });
  assert.equal(await runWorker(state, actions), undefined);
  assert.equal(count, 1);
  const log = await readFile(join(state, 'worker.log'), 'utf8');
  assert.doesNotMatch(log, /PRIVATE_SESSION_CANARY/);
  assert.deepEqual(
    entries(log).map((e) => e.status),
    ['started', 'failed'],
  );
});

test('disable before launch or before sync prevents delivery and initialization errors stay local', async (t) => {
  const state = await temp(t),
    marker = join(state, 'enabled'),
    log = join(state, 'worker.log');
  await command(process.execPath, [worker, state]);
  await command(process.execPath, [worker, '--worker', state]);
  await assert.rejects(readFile(log), { code: 'ENOENT' });
  await writeFile(marker, '1\n');
  await command(process.execPath, [worker, '--worker', state]);
  assert.deepEqual(
    entries(await readFile(log, 'utf8')).map(({ status, stage, code }) => ({
      status,
      stage,
      code,
    })),
    [{ status: 'failed', stage: 'initialize', code: 'ENOENT' }],
  );
  await atomicJson(join(state, 'config.json'), {
    repo: process.cwd(),
    intervalMinutes: 60,
  });
  await runWorker(state, {
    collect: async ({ inbox }) => {
      await writeFile(join(inbox, 'note'), 'fixture');
      await rm(marker);
      return { eligible: 1, processed: 1, written: 1 };
    },
    syncNotes: () => assert.fail('disabled worker synchronized'),
  });
  assert.equal(entries(await readFile(log, 'utf8')).at(-1).status, 'disabled');
  await assert.rejects(readFile(join(state, 'next-run.json')), {
    code: 'ENOENT',
  });
});

test(
  'pre-push wall time includes Git dispatch and a real background Node worker',
  { skip: process.env.CC_MEMORY_HOOK_BENCH !== '1' },
  async (t) => {
    const root = await temp(t),
      repo = join(root, 'project'),
      sessions = join(root, 'sessions');
    await mkdir(sessions);
    await command('git', ['init', '--quiet', repo]);
    await command(process.execPath, [
      installer,
      '--repo',
      repo,
      '--handle',
      'fixture',
      '--remote',
      join(root, 'unused-local-team.git'),
      '--sessions',
      sessions,
    ]);
    const log = join(repo, '.git/pr-review-cc-memory/worker.log');
    const disabled = [
      '-c',
      'core.hooksPath=' + join(root, 'empty-hooks'),
      '-c',
      'hook.pr-review-cc-memory.enabled=false',
    ];
    const run = (extra = [], env = process.env) =>
      command(
        'git',
        [
          '-C',
          repo,
          ...extra,
          'hook',
          'run',
          '--ignore-missing',
          'pre-push',
          '--',
          'origin',
          'local',
        ],
        { env },
      );
    await run([], { ...process.env, CC_MEMORY_HOOK_WORKER: '1' });
    await delay(200);
    await assert.rejects(readFile(log), { code: 'ENOENT' });
    const stamp = join(repo, '.git/pr-review-cc-memory/next-run.json');
    const ms = async (op) => {
      const before = performance.now();
      await op();
      return performance.now() - before;
    };
    const median = (values) =>
      values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
    const activation = [],
      cooldown = [],
      baseline = [],
      startLag = [],
      addedActive = [],
      addedCooldown = [],
      hookActive = [],
      hookCooldown = [];
    async function timeHook(trace, samples) {
      const total = await ms(() =>
        run([], { ...process.env, GIT_TRACE2_EVENT: trace }),
      );
      const rows = entries(await readFile(trace, 'utf8'));
      const hook = rows.find(
        (e) =>
          e.event === 'child_start' &&
          e.child_class === 'hook' &&
          e.hook_name === 'pre-push',
      );
      assert.ok(hook, 'Git Trace2 recorded the real pre-push child');
      const exit = rows.find(
        (e) =>
          e.event === 'child_exit' &&
          e.sid === hook.sid &&
          e.child_id === hook.child_id,
      );
      samples.push(exit.t_rel * 1000);
      return total;
    }
    for (let i = 0; i < 9; i++) {
      const noHook = await ms(() =>
        run(disabled, {
          ...process.env,
          GIT_TRACE2_EVENT: join(root, 'trace-baseline-' + i),
        }),
      );
      baseline.push(noHook);
      await rm(stamp, { force: true });
      const start = Date.now(),
        active = await timeHook(join(root, 'trace-active-' + i), hookActive);
      const rows = await until(
        () => readFile(log, 'utf8'),
        (x) =>
          entries(x).filter((row) => row.status === 'succeeded').length ===
          i + 1,
      );
      activation.push(active);
      startLag.push(
        Date.parse(
          entries(rows)
            .filter((row) => row.status === 'started')
            .at(-1).at,
        ) - start,
      );
      const warm = await timeHook(
        join(root, 'trace-cooldown-' + i),
        hookCooldown,
      );
      cooldown.push(warm);
      addedActive.push(active - noHook);
      addedCooldown.push(warm - noHook);
      await delay(120);
    }
    const distribution = (values) => ({
      min: Math.round(Math.min(...values)),
      median: Math.round(median(values)),
      max: Math.round(Math.max(...values)),
    });
    t.diagnostic(
      JSON.stringify({
        samples: activation.length,
        unit: 'ms',
        gitOnly: distribution(baseline),
        trigger: distribution(activation),
        cooldown: distribution(cooldown),
        incrementalTrigger: distribution(addedActive),
        incrementalCooldown: distribution(addedCooldown),
        gitTraceHookTrigger: distribution(hookActive),
        gitTraceHookCooldown: distribution(hookCooldown),
        backgroundWorkerStart: distribution(startLag),
      }),
    );
    assert(
      [addedActive, addedCooldown, hookActive, hookCooldown].every(
        (samples) => median(samples) < 100,
      ),
      'Hook overhead must have a median under 100 ms',
    );
  },
);
