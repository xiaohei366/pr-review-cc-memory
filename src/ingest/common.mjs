import { execFile as execFileCallback } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
export const digest = (value) =>
  createHash('sha256').update(value).digest('hex');
export const isMain = (url) =>
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === url;
export async function command(file, args, options = {}) {
  const result = await execFile(file, args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 48 * 1024 * 1024,
    timeout: 90000,
    ...options,
  });
  return result.stdout;
}
export const git = (cwd, args) =>
  command(
    'git',
    [
      '--no-pager',
      '-c',
      'core.hooksPath=/dev/null',
      '--literal-pathspecs',
      ...args,
    ],
    { cwd },
  );
export async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}
export function redact(text, { preserveMarkup = false } = {}) {
  const sanitized = text
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
      '[redacted]',
    )
    .replace(
      /\b(?:gh[pousr]_|github_pat_|sk[-_]|AKIA|ASIA|xox[bpa]-)[A-Za-z0-9_-]{8,}/g,
      '[redacted]',
    )
    .replace(/\bBearer\s+\S+/gi, '[redacted]')
    .replace(/(?:https?|ssh):\/\/[^\s)]+/gi, '[link]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(
      /(?:[A-Za-z]:[\\/]|\/(?:Users|home|tmp)\/)[^\s"'<>)]*/gi,
      '[local-path]',
    )
    .replace(
      /\b(?:api[_-]?key|password|passwd|secret|token|credential|access[_-]?key)\b\s*[:=]\s*["']?[^\s"',;}]+/gi,
      '[redacted]',
    )
    .replace(/\b[A-Za-z0-9+/=_-]{44,}\b/g, '[opaque]')
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, ' ');
  return preserveMarkup ? sanitized : sanitized.replace(/<\/?[^>]*>/g, '');
}
export function redactConversationText(text) {
  const visible = text.replace(
    /<oai-mem-citation>[\s\S]*?(?:<\/oai-mem-citation>|$)/gi,
    '',
  );
  return redact(visible, { preserveMarkup: true })
    .replace(
      /\b(?:[A-Z_][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|PRIVATE_KEY))\b["']?\s*[:=]\s*["']?[^"'\s;,}\]]+/gi,
      '[credential]',
    )
    .replace(/\b(?:Cookie|Set-Cookie|Authorization):[^\r\n]+/gi, '[credential]')
    .replace(
      /\b[A-Fa-f0-9]{8}-(?:[A-Fa-f0-9]{4}-){3}[A-Fa-f0-9]{12}\b/g,
      '[identifier]',
    )
    .replace(/(?:^|(?<=[\s([]))@[\w.-]+/g, '[identity]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[address]')
    .replace(
      /(?<!\d)(?:\+?\d{1,3}[- ()]+)?(?:1[3-9]\d{9}|\(\d{3}\)\s*\d{3}[- ]\d{4})(?!\d)/g,
      '[phone]',
    );
}
export function isDateInRange(date, since, before) {
  const value = Date.parse(date);
  return (
    Number.isFinite(value) &&
    (!since || value >= Date.parse(since)) &&
    (!before || value < Date.parse(before))
  );
}
export function checkDates(...dates) {
  if (dates.some((date) => date && !Number.isFinite(Date.parse(date))))
    throw new Error('Invalid ISO timestamp.');
}
