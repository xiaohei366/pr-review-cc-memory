import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Evaluator } from 'arsi-evaluator';
import { anchored, checkPreviousProbe, publishedReviewInput, readPublishedSkill, verifyFrozenInputs, verifyMeasuredInputs } from '../scripts/verify-published-skill.mjs';
import { score } from '../src/evaluator-plugin/benchmark.mjs';
import { aggregate, recordResult, validateFindingSummary } from '../src/arsi-plugin/evaluator-pr-review/measurement.mjs';
import { git, loadCases, routeSkill, sha256 } from '../src/evaluator-plugin/replay.mjs';
import { readReviewInput, selectReviewInput } from '../src/evaluator-plugin/review-input.mjs';
import { effectiveRoutes, reviewProtocol, routesPath, skillRoot } from '../src/review-layout.mjs';

test('a prepared cohort needs actionable review evidence on each PR', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-replay-cohort-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'replay.json');
  const label = kind => ({id: 'thread', kind, path: 'src/jobs.js', description: 'Review of the retry condition'});
  const cases = ['1', '2', '3'].map(id => ({
    id, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), labels: [label('confirmed_fix')],
  }));
  for (const labels of [[], [label('non_actionable')]]) {
    cases[1].labels = labels;
    await writeFile(path, JSON.stringify({cases}));
    await assert.rejects(loadCases(path), /PR #2 requires an actionable inline review comment/);
  }
  cases[1].labels = [label('unacted_critique')];
  await writeFile(path, JSON.stringify({cases}));
  assert.deepEqual((await loadCases(path)).cases, cases);
});

test('a historical critique and repeat matches count as noise; novel findings remain reportable', () => {
  const labels = [
    { id: 'A', kind: 'confirmed_fix' },
    { id: 'B', kind: 'unacted_critique' },
    { id: 'C', kind: 'non_actionable' },
  ];
  const findings = Array.from({ length: 5 }, (_, i) => ({
    ruleId: i === 4 ? '' : 'check-one', problem: 'An independent\ncondition', file:'src.js', line:i + 1,
  }));
  const decisions = ['A', 'B', 'A', 'B', 'unmatched'].map(
    (id, index) => ({
      index,
      reason: 'source behavior',
      classification: id.length === 1 ? 'matched' : id,
      labelId: id.length === 1 ? id : '',
    }),
  );
  const result = score(labels, findings, [...decisions].reverse());
  assert.deepEqual([result.hits, result.unacted, result.duplicates, result.noise, result.confirmed], [1, 1, 2, 3, 1]);
  assert.equal(result.findingCount,5);
  assert.deepEqual(result.ruleCounts,[{ruleId:'check-one',count:4},{ruleId:'',count:1}]);
  assert.deepEqual(result.unmatched,[{file:'src.js',line:5,summary:'An independent condition'}]);
  assert.deepEqual(result.rules, [
    { ruleId: 'check-one', excessNoise: 3, matchedFixes: 1 },
  ]);
  assert.throws(
    () => score(labels, findings, decisions.slice(1)),
    /every finding/,
  );
  assert.throws(
    () =>
      score(labels, findings, [
        { ...decisions[0], labelId: 'C' },
        ...decisions.slice(1),
      ]),
    /unknown label/,
  );
  for (const classification of ['supported','unsupported'])
    assert.throws(()=>score(labels,findings,[...decisions.slice(0,-1),{...decisions.at(-1),classification}]), /Invalid judge decision/);
  assert.throws(()=>score(labels,findings,[...decisions.slice(0,-1),{...decisions.at(-1),labelId:'B'}]),/has a label/);
});

