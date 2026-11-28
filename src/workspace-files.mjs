import { appendFile, lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

// Only the trusted launcher chooses the root. Model arguments index the snapshot
// by exact relative name and are never passed to a filesystem or shell API.
export async function snapshotFiles(root) {
  const files = new Map();
  if (!(await lstat(root)).isDirectory()) throw Error('Expected a prepared directory');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  async function visit(dir, prefix) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (['.git', '.codex', '.agents'].includes(entry.name.toLowerCase())) continue;
      const disk = join(dir, entry.name);
      const name = prefix + entry.name;
      if (entry.isSymbolicLink() || (await realpath(disk)) !== disk) continue;
      if (entry.isDirectory()) {
        await visit(disk, name + '/');
      } else if (entry.isFile() && (await lstat(disk)).nlink === 1) {
        const raw = await readFile(disk);
        if (raw.includes(0)) continue;
        try { files.set(name, decoder.decode(raw)); } catch (error) {
          if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
        }
      }
    }
  }
  await visit(await realpath(root), '');
  return files;
}

const offset = { type: 'integer', minimum: 0, description: 'Zero-based offset; use nextOffset to continue.' };
function tool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } };
}
const path = { type: 'string', description: 'Exact slash-separated workspace-relative file name.' };
const tools = [
  tool('list_files', 'List text files in the prepared workspace, sorted by path. Optional path prefix.', { prefix: {type:'string'}, offset }),
  tool('read_file', 'Read a UTF-8 text file, paged by character offset. Follow nextOffset for the entire file.', { path, offset }, ['path']),
  tool('search_text', 'Find a case-sensitive literal in all workspace text files or a single path. Returns matching line numbers and excerpts, paged by match offset.', { query: {type:'string'}, path, offset }, ['query']),
];

export function workspaceCall(files, name, args) {
  if (!args || typeof args !== 'object') throw Error('Expected tool arguments');
  const start = args.offset ?? 0;
  if (!Number.isSafeInteger(start) || start < 0) throw Error('Invalid offset');
  const names = [...files.keys()].sort();
  if (name === 'list_files') {
    const selected = names.filter((p) => p.startsWith(args.prefix ?? ''));
    return { paths: selected.slice(start, start + 128), nextOffset: start + 128 < selected.length ? start + 128 : null };
  }
  if (args.path !== undefined && !files.has(args.path)) throw Error('File is outside the prepared text snapshot or does not exist');
  if (name === 'read_file') {
    if (typeof args.path !== 'string') throw Error('A file name is required');
    const text = files.get(args.path);
    const end = Math.min(start + 12000, text.length);
    return { path: args.path, offset: start, text: text.slice(start, end), nextOffset: end < text.length ? end : null };
  }
  if (name !== 'search_text') throw Error('Unknown workspace tool');
  if (typeof args.query !== 'string' || !args.query || args.query.includes('\n')) throw Error('Expected a single-line literal');
  const matches = [];
  let seen = 0;
  for (const file of args.path === undefined ? names : [args.path]) {
    let line = 0;
    for (const content of files.get(file).split('\n')) {
      line++;
      const index = content.indexOf(args.query);
      if (index < 0 || seen++ < start) continue;
      if (matches.length === 32) return { matches, nextOffset: start + 32 };
      matches.push({ path: file, line, excerpt: content.slice(Math.max(0, index - 100), index + 240) });
    }
  }
  return { matches, nextOffset: null };
}

async function serve(root, audit) {
  const files = await snapshotFiles(root);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue; // MCP notifications have no response.
    const response = { jsonrpc: '2.0', id: request.id };
    switch (request.method) {
      case 'initialize':
        response.result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: 'cc-memory-workspace', version: '1.0.0' } };
        break;
      case 'ping': response.result = {}; break;
      case 'tools/list': response.result = { tools }; break;
      case 'tools/call': {
        let value;
        let isError = false;
        const { name, arguments: args = {} } = request.params;
        try { value = workspaceCall(files, name, args); }
        catch (error) { value = { error: error.message }; isError = true; }
        if (audit && tools.some((tool) => tool.name === name)) {
          const entry = { tool: name, ok: !isError };
          if (files.has(args.path)) entry.path = args.path;
          if (!isError) {
            entry.offset = args.offset ?? 0;
            entry.nextOffset = value.nextOffset;
            if (name === 'read_file') entry.characters = value.text.length;
          }
          await appendFile(audit, JSON.stringify(entry) + '\n', {mode:0o600});
        }
        response.result = { content: [{ type: 'text', text: JSON.stringify(value) }], isError };
        break;
      }
      default: response.error = { code: -32601, message: 'Method not found' };
    }
    process.stdout.write(JSON.stringify(response) + '\n');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await serve(process.argv[2], process.argv[3]);
}
