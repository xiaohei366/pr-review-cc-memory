import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classificationPrompt, combineRepairLabels } from '../scripts/collect-github.mjs';
import { git } from '../src/ingest/common.mjs';
import { batchRepairs, repairEvidenceBatches, triageByteLimit } from '../src/ingest/repair-evidence.mjs';

async function repository(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'cc-repair-test-'));
  t.after(() => rm(cwd, {recursive:true, force:true, maxRetries:4}));
  const run = (...args) => git(cwd, args);
  const write = (file, text) => writeFile(join(cwd, file), text);
  const head = async () => (await run('rev-parse', 'HEAD')).trim();
  const commit = async title => {
    await run('add', '--all');
    await run('-c','commit.gpgSign=false','commit','-qm', title);
    return head();
  };
  await run('init', '--template=', '-b', 'main');
  await run('config', 'user.name', 'Fixture');
  await run('config', 'user.email', 'fixture@invalid');
  await write('lib.ts', 'export const value = 1;\n');
  await write('caller.ts', 'export const caller = value;\n');
  await commit('Initial');
  return {cwd, run, write, head, commit};
}

test('a rebased snapshot keeps a cross-file fix while excluding a large unrelated destination change', async t => {
  const {cwd, run, write, head, commit} = await repository(t);
  await run('switch','-c','reviewed');
  await write('lib.ts', 'export const value = 2;\n');
  const reviewed = await commit('PR under review');
  await run('switch','main');
  await write('upstream-only', 'independent upstream data\n'.repeat(7000));
  await commit('Unrelated destination change');
  await run('switch','-c','rebased');
  await run('-c','commit.gpgSign=false','cherry-pick', reviewed);
  await write('caller.ts', 'export const caller = value < 1 ? 1 : value;\n');
  const final = await commit('Fix the caller instead of the commented library');
  assert.ok(Buffer.byteLength(await run('diff', reviewed, final)) > triageByteLimit);
  await run('switch','main');
  await run('-c','commit.gpgSign=false','merge','--no-ff','--no-edit','rebased');
  const parts = await repairEvidenceBatches(cwd, reviewed, final, await head(), JSON.stringify);
  assert.deepEqual(parts.map(files => files.map(f => f.path)), [['caller.ts']]);
  assert.match(parts[0][0].finalPr, /value < 1/);
  assert.equal(parts[0][0].merged,'same as finalPr');
  // A maintainer can resolve the final merge differently from the proposed PR.
  const base = (await run('rev-parse', 'HEAD^1')).trim();
  const modifiedMerge = (await run('-c','commit.gpgSign=false','commit-tree', base + '^{tree}', '-p', base, '-p', final, '-m','Discard PR changes')).trim();
  const rejectedRepair = await repairEvidenceBatches(cwd, reviewed, final, modifiedMerge, JSON.stringify);
  assert.equal(rejectedRepair[0][0].merged, '');
});

test('an unresolved projection or an unrelated PR head cannot supply labels', async t => {
  const {cwd,run,write,head,commit} = await repository(t);
  await run('switch','-c','reviewed');
  await write('lib.ts','export const value = "reviewed";\n');
  const reviewed = await commit('Originally reviewed');
  await run('switch','main');
  await write('lib.ts','export const value = "upstream";\n');
  const base = await commit('Conflicting destination change');
  await run('switch','-c','final');
  await write('lib.ts','export const value = "resolved";\n');
  const final = await commit('Resolved PR');
  await run('switch','main');
  await run('-c','commit.gpgSign=false','merge','--no-ff','--no-edit','final');
  const merged = await head();
  await assert.rejects(repairEvidenceBatches(cwd,reviewed,final,merged,JSON.stringify), /merge conflicts projecting/);
  await assert.rejects(repairEvidenceBatches(cwd,reviewed,base,merged,JSON.stringify), /merged commit parents/);
});

test('triage budgets cover serialized prompts, and partition boundaries never split or drop a file', () => {
  const files=['one','two','three'].map(path=>({path,finalPr:'字'.repeat(130),merged:'same as finalPr'}));
  const threads=[{id:'1',comment:'Actionable request'}], sha='a'.repeat(40);
  const prompt=part=>classificationPrompt(threads,sha,part);
  const oneFile=Math.max(...files.map(f=>Buffer.byteLength(prompt([f]))));
  const parts=batchRepairs(files,prompt,oneFile);
  assert.deepEqual(parts.flat(),files);
  assert.equal(parts.length,3);
  assert.ok(parts.every(part=>Buffer.byteLength(prompt(part))<=oneFile));
  assert.throws(()=>batchRepairs(files,prompt,Buffer.byteLength(prompt([]))), /Complete repair evidence exceeds/);
  assert.throws(()=>batchRepairs([],prompt,1),/threads alone/);
  assert.deepEqual(batchRepairs([],prompt),[[]]);
});

test('a verified cross-file repair witness survives other partitions while unacted requires complete agreement', () => {
  const row=(id,kind,path=null)=>({id,kind,repairPath:path,reason:'local decision'});
  const unacted=row('one','unacted_critique'), second=row('two','unacted_critique');
  const confirmed=row('one','confirmed_fix','caller.ts');
  const result=combineRepairLabels([[unacted,second],[confirmed,second],[unacted,second]]);
  assert.deepEqual(result[0],confirmed);
  assert.equal(result[1].kind,'unacted_critique');
  assert.match(result[1].reason,/all 3 evidence partitions/);
  assert.throws(()=>combineRepairLabels([[unacted],[row('one','non_actionable')]]),/disagree/);
});
