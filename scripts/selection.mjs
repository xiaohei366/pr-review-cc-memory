export function advancesWatermark(publish, output) {
  return publish === true && (output.accepted === true || output.organizerStatus === 'no-change');
}

export function latestCutoff(previous, current) {
  if (!previous) return current ?? null;
  return current && Date.parse(current) > Date.parse(previous) ? current : previous;
}

export async function organizerStatus(record, facts) {
  if (record.output.organizerStatus) return record.output.organizerStatus;
  // Previously saved policies did not expose the final organizer result.
  const prior = (await facts.list('calls')).filter(c => c.experimentId === record.id && c.pluginId === 'proposer.agent')
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt)).at(-1);
  return prior?.status === 'succeeded' ? prior.output?.status ?? null : null;
}

/** A failed or partial replay can never acknowledge the day's learning input. */
export async function readSelection(record, facts) {
  const out = record.output;
  if (
    record.status !== 'succeeded' ||
    !out?.candidateRef ||
    typeof out.accepted !== 'boolean'
  )
    throw Error('Missing successful terminal selection receipt');
  if (
    Boolean(out.lastMeasurementRef) !== Boolean(out.decisionRef) ||
    (out.accepted && !out.decisionRef)
  )
    throw Error('Incomplete candidate evaluation or selection');
  async function metrics(ref) {
    const m = await facts.read('measurements', ref);
    if (
      m.experimentId !== record.id ||
      m.status !== 'succeeded' ||
      m.coverage !== 'complete'
    )
      throw Error(
        'A complete successful measurement is required before consuming evidence',
      );
    return Object.fromEntries(
      Object.entries(m.metrics).map(([key, metric]) => {
        if (
          metric.status !== 'available' ||
          metric.value?.kind !== 'scalar' ||
          !Number.isFinite(metric.value.value)
        )
          throw Error('Incomplete scalar measurement: ' + key);
        return [key, metric.value.value];
      }),
    );
  }
  return {
    baseline: await metrics(out.baselineMeasurementRef),
    selected: await metrics(out.measurementRef),
    last: out.lastMeasurementRef ? await metrics(out.lastMeasurementRef) : null,
  };
}
