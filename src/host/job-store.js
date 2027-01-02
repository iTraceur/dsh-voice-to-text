/**
 * Job records: one directory per job under `<dataRoot>/jobs/<jobId>/` holding `job.json` and the
 * job's working files. Writes are atomic (tmp + rename) so a crash never leaves a torn record.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ACTIVE_STATES } from '../shared/constants.js';
import { SttError } from './errors.js';

const ID_RE = /^[0-9a-f-]{36}$/;

export class JobStore {
  /** @param {string} jobsDir */
  constructor(jobsDir) {
    this.root = jobsDir;
    /** @type {Map<string, any>} */
    this.cache = new Map();
    /** Per-job write chains. @type {Map<string, Promise<void>>} */
    this.locks = new Map();
    /** Resolves once the persisted records are in the cache. @type {Promise<any> | undefined} */
    this.loading = undefined;
  }

  /** @param {string} id */
  dir(id) {
    return join(this.root, id);
  }

  /** @param {string} id @param {...string} parts */
  file(id, ...parts) {
    return join(this.dir(id), ...parts);
  }

  async init() {
    await mkdir(this.root, { recursive: true });
  }

  /**
   * Load persisted records. Jobs that were active when the Host stopped can never resume: the
   * engine process is gone and partial output is not resumable, so they become `failed`.
   * @returns {Promise<{ loaded: number, interrupted: number }>}
   */
  load() {
    this.loading ??= this.loadOnce().catch((e) => { this.loading = undefined; throw e; });
    return this.loading;
  }

  async loadOnce() {
    await this.init();
    let loaded = 0;
    let interrupted = 0;
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue;
      try {
        const record = JSON.parse(await readFile(this.file(entry.name, 'job.json'), 'utf8'));
        if (record.provider === 'local') record.provider = 'whisper'; // legacy provider id
        if (ACTIVE_STATES.includes(record.state)) {
          if (record.rediarizing) {
            // The interrupted run was an optional speaker re-split on an already-finished job:
            // the previous transcript is intact, so restore done and surface the interruption
            // through lastDiarizeError instead of throwing the job back to failed.
            record.state = 'done';
            record.cancelRequested = false;
            record.error = null;
            record.lastDiarizeError = { code: 'job/interrupted', message: 'the Host was restarted during the re-split; the previous speaker split is unchanged' };
            record.progress = { phase: 'done', percent: 100 };
          } else {
            record.state = 'failed';
            record.error = { code: 'job/interrupted', message: 'the Host was restarted while the job was running' };
            record.progress = { phase: 'failed' };
          }
          record.rediarizing = false;
          record.updatedAt = new Date().toISOString();
          await this.write(record);
          interrupted += 1;
        }
        this.cache.set(record.id, record);
        loaded += 1;
      } catch {
        // Not a job directory (or unreadable): leave it alone.
      }
    }
    return { loaded, interrupted };
  }

  /** @param {Omit<JobRecord, 'id'|'createdAt'|'updatedAt'> & { id?: string }} record */
  async create(record) {
    const now = new Date().toISOString();
    const full = { ...record, id: record.id ?? randomUUID(), createdAt: now, updatedAt: now };
    await mkdir(this.dir(full.id), { recursive: true });
    await this.write(full);
    return full;
  }

  /** @param {string} id */
  async get(id) {
    if (!ID_RE.test(id)) throw new Error(`invalid job id: ${id}`);
    const hit = this.cache.get(id);
    if (hit) return hit;
    try {
      const record = JSON.parse(await readFile(this.file(id, 'job.json'), 'utf8'));
      this.cache.set(id, record);
      return record;
    } catch {
      return undefined;
    }
  }

  /**
   * Queue `run` on the job's per-job write chain so concurrent mutations (progress updates,
   * removal) of one job never interleave. @param {string} id @param {() => Promise<any>} run
   */
  enqueueWrite(id, run) {
    const next = (this.locks.get(id) ?? Promise.resolve()).then(run, run);
    const tracked = next.then(() => {}, () => {});
    this.locks.set(id, tracked);
    tracked.then(() => { if (this.locks.get(id) === tracked) this.locks.delete(id); });
    return next;
  }

  /**
   * Read-modify-write, serialised per job so concurrent progress updates never lose each other.
   * @param {string} id
   * @param {(record: any) => any} mutate receives a shallow copy and returns the next record
   */
  update(id, mutate) {
    return this.enqueueWrite(id, async () => {
      const current = await this.get(id);
      if (!current) throw new SttError('job/not-found', `job not found: ${id}`);
      const next = { ...mutate({ ...current }), id, createdAt: current.createdAt, updatedAt: new Date().toISOString() };
      this.cache.set(id, next);
      await this.write(next);
      return next;
    });
  }

  /**
   * @param {any} record
   * @param {(from: string, to: string) => Promise<void>} [renameImpl] injectable for tests
   */
  async write(record, renameImpl = rename) {
    const final = this.file(record.id, 'job.json');
    const tmp = this.file(record.id, `job.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
    await writeFile(tmp, JSON.stringify(record, null, 2));
    // Windows can transiently fail the replace (EPERM/EBUSY/EACCES) while an AV scanner or
    // indexer briefly holds the destination; retry with a short backoff instead of failing
    // the whole job for a record write. The next attempt reuses the same tmp file.
    for (let attempt = 0; ; attempt++) {
      try {
        await renameImpl(tmp, final);
        return;
      } catch (/** @type {any} */ e) {
        const code = e?.code;
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 5) {
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
          continue;
        }
        await rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
    }
  }

  /** Newest first. @param {{ limit?: number, offset?: number, states?: string[] }} [filter] @returns {Promise<{ jobs: any[], total: number }>} */
  async list(filter = {}) {
    await this.load();
    const all = [...this.cache.values()];
    const matched = (filter.states?.length ? all.filter((r) => filter.states.includes(r.state)) : all).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const offset = filter.offset ?? 0;
    return { jobs: matched.slice(offset, offset + (filter.limit ?? matched.length)), total: matched.length };
  }

  /**
   * Delete a job's record and files through the same per-job write chain as `update`, so an
   * in-flight update can never re-create `job.json` after the removal (ghost job).
   * @param {string} id
   */
  remove(id) {
    return this.enqueueWrite(id, async () => {
      this.cache.delete(id);
      await rm(this.dir(id), { recursive: true, force: true });
    });
  }

  /** @param {string} id */
  async size(id) {
    try {
      const s = await stat(this.dir(id));
      return s.isDirectory() ? dirSize(this.dir(id)) : s.size;
    } catch {
      return 0;
    }
  }
}

/** @param {string} dir */
async function dirSize(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(p);
    else total += (await stat(p)).size;
  }
  return total;
}

/** @typedef {{ id: string, createdAt: string, updatedAt: string, state: string, provider: string, model: string, language?: string, request: any, input: any, progress: any, error: any, result: any, cancelRequested: boolean, timings: any }} JobRecord */
