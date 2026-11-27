import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve, win32, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
const bump = (obj, key) => {
  obj[key] = (obj[key] ?? 0) + 1;
};
const normalized = (s) => s.replace(/\r\n/g, '\n');
const roles = {
  'analyzer.cc-memory': 'analyzer',
  'proposer.agent': 'organizer',
};

function family(p) {
  if (p === 'evidence/shard.json') return 'evidenceShard';
  if (p === 'context/input.json') return 'organizerInput';
  if (p === 'context/measurements.json') return 'measurementProjection';
  if (p === 'context/metrics.json') return 'metricsProjection';
  if (p === 'AGENTS.md' || p === 'CLAUDE.md') return 'projectInstructions';
  if (p === 'candidate/SKILL.md') return 'candidateIndex';
  if (p === 'incumbent/SKILL.md') return 'incumbentIndex';
  if (p.startsWith('candidate/references/')) return 'candidateReferences';
  if (p.startsWith('incumbent/references/')) return 'incumbentReferences';
  return 'otherProjectFiles';
}

function shellBody(command) {
  if (typeof command !== 'string') return '';
  const wrapped = command.match(
    /^"[^"\r\n]*[\\/](?:pwsh|powershell)\.exe"\s+-Command\s+(['"])([^\r\n]*)\1$/i,
  );
  return wrapped ? wrapped[2] : command;
}

