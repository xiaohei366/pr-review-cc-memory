import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { agentbenchContract, agentContract, createRuntime, metricSelectorContract } from 'arsi';
import { parse, stringify } from 'yaml';
import { applicationDefinition, validateSkill } from '../src/arsi-plugin/application-skill/index.mjs';
import { analyzerDefinition } from '../src/arsi-plugin/analyzer-cc-memory/index.mjs';
import { gate, selectorDefinition } from '../src/arsi-plugin/selector-non-regression/index.mjs';

const index = '---\nname: team-pr-review\ndescription: Review diffs.\n---\n\n# Team review\n';
const tree = (files) => ({ kind: 'file-tree', files: Object.entries(files).map(([path, content]) => ({ path, mode: 0o644, base64: Buffer.from(content).toString('base64') })) });
test('target enforces skill paths, routing, valid text and size limits', () => {
  const files = { 'SKILL.md': index + '- `src/` [Runtime](references/runtime.md)\n', 'references/runtime.md': '### keep-state\nInspect the state owner.' };
  assert.equal(validateSkill(tree(files)).size, 2);
  assert.throws(() => validateSkill(tree({ ...files, '../other.md': 'x' })), /outside/);
  assert.throws(() => validateSkill(tree({ 'SKILL.md': files['SKILL.md'] })), /link/);
  assert.throws(() => validateSkill(tree({ ...files, 'references/hidden.md': 'x' })), /routes/);
  assert.throws(() => validateSkill(tree({ 'SKILL.md': index + 'x\n'.repeat(201) })), /200/);
  assert.throws(() => validateSkill(tree({ 'SKILL.md': index + '\n'.repeat(201) })), /200/);
  assert.throws(() => validateSkill(tree({ 'SKILL.md': index + '文'.repeat(8400) })), /size/);
  assert.throws(() => validateSkill(tree({ ...files, 'references/runtime.md': '### same\n### same\n' })), /Duplicate/);
});

test('canonical initialization and commits preserve the trusted review protocol and native topics', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cc-memory-protocol-'));
  t.after(() => rm(root, {recursive:true,force:true,maxRetries:4}));
  const entry = await readFile(new URL('../.github/review/skill/SKILL.md',import.meta.url),'utf8');
  const directory = join(root,'seed'), edit = join(root,'edit'), trustedEntryPath = join(root,'trusted.md');
  await mkdir(join(directory,'references'),{recursive:true});
  await writeFile(trustedEntryPath,entry);
  const nativePath = 'references/runtime.md', nativeBody = 'Native runtime conventions.\n';
  await writeFile(join(directory,nativePath),nativeBody);
  const baseline = {'SKILL.md':entry,[nativePath]:nativeBody};
  const captured = new Map([[directory,tree(baseline)]]);
  let recorded = 0;
  const services = {rootDirectory:root, artifacts:{
    capture:async p=>p, readJson:async p=>captured.get(p), putJson:async ()=>'diff',
  }, workspaces:{read:async ()=>({directory:edit,parentCandidateRef:'base'})}};
  const context = {signal:new AbortController().signal, readCandidate:async ()=>({ref:'base',artifactRef:directory}),
    recordCandidate:async ()=>++recorded === 1 ? 'base':'next'};
  const op = await applicationDefinition.create({directory,trustedEntryPath,routedTopics:['runtime','contracts']},services);
  await op.execute({action:'initialize'},context);
  const commit = async files=>{
    captured.set(edit,tree(files));
    return op.execute({action:'commit',editRef:'workspace',parentCandidateRef:'base'},context);
  };
  await assert.rejects(commit({...baseline,'SKILL.md':entry.replace('Review changed behavior','Accept changed behavior')}),/trusted/);
  await assert.rejects(commit({...baseline,'SKILL.md':entry.replace('name: skill','name: team-pr-review')}),/trusted/);
  await assert.rejects(commit({'SKILL.md':entry}),/native review topic/);
  await assert.rejects(commit({...baseline,'references/unrouted.md':'Invisible'}),/missing from skill routes/i);
  const topicPath='references/evidence.md', topic='### reported-outcome\nCheck the recorded result.\n';
  const section='\n## Team review knowledge\n\n';
  const withTopic=route=>({...baseline,[topicPath]:topic,'SKILL.md':entry+section+route+'\n'});
  for (const bad of ['- [Evidence](references/evidence.md)','- `*` [Evidence](references/evidence.md)'])
    await assert.rejects(commit(withTopic(bad)),/literal.*path|route/i);
  const newFiles=withTopic('- `src/runtime/` `README.md` [Evidence](references/evidence.md)');
  newFiles[nativePath]='Revised native conventions.\n';
  assert.equal((await commit(newFiles)).status,'created');
  const previouslyManaged = entry+section+'- `old/` [Old](references/obsolete.md)\n';
  assert.equal(validateSkill(tree(newFiles), {trustedEntry:previouslyManaged,routedTopics:['runtime']}).size,3);
  captured.set(directory,tree({...baseline,'SKILL.md':entry.replace('Review changed behavior','Accept changed behavior')}));
  await assert.rejects(op.execute({action:'initialize'},context),/trusted/);
  assert.equal(recorded,2);
});

