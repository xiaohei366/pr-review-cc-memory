import { isDeepStrictEqual } from 'node:util';
import {
  effectiveRoutes,
  referenceTopic,
  routesPath,
  skillRoot,
  trustedCore,
} from '../src/review-layout.mjs';

export function skillPath(path) {
  if (path !== 'SKILL.md' && !referenceTopic(path))
    throw Error('Unexpected skill path: ' + path);
  return path;
}

export function skillFiles(git, sha) {
  const files = [];
  for (const entry of git(['ls-tree', '-rz', sha, '--', skillRoot])
    .split('\0')
    .filter(Boolean)) {
    const [meta, fullPath] = entry.split('\t');
    const path = fullPath.slice(skillRoot.length + 1);
    if (path !== 'SKILL.md' && !referenceTopic(path)) continue;
    if (!meta.startsWith('100644 blob '))
      throw Error('Expected a regular review file: ' + fullPath);
    files.push({ path, blob: meta.split(' ')[2] });
  }
  if (!files.some((file) => file.path === 'SKILL.md'))
    throw Error(
      'Missing ' +
        skillRoot +
        '/SKILL.md at ' +
        sha +
        '. Update the target to the ARSI review Skill layout.',
    );
  return files;
}

function readRoutes(git, sha) {
  const routes = JSON.parse(git(['show', sha + ':' + routesPath]));
  if (
    !Array.isArray(routes) ||
    routes.some(
      (row) =>
        !row ||
        !['paths', 'documents', 'topics'].every(
          (key) =>
            Array.isArray(row[key]) &&
            row[key].every(
              (value) => typeof value === 'string' && value.length,
            ),
        ),
    )
  )
    throw Error('Invalid trusted ' + routesPath + ' at ' + sha);
  return routes;
}

// The target default branch owns review instructions. An existing update PR
// supplies a measured incumbent, never a replacement protocol or route table.
export function reviewBaseline(git, trustedSha, parent) {
  const files = skillFiles(git, parent);
  const corePath = skillRoot + '/SKILL.md';
  const trustedEntry = git(['show', trustedSha + ':' + corePath]);
  const incumbentIndex = git(['show', parent + ':' + corePath]);
  if (trustedCore(trustedEntry) !== trustedCore(incumbentIndex))
    throw Error(
      'Incumbent diverges from the trusted review protocol. Update the automation branch.',
    );
  const routes = readRoutes(git, trustedSha);
  if (parent !== trustedSha) {
    const common = git(['merge-base', parent, trustedSha]).trim();
    if (
      git([
        'diff',
        '--name-only',
        common,
        parent,
        '--',
        'skills/team-pr-review',
      ]).trim() &&
      !git(['diff', '--name-only', common, parent, '--', skillRoot]).trim()
    )
      throw Error(
        'Move the pending legacy Skill and its topic routes to the ARSI review Skill layout before measuring it.',
      );
    if (
      git([
        'diff',
        '--name-only',
        common,
        trustedSha,
        '--',
        skillRoot,
        routesPath,
      ]).trim()
    )
      throw Error(
        'The trusted review Skill or routes changed. Update the automation branch.',
      );
  }
  const incumbentRoutes =
    parent === trustedSha ? routes : readRoutes(git, parent);
  if (
    !isDeepStrictEqual(effectiveRoutes(routes, incumbentIndex), incumbentRoutes)
  )
    throw Error(
      'Incumbent route table differs from the trusted routes and learned topics.',
    );
  const unmanagedTopics = routes
    .flatMap((row) => row.topics.map((topic) => 'references/' + topic + '.md'))
    .filter((path) => !referenceTopic(path))
    .map((path) => skillRoot + '/' + path);
  const paths = [
    ...new Set([
      'AGENTS.md',
      ...routes.flatMap((row) => row.documents),
      ...unmanagedTopics,
    ]),
  ];
  const docs = new Map();
  for (const entry of git([
    '--literal-pathspecs',
    'ls-tree',
    '-rz',
    trustedSha,
    '--',
    ...paths,
  ])
    .split('\0')
    .filter(Boolean)) {
    const [meta, path] = entry.split('\t');
    if (paths.includes(path) && /^100(644|755) blob /.test(meta))
      docs.set(path, git(['cat-file', 'blob', meta.split(' ')[2]]));
  }
  if (!docs.has('AGENTS.md'))
    throw Error('Missing trusted AGENTS.md at ' + trustedSha);
  return {
    files,
    trustedEntry,
    context: {
      version: 1,
      routes,
      documents: Object.fromEntries(docs),
      incumbentIndex,
    },
  };
}