test('archived support-based verdicts retain their historical noise and have no volume measurement', () => {
  const legacy = {confirmed:1,hits:1,noise:2,unacted:0,duplicates:0,unsupported:2,rules:[]};
  const records = ['1','2','3'].map(taskId=>({key:{taskId},verdict:{details:legacy}}));
  const old=aggregate(records,100);
  assert.equal(old.scoringProtocol,'historical-support/v1');
  assert.equal(old.noise,2);
  assert.equal(old.maxFindingsPerPr,undefined);
  const newVerdict=score([{id:'A',kind:'confirmed_fix'}],[],[]);
  const current={key:{taskId:'3'},verdict:{details:newVerdict},solve:{finalText:'{"findings":[]}'}};
  assert.throws(()=>aggregate([...records.slice(0,2),current],100),/mix legacy/);
  current.solve.finalText='{"findings":[{}]}';
  assert.throws(()=>aggregate([...records.slice(0,2),current],100),/Inconsistent historical match or finding counts/);
});

test('size-aware measurements validate each replay and keep historical fixed-limit records read-only', async () => {
  function record(id, count, limits = {}) {
    const findings = Array.from({length: count}, () => ({ruleId: '', file: 'file.js', line: 1, problem: 'A finding'}));
    const decisions = findings.map((_, index) => ({index, reason: 'No match', classification: 'unmatched', labelId: ''}));
    const details = score([{id: 'A', kind: 'confirmed_fix'}], findings, decisions);
    return {key: {taskId: id}, verdict: {details: {...details, ...limits}}, solve: {finalText: JSON.stringify({findings})}};
  }
  const current = [record('1', 4, {changedLines: 750, findingLimit: 3}),
    record('2', 4, {changedLines: 751, findingLimit: 4}),
    record('3', 12, {changedLines: 6000, findingLimit: 12})];
  const measured = aggregate(current, 20);
  assert.equal(measured.scoringProtocol, 'historical-label-match/v3');
  assert.equal(measured.overLimitPrCount, 1);
  assert.equal(measured.maxFindingsPerPr, 12);
  assert.deepEqual(measured.findingSummary.perPr.map(p => [p.changedLines, p.findingLimit]), [[750,3],[751,4],[6000,12]]);
  assert.throws(() => validateFindingSummary({...measured.findingSummary, overLimitPrCount: 0}), /Inconsistent/);
  const old = ['1','2','3'].map(id => record(id, 7));
  const historical = aggregate(old, 20);
  assert.equal(historical.scoringProtocol, 'historical-label-match/v2');
  assert.equal(historical.findingSummary.limit, 6);
  assert.equal(historical.findingSummary.overLimitPrCount, 3);
  assert.throws(() => validateFindingSummary(historical.findingSummary), /Inconsistent/);
  await assert.rejects(recordResult({}, 'candidate', null, {}, 'key', {records: old}, {bytes:20}), /fresh measurement/);
  assert.throws(() => aggregate([...current.slice(0, 2), old[2]], 20), /mix legacy/);
  for (const limits of [{changedLines:-1, findingLimit:3}, {changedLines:750, findingLimit:4}, {findingLimit:3}, {changedLines:750}])
    assert.throws(() => aggregate([record('1', 4, limits), ...current.slice(1)], 20), /Invalid changed-line/);
});

test('skill routing includes index and matched linked topics', () => {
  const docs = new Map([
    [
      'SKILL.md',
      '- `lib/` [Core](references/core.md)\n- `web/` [UI](references/ui.md)',
    ],
    ['references/core.md', 'Core'],
    ['references/ui.md', 'UI'],
  ]);
  assert.deepEqual(
    [...routeSkill(docs, ['lib/a.ts']).keys()],
    ['SKILL.md', 'references/core.md'],
  );
});

