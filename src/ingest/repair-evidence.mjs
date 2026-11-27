import { git, redact } from './common.mjs';

// A PR can resolve a review in a caller or a test instead of the commented file.
// Limit merged-tree inspection to paths the author actually changed after review:
// upstream commits integrated meanwhile are not evidence that the PR fixed a defect.
export async function repairEvidence(repo, reviewSha, finalSha, mergeSha) {
  const changed = (
    await git(repo, [
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      reviewSha,
      finalSha,
      '--',
    ])
  )
    .split('\0')
    .filter(Boolean);
  const files = [];
  let bytes = 0;
  for (const path of changed) {
    const patch = async (to) =>
      redact(
        await git(repo, [
          'diff',
          '--no-renames',
          '--no-ext-diff',
          '--no-textconv',
          '--unified=2',
          reviewSha,
          to,
          '--',
          path,
        ]),
      );
    const finalPr = await patch(finalSha);
    const merged = await patch(mergeSha);
    bytes +=
      Buffer.byteLength(finalPr) +
      (merged === finalPr ? 0 : Buffer.byteLength(merged));
    if (bytes > 140_000)
      throw new Error(
        'PR repair evidence exceeds bounded triage context; use another replay or inspect the case separately.',
      );
    files.push({
      path,
      finalPr,
      merged: merged === finalPr ? 'same as finalPr' : merged,
    });
  }
  return files;
}
