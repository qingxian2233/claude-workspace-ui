// The way back: files picked in the account's NAS folder are copied to the inbox of its workspace (nas-sync/inbox.mjs).
// Real files in a temporary directory; no network. Usage: node tests/nas-inbox.mjs [results.json]
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import nodeFs, { promises as fs } from 'node:fs';
import { createNasSync } from '../nas-sync/service.mjs';
import { MARKER } from '../nas-sync/folder-store.mjs';
import { createFileOps } from '../backend/file-ops.mjs';

const out = process.argv[2]; const results = []; const cleanup = [];
const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cw-inbox-')));
async function test(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ test: name, pass: true, ms: Date.now() - started }); console.log('PASS ', name); }
  catch (error) { results.push({ test: name, pass: false, error: String(error.stack).split('\n').slice(0, 4).join(' | ') }); console.log('FAIL ', name, '\n    ', String(error.stack).split('\n').slice(0, 5).join('\n     ')); }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tree = async (folder, prefix = '') => { const found = {}; for (const entry of await fs.readdir(folder, { withFileTypes: true })) { const name = prefix + entry.name; if (entry.isDirectory()) Object.assign(found, await tree(path.join(folder, entry.name), name + '/')); else if (entry.name !== MARKER) found[name] = entry.isFile() ? await fs.readFile(path.join(folder, entry.name), 'utf8') : 'link'; } return found; };
let counter = 0;
async function env({ limits = {}, settle = 0, without = [] } = {}) {
  const dir = path.join(base, 't' + ++counter); const accounts = new Map();
  for (const account of ['owner', 'friend']) {
    const item = { folder: path.join(dir, 'public', account), label: '/mnt/' + account, exchangeDir: path.join(dir, 'exchange-' + account), ...(without.includes(account) ? {} : { inboxDir: path.join(dir, 'inbox-' + account) }) };
    for (const folder of [item.folder, item.exchangeDir, item.inboxDir]) if (folder) await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(item.folder, MARKER), crypto.randomUUID() + '\n'); accounts.set(account, item);
  }
  const t = { dir, accounts, logs: [], nas: accounts.get('owner').folder, inbox: accounts.get('owner').inboxDir, stateDir: path.join(dir, 'state') };
  t.start = async () => {
    t.service = await createNasSync({ mode: 'folder', accounts, stateDir: t.stateDir, settle, limits: { fileBytes: 32 * 1024 ** 2, taskBytes: 64 * 1024 ** 2, taskFiles: 20, ...limits }, retryDelays: [5, 5], log: line => t.logs.push(line) });
    t.sockets = new Map();
    for (const [account, server] of t.service.servers) { const socket = path.join(dir, `s${Math.random().toString(36).slice(2, 7)}.sock`); await new Promise(resolve => server.listen(socket, resolve)); t.sockets.set(account, socket); }
  };
  t.call = (method, url, body, account = 'owner', headers = {}) => new Promise((resolve, reject) => {
    const request = http.request({ socketPath: t.sockets.get(account), method, path: '/api/nas/' + url, headers: { host: 'h', origin: 'http://h', 'x-workspace-request': '1', ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, response => { let text = ''; response.on('data', chunk => { text += chunk; }); response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) })); });
    request.on('error', reject); request.end(body && JSON.stringify(body));
  });
  t.put = async (name, content, account = 'owner') => { const file = path.join(accounts.get(account).folder, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); };
  t.listing = async (account = 'owner') => { const reply = await t.call('GET', 'inbox/files', undefined, account); assert.equal(reply.status, 200, JSON.stringify(reply.body)); return reply.body; };
  t.list = async account => Object.fromEntries((await t.listing(account)).files.map(file => [file.path, file]));
  t.request = async (names, { update = true, account = 'owner' } = {}) => { const files = await t.list(account); return { id: crypto.randomUUID(), sessionId: null, confirmed: true, files: names.map(name => ({ path: name, version: files[name].version, ...(update && files[name].update ? { update: true } : {}) })) }; };
  t.fetch = async (names, options = {}) => { const request = await t.request(names, options); const reply = await t.call('POST', 'inbox/tasks', request, options.account); assert.equal(reply.status, 202, JSON.stringify(reply.body)); await t.service.inbox.tasks.idle(); return (await t.call('GET', 'inbox/tasks/' + request.id, undefined, options.account)).body; };
  t.copies = async () => (await t.listing()).inbox.items.map(({ path: name, version }) => ({ path: name, version }));
  await t.start(); cleanup.push(() => t.service.stop());
  return t;
}

