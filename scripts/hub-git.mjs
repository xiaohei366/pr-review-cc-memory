import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { format } from 'prettier';
import {
  effectiveRoutes,
  nativeTopics,
  reviewProtocol,
  routesPath,
  skillRoot,
  trustedCore,
} from '../src/review-layout.mjs';
import { reviewBaseline, skillPath } from './review-baseline.mjs';
export { skillPath } from './review-baseline.mjs';

export const updateBranch = 'arsi/update-pr-review-skill';

export function command(program, args, opts = {}) {
  return execFileSync(program, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    timeout: 180000,
    ...opts,
  });
}

export async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + '\n', {
      flag: 'wx',
    });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export function github(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw Error('Expected owner/repository');
  const gh = (...args) => command(process.env.GH_PATH || 'gh', args);
  const api = (path) => JSON.parse(gh('api', path));
  return {
    defaultBranch: () => api('repos/' + repo).default_branch,
    open: () => {
      const head = encodeURIComponent(repo.split('/')[0] + ':' + updateBranch);
      const matches = api(
        'repos/' + repo + '/pulls?state=open&head=' + head,
      ).filter(
        (p) =>
          p.head.repo?.full_name.toLowerCase() === repo.toLowerCase() &&
          p.head.ref === updateBranch,
      );
      if (matches.length > 1) throw Error('Ambiguous automation PR');
      const pr = matches[0];
      return (
        pr && {
          number: pr.number,
          url: pr.html_url,
          headRefOid: pr.head.sha,
          baseRefName: pr.base.ref,
        }
      );
    },
    alreadyClosed: (sha, base) => {
      const head = encodeURIComponent(repo.split('/')[0] + ':' + updateBranch);
      return api(
        'repos/' +
          repo +
          '/pulls?state=closed&base=' +
          encodeURIComponent(base) +
          '&head=' +
          head +
          '&per_page=100',
      ).some(
        (p) =>
          p.head.sha === sha &&
          p.head.repo?.full_name.toLowerCase() === repo.toLowerCase(),
      );
    },
    writePr: (prior, base, body) => {
      const endpoint =
        'repos/' + repo + '/pulls' + (prior ? '/' + prior.number : '');
      const payload = { title: '[docs] Update the team PR review skill', body };
      if (!prior) Object.assign(payload, { head: updateBranch, base });
      command(
        process.env.GH_PATH || 'gh',
        [
          'api',
          '--method',
          prior ? 'PATCH' : 'POST',
          endpoint,
          '--input',
          '-',
          '--silent',
        ],
        { input: JSON.stringify(payload) },
      );
    },
  };
}

export async function sourceState(stateDir, repo) {
  const api = github(repo),
    base = api.defaultBranch(),
    pr = api.open();
  if (pr && pr.baseRefName !== base)
    throw Error('Automation PR targets a different base');
  const db = join(stateDir, 'target.git');
  await mkdir(db, { recursive: true });
  const git = (args, opts = {}) =>
    command(
      'git',
      ['--git-dir', db, '-c', 'core.hooksPath=/dev/null', ...args],
      opts,
    );
  git(['init', '--bare', '--quiet']);
  const remote = 'https://github.com/' + repo + '.git';
  const get = (ref) =>
    git(['ls-remote', '--heads', remote, 'refs/heads/' + ref])
      .trim()
      .split(/\s/)[0];
  const oldBranch = get(updateBranch),
    trustedSha = get(base),
    parent = pr ? pr.headRefOid : trustedSha;
  if (!trustedSha || !parent || (pr && parent !== oldBranch))
    throw Error('PR or branch moved during fetch');
  const refs = [[base, trustedSha]];
  if (pr) refs.push([updateBranch, parent]);
  for (const [ref, expected] of refs) {
    git(['fetch', '--no-tags', remote, 'refs/heads/' + ref]);
    if (git(['rev-parse', 'FETCH_HEAD']).trim() !== expected)
      throw Error('Source changed during fetch: ' + ref);
  }
  return {
    repo,
    api,
    git,
    remote,
    base,
    trustedSha,
    parent,
    oldBranch,
    pr,
    get,
  };
}

export async function materializeIncumbent(git, files, dest) {
  await mkdir(dest, { recursive: true });
  for (const file of files) {
    const path = join(dest, skillPath(file.path));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      git(['cat-file', 'blob', file.blob], { encoding: 'buffer' }),
    );
  }
}

