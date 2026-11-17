/**
 * dsh-vaspflow host: atomic JSON file write.
 *
 * Every plugin-owned JSON file (settings, build plans, build outcomes) is
 * written through a temporary file in the same directory and then renamed, so a
 * crash mid-write leaves either the old file or the new one — never a truncated
 * JSON document that would reset the user's state.
 *
 * @module dsh-vaspflow/host/atomic-file
 */
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

/**
 * Replace one JSON file atomically.
 * @param path - destination path; its directory is created when missing.
 * @param value - any JSON-serializable value.
 * @returns the number of bytes written.
 */
export function writeFileAtomic(path, value) {
  const content = JSON.stringify(value, null, 2) + '\n';
  fs.mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'w');
    fs.writeFileSync(descriptor, content, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, path);
    return content.length;
  } catch (error) {
    try { if (descriptor !== undefined) fs.closeSync(descriptor); } catch { /* already closed */ }
    try { fs.unlinkSync(temporary); } catch { /* never created */ }
    throw error;
  }
}
