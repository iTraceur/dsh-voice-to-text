/**
 * Loopback HTTP server that serves job audio directly to the browser.
 *
 * The desktop shell forwards every `http(s)` API request through its own undici `fetch` and
 * strips `content-length` / `transfer-encoding` from the response before handing it to the
 * renderer. Chromium's media stack needs exact byte lengths and clean range semantics; through
 * that forward, seeks on long recordings fail (playback restarts from the beginning). This side
 * server bypasses the forward entirely: the `<audio>` element points at `http://127.0.0.1:<port>`
 * and gets a proper byte-range response straight from `serveFile`.
 *
 * Access control: bind to loopback only + unguessable random tokens in the URL path; each token
 * maps to exactly one file, and paths never escape the registered file.
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { serveFile } from './http.js';

export class AudioServer {
  /** @param {(msg: string, err?: unknown) => void} log */
  constructor(log) {
    this.log = log;
    /** @type {import('node:http').Server | null} */
    this.server = null;
    this.port = 0;
    /** @type {Map<string, { file: string, contentType: string, name?: string }>} */
    this.routes = new Map();
    /** @type {Promise<void> | null} */
    this.starting = null;
  }

  /**
   * Register a file for direct playback and return its stable loopback URL.
   * @param {string} file @param {string} contentType @param {string} [name]
   * @returns {Promise<string>}
   */
  async url(file, contentType, name) {
    await this.ensure();
    const token = randomBytes(16).toString('base64url');
    this.routes.set(token, { file, contentType, name });
    return `http://127.0.0.1:${this.port}/a/${token}/${encodeURIComponent(name ?? 'audio')}`;
  }

  /**
   * Drop a previously issued route so its token stops resolving immediately.
   * @param {string} url a URL previously returned by {@link AudioServer.url}
   */
  revoke(url) {
    // The token is the second path segment of an issued URL (/a/<token>/<name>) and base64url
    // contains no '/', so this parse is exact; an unknown URL matches nothing — same no-op as before.
    const token = new URL(url).pathname.split('/')[2];
    if (token) this.routes.delete(token);
  }

  /** Start the listener once; concurrent callers share the same startup. */
  async ensure() {
    if (this.server) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const routes = this.routes;
      const server = createServer((req, res) => {
        const m = /^\/a\/([A-Za-z0-9_-]+)(?:\/.*)?$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
        const entry = m ? routes.get(m[1]) : undefined;
        if (!entry) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('not found');
          return;
        }
        serveFile(req, res, entry.file, { contentType: entry.contentType });
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
      this.server = server;
      this.port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
      this.log(`direct audio server listening on 127.0.0.1:${this.port}`);
    })();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  stop() {
    if (this.server) {
      // Tokens are revoked on stop, so lingering keep-alive sockets would only ever hit 404s and
      // keep the process from exiting promptly — drop them with the listener.
      this.server.closeAllConnections?.();
      this.server.close();
    }
    this.server = null;
    this.routes.clear();
  }
}
