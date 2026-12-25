// NAS sync service tests (nas-sync/*.mjs, backend/exchange-marks.mjs) with a fake local WebDAV server.
// No real NAS, no Internet. Usage: node tests/nas-sync.mjs [results.json]
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createNasSync } from '../nas-sync/service.mjs';
import { loadConfig, parseEndpoint, checkAddress, parseKey } from '../nas-sync/config.mjs';
import { checkRelative, createExchange } from '../nas-sync/exchange.mjs';
import { createExchangeMarks } from '../backend/exchange-marks.mjs';
import { certificate, startWebDav } from './fixtures/fake-webdav.mjs';

const out = process.argv[2]; const results = [];
const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cw-nas-')));
const tls = await certificate(base);
const USER = 'sync-user'; const PASSWORD = 'S3cret-pass-ZQ9'; const LOGIN = { username: USER, password: PASSWORD };
const cleanup = [];
async function test(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ test: name, pass: true, ms: Date.now() - started }); console.log('PASS ', name); }
  catch (error) { results.push({ test: name, pass: false, error: String(error.stack).split('\n').slice(0, 4).join(' | ') }); console.log('FAIL ', name, '\n    ', String(error.stack).split('\n').slice(0, 4).join('\n     ')); }
}
let counter = 0;
async function env({ accounts = ['owner'], key = crypto.randomBytes(32), limits = {}, hostname = 'nas.test', ca = tls.cert, addresses = ['127.0.0.1'] } = {}) {
  const dir = path.join(base, 't' + ++counter); await fs.mkdir(dir);
  const nas = await startWebDav({ ...tls, username: USER, password: PASSWORD });
  const map = new Map();
  for (const account of accounts) { const exchangeDir = path.join(dir, 'exchange-' + account); await fs.mkdir(exchangeDir); map.set(account, { remoteDir: ['workspace', account], exchangeDir }); }
  const t = { dir, nas, key, logs: [], exchange: path.join(dir, 'exchange-' + accounts[0]), stateDir: path.join(dir, 'state') };
  t.start = async (overrides = {}) => {
    const service = await createNasSync({ endpoint: { origin: `https://${hostname}:${nas.port}`, host: `${hostname}:${nas.port}`, hostname, port: nas.port, addresses, base: ['dav'], ca },
      accounts: map, stateDir: t.stateDir, key: t.key, limits: { fileBytes: 1024 ** 2, taskBytes: 4 * 1024 ** 2, taskFiles: 20, ...limits }, retryDelays: [20, 20], log: line => t.logs.push(line), ...overrides });
    t.service = service; t.sockets = new Map();
    for (const [account, server] of service.servers) { const socketPath = path.join(dir, `s${t.sockets.size}-${Math.random().toString(36).slice(2, 6)}.sock`); await new Promise(resolve => server.listen(socketPath, resolve)); t.sockets.set(account, socketPath); }
  };
  t.stop = () => t.service.stop();
  t.call = (method, url, body, { account = accounts[0], headers = {} } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({ socketPath: t.sockets.get(account), method, path: '/api/nas/' + url, headers: { host: '127.0.0.1:18160', origin: 'http://127.0.0.1:18160', 'x-workspace-request': '1', ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, response => {
      let text = ''; response.on('data', chunk => { text += chunk; }); response.on('end', () => resolve({ status: response.statusCode, text, body: JSON.parse(text) }));
    });
    request.on('error', reject); request.end(data);
  });
  t.write = async (name, content) => { const file = path.join(t.exchange, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); };
  t.files = async names => { const { body } = await t.call('GET', 'files'); return names.map(name => { const file = body.files.find(item => item.path === name); assert.ok(file, 'listed: ' + name); return { path: name, version: file.version }; }); };
  t.request = async (names, extra = {}) => ({ id: crypto.randomUUID(), sessionId: crypto.randomUUID(), confirmed: true, files: await t.files(names), ...extra });
  t.sync = async (names, extra) => { const request = await t.request(names, extra); const reply = await t.call('POST', 'tasks', request); assert.equal(reply.status, 202, reply.text); await t.service.tasks.idle(); return { request, task: (await t.call('GET', 'tasks/' + request.id)).body }; };
  t.login = () => t.call('PUT', 'credentials', LOGIN);
  t.remote = name => nas.files.get('/dav/workspace/' + accounts[0] + '/' + name)?.toString();
  await t.start(); cleanup.push(async () => { await t.stop().catch(() => {}); nas.close(); });
  return t;
}

/* ── happy path ── */
await test('确认后上传：清单含路径、大小、SHA-256、会话 ID、任务 ID；内容一致；不留临时文件', async () => {
  const t = await env(); await t.login(); await t.write('报告/结果 #1 100%.md', '你好'); await t.write('empty.txt', '');
  const { request, task } = await t.sync(['报告/结果 #1 100%.md', 'empty.txt']);
  assert.equal(task.state, 'completed', JSON.stringify(task)); assert.equal(t.remote('报告/结果 #1 100%.md'), '你好'); assert.equal(t.remote('empty.txt'), '');
  assert.equal(task.manifest.taskId, request.id); assert.equal(task.manifest.sessionId, request.sessionId);
  assert.deepEqual(task.manifest.files.find(file => file.path.startsWith('报告')), { path: '报告/结果 #1 100%.md', size: 6, sha256: crypto.createHash('sha256').update('你好').digest('hex') });
  assert.ok(![...t.nas.files.keys()].some(name => name.endsWith('.part')));
  assert.ok((await t.call('GET', 'files')).body.files.every(file => file.synced), 'listed as synced');
  await t.write('empty.txt', 'now changed'); assert.equal((await t.call('GET', 'files')).body.files.find(file => file.path === 'empty.txt').synced, false);
});
await test('未确认时不上传：保存凭据、测试连接、列文件都没有写请求；缺少 confirmed 被拒绝', async () => {
  const t = await env(); await t.write('a.txt', 'a'); await t.login(); await t.call('POST', 'test', {}); const request = await t.request(['a.txt']);
  for (const confirmed of [undefined, false, 'true', 1]) assert.equal((await t.call('POST', 'tasks', { ...request, confirmed })).body.code, 'not_confirmed');
  await t.service.tasks.idle();
  assert.deepEqual(t.nas.requests.filter(item => item.method !== 'PROPFIND'), []); assert.deepEqual((await t.call('GET', 'tasks')).body.tasks, []);
});

/* ── paths ── */
await test('路径穿越、绝对路径、隐藏文件、控制字符等全部拒绝，NAS 收不到请求', async () => {
  const t = await env(); await t.login(); await t.write('a.txt', 'a'); const [{ version }] = await t.files(['a.txt']);
  for (const bad of ['../a.txt', 'x/../../a', '/etc/passwd', './a.txt', 'a//b', '..', '', '.env', 'x/.git/config', 'a\\..\\b', 'a\0b', 'a\nb', 'C:/x', 'con', 'x/NUL.txt', 'dot.', ' lead', 'a\u202eb', 'x'.repeat(201), 'a/'.repeat(17) + 'a', 7, null]) {
    assert.throws(() => checkRelative(bad), error => error.status === 400, JSON.stringify(bad));
    assert.equal((await t.call('POST', 'tasks', { id: crypto.randomUUID(), sessionId: null, confirmed: true, files: [{ path: bad, version }] })).status, 400, JSON.stringify(bad));
  }
  assert.equal(t.nas.requests.length, 0);
});
await test('符号链接（文件、文件夹、指向密钥）和 FIFO 不能选、不能传；确认后换成链接也不行', async () => {
  const t = await env(); await t.login(); const secret = path.join(t.dir, 'outside'); await fs.mkdir(secret); await fs.writeFile(path.join(secret, 'key'), 'TOP');
  await fs.symlink(path.join(secret, 'key'), path.join(t.exchange, 'link.txt')); await fs.symlink(secret, path.join(t.exchange, 'linkdir')); execFileSync('mkfifo', [path.join(t.exchange, 'pipe')]);
  await t.write('sub/key', 'mine'); const listing = (await t.call('GET', 'files')).body;
  assert.deepEqual(listing.files.map(file => file.path), ['sub/key']); assert.deepEqual(listing.rejected.map(file => file.path).sort(), ['link.txt', 'linkdir', 'pipe']);
  const request = await t.request(['sub/key']);
  for (const bad of ['link.txt', 'linkdir/key', 'pipe']) assert.equal((await t.call('POST', 'tasks', { ...request, id: crypto.randomUUID(), files: [{ path: bad, version: request.files[0].version }] })).body.code, 'unsafe_file', bad);
  await fs.rm(path.join(t.exchange, 'sub'), { recursive: true }); await fs.symlink(secret, path.join(t.exchange, 'sub'));
  assert.equal((await t.call('POST', 'tasks', request)).body.code, 'unsafe_file'); assert.equal(t.nas.uploads().length, 0);
});
await test('路径核对的两种实现（Linux 用 /proc，macOS 开发环境重新解析路径）结果一致', async () => {
  const dir = path.join(base, 'portable'); await fs.mkdir(path.join(dir, 'in', 'sub'), { recursive: true }); await fs.mkdir(path.join(dir, 'out')); await fs.writeFile(path.join(dir, 'out', 'key'), 'TOP');
  await fs.writeFile(path.join(dir, 'in', 'sub', 'ok.txt'), 'ok'); await fs.symlink(path.join(dir, 'out'), path.join(dir, 'in', 'linkdir')); await fs.symlink(path.join(dir, 'out', 'key'), path.join(dir, 'in', 'link')); await fs.symlink('sub', path.join(dir, 'in', 'inner'));
  for (const platform of [process.platform, 'darwin']) {
    const exchange = createExchange({ directory: path.join(dir, 'in'), limits: { fileBytes: 1000 }, platform }); const listing = await exchange.list();
    assert.deepEqual(listing.files.map(file => file.path), ['sub/ok.txt'], platform); assert.deepEqual(listing.rejected.map(file => file.path).sort(), ['inner', 'link', 'linkdir'], platform);
    for (const bad of ['linkdir/key', 'link', 'inner/ok.txt']) await assert.rejects(exchange.inspect(bad), error => error.code === 'unsafe_file', platform + ' ' + bad);
  }
});
await test('超限：单文件、总量、文件数', async () => {
  const t = await env({ limits: { fileBytes: 100, taskBytes: 150, taskFiles: 2 } }); await t.login();
  await t.write('big', 'x'.repeat(101)); for (const name of ['a', 'b', 'c']) await t.write(name, 'x'.repeat(80));
  assert.match((await t.call('GET', 'files')).body.rejected[0].reason, /上限/);
  assert.equal((await t.call('POST', 'tasks', await t.request(['a', 'b']))).status, 413); assert.equal((await t.call('POST', 'tasks', await t.request(['a', 'b', 'c']))).body.code, 'too_many_files');
  assert.equal(t.nas.requests.length, 0);
});
await test('查看之后文件被修改（即使大小和 mtime 相同）：拒绝，不上传用户没看过的内容', async () => {
  const t = await env(); await t.login(); await t.write('a.txt', 'good'); const request = await t.request(['a.txt']); const file = path.join(t.exchange, 'a.txt');
  const { atime, mtime } = await fs.stat(file); await new Promise(resolve => setTimeout(resolve, 15)); await fs.writeFile(file, 'evil'); await fs.utimes(file, atime, mtime);
  assert.equal((await t.call('POST', 'tasks', request)).body.code, 'changed');
  // Changed between the hash and the upload: the task reports it, and retrying never sends the new content.
  const again = await t.request(['a.txt']); let once = true;
  t.nas.faults.push(async (req, _state, name) => { if (once && req.method === 'PROPFIND' && name.endsWith('a.txt')) { once = false; await fs.writeFile(file, 'EVIL'); } });
  await t.call('POST', 'tasks', again); await t.service.tasks.idle();
  await t.call('POST', `tasks/${again.id}/retry`, {}); await t.service.tasks.idle();
  const task = (await t.call('GET', 'tasks/' + again.id)).body; assert.equal(task.state, 'failed'); assert.match(task.files[0].error, /被修改/); assert.equal(t.remote('a.txt'), undefined);
});

/* ── account boundary ── */
await test('账号越权：账号只由 socket 决定，请求头冒充无效；看不到、不能重试别人的任务；各写各的目录；不能提交远端路径', async () => {
  const t = await env({ accounts: ['owner', 'friend'] }); await t.login(); await t.write('a.txt', 'a'); const { request } = await t.sync(['a.txt']);
  const friend = { account: 'friend' }; const posing = { account: 'friend', headers: { 'x-workspace-account': 'owner' } };
  assert.equal((await t.call('GET', 'status', undefined, posing)).body.account, 'friend'); assert.equal((await t.call('GET', 'tasks/' + request.id, undefined, posing)).status, 404);
  assert.equal((await t.call('GET', 'tasks/' + request.id, undefined, friend)).status, 404); assert.equal((await t.call('POST', `tasks/${request.id}/retry`, {}, friend)).status, 404);
  assert.deepEqual((await t.call('GET', 'files', undefined, friend)).body.files, []); assert.equal((await t.call('GET', 'status', undefined, friend)).body.credentials.configured, false);
  assert.ok([...t.nas.files.keys()].every(name => name.startsWith('/dav/workspace/owner/')));
  // Both sync a file of the same name: separate folders, credentials and history.
  await t.call('PUT', 'credentials', LOGIN, friend); await fs.writeFile(path.join(t.dir, 'exchange-friend', 'a.txt'), 'of friend');
  const [mine] = (await t.call('GET', 'files', undefined, friend)).body.files; const id = crypto.randomUUID();
  assert.equal((await t.call('POST', 'tasks', { id, sessionId: null, confirmed: true, files: [{ path: 'a.txt', version: mine.version }] }, friend)).status, 202); await t.service.tasks.idle();
  assert.equal(t.nas.files.get('/dav/workspace/friend/a.txt').toString(), 'of friend'); assert.equal(t.remote('a.txt'), 'a'); assert.equal((await t.call('GET', 'tasks/' + id)).status, 404);
  await t.call('DELETE', 'credentials', undefined, friend); assert.equal((await t.call('GET', 'status')).body.credentials.configured, true, 'the other account keeps its credentials');
  const next = await t.request(['a.txt']);
  for (const extra of [{ remotePath: '/other' }, { account: 'friend' }, { url: 'https://evil.test' }]) assert.equal((await t.call('POST', 'tasks', { ...next, ...extra })).status, 400);
  assert.equal((await t.call('POST', 'tasks', { ...next, files: [{ ...next.files[0], target: '../friend/x' }] })).status, 400);
  assert.equal((await t.call('PUT', 'credentials', { ...LOGIN, url: 'https://evil.test' })).status, 400);
});
await test('跨站请求（Origin 不符或缺少请求头）被拒绝', async () => {
  const t = await env();
  for (const headers of [{ origin: 'https://evil.test' }, { origin: 'null' }, { 'x-workspace-request': '0' }]) assert.equal((await t.call('PUT', 'credentials', LOGIN, { headers })).status, 403);
  assert.equal((await t.service.credentials.status('owner')).configured, false);
});

/* ── credentials ── */
await test('凭据：AES-256-GCM 加密落盘，不回显、不进日志；换密钥、换账号、换 NAS 地址都解不开；拒绝 admin', async () => {
  const t = await env({ accounts: ['owner', 'friend'] }); const replies = [await t.login()]; await t.write('a.txt', 'a');
  replies.push(await t.call('GET', 'status'), await t.call('POST', 'test', {})); const { request } = await t.sync(['a.txt']); replies.push(await t.call('GET', 'tasks/' + request.id));
  t.nas.password = 'rotated'; const refused = await t.call('POST', 'test', {}); replies.push(refused); assert.equal(refused.status, 502); assert.equal(refused.body.code, 'auth');
  replies.push(await t.call('PUT', 'credentials', { username: USER, password: PASSWORD + '\n' }));
  let disk = ''; for (const entry of await fs.readdir(t.stateDir, { recursive: true, withFileTypes: true })) if (entry.isFile()) { const file = path.join(entry.parentPath, entry.name); disk += await fs.readFile(file, 'utf8'); assert.equal((await fs.stat(file)).mode & 0o077, 0, entry.name); }
  for (const secret of [PASSWORD, USER, Buffer.from(PASSWORD).toString('base64'), Buffer.from(`${USER}:${PASSWORD}`).toString('base64'), t.key.toString('hex'), t.key.toString('base64')]) {
    for (const [where, text] of [['reply', replies.map(item => item.text).join()], ['log', t.logs.join('\n')], ['disk', disk]]) assert.ok(!text.includes(secret), `${where} contains a secret`);
  }
  const file = path.join(t.stateDir, 'credentials.json'); const original = await fs.readFile(file, 'utf8'); const record = JSON.parse(original).accounts.owner;
  await fs.writeFile(file, JSON.stringify({ version: 1, accounts: { friend: record } })); assert.equal((await t.service.credentials.status('friend')).configured, false, 'moved to another account');
  await fs.writeFile(file, original); await t.stop(); const key = t.key; t.key = crypto.randomBytes(32); await t.start(); assert.equal((await t.service.credentials.status('owner')).configured, false, 'another key');
  await t.stop(); t.key = key; await t.start({ endpoint: { origin: 'https://evil.test', host: 'evil.test', hostname: 'evil.test', port: t.nas.port, addresses: ['127.0.0.1'], base: [], ca: tls.cert } });
  const before = t.nas.requests.length; assert.equal((await t.call('POST', 'test', {})).body.code, 'credentials_unusable'); assert.equal(t.nas.requests.length, before, 'nothing sent to the other origin');
  assert.equal((await t.call('PUT', 'credentials', { username: 'Admin', password: 'x' })).body.code, 'admin_refused');
  assert.throws(() => parseKey('short'));
});

/* ── endpoint ── */
await test('NAS 地址：只接受 HTTPS、无凭据/查询；拒绝回环、链路本地等地址；证书必须匹配', async () => {
  for (const bad of ['http://nas.test/dav', 'https://u:p@nas.test/dav', 'https://nas.test/dav?x=1', 'https://nas.test/#x', 'file:///etc', 'nas.test', 'https://[::1]/', 'https://nas.test/%2e%2e%2fx']) assert.throws(() => parseEndpoint(bad), undefined, bad);
  for (const bad of ['127.0.0.1', '0.0.0.0', '169.254.169.254', '224.0.0.1', '255.255.255.255', '::1', 'nas.test', '']) assert.throws(() => checkAddress(bad), undefined, bad);
  const good = { NAS_WEBDAV_URL: 'https://nas.test:5245/dav', NAS_IPS: '192.168.1.5', NAS_ACCOUNT_1: 'owner', NAS_REMOTE_DIR_1: '/workspace/owner' };
  assert.deepEqual(loadConfig(good).endpoint, { origin: 'https://nas.test:5245', host: 'nas.test:5245', hostname: 'nas.test', port: 5245, base: ['dav'], addresses: ['192.168.1.5'], ca: undefined });
  for (const bad of ['', '/', '/../x', '/a/../b']) assert.throws(() => loadConfig({ ...good, NAS_REMOTE_DIR_1: bad }), undefined, bad);
  for (const bad of ['', '192.168.1.5,', '192.168.1.5,127.0.0.1', '192.168.1.5;10.0.0.1', Array.from({ length: 9 }, (_, index) => '10.0.0.' + (index + 1)).join()]) assert.throws(() => loadConfig({ ...good, NAS_IPS: bad }), undefined, bad);
  const two = { ...good, NAS_IPS: '192.168.1.5, 192.168.1.6', NAS_ACCOUNT_2: 'friend', NAS_REMOTE_DIR_2: '/workspace/friend' }; const three = { ...two, NAS_ACCOUNT_3: 'friend2', NAS_REMOTE_DIR_3: '/workspace/friend2' }; const loaded = loadConfig(three);
  assert.deepEqual(loaded.endpoint.addresses, ['192.168.1.5', '192.168.1.6']);
  assert.deepEqual([...loaded.accounts], [['owner', { remoteDir: ['workspace', 'owner'], exchangeDir: '/exchange/1', socketPath: '/run/nas-sync/1/http.sock' }], ['friend', { remoteDir: ['workspace', 'friend'], exchangeDir: '/exchange/2', socketPath: '/run/nas-sync/2/http.sock' }], ['friend2', { remoteDir: ['workspace', 'friend2'], exchangeDir: '/exchange/3', socketPath: '/run/nas-sync/3/http.sock' }]]);
  for (const bad of ['/workspace/owner', '/workspace/OWNER', '/workspace', '/workspace/friend/sub', '/']) assert.throws(() => loadConfig({ ...three, NAS_REMOTE_DIR_3: bad }), undefined, bad);
  for (const bad of ['', 'owner', ' x']) assert.throws(() => loadConfig({ ...three, NAS_ACCOUNT_3: bad }), undefined, bad);
  const wrongName = await env({ hostname: 'other.test' }); await wrongName.login(); assert.equal((await wrongName.call('POST', 'test', {})).body.code, 'tls');
  const unknownCa = await env({ ca: null }); await unknownCa.login(); assert.equal((await unknownCa.call('POST', 'test', {})).body.code, 'tls');
  assert.equal(wrongName.nas.requests.length + unknownCa.nas.requests.length, 0, 'no request (and no password) before the certificate is accepted');
});
await test('多个固定地址：一个不通时换下一个；413 和 Cloudflare 拦截有明确说明，不重复上传', async () => {
  if (process.platform === 'linux') { const t = await env({ addresses: ['127.0.0.2', '127.0.0.1'] }); await t.login(); assert.equal((await t.call('POST', 'test', {})).body.ok, true); }   // macOS has no 127.0.0.2
  const t = await env(); await t.login(); await t.write('a.txt', 'a'); t.nas.faults = [req => (req.method === 'PUT' ? 413 : undefined)];
  assert.match((await t.sync(['a.txt'])).task.files[0].error, /100 MB/); assert.equal(t.nas.uploads().length, 1);
  t.nas.faults = [() => ({ status: 403, headers: { 'cf-mitigated': 'challenge' } })]; assert.equal((await t.call('POST', 'test', {})).body.code, 'challenge');
});
await test('重定向一律不跟随：另一台主机收不到任何请求，更收不到凭据', async () => {
  const t = await env(); await t.login(); await t.write('a.txt', 'a'); const other = await startWebDav(tls); cleanup.push(() => other.close());
  t.nas.faults.push(() => ({ status: 302, headers: { Location: `https://nas.test:${other.port}/dav/` } }));
  assert.equal((await t.call('POST', 'test', {})).body.code, 'redirect'); const { task } = await t.sync(['a.txt']); assert.equal(task.state, 'failed'); assert.match(task.files[0].error, /重定向/);
  assert.equal(other.requests.length, 0);
});

/* ── conflicts, idempotency, retry ── */
await test('冲突：同名不同内容（含大小相同）不覆盖；同内容视为已同步；处理后可重试', async () => {
  const t = await env(); await t.login(); for (const name of ['same', 'size', 'content', 'new']) await t.write(name, 'local');
  t.nas.folders.add('/dav/workspace'); t.nas.folders.add('/dav/workspace/owner');
  const put = (name, text) => t.nas.files.set('/dav/workspace/owner/' + name, Buffer.from(text)); put('same', 'local'); put('size', 'remote longer'); put('content', 'REMOT');
  const { request, task } = await t.sync(['same', 'size', 'content', 'new']);
  assert.equal(task.state, 'partial'); assert.deepEqual(Object.fromEntries(task.files.map(file => [file.path, file.state])), { content: 'conflict', new: 'synced', same: 'synced', size: 'conflict' });
  assert.equal(t.remote('size'), 'remote longer'); assert.equal(t.remote('content'), 'REMOT'); assert.equal(t.nas.uploads().length, 1);
  t.nas.files.delete('/dav/workspace/owner/size'); t.nas.files.delete('/dav/workspace/owner/content');
  await t.call('POST', `tasks/${request.id}/retry`, {}); await t.service.tasks.idle(); assert.equal((await t.call('GET', 'tasks/' + request.id)).body.state, 'completed'); assert.equal(t.nas.uploads().length, 3);
});
await test('上传期间 NAS 上出现同名文件：仍然不覆盖，临时文件被清理', async () => {
  const t = await env(); await t.login(); await t.write('a.txt', 'local');
  for (const [when, code] of [['PUT', 'before MOVE'], ['MOVE', 'at MOVE']]) {
    t.nas.files.clear(); t.nas.faults = [(req, state) => { if (req.method === when) state.files.set('/dav/workspace/owner/a.txt', Buffer.from('theirs')); }];
    const { task } = await t.sync(['a.txt']); assert.equal(task.files[0].state, 'conflict', code); assert.deepEqual([...t.nas.files].map(([name, data]) => [name, data.toString()]), [['/dav/workspace/owner/a.txt', 'theirs']], code);
  }
});
await test('幂等：同一任务 ID 并发或重复提交只上传一次；同 ID 换文件被拒绝', async () => {
  const t = await env(); await t.login(); await t.write('a.txt', 'a'); await t.write('b.txt', 'b'); const request = await t.request(['a.txt']);
  const replies = await Promise.all(Array.from({ length: 5 }, () => t.call('POST', 'tasks', request))); assert.deepEqual(replies.map(item => item.status).sort(), [200, 200, 200, 200, 202]);
  await t.service.tasks.idle(); assert.equal((await t.call('POST', 'tasks', request)).status, 200); await t.service.tasks.idle();
  assert.equal(t.nas.uploads().length, 1); assert.equal((await t.call('GET', 'tasks')).body.tasks.length, 1);
  assert.equal((await t.call('POST', 'tasks', { ...request, files: await t.files(['b.txt']) })).body.code, 'task_id_used');
  await t.stop(); await t.start(); assert.equal((await t.call('POST', 'tasks', request)).status, 200, 'also after a restart'); await t.service.tasks.idle(); assert.equal(t.nas.uploads().length, 1);
});
await test('临时故障自动重试；持续故障记为失败并可手动重试；MOVE 成功但回应丢失不会重复或误报冲突', async () => {
  const t = await env(); await t.login(); await t.write('a.txt', 'a'); let failures = 2;
  t.nas.faults = [req => (req.method === 'PUT' && failures-- > 0 ? 503 : undefined)]; assert.equal((await t.sync(['a.txt'])).task.state, 'completed');
  await t.write('b.txt', 'b'); let down = true; t.nas.faults = [req => (down && req.method === 'PUT' ? 'cut' : undefined)];
  const { request, task } = await t.sync(['b.txt']); assert.equal(task.state, 'failed'); assert.match(task.files[0].error, /连接/); assert.equal(t.remote('b.txt'), undefined);
  down = false; await Promise.all([1, 2].map(() => t.call('POST', `tasks/${request.id}/retry`, {}))); await t.service.tasks.idle(); assert.equal((await t.call('GET', 'tasks/' + request.id)).body.state, 'completed'); assert.equal(t.remote('b.txt'), 'b');
  await t.write('c.txt', 'c'); let lost = true;
  t.nas.faults = [(req, state, name) => { if (lost && req.method === 'MOVE') { lost = false; state.files.set('/dav/workspace/owner/c.txt', state.files.get(name)); state.files.delete(name); return 'cut'; } }];
  assert.equal((await t.sync(['c.txt'])).task.state, 'completed'); assert.equal(t.remote('c.txt'), 'c');
  t.nas.faults = [req => (req.method === 'PUT' ? 403 : undefined)]; await t.write('d.txt', 'd'); const before = t.nas.uploads().length; assert.match((await t.sync(['d.txt'])).task.files[0].error, /权限/); assert.equal(t.nas.uploads().length, before + 1, 'a permission error is not repeated');
});
await test('服务中断：任务变为“已中断”，重启后不自动继续，用户重试后完成；状态文件始终完整', async () => {
  const t = await env(); await t.login(); await t.write('a.txt', 'a'); await t.write('b.txt', 'b'); let hold = true; let reached;
  const atUpload = new Promise(resolve => { reached = resolve; }); t.nas.faults = [req => (hold && req.method === 'PUT' && req.url.includes('-1.part') ? (reached(), new Promise(() => {})) : undefined)];
  const request = await t.request(['a.txt', 'b.txt']); await t.call('POST', 'tasks', request); await atUpload; await t.stop(); hold = false;
  const file = path.join(t.stateDir, 'tasks', request.id + '.json'); const saved = JSON.parse(await fs.readFile(file, 'utf8')); assert.equal(saved.state, 'interrupted');
  // A crash (no chance to save) leaves "uploading" on disk.
  await fs.writeFile(file, JSON.stringify({ ...saved, state: 'uploading' })); const before = t.nas.requests.length; await t.start(); await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await t.call('GET', 'tasks/' + request.id)).body.state, 'interrupted'); assert.equal(t.nas.requests.length, before, 'nothing sent by itself after a restart');
  await t.call('POST', `tasks/${request.id}/retry`, {}); await t.service.tasks.idle(); const task = (await t.call('GET', 'tasks/' + request.id)).body; assert.equal(task.state, 'completed'); assert.equal(task.totals.synced, 2); assert.equal(t.remote('b.txt'), 'b');
});

