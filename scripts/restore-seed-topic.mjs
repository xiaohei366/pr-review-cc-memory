import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { readSkill } from '../src/evaluator-plugin/replay.mjs';
import { effectiveRoutes, matchesChangedPath, referenceTopic, routesPath, skillRoot } from '../src/review-layout.mjs';

function legacyPrefixes(index, path) {
  return [...new Set(index.split('\n').filter(line => line.includes('](' + path + ')'))
    .flatMap(line => [...line.matchAll(/`([^`]+)`/g)].map(match => match[1])))].sort();
}

function routedPrefixes(rows, path) {
  const topic = referenceTopic(path);
  const fullPath = skillRoot + '/' + path;
  return [...new Set(rows.filter(row => row.topics.includes(topic) || row.documents.includes(fullPath))
    .flatMap(row => row.paths))].sort();
}

export async function restoreSeedTopic(seedDirectory, topic) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(topic)) throw Error('Expected a seed topic name');
  const { docs } = await readSkill(seedDirectory);
  const path = 'references/' + topic + '.md', text = docs.get(path);
  const routes = JSON.parse(await readFile(join(dirname(seedDirectory), basename(routesPath)), 'utf8'));
  const prefixes = routedPrefixes(effectiveRoutes(routes, docs.get('SKILL.md')), path);
  if (!text || !prefixes.length) throw Error('Unknown or unrouted seed topic: ' + topic);
  return { id: 'maintainer:restore:' + topic, path, prefixes, text: text.replaceAll('\r\n', '\n') };
}

export function verifyRestorations(requested, files, frozenRoutes) {
  const docs = new Map(files.map(f => [f.path, Buffer.from(f.base64, 'base64').toString('utf8').replaceAll('\r\n', '\n')]));
  const index = docs.get('SKILL.md') ?? '';
  const rows = frozenRoutes === undefined ? null : effectiveRoutes(frozenRoutes, index);
  return requested.map(({path, prefixes, text}) => {
    const delivered = rows ? routedPrefixes(rows, path) : legacyPrefixes(index, path);
    const routesRetained = rows ? prefixes.every(prefix => delivered.some(route => matchesChangedPath(route, prefix)))
      : prefixes.every(prefix => delivered.includes(prefix));
    return {path, contentRetained: Boolean(docs.get(path)?.includes(text.trim())),
      routesRetained};
  });
}
