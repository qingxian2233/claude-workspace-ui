// Target “folder”: one directory of this machine per account (bind-mounted at /library/<slot>), which AList then
// shows. No network, no password.
//
// - A marker file, created once by `deploy.sh nas-init`, proves that the right disk is mounted. Without it nothing
//   is written: an unmounted disk would otherwise be an empty folder on the system disk.
// - Per file: copy into .cw-tmp on the same disk → fsync → read back and compare the SHA-256 → appear under the
//   final name in one step that never replaces an existing file.
// - An existing file is replaced only if the user confirmed an update AND it still is what this service put
//   there last; it is moved to .history first. Everything else is a conflict and stays untouched.
//
// The same code fills the inbox of a workspace (copies of NAS files, see inbox.mjs): `own` means that only this
// service can write to the folder. It then needs no marker, and an old copy is replaced instead of kept.
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fail } from './errors.mjs';
import { checkRelative, hashFile } from './exchange.mjs';

export const MARKER = '.claude-sync-target';
// checkRelative refuses names that start with a dot, so no synced file can ever land in these.
const TEMPORARY = '.cw-tmp';
const HISTORY = '.history';
const RESERVE = 64 * 1024 ** 2;   // stays free for the file system itself
const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

const conflict = () => fail(409, 'conflict', '目标文件夹里已有同名但内容不同的文件，没有覆盖。请改名，或先处理那个文件，再重试。');
function diskError(error) {
  if (error?.status) return error;
  if (error?.name === 'AbortError') return fail(503, 'interrupted', '同步服务正在停止，任务已中断。');
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') return fail(507, 'no_space', '目标硬盘空间不足。');
  if (error?.code === 'EACCES' || error?.code === 'EPERM' || error?.code === 'EROFS') return fail(403, 'forbidden', '同步服务不能写入目标文件夹，请管理员检查文件夹的归属（uid 1000）和硬盘是否只读。');
  if (error?.code === 'EIO') return fail(502, 'disk', '目标硬盘读写出错，请检查硬盘。');
  return error;
}
const lstat = file => fsp.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
async function syncDirectory(directory) { const handle = await fsp.open(directory, 'r'); try { await handle.sync().catch(() => {}); } finally { await handle.close(); } }

// Gives the file `from` the additional name `to` in one step, unless that name is taken (false). Only a hard link can do
// that; every alternative has a moment in which someone else's new file could be replaced. Disks without hard links
// (exFAT, FAT32, some network shares) are therefore refused.
export async function addName(from, to, link = fsp.link) {
  try { await link(from, to); return true; }
  catch (error) {
    if (error.code === 'EEXIST') return false;
    if (NO_LINKS.has(error.code)) throw fail(507, 'no_links', '目标硬盘的格式不支持安全写入（没有硬链接，例如 exFAT、FAT32 或部分网络共享）。没有写入。请改用 ext4、XFS、Btrfs、APFS 或 NTFS 等格式的硬盘。');
    throw error;
  }
}
// For our own temporary files only: `from` loses its old name. No one else's content may ever be at `from`.
export async function place(from, to, link) { if (!await addName(from, to, link)) return false; await fsp.unlink(from); return true; }

