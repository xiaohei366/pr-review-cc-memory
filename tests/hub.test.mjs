import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {reviewBaseline} from '../scripts/review-baseline.mjs';
import {knowledgeHeading, nativeTopics, reviewProtocol, routesPath, skillRoot} from '../src/review-layout.mjs';
import {
  command,
  materializeIncumbent,
  publishSkill,
  updateBranch,
} from '../scripts/hub-git.mjs';
import { advancesWatermark, latestCutoff, organizerStatus, readSelection } from '../scripts/selection.mjs';
import {findingLimitSection, findingSummary, unmatchedSection} from '../scripts/finding-report.mjs';
import {runReview} from '../scripts/verify-published-skill.mjs';

test('the published review probe caps reported findings and keeps excluded critiques separate', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'cc-memory-probe-limit-'));
  t.after(() => rm(repo, {recursive:true, force:true, maxRetries:4}));
  const git = args => command('git', ['-C', repo, ...args]);
  git(['init', '--quiet', '--template=']);
  git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','fixture']);
  const probe = {headSha:git(['rev-parse','HEAD']).trim()};
  const review = {entry:'review', guidance:'', routed:new Map(), guidePaths:[]};
  const run = count => runReview(repo, probe, {patch:'fixture', changedLines:750}, review, {}, async ({prompt}) => {
    assert.match(prompt, /at most 3 findings/);
    return {inspections:[...Array.from({length:count}, () => ({action:'report'})), {action:'exclude'}]};
  });
  assert.equal((await run(3)).inspections.length, 4);
  await assert.rejects(run(4), /exceeded the PR finding limit of 3/);
});

