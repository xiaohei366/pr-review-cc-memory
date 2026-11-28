import { chmod, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export function agentBinding(binding, model, effort, platform = process.platform) {
  const options = [...binding.config.options];
  for (const [key, value] of [['model', model], ['model_reasoning_effort', effort]]) {
    const index = options.findIndex(token => token.startsWith(key + '='));
    if (index < 1 || options[index - 1] !== '-c') throw Error('Missing native model option: ' + key);
    options[index] = key + '=' + JSON.stringify(value);
  }
  if (platform === 'win32') options.push('-c', 'windows.sandbox="unelevated"');
  return { ...binding, config: { ...binding.config, options } };
}

const allowed =
  /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|LANG|LC_ALL|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|HOMEDRIVE|HOMEPATH|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA)$/i;

/** Only the outer hub may use GitHub credentials or developer Codex history. */
export async function withExperimentEnv(runDirectory, callback) {
  const sourceHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  // Keep native sign-in outside the run, Git checkout and ARSI artifacts. On
  // Windows use the user's LocalAppData Temp ACL regardless of a shared TMP.
  const privateTemp =
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Temp')
      : tmpdir();
  await mkdir(privateTemp, { recursive: true });
  const profile = await mkdtemp(join(privateTemp, 'cc-memory-codex-'));
  let gh;
  try {
    const auth = join(profile, 'auth.json');
    try {
      await copyFile(join(sourceHome, 'auth.json'), auth);
      await chmod(auth, 0o600);
    } catch (e) {
      // Native sign-ins configured for OS keychain may have no auth.json.
      if (e.code !== 'ENOENT') throw e;
    }
    gh = await mkdtemp(join(runDirectory, 'empty-gh-'));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => allowed.test(key)),
    );
    Object.assign(env, {
      CODEX_HOME: profile,
      GH_CONFIG_DIR: gh,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '',
    });
    return await callback(env);
  } finally {
    await Promise.all(
      [profile, gh]
        .filter(Boolean)
        .map((path) =>
          rm(path, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 150,
          }),
        ),
    );
  }
}