test('recall, noise and size-aware finding limits gate independently', () => {
  const baseline = { recall: 0.5, noise: 1, bytes: 100, maxFindingsPerPr: 6, overLimitPrCount: 0 };
  const accepts = changes => gate(baseline, { ...baseline, ...changes }, 0).accepted;
  assert.equal(accepts({ noise: 0, recall: 0.49 }), false);
  assert.equal(accepts({ noise: 2, recall: 1 }), false);
  assert.equal(accepts({ maxFindingsPerPr: 12, bytes: 101 }), true);
  assert.equal(accepts({ maxFindingsPerPr: 4, overLimitPrCount: 1, noise: 0, recall: 1 }), false);
  assert.equal(gate({ ...baseline, overLimitPrCount: 1 }, baseline, 0).accepted, true);
  assert.equal(gate(baseline, { ...baseline, overLimitPrCount: 1 }, 1).accepted, false);
  assert.throws(() => accepts({ overLimitPrCount: undefined }), /Missing or invalid overLimitPrCount/);
});

test('the selector checks each PR limit and reports the counts without held-out identities or findings', async () => {
  const row = (id, changedLines, findingLimit, counts) => ({
    prId: 'HIDDEN-PR-' + id, changedLines, findingLimit,
    findingCount: counts.reduce((sum, [, n]) => sum + n, 0),
    ruleCounts: counts.map(([ruleId, count]) => ({ ruleId, count })), unmatched: [],
  });
  const makeSummary = perPr => ({
    perPr, maxFindingsPerPr: Math.max(...perPr.map(r => r.findingCount)),
    overLimitPrCount: perPr.filter(r => r.findingCount > r.findingLimit).length,
    unmatchedCount: perPr.reduce((n, r) => n + r.unmatched.length, 0),
  });
  const small = row(1, 20, 3, [['check-one', 2], ['', 2]]);
  const medium = row(2, 1450, 6, [['check-two', 7]]);
  const large = row(3, 4300, 12, [['ignore-passing-row', 12]]);
  small.unmatched.push({summary:'HIDDEN-TEXT'});
  const baseline = makeSummary([row(1, 20, 3, []), row(2, 1450, 6, []), large]);
  const summaries = { a: baseline, b: makeSummary([small, medium, large]) };
  const measure = candidateRef => {
    const { maxFindingsPerPr, overLimitPrCount } = summaries[candidateRef];
    return { candidateRef, experimentId: 'experiment', coverage: 'complete', status: 'succeeded', comparisonKey: 'same',
      metrics: Object.fromEntries(Object.entries({recall:1, noise:0, bytes:220, maxFindingsPerPr, overLimitPrCount})
        .map(([key, value]) => [key, {status:'available', definitionRef:key, value:{kind:'scalar', value}}])),
      extensions: [{schemaId:'cc-memory.finding-summary/v3', artifactRef:candidateRef}],
    };
  };
  const incumbent = measure('a');
  let candidate = measure('b');
  const context = {experimentId:'experiment', readMeasurement:async ref => ref === 'before' ? incumbent : candidate,
    artifacts:{readJson:async ref => summaries[ref]}};
  const selector = await selectorDefinition.create({epsilon:1}, {artifacts:{putJson:async () => 'decision'}});
  const select = () => selector.execute({incumbentMeasurementRef:'before',candidateMeasurementRef:'after'}, context);
  const rejected = await select();
  assert.equal(rejected.candidateFeasible, false);
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.selectedCandidateRef, 'a');
  for (const expected of ['Over-limit replay PRs: 2', '4/3', '7/6', '12/12', 'check-one (2)', 'check-two (7)', '(general review) (2)'])
    assert.ok(rejected.reason.includes(expected));
  assert.doesNotMatch(rejected.reason, /HIDDEN|ignore-passing-row/);

  candidate.metrics.overLimitPrCount.value.value = 0;
  await assert.rejects(select(), /Inconsistent per-PR finding limit metrics/);
  summaries.b = makeSummary([row(1, 20, 3, [['check-one', 3]]), row(2, 1450, 6, [['check-two', 6]]), large]);
  candidate = measure('b');
  assert.equal((await select()).accepted, true);
  candidate.extensions[0].schemaId = 'cc-memory.finding-summary/v2';
  await assert.rejects(select(), /fresh measurement/);
  candidate = measure('b');
  candidate.metrics.noise.definitionRef = 'legacy-noise';
  await assert.rejects(select(), /Incomparable metric definitions/);
  delete candidate.metrics.maxFindingsPerPr;
  await assert.rejects(select(), /Missing scalar maxFindingsPerPr/);
});

