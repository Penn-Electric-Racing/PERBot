import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../utils/redact.js';
import type { SourceDocument } from './types.js';

const run = promisify(execFile);

/** Team code from GitHub: each source file is one document, chunked by line so answers can link to lines. */
export interface CodeChunk {
  heading: string;
  text: string;
}
export interface CodeDocument extends SourceDocument {
  chunks: CodeChunk[];
}

const CODE_FILE =
  /(?:\.(?:c|h|cc|cpp|hpp|rs|py|ts|tsx|js|jsx|mjs|sql|sh|toml|ya?ml|xml|md|rst|cmake|service)|(?:^|\/)(?:CMakeLists\.txt|Dockerfile))$/i;
const SKIP_PATH =
  /(?:^|\/)(?:extern|external|third[_-]?party|vendor|node_modules|dist|build|target|generated|\.git|\.venv|eigen|tracks|fixtures)\/|(?:package-lock\.json|pnpm-lock\.yaml|uv\.lock|\.min\.js|\.d\.ts)$/i;
const MAX_FILE_BYTES = 150_000;
const TARGET_CHARS = 1300;
const MAX_LINES = 70;

export const isIndexableCode = (file: string): boolean => CODE_FILE.test(file) && !SKIP_PATH.test(file);

/** Cuts at a blank or unindented line near the target size, so functions tend to stay whole. */
export function chunkCode(source: string): CodeChunk[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const chunks: CodeChunk[] = [];
  let start = 0;
  let size = 0;
  const flush = (end: number) => {
    const text = lines.slice(start, end).join('\n').slice(0, 4000);
    if (text.trim().length > 20) chunks.push({ heading: `L${start + 1}-L${end}`, text });
    start = end;
    size = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const boundary = !lines[i]!.trim() || /^[^\s})\]]/.test(lines[i]!);
    if (i > start && ((size >= TARGET_CHARS && boundary) || size >= TARGET_CHARS * 2 || i - start >= MAX_LINES)) flush(i);
    size += lines[i]!.length + 1;
  }
  flush(lines.length);
  return chunks;
}

/** "owner/repo", or "owner/repo@branch" when the team works on a branch other than the default. */
export function parseRepo(spec: string): { repo: string; branch?: string } {
  const [repo, branch] = spec.split('@') as [string, string?];
  return { repo, branch: branch || undefined };
}

async function repoDocuments(spec: string, token: string, maxChunks: number): Promise<CodeDocument[]> {
  const { repo, branch: wanted } = parseRepo(spec);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perbot-code-'));
  try {
    // The token goes in through the environment: arguments show up in the process list.
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...(token
        ? {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
          }
        : {}),
    };
    const git = (args: string[]) => run('git', args, { env, maxBuffer: 32_000_000, timeout: 5 * 60_000 });
    await git(['clone', '-q', '--depth', '1', '--single-branch', ...(wanted ? ['--branch', wanted] : []), `https://github.com/${repo}.git`, dir]);
    const { stdout: head } = await git(['-C', dir, 'log', '-1', '--format=%H %cI']);
    const [sha, committed] = head.trim().split(' ') as [string, string];
    const { stdout: branch } = await git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD']);
    const { stdout: files } = await git(['-C', dir, 'ls-files', '-z']);
    const name = repo.split('/')[1]!;
    const docs: CodeDocument[] = [];
    for (const file of files.split('\0').filter(isIndexableCode)) {
      const full = path.join(dir, file);
      const stat = await fs.lstat(full).catch(() => null);
      // lstat: a symlink in a repo must not read files from the server.
      if (!stat?.isFile() || stat.size > MAX_FILE_BYTES || stat.size < 30) continue;
      const source = redactSecrets(await fs.readFile(full, 'utf8'));
      if (source.includes('\0')) continue;
      docs.push({
        id: `code:${name}:${file}`,
        source: 'code',
        kind: 'doc',
        title: file,
        url: `https://github.com/${repo}/blob/${branch.trim()}/${file.split('/').map(encodeURIComponent).join('/')}`,
        ancestors: ['Code', name, branch.trim()],
        cleanText: source,
        createdTime: committed,
        lastEditedTime: committed,
        chunks: chunkCode(source).slice(0, maxChunks),
      });
    }
    logger.info(`Code: ${name} ${branch.trim()}@${sha.slice(0, 7)}: ${docs.length} files.`);
    return docs;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function fetchCodeDocuments(repos: string[], token: string): Promise<{ docs: CodeDocument[]; failed: string[] }> {
  const docs: CodeDocument[] = [];
  const failed: string[] = [];
  for (const repo of repos) {
    try {
      docs.push(...(await repoDocuments(repo, token, 60)));
    } catch (err) {
      // git's error text repeats the command, never the token (it is only in the environment).
      logger.warn(`Code: could not read ${repo}; does GITHUB_CODE_TOKEN cover it? ${String((err as Error).message).split('\n').at(-2) ?? ''}`);
      failed.push(parseRepo(repo).repo.split('/')[1]!);
    }
  }
  return { docs, failed };
}
