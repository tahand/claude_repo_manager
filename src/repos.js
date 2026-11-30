import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { HttpError } from './exec.js';

/** Immediate sub-directories of the root that are git repositories (have a .git dir or file). */
export function listRepos() {
  const root = config.rootDir;
  if (!root) return [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .filter((e) => fs.existsSync(path.join(root, e.name, '.git')))
    .map((e) => ({
      name: e.name,
      path: path.join(root, e.name),
      hasClaudeMd: fs.existsSync(path.join(root, e.name, 'CLAUDE.md')),
      hasClaudeDir: fs.existsSync(path.join(root, e.name, '.claude')),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

/** Resolve a repo name from a URL to its path, refusing anything that isn't a discovered repo. */
export function resolveRepo(name) {
  if (!config.rootDir) throw new HttpError(400, 'No root directory configured. Set one in Settings.');
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') || name.startsWith('.')) {
    throw new HttpError(400, 'Invalid repository name');
  }
  const p = path.join(config.rootDir, name);
  if (path.dirname(p) !== path.resolve(config.rootDir) || !fs.existsSync(path.join(p, '.git'))) {
    throw new HttpError(404, `Repository not found: ${name}`);
  }
  return p;
}
