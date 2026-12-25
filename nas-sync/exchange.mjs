// Reading a folder that others write to: the exchange folder (written by Claude, mounted read-only here) and, for
// the way back, the account's NAS folder. Names, links and files are untrusted and may change at any moment.
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fail } from './errors.mjs';

const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;   // cannot exist on SMB / Windows shares

// Where the workspace holds files it took out of the outbox (backend/held-files.mjs). Never listed; like every name
// with a leading dot it cannot be synced either.
export const HELD = '.synced';

// A relative path as its segments, or an error. Refused rather than repaired: the name the user confirmed is
// exactly the name that is uploaded.
export function checkRelative(relative) {
  const bad = message => fail(400, 'bad_path', message);
  if (typeof relative !== 'string' || !relative || Buffer.byteLength(relative) > 1024) throw bad('文件路径无效。');
  if (/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069\ufffd]/.test(relative) || relative !== relative.toWellFormed()) throw bad('路径含有控制字符或不可见字符。');
  if (/[\\:*?"<>|]/.test(relative)) throw bad('路径含有 NAS 不支持的字符。');
  const parts = relative.split('/');
  if (parts.length > 16) throw bad('文件夹层级太深。');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') throw bad('路径不能是绝对路径，也不能包含“..”。');
    if (part.startsWith('.')) throw bad('隐藏文件和隐藏文件夹不会同步。');
    if (part !== part.trim() || part.endsWith('.') || RESERVED.test(part)) throw bad('文件名在 NAS 上不安全。');
    if (Buffer.byteLength(part) > 200) throw bad('文件名太长。');
  }
  return parts;
}

// Identifies the exact file state the user saw. ctime cannot be set by an unprivileged process, so content
// replaced after the click does not keep the same version.
export const versionOf = stat => crypto.createHash('sha256').update([stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')).digest('base64url').slice(0, 22);

// SHA-256 of a regular file; never follows a link.
export async function hashFile(file, signal) {
  const handle = await fsp.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const hash = crypto.createHash('sha256'); const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) { signal?.throwIfAborted(); const { bytesRead } = await handle.read(buffer, 0, buffer.length, null); if (!bytesRead) return hash.digest('hex'); hash.update(buffer.subarray(0, bytesRead)); }
  } finally { await handle.close(); }
}

// Is the opened file really the one at `full`, with no link on the way? Linux names the file behind a
// descriptor, so nothing swapped in between can fool the check; the production service runs only there.
// Elsewhere (developing and testing on macOS) the path is resolved again and compared with the descriptor:
// links are refused just the same, but a process swapping folders at the right instants could win a race.
async function isAt(handle, stat, full, platform) {
  if (platform === 'linux') return await fsp.readlink(`/proc/self/fd/${handle.fd}`) === full;
  if (await fsp.realpath(full) !== full) return false;
  const current = await fsp.lstat(full, { bigint: true });
  return current.dev === stat.dev && current.ino === stat.ino;
}

