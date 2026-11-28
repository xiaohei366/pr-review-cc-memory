import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultModel = process.env.CC_MEMORY_MODEL || 'gpt-6.2-sol';
export const defaultEffort = process.env.CC_MEMORY_EFFORT || 'xhigh';

export const gitEnvironment = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'credential.helper',
  GIT_CONFIG_VALUE_0: '',
};

const workspaceServer = fileURLToPath(new URL('./workspace-files.mjs', import.meta.url));

function launcher() {
  if (process.platform !== 'win32') return ['codex'];
  for (const dir of process.env.PATH.split(delimiter).filter(Boolean)) {
    const exe = resolve(dir, 'codex.exe');
    if (existsSync(exe)) return [exe];
    const shim = resolve(dir, 'node_modules/@openai/codex/bin/codex.js');
    if (existsSync(shim)) return [process.execPath, shim];
  }
  throw new Error('Install the Codex CLI and sign in before starting.');
}

export async function codexJson({prompt,schema,cwd,signal,allowReadOnlyTools=false,onWorkspaceCalls,timeoutMs=900000,model=defaultModel,effort=defaultEffort}) {
  if (allowReadOnlyTools && !cwd) throw Error('Read-only tools require an explicitly prepared directory');
  const dir = await mkdtemp(join(tmpdir(),'cc-memory-codex-'));
  try {
    const schemaPath = join(dir,'schema.json'), output = join(dir,'result.json');
    await writeFile(schemaPath,JSON.stringify(schema));
    const emptyGh = join(dir,'gh');
    const cliWorkspace = join(dir, 'empty');
    await Promise.all([mkdir(emptyGh), mkdir(cliWorkspace)]);
    const allow = /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|LANG|LC_ALL|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|CODEX_HOME|HOMEDRIVE|HOMEPATH|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA)$/i;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>allow.test(k)));
    env.GH_CONFIG_DIR = emptyGh;
    Object.assign(env, gitEnvironment);
    const [file,...prefix]=launcher();
    const args = [...prefix, '--ask-for-approval', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check',
      '-m', model, '-c', 'model_reasoning_effort=' + JSON.stringify(effort), '-c', 'project_doc_max_bytes=0',
      '-c', 'default_permissions="cc_memory"', '-c', 'permissions.cc_memory.filesystem={":workspace_roots"="read"}',
      '-c', 'web_search="disabled"', '--enable', 'skip_host_skill_discovery'];
    for (const feature of ['shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'browser_use', 'computer_use',
      'image_generation', 'memories', 'multi_agent', 'multi_agent_v2', 'code_mode']) args.push('--disable', feature);
    if (process.platform === 'win32') args.push('-c', 'windows.sandbox="unelevated"');
    const audit = join(dir, 'workspace-calls.jsonl');
    if (allowReadOnlyTools) {
      const serverArgs = [workspaceServer, resolve(cwd)];
      if (onWorkspaceCalls) {
        await writeFile(audit, '', {mode:0o600});
        serverArgs.push(audit);
      }
      // No repository-provided commands or server configuration are loaded.
      args.push('-c', 'mcp_servers.workspace.command=' + JSON.stringify(process.execPath),
        '-c', 'mcp_servers.workspace.args=' + JSON.stringify(serverArgs),
        '-c', 'mcp_servers.workspace.required=true', '-c', 'mcp_servers.workspace.startup_timeout_sec=60');
    }
    args.push('--cd', cliWorkspace, '--output-schema', schemaPath, '--output-last-message', output, '-');
    await new Promise((ok,fail)=>{
      const child=execFile(file,args,{cwd:dir,env,windowsHide:true,signal,timeout:timeoutMs,maxBuffer:16*1024*1024},(error,_stdout,stderr)=>{
        if (!error) return ok();
        // Keep prompts and transcript material out of diagnostics.
        const kind=/quota|rate limit/i.test(stderr)?'quota':/authentica|unauthorized/i.test(stderr)?'authentication':/invalid.*schema|invalid_json_schema/i.test(stderr)?'output schema':/model.*(unavailable|not found|not supported)/i.test(stderr)?'model unavailable':'execution';
        fail(new Error('Codex '+kind+' failed ('+(error.code??error.signal??'unknown')+').'));
      });
      child.stdin.on('error',err=>{if(err.code!=='EPIPE')fail(err)});
      child.stdin.end(prompt);
    });
    if (allowReadOnlyTools && onWorkspaceCalls) {
      const calls = (await readFile(audit, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
      await onWorkspaceCalls(calls);
    }
    return JSON.parse(await readFile(output,'utf8'));
  } finally {
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}
