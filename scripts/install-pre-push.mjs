import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  atomicJson,
  command,
  isMain,
  readJson,
} from '../src/ingest/common.mjs';
import { validateSyncTarget } from './sync-notes.mjs';

const worker = fileURLToPath(new URL('./pre-push-worker.mjs', import.meta.url));
const hookName = 'pr-review-cc-memory';
const shellPath = (path) =>
  process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
const quote = (path) => "'" + shellPath(path).replaceAll("'", "'\"'\"'") + "'";
const events =
  'applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge pre-push pre-receive update proc-receive post-receive post-update reference-transaction push-to-checkout pre-auto-gc post-rewrite sendemail-validate fsmonitor-watchman p4-changelist p4-prepare-changelist p4-post-changelist p4-pre-submit post-index-change'.split(
    ' ',
  );

// Older Git only supports a hook directory. Preserve installed hook files,
// including versioned/shared hooks, by forwarding from our private directory.
async function legacyHooks(repo, overlay, prior, dispatch) {
  let entries;
  try {
    entries = await readdir(resolve(repo, prior));
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    entries = [];
  }
  for (const name of new Set([
    ...events,
    ...entries.filter((e) => !e.endsWith('.sample')),
  ])) {
    if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') continue;
    const path = join(overlay, name),
      old = join(prior, name);
    if (name !== 'pre-push' && isAbsolute(prior)) {
      // Git's executable check follows even a dangling link if the original
      // hook is added later. No shell is started for absent traditional hooks.
      try {
        await symlink(old, path, 'file');
        continue;
      } catch (error) {
        if (error.code === 'EEXIST' && (await lstat(path)).isSymbolicLink())
          continue;
        if (!['EPERM', 'EACCES', 'EEXIST'].includes(error.code)) throw error;
      }
    }
    const original = quote(isAbsolute(old) ? old : './' + old);
    await writeFile(
      path,
      '#!/bin/sh\n' +
        (name === 'pre-push' ? dispatch + '\n' : '') +
        'if test -f ' +
        original +
        ' && test -x ' +
        original +
        '; then exec ' +
        original +
        ' "$@"; fi\nexit 0\n',
      { mode: 0o755 },
    );
    await chmod(path, 0o755);
  }
  return overlay;
}

