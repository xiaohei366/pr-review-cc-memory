import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  atomicJson,
  command,
  digest,
  readJson,
} from '../src/ingest/common.mjs';

const repositoryPattern = /^[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*$/i;
const shaPattern = /^[0-9a-f]{40}$/;
const roleNames = ['learning', 'replay'];
const prId = (row) => row.repository.toLowerCase() + '#' + row.number;

function identity({ repository, number, mergeSha }) {
  if (
    !repositoryPattern.test(repository) ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !shaPattern.test(mergeSha)
  )
    throw Error(
      'Expected a merged PR identity with repository, number and merge SHA',
    );
  return { repository: repository.toLowerCase(), number, mergeSha };
}

function includes(rows, pr) {
  return rows.some(
    (row) => prId(pr) === prId(row) || row.mergeSha === pr.mergeSha,
  );
}

export function allows(roles, name, row) {
  return !includes(
    roles[name === 'learning' ? 'replay' : 'learning'],
    identity(row),
  );
}

// Record both keys, including additional same-role fork aliases of a merge.
export function reserve(roles, added) {
  const next = { learning: [...roles.learning], replay: [...roles.replay] };
  for (const name of roleNames) {
    for (const data of added[name]) {
      const row = identity(data);
      if (!allows(next, name, row))
        throw Error('PR already reserved for the opposite role: ' + prId(row));
      if (
        !next[name].some(
          (old) => prId(old) === prId(row) && old.mergeSha === row.mergeSha,
        )
      )
        next[name].push(row);
    }
  }
  return next;
}

function trainedPrs(ids, target) {
  return ids.flatMap((id) => {
    if (id.startsWith('inbox/')) return [];
    const match = /^([^#]+)#([1-9]\d*)$/.exec(id);
    if (!match || match[1].toLowerCase() !== target.toLowerCase())
      throw Error('Learning PR has no identity on the selected target');
    return [{ repository: target, number: Number(match[2]) }];
  });
}

export function collectionRoles(metadata, manifest, sources, target) {
  if (metadata.trainingRepository.toLowerCase() !== target.toLowerCase())
    throw Error('Prepared collection belongs to another training target');
  const replay = manifest.cases.map((c) => {
    const row = metadata.replay.find(
      (r) =>
        String(r.number) === c.id &&
        r.repository.toLowerCase() === metadata.repository.toLowerCase() &&
        r.headSha === c.headSha &&
        r.baseSha === c.baseSha,
    );
    if (!row)
      throw Error('Missing held-out PR identity for prepared case ' + c.id);
    return identity(row);
  });
  if (
    new Set(replay.map(prId)).size !== replay.length ||
    new Set(replay.map((r) => r.mergeSha)).size !== replay.length
  )
    throw Error('Duplicate held-out PR identity in the prepared cohort');
  const learning = trainedPrs(sources, target).map((pr) => {
    const row = metadata.learning.find((r) => prId(r) === prId(pr));
    if (!row) throw Error('Missing learning PR identity for ' + prId(pr));
    return identity(row);
  });
  return { learning, replay };
}

const empty = () => ({ learning: [], replay: [] });
const rolePath = (dir, target) =>
  join(dir, 'pr-roles-' + digest(target.toLowerCase()).slice(0, 12) + '.json');

export async function saveRoles(dir, target, roles) {
  await atomicJson(rolePath(dir, target), {
    version: 1,
    target: target.toLowerCase(),
    ...roles,
  });
}

async function dirs(path) {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function github(endpoint) {
  try {
    return JSON.parse(
      await command(process.env.GH_PATH || process.env.GH_BIN || 'gh', [
        'api',
        endpoint,
      ]),
    );
  } catch (error) {
    if (/HTTP 404/.test(error.stderr ?? '')) return undefined;
    throw error;
  }
}

// Older runs did not freeze repository / merge SHA in their replay manifests.
// Prefer the matching local collection. Otherwise identify the original PR by
// its globally unique review-comment ID and reviewed commit before backfilling.
async function legacyRoles(saved, shards, target, history, input, lookup) {
  const metadata = await readJson(join(input, 'collection.json'));
  const current = await readJson(join(input, 'replay.json'));
  const repos = new Set(
    [history, target, metadata?.repository].filter(Boolean),
  );
  const learning = [],
    replay = [];
  for (const pr of trainedPrs(
    shards.map((s) => s.id),
    target,
  )) {
    const cached = metadata?.learning.find((r) => prId(r) === prId(pr));
    const mergeSha =
      cached?.mergeSha ??
      (await lookup('repos/' + pr.repository + '/pulls/' + pr.number))
        ?.merge_commit_sha;
    learning.push(identity({ ...pr, mergeSha }));
  }
  for (const c of saved.cases) {
    const sameCase = current?.cases.some(
      (item) =>
        item.id === c.id &&
        item.baseSha === c.baseSha &&
        item.headSha === c.headSha &&
        item.labels.length === c.labels.length &&
        item.labels.every((label, index) => label.id === c.labels[index].id),
    );
    const cached =
      sameCase &&
      metadata?.replay.find(
        (r) =>
          String(r.number) === c.id &&
          r.headSha === c.headSha &&
          r.baseSha === c.baseSha,
      );
    if (cached) {
      replay.push(identity(cached));
      continue;
    }
    const cache = join(input, 'triage-cache');
    for (const owner of await dirs(cache))
      for (const repo of await dirs(join(cache, owner))) {
        if (repositoryPattern.test(owner + '/' + repo))
          repos.add(owner + '/' + repo);
      }
    const labelId = c.labels[0]?.id;
    if (!/^\d+$/.test(labelId) || !/^[1-9]\d*$/.test(c.id))
      throw Error('Missing historical review identity');
    let found;
    for (const repo of repos) {
      if (!repositoryPattern.test(repo))
        throw Error('Invalid historical repository');
      const comment = await lookup(
        'repos/' + repo + '/pulls/comments/' + labelId,
      );
      if (
        String(comment?.id) !== labelId ||
        (comment.original_commit_id ?? comment.commit_id) !== c.headSha
      )
        continue;
      const original =
        /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)$/.exec(
          comment.pull_request_url,
        );
      if (!original || original[2] !== c.id) continue;
      const pr = await lookup('repos/' + original[1] + '/pulls/' + c.id);
      found = identity({
        repository: original[1],
        number: Number(c.id),
        mergeSha: pr?.merge_commit_sha,
      });
      break;
    }
    if (!found)
      throw Error(
        'Cannot recover the repository for an old replay. Supply its original --history for migration.',
      );
    replay.push(found);
  }
  return { learning, replay };
}

export async function loadRoles(dir, target, history, lookup = github) {
  const stored = await readJson(rolePath(dir, target));
  if (stored) {
    if (stored.version !== 1 || stored.target !== target.toLowerCase())
      throw Error('Invalid target role ledger');
    return reserve(empty(), stored);
  }
  let roles = empty();
  const watermark = await readJson(
    join(
      dir,
      'watermark-' + digest(JSON.stringify(target)).slice(0, 12) + '.json',
    ),
  );
  const runs = await dirs(join(dir, 'runs'));
  if (watermark?.lastRun && !runs.includes(watermark.lastRun))
    throw Error(
      'Restore the saved run named by the watermark before migrating PR roles.',
    );
  for (const run of runs) {
    const folder = join(dir, 'runs', run),
      plan = await readJson(join(folder, 'source.json'));
    if (!plan) {
      if (watermark?.lastRun === run)
        throw Error('Cannot recover the run referenced by the watermark');
      continue;
    }
    if (plan.prRoles) {
      if (plan.target.toLowerCase() === target.toLowerCase())
        roles = reserve(roles, plan.prRoles);
      continue;
    }
    const result = await readJson(join(folder, 'result.json'));
    if (result && result.target.toLowerCase() !== target.toLowerCase())
      continue;
    const held = await readJson(join(folder, 'replay.json'));
    const recipe = parse(await readFile(join(folder, 'recipe.yaml'), 'utf8'));
    const shards = recipe.policy.config.shards;
    // A legacy failed run may have no result/target. Its frozen input digest
    // included the target along with the exact shard and replay manifests.
    const matches =
      digest(JSON.stringify([result?.target ?? target, shards, held])) ===
      plan.inputDigest;
    if (!matches) {
      if (result || watermark?.lastRun === run)
        throw Error('Historical run input digest changed');
      continue;
    }
    roles = reserve(
      roles,
      await legacyRoles(
        held,
        shards,
        target,
        history,
        join(dir, 'input'),
        lookup,
      ),
    );
  }
  return roles;
}
