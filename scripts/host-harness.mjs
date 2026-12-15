// Shared harness for the smoke scripts that boot the real host entry against a fake cordis
// context: a credentials service over an in-memory record map, the subprocess bridge, the ctx
// surface apply() needs, and a localhost HTTP server exposing the host's prefix routes.
import { spawn as nodeSpawn } from 'node:child_process';
import { createServer } from 'node:http';
import { apply } from '../index.js';
import { API_PREFIX } from '../src/shared/constants.js';

/** A cordis-like credentials service over a record map; read-only unless `writable`. */
export function makeCredentials(/** @type {Map<string, any>} */ records, { writable = false } = {}) {
  return {
    resolve: async () => undefined,
    readRecord: async (/** @type {string} */ k) => records.get(k),
    describeRecord: async (/** @type {string} */ k) => ({ configured: records.has(k), writable }),
    listRecords: async () => [...records.keys()],
    modifyRecord: writable
      ? async (/** @type {string} */ k, /** @type {any} */ fn) => { const next = await fn(records.get(k)); if (next) records.set(k, next); else records.delete(k); }
      : async () => { throw new Error('read-only during the smoke'); },
    deleteRecord: writable
      ? async (/** @type {string} */ k) => records.delete(k)
      : async () => { throw new Error('read-only during the smoke'); },
  };
}

const spawnSubprocess = (/** @type {any} */ spec) => {
  const child = nodeSpawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: ['ignore', 'pipe', 'pipe'] });
  return { stdout: child.stdout, stderr: child.stderr, done: new Promise((r) => child.on('exit', (exitCode, signal) => r({ exitCode, signal }))), terminate: () => child.kill('SIGKILL') };
};

/** Boot the host entry: build the fake cordis ctx, run `apply`, then serve its prefix routes on
 *  127.0.0.1:0 (waits 300 ms for the host to settle before listening, as the copies did).
 *  @param {{ records: Map<string, any>, writable?: boolean, onToolRegister?: (def: any) => void,
 *    errorStack?: boolean, extraRoutes?: { match: (url: string) => boolean, respond: (req: any, res: import('node:http').ServerResponse) => void }[], config: any }} o —
 *  `errorStack` includes e.stack in 500 bodies (DOM smoke reports them); `onToolRegister` collects
 *  registered tool defs; `extraRoutes` answer vendor endpoints (checked before the prefix routes).
 *  @returns {Promise<{ ctx: any, routes: any[], provided: Record<string, any>, credentials: any, server: import('node:http').Server, base: string }>}
 *  `base` is `http://127.0.0.1:<port><API_PREFIX>`. */
export async function serveHost(o) {
  const routes = [];
  const provided = {};
  const credentials = makeCredentials(o.records, { writable: o.writable });
  const services = {
    credentials,
    subprocess: { spawn: spawnSubprocess },
    tools: { register: (/** @type {any} */ def) => o.onToolRegister?.(def) },
  };
  const ctx = {
    effect: (/** @type {any} */ fn) => fn(),
    subprocess: services.subprocess,
    credentials,
    get: (/** @type {string} */ name) => services[name],
    inject: (/** @type {string[]} */ names, /** @type {any} */ callback) => (names.every((n) => services[n]) ? callback(ctx) : undefined),
    provide: (/** @type {string} */ name, /** @type {any} */ value) => { provided[name] = value; },
    fiber: { entry: null },
    connection: { requestRejection: () => undefined },
    webServer: { register: (/** @type {any} */ r) => { routes.push(r); return () => {}; } },
    logger: console,
  };
  apply(ctx, o.config);
  await new Promise((r) => setTimeout(r, 300));
  const server = createServer((/** @type {any} */ req, /** @type {any} */ res) => {
    const extra = (o.extraRoutes ?? []).find((/** @type {any} */ r) => r.match(req.url));
    if (extra) { extra.respond(req, res); return; }
    const route = routes.find((r) => r.kind === 'prefix' && (req.url === r.path || req.url.startsWith(`${r.path}/`)));
    if (!route) { res.statusCode = 404; res.end('no route'); return; }
    Promise.resolve(route.handler(req, res)).catch((/** @type {any} */ e) => {
      res.statusCode = 500;
      const error = { code: e.code, message: e.message };
      if (o.errorStack) error.stack = e.stack;
      res.end(JSON.stringify({ error }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { ctx, routes, provided, credentials, server, base: `http://127.0.0.1:${server.address().port}${API_PREFIX}` };
}

/** Read a fetch response as JSON, falling back to the raw text. */
export async function json(/** @type {any} */ res) { const text = await res.text(); try { return JSON.parse(text); } catch { return text; } }