await test('确认后才复制：中文名、子文件夹、空文件；Claude 能读（644/755）；NAS 原件不变；两个账号互不相干', async () => {
  const t = await env(); await t.put('课程/讲义 #1.md', '你好'); await t.put('empty', ''); await t.put('theirs', 'friend', 'friend');
  const before = await fs.stat(path.join(t.nas, '课程/讲义 #1.md'), { bigint: true });
  const request = await t.request(['课程/讲义 #1.md', 'empty']); assert.equal((await t.call('POST', 'inbox/tasks', { ...request, confirmed: false })).status, 400); await t.service.inbox.tasks.idle(); assert.deepEqual(await tree(t.inbox), {});
  const task = await t.fetch(['课程/讲义 #1.md', 'empty']); assert.equal(task.state, 'completed', JSON.stringify(task)); assert.deepEqual(await tree(t.inbox), { '课程/讲义 #1.md': '你好', empty: '' });
  assert.equal((await fs.stat(path.join(t.inbox, '课程'))).mode & 0o777, 0o755); assert.equal((await fs.stat(path.join(t.inbox, '课程/讲义 #1.md'))).mode & 0o777, 0o644);
  const after = await fs.stat(path.join(t.nas, '课程/讲义 #1.md'), { bigint: true }); assert.deepEqual([after.ino, after.mtimeNs, after.ctimeNs, after.nlink], [before.ino, before.mtimeNs, before.ctimeNs, 1n]); assert.notEqual((await fs.stat(path.join(t.inbox, '课程/讲义 #1.md'))).ino, Number(before.ino), 'a copy, not a second name of the original');
  const files = await t.list(); assert.equal(files.empty.synced, true); assert.equal(files.theirs, undefined); assert.deepEqual(Object.keys(await t.list('friend')), ['theirs']); assert.deepEqual(await tree(t.accounts.get('friend').inboxDir), {});
  assert.equal((await t.call('GET', 'inbox/tasks/' + task.id, undefined, 'friend')).status, 404); assert.equal((await t.call('GET', 'tasks/' + task.id)).status, 404, 'the two directions have separate tasks'); assert.deepEqual((await t.call('GET', 'tasks')).body.tasks, []);
  const status = (await t.call('GET', 'status')).body.inbox; assert.equal(status.directory, '/workspace/inbox'); assert.equal(status.problem, null); assert.ok(status.freeBytes > 0);
});
await test('NAS 上有新版：列表提示，确认后替换旧副本，不留多余的旧版；没有确认“更新”就不替换', async () => {
  const t = await env(); await t.put('a/讲义.md', 'v1'); await t.fetch(['a/讲义.md']); await t.put('a/讲义.md', 'version 2'); assert.equal((await t.list())['a/讲义.md'].update, true);
  assert.equal((await t.fetch(['a/讲义.md'], { update: false })).files[0].state, 'conflict'); assert.deepEqual(await tree(t.inbox), { 'a/讲义.md': 'v1' });
  assert.equal((await t.fetch(['a/讲义.md'])).state, 'completed'); assert.deepEqual(await tree(t.inbox), { 'a/讲义.md': 'version 2' });
  await t.service.stop(); await t.start(); assert.equal((await t.list())['a/讲义.md'].synced, true, 'known after a restart');
});
await test('链接、路径穿越、隐藏文件、同步服务自己的文件：列不出来，指名要也拿不到', async () => {
  const t = await env(); await t.put('ok', 'ok'); const secret = path.join(t.dir, 'secret'); await fs.writeFile(secret, 'secret'); await t.put('x', 'friend file', 'friend');
  await fs.symlink(secret, path.join(t.nas, 'link')); await fs.symlink(t.accounts.get('friend').folder, path.join(t.nas, 'dir')); await t.put('.history/old', 'old'); await t.put('.hidden', 'h');
  const listing = await t.listing(); assert.deepEqual(listing.files.map(file => file.path), ['ok']); assert.deepEqual(listing.rejected.map(file => file.path), ['dir', 'link'], 'hidden files are not even mentioned'); assert.ok(!JSON.stringify(listing.files).includes('dir/x')); const [{ version }] = listing.files;
  for (const name of ['link', 'dir/x', '../friend/x', '/etc/passwd', '.history/old', MARKER, 'a\\b']) { const reply = await t.call('POST', 'inbox/tasks', { id: crypto.randomUUID(), sessionId: null, confirmed: true, files: [{ path: name, version }] }); assert.ok([400, 403, 404].includes(reply.status), name + reply.status); }
  for (const extra of [{ target: '/x' }, { account: 'friend' }, { remoteDir: 'x' }]) assert.equal((await t.call('POST', 'inbox/tasks', { ...await t.request(['ok']), ...extra })).status, 400);
  assert.deepEqual(await tree(t.inbox), {});
});
await test('没传完的文件：刚变化过的先不让选，静止后才行；确认之后又被改，这个文件不取，也不留半个', async () => {
  const t = await env({ settle: 600 }); await t.put('big.zip', 'part'); let listing = await t.listing(); assert.deepEqual(listing.files, []); assert.equal(listing.rejected[0].settling, true); assert.match(listing.rejected[0].reason, /可能没有传完/);
  await sleep(400); await fs.appendFile(path.join(t.nas, 'big.zip'), ' two'); await sleep(400); assert.equal((await t.listing()).files.length, 0, 'every write starts the wait again'); await sleep(300);
  const request = await t.request(['big.zip']); await fs.appendFile(path.join(t.nas, 'big.zip'), ' three'); assert.equal((await t.call('POST', 'inbox/tasks', request)).status, 409); await sleep(700);
  assert.equal((await t.call('POST', 'inbox/tasks', request)).body.code, 'changed'); assert.deepEqual(await tree(t.inbox), {}); assert.equal((await t.fetch(['big.zip'])).state, 'completed'); assert.equal((await tree(t.inbox))['big.zip'], 'part two three');
});
await test('移除：只删工作区里的副本和空文件夹，NAS 原件不动；版本不对、路径不对、别人的都不删；正在取时不能移除', async () => {
  const t = await env(); for (const name of ['a/b/1', 'a/2', '3']) await t.put(name, name); await t.fetch(['a/b/1', 'a/2', '3']); const nas = await tree(t.nas); const copies = await t.copies(); const of = name => copies.find(item => item.path === name);
  assert.deepEqual((await t.call('POST', 'inbox/remove', { files: [of('a/b/1')] })).body, { removed: ['a/b/1'], failed: [] }); assert.deepEqual(await tree(t.inbox), { 'a/2': 'a/2', 3: '3' }); assert.deepEqual(await fs.readdir(path.join(t.inbox, 'a')), ['2']);
  const wrong = (await t.call('POST', 'inbox/remove', { files: [{ path: '3', version: of('a/2').version }, of('a/b/1')] })).body; assert.deepEqual(wrong.removed, []); assert.equal(wrong.failed.length, 1);
  for (const files of [[], 'x', [{ path: '../state', version: 'x' }], [{ path: '3' }], [{ path: '3', version: 'x', force: true }]]) assert.equal((await t.call('POST', 'inbox/remove', { files })).status, 400, JSON.stringify(files));
  assert.equal((await t.call('POST', 'inbox/remove', { files: [of('3')], all: true })).status, 400); assert.deepEqual((await t.call('POST', 'inbox/remove', { files: [of('3')] }, 'friend')).body.removed, []);
  assert.equal((await t.call('POST', 'inbox/remove', { files: [of('3')] }, 'owner', { origin: 'http://evil' })).status, 403); assert.deepEqual(await tree(t.inbox), { 'a/2': 'a/2', 3: '3' });
  await t.put('big', 'x'.repeat(30 * 1024 ** 2)); await t.call('POST', 'inbox/tasks', await t.request(['big'])); assert.equal((await t.call('POST', 'inbox/remove', { files: [of('3')] })).body.code, 'busy'); await t.service.inbox.tasks.idle();
  await t.call('POST', 'inbox/remove', { files: await t.copies() }); assert.deepEqual(await fs.readdir(t.inbox), []); await fs.rm(path.join(t.nas, 'big')); assert.deepEqual(await tree(t.nas), nas); assert.equal((await t.list())['3'].synced, false, 'can be fetched again'); assert.equal((await t.fetch(['3'])).state, 'completed');
});
await test('幂等：重复提交只建一个任务；中断后不会自己继续，点重试才接着取；清掉残留的临时文件', async () => {
  const t = await env(); await t.put('a', 'a'); const request = await t.request(['a']); const replies = await Promise.all([1, 2, 3].map(() => t.call('POST', 'inbox/tasks', request))); assert.deepEqual(replies.map(item => item.status).sort(), [200, 200, 202]); await t.service.inbox.tasks.idle(); assert.equal((await t.call('GET', 'inbox/tasks')).body.tasks.length, 1);
  await t.service.stop(); const file = path.join(t.stateDir, 'inbox/tasks', request.id + '.json'); const saved = JSON.parse(await fs.readFile(file, 'utf8')); saved.state = 'uploading'; saved.files[0].state = 'uploading'; await fs.writeFile(file, JSON.stringify(saved)); await fs.rm(path.join(t.inbox, 'a')); await fs.mkdir(path.join(t.inbox, '.cw-tmp')); await fs.writeFile(path.join(t.inbox, '.cw-tmp/half'), 'x');
  await t.start(); await sleep(50); assert.equal((await t.call('GET', 'inbox/tasks/' + request.id)).body.state, 'interrupted'); assert.deepEqual(await tree(t.inbox), {}); assert.equal((await t.call('POST', `inbox/tasks/${request.id}/retry`, {})).status, 202); await t.service.inbox.tasks.idle(); assert.deepEqual(await tree(t.inbox), { a: 'a' });
});
await test('两个方向可以同时用：从工作区同步过去的文件有标注；取资料不影响同步记录', async () => {
  const t = await env(); await fs.writeFile(path.join(t.accounts.get('owner').exchangeDir, 'result.md'), 'result'); const { body } = await t.call('GET', 'files'); const request = { id: crypto.randomUUID(), sessionId: null, confirmed: true, files: [{ path: 'result.md', version: body.files[0].version }] }; await t.call('POST', 'tasks', request); await t.service.tasks.idle();
  await t.put('mine.pdf', 'pdf'); const files = await t.list(); assert.equal(files['result.md'].fromSync, true); assert.equal(files['mine.pdf'].fromSync, false); await t.fetch(['mine.pdf', 'result.md']); assert.deepEqual(await tree(t.inbox), { 'mine.pdf': 'pdf', 'result.md': 'result' }); assert.equal((await t.call('GET', 'files')).body.files[0].synced, true); assert.equal(Object.keys(await tree(t.nas)).length, 2);
});
await test('出错时说清楚：硬盘没挂上不会显示成空文件夹；超过大小上限；没有权限读；没启用时整个功能关闭', async () => {
  const t = await env({ limits: { fileBytes: 10 } }); await t.put('large', 'x'.repeat(11)); await t.put('private', 'x'); await fs.chmod(path.join(t.nas, 'private'), 0); const { rejected } = await t.listing();
  assert.match(rejected.find(item => item.path === 'large').reason, /上限/); if (process.getuid() !== 0) assert.match(rejected.find(item => item.path === 'private').reason, /没有权限/);
  await fs.rm(path.join(t.nas, MARKER)); const gone = await t.call('GET', 'inbox/files'); assert.equal(gone.status, 503); assert.equal(gone.body.code, 'target_missing');
  const off = await env({ without: ['owner'] }); assert.equal((await off.call('GET', 'status')).body.inbox, null); for (const [method, url, body] of [['GET', 'inbox/files'], ['GET', 'inbox/tasks'], ['POST', 'inbox/tasks', {}], ['POST', 'inbox/remove', { files: [] }]]) assert.equal((await off.call(method, url, body)).status, 404, url); assert.ok((await off.call('GET', 'status', undefined, 'friend')).body.inbox);
  if (process.getuid() !== 0) { const locked = await env(); await locked.put('a', 'a'); await fs.chmod(locked.inbox, 0o555); await locked.service.stop(); await locked.start(); assert.match((await locked.call('GET', 'status')).body.inbox.problem, /不能写入/); await fs.chmod(locked.inbox, 0o755); }
});
await test('文件栏里移动只读的 inbox 文件：在复制之前就拒绝，不留下副本', async () => {
  const root = path.join(base, 'ws'); await fs.mkdir(path.join(root, 'inbox'), { recursive: true }); await fs.mkdir(path.join(root, 'project')); await fs.writeFile(path.join(root, 'inbox/a'), 'a'); const ops = createFileOps({ root, resolvePath: async relative => path.join(root, relative) }); const { rename, access } = nodeFs.promises;
  const inInbox = file => String(file).startsWith(path.join(root, 'inbox')); const refuse = code => Promise.reject(Object.assign(new Error(code), { code }));
  nodeFs.promises.rename = (from, to) => (inInbox(from) ? refuse('EXDEV') : rename(from, to)); nodeFs.promises.access = (file, mode) => (inInbox(file) ? refuse('EROFS') : access(file, mode));
  try { await assert.rejects(ops.move({ paths: ['inbox/a'], to: 'project' }), { code: 'EROFS' }); await assert.rejects(ops.trash({ paths: ['inbox/a'] }), { code: 'EROFS' }); assert.equal((await ops.copy({ paths: ['inbox/a'], to: 'project' })).done.length, 1); } finally { Object.assign(nodeFs.promises, { rename, access }); }
  assert.deepEqual(await fs.readdir(path.join(root, 'project')), ['a']); assert.deepEqual((await ops.listTrash()).items, []); assert.equal(await fs.readFile(path.join(root, 'inbox/a'), 'utf8'), 'a');
});

for (const run of cleanup) await run().catch(() => {});
await fs.rm(base, { recursive: true, force: true });
const failed = results.filter(item => !item.pass).length;
if (out) { await fs.mkdir(path.dirname(out), { recursive: true }); await fs.writeFile(out, JSON.stringify(results, null, 2)); }
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
