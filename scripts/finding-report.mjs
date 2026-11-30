import { redact } from '../src/ingest/common.mjs';
import { findingSummarySchemaId, validateFindingSummary } from '../src/arsi-plugin/evaluator-pr-review/measurement.mjs';

export async function findingSummary(measurementRef, {facts, artifacts}, {includeHistorical = false} = {}) {
  const measurement = await facts.read('measurements', measurementRef);
  const ref = measurement.extensions?.find(e => e.schemaId === findingSummarySchemaId);
  if (ref) return validateFindingSummary(await artifacts.readJson(ref.artifactRef));
  const prior = includeHistorical && measurement.extensions?.find(e => e.schemaId === 'cc-memory.finding-summary/v2');
  return prior ? artifacts.readJson(prior.artifactRef) : null;
}

export function findingLimitSection(summary) {
  return [
    '## Finding limits by replay PR', '',
    'The cap is four findings per 1,000 changed text lines, rounded up, with a minimum cap of three and a maximum of twelve.', '',
    '| PR | Added + deleted lines | Findings | Limit |',
    '| --- | ---: | ---: | ---: |',
    ...summary.perPr.map(row => '| #' + row.prId + ' | ' + row.changedLines + ' | ' + row.findingCount + ' | ' + row.findingLimit + ' |'),
  ].join('\n');
}

// Keep model-authored prose literal in GitHub Markdown, including mentions,
// links and headings, and remove machine-local or credential-shaped text.
function literal(value) {
  return redact(value).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
}

export function unmatchedSection(summary, repository) {
  if (!summary) throw Error('Re-evaluate this selection under the objective noise rubric before publishing.');
  const lines = ['## Findings unmatched by historical review', '',
    summary.unmatchedCount + (summary.unmatchedCount === 1 ? ' finding' : ' findings') +
    ' had no historical label match. These findings are available for maintainer review and contribute zero to the noise score.'];
  for (const {prId, unmatched} of summary.perPr) {
    if (!unmatched.length) continue;
    lines.push('', '[' + repository + '#' + prId + '](https://github.com/' + repository + '/pull/' + prId + ') (' + unmatched.length + ')', '');
    for (const row of unmatched) lines.push('    ' + literal(row.file) + ':' + row.line + '  ' + literal(row.summary));
  }
  return lines.join('\n');
}