// Only accept simple literal Get-Content/cat calls. Filters, expansions and
// compound commands remain unclassified even if they mention a known file.
function simpleRead(body) {
  const pwsh = body.match(
    /^Get-Content\s+((?:(?:-Raw|-Encoding\s+UTF-?8|-LiteralPath|-Path)\s+)*)(.+)$/i,
  );
  const cat = body.match(/^cat\s+(?:--\s+)?(.+)$/);
  const args = pwsh?.[2] ?? cat?.[1];
  if (!args) return null;
  const paths = args.split(pwsh ? /\s*,\s*/ : /\s+/).map((p) =>
    p
      .replace(/^(['"])(.*)\1$/, '$2')
      .replaceAll('\\', '/')
      .replace(/^\.\//, ''),
  );
  return paths.every(
    (p) => /^[\w.-]+(?:\/[\w.-]+)*$/.test(p) && !p.split('/').includes('..'),
  )
    ? paths
    : null;
}

function sameDirectory(project, cwd) {
  if (typeof project !== 'string' || typeof cwd !== 'string') return false;
  const platform =
    win32.isAbsolute(project) && !posix.isAbsolute(project) ? win32 : posix;
  return (
    platform.isAbsolute(project) &&
    platform.isAbsolute(cwd) &&
    platform.relative(project, cwd) === ''
  );
}

function verifiedText(paths, snapshot, output) {
  if (
    !paths ||
    typeof output !== 'string' ||
    paths.some((p) => !snapshot.has(p))
  )
    return false;
  const contents = paths.map((p) => normalized(snapshot.get(p)));
  // PowerShell can add a record separator after each raw string; cat does not.
  return [contents.join(''), contents.join('\n')].some(
    (text) =>
      text.length > 0 &&
      (normalized(output) === text || normalized(output) === text + '\n'),
  );
}

function group() {
  return {
    calls: 0,
    sealedCalls: 0,
    unavailableRecordings: 0,
    recordingGaps: 0,
    unmatchedToolEvents: 0,
    successfulCommands: 0,
    failedCommands: 0,
    unknownCommandOutcomes: 0,
    verifiedReadCommands: 0,
    matchedFiles: {},
    callsWithVerifiedReads: {},
    measurementRowsInVerifiedProjections: {},
    directoryListings: 0,
    listingEntriesInSnapshot: {},
    metadataCommands: 0,
    unclassifiedSuccessfulCommands: 0,
    differentOrUnknownWorkingDirectory: 0,
    completedFileChangeTools: 0,
    otherCompletedTools: 0,
  };
}

async function fullTool(eventRow, dir) {
  if (!eventRow.payload) return eventRow.event;
  const ref = eventRow.payload.ref;
  if (!/^[a-f\d]{64}$/.test(ref)) throw Error('Invalid tool payload reference');
  const bytes = await readFile(join(dir, 'payloads', ref));
  if (createHash('sha256').update(bytes).digest('hex') !== ref)
    throw Error('Invalid tool payload digest');
  return JSON.parse(bytes);
}

async function inspectCall(data, id, call, stats) {
  stats.calls++;
  if (!/^call-[a-f\d]+$/.test(call.callId))
    throw Error('Invalid call reference');
  const dir = join(data, 'experiments', id, 'calls', call.callId, 'agent');
  let raw;
  try {
    raw = await readFile(join(dir, 'events.jsonl'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    stats.unavailableRecordings++;
    return;
  }
  const ref = /^artifact:([a-f\d]{64})$/.exec(
    call.agentProjectArtifactRef ?? '',
  );
  const snapshot = new Map();
  if (ref) {
    const tree = await json(join(data, 'artifacts', ref[1] + '.json'));
    if (tree.kind !== 'file-tree') throw Error('Invalid project snapshot');
    for (const f of tree.files)
      snapshot.set(f.path, Buffer.from(f.base64, 'base64').toString('utf8'));
  }
  const seen = new Set(),
    pending = new Set();
  const lines = raw.split('\n');
  if (lines.pop()) stats.recordingGaps++;
  let last = 0;
  for (const line of lines) {
    const row = JSON.parse(line);
    if (row.sequence !== last + 1 || row.type === 'observation.gap')
      stats.recordingGaps++;
    last = row.sequence;
    const key = JSON.stringify([row.runId, row.event.toolCallId]);
    if (row.type === 'tool.started') {
      pending.add(key);
      continue;
    }
    if (row.type !== 'tool.completed') continue;
    if (!pending.delete(key)) stats.unmatchedToolEvents++;
    const event = await fullTool(row, dir);
    const item = event.output;
    if (item?.type === 'fileChange') {
      stats.completedFileChangeTools++;
      continue;
    }
    if (item?.type !== 'commandExecution') {
      stats.otherCompletedTools++;
      continue;
    }
    if (!sameDirectory(call.input.cwd, item.cwd))
      stats.differentOrUnknownWorkingDirectory++;
    if (
      event.status === 'failed' ||
      (Number.isInteger(item.exitCode) && item.exitCode !== 0)
    ) {
      stats.failedCommands++;
      continue;
    }
    if (event.status !== 'succeeded' || item.exitCode !== 0) {
      stats.unknownCommandOutcomes++;
      continue;
    }
    stats.successfulCommands++;
    const body = shellBody(item.command),
      paths = simpleRead(body);
    if (
      sameDirectory(call.input.cwd, item.cwd) &&
      verifiedText(paths, snapshot, item.aggregatedOutput)
    ) {
      stats.verifiedReadCommands++;
      for (const p of paths) {
        const key = family(p);
        bump(stats.matchedFiles, key);
        seen.add(key);
      }
    } else if (
      sameDirectory(call.input.cwd, item.cwd) &&
      /^rg\s+--files(?:\s+[\w.\-\/\\'"!]+)*$/.test(body)
    ) {
      stats.directoryListings++;
      for (const entry of (item.aggregatedOutput ?? '').split(/\r?\n/)) {
        const p = entry.replaceAll('\\', '/').replace(/^\.\//, '');
        if (snapshot.has(p)) bump(stats.listingEntriesInSnapshot, family(p));
      }
    } else if (
      sameDirectory(call.input.cwd, item.cwd) &&
      /^Get-Item\s+-LiteralPath\s+['"]?evidence[\\/]shard\.json['"]?\s*\|\s*Select-Object\s+(?:Name,)?Length$/i.test(
        body,
      )
    ) {
      stats.metadataCommands++;
    } else stats.unclassifiedSuccessfulCommands++;
  }
  for (const key of seen) bump(stats.callsWithVerifiedReads, key);
  for (const p of ['context/measurements.json', 'context/metrics.json']) {
    const key = family(p);
    if (!seen.has(key)) continue;
    const projection = JSON.parse(snapshot.get(p));
    if (Array.isArray(projection.measurements)) {
      stats.measurementRowsInVerifiedProjections[key] =
        (stats.measurementRowsInVerifiedProjections[key] ?? 0) +
        projection.measurements.length;
    }
  }
  stats.unmatchedToolEvents += pending.size;
  try {
    const seal = await json(join(dir, 'seal.json'));
    if (seal === last && lines.length === last && raw.endsWith('\n'))
      stats.sealedCalls++;
    else stats.recordingGaps++;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function auditRun(id, data = '.rsi') {
  if (!/^[-\w]+$/.test(id ?? '') || !id)
    throw Error('Expected an experiment ID');
  const location = join(data, 'facts', 'calls');
  const calls = new Map();
  for (const file of await readdir(location)) {
    if (!file.endsWith('.json')) continue;
    const call = await json(join(location, file));
    if (call.experimentId === id) calls.set(call.callId, call);
  }
  if (!calls.size) throw Error('Experiment has no call receipts');
  const groups = {};
  for (const call of calls.values()) {
    if (call.pluginId !== 'agent.codex') continue;
    const parent = calls.get(call.parentCallId)?.pluginId;
    const role = Object.hasOwn(roles, parent) ? roles[parent] : 'other';
    await inspectCall(data, id, call, (groups[role] ??= group()));
  }
  return {
    schema: 'cc-memory.native-tool-audit/v1',
    experiment: id,
    groups,
    interpretation:
      'Recorded native agent.codex tool completions only. Verified reads match the literal command, project working directory and initial snapshot text after newline normalization. Listings show names only. Opaque commands, tool internals, other processes, host file access and subsequent model use are outside this evidence.',
  };
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    const { values } = parseArgs({
      options: { id: { type: 'string' }, 'data-dir': { type: 'string' } },
    });
    console.log(
      JSON.stringify(await auditRun(values.id, values['data-dir']), null, 2),
    );
  } catch {
    console.error(
      'Audit unavailable. Check the experiment ID and local ARSI receipts, project snapshots, and native recording files.',
    );
    process.exitCode = 1;
  }
}
