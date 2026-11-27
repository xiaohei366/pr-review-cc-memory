import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withExperimentEnv } from '../scripts/experiment-env.mjs';

test('the run receives an isolated Codex profile and drops inherited GitHub credentials even on failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-memory-env-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const source = join(dir, 'source');
  await mkdir(source);
  await writeFile(join(source, 'auth.json'), '{"fixture":true}');
  await writeFile(join(source, 'config.toml'), '# non-inherited setting');
  await mkdir(join(source, 'sessions'));
  const overrides = { CODEX_HOME: source, GH_TOKEN: 'fixture', GITHUB_TOKEN: 'fixture', GITHUB_PERSONAL_ACCESS_TOKEN: 'fixture', CODEX_WINDOWS_REGISTERED_CORE: 'fixture' };
  for (const [key, value] of Object.entries(overrides)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  let profile;
  await assert.rejects(withExperimentEnv(dir, async env => {
    profile = env.CODEX_HOME;
    assert.notEqual(profile, source);
    assert.deepEqual(await readdir(profile), ['auth.json']);
    assert.equal(await readFile(join(profile, 'auth.json'), 'utf8'), '{"fixture":true}');
    assert.deepEqual(await readdir(env.GH_CONFIG_DIR), []);
    for (const key of Object.keys(overrides).filter(key => key !== 'CODEX_HOME')) assert.equal(env[key], undefined);
    assert.equal(env.GIT_CONFIG_KEY_0, 'credential.helper');
    assert.equal(env.GIT_CONFIG_VALUE_0, '');
    throw new Error('test interruption');
  }), /test interruption/);
  await assert.rejects(access(profile), { code: 'ENOENT' });
  assert.equal(await readFile(join(source,'auth.json'),'utf8'), '{"fixture":true}');
});
