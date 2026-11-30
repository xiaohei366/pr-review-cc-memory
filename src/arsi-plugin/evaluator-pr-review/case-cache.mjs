import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { publicDiff, sha256 } from '../../evaluator-plugin/replay.mjs';
import { selectReviewInput } from '../../evaluator-plugin/review-input.mjs';
import { replayPrompt } from '../../evaluator-plugin/solver.mjs';
import { findingLimit } from '../../evaluator-plugin/benchmark.mjs';

// Judge prompts preserve label order. Object member order does not identify a
// new case, and the other PRs in the current cohort are not part of this key.
function sortedMembers(_key, value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      )
    : value;
}

export async function describeCase(repositoryPath, item, review, skill, execution, signal) {
  const diff = await publicDiff(repositoryPath, item, signal);
  const { patch, paths, changedLines } = diff;
  const selected = selectReviewInput(review, skill.docs, paths);
  const inputs = {
    ...execution,
    protocol: review.protocol,
    taskId: item.id,
    baseSha: item.baseSha,
    headSha: item.headSha,
    changedLines,
    findingLimit: findingLimit(changedLines),
    labelsDigest: sha256(JSON.stringify(item.labels, sortedMembers)),
    skillDigest: skill.digest,
    pathsDigest: sha256(JSON.stringify(paths)),
    patchDigest: sha256(patch),
    promptDigest: sha256(replayPrompt(selected, diff)),
  };
  return { ...inputs, cacheKey: sha256(JSON.stringify(inputs)) };
}

function matchesRecord(record, request) {
  const observations = record?.solve?.observations;
  return (
    record?.key?.taskId === request.taskId &&
    Boolean(record.key.runId && record.key.attemptId) &&
    record.executionStatus === 'completed' &&
    record.scoreStatus === 'valid' &&
    record.cleanupStatus === 'cleaned' &&
    record.verdict?.details &&
    record.verdict.details.changedLines === request.changedLines &&
    record.verdict.details.findingLimit === request.findingLimit &&
    observations &&
    ['baseSha', 'headSha', 'promptDigest', 'patchDigest', 'skillDigest', 'changedLines', 'findingLimit'].every(
      (key) => observations[key] === request[key],
    )
  );
}

async function readEntry(path, request) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const { cacheKey, record, recordDigest } = JSON.parse(raw);
  if (
    cacheKey !== request.cacheKey ||
    !matchesRecord(record, request) ||
    recordDigest !== sha256(JSON.stringify(record))
  )
    throw Error('Invalid replay cache entry for PR ' + request.taskId);
  return record;
}

async function storeEntry(path, request, record) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(
      temp,
      JSON.stringify({
        cacheKey: request.cacheKey,
        recordDigest: sha256(JSON.stringify(record)),
        record,
      }),
      { flag: 'wx', mode: 0o600 },
    );
    // Concurrent measurements can finish the same miss. Preserve the first
    // complete cache entry; each measurement still reports its own execution.
    try {
      await link(temp, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await readEntry(path, request);
    }
  } finally {
    await rm(temp, { force: true });
  }
}

export async function runCases(requests, cacheDirectory, runMissing) {
  const cases = await Promise.all(
    requests.map(async (request) => {
      const path = cacheDirectory && join(cacheDirectory, 'cases-v1', request.cacheKey + '.json');
      const record = path && (await readEntry(path, request));
      return { request, path, record, hit: Boolean(record) };
    }),
  );
  const missing = cases.filter((item) => !item.hit);
  let executedRunId = null;
  if (missing.length) {
    const result = await runMissing(missing.map((item) => item.request.taskId));
    if (result.kind !== 'local') throw Error('Expected local Evaluator result');
    const records = result.snapshot?.records ?? [];
    for (const item of missing) {
      const record = records.find(
        (r) => r.key.taskId === item.request.taskId && r.key.runId === result.runId,
      );
      if (!matchesRecord(record, item.request)) continue;
      if (item.path) await storeEntry(item.path, item.request, record);
      item.record = record;
    }
    if (
      result.exitCode !== 0 ||
      result.snapshot?.run.status !== 'completed' ||
      records.length !== missing.length ||
      missing.some((item) => !item.record)
    )
      throw Error('SDK did not return one valid and cleaned replay per missing PR');
    executedRunId = result.runId;
  }
  const receipts = cases.map(({ request, record, hit }) => ({
    taskId: request.taskId,
    baseSha: request.baseSha,
    headSha: request.headSha,
    changedLines: request.changedLines,
    findingLimit: request.findingLimit,
    cacheKey: request.cacheKey,
    cacheHit: hit,
    sdkRunId: record.key.runId,
    attemptId: record.key.attemptId,
  }));
  return { records: cases.map((item) => item.record), receipts, executedRunId };
}
