// File operations for the files sidebar (v1.5.0): recoverable delete (trash), restore, copy, move / rename,
// and zip download of files and folders.
//
// Every path comes in relative to the workspace and goes through the server's resolvePath() for its parent,
// so nothing outside /workspace can be read, written, moved or deleted. The entry itself is never followed:
// deleting, moving or copying a symbolic link acts on the link, not on what it points to. Mutating operations
// run one at a time. Nothing is overwritten: name clashes either get a new name or are reported.
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const TRASH_NAME = '.workspace-trash';   // hidden from the file list; lives in the workspace (same disk, instant moves)
export class FileOpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const fail = (status, message) => new FileOpError(status, message);
const MAX_PATHS = 1000;

export function createFileOps({ root, resolvePath, limits = {} }) {
  const trashDir = path.join(root, TRASH_NAME);
  const copyBytes = limits.copyBytes ?? 2 * 1024 ** 3;     // per paste
  const copyEntries = limits.copyEntries ?? 20_000;
  const zipBytes = limits.zipBytes ?? 3.9 * 1024 ** 3;      // plain ZIP (no ZIP64): offsets must stay below 4 GiB
  const zipEntries = limits.zipEntries ?? 65_000;
  const within = full => full === root || full.startsWith(root + path.sep);
  const inTrash = full => full === trashDir || full.startsWith(trashDir + path.sep);
  const rel = full => path.relative(root, full).split(path.sep).join('/');
  let queue = Promise.resolve();
  const serial = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };

  const exists = async full => { try { await fsp.lstat(full); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
  function pathList(paths) {
    if (!Array.isArray(paths) || !paths.length) throw fail(400, '请选择至少一个文件或文件夹。');
    if (paths.length > MAX_PATHS) throw fail(400, `一次最多操作 ${MAX_PATHS} 项。`);
    return [...new Set(paths)];
  }
  // The entry named by `relative`, not followed if it is a link.
  async function entry(relative) {
    if (typeof relative !== 'string' || !relative || relative.includes('\0') || relative.includes('\\')) throw fail(400, '无效路径。');
    const candidate = path.resolve(root, relative);
    if (candidate === root) throw fail(400, '不能对工作区根目录做这个操作。');
    if (!within(candidate)) throw fail(403, '文件操作仅限项目目录。');
    const parent = await resolvePath(rel(path.dirname(candidate)));
    const full = path.join(parent, path.basename(candidate));
    if (!within(full) || full === root) throw fail(403, '文件操作仅限项目目录。');
    if (inTrash(full)) throw fail(400, '回收站里的项目请在回收站窗口中还原或删除。');
    let stat;
    try { stat = await fsp.lstat(full); }
    catch (error) { if (error.code === 'ENOENT') throw fail(404, `找不到 ${relative}，可能已被移动或删除。`); throw error; }
    return { full, stat, path: rel(full), name: path.basename(full), type: stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file' };
  }
  async function folder(relative) {
    const full = await resolvePath(typeof relative === 'string' ? relative : '');
    if (inTrash(full)) throw fail(400, '不能放进回收站文件夹，请用删除。');
    if (!(await fsp.stat(full)).isDirectory()) throw fail(400, '目标必须是文件夹。');
    return full;
  }
  function checkName(name) {
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean || clean === '.' || clean === '..' || /[/\\\0]/.test(clean) || Buffer.byteLength(clean) > 255) throw fail(400, '名称无效：不能为空，不能包含 / 或 \\，最长 255 字节。');
    if (clean === TRASH_NAME) throw fail(400, '这个名称保留给回收站。');
    return clean;
  }
  // “报告 副本.md”, “报告 副本 2.md” … (copy) / “报告 (2).md” … (move, restore); extensions kept for files.
  async function freeName(dir, name, isFile, style) {
    const first = path.join(dir, name);
    if (!(await exists(first))) return first;
    const ext = isFile && path.extname(name) !== name ? path.extname(name) : '';
    const base = ext ? name.slice(0, -ext.length) : name;
    for (let i = style === 'copy' ? 1 : 2; i < 1000; i++) {
      const label = style === 'copy' ? (i === 1 ? ' 副本' : ` 副本 ${i}`) : ` (${i})`;
      const candidate = path.join(dir, base + label + ext);
      if (!(await exists(candidate))) return candidate;
    }
    throw fail(409, `“${name}”的同名项目太多。`);
  }
  // Walks without following links; stops early when a limit is passed.
  async function measure(full, maxBytes, maxEntries, message) {
    let bytes = 0; let entries = 0;
    const visit = async target => {
      const stat = await fsp.lstat(target);
      entries++; if (stat.isFile()) bytes += stat.size;
      if (bytes > maxBytes || entries > maxEntries) throw fail(413, message);
      if (stat.isDirectory()) for (const name of await fsp.readdir(target)) await visit(path.join(target, name));
    };
    await visit(full);
    return { bytes, entries };
  }
  const insideItself = (item, dest) => item.type === 'directory' && (dest === item.full || dest.startsWith(item.full + path.sep));
  async function each(paths, fn) {
    const done = []; const failed = [];
    for (const relative of pathList(paths)) {
      try { const result = await fn(relative); if (result) done.push(result); }
      catch (error) { if (!error.status) throw error; failed.push({ path: relative, status: error.status, error: error.message }); }
    }
    return { done, failed };
  }

  /* ── copy / move / rename ── */
  function copy({ paths, to }) {
    return serial(async () => {
      const dest = await folder(to);
      const items = [];
      for (const relative of pathList(paths)) items.push(await entry(relative));
      let bytes = 0; let entries = 0;
      const tooBig = `一次复制最多 ${Math.round(copyBytes / 1024 ** 3)} GB、${copyEntries} 项，请在终端里复制。`;
      for (const item of items) {
        if (insideItself(item, dest)) throw fail(400, `不能把文件夹“${item.name}”复制到它自己里面。`);
        const size = await measure(item.full, copyBytes - bytes, copyEntries - entries, tooBig);
        bytes += size.bytes; entries += size.entries;
      }
      const done = [];
      for (const item of items) {
        const target = await freeName(dest, item.name, item.type !== 'directory', 'copy');
        await fsp.cp(item.full, target, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, preserveTimestamps: true });
        done.push({ from: item.path, to: rel(target) });
      }
      return { done, failed: [] };
    });
  }
  async function moveOne(item, target) {
    try { await fsp.rename(item.full, target); }
    catch (error) {
      if (error.code !== 'EXDEV') throw error;
      await fsp.access(path.dirname(item.full), fs.constants.W_OK);   // read-only (the inbox): fails here, before anything is copied
      await fsp.cp(item.full, target, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, preserveTimestamps: true });
      await fsp.rm(item.full, { recursive: true, force: true });
    }
  }
  // conflict: 'fail' (report clashes, move nothing of those) or 'rename' (keep both: “名称 (2)”).
  function move({ paths, to, conflict = 'fail' }) {
    return serial(async () => {
      const dest = await folder(to);
      const conflicts = [];
      const result = await each(paths, async relative => {
        const item = await entry(relative);
        if (path.dirname(item.full) === dest) return null;   // already there
        if (insideItself(item, dest)) throw fail(400, `不能把文件夹“${item.name}”移动到它自己里面。`);
        let target = path.join(dest, item.name);
        if (await exists(target)) {
          if (conflict !== 'rename') { conflicts.push(item.path); return null; }
          target = await freeName(dest, item.name, item.type !== 'directory', 'move');
        }
        await moveOne(item, target);
        return { from: item.path, to: rel(target) };
      });
      return { ...result, conflicts };
    });
  }
  function rename({ path: relative, name }) {
    return serial(async () => {
      const item = await entry(relative);
      const clean = checkName(name);
      const target = path.join(path.dirname(item.full), clean);
      if (target === item.full) return { from: item.path, to: item.path };
      const caseOnly = process.platform === 'win32' && target.toLowerCase() === item.full.toLowerCase();
      if (!caseOnly && await exists(target)) throw fail(409, `这里已经有“${clean}”。`);
      await fsp.rename(item.full, target);
      return { from: item.path, to: rel(target) };
    });
  }

  /* ── trash ── */
  const validId = id => typeof id === 'string' && /^[a-z0-9]{6,20}-[a-f0-9]{8}$/.test(id);
  // The trash lives in a user-writable project: validate its on-disk structure before using it.
  async function trashRoot(create = false) {
    if (create) await fsp.mkdir(trashDir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await fsp.lstat(trashDir).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) return false;
    if (!stat.isDirectory() || stat.isSymbolicLink() || await fsp.realpath(trashDir) !== trashDir) throw fail(403, '回收站必须是工作区内的真实文件夹，不能使用符号链接。');
    return true;
  }
  const component = name => typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[/\\\0]/.test(name) && Buffer.byteLength(name) <= 255;
  async function trashHolder(id) {
    if (!validId(id) || !await trashRoot()) throw fail(404, '回收站项目不存在。');
    const holder = path.join(trashDir, id);
    for (const full of [holder, path.join(holder, 'payload')]) {
      const stat = await fsp.lstat(full).catch(() => null);
      if (!stat?.isDirectory() || stat.isSymbolicLink() || await fsp.realpath(full) !== full) throw fail(403, '回收站项目结构无效，不能使用符号链接。');
    }
    return holder;
  }
  async function readMeta(id) {
    try {
      const holder = await trashHolder(id);
      const metaPath = path.join(holder, 'meta.json');
      if (!(await fsp.lstat(metaPath)).isFile()) return null;
      const handle = await fsp.open(metaPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      let meta; try { meta = JSON.parse(await handle.readFile('utf8')); } finally { await handle.close(); }
      if (meta?.id !== id || !component(meta.name) || typeof meta.originalPath !== 'string') return null;
      const parts = meta.originalPath.split('/');
      if (!parts.every(component) || parts[0] === TRASH_NAME || parts.at(-1) !== meta.name) return null;
      return meta;
    } catch { return null; }
  }
  function trash({ paths }) {
    return serial(async () => {
      await trashRoot(true);
      return each(paths, async relative => {
        const item = await entry(relative);
        const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
        const holder = path.join(trashDir, id);
        await fsp.mkdir(path.join(holder, 'payload'), { recursive: true, mode: 0o700 });
        const meta = { id, name: item.name, originalPath: item.path, type: item.type, size: item.stat.isFile() ? item.stat.size : null, deletedAt: new Date().toISOString() };
        try {
          await fsp.writeFile(path.join(holder, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });
          await moveOne(item, path.join(holder, 'payload', item.name));
        } catch (error) {
          // A cross-device copy may have completed before removal of its source failed; retain that recovery copy.
          if (!await exists(path.join(holder, 'payload', item.name))) await fsp.rm(holder, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
        return { id, path: item.path };
      });
    });
  }
  async function listTrash() {
    if (!await trashRoot()) return { items: [] };
    let ids = [];
    try { ids = (await fsp.readdir(trashDir)).filter(validId); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const items = [];
    for (const id of ids) {
      try { await trashHolder(id); } catch { continue; }
      const meta = await readMeta(id);
      let name = meta?.name;
      if (!name) { try { name = (await fsp.readdir(path.join(trashDir, id, 'payload')))[0]; } catch { continue; } }
      if (!name) continue;
      items.push({ id, name, originalPath: meta?.originalPath || null, type: meta?.type || null, size: meta?.size ?? null, deletedAt: meta?.deletedAt || null });
    }
    return { items: items.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt))) };
  }
  // The original folder again, created if it is gone; every existing step must stay inside the workspace.
  async function ensureFolder(relativeDir) {
    let current = root;
    for (const part of relativeDir ? relativeDir.split('/') : []) {
      if (!part || part === '.' || part === '..') throw fail(400, '原位置无效。');
      const next = path.join(current, part);
      let stat;
      try { stat = await fsp.lstat(next); }
      catch (error) { if (error.code !== 'ENOENT') throw error; await fsp.mkdir(next, { mode: 0o700 }); current = next; continue; }
      if (stat.isSymbolicLink()) { const real = await fsp.realpath(next); if (!within(real) || inTrash(real)) throw fail(403, '原位置指向项目目录以外，无法还原。'); current = real; }
      else if (stat.isDirectory()) current = next;
      else throw fail(409, `原位置的“${part}”现在是文件，无法还原到那里。`);
    }
    if (inTrash(current)) throw fail(400, '原位置无效。');
    return current;
  }
  function restore({ ids }) {
    return serial(async () => {
      if (!Array.isArray(ids) || !ids.length) throw fail(400, '请选择要还原的项目。');
      const done = []; const failed = [];
      for (const id of [...new Set(ids)]) {
        try {
          if (!validId(id)) throw fail(400, '无效的回收站项目。');
          const meta = await readMeta(id);
          if (!meta?.originalPath) throw fail(404, '回收站里没有这个项目，或缺少原位置信息。');
          const source = path.join(trashDir, id, 'payload', meta.name);
          const stat = await fsp.lstat(source).catch(() => null);
          if (!stat) throw fail(404, '回收站里的这个项目已不存在。');
          const original = meta.originalPath.split('/');
          const dir = await ensureFolder(original.slice(0, -1).join('/'));
          const target = await freeName(dir, meta.name, !stat.isDirectory(), 'move');
          await moveOne({ full: source }, target);
          await fsp.rm(path.join(trashDir, id), { recursive: true, force: true });
          done.push({ id, path: rel(target), renamed: rel(target) !== meta.originalPath });
        } catch (error) { if (!error.status) throw error; failed.push({ id, status: error.status, error: error.message }); }
      }
      return { done, failed };
    });
  }
  // Permanent: the selected trash items, or all of them.
  function purge({ ids, all = false }) {
    return serial(async () => {
      if (!await trashRoot()) return { done: [], failed: [] };
      const targets = all ? (await listTrash()).items.map(item => item.id) : Array.isArray(ids) ? [...new Set(ids)] : [];
      if (!targets.length) return { done: [], failed: [] };
      const done = []; const failed = [];
      for (const id of targets) {
        if (!validId(id)) { failed.push({ id, status: 400, error: '无效的回收站项目。' }); continue; }
        await fsp.rm(path.join(trashDir, id), { recursive: true, force: true });
        done.push({ id });
      }
      return { done, failed };
    });
  }

  /* ── zip download ── */
  // Plain ZIP, streamed: deflate, UTF-8 names, data descriptors. Links are left out (they may point anywhere).
  async function zipPlan(paths) {
    const files = []; const skipped = []; let bytes = 0;
    const tooBig = `打包下载最多 ${Math.floor(zipBytes / 1024 ** 3)} GB、${zipEntries} 项，请在终端里打包。`;
    const add = (full, name, stat) => {
      if (name.includes('\\') || Buffer.byteLength(name) > 65535) throw fail(400, '文件名无法安全打包，请在终端中重命名后重试。');
      files.push({ full, name, stat });
      if (stat.isFile()) bytes += stat.size;
      if (bytes > zipBytes || files.length > zipEntries) throw fail(413, tooBig);
    };
    const visit = async (full, name) => {
      const stat = await fsp.lstat(full);
      if (stat.isSymbolicLink()) { skipped.push(name); return; }
      if (stat.isDirectory()) {
        add(full, name + '/', stat);
        for (const child of (await fsp.readdir(full)).sort()) await visit(path.join(full, child), name + '/' + child);
      } else if (stat.isFile()) add(full, name, stat);
      else skipped.push(name);
    };
    const names = new Set();
    for (const relative of pathList(paths)) {
      const item = await entry(relative);
      if (names.has(item.name)) throw fail(400, `选中了两个都叫“${item.name}”的项目，请分开下载。`);
      names.add(item.name);
      await visit(item.full, item.name);
    }
    if (!files.length) throw fail(400, skipped.length ? '选中的都是符号链接，不能打包。' : '没有可下载的内容。');
    return { files, skipped };
  }
  async function writeZip(output, files) {
    let offset = 0; let totalSize = 0; const central = [];
    const abort = new AbortController();
    const disconnect = () => abort.abort(new Error('下载连接已关闭。'));
    output.on('close', disconnect); output.on('error', disconnect);
    const write = async buffer => {
      if (output.destroyed) disconnect();
      abort.signal.throwIfAborted();
      offset += buffer.length;
      if (offset > 0xffffffff) throw fail(413, 'ZIP 已超过格式上限，请分开下载。');
      if (!output.write(buffer)) await once(output, 'drain', { signal: abort.signal });
      abort.signal.throwIfAborted();
    };
    try {
    for (const file of files) {
      const name = Buffer.from(file.name, 'utf8');
      const isDir = file.name.endsWith('/');
      const { time, date } = dosTime(file.stat.mtime);
      const method = isDir ? 0 : 8; const flags = 0x0808;   // data descriptor + UTF-8 names
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
      local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt16LE(name.length, 26);
      const start = offset;
      await write(local); await write(name);
      let crc = 0; let size = 0; let compressed = 0;
      if (!isDir) {
        // Keep the verified descriptor: a path can change between preflight and streaming.
        const handle = await fsp.open(file.full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
        let input, deflate, pumping;
        try {
          const current = await handle.stat();
          const openedPath = process.platform === 'linux' ? await fsp.realpath('/proc/self/fd/' + handle.fd) : await fsp.realpath(file.full);
          if (!within(openedPath) || inTrash(openedPath) || openedPath !== file.full || !current.isFile() || current.dev !== file.stat.dev || current.ino !== file.stat.ino || current.size !== file.stat.size || current.mtimeMs !== file.stat.mtimeMs) throw fail(409, '文件在打包检查后发生变化，请重新下载。');
          deflate = zlib.createDeflateRaw({ level: 6 });
          const tap = new Transform({ transform(chunk, _encoding, done) {
            size += chunk.length; totalSize += chunk.length;
            if (size > file.stat.size || totalSize > zipBytes) return done(fail(413, '打包期间文件变大，请重新下载。'));
            crc = crc32(chunk, crc); done(null, chunk);
          } });
          input = handle.createReadStream({ autoClose: false });
          pumping = pipeline(input, tap, deflate, { signal: abort.signal });
          pumping.catch(() => {});
          for await (const chunk of deflate) { compressed += chunk.length; await write(chunk); }
          await pumping;
          const after = await handle.stat();
          if (size !== file.stat.size || after.size !== current.size || after.mtimeMs !== current.mtimeMs) throw fail(409, '文件在打包期间发生变化，请重新下载。');
        } finally {
          input?.destroy(); deflate?.destroy();
          if (pumping) await pumping.catch(() => {});
          await handle.close();
        }
      }
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc >>> 0, 4); descriptor.writeUInt32LE(compressed, 8); descriptor.writeUInt32LE(size, 12);
      await write(descriptor);
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE((3 << 8) | 20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(flags, 8); entry.writeUInt16LE(method, 10);
      entry.writeUInt16LE(time, 12); entry.writeUInt16LE(date, 14); entry.writeUInt32LE(crc >>> 0, 16); entry.writeUInt32LE(compressed, 20); entry.writeUInt32LE(size, 24);
      entry.writeUInt16LE(name.length, 28);
      entry.writeUInt32LE((((isDir ? 0o40755 : 0o100644) << 16) | (isDir ? 0x10 : 0)) >>> 0, 38);
      entry.writeUInt32LE(start, 42);
      central.push(entry, name);
    }
    const cdStart = offset; const cd = Buffer.concat(central);
    await write(cd);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(cdStart, 16);
    await write(end);
    } finally { output.off('close', disconnect); output.off('error', disconnect); }
  }
  // Checked first (errors are still a normal JSON reply), then streamed.
  async function zip(paths) {
    const plan = await zipPlan(paths);
    const list = pathList(paths);
    const base = list.length === 1 ? path.basename(list[0]) : `${path.basename(path.dirname(path.resolve(root, list[0]))) || 'workspace'}-${list.length}项`;
    return { filename: (base === TRASH_NAME ? 'workspace' : base) + '.zip', skipped: plan.skipped, entries: plan.files.length, write: output => writeZip(output, plan.files) };
  }

  return { copy, move, rename, trash, listTrash, restore, purge, zip, trashDir };
}

function dosTime(value) {
  const d = new Date(value); const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2), date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
// zlib.crc32 (Node 20.15 / 22.2+), with a table fallback for older Node.
const CRC_TABLE = (() => { const table = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; } return table; })();
function crc32(buffer, previous = 0) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer, previous);
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
