import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditRun } from '../scripts/audit-run.mjs';

test('audit verifies delivered snapshot text, counts opaque calls, and emits no private strings', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cc-memory-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writeJson = (file, value) => writeFile(file, JSON.stringify(value));
  const id = 'local-fixture',
    callId = 'call-abc',
    parentCallId = 'call-def';
  const project = join(root, 'private-workspace');
  const recording = join(root, 'experiments', id, 'calls', callId, 'agent');
  const receipts = join(root, 'facts', 'calls');
  await Promise.all([
    mkdir(receipts, { recursive: true }),
    mkdir(join(root, 'artifacts')),
    mkdir(join(recording, 'payloads'), { recursive: true }),
  ]);
  const files = {
    'context/measurements.json': '{"measurements":[]}\n',
    'candidate/references/private-topic.md': 'private contents\n',
  };
  const tree = JSON.stringify({
    kind: 'file-tree',
    files: Object.entries(files).map(([path, value]) => ({
      path,
      base64: Buffer.from(value).toString('base64'),
    })),
  });
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const ref = hash(tree);
  await writeFile(join(root, 'artifacts', ref + '.json'), tree);
  await writeJson(join(receipts, 'a.json'), {
    callId: parentCallId,
    experimentId: id,
    pluginId: 'proposer.agent',
  });
  await writeJson(join(receipts, 'b.json'), {
    callId,
    parentCallId,
    experimentId: id,
    pluginId: 'agent.codex',
    input: { cwd: project },
    agentProjectArtifactRef: 'artifact:' + ref,
  });
  const events = [];
  function record(event, payload = null) {
    events.push(
      JSON.stringify({
        sequence: events.length + 1,
        type: event.type,
        runId: 'main',
        event,
        payload,
      }),
    );
  }
  async function tool(
    command,
    output,
    { cwd = project, exitCode = 0, external = false } = {},
  ) {
    const toolCallId = 'tool-' + events.length;
    record({ type: 'tool.started', toolCallId });
    const event = {
      type: 'tool.completed',
      toolCallId,
      status: 'succeeded',
      output: {
        type: 'commandExecution',
        command,
        cwd,
        exitCode,
        aggregatedOutput: output,
      },
    };
    if (external) {
      const data = JSON.stringify(event),
        ref = hash(data);
      await writeFile(join(recording, 'payloads', ref), data);
      record(
        { ...event, output: null },
        { ref, bytes: Buffer.byteLength(data) },
      );
    } else record(event);
  }
  const read =
    'Get-Content -Raw -LiteralPath candidate/references/private-topic.md';
  await tool(
    read,
    files['candidate/references/private-topic.md'].replaceAll('\n', '\r\n'),
    { external: true },
  );
  await tool(
    'cat context/measurements.json',
    files['context/measurements.json'],
  );
  await tool(read, 'different text');
  await tool(read, files['candidate/references/private-topic.md'], {
    cwd: tmpdir(),
  });
  await tool(
    read + '; rg private-secret',
    files['candidate/references/private-topic.md'],
  );
  await tool('rg --files candidate', 'candidate/references/private-topic.md\n');
  await tool('cat ../private-secret', '', { exitCode: 1 });
  record({ type: 'tool.started', toolCallId: 'unfinished' });
  record({ type: 'observation.gap' });
  await writeFile(join(recording, 'events.jsonl'), events.join('\n') + '\n');
  await writeJson(join(recording, 'seal.json'), events.length);
  const audit = await auditRun(id, root),
    stats = audit.groups.organizer;
  assert.equal(stats.calls, 1);
  assert.equal(stats.sealedCalls, 1);
  assert.equal(stats.recordingGaps, 1);
  assert.equal(stats.unmatchedToolEvents, 1);
  assert.equal(stats.verifiedReadCommands, 2);
  assert.deepEqual(stats.callsWithVerifiedReads, {
    candidateReferences: 1,
    measurementProjection: 1,
  });
  assert.deepEqual(stats.measurementRowsInVerifiedProjections, {
    measurementProjection: 0,
  });
  assert.equal(stats.directoryListings, 1);
  assert.equal(stats.failedCommands, 1);
  assert.equal(stats.differentOrUnknownWorkingDirectory, 1);
  assert.equal(stats.unclassifiedSuccessfulCommands, 3);
  assert.doesNotMatch(JSON.stringify(audit), /private|Get-Content|tool-\d+/i);
});
