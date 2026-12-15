import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';

/** Write via a temp file + rename so a crash never leaves a truncated file on disk. @param {string} file @param {string} data */
export async function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, file);
  } catch (/** @type {any} */ e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}
