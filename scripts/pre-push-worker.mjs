import { spawn } from 'node:child_process';
import { access, appendFile, mkdir, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicJson, isMain, readJson } from '../src/ingest/common.mjs';

async function enabled(state) {
  try {
    await access(join(state, 'enabled'));
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const log = (state, entry) =>
  appendFile(
    join(state, 'worker.log'),
    JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n',
    { mode: 0o600 },
  );
// Child stderr and paths can contain private URLs, credentials or conversation text.
function failure(stage, error) {
  const result = { status: 'failed', stage };
  if (/^[A-Z][A-Z_0-9]{1,30}$/.test(error.code)) result.code = error.code;
  if (Number.isSafeInteger(error.code)) result.exitCode = error.code;
  const modelFailure =
    /^Codex (quota|authentication|output schema|model unavailable|execution) failed \(/.exec(
      error.message,
    );
  if (modelFailure) result.reason = modelFailure[1];
  else if (/^Append-only note conflict/.test(error.message))
    result.reason = 'append-only conflict';
  else if (
    /^Unexpected note format|^Distilled note failed|^Invalid number of distilled notes/.test(
      error.message,
    )
  )
    result.reason = 'note validation';
  return result;
}

/** A process exit releases SQLite's writer lock, including mid-model-call crashes. */
export async function runWorker(state, actions) {
  if (!(await enabled(state))) return;
  const config = await readJson(join(state, 'config.json'));
  if (!config)
    throw Object.assign(Error('Missing worker configuration'), {
      code: 'ENOENT',
    });
  if ((await realpath(process.cwd())) !== (await realpath(config.repo))) return;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(state, 'worker.sqlite'));
  let stage = 'collect';
  const started = Date.now();
  try {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (error.errcode === 5) return;
      throw error;
    }
    const stamp = join(state, 'next-run.json');
    if (started / 1000 < (await readJson(stamp)) || !(await enabled(state)))
      return;
    const inbox = join(state, 'inbox');
    let result;
    try {
      await log(state, { status: 'started' });
      const collector = actions ?? (await import('./collect-codex-notes.mjs'));
      await mkdir(inbox, { recursive: true, mode: 0o700 });
      const { eligible, processed, written } = await collector.collect({
        repo: config.repo,
        handle: config.handle,
        sessions: config.sessions,
        limit: config.limit,
        inbox,
      });
      stage = 'sync';
      if (!(await enabled(state))) {
        await log(state, { status: 'disabled', stage });
        return;
      }
      let added = 0;
      if ((await readdir(inbox)).length) {
        const synchronizer = actions ?? (await import('./sync-notes.mjs'));
        ({ added } = await synchronizer.syncNotes({
          inbox,
          remote: config.remote,
          branch: config.branch,
        }));
      }
      result = { status: 'succeeded', eligible, processed, written, added };
    } catch (error) {
      result = failure(stage, error);
    }
    await atomicJson(
      stamp,
      Math.ceil(started / 1000) + config.intervalMinutes * 60,
    );
    await log(state, { elapsedMs: Date.now() - started, ...result });
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

async function launch(state) {
  if (!(await enabled(state))) return;
  // Git exports repository-local settings when it launches hooks. Never let
  // them redirect collection or team Git writes into the business checkout.
  for (const key of Object.keys(process.env)) {
    if (
      /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|PREFIX|INDEX_FILE|INDEX_VERSION|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|IMPLICIT_WORK_TREE|GRAFT_FILE|SHALLOW_FILE|REPLACE_REF_BASE|NO_REPLACE_OBJECTS|CONFIG(?:_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+))?|INTERNAL_SUPER_PREFIX|QUARANTINE_PATH)$/i.test(
        key,
      )
    )
      delete process.env[key];
  }
  Object.assign(process.env, {
    CC_MEMORY_HOOK_WORKER: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  });
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), '--worker', state],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    },
  );
  await new Promise((ok, fail) => {
    child.once('error', fail);
    child.once('spawn', ok);
  });
  child.unref();
}

if (isMain(import.meta.url)) {
  const worker = process.argv[2] === '--worker';
  const state = process.argv[worker ? 3 : 2];
  try {
    if (worker) await runWorker(state);
    else await launch(state);
  } catch (error) {
    await log(state, failure(worker ? 'initialize' : 'launch', error));
  }
}
