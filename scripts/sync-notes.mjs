import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { git, isMain, redactConversationText } from '../src/ingest/common.mjs';

export function noteFile(day, file, body) {
  const m = /^([a-z0-9][a-z0-9-]{0,38})-([a-f0-9]{16})\.md$/.exec(file);
  if (
    !m ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    body.length > 7000 ||
    body.includes('\r')
  )
    return false;
  const header =
    '# Candidate review notes\n\nSource: Codex session ' +
    m[2] +
    ' (' +
    day +
    ').\n\n';
  if (!body.startsWith(header)) return false;
  const sections = body
    .slice(header.length)
    .trimEnd()
    .split(/\n\n(?=## )/);
  return (
    sections.length >= 1 &&
    sections.length <= 2 &&
    sections.every((section) => {
      const fields =
        /^## ([^\n]+)\n\n- Check: ([^\n]+)\n- Exception: ([^\n]+)\n- Evidence: ([^\n]+)$/.exec(
          section,
        );
      return (
        fields &&
        fields
          .slice(1)
          .every(
            (v) =>
              v.length <= 600 &&
              v.trim() &&
              v === redactConversationText(v) &&
              !/[<>@]|\]\(/.test(v),
          )
      );
    })
  );
}
async function safeDirectory(dir) {
  try {
    const entry = await lstat(dir);
    if (!entry.isDirectory() || entry.isSymbolicLink())
      throw new Error('Team inbox is not a regular directory.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(dir);
  }
}
export function validateSyncTarget(remote, branch) {
  if (
    !remote ||
    remote.startsWith('-') ||
    /[\r\n]/.test(remote) ||
    /:\/\/[^/]*@/.test(remote)
  )
    throw new Error('Supply a team Git remote without embedded credentials.');
  if (!/^[A-Za-z0-9][\w/-]*$/.test(branch) || branch.includes('..'))
    throw new Error('Expected a team branch name.');
}

export async function syncNotes({ inbox, remote, branch }) {
  validateSyncTarget(remote, branch);
  const tmp = await mkdtemp(join(tmpdir(), 'cc-memory-sync-'));
  try {
    const repo = join(tmp, 'team');
    await git(tmp, [
      'clone',
      '--config',
      'core.autocrlf=false',
      '--single-branch',
      '--branch',
      branch,
      '--',
      remote,
      repo,
    ]);
    await safeDirectory(join(repo, 'inbox'));
    const paths = [];
    for (const d of await readdir(inbox, { withFileTypes: true })) {
      if (!d.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(d.name)) continue;
      const dest = join(repo, 'inbox', d.name);
      await safeDirectory(dest);
      for (const f of await readdir(join(inbox, d.name), {
        withFileTypes: true,
      })) {
        if (!f.isFile() || !f.name.endsWith('.md')) continue;
        const src = await readFile(join(inbox, d.name, f.name), 'utf8');
        if (!noteFile(d.name, f.name, src))
          throw new Error(
            'Unexpected note format in inbox; only collector output can sync.',
          );
        const out = join(dest, f.name);
        try {
          const entry = await lstat(out);
          if (
            !entry.isFile() ||
            entry.isSymbolicLink() ||
            (await readFile(out, 'utf8')) !== src
          )
            throw new Error('Append-only note conflict.');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await writeFile(out, src, { flag: 'wx' });
          paths.push('inbox/' + d.name + '/' + f.name);
        }
      }
    }
    if (!paths.length) return { added: 0 };
    await git(repo, ['add', '--', ...paths]);
    await git(repo, [
      'commit',
      '-m',
      '[docs] Add distilled coding-session review notes',
    ]);
    await git(repo, ['pull', '--rebase', 'origin', branch]);
    try {
      await git(repo, ['push', 'origin', 'HEAD:refs/heads/' + branch]);
    } catch (error) {
      await git(repo, ['fetch', 'origin', branch]);
      const sent = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      const seen = (await git(repo, ['merge-base', sent, 'FETCH_HEAD'])).trim();
      if (sent !== seen) {
        if (
          !/non-fast-forward|fetch first|\[rejected\]/i.test(error.stderr ?? '')
        )
          throw error;
        await git(repo, ['rebase', 'FETCH_HEAD']);
        await git(repo, ['push', 'origin', 'HEAD:refs/heads/' + branch]);
      }
    }
    return { added: paths.length };
  } finally {
    await rm(tmp, { force: true, recursive: true, maxRetries: 3 });
  }
}
if (isMain(import.meta.url)) {
  const { values: v } = parseArgs({
    options: {
      inbox: { type: 'string', default: 'inbox' },
      remote: { type: 'string' },
      branch: { type: 'string', default: 'main' },
    },
  });
  console.log(JSON.stringify(await syncNotes(v)));
}
