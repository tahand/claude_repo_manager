import spawn from 'cross-spawn';
import fs from 'node:fs';
import path from 'node:path';

const MAX_OUTPUT = 20 * 1024 * 1024;

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

/**
 * Run a command without a shell. Arguments are passed as an array so user input
 * can never be interpreted by a shell.
 */
export function run(cmd, args, { cwd, input, timeoutMs = 120_000, env } = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let killed = false;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1', ...env },
        windowsHide: true,
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err.message), durationMs: 0 });
      return;
    }
    const timer = setTimeout(() => {
      killed = true;
      killTree(child);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < MAX_OUTPUT) stderr += d;
    });
    child.on('error', (err) => {
      stderr += String(err.message);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: killed ? -1 : code ?? -1,
        stdout,
        stderr: killed ? `${stderr}\n[timed out after ${timeoutMs}ms]` : stderr,
        durationMs: Date.now() - started,
      });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    child.kill('SIGTERM');
  }
}

/**
 * On Windows npm installs CLIs as .cmd shims. Running those goes through cmd.exe,
 * which mangles quoting. If the shim simply wraps an .exe, run the .exe directly.
 */
export function resolveBinary(bin) {
  if (process.platform !== 'win32' || path.isAbsolute(bin) && bin.toLowerCase().endsWith('.exe')) return bin;
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    const exe = path.join(dir, `${bin}.exe`);
    if (fs.existsSync(exe)) return exe;
    const cmdShim = path.join(dir, `${bin}.cmd`);
    if (fs.existsSync(cmdShim)) {
      try {
        const text = fs.readFileSync(cmdShim, 'utf8');
        const m = text.match(/"%dp0%\\([^"]+\.exe)"/i);
        if (m) {
          const target = path.join(dir, m[1]);
          if (fs.existsSync(target)) return target;
        }
      } catch {
        /* fall through */
      }
      return cmdShim;
    }
  }
  return bin;
}