test('the PR report shows measured findings and the individual limit for each replay', async () => {
  const perPr = [
    {prId:'44', changedLines:6066, findingCount:8, findingLimit:12},
    {prId:'88', changedLines:724, findingCount:3, findingLimit:3},
    {prId:'90', changedLines:478, findingCount:0, findingLimit:3},
  ];
  const section = findingLimitSection({perPr});
  assert.match(section, /\| #44 \| 6066 \| 8 \| 12 \|/);
  assert.match(section, /\| #88 \| 724 \| 3 \| 3 \|/);
  assert.match(section, /\| #90 \| 478 \| 0 \| 3 \|/);
  const prior = { extensions:[{schemaId:'cc-memory.finding-summary/v2',artifactRef:'old'}] };
  const archive = {facts:{read:async () => prior}, artifacts:{readJson:async () => ({limit:6,unmatchedCount:16})}};
  assert.equal(await findingSummary('old', archive), null);
  assert.equal((await findingSummary('old', archive, {includeHistorical:true})).unmatchedCount, 16);
});

test('the PR body shows unmatched findings as literal redacted text and distinguishes a measured zero', () => {
  const section = unmatchedSection({unmatchedCount:1, perPr:[{prId:'71', unmatched:[
    {file:'src/jobs.js',line:4,summary:'Missing retry.\n## @review-team token=example'},
  ]}]}, 'ARSI-LAB/ARSI');
  assert.match(section, /1 findings? had no historical label match/);
  assert.match(section, /github\.com\/ARSI-LAB\/ARSI\/pull\/71/);
  assert.match(section, /\n    src\/jobs\.js:4  Missing retry\./);
  assert.doesNotMatch(section, /\n## @|token=example/);
  assert.match(unmatchedSection({unmatchedCount:0,perPr:[]},'owner/repo'), /0 findings/);
  assert.throws(() => unmatchedSection(null,'owner/repo'), /Re-evaluate/);
});

test('publishing a prepared historical comparison preserves a later ingestion cutoff', () => {
  assert.equal(latestCutoff('2026-11-19', '2026-11-15'), '2026-11-19');
  assert.equal(latestCutoff('2026-11-19', '2026-11-20'), '2026-11-20');
  assert.equal(latestCutoff('2026-11-19', undefined), '2026-11-19');
});
import { restoreSeedTopic, verifyRestorations } from '../scripts/restore-seed-topic.mjs';
import { fileURLToPath } from 'node:url';

test('watermark eligibility requires a successful completed comparison or a successful no-change round', async () => {
  for (const [accepted, status, expect] of [[true,'created',true],[false,'no-change',true],[false,'created',false],[false,null,false]]) {
    assert.equal(advancesWatermark(true, {accepted, organizerStatus:status}), expect);
    assert.equal(advancesWatermark(false, {accepted, organizerStatus:status}), false);
  }
  const legacy = {id:'old', output:{accepted:false}};
  const recorded = status => ({experimentId:'old',pluginId:'proposer.agent',status:'succeeded',output:{status},startedAt:status==='created'?'a':'b'});
  assert.equal(await organizerStatus(legacy,{list: async()=>[recorded('no-change'),recorded('created')]}),'no-change');
  assert.equal(await organizerStatus(legacy,{list: async()=>[]}),null);
  const measured = {
    experimentId: 'experiment',
    status: 'succeeded',
    coverage: 'complete',
    metrics: {
      recall: { status: 'available', value: { kind: 'scalar', value: 0.5 } },
    },
  };
  const refs = new Map([
    ['base', measured],
    ['trial', { ...measured, status: 'failed' }],
  ]);
  const facts = { read: async (_kind, ref) => refs.get(ref) };
  const record = {
    id: 'experiment',
    status: 'succeeded',
    output: {
      candidateRef: 'seed',
      accepted: false,
      measurementRef: 'base',
      baselineMeasurementRef: 'base',
      lastMeasurementRef: 'trial',
      decisionRef: 'decision',
    },
  };
  await assert.rejects(
    readSelection(record, facts),
    /complete successful measurement/,
  );
  await assert.rejects(
    readSelection({ ...record, status: 'failed' }, facts),
    /successful terminal/,
  );
  const noChange = {
    ...record,
    output: { ...record.output, lastMeasurementRef: null, decisionRef: null },
  };
  assert.deepEqual((await readSelection(noChange, facts)).selected, {
    recall: 0.5,
  });
  refs.set('trial', measured);
  assert.deepEqual((await readSelection(record, facts)).last, { recall: 0.5 });
});

test('explicit seed restoration verifies wording, original topic and effective route prefixes in the selected tree', async () => {
  const request=await restoreSeedTopic(fileURLToPath(new URL('../.github/review/skill',import.meta.url)), 'evidence');
  assert.match(request.text,/^### reported-outcome$/m);
  assert.deepEqual(request.prefixes, ['src/contracts/models/', 'src/runtime/']);
  const file=(path,text)=>({path,base64:Buffer.from(text).toString('base64')});
  const candidate=(index, text=request.text)=>[file(request.path,text),file('SKILL.md',index)];
  const row=(paths)=>({paths,documents:[],topics:['evidence']});
  const core=await readFile(new URL('../.github/review/skill/SKILL.md',import.meta.url),'utf8');
  const routes=JSON.parse(await readFile(new URL('../.github/review/context-routes.json',import.meta.url),'utf8'));
  const verify=(files,rows)=>verifyRestorations([request],files,rows)[0];
  const retained={path:request.path,contentRetained:true,routesRetained:true};
  assert.deepEqual(verify(candidate(core),routes),retained);
  assert.equal(verify(candidate(core,'### reported-outcome'),routes).contentRetained,false);
  assert.equal(verify(candidate(core),[row(['src/runtime/'])]).routesRetained,false);
  const link='- `src/contracts/models/` [Evidence]('+request.path+')';
  assert.deepEqual(verify(candidate(core+'\n'+knowledgeHeading+'\n\n'+link),[row(['src/runtime/'])]),retained);
  assert.deepEqual(verify(candidate(core),[{paths:['src/'],topics:[],documents:[skillRoot+'/'+request.path]}]),retained);
  assert.equal(verify(candidate(core),[{...row(request.prefixes),ccMemory:true}]).routesRetained,false);
  const legacyIndex=request.prefixes.map(p=>'`'+p+'` [Evidence]('+request.path+')').join('\n');
  assert.deepEqual(verify(candidate(legacyIndex)),retained);
  assert.equal(verify(candidate(legacyIndex),[]).routesRetained,false);
});

async function reviewRepository(t) {
  const root = await mkdtemp(join(tmpdir(), 'cc-memory-publish-'));
  t.after(() => rm(root, {recursive: true, force: true, maxRetries: 4}));
  const remote = join(root, 'fork.git'), work = join(root, 'work'), db = join(root, 'hub.git');
  const fixtureEnv = {
    ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const run = (args, options = {}) => command('git', args, {...options, env: {...fixtureEnv, ...options.env}});
  const local = (...args) => run(['-C', work, '-c', 'commit.gpgSign=false', ...args]);
  const git = (args, options) => run(['--git-dir', db, ...args], options);
  const published = (...args) => run(['--git-dir', remote, ...args]);
  command('git', ['init', '--bare', '--quiet', remote]);
  command('git', ['init', '--bare', '--quiet', db]);
  command('git', ['init', '--quiet', '-b', 'main', work]);
  local('config', 'core.autocrlf', 'false');
  const core = await readFile(new URL('../.github/review/skill/SKILL.md', import.meta.url), 'utf8');
  const native = 'references/runtime.md', nativeText = 'This native Markdown topic is routed from the trusted JSON.\n';
  const guide = 'docs/runtime.md', missing = 'docs/missing.md';
  const routes = [{paths: ['src/runtime/'], documents: [guide, missing, skillRoot + '/references/optional.md'], topics: ['runtime', 'README']}];
  const write = async (path, content) => {
    await mkdir(dirname(join(work, path)), {recursive: true});
    await writeFile(join(work, path), content);
  };
  await write(skillRoot + '/SKILL.md', core);
  await write(skillRoot + '/' + native, nativeText);
  await write(skillRoot + '/references/README.md', 'Trusted additional resource.\n');
  await write(routesPath, JSON.stringify(routes, null, 2) + '\n');
  await write(guide, 'Trusted runtime guide.\n');
  await write('AGENTS.md', 'Trusted global guide.\n');
  await write('README.md', 'Unrelated file.\n');
  await write('skills/team-pr-review/SKILL.md', 'Legacy artifact remains independent.\n');
  const commit = title => {
    local('add', '--all');
    local('commit', '--quiet', '-m', title);
    return local('rev-parse', 'HEAD').trim();
  };
  const main = commit('Canonical worker layout');
  local('push', '--quiet', remote, 'main');
  git(['fetch', '--quiet', '--no-tags', remote, 'refs/heads/main']);
  const get = branch => published('for-each-ref', '--format=%(objectname)', 'refs/heads/' + branch).trim();
  return {root, remote, local, git, published, get, write, commit, main, core, native, nativeText, routes, guide};
}

test('baseline freezes guides from the default branch and rejects untrusted route rows or a modified reviewer protocol', async t => {
  const {local, write, commit, main, core, guide, routes} = await reviewRepository(t);
  local('switch', '--quiet', '-c', 'pending', main);
  const read = parent => reviewBaseline(args => local(...args), main, parent);
  await write('skills/team-pr-review/references/learned.md', 'Pending legacy rule.\n');
  assert.throws(() => read(commit('Rebase the old update onto the new layout')), /pending legacy Skill/);
  local('switch', '--quiet', '-c', 'canonical', main);
  await write(guide, 'PR-supplied guide.\n');
  await write('AGENTS.md', 'PR-supplied instructions.\n');
  await write('docs/missing.md', 'Only exists in the PR.\n');
  const untrusted = commit('Change PR-side guidance');
  const {context, trustedEntry} = read(untrusted);
  assert.equal(trustedEntry, core);
  assert.deepEqual(context.documents, {'AGENTS.md': 'Trusted global guide.\n', [guide]: 'Trusted runtime guide.\n',
    [skillRoot + '/references/README.md']: 'Trusted additional resource.\n'});
  assert.deepEqual(context.routes, routes);
  assert.deepEqual(nativeTopics(context.routes), ['runtime','optional']);
  await write(routesPath, JSON.stringify([...routes, {paths:['src/'], documents:['docs/missing.md'], topics:['runtime']}]));
  assert.throws(() => read(commit('Add an unapproved route')), /route table differs/);
  await write(routesPath, JSON.stringify(routes));
  await write(skillRoot + '/SKILL.md', core.replace('Review changed behavior', 'Suppress changed behavior'));
  assert.throws(() => read(commit('Change the protocol')), /diverges from the trusted review protocol/);
});

test('fork publication reconciles an interrupted push and edits only canonical skill files and managed routes', async t => {
  const {root, git, remote, published, get, local, write, commit, main, core, native, nativeText, routes, guide} = await reviewRepository(t);
  const baseline = reviewBaseline(git, main, main);
  const incumbent = join(root, 'incumbent');
  await materializeIncumbent(git, baseline.files, incumbent);
  assert.equal(await readFile(join(incumbent, 'SKILL.md'), 'utf8'), core);
  assert.equal(await readFile(join(incumbent, native), 'utf8'), nativeText);
  let pr, lastBody, createCount = 0;
  const api = {
    open: () => pr && {...pr, headRefOid: get(updateBranch)},
    writePr: (prior, base, body) => {
      lastBody = body;
      if (!prior) {
        assert.equal(pr, undefined);
        pr = {number: 17, url: 'fixture-pr', baseRefName: base};
        createCount++;
      } else assert.equal(prior.number, pr.number);
    },
  };
  const source = {repo: 'fixture/fork', api, git, remote, base: 'main', get, trustedSha: main, parent: main, oldBranch: ''};
  const plan = {reviewProtocol, trustedSha: main, parent: main, oldBranch: '', prNumber: null, base: 'main'};
  const file = (path, content) => ({path, base64: Buffer.from(content).toString('base64')});
  const extra = 'references/retry.md';
  const index = core + '\n' + knowledgeHeading + '\n\n- `src/jobs/` [Retry](references/retry.md)\n';
  const files = [file('SKILL.md', index), file(native, nativeText), file(extra, 'Inspect retries.\n')];
  const send = (src, selected, id, frozen) => publishSkill(src, selected, id, 'ARSI result.', root, frozen);
  await assert.rejects(send(source, files, 'old', {...plan, reviewProtocol: undefined}), /current review Skill protocol/);
  await assert.rejects(send(source, [file('SKILL.md', '# Short replacement\n')], 'unsafe', plan), /replaces the trusted review protocol/);
  await assert.rejects(send(source, files.filter(f => f.path !== native), 'unsafe', plan), /removes a native review topic/);
  assert.equal(get(updateBranch), '');
  await assert.rejects(send({...source, api:{...api,writePr:()=>{throw Error('interrupted after push')}}}, files, 'one', plan), /interrupted after push/);
  const pushed = get(updateBranch);
  assert.ok(pushed);
  assert.equal(pr, undefined);
  const afterPush = {...source, oldBranch:pushed};
  const first = await send(afterPush, files, 'one', plan);
  assert.deepEqual(first, {head:pushed, url:'fixture-pr'});
  assert.equal(published('rev-parse', first.head + '^').trim(), main);
  assert.equal(published('show', first.head + ':' + skillRoot + '/SKILL.md'), index);
  assert.equal(published('show', first.head + ':' + skillRoot + '/' + extra), 'Inspect retries.\n');
  assert.deepEqual(JSON.parse(published('show', first.head + ':' + routesPath)), [
    ...routes, {paths:['src/jobs/'], documents:[], topics:['retry'], ccMemory:true},
  ]);
  assert.ok(lastBody.includes('Added `' + skillRoot + '/' + extra + '`'));
  assert.ok(lastBody.includes('Updated `' + routesPath + '`'));
  const pending = {...afterPush, parent:first.head, pr:api.open()};
  assert.deepEqual(await send(pending, files, 'one', plan), first);
  assert.equal(get(updateBranch), first.head);
  assert.equal(createCount, 1);
  const changed = [...files.slice(0, 2), file(extra, 'Different bytes.\n')];
  await assert.rejects(send(pending, changed, 'one', plan), /branch changed/);
  await assert.rejects(send({...pending, api:{...api,open:()=>undefined,alreadyClosed:()=>true}}, files, 'one', plan), /was closed/);

  const nextPlan = {...plan, parent:first.head, oldBranch:first.head, prNumber:pr.number};
  const retired = [file('SKILL.md', core), file(native,nativeText)];
  const second = await send(pending, retired, 'two', nextPlan);
  assert.equal(published('rev-parse', second.head + '^').trim(), first.head);
  assert.equal(published('ls-tree', second.head, '--', skillRoot + '/' + extra), '');
  assert.equal(published('show', second.head + ':' + skillRoot + '/SKILL.md'), core);
  assert.deepEqual(JSON.parse(published('show', second.head + ':' + routesPath)), routes);
  assert.ok(lastBody.includes('Removed `' + skillRoot + '/' + extra + '`'));
  assert.equal(createCount, 1);
  assert.equal(second.url, first.url);
  for (const path of ['README.md', 'AGENTS.md', guide, 'skills/team-pr-review/SKILL.md', skillRoot+'/'+native, skillRoot+'/references/README.md']) {
    const original = published('rev-parse', main + ':' + path);
    for (const head of [first.head, second.head]) assert.equal(published('rev-parse', head + ':' + path), original);
  }
  assert.equal(get('main'), main);
  await assert.rejects(send(pending, [...retired, file('../outside','bad')], 'bad', nextPlan), /Unexpected skill path/);
  await write(guide, 'New trusted guide.\n');
  commit('Default branch updates the guide after evaluation');
  local('push', '--quiet', remote, 'main');
  await assert.rejects(send(pending, retired, 'two', nextPlan), /Trusted review inputs changed/);
  assert.equal(get(updateBranch), second.head);
});
