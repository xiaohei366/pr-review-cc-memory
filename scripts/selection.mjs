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
