import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, redact } from './common.mjs';

export const triageByteLimit = 140_000;

// A boundary falls between complete files. Even a single large file or a long
// set of thread roots must fit the model call without silently losing evidence.
export function batchRepairs(files, prompt, limit = triageByteLimit) {
  const fits = part => Buffer.byteLength(prompt(part)) <= limit;
  if (!fits([])) throw Error('Review threads alone exceed the bounded triage context');
  const parts = [];
  let part = [];
  for (const file of files) {
    if (!fits([file])) throw Error('Complete repair evidence exceeds the triage limit for ' + file.path);
    if (part.length && !fits([...part, file])) {
      parts.push(part);
      part = [];
    }
    part.push(file);
  }
  parts.push(part);
  return parts;
}

async function project(repo, base, head) {
  try {
    return (await git(repo, ['merge-tree', '--write-tree', base, head])).trim();
  } catch (error) {
    if (error.code !== 1) throw error;
    throw Error('Cannot attribute repairs: merge conflicts projecting ' + head + ' onto ' + base);
  }
}

async function changedFiles(repo, before, final, merged) {
  const options = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv'];
  const paths = (await git(repo, [...options, '--name-only', '-z', before, final, '--'])).split('\0').filter(Boolean);
  const sameTree = final === (await git(repo, ['rev-parse', merged + '^{tree}'])).trim();
  const files = [];
  for (const path of paths) {
    const patch = async to => redact(await git(repo, [...options, '--unified=2', before, to, '--', path]), {preserveMarkup:true});
    const finalPr = await patch(final);
    const retained = sameTree ? finalPr : await patch(merged);
    files.push({path, finalPr, merged: retained === finalPr ? 'same as finalPr' : retained});
  }
  return files;
}

// The two PR snapshots must be compared on the same destination-branch base.
// Keep synthetic merge objects in a temporary bare repository; refs, index and
// object storage in the user's checkout are never written.
export async function repairEvidenceBatches(source, reviewed, final, merged, prompt) {
  if (reviewed === final) return batchRepairs([], prompt);
  const parents = (await git(source, ['show', '-s', '--format=%P', merged])).trim().split(' ');
  if (parents.length !== 1 && (parents.length !== 2 || parents[1] !== final))
    throw Error('Cannot verify final PR head against merged commit parents');
  const base = parents[0];
  const repo = await mkdtemp(join(tmpdir(), 'cc-repair-evidence-'));
  try {
    await git(repo, ['init', '--bare', '--template=']);
    const objects = (await git(source, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'])).trimEnd();
    if (/[\r\n]/.test(objects)) throw Error('Invalid Git object directory');
    await writeFile(join(repo, 'objects/info/alternates'), objects + '\n');
    const before = await project(repo, base, reviewed);
    const after = await project(repo, base, final);
    if (parents.length === 1 && after !== (await git(repo, ['rev-parse', merged + '^{tree}'])).trim())
      throw Error('Cannot verify final PR snapshot against the single-parent merged tree');
    return batchRepairs(await changedFiles(repo, before, after, merged), prompt);
  } finally {
    await rm(repo, {recursive:true, force:true, maxRetries:4, retryDelay:150});
  }
}

export async function repairEvidence(repo, reviewed, final, merged) {
  const parts = await repairEvidenceBatches(repo, reviewed, final, merged, JSON.stringify);
  if (parts.length !== 1) throw Error('PR repair evidence exceeds one bounded triage context');
  return parts[0];
}
