import { lstat, readFile } from 'node:fs/promises';
import { join, matchesGlob, posix, resolve } from 'node:path';
import { applicationContract } from 'arsi';
import { parse as parseYaml } from 'yaml';
import { knowledgeRoutes, referenceTopic, trustedCore } from '../../review-layout.mjs';

const maxIndexBytes = 25_000;
const maxTopicBytes = 16_000;
const maxTopics = 24;
const capability = 'pr-review-skill';
const target = {
  schemaVersion: 'rsi.target/v1',
  id: 'target.team-pr-review',
  description: 'A routed Markdown review skill; all paths are relative to the skill root.',
  entries: [
    { path: 'SKILL.md', kind: 'file', description: 'Trusted review protocol followed by an editable Team review knowledge section (200 lines maximum).', changes: ['modify'], content: { encoding: 'utf-8', minBytes: 1, maxBytes: maxIndexBytes } },
    { path: 'references', kind: 'directory', description: 'At most 24 routed topic files, with stable rule IDs.', changes: ['create', 'modify', 'delete'], include: ['*.md'], content: { encoding: 'utf-8', minBytes: 1, maxBytes: maxTopicBytes } },
  ],
  protected: [],
  constraints: { maxChangedFiles: 2 * maxTopics + 1, maxChangedBytes: 2 * maxTopics * maxTopicBytes + maxIndexBytes },
};

function frontmatter(text) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  return header && parseYaml(header[1]);
}

/** Validate exactly the immutable bytes later registered as an ARSI candidate. */
export function validateSkill(tree, { trustedEntry, routedTopics, retainedTopics = [] } = {}) {
  if (tree?.kind !== 'file-tree' || !Array.isArray(tree.files) || tree.files.length > 1 + maxTopics)
    throw new Error('Expected a bounded Markdown file-tree');
  const files = new Map();
  const ids = new Set();
  for (const file of tree.files) {
    const path = file.path;
    if (path !== 'SKILL.md' && !referenceTopic(path))
      throw new Error('Path outside review skill target: ' + path);
    if (files.has(path)) throw new Error('Duplicate skill path: ' + path);
    const bytes = Buffer.from(file.base64, 'base64');
    const limit = path === 'SKILL.md' ? maxIndexBytes : maxTopicBytes;
    if (!bytes.length || bytes.length > limit || bytes.includes(0)) throw new Error('Invalid skill file size or content: ' + path);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    files.set(path, content);
    for (const [, id] of content.matchAll(/^### ([a-z0-9]+(?:-[a-z0-9]+)*)\s*$/gm)) {
      if (ids.has(id)) throw new Error('Duplicate review rule ID: ' + id);
      ids.add(id);
    }
  }
  const index = files.get('SKILL.md');
  if (!index || index.split('\n').length - Number(index.endsWith('\n')) > 200) throw new Error('SKILL.md is required and limited to 200 lines');
  const metadata = frontmatter(index);
  const canonical = metadata?.name === 'skill';
  if ((!canonical && metadata?.name !== 'team-pr-review') || typeof metadata.description !== 'string' || !metadata.description.trim())
    throw new Error('Invalid review skill name or description in SKILL.md frontmatter');
  if (trustedEntry !== undefined && (!canonical || trustedCore(index) !== trustedCore(trustedEntry)))
    throw new Error('Candidate must preserve the trusted SKILL.md frontmatter and review protocol');
  const routed = new Set();
  for (const [name, content] of files) {
    for (const match of content.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/i.test(match[1])) continue;
      const link = decodeURIComponent(match[1].split('#')[0]);
      const destination = posix.join(posix.dirname(name), link);
      if (link.includes('\\') || link.startsWith('/') || !files.has(destination)) throw new Error('Missing or invalid local skill link: ' + match[1]);
      if (name === 'SKILL.md' && !canonical) routed.add(destination);
    }
  }
  if (canonical) {
    for (const topic of [...(routedTopics ?? []), ...knowledgeRoutes(index).flatMap(row => row.topics)]) {
      routed.add('references/' + topic + '.md');
    }
    for (const path of retainedTopics) if (!files.has(path)) throw new Error('Missing incumbent native review topic: ' + path);
  }
  // Analyzer and selector read accepted artifacts without the application's
  // external route table. The application always checks it at mutation time.
  if (!canonical || routedTopics !== undefined) {
    for (const path of files.keys()) if (path !== 'SKILL.md' && !routed.has(path)) throw new Error('Topic missing from skill routes: ' + path);
  }
  return files;
}

function compareTrees(before, after, limits = {}) {
  const old = new Map(before.files.map(file => [file.path, file]));
  const next = new Map(after.files.map(file => [file.path, file]));
  const changes = [];
  const roots = new Set();
  let bytes = 0;
  for (const path of new Set([...old.keys(), ...next.keys()])) {
    const a = old.get(path);
    const b = next.get(path);
    if (a?.base64 === b?.base64 && a?.mode === b?.mode) continue;
    if (limits.allowedPaths && !limits.allowedPaths.some(pattern => matchesGlob(path, pattern))) throw new Error('Change outside edit constraints: ' + path);
    changes.push({ path, change: !a ? 'create' : !b ? 'delete' : 'modify' });
    bytes += Buffer.byteLength((b ?? a).base64, 'base64');
    roots.add(path.split('/')[0]);
  }
  if (changes.length > (limits.maxChangedFiles ?? Infinity) || bytes > (limits.maxChangedBytes ?? Infinity) || roots.size > (limits.maxChangedSubtrees ?? Infinity))
    throw new Error('Candidate exceeds edit constraints');
  return changes;
}

