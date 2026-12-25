// NAS sync to a folder of this machine (nas-sync/folder-store.mjs) and emptying the outbox. Real files in a
// temporary directory; no network. Usage: node tests/nas-folder.mjs [results.json]
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createNasSync } from '../nas-sync/service.mjs';
import { loadConfig } from '../nas-sync/config.mjs';
import { createFolderStore, place, MARKER } from '../nas-sync/folder-store.mjs';
import { createExchange } from '../nas-sync/exchange.mjs';
import { createExchangeMarks } from '../backend/exchange-marks.mjs';
import { createHeldFiles } from '../backend/held-files.mjs';

const out = process.argv[2]; const results = []; const cleanup = [];
const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cw-folder-')));
async function test(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ test: name, pass: true, ms: Date.now() - started }); console.log('PASS ', name); }
  catch (error) { results.push({ test: name, pass: false, error: String(error.stack).split('\n').slice(0, 4).join(' | ') }); console.log('FAIL ', name, '\n    ', String(error.stack).split('\n').slice(0, 4).join('\n     ')); }
}
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const mark = folder => fs.writeFile(path.join(folder, MARKER), crypto.randomUUID() + '\n');
const tree = async (folder, prefix = '') => { const found = {}; for (const entry of await fs.readdir(folder, { withFileTypes: true })) { const name = prefix + entry.name; if (entry.isDirectory()) Object.assign(found, await tree(path.join(folder, entry.name), name + '/')); else if (entry.name !== MARKER) found[name] = await fs.readFile(path.join(folder, entry.name), 'utf8'); } return found; };
let counter = 0;
async function env(limits = {}) {
  const dir = path.join(base, 't' + ++counter); const accounts = new Map();
  for (const account of ['owner', 'friend']) {
    const item = { folder: path.join(dir, 'public', account), label: '/mnt/nas/public/' + account, exchangeDir: path.join(dir, 'exchange-' + account) };
    await fs.mkdir(item.folder, { recursive: true }); await fs.mkdir(item.exchangeDir, { recursive: true }); await mark(item.folder); accounts.set(account, item);
  }
  const t = { dir, accounts, logs: [], target: accounts.get('owner').folder, exchange: accounts.get('owner').exchangeDir, stateDir: path.join(dir, 'state') };
  t.start = async () => {
    t.service = await createNasSync({ mode: 'folder', accounts, stateDir: t.stateDir, limits: { fileBytes: 32 * 1024 ** 2, taskBytes: 64 * 1024 ** 2, taskFiles: 20, ...limits }, retryDelays: [5, 5], log: line => t.logs.push(line) });
    t.sockets = new Map();
    for (const [account, server] of t.service.servers) { const socket = path.join(dir, `s${Math.random().toString(36).slice(2, 7)}.sock`); await new Promise(resolve => server.listen(socket, resolve)); t.sockets.set(account, socket); }
  };
  t.call = (method, url, body, account = 'owner') => new Promise((resolve, reject) => {
    const request = http.request({ socketPath: t.sockets.get(account), method, path: '/api/nas/' + url, headers: { host: 'h', origin: 'http://h', 'x-workspace-request': '1', ...(body ? { 'content-type': 'application/json' } : {}) } }, response => { let text = ''; response.on('data', chunk => { text += chunk; }); response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) })); });
    request.on('error', reject); request.end(body && JSON.stringify(body));
  });
  t.write = async (name, content, account = 'owner') => { const file = path.join(accounts.get(account).exchangeDir, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, content); };
  t.list = async (account = 'owner') => Object.fromEntries((await t.call('GET', 'files', undefined, account)).body.files.map(file => [file.path, file]));
  t.request = async (names, { update = true, account = 'owner' } = {}) => { const files = await t.list(account); return { id: crypto.randomUUID(), sessionId: null, confirmed: true, files: names.map(name => ({ path: name, version: files[name].version, ...(update && files[name].update ? { update: true } : {}) })) }; };
  t.sync = async (names, options = {}) => { const request = await t.request(names, options); const reply = await t.call('POST', 'tasks', request, options.account); assert.equal(reply.status, 202, JSON.stringify(reply.body)); await t.service.tasks.idle(); return (await t.call('GET', 'tasks/' + request.id, undefined, options.account)).body; };
  await t.start(); cleanup.push(() => t.service.stop());
  return t;
}