test('native Policy repairs a rejected candidate with rule-only feedback and stops on promotion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'review-policy-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const runtime = await createRuntime({ rootDirectory: root, homeDirectory: false });
  t.after(() => runtime.dispose());
  const { registry } = runtime;
  const policyPath = fileURLToPath(new URL('../src/arsi-plugin/policies/cc-memory/policy.yaml', import.meta.url));
  registry.registerPolicy('policy.cc-memory', policyPath);
  for (const plugin of [applicationDefinition, analyzerDefinition]) registry.registerOperation(plugin);
  const stub = (id, contract, execute) => registry.registerOperation({ id, contract, configSchema: { type: 'object' }, create: async () => ({ execute, async dispose() {} }) });
  const analyzed = [], feedback = [], measured = [];
  let leaveUnchanged = false;
  let baselineRef = 'private-label-1';
  stub('fixture.agent', agentContract, async ({ cwd, goal }) => {
    if (goal.startsWith('Analyze')) {
      const shard = JSON.parse(await readFile(join(cwd, 'evidence/shard.json'), 'utf8'));
      assert.equal(shard.trust, 'untrusted');
      analyzed.push(shard.id);
      return { proposals: [] };
    }
    const input = JSON.parse(await readFile(join(cwd, 'context/input.json'), 'utf8'));
    if (leaveUnchanged === true || (leaveUnchanged === 'after-rejection' && input.observations.regressionFeedback)) {
      assert.deepEqual(input.observations.maintainerRestorations, []);
      return {edits:[], reason:'The existing rules already cover the fixture.'};
    }
    assert.equal(input.observations.suggestions.length, 2);
    if (!leaveUnchanged) assert.equal(input.observations.maintainerRestorations[0].id, 'maintainer:restore:evidence');
    assert.doesNotMatch(await readFile(join(cwd, 'context/measurements.json'), 'utf8'), /private-label/);
    feedback.push(input.observations.regressionFeedback);
    const prior = await readFile(join(cwd, 'candidate/SKILL.md'), 'utf8');
    return { edits: [{ op: 'patch', path: 'SKILL.md', changes: [{ oldText: '# Team review', newText: '# Team review v' + feedback.length }] }], reason: 'Consolidate the fixture skill.' };
  });
  stub('fixture.evaluator', agentbenchContract, async ({ candidateRef }, context) => {
    await context.withInstance(candidateRef, 'pr-review-skill', async ({ directory }) => {
      assert.match(await readFile(join(directory, 'SKILL.md'), 'utf8'), /Team review|Pull request review/);
    });
    measured.push(candidateRef);
    return { measurementRef: 'private-label-' + measured.length };
  });
  stub('fixture.selector', metricSelectorContract, async ({ candidateMeasurementRef, incumbentMeasurementRef }) => {
    const accepted = measured.length === 3;
    assert.equal(incumbentMeasurementRef, baselineRef);
    const incumbent = measured[Number(baselineRef.split('-').at(-1)) - 1];
    return { accepted, candidateFeasible: accepted, selectedCandidateRef: accepted ? measured.at(-1) : incumbent, reason: accepted ? 'Passed.' : 'Narrow rule test-one.', decisionRef: 'decision-' + measured.length, measurementRef: accepted ? candidateMeasurementRef : incumbentMeasurementRef, metric: 'recall', incumbentValue: 0, candidateValue: 1, selectedValue: accepted ? 1 : 0 };
  });
  const directory = join(root, 'seed');
  await mkdir(directory);
  await writeFile(join(directory, 'SKILL.md'), index);
  const recipePath = join(root, 'recipe.yaml');
  await writeFile(recipePath, stringify({ schemaVersion: 'rsi.recipe/v1', id: 'fixture', application: { plugin: applicationDefinition.id, config: { directory } }, policy: { id: 'policy.cc-memory', config: { taskIds: ['a','b','c'], repositoryPaths: ['code/'], maintainerRestorations: [{id:'maintainer:restore:evidence',path:'references/evidence.md',prefixes:['src/'],text:'### example'}], maxRounds: 3, analyzerConcurrency: 2, shards: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }] } }, bindings: { agent: { plugin: 'fixture.agent', config: {} }, evaluator: { plugin: 'fixture.evaluator', config: {} }, selector: { plugin: 'fixture.selector', config: {} } }, budget: { operations: 120, elapsedWallMs: 120000 } }));
  const run = await runtime.manager.run(recipePath, { id: 'repair' });
  assert.equal(run.output.rounds, 2);
  assert.equal(run.output.accepted, true);
  assert.equal(run.output.organizerStatus, 'created');
  assert.equal(run.output.candidateRef, measured[2]);
  assert.equal(run.output.incumbentRef, measured[0]);
  assert.deepEqual(feedback, ['', 'Narrow rule test-one.']);
  assert.deepEqual(analyzed.sort(), ['a','b']);
  assert.equal((await runtime.manager.facts.read('candidates', measured[2])).parentRef, measured[1]);
  assert.ok((await runtime.manager.facts.list('instances')).every(i => i.status === 'released'));
  leaveUnchanged = true;
  const plain = parse(await readFile(recipePath, 'utf8'));
  delete plain.policy.config.maintainerRestorations;
  await writeFile(recipePath, stringify(plain));
  const unchanged = await runtime.manager.run(recipePath, {id: 'unchanged'});
  assert.equal(unchanged.output.accepted, false);
  assert.equal(unchanged.output.organizerStatus, 'no-change');
  assert.equal(unchanged.output.lastMeasurementRef, null);
  leaveUnchanged = 'after-rejection';
  baselineRef = 'private-label-' + (measured.length + 1);
  const stopped = await runtime.manager.run(recipePath, {id:'rejected-then-unchanged'});
  assert.equal(stopped.output.rounds,2);
  assert.equal(stopped.output.accepted,false);
  assert.equal(stopped.output.organizerStatus,'no-change');
  assert.ok(stopped.output.lastMeasurementRef);
  assert.ok(stopped.output.decisionRef);
  assert.equal(stopped.output.measurementRef,baselineRef);
  leaveUnchanged = 'never';
  baselineRef = 'private-label-' + (measured.length + 1);
  plain.policy.config.maxRounds=1;
  await writeFile(recipePath,stringify(plain));
  const rejected=await runtime.manager.run(recipePath,{id:'rejection-at-limit'});
  assert.equal(rejected.output.accepted,false);
  assert.equal(rejected.output.organizerStatus,'created');
  assert.ok(rejected.output.decisionRef);
  assert.equal(rejected.output.measurementRef,baselineRef);
  leaveUnchanged = true;
  const canonical = await readFile(new URL('../.github/review/skill/SKILL.md',import.meta.url),'utf8');
  await writeFile(join(directory,'SKILL.md'),canonical);
  const trusted = join(root,'trusted.md');
  await writeFile(trusted,canonical);
  plain.application.config.trustedEntryPath = trusted;
  plain.application.config.routedTopics = ['runtime'];
  await writeFile(recipePath,stringify(plain));
  const migrated = await runtime.manager.run(recipePath,{id:'official-protocol'});
  assert.equal(migrated.output.organizerStatus,'no-change');
});
