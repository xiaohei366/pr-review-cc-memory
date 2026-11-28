import { readSkill } from '../src/evaluator-plugin/replay.mjs';

function routes(index, path) {
  return [...new Set(index.split('\n').filter(line => line.includes('](' + path + ')'))
    .flatMap(line => [...line.matchAll(/`([^`]+)`/g)].map(match => match[1])))].sort();
}

export async function restoreSeedTopic(seedDirectory, topic) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(topic)) throw Error('Expected a seed topic name');
  const { docs } = await readSkill(seedDirectory);
  const path = 'references/' + topic + '.md', text = docs.get(path);
  const prefixes = routes(docs.get('SKILL.md'), path);
  if (!text || !prefixes.length) throw Error('Unknown or unrouted seed topic: ' + topic);
  return { id: 'maintainer:restore:' + topic, path, prefixes, text: text.replaceAll('\r\n', '\n') };
}

export function verifyRestorations(requested, files) {
  const docs = new Map(files.map(f => [f.path, Buffer.from(f.base64, 'base64').toString('utf8').replaceAll('\r\n', '\n')]));
  return requested.map(({path, prefixes, text}) => {
    const delivered = routes(docs.get('SKILL.md') ?? '', path);
    return {path, contentRetained: Boolean(docs.get(path)?.includes(text.trim())),
      routesRetained: prefixes.every(prefix => delivered.includes(prefix))};
  });
}
