import { readFile } from 'node:fs/promises';
import {
  effectiveRoutes,
  matchesChangedPath,
  referenceTopic,
  reviewProtocol,
  skillRoot,
  trustedCore,
} from '../review-layout.mjs';
import { routeSkill } from './replay.mjs';

const legacyProtocol = 'team-review-overlay/v1';

export async function readReviewInput({ reviewContextPath, systemPromptPath }) {
  if (Boolean(reviewContextPath) === Boolean(systemPromptPath))
    throw Error(
      'Expected exactly one frozen review context or historical system prompt',
    );
  const raw = await readFile(reviewContextPath ?? systemPromptPath);
  if (systemPromptPath)
    return {
      protocol: legacyProtocol,
      originalPrompt: raw.toString('utf8'),
      raw,
    };
  const context = JSON.parse(raw);
  if (
    context.version !== 1 ||
    !Array.isArray(context.routes) ||
    typeof context.documents?.['AGENTS.md'] !== 'string' ||
    typeof context.incumbentIndex !== 'string' ||
    !context.incumbentIndex.trim()
  )
    throw Error('Invalid frozen trusted review context');
  return { protocol: reviewProtocol, context, raw };
}

/** Match prepare.mjs: the selected candidate supplies the entry and its routed
 * references. Repository guides come from the same frozen trusted revision. */
export function selectReviewInput(input, docs, paths) {
  if (input.protocol !== reviewProtocol) {
    const routed = routeSkill(docs, paths);
    return {
      protocol: input.protocol,
      entry: input.originalPrompt,
      routed,
      mount: routed,
      guidance: JSON.stringify(Object.fromEntries(routed)),
      guidePaths: [],
    };
  }
  const { context } = input;
  const entry = docs.get('SKILL.md');
  if (!entry?.trim()) throw Error('Expected a non-empty candidate SKILL.md');
  if (trustedCore(entry) !== trustedCore(context.incumbentIndex))
    throw Error('Candidate changes the trusted review instructions');
  const routed = new Map([['SKILL.md', entry]]);
  const guidance = new Map([['AGENTS.md', context.documents['AGENTS.md']]]);
  const guidePaths = new Set(['AGENTS.md']);
  const routes = effectiveRoutes(context.routes, entry);
  for (const route of routes) {
    if (
      !route.paths.some((prefix) =>
        paths.some((path) => matchesChangedPath(prefix, path)),
      )
    )
      continue;
    const requested = [
      ...route.documents,
      ...route.topics.map(
        (topic) => skillRoot + '/references/' + topic + '.md',
      ),
    ];
    for (const path of requested) {
      if (path === skillRoot + '/SKILL.md') continue;
      const relative = path.slice(skillRoot.length + 1);
      if (path.startsWith(skillRoot + '/') && referenceTopic(relative)) {
        if (docs.has(relative)) {
          routed.set(relative, docs.get(relative));
          guidance.set(path, docs.get(relative));
        }
      } else if (Object.hasOwn(context.documents, path)) {
        guidePaths.add(path);
        guidance.set(path, context.documents[path]);
      }
    }
  }
  const documents = [...guidance].map(([path, content]) => ({ path, content }));
  return {
    protocol: input.protocol,
    entry,
    routed,
    mount: null,
    guidePaths: [...guidePaths],
    guidance: 'Trusted review context: ' + JSON.stringify(documents),
  };
}