export async function configurePrePush(opts) {
  const cwd = resolve(opts.repo);
  const git = (...args) => command('git', ['-C', cwd, ...args]);
  const read = async (...args) => {
    try {
      return (await git('config', ...args)).trimEnd();
    } catch (error) {
      if (error.code === 1) return null;
      throw error;
    }
  };
  const repo = await realpath(
    (await git('rev-parse', '--show-toplevel')).trimEnd(),
  );
  const gitDir = (await git('rev-parse', '--absolute-git-dir')).trimEnd();
  const state = join(gitDir, 'pr-review-cc-memory'),
    record = join(state, 'registration.json');
  const scope =
    (await read('--bool', '--get', 'extensions.worktreeConfig')) === 'true'
      ? '--worktree'
      : '--local';
  const key = 'hook.' + hookName;
  const saved = await readJson(record);
  if (opts.uninstall) {
    await rm(join(state, 'enabled'), { force: true });
    if (!saved) return { installed: false, state };
    if (saved.mode === 'named') {
      const current = await read(scope, '--get', key + '.command');
      const events = await read(scope, '--get-all', key + '.event');
      if (
        (current && current !== saved.command) ||
        (events && events !== 'pre-push')
      )
        throw Error(
          'The named hook changed after installation; its configuration was preserved.',
        );
      if (events !== null)
        await git('config', scope, '--unset-all', key + '.event');
      if (current) await git('config', scope, '--unset-all', key + '.command');
    } else if (
      (await read(scope, '--get', 'core.hooksPath')) === saved.overlay
    ) {
      if (saved.previousLocal === null)
        await git('config', scope, '--unset-all', 'core.hooksPath');
      else
        await git(
          'config',
          scope,
          '--replace-all',
          'core.hooksPath',
          saved.previousLocal,
        );
    }
    await atomicJson(record, null);
    return { installed: false, state };
  }
  validateSyncTarget(opts.remote, opts.branch);
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(opts.handle ?? ''))
    throw Error('Expected --handle <team Git handle>');
  const intervalMinutes = Number(opts['interval-minutes'] ?? 360),
    limit = Number(opts.limit ?? 20);
  if (
    !Number.isSafeInteger(intervalMinutes) ||
    intervalMinutes < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    throw Error('--interval-minutes and --limit must be positive integers');
  const remote = /^(?:[a-z][\w+.-]*:\/\/|(?![a-z]:[\\/])[^/\\:]+:)/i.test(
    opts.remote,
  )
    ? opts.remote
    : resolve(opts.remote);
  const config = {
    repo,
    remote,
    branch: opts.branch,
    handle: opts.handle,
    intervalMinutes,
    limit,
    sessions: resolve(
      opts.sessions ??
        join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions'),
    ),
  };
  await mkdir(state, { recursive: true, mode: 0o700 });
  const stamp = quote(join(state, 'next-run.json'));
  const marker = quote(join(state, 'enabled'));
  const log = quote(join(state, 'worker.log'));
  const start = [process.execPath, worker, state].map(quote).join(' ');
  // Most Git-for-Windows shells supply EPOCHSECONDS. Dash uses date on cooldown.
  // The final no-op receives any arguments Git appends to a named command.
  const dispatch = `if test "\${CC_MEMORY_HOOK_WORKER:-}" != 1 && test -f ${marker}; then
  if test -r ${stamp} && IFS= read -r cc_next < ${stamp} && test "$cc_next" -gt "\${EPOCHSECONDS:-$(date +%s)}" 2>/dev/null; then :
  else
    ( ${start} || printf '%s\\n' '{"status":"failed","stage":"launcher-entry"}' >> ${log} ) </dev/null >/dev/null 2>&1 &
  fi
fi
:`;
  const mode =
    saved?.mode ??
    ((await git('help', '--config')).includes('hook.<friendly-name>.event')
      ? 'named'
      : 'directory');
  if (mode === 'named') {
    const current = await read('--get', key + '.command');
    const events = await read('--get-all', key + '.event');
    if (
      (current && current !== saved?.command) ||
      (events !== null && (!saved || events !== 'pre-push'))
    )
      throw Error('An existing hook already uses the name ' + hookName);
    if ((await read('--bool', '--get', key + '.enabled')) === 'false')
      throw Error(
        'The named hook ' + hookName + ' is disabled in Git configuration',
      );
    await atomicJson(join(state, 'config.json'), config);
    await atomicJson(record, { mode, command: dispatch });
    await git('config', scope, '--replace-all', key + '.command', dispatch);
    await git('config', scope, '--replace-all', key + '.event', 'pre-push');
  } else {
    const previousLocal = saved
      ? saved.previousLocal
      : await read(scope, '--get', 'core.hooksPath');
    const prior =
      saved?.prior ??
      (await read('--path', '--get', 'core.hooksPath')) ??
      (
        await git('rev-parse', '--path-format=absolute', '--git-path', 'hooks')
      ).trimEnd();
    if (
      saved &&
      (await read(scope, '--get', 'core.hooksPath')) !== saved.overlay
    )
      throw Error(
        'The active hooks directory changed. Run --uninstall before reconfiguring.',
      );
    const overlay = saved?.overlay ?? (await mkdtemp(join(state, 'hooks-')));
    await legacyHooks(repo, overlay, prior, dispatch);
    await atomicJson(join(state, 'config.json'), config);
    await atomicJson(record, { mode, prior, previousLocal, overlay });
    await git('config', scope, '--replace-all', 'core.hooksPath', overlay);
  }
  await writeFile(join(state, 'enabled'), '1\n', { mode: 0o600 });
  return { installed: true, state };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      handle: { type: 'string' },
      remote: { type: 'string' },
      branch: { type: 'string', default: 'main' },
      sessions: { type: 'string' },
      'interval-minutes': { type: 'string' },
      limit: { type: 'string' },
      uninstall: { type: 'boolean' },
    },
  });
  if (!values.repo) throw Error('Expected --repo <development checkout>');
  const result = await configurePrePush(values);
  console.log(
    (result.installed ? 'Installed' : 'Disabled') +
      ' background collection. Local state: ' +
      result.state,
  );
}