await test('确认后才写入：子文件夹、中文名、空文件；AList 能读取（644/755）；不留临时文件；两个账号各写各的', async () => {
  const t = await env(); await t.write('报告/结果 #1.md', '你好'); await t.write('empty', ''); await t.write('报告/结果 #1.md', 'friend', 'friend');
  const request = await t.request(['报告/结果 #1.md', 'empty']); assert.equal((await t.call('POST', 'tasks', { ...request, confirmed: false })).status, 400); await t.service.tasks.idle(); assert.deepEqual(await tree(t.target), {});
  const task = await t.sync(['报告/结果 #1.md', 'empty']); assert.equal(task.state, 'completed', JSON.stringify(task)); assert.equal(task.manifest.files[1].sha256, crypto.createHash('sha256').update('你好').digest('hex'));
  assert.deepEqual(await tree(t.target), { '报告/结果 #1.md': '你好', empty: '' }); assert.deepEqual(await tree(t.accounts.get('friend').folder), {});
  assert.equal((await fs.stat(path.join(t.target, '报告'))).mode & 0o777, 0o755); assert.equal((await fs.stat(path.join(t.target, '报告/结果 #1.md'))).mode & 0o777, 0o644);
  await t.sync(['报告/结果 #1.md'], { account: 'friend' }); assert.deepEqual(await tree(t.accounts.get('friend').folder), { '报告/结果 #1.md': 'friend' });
  assert.equal((await t.list())['empty'].synced, true); const { body } = await t.call('GET', 'status'); assert.equal(body.target.directory, '/mnt/nas/public/owner'); assert.equal(body.credentials, null); assert.equal(body.problem, null); assert.ok(body.freeBytes > 0);
  for (const [method, url] of [['PUT', 'credentials'], ['POST', 'test']]) assert.equal((await t.call(method, url, {})).status, 404, 'no password interface in folder mode');
});
await test('更新：自己上次同步的旧版移到 .history，再放新版；没有确认“更新”就按冲突处理', async () => {
  const t = await env(); await t.write('a/报告.md', 'v1'); await t.sync(['a/报告.md']); await t.write('a/报告.md', 'version 2');
  assert.equal((await t.list())['a/报告.md'].update, true);
  const refused = await t.sync(['a/报告.md'], { update: false }); assert.equal(refused.files[0].state, 'conflict'); assert.equal((await tree(t.target))['a/报告.md'], 'v1');
  assert.equal((await t.sync(['a/报告.md'])).state, 'completed'); await t.write('a/报告.md', 'v3'); assert.equal((await t.sync(['a/报告.md'])).state, 'completed');
  const files = await tree(t.target); assert.equal(files['a/报告.md'], 'v3'); const kept = Object.entries(files).filter(([name]) => name.startsWith('.history/a/报告.')); assert.deepEqual(kept.map(([, text]) => text).sort(), ['v1', 'version 2']); assert.equal(Object.keys(files).length, 3);
  await t.service.stop(); await t.start(); await t.write('a/报告.md', 'v4'); assert.equal((await t.list())['a/报告.md'].update, true, 'known after a restart'); assert.equal((await t.sync(['a/报告.md'])).state, 'completed');
});
await test('冲突：别人放的或改过的文件（包括大小相同）不覆盖；内容相同视为已同步；同名文件夹、链接也不动', async () => {
  const t = await env(); await t.write('mine', 'v1'); await t.sync(['mine']); await fs.writeFile(path.join(t.target, 'mine'), 'XX'); await t.write('mine', 'v2');
  await fs.writeFile(path.join(t.target, 'theirs'), 'theirs'); await t.write('theirs', 'local!'); await fs.writeFile(path.join(t.target, 'same'), 'same'); await t.write('same', 'same');
  await fs.mkdir(path.join(t.target, 'dir')); await t.write('dir', 'file'); const outside = path.join(t.dir, 'outside'); await fs.mkdir(outside); await fs.symlink(outside, path.join(t.target, 'linked')); await t.write('linked/x', 'x'); await fs.symlink(path.join(outside, 'y'), path.join(t.target, 'dangling')); await t.write('dangling', 'y');
  const task = await t.sync(['mine', 'theirs', 'same', 'dir', 'linked/x', 'dangling']);
  assert.deepEqual(Object.fromEntries(task.files.map(file => [file.path, file.state])), { mine: 'conflict', theirs: 'conflict', same: 'synced', dir: 'conflict', 'linked/x': 'conflict', dangling: 'conflict' });
  assert.equal(await fs.readFile(path.join(t.target, 'mine'), 'utf8'), 'XX'); assert.equal(await fs.readFile(path.join(t.target, 'theirs'), 'utf8'), 'theirs'); assert.deepEqual(await fs.readdir(outside), []);
  await fs.rm(path.join(t.target, 'theirs')); await t.call('POST', `tasks/${task.id}/retry`, {}); await t.service.tasks.idle(); assert.equal(await fs.readFile(path.join(t.target, 'theirs'), 'utf8'), 'local!');
});
await test('硬盘没挂上（没有标记文件）：一个字节都不写并说明原因；换了硬盘：以前的“已同步”不算数', async () => {
  const t = await env(); await t.write('a', 'a'); await t.sync(['a']); await t.write('b', 'b'); const request = await t.request(['b']); const away = t.target + '-away';
  await fs.rename(t.target, away); await fs.mkdir(t.target);
  const reply = await t.call('POST', 'tasks', request); assert.equal(reply.body.code, 'target_missing'); assert.match((await t.call('GET', 'status')).body.problem, /挂上/); assert.deepEqual(await fs.readdir(t.target), []);
  assert.deepEqual([(await t.list()).a.synced, (await t.list()).a.update], [false, false], 'nobody is told that the outbox copy is superfluous');
  await mark(t.target); assert.equal((await t.list()).a.synced, false, 'another disk'); assert.equal((await t.sync(['a', 'b'])).state, 'completed'); assert.deepEqual(await tree(t.target), { a: 'a', b: 'b' });
  await fs.rm(path.join(t.target, 'a')); assert.equal((await t.list()).a.synced, false, 'deleted at the target');
});
await test('确认后硬盘被换掉：已确认的任务不写到新硬盘', async () => {
  const t = await env(); const big = 'x'.repeat(30 * 1024 ** 2); await t.write('big', big); await t.write('z', 'z'); const request = await t.request(['big', 'z']);
  assert.equal((await t.call('POST', 'tasks', request)).status, 202); await mark(t.target); await t.service.tasks.idle(); const task = (await t.call('GET', 'tasks/' + request.id)).body;
  assert.equal(task.state, 'failed', JSON.stringify(task.files)); assert.match(task.files[1].error, /已更换/); assert.deepEqual(await tree(t.target), {});
});
await test('没有写入权限、空间不足：说明原因，不留半个文件', async () => {
  const t = await env(); await t.write('sub/a', 'a'); await fs.mkdir(path.join(t.target, 'sub'));
  if (process.getuid() !== 0) { await fs.chmod(path.join(t.target, 'sub'), 0o555); const task = await t.sync(['sub/a']); assert.equal(task.state, 'failed'); assert.match(task.files[0].error, /uid 1000/); await fs.chmod(path.join(t.target, 'sub'), 0o755); }
  await assert.rejects(createFolderStore({ accounts: t.accounts }).check('owner', 1e18), error => error.code === 'no_space'); assert.deepEqual(await tree(t.target), {});
});
// Lets something happen exactly between two steps of the code under test.
async function during(name, when, act, run) {
  const real = fs[name]; let once = true; fs[name] = async (...args) => { if (once && when(...args)) { once = false; await act(); } return real(...args); };
  try { return await run(); } finally { fs[name] = real; assert.equal(once, false, 'the instant was reached'); }
}
const replaceBy = async (file, text) => { await fs.writeFile(file + '.new', text); await fs.link(file + '.new', file + '.new2'); await fs.rm(file, { force: true }); await fs.link(file + '.new2', file); await fs.rm(file + '.new'); await fs.rm(file + '.new2'); };
const fakeLink = code => async () => { throw Object.assign(new Error('x'), { code }); };
await test('放到最终名字这一步从不覆盖；不支持硬链接的硬盘（exFAT 等）直接拒绝，什么都不写', async () => {
  const dir = path.join(base, 'place'); await fs.mkdir(dir); const at = name => path.join(dir, name); await fs.writeFile(at('new'), 'new'); await fs.writeFile(at('taken'), 'old');
  assert.equal(await place(at('new'), at('taken')), false); assert.equal(await fs.readFile(at('taken'), 'utf8'), 'old'); assert.equal(await fs.readFile(at('new'), 'utf8'), 'new'); assert.equal(await place(at('new'), at('free')), true); assert.deepEqual((await fs.readdir(dir)).sort(), ['free', 'taken']);
  const t = await env(); for (const code of ['EPERM', 'ENOTSUP', 'ENOSYS']) { const store = createFolderStore({ accounts: t.accounts, link: fakeLink(code) }); await assert.rejects(store.check('owner'), error => error.code === 'no_links'); assert.match((await store.status('owner')).problem, /exFAT/); }
  assert.deepEqual(await fs.readdir(t.target), [MARKER]);
});
await test('并发：更新的瞬间别人换掉或改写目标文件 → 放回原处并报冲突；放入的瞬间别人占了名字 → 冲突；都不丢', async () => {
  for (const [kind, act] of [['replaced', file => replaceBy(file, 'THEIRS')], ['rewritten', file => fs.writeFile(file, 'THEIRS')]]) {
    const t = await env(); await t.write('r.md', 'v1'); await t.sync(['r.md']); await t.write('r.md', 'v2'); const file = path.join(t.target, 'r.md');
    const task = await during('rename', from => from === file, () => act(file), () => t.sync(['r.md'])); assert.equal(task.files[0].state, 'conflict', kind); const left = await tree(t.target); assert.equal(left['r.md'], 'THEIRS', kind); assert.deepEqual(Object.values(left), ['THEIRS', 'THEIRS'], 'its name in .history stays');
    // Someone swaps that second name right after the file got its own back: nothing removes it any more.
    const u = await env(); await u.write('r.md', 'v1'); await u.sync(['r.md']); await u.write('r.md', 'v2'); const mine = path.join(u.target, 'r.md'); const link = fs.link; let kept;
    fs.link = async (from, to) => { await link(from, to); if (to === mine) { kept = from; await replaceBy(from, 'LATE'); } }; try { await during('rename', from => from === mine, () => act(mine), () => u.sync(['r.md'])); } finally { fs.link = link; } assert.equal(await fs.readFile(kept, 'utf8'), 'LATE'); assert.equal(await fs.readFile(mine, 'utf8'), 'THEIRS');
  }
  const t = await env(); await t.write('r.md', 'v1'); await t.sync(['r.md']); await t.write('r.md', 'v2'); const file = path.join(t.target, 'r.md');
  const task = await during('link', (_from, to) => to === file, () => fs.writeFile(file, 'THEIRS'), () => t.sync(['r.md'])); assert.equal(task.files[0].state, 'conflict'); const files = await tree(t.target); assert.equal(files['r.md'], 'THEIRS'); assert.deepEqual(Object.values(files).sort(), ['THEIRS', 'v1']);
});
// A workspace with one synced file, sub/a.md, whose content was `text`.
let boxes = 0;
async function outbox(text = 'old') {
  const root = path.join(base, 'box' + ++boxes); const dir = path.join(root, 'exchange'); const stateDir = path.join(root, 'state'); const file = path.join(dir, 'sub/a.md');
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.mkdir(stateDir); await fs.writeFile(file, text);
  const exchange = createExchange({ directory: dir, limits: { fileBytes: 1e6 } }); const marks = await createExchangeMarks({ root, stateDir });
  const t = { root, dir, stateDir, file, exchange, marks, read: () => fs.readFile(file, 'utf8'), synced: async (content = text) => [{ path: 'sub/a.md', version: (await exchange.inspect('sub/a.md')).version, sha256: sha(content) }] };
  t.clean = async content => marks.clean(await t.synced(content)); t.heldFile = id => path.join(dir, '.synced', id, 'file');
  return t;
}
await test('并发：清空出口的瞬间 Claude 写了新内容 → 放回，不算已同步；同名新文件不受影响', async () => {
  for (const act of [file => fs.writeFile(file, 'NEW'), file => replaceBy(file, 'NEW')]) { const t = await outbox(); assert.deepEqual(await during('rename', from => from === t.file, () => act(t.file), () => t.clean()), { removed: [], kept: ['sub/a.md'] }); assert.equal(await t.read(), 'NEW'); assert.deepEqual((await t.marks.held()).items, []); }
  const t = await outbox(); const real = fs.rename; fs.rename = async (from, to) => { await real(from, to); if (from === t.file) await fs.writeFile(t.file, 'NEW'); }; try { assert.deepEqual((await t.clean()).removed, ['sub/a.md']); } finally { fs.rename = real; }
  assert.equal(await t.read(), 'NEW'); const listing = await t.exchange.list(); assert.deepEqual([listing.rejected, listing.files.map(item => item.path)], [[], ['sub/a.md']], 'held files are not offered for syncing');
});
await test('v5 问题 2：移走的瞬间原地改写，大小相同并恢复 mtime → 按 SHA-256 认出，放回原处', async () => {
  const past = new Date(1e12); const t = await outbox(); await fs.utimes(t.file, past, past); const files = await t.synced();
  const reply = await during('rename', from => from === t.file, async () => { await fs.writeFile(t.file, 'NEW'); await fs.utimes(t.file, past, past); }, () => t.marks.clean(files));
  assert.deepEqual(reply, { removed: [], kept: ['sub/a.md'] }); assert.equal(await t.read(), 'NEW');
  // The same, while a newer file already has the name: nothing is replaced, the unverified one is shown as changed.
  const u = await outbox(); await fs.utimes(u.file, past, past); const again = await u.synced(); const real = fs.rename;
  fs.rename = async (from, to) => { if (from !== u.file) return real(from, to); await fs.writeFile(u.file, 'NEW'); await fs.utimes(u.file, past, past); await real(from, to); await fs.writeFile(u.file, 'NEWER'); }; try { assert.deepEqual((await u.marks.clean(again)).kept, ['sub/a.md']); } finally { fs.rename = real; }
  assert.equal(await u.read(), 'NEWER'); const { items } = await u.marks.held(); assert.equal(items.length, 1); assert.equal(items[0].changed, true); assert.equal(await fs.readFile(u.heldFile(items[0].id), 'utf8'), 'NEW');
  assert.deepEqual((await (await outbox()).clean('something else')).kept, ['sub/a.md'], 'a digest that is not the content');
});
await test('v5 问题 1：没有任何自动删除：很久以后重启、再次清理、结束一轮，暂存文件都还在', async () => {
  const t = await outbox(); await t.clean(); const [item] = (await t.marks.held()).items; const old = '1000000000000-' + item.id.slice(14); await fs.rename(path.join(t.dir, '.synced', item.id), path.join(t.dir, '.synced', old));
  const deleted = []; const real = { unlink: fs.unlink, rm: fs.rm }; for (const name of ['unlink', 'rm']) fs[name] = async (file, ...rest) => { if (String(file).endsWith('/file')) deleted.push(file); return real[name](file, ...rest); };
  try {
    const marks = await createExchangeMarks({ root: t.root, stateDir: t.stateDir }); await fs.mkdir(path.dirname(t.file), { recursive: true }); await fs.writeFile(t.file.replace('a.md', 'b.md'), 'b'); marks.observe('x', { activity: 'generating', process: 'running' }); marks.observe('x', { activity: 'idle', process: 'running', lastTurn: 'completed' });
    await fs.writeFile(t.file, 'again'); await marks.clean(await t.synced('again')); assert.equal((await marks.held()).items.length, 2); assert.deepEqual(deleted, []);
  } finally { Object.assign(fs, real); }
  assert.equal(await fs.readFile(t.heldFile(old), 'utf8'), 'old');
});
// Another process of the same user, as Claude is. `inplace` opens and writes; `replace` swaps the file, as editors do.
const intruder = (file, how) => execFileSync('sh', ['-c', how === 'inplace' ? 'printf LATE > "$1"' : 'printf LATE > "$1.new" && mv "$1.new" "$1"', 'sh', file]);
await test('v6 问题：同 UID 的另一个进程在移走之后才打开暂存文件并写入 → 列表标为“有修改”，重启、再清理、恢复都不丢；没有任何删除接口', async () => {
  for (const how of ['inplace', 'replace']) {
    const t = await outbox(); await t.clean(); let [item] = (await t.marks.held()).items; assert.equal(item.changed, false); await new Promise(resolve => setTimeout(resolve, 20)); intruder(t.heldFile(item.id), how);
    const marks = await createExchangeMarks({ root: t.root, stateDir: t.stateDir }); await fs.mkdir(path.dirname(t.file), { recursive: true }); await fs.writeFile(t.file, 'other'); await marks.clean(await t.synced('other'));
    item = (await marks.held()).items.find(entry => entry.id === item.id); assert.equal(item.changed, true); assert.equal((await marks.restore([item.id])).restored[0].path, 'sub/a.md'); assert.equal(await t.read(), 'LATE');
    assert.deepEqual(Object.keys(marks).filter(name => /purge|delete|remove/i.test(name)), []); assert.deepEqual(Object.keys(createHeldFiles({ directory: t.dir })).sort(), ['list', 'restore', 'takeOut']);
  }
  const t = await outbox(); for (const bad of [undefined, [], [1]]) await assert.rejects(t.marks.restore(bad), error => error.status === 400);
});
await test('v7 问题：同 UID 的另一个进程在移走、恢复的每一个文件操作之前写入或替换 → 新内容都还在，而且能恢复出来', async () => {
  // Before every single file operation, looks included: also between a comparison and whatever follows it. During a
  // restore only held files are touched, so that a copy in the outbox cannot hide a loss.
  const calls = ['lstat', 'realpath', 'mkdir', 'readdir', 'readFile', 'writeFile', 'open', 'link', 'rename', 'unlink', 'rm', 'rmdir']; let tried = 0;
  for (const how of ['inplace', 'replace']) for (const operation of ['clean', 'restore', 'taken']) for (let nth = 0; ; nth++) {
    const t = await outbox(); const files = await t.synced(); let id; if (operation !== 'clean') { await t.marks.clean(files); [{ id }] = (await t.marks.held()).items; }
    if (operation === 'taken') { await fs.mkdir(path.dirname(t.file), { recursive: true }); await fs.writeFile(t.file, 'NEW'); }   // the old name is in use
    const targets = Object.keys(await tree(t.dir)).filter(file => !file.endsWith('.json') && (operation === 'clean' || file.startsWith('.synced/')));
    const real = Object.fromEntries(calls.map(name => [name, fs[name]])); let count = 0; let at = ''; const deleted = [];
    const find = async (folder, prefix = '') => { const found = []; for (const entry of await real.readdir(folder, { withFileTypes: true })) { if (entry.isDirectory()) found.push(...await find(path.join(folder, entry.name), prefix + entry.name + '/')); else if (!entry.name.startsWith('meta.json')) found.push(prefix + entry.name); } return found; };
    for (const name of calls) fs[name] = async (...args) => {
      if (count++ === nth) { at = `${name} ${path.relative(t.dir, String(args[0]))}`; for (const file of await find(t.dir)) if (operation === 'clean' || file.startsWith('.synced/')) intruder(path.join(t.dir, file), how); }
      if (['unlink', 'rm'].includes(name) && !/meta\.json(\.tmp)?$/.test(args[0])) deleted.push(args[0]);
      return real[name](...args);
    };
    try { if (operation === 'clean') await t.marks.clean(files); else await t.marks.restore([id]); } finally { Object.assign(fs, real); }
    assert.ok(targets.length); assert.deepEqual(deleted, [], 'no content is ever deleted'); if (!at) break;
    tried++; const { items } = await t.marks.held(); if (items.length) await t.marks.restore(items.map(item => item.id));
    const left = Object.entries(await tree(t.dir)).filter(([name]) => !name.startsWith('.synced/')).map(([, text]) => text); assert.ok(left.includes('LATE'), `${how}, ${operation}, before ${at}: ${JSON.stringify(left)}`);
    if (operation === 'taken') assert.equal(await t.read(), 'NEW');
  }
  assert.ok(tried > 60, 'moments tried: ' + tried);
});
await test('恢复后暂存名仍指向同一个文件：不再列出、不多占空间、可重复请求；出口里的那份被换掉或删掉后重新列出；再次移走只列一次', async () => {
  const t = await outbox(); await t.clean(); const [{ id }] = (await t.marks.held()).items; await t.marks.restore([id]); assert.deepEqual(await t.marks.held(), { items: [], bytes: 0 });
  const both = [await fs.stat(t.file), await fs.stat(t.heldFile(id))]; assert.equal(both[0].ino, both[1].ino); assert.deepEqual((await t.marks.restore([id])).restored, [{ id, path: 'sub/a.md' }]); assert.deepEqual(await fs.readdir(path.dirname(t.file)), ['a.md']);
  await t.clean(); let { items, bytes } = await t.marks.held(); assert.deepEqual([items.length, bytes, items[0].changed], [1, 3, false]); assert.notEqual(items[0].id, id);
  await t.marks.restore([items[0].id]); assert.deepEqual((await t.marks.held()).items, []); await replaceBy(t.file, 'NEW'); ({ items, bytes } = await t.marks.held()); assert.deepEqual([items.length, bytes, items[0].changed], [1, 3, false], 'the old content is still there, and known to be synced');
  await t.marks.restore([items[0].id]); assert.equal(await t.read(), 'NEW'); assert.equal((await fs.readdir(path.dirname(t.file))).length, 2);
  const u = await outbox(); await u.clean(); const [first] = (await u.marks.held()).items; await u.marks.restore([first.id]); await fs.writeFile(u.file, 'EDITED'); await fs.rm(u.file); const [again] = (await u.marks.held()).items; assert.equal(again.changed, true); assert.equal(await fs.readFile(u.heldFile(again.id), 'utf8'), 'EDITED');
});
await test('恢复：放回原名；原名已有新文件就换名，不覆盖；经旧句柄写入的内容一起恢复；崩溃留下的文件也能恢复', async () => {
  const t = await outbox(); const handle = await fs.open(t.file, 'r+'); await t.clean(); let [item] = (await t.marks.held()).items; assert.deepEqual(await t.marks.restore([item.id]), { restored: [{ id: item.id, path: 'sub/a.md' }], failed: [] }); await handle.writeFile('LATE'); await handle.close(); assert.equal(await t.read(), 'LATE');
  await t.clean('LATE'); await fs.mkdir(path.dirname(t.file), { recursive: true }); await fs.writeFile(t.file, 'NEW'); [item] = (await t.marks.held()).items; const { restored } = await t.marks.restore([item.id]); assert.match(restored[0].path, /^sub\/a\.restored-[0-9a-f]{6}\.md$/); assert.equal(await t.read(), 'NEW'); assert.equal(await fs.readFile(path.join(t.dir, restored[0].path), 'utf8'), 'LATE');
  // A link in the way of the original folder is not followed.
  const u = await outbox(); await u.clean(); [item] = (await u.marks.held()).items; await fs.rm(path.dirname(u.file), { recursive: true, force: true }); await fs.mkdir(path.join(u.root, 'out')); await fs.symlink('../out', path.dirname(u.file)); assert.equal((await u.marks.restore([item.id])).failed.length, 1); assert.deepEqual(await fs.readdir(path.join(u.root, 'out')), []); assert.equal((await u.marks.held()).items.length, 1);
  // Crash right after the move, and a lost record.
  const id = '1700000000000-0123456789ab'; await fs.mkdir(path.join(u.dir, '.synced', id)); await fs.writeFile(u.heldFile(id), 'orphan'); const orphan = (await u.marks.held()).items.find(entry => entry.id === id); assert.equal(orphan.changed, true); assert.equal((await u.marks.restore([id])).restored[0].path, 'recovered-' + id); assert.equal(await fs.readFile(path.join(u.dir, 'recovered-' + id), 'utf8'), 'orphan');
});
await test('服务中断：重启后不自动继续，临时文件被清掉，重试后完成；同一任务 ID 不会做两遍', async () => {
  const t = await env(); await t.write('a', 'a'); const request = await t.request(['a']); await t.sync(['a']); const [{ id }] = (await t.call('GET', 'tasks')).body.tasks; await t.service.stop();
  const file = path.join(t.stateDir, 'tasks', id + '.json'); const saved = JSON.parse(await fs.readFile(file, 'utf8')); saved.state = 'uploading'; saved.files[0].state = 'uploading'; await fs.writeFile(file, JSON.stringify(saved));
  await fs.rm(path.join(t.target, 'a')); await fs.mkdir(path.join(t.target, '.cw-tmp'), { recursive: true }); await fs.writeFile(path.join(t.target, '.cw-tmp', 'half.part'), 'ha'); await t.start(); await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await t.call('GET', 'tasks/' + id)).body.state, 'interrupted'); assert.deepEqual(await tree(t.target), {});
  await t.call('POST', `tasks/${id}/retry`, {}); await t.service.tasks.idle(); assert.deepEqual(await tree(t.target), { a: 'a' });
  assert.equal((await t.call('POST', 'tasks', { ...request, id, files: request.files })).status, 200);
});
await test('同步记录在任务状态之后丢失（崩溃）也能恢复；记录损坏时从任务重建', async () => {
  const t = await env(); await t.write('a', 'v1'); await t.sync(['a']); await t.service.stop(); await fs.writeFile(path.join(t.stateDir, 'synced.json'), '{broken'); await t.start();
  assert.equal((await t.list()).a.synced, true); await t.write('a', 'v2'); assert.equal((await t.list()).a.update, true); assert.equal((await t.sync(['a'])).state, 'completed');
});
await test('清空出口文件夹：只删已同步的那个版本；之后改过的、链接、路径穿越都不动；标记随之消失', async () => {
  const root = path.join(base, 'ws'); const stateDir = path.join(root, 'state'); const exchangeDir = path.join(root, 'exchange'); await fs.mkdir(path.join(exchangeDir, 'sub/deep'), { recursive: true }); await fs.mkdir(stateDir); await fs.writeFile(path.join(root, 'secret'), 's');
  await fs.writeFile(path.join(stateDir, 'exchange-marks.json'), JSON.stringify([{ sessionId: 's', name: 'n', outcome: 'completed', files: ['sub/deep/a'] }, { sessionId: 'k', name: 'n', outcome: 'completed', files: ['b', 'sub/deep/a'] }]));
  await fs.writeFile(path.join(exchangeDir, 'sub/deep/a'), 'a'); await fs.writeFile(path.join(exchangeDir, 'b'), 'b'); await fs.symlink('../secret', path.join(exchangeDir, 'link'));
  // The versions come from the service, as the page passes them on: both sides must compute the same.
  const accounts = new Map([['owner', { folder: path.join(base, 't1/public/owner'), label: 'x', exchangeDir }]]); const service = await createNasSync({ mode: 'folder', accounts, stateDir: path.join(root, 'nas'), limits: { fileBytes: 1e6, taskBytes: 1e6, taskFiles: 9 }, log() {} });
  const socket = path.join(root, 's.sock'); await new Promise(resolve => service.servers.get('owner').listen(socket, resolve)); const listing = await new Promise(resolve => http.get({ socketPath: socket, path: '/api/nas/files' }, async response => { let text = ''; for await (const chunk of response) text += chunk; resolve(JSON.parse(text)); })); await service.stop();
  const version = Object.fromEntries(listing.files.map(file => [file.path, file.version])); await fs.writeFile(path.join(exchangeDir, 'b'), 'B');
  const marks = await createExchangeMarks({ root, stateDir }); const reply = await marks.clean([{ path: 'sub/deep/a', version: version['sub/deep/a'], sha256: sha('a') }, ...['b', 'link', '../secret', 'gone'].map(name => ({ path: name, version: version.b, sha256: sha('b') }))]);
  assert.deepEqual(reply, { removed: ['sub/deep/a'], kept: ['b', 'link', '../secret'] }); assert.deepEqual((await fs.readdir(exchangeDir)).sort(), ['.synced', 'b', 'link']); assert.equal(await fs.readFile(path.join(root, 'secret'), 'utf8'), 's');
  assert.deepEqual(marks.list().marks.map(item => [item.sessionId, item.files]), [['k', ['b']]]); for (const bad of [undefined, [], [{ path: 1 }], [{ path: 'b', version: version.b }], 'x']) await assert.rejects(marks.clean(bad), error => error.status === 400);
});
await test('账号任务互不等待；三个文件夹独立且无需地址和密钥', async () => {
  const t = await env(); await t.write('big', 'x'.repeat(30 * 1024 ** 2)); await t.write('small', 's', 'friend'); const big = await t.request(['big']); const small = await t.request(['small'], { account: 'friend' });
  await t.call('POST', 'tasks', big); await t.call('POST', 'tasks', small, 'friend'); let state; do { await new Promise(resolve => setTimeout(resolve, 2)); state = (await t.call('GET', 'tasks/' + small.id, undefined, 'friend')).body.state; } while (state !== 'completed');
  assert.notEqual((await t.call('GET', 'tasks/' + big.id)).body.state, 'completed'); await t.service.tasks.idle();
  const config = loadConfig({ NAS_MODE: 'folder', NAS_ACCOUNT_1: 'owner', NAS_FOLDER_1: '/mnt/nas/public/owner', NAS_ACCOUNT_2: 'friend', NAS_FOLDER_2: '/mnt/nas/public/friend', NAS_ACCOUNT_3: 'friend2', NAS_FOLDER_3: '/mnt/nas/public/friend2' }); assert.equal(config.endpoint, undefined); assert.equal(config.stateDir, '/state/folder');
  assert.deepEqual([...config.accounts], [['owner', { folder: '/library/1', label: '/mnt/nas/public/owner', inboxDir: '/inbox/1', exchangeDir: '/exchange/1', socketPath: '/run/nas-sync/1/http.sock' }], ['friend', { folder: '/library/2', label: '/mnt/nas/public/friend', inboxDir: '/inbox/2', exchangeDir: '/exchange/2', socketPath: '/run/nas-sync/2/http.sock' }], ['friend2', { folder: '/library/3', label: '/mnt/nas/public/friend2', inboxDir: '/inbox/3', exchangeDir: '/exchange/3', socketPath: '/run/nas-sync/3/http.sock' }]]);
  for (const bad of [{ NAS_MODE: 'folder' }, { NAS_MODE: 'other' }, { NAS_MODE: 'folder', NAS_FOLDER_1: '/x' }]) assert.throws(() => loadConfig(bad));
});

for (const run of cleanup) await run().catch(() => {});
await fs.rm(base, { recursive: true, force: true });
const failed = results.filter(item => !item.pass).length;
if (out) { await fs.mkdir(path.dirname(out), { recursive: true }); await fs.writeFile(out, JSON.stringify(results, null, 2)); }
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