test('an archived proof retains its original overlay and a new run requires its frozen review context', async t => {
  const run = await mkdtemp(join(tmpdir(), 'cc-review-archive-'));
  t.after(() => rm(run, {recursive: true, force: true}));
  const plan = join(run, 'source.json'), systemPromptPath = join(run, 'system-prompt.md');
  const reviewContextPath = join(run, 'review-context.json');
  await writeFile(plan, '{}');
  await writeFile(systemPromptPath, 'ORIGINAL-ARCHIVED-BASE');
  const docs = new Map([['SKILL.md', 'OLD-OVERLAY']]);
  const historical = selectReviewInput(await publishedReviewInput(run), docs, []);
  assert.equal(historical.entry, 'ORIGINAL-ARCHIVED-BASE');
  assert.equal(historical.mount.get('SKILL.md'), 'OLD-OVERLAY');
  await writeFile(plan, JSON.stringify({reviewProtocol}));
  await assert.rejects(publishedReviewInput(run), /trustedSha/);
  await writeFile(plan, JSON.stringify({reviewProtocol, trustedSha:'a'.repeat(40), parent:'b'.repeat(40), base:'master',
    solver:{model:'fixture', effort:'high'}}));
  await assert.rejects(publishedReviewInput(run), {code:'ENOENT'});
  await writeFile(reviewContextPath, JSON.stringify({version:1, routes:[], documents:{'AGENTS.md':'trusted'}}));
  await assert.rejects(publishedReviewInput(run), /Invalid frozen trusted review context/);
  await writeFile(reviewContextPath, JSON.stringify({version:1, routes:[], incumbentIndex:'Frozen instructions', documents:{'AGENTS.md':'trusted'}}));
  assert.equal((await publishedReviewInput(run)).protocol, reviewProtocol);
  await writeFile(plan, '{}');
  await assert.rejects(publishedReviewInput(run), /no protocol marker/);
  await assert.rejects(readReviewInput({reviewContextPath, systemPromptPath}), /exactly one/);
});

test('publication proof reads the official skill tree and detects an unshipped learned route', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-review-published-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const repo = join(dir, 'repo');
  await mkdir(join(repo, skillRoot, 'references'), {recursive:true});
  await mkdir(join(repo, 'skills/team-pr-review'), {recursive:true});
  await git(repo, ['init', '--template=']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  const entry = 'Frozen instructions\n\n## Team review knowledge\n- `src/` [Rules](references/rules.md)\n';
  const reference = '### check-rules\nUse the active contract.\n';
  const expected = [{path:'SKILL.md',base64:Buffer.from(entry).toString('base64')},
    {path:'references/rules.md',base64:Buffer.from(reference).toString('base64')}];
  await writeFile(join(repo, skillRoot, 'SKILL.md'), entry);
  await writeFile(join(repo, skillRoot, 'references/rules.md'), reference);
  await writeFile(join(repo, skillRoot, 'README.md'), 'Unmanaged loader notes');
  await writeFile(join(repo, 'skills/team-pr-review/SKILL.md'), 'Decoy from previous layout');
  await writeFile(join(repo, routesPath), '[]');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'missing route']);
  const input = {protocol:reviewProtocol, context:{routes:[], incumbentIndex:'Frozen instructions\n',
    documents:{'AGENTS.md':'approved guidance'}}};
  await assert.rejects(readPublishedSkill(repo, 'HEAD', join(dir, 'missing'), expected, input), /Published review routes differ/);
  await writeFile(join(repo, routesPath), JSON.stringify(effectiveRoutes([], entry)));
  await git(repo, ['commit', '-qam', 'publish route']);
  const {candidate, routesDigest} = await readPublishedSkill(repo, 'HEAD', join(dir, 'valid'), expected, input);
  const selected = selectReviewInput(input, candidate.docs, ['src/a.js']);
  assert.equal(selected.entry, entry);
  assert.match(selected.guidance, /Use the active contract/);
  assert.match(routesDigest, /^[0-9a-f]{64}$/);
  candidate.docs.set('SKILL.md', entry.replace('Frozen instructions', 'Unauthorized replacement'));
  assert.throws(() => selectReviewInput(input, candidate.docs, ['src/a.js']), /changes the trusted review instructions/);
});