/* ── marks ── */
await test('待同步标记：只在一轮正常完成或被用户停止、且有新文件时出现；崩溃、进程退出、服务关闭都不算', async () => {
  const root = path.join(base, 'marks'); const stateDir = path.join(root, 'state'); await fs.mkdir(path.join(root, 'exchange'), { recursive: true }); await fs.mkdir(stateDir);
  await fs.writeFile(path.join(root, 'exchange', 'old.txt'), 'old'); await new Promise(resolve => setTimeout(resolve, 1100));
  const marks = await createExchangeMarks({ root, stateDir, describe: id => '对话 ' + id });
  const turn = async (id, end, file) => { marks.observe(id, { activity: 'generating', process: 'running' }); if (file) await fs.writeFile(path.join(root, 'exchange', file), 'x'); marks.observe(id, { activity: 'idle', process: 'running', lastTurn: 'completed', ...end }); await marks.dismiss('none'); };
  await turn('crash', { process: 'none', lastTurn: 'error' }, 'a.txt'); await turn('exit', { process: 'none', lastTurn: 'stopped' }, 'b.txt'); await turn('stopping', { process: 'stopping', lastTurn: 'stopped' }, 'c.txt'); await turn('error', { lastTurn: 'error' }, 'd.txt');
  marks.observe('idle', { activity: 'idle', process: 'running', lastTurn: 'completed' }); await marks.dismiss('none'); assert.deepEqual(marks.list().marks, []);
  await new Promise(resolve => setTimeout(resolve, 1100)); await turn('nothing', {}); await turn('crash', {}); assert.deepEqual(marks.list().marks, [], 'no new files → no mark, also not for the files of an earlier crash');
  await turn('done', {}, 'e.txt'); await turn('user-stop', { lastTurn: 'stopped' }, 'f.txt');
  assert.deepEqual(marks.list().marks.map(mark => [mark.sessionId, mark.outcome]), [['user-stop', 'stopped'], ['done', 'completed']]); assert.ok(marks.list().marks[1].files.includes('e.txt') && !marks.list().marks[1].files.includes('old.txt'));
  assert.equal((await createExchangeMarks({ root, stateDir })).list().marks.length, 2, 'kept across a restart'); await marks.dismiss('done'); assert.equal(marks.list().marks.length, 1);
  marks.close(); marks.observe('late', { activity: 'generating' }); marks.observe('late', { activity: 'idle', process: 'running', lastTurn: 'completed' }); assert.equal(marks.list().marks.length, 1);
});

for (const run of cleanup) await run();
await fs.rm(base, { recursive: true, force: true });
const failed = results.filter(item => !item.pass).length;
if (out) { await fs.mkdir(path.dirname(out), { recursive: true }); await fs.writeFile(out, JSON.stringify(results, null, 2)); }
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