export async function publishSkill(source, files, id, body, stateDir, plan) {
  const { git, api, repo, base, remote } = source;
  if (plan?.reviewProtocol !== reviewProtocol || !plan.trustedSha)
    throw Error(
      'Publication requires a measurement with the current review Skill protocol.',
    );
  const { parent, oldBranch, prNumber: originalPr, trustedSha } = plan;
  if (plan.base !== base)
    throw Error('Default branch changed during evaluation');
  if (
    !files.some((f) => f.path === 'SKILL.md') ||
    new Set(files.map((f) => skillPath(f.path))).size !== files.length
  )
    throw Error('Invalid promoted skill tree');
  const baseline = reviewBaseline(git, trustedSha, parent);
  const index = Buffer.from(
    files.find((file) => file.path === 'SKILL.md').base64,
    'base64',
  ).toString('utf8');
  if (trustedCore(index) !== trustedCore(baseline.trustedEntry))
    throw Error('Selected skill replaces the trusted review protocol');
  const routes = effectiveRoutes(baseline.context.routes, index);
  const retained = new Set(
    nativeTopics(baseline.context.routes).map(
      (topic) => 'references/' + topic + '.md',
    ),
  );
  const deleted = baseline.files.filter(
    (prior) => !files.some((file) => file.path === prior.path),
  );
  if (deleted.some((file) => retained.has(file.path)))
    throw Error('Selected skill removes a native review topic.');
  const liveBase = source.get(base);
  if (liveBase !== trustedSha) {
    git(['fetch', '--no-tags', remote, 'refs/heads/' + base]);
    const relevantPaths = [
      skillRoot,
      routesPath,
      'AGENTS.md',
      ...baseline.context.routes.flatMap((row) => row.documents),
    ];
    if (
      !liveBase ||
      git(['rev-parse', 'FETCH_HEAD']).trim() !== liveBase ||
      git([
        'diff',
        '--name-only',
        trustedSha,
        liveBase,
        '--',
        ...relevantPaths,
      ]).trim()
    )
      throw Error('Trusted review inputs changed during evaluation');
  }
  const dir = await mkdtemp(join(stateDir, 'publish-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    git(['read-tree', parent], { env });
    if (deleted.length) {
      const removals = deleted
        .map(
          (file) =>
            '0 ' + '0'.repeat(40) + '\t' + skillRoot + '/' + file.path + '\0',
        )
        .join('');
      git(['update-index', '-z', '--index-info'], { env, input: removals });
    }
    const stage = (path, input) => {
      const blob = git(['hash-object', '-w', '--stdin'], { input }).trim();
      git(
        ['update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + path],
        { env },
      );
    };
    for (const file of files)
      stage(skillRoot + '/' + file.path, Buffer.from(file.base64, 'base64'));
    const priorRoutes = JSON.parse(git(['show', parent + ':' + routesPath]));
    if (!isDeepStrictEqual(priorRoutes, routes))
      stage(
        routesPath,
        await format(JSON.stringify(routes), { parser: 'json' }),
      );
    const tree = git(['write-tree'], { env }).trim();
    if (tree === git(['rev-parse', parent + '^{tree}']).trim())
      throw Error('Selected skill has the same tree as the incumbent');
    const title = '[docs] Update team review skill from ' + id;
    const ref = 'refs/heads/' + updateBranch;
    // A completed push can precede a lost response or an interrupted PR creation.
    const current = source.get(updateBranch);
    const open = api.open();
    const recovered = current !== oldBranch;
    if (recovered) {
      if (!current) throw Error('Automation branch removed during evaluation');
      git(['fetch', '--no-tags', remote, ref]);
      const identity = git([
        'show',
        '-s',
        '--format=%H%x00%P%x00%T%x00%s',
        'FETCH_HEAD',
      ])
        .trimEnd()
        .split('\0');
      if (
        identity[0] !== current ||
        identity[1] !== parent ||
        identity[2] !== tree ||
        identity[3] !== title
      )
        throw Error('Automation branch changed during evaluation');
    }
    if (
      (originalPr && open?.number !== originalPr) ||
      (open &&
        ((!originalPr && !recovered) ||
          open.headRefOid !== current ||
          (open.baseRefName && open.baseRefName !== base))) ||
      (!open && source.get(base) !== parent)
    )
      throw Error('Incumbent or automation PR changed during evaluation');
    if (recovered && !open && api.alreadyClosed?.(current, base))
      throw Error('The update PR for this experiment was closed');
    const head = recovered
      ? current
      : git(['commit-tree', tree, '-p', parent, '-m', title]).trim();
    if (!recovered)
      git([
        'push',
        '--force-with-lease=' + ref + ':' + oldBranch,
        remote,
        head + ':' + ref,
      ]);
    const fileActions = { A: 'Added', M: 'Updated', D: 'Removed' };
    const changes = git([
      'diff',
      '--name-status',
      '--no-renames',
      parent,
      tree,
      '--',
      skillRoot,
      routesPath,
    ])
      .trimEnd()
      .split('\n')
      .map((entry) => {
        const [status, path] = entry.split('\t');
        return `- ${fileActions[status]} \`${path}\``;
      });
    api.writePr(
      open,
      base,
      [body, '## Skill files', changes.join('\n')].join('\n\n'),
    );
    const updated = api.open();
    if (updated?.headRefOid !== head)
      throw Error('Could not verify published skill head for ' + repo);
    return { url: updated.url, head };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