test('proof binds frozen guides to the trusted default commit and the control skill to its independent PR parent', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'cc-review-trust-'));
  t.after(() => rm(repo, {recursive:true, force:true}));
  await git(repo, ['init', '--template=']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await mkdir(join(repo, skillRoot, 'references'), {recursive:true});
  const entry = 'Frozen core\n';
  await writeFile(join(repo, skillRoot, 'SKILL.md'), entry);
  await writeFile(join(repo, routesPath), '[]');
  await writeFile(join(repo, 'AGENTS.md'), 'old guidance');
  const commit = async (message) => {
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-qm', message]);
    return (await git(repo, ['rev-parse','HEAD'])).trim();
  };
  const original = await commit('base');
  await writeFile(join(repo, 'AGENTS.md'), 'trusted guidance');
  const trustedSha = await commit('default advances before freeze');
  await git(repo, ['checkout','--quiet','--detach',original]);
  await writeFile(join(repo, skillRoot, 'references/topic.md'), 'incumbent topic');
  const parent = await commit('automation incumbent');
  await writeFile(join(repo, skillRoot, 'references/topic.md'), 'selected topic');
  const head = await commit('publish selection');
  const incumbent = {docs:new Map([['SKILL.md',entry],['references/topic.md','incumbent topic']])};
  const review = {plan:{trustedSha,parent}, context:{version:1,routes:[],documents:{'AGENTS.md':'trusted guidance'},incumbentIndex:entry}};
  verifyFrozenInputs(repo, head, review, incumbent);
  assert.throws(() => verifyFrozenInputs(repo, head, {...review, plan:{trustedSha:original,parent}}, incumbent), /Frozen review context/);
  const wrong = {docs: new Map(incumbent.docs)};
  wrong.docs.set('references/topic.md','selected topic');
  assert.throws(() => verifyFrozenInputs(repo, head, review, wrong), /Archived incumbent differs/);
  assert.throws(() => verifyFrozenInputs(repo, head, {...review, plan:{trustedSha,parent:original}}, incumbent), /Published commit/);
});

test('document routes under the skill root use the candidate reference bytes and frozen unmanaged assets', () => {
  const ref = skillRoot + '/references/rule.md', removed = skillRoot + '/references/retired.md';
  const extra = skillRoot + '/notes/loader.md';
  const docs = new Map([['SKILL.md','unique entry'],['references/rule.md','selected contents']]);
  const route = {paths:['src/'], documents:[ref,removed,extra,skillRoot+'/SKILL.md'], topics:['rule','README']};
  const input = {protocol:reviewProtocol, context:{incumbentIndex:'unique entry',routes:[route],documents:{
    'AGENTS.md':'trusted', [extra]:'existing asset', [removed]:'retired guidance', [ref]:'before edit',
    [skillRoot+'/SKILL.md']:'older core', [skillRoot+'/references/README.md']:'unmanaged topic',
  }}};
  const selected = selectReviewInput(input, docs, ['src/file.js']);
  assert.equal(selected.guidance.split('selected contents').length,2);
  assert.match(selected.guidance,/existing asset/);
  assert.match(selected.guidance,/unmanaged topic/);
  assert.doesNotMatch(selected.guidance,/retired guidance|before edit|older core|unique entry/);
});

test('an existing proof requires the same frozen comparison inputs and effective probe diff', () => {
  const identity = {trustedSha:'default', parent:'parent', candidateArtifact:'skill', patchDigest:'patch',
    reviewContextDigest:'context', routesDigest:'routes', model:'model', effort:'effort', reviewProtocol};
  const previous = {...identity, confirmed:true, model:'model'};
  checkPreviousProbe(previous, identity);
  for (const changed of Object.keys(identity))
    assert.throws(() => checkPreviousProbe(previous, {...identity,[changed]:'different'}), /another probe or review condition/);
});

test('the selected measurement independently pins proof inputs even when the Git revisions are valid', () => {
  const raw = Buffer.from('frozen guidance');
  const solver = { model:'fixture-model', effort:'high' };
  const promotion = {conditions:{...solver,reviewProtocol,reviewContextDigest:sha256(raw),cohortDigest:'frozen-cases'},
    baseline:{skillDigest:'original-control'}};
  const review = {raw, plan:{solver}}, incumbent = {digest:'original-control'};
  verifyMeasuredInputs(promotion, review, 'frozen-cases', incumbent);
  for (const replacement of [
    [{...review, raw:Buffer.from('other committed guidance')}, 'frozen-cases', incumbent],
    [review, 'other valid cases', incumbent],
    [review, 'frozen-cases', {digest:'different-control'}],
    [{...review, plan:{solver:{...solver,effort:'low'}}}, 'frozen-cases', incumbent],
  ]) assert.throws(() => verifyMeasuredInputs(promotion, ...replacement), /selected ARSI comparison/);
});

