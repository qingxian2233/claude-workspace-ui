// HTTP API of the NAS sync service: one private Unix socket per account. The socket decides the account —
// nothing in a request can name another one — and each is shared only with that account's gateway, which has
// already checked the login with that account's workspace. Browser cookies never arrive here.
import http from 'node:http';
import { promises as fsp } from 'node:fs';
import { fail, errorCode } from './errors.mjs';
import { createCredentialStore } from './credentials.mjs';
import { createDav } from './webdav.mjs';
import { createWebdavStore } from './webdav-store.mjs';
import { createFolderStore } from './folder-store.mjs';
import { createExchange } from './exchange.mjs';
import { createTasks } from './tasks.mjs';
import { createInbox } from './inbox.mjs';

export async function createNasSync({ mode = 'webdav', endpoint, accounts, stateDir, limits, key, retryDelays, settle, dav: davOptions, log = message => console.log(`[nas-sync] ${message}`) }) {
  await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const credentials = mode === 'webdav' ? createCredentialStore({ stateDir, key, origin: endpoint.origin }) : null;
  const dav = credentials && createDav({ endpoint, ...davOptions });
  const store = credentials ? createWebdavStore({ endpoint, accounts, credentials, dav }) : createFolderStore({ accounts });
  const exchanges = new Map([...accounts].map(([account, { exchangeDir }]) => [account, createExchange({ directory: exchangeDir, limits })]));
  const tasks = await createTasks({ stateDir, exchanges, store, limits, retryDelays, log });
  // Only for a folder of this machine, and only for accounts whose inbox volume is mounted.
  const inbox = await createInbox({ accounts: mode === 'folder' ? accounts : new Map(), stateDir, limits, retryDelays, settle, checkLibrary: store.target, sentFrom: tasks.sent, log });

  // Password guesses against the NAS through this service are limited, whoever is logged in.
  const attempts = [];
  function limitAttempts() {
    const now = Date.now(); while (attempts.length && now - attempts[0] > 60_000) attempts.shift();
    if (attempts.length >= 10) throw fail(429, 'too_many', '尝试次数较多，请一分钟后重试。');
    attempts.push(now);
  }
  async function body(req, keys) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw fail(415, 'bad_request', '请求格式不正确。');
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) throw fail(413, 'too_large', '请求过大。'); chunks.push(chunk); }
    let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail(400, 'bad_request', '请求格式不正确。'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'bad_request', '请求格式不正确。');
    if (keys && !Object.keys(data).every(name => keys.includes(name))) throw fail(400, 'bad_request', '请求含有不支持的字段。NAS 地址和目录只能由管理员在服务器上配置。');
    return data;
  }
  async function test(account) {
    const login = await credentials.get(account); const { remoteDir } = accounts.get(account);
    if (!(await dav.stat(login, []))?.directory) throw fail(502, 'bad_reply', '找不到 WebDAV 根目录，请检查服务器上配置的 WebDAV 路径。');
    const target = await dav.stat(login, remoteDir);
    if (target && !target.directory) throw fail(502, 'conflict', 'NAS 上的同步目录位置是一个文件。');
    return { ok: true, directoryExists: Boolean(target) };
  }

  async function route(req, account) {
    const { method } = req; const { pathname } = new URL(req.url, 'http://localhost');
    const at = (verb, name) => method === verb && pathname === '/api/nas/' + name;
    if (at('GET', 'status')) {
      return [200, { enabled: true, account, mode, ...await store.status(account), inbox: await inbox.status(account), limits }];
    }
    if (credentials && at('PUT', 'credentials')) { limitAttempts(); await credentials.set(account, await body(req, ['username', 'password'])); log('credentials replaced'); return [200, await credentials.status(account)]; }
    if (credentials && at('DELETE', 'credentials')) { await credentials.remove(account); log('credentials removed'); return [200, { configured: false }]; }
    if (credentials && at('POST', 'test')) { await body(req, []); limitAttempts(); return [200, await test(account)]; }
    if (at('GET', 'files')) {
      const listing = await exchanges.get(account).list();
      return [200, { ...listing, files: await tasks.compare(account, listing.files) }];
    }
    if (at('GET', 'inbox/files')) return [200, await inbox.list(account)];
    if (at('POST', 'inbox/remove')) return [200, await inbox.remove(account, await body(req, ['files']))];
    // Both directions have the same task requests: /api/nas/tasks… to the NAS, /api/nas/inbox/tasks… from it.
    const match = /^\/api\/nas\/(inbox\/)?tasks(?:\/([0-9a-f-]{36})(\/retry)?)?$/.exec(pathname);
    if (match) {
      const [, back, id, retry] = match; if (back) inbox.need(account); const queue = back ? inbox.tasks : tasks;
      if (!id && method === 'GET') return [200, { tasks: queue.list(account) }];
      if (!id && method === 'POST') { const { task, created } = await queue.create(account, await body(req)); return [created ? 202 : 200, task]; }
      if (id && !retry && method === 'GET') return [200, queue.get(account, id)];
      if (id && retry && method === 'POST') { await body(req, []); return [202, await queue.retry(account, id)]; }
    }
    throw fail(404, 'not_found', '接口不存在。');
  }

  const serve = account => http.createServer(async (req, res) => {
    const reply = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(data)); };
    try {
      if (req.url === '/health' && req.method === 'GET') return reply(200, { ok: true });
      if (!['GET', 'HEAD'].includes(req.method)) {
        const { origin, host } = req.headers;
        if (!host || (origin !== `http://${host}` && origin !== `https://${host}`) || req.headers['x-workspace-request'] !== '1') throw fail(403, 'bad_origin', '请从当前工作区页面发起操作。');
      }
      reply(...await route(req, account));
    } catch (error) {
      if (!error.status) log(`request failed (${errorCode(error)})`);
      if (!res.headersSent) reply(error.status || 500, { error: error.status ? error.message : '同步服务内部错误。', code: error.status ? error.code : 'internal' }); else res.destroy();
    }
  });
  const servers = new Map([...accounts.keys()].map(account => [account, serve(account)]));
  return { servers, tasks, inbox, credentials, stop: async () => { for (const server of servers.values()) server.close(); await Promise.all([tasks.stop(), inbox.tasks.stop()]); } };
}