export const applicationDefinition = {
  id: 'application.skill',
  contract: applicationContract,
  configSchema: {
    type: 'object', additionalProperties: false, required: ['directory'],
    properties: {
      directory: { type: 'string', minLength: 1, 'x-rsi-path': 'local-directory' },
      trustedEntryPath: { type: 'string', minLength: 1, 'x-rsi-path': 'local-file' },
      routedTopics: { type: 'array', uniqueItems: true, items: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' } },
    },
  },
  async create(config, services) {
    const directory = resolve(services.rootDirectory, config.directory);
    const path = config.trustedEntryPath ? resolve(services.rootDirectory, config.trustedEntryPath) : join(directory, 'SKILL.md');
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular trusted skill entry');
    const entry = await readFile(path, 'utf8');
    // Old experiments used a mutable team-pr-review seed without a trusted
    // entry field. Canonical recipes always freeze the original protocol.
    const legacy = !config.trustedEntryPath && frontmatter(entry)?.name === 'team-pr-review';
    const routedTopics = config.routedTopics ?? [];
    const retainedTopics = [];
    for (const topic of routedTopics) {
      const topicPath = 'references/' + topic + '.md';
      try {
        if (!(await lstat(join(directory, topicPath))).isFile()) throw new Error('Expected regular native review topic: ' + topicPath);
        retainedTopics.push(topicPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    const validation = {trustedEntry: legacy ? undefined : entry, routedTopics, retainedTopics};
    const snapshot = async () => {
      if (!(await lstat(directory)).isDirectory()) throw new Error('Skill seed must be a real directory');
      const artifactRef = await services.artifacts.capture(directory);
      validateSkill(await services.artifacts.readJson(artifactRef), validation);
      return artifactRef;
    };
    services.event?.on('rsi/doctor', () => [{ id: 'seed', reason: 'Provide a valid routed review skill.', check: async () => Boolean(await snapshot()) }]);
    async function instance(id) {
      try { return await services.facts.read('instances', id); }
      catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    }
    return {
      async execute(input, context) {
        context.signal.throwIfAborted();
        if (input.action === 'initialize') {
          const initialCandidateRef = await context.recordCandidate(await snapshot(), null);
          return { action: 'initialize', initialCandidateRef, target, capabilities: [capability] };
        }
        if (input.action === 'commit') {
          const parent = await context.readCandidate(input.parentCandidateRef);
          const edit = await services.workspaces.read(input.editRef);
          if (edit.parentCandidateRef !== parent.ref) throw new Error('Edit workspace belongs to another parent');
          const ref = await services.artifacts.capture(edit.directory);
          const tree = await services.artifacts.readJson(ref);
          validateSkill(tree, validation);
          const changes = compareTrees(await services.artifacts.readJson(parent.artifactRef), tree, input.editConstraints);
          if (!changes.length) return { action: 'commit', status: 'no-change', candidateRef: parent.ref, diffRef: null };
          const candidateRef = await context.recordCandidate(ref, parent.ref);
          const diffRef = await services.artifacts.putJson({ parentCandidateRef: parent.ref, candidateRef, changes });
          return { action: 'commit', status: 'created', candidateRef, diffRef };
        }
        const { instanceId } = input;
        const existing = await instance(instanceId);
        if (existing && existing.experimentId !== context.experimentId) throw new Error('Instance experiment mismatch');
        if (input.action === 'release') {
          if (existing && existing.status !== 'released') {
            if (existing.workspaceRef) await services.workspaces.release(existing.workspaceRef);
            await services.facts.write('instances', instanceId, { ...existing, status: 'released' });
          }
          return { action: 'release', instanceId, status: 'released' };
        }
        if (input.action !== 'acquire' || input.capability !== capability) throw new Error('Unknown skill action or capability');
        if (existing?.candidateRef && existing.candidateRef !== input.candidateRef) throw new Error('Instance candidate mismatch');
        if (existing?.status === 'ready') {
          await services.workspaces.read(existing.workspaceRef);
          return { action: 'acquire', instanceId, execution: existing.execution };
        }
        if (existing?.workspaceRef && existing.status !== 'released') await services.workspaces.release(existing.workspaceRef);
        const candidate = await context.readCandidate(input.candidateRef);
        const intent = { instanceId, candidateRef: candidate.ref, experimentId: context.experimentId, callId: context.callId, status: 'preparing', workspaceRef: null };
        await services.facts.write('instances', instanceId, intent);
        const workspace = await services.workspaces.create(candidate.artifactRef);
        const execution = { kind: capability, directory: workspace.directory, artifactDigest: candidate.artifactRef };
        try {
          await services.facts.write('instances', instanceId, { ...intent, workspaceRef: workspace.ref, status: 'ready', execution });
        } catch (e) {
          await services.workspaces.release(workspace.ref);
          throw e;
        }
        return { action: 'acquire', instanceId, execution };
      },
      async dispose() {},
    };
  },
};