test('native Evaluator runs three blind pre-fix replays and a private judge using its Cordis patch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-memory-sdk-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = join(dir, 'source'),
    skill = join(dir, 'skill');
  await mkdir(repo);
  await mkdir(skill);
  await git(repo, ['init', '--template=']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await writeFile(join(repo, 'src.js'), 'export const value = 1;\n');
  for (const name of ['.codex', '.agents']) {
    await mkdir(join(repo, name));
    await writeFile(join(repo, name, 'instruction.md'), 'untrusted instructions');
  }
  await writeFile(join(repo, 'caller.js'), "export {value} from './src.js';\n");
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'base']);
  const baseSha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await writeFile(join(repo, 'src.js'), 'export const value = 0;\n');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'pre-review']);
  const headSha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await writeFile(join(repo, 'later-fix.js'), 'post-review information');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'later fix']);
  const probe = { baseSha, headSha },
    diff = { paths: ['src.js'] };
  const inspection = {
    file: 'src.js',
    line: 1,
    side: 'RIGHT',
    sourceQuote: 'export const value = 0;',
  };
  assert.equal(await anchored(repo, probe, diff, inspection), true);
  assert.equal(
    await anchored(repo, probe, diff, { ...inspection, line: 2 }),
    false,
  );
  assert.equal(
    await anchored(repo, probe, diff, { ...inspection, side: 'LEFT' }),
    false,
  );
  await writeFile(join(skill, 'SKILL.md'), 'OFFICIAL-REVIEW-CORE\n');
  await mkdir(join(skill, 'references'));
  await writeFile(join(skill, 'references', 'contracts.md'), '### check-one\nROUTED-CONTRACT-TOPIC\n');
  await writeFile(join(skill, 'references', 'docs.md'), 'UNRELATED-DOCS-TOPIC\n');
  const reviewContextPath = join(dir, 'review-context.json');
  await writeFile(reviewContextPath, JSON.stringify({version:1, incumbentIndex:'OFFICIAL-REVIEW-CORE\n', documents:{
    'AGENTS.md':'FROZEN-REPO-INSTRUCTIONS', 'docs/api.md':'FROZEN-API-GUIDE',
    'docs/other.md':'UNRELATED-REPO-GUIDE',
  }, routes:[
    {paths:['src.js'], documents:['docs/api.md','docs/missing.md'], topics:['contracts','missing']},
    {paths:['docs/'], documents:['docs/other.md'], topics:['docs']},
  ]}));
  const cases = ['1', '2', '3'].map((id) => ({
    id,
    baseSha,
    headSha,
    labels: [
      {
        id: 'private-truth',
        path: 'src.js',
        kind: 'confirmed_fix',
        description: 'value must be positive',
      },
    ],
  }));
  const manifestPath = join(dir, 'cases.json');
  await writeFile(manifestPath, JSON.stringify({ cases }));
  const benchmarkURL = new URL(
    '../src/evaluator-plugin/benchmark.mjs',
    import.meta.url,
  ).href;
  const solverURL = new URL(
    '../src/evaluator-plugin/solver.mjs',
    import.meta.url,
  ).href;
  const moduleSource = [
    "import {access,readFile} from 'node:fs/promises'; import {join} from 'node:path'; import assert from 'node:assert/strict';",
    'import {benchmark} from ' + JSON.stringify(benchmarkURL) + ';',
    'import {solver} from ' + JSON.stringify(solverURL) + ';',
    "export const inject=['evaluator']; export function apply(ctx){",
    "ctx.evaluator.register('benchmark','replay-fixture',v=>v,c=>benchmark(c,async ({prompt,allowReadOnlyTools,schema})=>{assert.equal(allowReadOnlyTools,false);assert.deepEqual(schema.properties.decisions.items.properties.classification.enum,['matched','unmatched']);assert.ok(prompt.includes('private-truth'));return {decisions:Array.from({length:7},(_,i)=>({index:i,classification:i?'unmatched':'matched',labelId:i?'':'private-truth',reason:'semantic comparison'}))};}));",
    "ctx.evaluator.register('solver','skill-fixture',v=>v,c=>solver(c,async ({prompt,cwd,allowReadOnlyTools})=>{",
    "assert.equal(allowReadOnlyTools,true); assert.ok(!prompt.includes('private-truth')); assert.ok(prompt.includes('export const value = 0;'));",
    "for(const text of ['OFFICIAL-REVIEW-CORE','ROUTED-CONTRACT-TOPIC','FROZEN-REPO-INSTRUCTIONS','FROZEN-API-GUIDE']) assert.equal(prompt.split(text).length,2);",
    "for(const text of ['UNRELATED-REPO-GUIDE','UNRELATED-DOCS-TOPIC','docs/missing.md']) assert.ok(!prompt.includes(text));",
    "assert.equal((await readFile(join(cwd,'src.js'),'utf8')).trim(),'export const value = 0;');",
    "await access(join(cwd,'caller.js')); for(const path of ['.git','.agents','.codex','later-fix.js','.cc-review-mounted-skill']) await assert.rejects(access(join(cwd,path)));",
    "return {findings:Array.from({length:7},(_,i)=>({file:'src.js',line:1,severity:'Important',problem:i?'Novel condition '+i:'unexpected zero',evidence:'value changed to zero',ruleId:'check-one'}))};})); }",
  ].join('\n');
  await writeFile(join(dir, 'plugin.mjs'), moduleSource);
  const patchPath = join(dir, 'patch.yaml');
  await writeFile(
    patchPath,
    JSON.stringify([{ insert: [{ id: 'cc-test', name: './plugin.mjs' }] }]),
  );
  const configPath = join(dir, 'run.json');
  await writeFile(
    configPath,
    JSON.stringify({
      services: {
        default: {
          model: 'test',
          base_url: 'http://127.0.0.1:1',
          api_key: '${CC_FIXTURE_NATIVE}',
        },
      },
      benchmark: {
        name: 'replay-fixture',
        config: { manifestPath, repositoryPath: repo },
        solver: {
          name: 'skill-fixture',
          config: {
            skillDirectory: skill,
            repositoryPath: repo,
            reviewContextPath,
          },
        },
      },
      store: {
        name: 'local',
        config: { runIndexDirectory: join(dir, 'index') },
      },
      scheduler: { name: 'local', concurrency: 3 },
      environment: 'local',
      output: { directory: join(dir, 'out') },
      run: { timeoutSeconds: 60, onError: 'abort' },
    }),
  );
  const networkConfigPath = join(dir, 'network.yaml');
  await writeFile(networkConfigPath, '{}\n');
  const result = await new Evaluator().run({
    configPath,
    patchPath,
    networkConfigPath,
    env: { ...process.env, CC_FIXTURE_NATIVE: 'test-only' },
  });
  assert.equal(result.exitCode, 0);
  const summary = aggregate(result.snapshot.records, 30);
  assert.deepEqual(
    [summary.recall, summary.noise, summary.hits, summary.bytes],
    [1, 0, 3, 30],
  );
  assert.equal(summary.maxFindingsPerPr,7);
  assert.equal(summary.overLimitPrCount,3);
  assert.equal(summary.findingSummary.unmatchedCount,18);
  assert.equal(summary.findingSummary.overLimitPrCount,3);
  assert.deepEqual(summary.findingSummary.perPr.map(p=>p.prId).sort(),['1','2','3']);
  assert.ok(summary.findingSummary.perPr.every(p=>p.findingCount===7 && p.unmatched.length===6 && p.changedLines===2 && p.findingLimit===3));
  assert.ok(result.snapshot.records.every(r=>!r.verdict.passed));
  assert.ok(
    result.snapshot.records.every(
      (r) =>
        r.solve.observations.suppliedRuleIds.includes('check-one') &&
        r.solve.observations.reviewProtocol === reviewProtocol &&
        r.solve.observations.headSha === headSha &&
        r.cleanupStatus === 'cleaned',
    ),
  );
  assert.match(await readFile(result.reportPath, 'utf8'), /replay-fixture/);
});
