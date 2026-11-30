import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      if (!out.root) out.root = a; // first positional = root dir
      continue;
    }
    const [k, inline] = a.slice(2).split('=', 2);
    const v = inline !== undefined ? inline : argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    out[k] = v;
  }
  return out;
}

const DEFAULT_SETTINGS = {
  rootDir: null,
  claudeBin: 'claude',
  ghBin: 'gh',
  gitBin: 'git',
  snapshotIntervalMinutes: 15,
};

class Config {
  constructor() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help || args.h) {
      console.log(`Usage: npm start -- [rootDir] [--root <dir>] [--port 4280] [--host 127.0.0.1] [--data <dir>]

  rootDir   Folder whose sub-directories are git repositories.
  --port    Port to listen on (default 4280, env PORT).
  --host    Interface to bind (default 127.0.0.1, env HOST). Keep it on localhost:
            the portal can run git, gh and Claude Code on your machine.
  --data    Where the transaction log database and settings live (default ./data).`);
      process.exit(0);
    }
    this.port = Number(args.port || process.env.PORT || 4280);
    this.host = args.host || process.env.HOST || '127.0.0.1';
    this.dataDir = path.resolve(args.data || process.env.PORTAL_DATA_DIR || path.join(APP_DIR, 'data'));
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.settings = { ...DEFAULT_SETTINGS };
    try {
      Object.assign(this.settings, JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')));
    } catch {
      /* first run */
    }
    const cliRoot = args.root || process.env.REPO_ROOT;
    if (cliRoot) this.update({ rootDir: path.resolve(cliRoot) });
  }

  get rootDir() {
    return this.settings.rootDir;
  }

  update(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (k in DEFAULT_SETTINGS && v !== undefined) this.settings[k] = v;
    }
    fs.writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2));
    return this.settings;
  }
}

export const config = new Config();
