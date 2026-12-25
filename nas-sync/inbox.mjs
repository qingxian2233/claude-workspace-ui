// The way back: files the user picks in their NAS folder are copied to the inbox of their workspace, a volume that
// only this service writes to. It is the sync in the other direction and uses the same tasks: confirmed file versions,
// manifest, SHA-256 of the copy, idempotent task IDs and retry.
//
// The workspace mounts the inbox read-only. If Claude could write there, it could put a link in the place of a folder
// and have this service write somewhere else, for example into another account's NAS folder.
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { fail } from './errors.mjs';
import { createExchange, checkRelative } from './exchange.mjs';
import { createFolderStore } from './folder-store.mjs';
import { createTasks } from './tasks.mjs';

const SETTLE = 5000;
const MAX_REMOVE = 5000;

export async function createInbox({ accounts, stateDir, limits, retryDelays, settle = SETTLE, checkLibrary, sentFrom, log }) {
  const only = new Map([...accounts].filter(([, item]) => item.inboxDir));
  const library = new Map([...only].map(([account, { folder }]) => [account, createExchange({ directory: folder, limits, settle, skipHidden: true, place: ' NAS 文件夹' })]));
  const copies = new Map([...only].map(([account, { inboxDir }]) => [account, createExchange({ directory: inboxDir, limits: { fileBytes: Number.MAX_SAFE_INTEGER }, skipHidden: true, place: ' inbox ' })]));
  const store = createFolderStore({ own: true, accounts: new Map([...only].map(([account, { inboxDir }]) => [account, { folder: inboxDir, label: '/workspace/inbox' }])) });
  const tasks = await createTasks({ stateDir: path.join(stateDir, 'inbox'), exchanges: library, store, limits, retryDelays, log: message => log('inbox: ' + message) });
  const has = account => only.has(account);
  const need = account => { if (!has(account)) throw fail(404, 'no_inbox', '这台服务器还没有启用“从 NAS 取资料”。'); };

  // The NAS folder and the inbox in one answer. fromSync: this file came from the outbox of the same account.
  async function list(account) {
    need(account); await checkLibrary(account);   // an unmounted disk is an error, not an empty folder
    const [found, inbox] = await Promise.all([library.get(account).list(), copies.get(account).list()]);
    const files = await tasks.compare(account, found.files);
    return { ...found, files: await Promise.all(files.map(async file => ({ ...file, fromSync: await sentFrom(account, file) }))),
      inbox: { items: inbox.files, bytes: inbox.files.reduce((sum, file) => sum + file.size, 0), truncated: inbox.truncated } };
  }
  // Removes copies from the inbox, never anything on the NAS. Nothing else writes there, so what was checked is what goes.
  async function remove(account, { files }) {
    need(account);
    if (!Array.isArray(files) || !files.length || files.length > MAX_REMOVE || !files.every(file => file && typeof file === 'object' && Object.keys(file).every(key => ['path', 'version'].includes(key)) && typeof file.version === 'string')) throw fail(400, 'bad_request', '文件清单格式不正确。');
    for (const file of files) checkRelative(file.path);
    if (tasks.busy(account)) throw fail(409, 'busy', '还在取资料，请等它完成后再移除。');
    const root = await fsp.realpath(only.get(account).inboxDir); const removed = []; const failed = [];
    for (const file of files) {
      try {
        const { version } = await copies.get(account).inspect(file.path);
        if (version !== file.version) throw fail(409, 'changed', '这份资料刚刚更新过，请刷新后再移除。');
        await fsp.unlink(path.join(root, ...file.path.split('/'))); removed.push(file.path);
        for (let parent = path.dirname(file.path); parent !== '.'; parent = path.dirname(parent)) await fsp.rmdir(path.join(root, parent));   // stops at the first folder that is not empty
      } catch (error) {
        if (['ENOTEMPTY', 'EEXIST'].includes(error.code)) continue;
        if (error.code !== 'missing') failed.push({ path: file.path, reason: error.status ? error.message : '没有移除，读写出错。' });
      }
    }
    return { removed, failed };
  }
  return {
    has, need, list, remove, tasks,
    async status(account) { if (!has(account)) return null; const { freeBytes, problem } = await store.status(account); return { directory: '/workspace/inbox', freeBytes, problem }; },
  };
}
