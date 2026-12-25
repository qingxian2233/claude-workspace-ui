// Files taken out of /workspace/exchange after a sync. They are held in exchange/.synced/<id>/.
//
// Taking out:  move aside in one step → read the content → is it, by SHA-256, what was synced? If not, put it back.
// Size, times and inode are not enough: a file can be rewritten with the same size and its old mtime, and the move
// itself changes the ctime.
// Nothing here deletes content, neither by age, on request, nor after a restore. Claude and this service run as the
// same user, so any process may write to or replace a held file between a last check and a delete, and neither
// permissions nor a look at /proc can exclude that. So a restore only adds a name in the outbox: the held name stays,
// as a second name of the same file. While both are the same file the entry is not listed and takes no extra space;
// once they differ, for whatever reason, it is listed again.
import path from 'node:path';
import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { checkRelative, createExchange, hashFile, versionOf, HELD } from '../nas-sync/exchange.mjs';

const ID = /^\d{13}-[0-9a-f]{12}$/;
const sameFile = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
const lstat = file => fsp.lstat(file, { bigint: true }).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

export function createHeldFiles({ directory }) {
  const root = path.join(directory, HELD);
  const exchange = createExchange({ directory, limits: { fileBytes: Number.MAX_SAFE_INTEGER } });
  const at = id => ({ folder: path.join(root, id), file: path.join(root, id, 'file'), meta: path.join(root, id, 'meta.json') });
  async function writeMeta(id, meta) { const { meta: file } = at(id); await fsp.writeFile(file + '.tmp', JSON.stringify(meta), { mode: 0o600 }); await fsp.rename(file + '.tmp', file); }
  async function readMeta(id) {
    try { const meta = JSON.parse(await fsp.readFile(at(id).meta, 'utf8')); checkRelative(meta.path); return meta; }
    catch { return { path: 'recovered-' + id, sha256: null, at: new Date(Number(id.slice(0, 13))).toISOString(), verified: null }; }
  }
  // The record of an entry whose file is gone. Never touches a file with content.
  async function forget(id) { const { folder, file, meta } = at(id); if (await lstat(file)) return; for (const name of [meta, meta + '.tmp']) await fsp.rm(name, { force: true }); await fsp.rmdir(folder).catch(() => {}); await fsp.rmdir(root).catch(() => {}); }

  // Gives a held file a name in the outbox again; false when that name is taken. A link never replaces anything, and
  // it is the same file: programs that still have it open go on writing to the restored one.
  async function putBack(id, name) {
    const parts = checkRelative(name); const base = await fsp.realpath(directory); const parent = path.join(base, ...parts.slice(0, -1));
    await fsp.mkdir(parent, { recursive: true });
    if (await fsp.realpath(parent) !== parent) throw Object.assign(new Error('link in the path'), { code: 'ELOOP' });
    await writeMeta(id, { ...await readMeta(id), restoredAs: name });   // a hint; list() compares the files themselves
    try { await fsp.link(at(id).file, path.join(parent, parts.at(-1))); return true; } catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  }
  // The name in the outbox that is the same file as this held one, or null.
  async function restoredAs(meta, stat) {
    try { return sameFile(stat, await lstat(path.join(directory, ...checkRelative(meta.restoredAs)))) ? meta.restoredAs : null; } catch { return null; }
  }

  // True when the synced content was taken out. False: the name in the outbox was left, or given back.
  async function takeOut(name, { version, sha256 }) {
    await exchange.inspect(name);   // refuses links and unsafe paths
    const full = path.join(directory, name); const before = await lstat(full);
    if (!before?.isFile() || versionOf(before) !== version) return false;
    const id = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`; const { folder, file } = at(id);
    await fsp.mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(root))?.isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' });
    await fsp.mkdir(folder, { mode: 0o700 });
    const meta = { path: name, sha256, at: new Date().toISOString(), verified: null };
    await writeMeta(id, meta);   // before the move, so that a crash leaves a file that can be restored
    try { await fsp.rename(full, file); } catch (error) { await forget(id); throw error; }
    let verified = null;
    try { const seen = versionOf(await lstat(file)); if (await hashFile(file) === sha256 && versionOf(await lstat(file)) === seen) verified = seen; } catch { /* unreadable: not verified */ }
    if (verified) { await writeMeta(id, { ...meta, verified }); return true; }
    await putBack(id, name);   // if a newer file has the name already, this one stays in the list, marked as changed
    return false;
  }

  async function ids() { return (await fsp.readdir(root).catch(() => [])).filter(name => ID.test(name)).sort(); }
  async function read(id) {
    const stat = await lstat(at(id).file); if (!stat?.isFile()) { await forget(id); return null; }
    const meta = await readMeta(id); return { stat, meta, back: await restoredAs(meta, stat) };
  }
  // Is the content still what was synced? Links change the ctime too, so a different version is settled by reading.
  const digests = new Map();
  async function isChanged(id, { stat, meta }) {
    const version = versionOf(stat); if (meta.verified === version) return false;
    if (!meta.sha256) return true;
    if (digests.get(id)?.version !== version) digests.set(id, { version, sha256: await hashFile(at(id).file).catch(() => null) });
    return digests.get(id).sha256 !== meta.sha256;
  }
  // Newest first. A file that was taken out, restored and taken out again has several held names; it is listed once.
  async function list() {
    const items = []; const seen = new Set();
    for (const id of (await ids()).reverse()) {
      const entry = await read(id); if (!entry || entry.back) continue;
      const key = entry.stat.dev + ':' + entry.stat.ino; if (seen.has(key)) continue; seen.add(key);
      items.push({ id, path: entry.meta.path, size: Number(entry.stat.size), at: entry.meta.at, changed: await isChanged(id, entry) });
    }
    return { items, bytes: items.reduce((sum, item) => sum + item.size, 0) };
  }
  async function restore(wanted) {
    const restored = []; const failed = [];
    for (const id of wanted) {
      try {
        const entry = ID.test(id) ? await read(id) : null; if (!entry) { failed.push({ id, reason: '暂存区里没有这个文件。' }); continue; }
        if (entry.back) { restored.push({ id, path: entry.back }); continue; }   // repeated request
        const { dir, name, ext } = path.posix.parse(entry.meta.path); let target = entry.meta.path;
        for (let tries = 0; !await putBack(id, target); tries++) { if (tries > 5) throw new Error('no free name'); target = path.posix.join(dir, `${name}.restored-${crypto.randomBytes(3).toString('hex')}${ext}`); }
        restored.push({ id, path: target });
      } catch (error) { failed.push({ id, reason: `没有恢复（${error.code || error.message}），文件仍在暂存区。` }); }
    }
    return { restored, failed };
  }
  return { takeOut, list, restore };
}
