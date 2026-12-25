// Target “webdav”: a fixed folder per account on a NAS elsewhere. See webdav.mjs for the connection rules.
// Per file:  temporary name in the target folder → PUT → size check → target still free? → MOVE (no overwrite).
import { fail } from './errors.mjs';
import { checkRelative } from './exchange.mjs';

export function createWebdavStore({ endpoint, accounts, credentials, dav }) {
  async function save({ account, file, temporaryName, folders, read, signal }) {
    const login = await credentials.get(account); const options = { signal }; const { remoteDir } = accounts.get(account);
    const parts = checkRelative(file.path);
    const parent = [...remoteDir, ...parts.slice(0, -1)]; const target = [...remoteDir, ...parts];
    // Free → false; already the same content → true; anything else is a conflict and stays untouched.
    const alreadyThere = async () => {
      const existing = await dav.stat(login, target, options);
      if (!existing) return false;
      if (!existing.directory && existing.size === file.size && await dav.sha256(login, target, file.size, options) === file.sha256) return true;
      throw fail(409, 'conflict', 'NAS 上已有同名但内容不同的文件，没有覆盖。请改名，或先在 NAS 上处理旧文件，再重试。');
    };
    if (await alreadyThere()) return;
    for (let depth = 1; depth <= parent.length; depth++) {
      const folder = parent.slice(0, depth); const key = folder.join('/');
      if (folders.has(key)) continue;
      let stat = await dav.stat(login, folder, options);
      if (!stat) { await dav.mkdir(login, folder, options); stat = await dav.stat(login, folder, options); }
      if (!stat?.directory) throw fail(409, 'conflict', 'NAS 上的同名文件挡住了需要的文件夹，没有覆盖。');
      folders.add(key);
    }
    const temporary = [...parent, temporaryName];
    let clean = false;
    try {
      await read((stream, size) => dav.put(login, temporary, stream, size, options));
      const stored = await dav.stat(login, temporary, options);
      if (stored?.size !== file.size) throw fail(502, 'incomplete', 'NAS 上收到的文件大小不对，已放弃这次上传。', { retryable: true });
      if (await alreadyThere()) return;   // appeared while uploading, or an earlier MOVE had worked after all
      if (!await dav.move(login, temporary, target, options)) { await alreadyThere(); throw fail(502, 'moving', 'NAS 上的目标刚刚发生变化。', { retryable: true }); }
      clean = true;
      const final = await dav.stat(login, target, options);
      if (!final || final.directory || final.size !== file.size) throw fail(502, 'incomplete', '上传后在 NAS 上核对不到完整的文件。', { retryable: true });
    } finally { if (!clean) await dav.remove(login, temporary, options).catch(() => {}); }
  }
  const target = async account => endpoint.origin + '/' + [...endpoint.base, ...accounts.get(account).remoteDir].join('/');
  return {
    mode: 'webdav', replaces: false, save, target,
    async check(account) { await credentials.get(account); return target(account); },
    present: async () => true,   // not asked over the network for every listing
    status: async account => ({ target: { origin: endpoint.origin, directory: '/' + [...endpoint.base, ...accounts.get(account).remoteDir].join('/') }, credentials: await credentials.status(account), problem: null }),
    async start() {},
  };
}