// `settle`: a file whose state changed less than this many milliseconds ago is refused, since an upload that is still
// running looks like a complete, shorter file. ctime counts, because nobody but the kernel sets it.
// `skipHidden`: names with a leading dot are left out of the list (on the NAS: .history and this service's own files).
export function createExchange({ directory, limits, maxEntries = 5000, platform = process.platform, place = '交换目录', settle = 0, skipHidden = false }) {
  let rootPromise = null;
  const root = () => (rootPromise ||= fsp.realpath(directory).catch(error => { rootPromise = null; throw error; }));

  // Opens a regular file that really is at this place inside the exchange folder. The check that counts is on
  // the opened descriptor (/proc/self/fd), so swapping a folder for a link in between gains nothing.
  async function open(relative) {
    const parts = checkRelative(relative);
    const base = await root(); const full = path.join(base, ...parts);
    const refused = () => fail(403, 'unsafe_file', '不是普通文件，或经过了符号链接，已拒绝。');
    let handle;
    try { handle = await fsp.open(full, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw fail(404, 'missing', `${place}里已经没有这个文件。`);
      if (error.code === 'ELOOP' || error.code === 'ENXIO') throw refused();
      if (error.code === 'EACCES') throw fail(403, 'unreadable', '同步服务没有权限读取这个文件。');
      throw error;
    }
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || !await isAt(handle, stat, full, platform)) throw refused();
      if (stat.size > BigInt(limits.fileBytes)) throw fail(413, 'too_large', `文件超过单个上限 ${Math.round(limits.fileBytes / 1024 ** 2)} MB。`);
      const age = Date.now() - Number(stat.ctimeMs);
      if (age >= 0 && age < settle) throw fail(409, 'settling', '这个文件刚刚还在变化，可能没有传完。请过几秒刷新后再选。');
      return { handle, size: Number(stat.size), version: versionOf(stat) };
    } catch (error) { await handle.close(); throw error; }
  }

  async function inspect(relative) { const { handle, size, version } = await open(relative); await handle.close(); return { size, version }; }

  // Streams the file through `consume`, and fails unless it is still the version — and, once known, the
  // content — that was confirmed.
  async function read(relative, { version, sha256, onBytes = () => {}, signal }, consume) {
    const changed = () => fail(409, 'changed', '文件在确认之后被修改，没有同步。请刷新后重新选择。');
    const file = await open(relative);
    try {
      if (file.version !== version) throw changed();
      const hash = crypto.createHash('sha256'); let seen = 0; let digest = null;
      const meter = new Transform({
        transform(chunk, _encoding, done) { seen += chunk.length; hash.update(chunk); onBytes(seen); done(null, chunk); },
        async flush(done) {
          try {
            digest = hash.digest('hex');
            if (seen !== file.size || versionOf(await file.handle.stat({ bigint: true })) !== version || (sha256 && digest !== sha256)) throw changed();
            done();
          } catch (error) { done(error); }
        },
      });
      const source = file.handle.createReadStream({ autoClose: false, start: 0, end: Math.max(0, file.size - 1) });
      let feedError = null;
      const feeding = pipeline(source, meter, { signal }).catch(error => { feedError = error; });
      let result;
      try { result = await consume(meter, file.size); }
      catch (error) {
        meter.destroy(); await feeding;
        throw feedError?.code === 'changed' ? feedError : error;   // the cause, not the broken upload it led to
      }
      await feeding;
      if (feedError) throw feedError;
      return { result, sha256: digest, size: file.size };
    } finally { await file.handle.close(); }
  }
  async function hash(relative, options) {
    return read(relative, options, async stream => { for await (const chunk of stream) void chunk; });
  }

  // Everything in the exchange folder: what can be selected, and what cannot, with the reason.
  async function list() {
    const files = []; const rejected = []; let entries = 0; let truncated = false;
    const base = await root();
    const visit = async parts => {
      const full = path.join(base, ...parts);
      if (await fsp.realpath(full) !== full) return;
      for (const entry of (await fsp.readdir(full, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if ((!parts.length && entry.name === HELD) || (skipHidden && entry.name.startsWith('.'))) continue;
        if (++entries > maxEntries) { truncated = true; return; }
        const next = [...parts, entry.name]; const relative = next.join('/');
        try {
          checkRelative(relative);
          if (entry.isDirectory()) await visit(next);
          else { const { size, version } = await inspect(relative); files.push({ path: relative, size, version }); }
        } catch (error) {
          if (error.code !== 'missing' && error.code !== 'ENOENT') rejected.push({ path: relative.toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '�'), reason: error.status ? error.message : '无法读取。', ...(error.code === 'settling' ? { settling: true } : {}) });
        }
        if (truncated) return;
      }
    };
    await visit([]);
    return { files, rejected: rejected.slice(0, 200), truncated };
  }
  return { list, inspect, hash, read };
}
