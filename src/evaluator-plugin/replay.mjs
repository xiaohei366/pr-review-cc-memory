import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gitEnvironment } from '../codex.mjs';

const exec = promisify(execFile);
export const sha256 = (value) =>
  createHash('sha256').update(value).digest('hex');

export async function git(directory, args, signal) {
  const { stdout } = await exec(
    'git',
    [
      '--no-replace-objects',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.autocrlf=false',
      '-c',
      'protocol.file.allow=always',
      '-C',
      directory,
      ...args,
    ],
    {
      signal,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        ...process.env,
        ...gitEnvironment,
      },
    },
  );
  return stdout;
}

export function hasReviewEvidence(labels, requireConfirmed = false) {
  return labels.some(({kind}) => kind === 'confirmed_fix' || (!requireConfirmed && kind === 'unacted_critique'));
}

export function validateReplayCases(cases, requireConfirmed = false) {
  if (!Array.isArray(cases) || cases.length !== 3)
    throw Error('Expected exactly three held-out PR cases');
  const ids = new Set();
  for (const item of cases) {
    if (
      !/^[\w-]+$/.test(item.id) ||
      typeof item.id !== 'string' ||
      ids.has(item.id)
    )
      throw Error('Replay cases must have unique string ids');
    ids.add(item.id);
    if (
      ![item.baseSha, item.headSha].every((s) => /^[0-9a-f]{40}$/.test(s)) ||
      item.baseSha === item.headSha
    )
      throw Error('Expected distinct full pre-review SHAs for ' + item.id);
    if (!Array.isArray(item.labels)) throw Error('Invalid replay labels');
    const seen = new Set();
    for (const label of item.labels) {
      if (
        typeof label.id !== 'string' ||
        !label.id ||
        seen.has(label.id) ||
        !['confirmed_fix', 'unacted_critique', 'non_actionable'].includes(
          label.kind,
        ) ||
        !label.description?.trim() ||
        !label.path?.trim()
      )
        throw Error('Invalid replay label for ' + item.id);
      seen.add(label.id);
    }
    if (!hasReviewEvidence(item.labels, requireConfirmed))
      throw Error('Replay PR #' + item.id + ' requires ' +
        (requireConfirmed ? 'a confirmed fix' : 'an actionable inline review comment'));
  }
  if (!cases.some((c) => hasReviewEvidence(c.labels, true)))
    throw Error('A replay set with no confirmed fixes cannot measure recall');
}

export async function loadCases(path) {
  const raw = await readFile(path);
  const { cases } = JSON.parse(raw);
  validateReplayCases(cases);
  return { cases, digest: sha256(raw), raw };
}

export async function publicDiff(directory, item, signal) {
  const range = item.baseSha + '...' + item.headSha;
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  if (
    (
      await git(directory, ['merge-base', item.baseSha, item.headSha], signal)
    ).trim() !== item.baseSha
  )
    throw Error('Replay base must be the merge base of the pre-review head');
  const patch = await git(
    directory,
    [...args, '--unified=3', range, '--'],
    signal,
  );
  // A NUL ends the filename; any tab or newline after the two count fields belongs to the path.
  // --no-renames is shared with the patch above, so every record names exactly one file.
  const stat = await git(directory, [...args, '--numstat', '-z', range, '--'], signal);
  const paths = [];
  let changedLines = 0;
  for (const row of stat.split('\0').filter(Boolean)) {
    const match = /^(?:(\d+)\t(\d+)|-\t-)\t([\s\S]+)$/.exec(row);
    if (!match) throw Error('Invalid Git numstat record');
    paths.push(match[3]);
    if (match[1] !== undefined) changedLines += Number(match[1]) + Number(match[2]);
  }
  if (!patch.trim() || !paths.length) throw Error('Empty replay diff');
  return { patch, paths, changedLines };
}

export async function readSkill(directory) {
  if (!(await lstat(join(directory, 'SKILL.md'))).isFile())
    throw Error('Invalid skill entry');
  const docs = new Map([
    ['SKILL.md', await readFile(join(directory, 'SKILL.md'), 'utf8')],
  ]);
  let entries;
  try {
    entries = await readdir(join(directory, 'references'), {
      withFileTypes: true,
    });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = [];
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (!e.isFile() || !/^[a-z0-9-]+\.md$/.test(e.name))
      throw Error('Invalid reference filename in skill: ' + e.name);
    const path = 'references/' + e.name;
    docs.set(path, await readFile(join(directory, path), 'utf8'));
  }
  return {
    docs,
    digest: sha256(JSON.stringify([...docs])),
    bytes: [...docs.values()].reduce((n, s) => n + Buffer.byteLength(s), 0),
  };
}

export function routeSkill(docs, paths) {
  const index = docs.get('SKILL.md');
  const selected = new Map([['SKILL.md', index]]);
  for (const line of index.split('\n')) {
    const links = [...line.matchAll(/\]\((references\/[a-z0-9-]+\.md)\)/g)].map(
      (m) => m[1],
    );
    if (!links.length) continue;
    const prefixes = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    if (
      prefixes.some(
        (prefix) =>
          prefix === '*' ||
          paths.some((p) =>
            prefix.endsWith('/') ? p.startsWith(prefix) : p === prefix,
          ),
      )
    ) {
      for (const path of links) {
        if (!docs.has(path)) throw Error('Invalid skill reference ' + path);
        selected.set(path, docs.get(path));
      }
    }
  }
  return selected;
}

async function stripInstructions(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (
      e.isSymbolicLink() ||
      ['.git', '.codex', '.agents'].includes(e.name.toLowerCase())
    )
      await rm(path, { force: true, recursive: true });
    else if (e.isDirectory()) await stripInstructions(path);
  }
}

export async function withReviewTree(repo, headSha, docs, use, signal) {
  if (!/^[0-9a-f]{40}$/.test(headSha)) throw Error('Expected the pre-fix head SHA');
  const root = await mkdtemp(join(tmpdir(), 'cc-review-head-'));
  try {
    await git(root, ['init', '--quiet', '--template='], signal);
    await git(
      root,
      ['fetch', '--no-tags', '--no-recurse-submodules', '--depth=1', repo, headSha],
      signal,
    );
    await git(root, ['checkout', '--quiet', '--detach', headSha], signal);
    await stripInstructions(root);
    if (docs) {
      const skillRoot = join(root, '.cc-review-mounted-skill');
      await mkdir(skillRoot);
      for (const [path, text] of docs) {
        const dest = join(skillRoot, path);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, text, { flag: 'wx', mode: 0o444 });
      }
    }
    return await use(root);
  } finally {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 4,
      retryDelay: 200,
    });
  }
}