export function createFolderStore({ accounts, now = () => new Date(), link, own = false }) {
  const rootOf = account => accounts.get(account).folder;

  // The identity of the mounted target, from its marker.
  async function target(account) {
    if (own) return 'inbox';
    const missing = () => fail(503, 'target_missing', '目标文件夹没有准备好：找不到标记文件，可能是硬盘没有挂上。没有写入任何内容。请管理员挂好硬盘后重启同步服务。');
    let id;
    try { const handle = await fsp.open(path.join(rootOf(account), MARKER), O_RDONLY | O_NOFOLLOW | O_NONBLOCK); try { id = (await handle.readFile('utf8')).trim(); } finally { await handle.close(); } }
    catch (error) { if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw missing(); throw diskError(error); }
    if (!/^[0-9a-f-]{36}$/.test(id)) throw missing();
    return id;
  }
  async function free(account) { const { bavail, bsize } = await fsp.statfs(rootOf(account)); return Math.max(0, bavail * bsize - RESERVE); }
  async function check(account, bytes = 0) {
    const id = await target(account);
    try { await linksWork(account, id); if (await free(account) < bytes) throw fail(507, 'no_space', '目标硬盘空间不足。'); } catch (error) { throw diskError(error); }
    return id;
  }

  // Tried once per target before anything is copied to it.
  const linked = new Map();
  function linksWork(account, id) {
    const known = linked.get(account); if (known?.id === id) return known.tried;
    const probe = path.join(rootOf(account), `.cw-probe-${crypto.randomBytes(6).toString('hex')}`);
    const tried = (async () => {
      try { await fsp.writeFile(probe, '', { flag: 'wx' }); await place(probe, probe + '-2', link); }
      finally { for (const name of [probe, probe + '-2']) await fsp.rm(name, { force: true }).catch(() => {}); }
    })();
    linked.set(account, { id, tried }); tried.catch(() => { if (linked.get(account)?.tried === tried) linked.delete(account); });
    return tried;
  }

  // Creates the folders of `parts` below the account's folder; every step must be a real folder, not a link.
  async function folder(root, parts) {
    let current = root;
    for (const part of parts) {
      const parent = current; current = path.join(current, part);
      let stat = await lstat(current);
      if (!stat) {
        await fsp.mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
        await fsp.chmod(current, 0o755).catch(() => {}); await syncDirectory(parent); stat = await lstat(current);
      }
      if (!stat?.isDirectory()) throw fail(409, 'conflict', '目标文件夹里的同名文件挡住了需要的文件夹，没有覆盖。');
    }
    return current;
  }
  // Moves the old version aside in one step, whatever it is at that instant, and only then makes sure that it was
  // ours. If someone changed or replaced the file since the check, it gets its name back and this is a conflict. It also
  // keeps its name in .history: removing that could delete what someone puts there at that moment.
  async function archive(root, parts, full, digest, signal) {
    const directory = await folder(root, [HISTORY, ...parts.slice(0, -1)]);
    const { name, ext } = path.parse(parts.at(-1)); const stamp = now().toISOString().replace(/[-:]|\.\d+/g, '');
    const kept = path.join(directory, `${name}.${stamp}-${crypto.randomBytes(3).toString('hex')}${ext}`);   // .history is written by this service only
    await fsp.rename(full, kept);
    let same = false;
    try { same = await hashFile(kept, signal) === digest; } finally { if (!same) await addName(kept, full, link).catch(() => {}); }
    if (!same) throw conflict();
    await syncDirectory(directory); return kept;
  }

  async function save({ account, file, temporaryName, previous, read, signal }) {
    await check(account, file.size);
    const root = rootOf(account); const parts = checkRelative(file.path);
    const parent = await folder(root, parts.slice(0, -1)); const full = path.join(parent, parts.at(-1));
    // Free → null; already the same content → 'same'; our own last version, update confirmed → 'old'.
    const look = async () => {
      const stat = await lstat(full); if (!stat) return null;
      if (!stat.isFile()) throw conflict();
      const mayReplace = file.update && previous?.size === stat.size;
      if (stat.size !== file.size && !mayReplace) throw conflict();
      const digest = await hashFile(full, signal);
      if (digest === file.sha256) return 'same';
      if (mayReplace && digest === previous.sha256) return 'old';
      throw conflict();
    };
    if (await look() === 'same') return;
    const temporary = path.join(await folder(root, [TEMPORARY]), temporaryName);
    try {
      await fsp.rm(temporary, { force: true });
      await read(async stream => {
        const handle = await fsp.open(temporary, 'wx', 0o600);
        try { await handle.writeFile(stream, { signal }); await handle.chmod(0o644).catch(() => {}); await handle.sync(); } finally { await handle.close(); }
      });
      if (await hashFile(temporary, signal) !== file.sha256) throw fail(502, 'incomplete', '写入目标硬盘的内容核对不一致，已放弃。', { retryable: true });
      const found = await look();
      if (found === 'same') return;
      if (found === 'old' && own) { await fsp.rename(temporary, full); await syncDirectory(parent); return; }
      const kept = found === 'old' ? await archive(root, parts, full, previous.sha256, signal) : null;
      try { if (!await place(temporary, full, link)) throw conflict(); }
      catch (error) { if (kept) await addName(kept, full, link).catch(() => {}); throw error; }   // the old version gets its name back
      await syncDirectory(parent);
    } finally { await fsp.rm(temporary, { force: true }).catch(() => {}); await fsp.rmdir(path.dirname(temporary)).catch(() => {}); }
  }

  return {
    mode: 'folder', replaces: true, check,
    target,
    save: options => save(options).catch(error => { throw diskError(error); }),
    // Is the synced file still there? Decides whether the page may call the outbox copy superfluous.
    async present(account, relative, size) { const stat = await lstat(path.join(rootOf(account), ...checkRelative(relative))).catch(() => null); return Boolean(stat?.isFile() && stat.size === size); },
    async status(account) {
      const status = { target: { directory: accounts.get(account).label }, credentials: null };
      try { await check(account); return { ...status, freeBytes: await free(account), problem: null }; } catch (error) { return { ...status, freeBytes: null, problem: error.status ? error.message : '目标文件夹读取失败。' }; }
    },
    // Left over from a crash; nothing is running yet when this is called.
    async start() { for (const account of accounts.keys()) { try { await target(account); await fsp.rm(path.join(rootOf(account), TEMPORARY), { recursive: true, force: true }); } catch { /* reported by status */ } } },
  };
}
