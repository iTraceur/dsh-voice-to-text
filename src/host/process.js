/**
 * Process spawning seam. Modules take a `spawn` function so they run under plain Node in tests and
 * under the DSH subprocess Service (managed lifetime, credential-scrubbed environment) in production.
 *
 * @typedef {'ignore'|'pipe'} StdioMode
 * @typedef {{ cwd?: string, env?: NodeJS.ProcessEnv, stdio?: [StdioMode, StdioMode, StdioMode] }} SpawnOptions
 * @typedef {{
 *   stdout: import('node:stream').Readable | undefined,
 *   stderr: import('node:stream').Readable | undefined,
 *   done: Promise<{ code: number | null, signal: string | null }>,
 *   kill: () => void,
 * }} Proc
 * @typedef {(argv: readonly string[], options: SpawnOptions) => any} SpawnFn
 */

import { spawn as nodeSpawn } from 'node:child_process';

/** Plain Node adapter. @type {SpawnFn} */
export function nodeSpawnFn(argv, options = {}) {
  const stdio = options.stdio ?? ['ignore', 'pipe', 'pipe'];
  return nodeSpawn(argv[0], argv.slice(1), { cwd: options.cwd, env: options.env, stdio });
}

/**
 * Start a process through either adapter and normalise to {@link Proc}. The DSH handle exposes
 * `done`/`terminate()`; a Node ChildProcess exposes `exit`/`kill()`.
 * @param {SpawnFn} spawn
 * @param {readonly string[]} argv
 * @param {SpawnOptions} [options]
 * @returns {Proc}
 */
export function startProcess(spawn, argv, options = {}) {
  const stdio = options.stdio ?? ['ignore', 'pipe', 'pipe'];
  const child = spawn(argv, options);
  if (child && typeof child.done?.then === 'function') {
    return {
      stdout: child.stdout ?? undefined,
      stderr: child.stderr ?? undefined,
      done: child.done.then((/** @type {any} */ o) => ({ code: o.exitCode, signal: o.signal })),
      kill: () => child.terminate(),
    };
  }
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (/** @type {number|null} */ code, /** @type {string|null} */ signal) => resolve({ code, signal }));
  });
  // SIGTERM first so the worker can flush state and release native models; SIGKILL is only the
  // fallback after a grace period (mirrors dshSpawnFn's graceMs).
  return {
    stdout: child.stdout ?? undefined,
    stderr: child.stderr ?? undefined,
    done,
    kill: () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      const hard = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.once('exit', () => clearTimeout(hard));
    },
  };
}

/**
 * Run a process to completion and collect its output. Keeps only the tail of each stream.
 * @param {SpawnFn} spawn
 * @param {readonly string[]} argv
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, maxBytes?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string }>}
 */
export async function runProcess(spawn, argv, options = {}) {
  const maxBytes = options.maxBytes ?? 64 * 1024;
  const proc = startProcess(spawn, argv, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tail = (/** @type {import('node:stream').Readable | undefined} */ stream) => {
    let text = '';
    stream?.on('data', (/** @type {Buffer} */ d) => { text += d.toString('utf8'); if (text.length > maxBytes) text = text.slice(-maxBytes); });
    return () => text;
  };
  const stdout = tail(proc.stdout);
  const stderr = tail(proc.stderr);
  options.signal?.addEventListener('abort', () => proc.kill(), { once: true });
  const outcome = await proc.done;
  options.signal?.throwIfAborted();
  return { ...outcome, stdout: stdout(), stderr: stderr() };
}

/**
 * Build the DSH adapter: routes every spawn through `ctx.subprocess.spawn` so children share the
 * plugin's managed lifetime and inherit only the scrubbed parent environment plus `env`.
 * @param {{ spawn: (spec: any) => any }} subprocess
 * @returns {SpawnFn}
 */
export function dshSpawnFn(subprocess) {
  return (argv, options = {}) => {
    const stdio = options.stdio ?? ['ignore', 'pipe', 'pipe'];
    const env = Object.fromEntries(Object.entries(options.env ?? {}).filter(([, v]) => v !== undefined));
    return subprocess.spawn({
      argv,
      cwd: options.cwd ?? process.cwd(),
      graceMs: 5000,
      env,
      stdio: {
        stdin: 'ignore',
        stdout: stdio[1] === 'pipe' ? 'pipe' : 'ignore',
        stderr: stdio[2] === 'pipe' ? 'pipe' : { maxBytes: 64 * 1024 },
      },
    });
  };
}
