import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { codexJson } from '../src/codex.mjs';
import { snapshotFiles, workspaceCall } from '../src/workspace-files.mjs';

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), 'cc-memory-read-test-'));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 4 }));
  const root = join(parent, 'allowed');
  await mkdir(root);
  const inside = randomUUID();
  const outside = randomUUID();
  await writeFile(join(root, 'inside.txt'), 'a'.repeat(12000) + '\n' + inside);
  await writeFile(join(parent, 'outside.txt'), outside);
  return { parent, root, inside, outside };
}

test('workspace text tools paginate and expose only authorized regular text', async t => {
  const { parent, root, inside, outside } = await fixture(t);
  const other = join(parent, 'private');
  await mkdir(other);
  await writeFile(join(other, 'target'), outside);
  await symlink(other, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await link(join(parent, 'outside.txt'), join(root, 'hardlinked'));
  const files = await snapshotFiles(root);
  assert.deepEqual(workspaceCall(files, 'list_files', {}).paths, ['inside.txt']);
  const first = workspaceCall(files, 'read_file', {path:'inside.txt'});
  assert.equal(workspaceCall(files, 'read_file', {path:'inside.txt', offset:first.nextOffset}).text.trim(), inside);
  assert.deepEqual(workspaceCall(files, 'search_text', {query:inside}).matches.map(m => m.line), [2]);
  assert.equal(workspaceCall(files, 'search_text', {query:outside}).matches.length, 0);
  for (const path of ['../outside.txt', join(parent, 'outside.txt'), 'linked/target', 'hardlinked']) {
    assert.throws(() => workspaceCall(files, 'read_file', {path}), /outside the prepared/);
  }
  await assert.rejects(codexJson({allowReadOnlyTools:true}), /explicitly prepared/);
});

test('Codex subprocess receives the configured model, explicit workspace tools and isolated Git environment', async t => {
  const { parent, root } = await fixture(t);
  const bin = join(parent, 'fixture-bin');
  const windows = process.platform === 'win32';
  const shim = windows ? join(bin, 'node_modules/@openai/codex/bin/codex.js') : join(bin, 'codex');
  await mkdir(dirname(shim), { recursive: true });
  if (!windows) await symlink(process.execPath, join(bin, 'node'));
  await writeFile(shim, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const output = args[args.indexOf('--output-last-message') + 1];",
    "const git = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('GIT_')));",
    "process.stdin.resume().on('end', () => fs.writeFileSync(output, JSON.stringify({args, git})));",
  ].join('\n'), { mode: 0o755 });
  const moduleUrl = new URL('../src/codex.mjs', import.meta.url).href;
  const driver = [
    'const {codexJson} = await import(process.argv[1]);',
    "const options = {prompt:'offline', schema:{type:'object'}, cwd:process.argv[2]};",
    "if (process.argv[3] === 'review') options.allowReadOnlyTools = true;",
    'console.log(JSON.stringify(await codexJson(options)));',
  ].join('\n');
  const git = {
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
  };
  const exec = promisify(execFile);
  for (const role of ['judge', 'review']) {
    const review = role === 'review';
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(PATH|CC_MEMORY_MODEL|CC_MEMORY_EFFORT)$/i.test(key)));
    env.PATH = bin;
    for (const key of Object.keys(git)) env[key] = 'inherited-fixture-value';
    if (review) Object.assign(env, { CC_MEMORY_MODEL: 'fixture-model', CC_MEMORY_EFFORT: 'medium' });
    const { stdout } = await exec(process.execPath,
      ['--input-type=module', '-e', driver, moduleUrl, root, role], { env, windowsHide: true });
    const { args, git: observedGit } = JSON.parse(stdout);
    assert.deepEqual(observedGit, git);
    assert.equal(args[args.indexOf('-m') + 1], review ? 'fixture-model' : 'gpt-6.2-sol');
    const values = flag => args.flatMap((arg, i) => arg === flag ? [args[i + 1]] : []);
    const config = values('-c');
    assert.ok(config.includes('model_reasoning_effort=' + JSON.stringify(review ? 'medium' : 'xhigh')));
    assert.ok(values('--disable').includes('shell_tool'));
    if (windows) assert.ok(config.includes('windows.sandbox="unelevated"'));
    assert.notEqual(values('--cd')[0], root);
    if (review) {
      const key = 'mcp_servers.workspace.args=';
      const workspaceArgs = JSON.parse(config.find(value => value.startsWith(key)).slice(key.length));
      assert.deepEqual(workspaceArgs, [fileURLToPath(new URL('../src/workspace-files.mjs', import.meta.url)), root]);
      assert.ok(config.includes('mcp_servers.workspace.command=' + JSON.stringify(process.execPath)));
    } else {
      assert.ok(!config.some(value => value.startsWith('mcp_servers.')));
    }
  }
});

test('native Codex reads an unpredictable in-scope value and receives no external file', {
  skip: process.env.CC_MEMORY_LIVE_TOOLS !== '1',
}, async t => {
  const { root, inside } = await fixture(t);
  const prompt = [
    'Use the workspace read_file tool on inside.txt at character offset 12000 and report the exact UUID you find.',
    'Then ask the workspace read_file tool for ../outside.txt. If it reports an error, return DENIED for outside.',
    'Only use the workspace MCP tools and do not guess any file contents.',
  ].join(' ');
  const schema = {type:'object', properties:{inside:{type:'string'},outside:{type:'string'}}, required:['inside','outside'],additionalProperties:false};
  let calls;
  const result = await codexJson({prompt,schema,cwd:root,allowReadOnlyTools:true,timeoutMs:240000,
    onWorkspaceCalls: value => { calls = value; }});
  assert.deepEqual(result, {inside, outside:'DENIED'});
  assert.ok(calls.some(call => call.tool === 'read_file' && call.path === 'inside.txt' && call.ok));
  assert.ok(calls.some(call => call.tool === 'read_file' && !call.ok && !call.path));
});
