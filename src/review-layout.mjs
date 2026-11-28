export const skillRoot = '.github/review/skill';
export const routesPath = '.github/review/context-routes.json';
export const knowledgeHeading = '## Team review knowledge';
export const reviewProtocol = 'arsi-review-skill/v1';

export function referenceTopic(relativePath) {
  return /^references\/([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/.exec(relativePath)?.[1];
}

export function nativeTopics(routes) {
  const topics = new Set();
  for (const row of routes.filter((route) => route.ccMemory !== true)) {
    const paths = [
      ...row.topics.map((topic) => skillRoot + '/references/' + topic + '.md'),
      ...row.documents,
    ];
    for (const path of paths) {
      if (!path.startsWith(skillRoot + '/')) continue;
      const topic = referenceTopic(path.slice(skillRoot.length + 1));
      if (topic) topics.add(topic);
    }
  }
  return [...topics];
}

function splitIndex(index) {
  const parts = index.split(/^## Team review knowledge[ \t]*\r?$/m);
  if (parts.length > 2) throw Error('Duplicate team review knowledge section');
  return parts;
}

export function trustedCore(index) {
  return splitIndex(index)[0].replace(/(?:\r?\n)+$/, '');
}

export function matchesChangedPath(prefix, path) {
  return prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix;
}

export function knowledgeRoutes(index) {
  const rows = [];
  const section = splitIndex(index)[1] ?? '';
  for (const line of section.split('\n')) {
    const topics = [
      ...line.matchAll(/\]\(references\/([a-z0-9]+(?:-[a-z0-9]+)*)\.md\)/g),
    ].map((match) => match[1]);
    if (!topics.length) continue;
    const paths = [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    if (
      !paths.length ||
      paths.some(
        (p) =>
          p.startsWith('/') ||
          p.includes('//') ||
          /[\\:*?"<>|\[\]\x00-\x1f]/.test(p) ||
          p.trim() !== p ||
          p.split('/').some((part) => part === '.' || part === '..'),
      )
    )
      throw Error(
        'A team topic needs a literal repository path or directory prefix: ' +
          line,
      );
    rows.push({
      paths: [...new Set(paths)],
      documents: [],
      topics: [...new Set(topics)],
    });
  }
  return rows;
}

// The Worker reads paths/documents/topics. Mark our own rows so retiring a
// learned route never removes a maintainer's existing bindings.
export function effectiveRoutes(routes, index) {
  const result = routes.filter((row) => row.ccMemory !== true);
  for (const row of knowledgeRoutes(index)) {
    for (const topic of row.topics) {
      const paths = row.paths.filter(
        (path) =>
          !result.some(
            (existing) =>
              existing.topics.includes(topic) &&
              existing.paths.some((prefix) => matchesChangedPath(prefix, path)),
          ),
      );
      if (paths.length)
        result.push({ paths, documents: [], topics: [topic], ccMemory: true });
    }
  }
  return result;
}
