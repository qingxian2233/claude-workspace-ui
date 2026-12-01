// File operations of the files sidebar (backend/file-ops.mjs, v1.5.0): trash / restore / purge, copy, move,
// rename, zip download. Each test owns a temporary workspace; nothing outside it is touched (the "outside"
// folder used for link tests is a sibling temp folder that must stay unchanged).
// Usage: node tests/file-ops.mjs [results.json]
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createFileOps, TRASH_NAME } from '../backend/file-ops.mjs';

const out = process.argv[2];
const results = [];
async function test(name, fn) {
  const started = Date.now();
  try { const detail = await fn(); results.push({ test: name, pass: true, ms: Date.now() - started, ...(detail ? { detail } : {}) }); console.log('PASS ', name); }
  catch (error) { results.push({ test: name, pass: false, ms: Date.now() - started, error: error.stack?.split('\n').slice(0, 3).join(' | ') }); console.log('FAIL ', name, '\n    ', error.message.split('\n')[0]); }
}
// Same rules as resolvePath() in backend/server.mjs.
function resolver(root) {
  const within = full => full === root || full.startsWith(root + path.sep);
  const error = (status, message) => Object.assign(new Error(message), { status });
  return async function resolvePath(relative = '') {
    if (typeof relative !== 'string' || relative.includes('\0') || relative.includes('\\')) throw error(400, '无效路径。');
    const candidate = path.resolve(root, relative || '.');
    if (!within(candidate)) throw error(403, '文件操作仅限项目目录。');
    let real; try { real = await fs.realpath(candidate); } catch { throw error(404, '文件不存在或无法访问。'); }
    if (!within(real)) throw error(403, '无法访问项目目录以外的链接。');
    return real;
  };
}
async function env(files = {}, limits) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-fileops-'));
  const root = path.join(base, 'workspace'); const outside = path.join(base, 'outside');
  await fs.mkdir(root); await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'secret.txt'), 'outside');
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, name);
    if (content === null) { await fs.mkdir(full, { recursive: true }); continue; }
    await fs.mkdir(path.dirname(full), { recursive: true }); await fs.writeFile(full, content);
  }
  const real = await fs.realpath(root);
  const ops = createFileOps({ root: real, resolvePath: resolver(real), limits });
  const has = async name => fs.lstat(path.join(real, name)).then(() => true, () => false);
  const read = name => fs.readFile(path.join(real, name), 'utf8');
  return { base, root: real, outside, ops, has, read };
}
const status = async (promise, code) => { await assert.rejects(promise, error => { assert.equal(error.status, code, error.message); return true; }); };

await test('删除进回收站：文件和文件夹从原处消失，回收站记录原位置；还原回到原处', async () => {
  const t = await env({ 'a.txt': 'A', 'dir/b.txt': 'B', 'dir/sub/c.txt': 'C' });
  const r = await t.ops.trash({ paths: ['a.txt', 'dir'] });
  assert.equal(r.done.length, 2); assert.deepEqual(r.failed, []);
  assert.ok(!(await t.has('a.txt')) && !(await t.has('dir')));
  const list = await t.ops.listTrash();
  assert.deepEqual(list.items.map(item => item.originalPath).sort(), ['a.txt', 'dir']);
  assert.equal(list.items.find(item => item.name === 'dir').type, 'directory');
  const back = await t.ops.restore({ ids: list.items.map(item => item.id) });
  assert.equal(back.done.length, 2);
  assert.equal(await t.read('a.txt'), 'A'); assert.equal(await t.read('dir/sub/c.txt'), 'C');
  assert.equal((await t.ops.listTrash()).items.length, 0);
  return { trashed: r.done.map(item => item.path) };
});

await test('还原：原位置已有同名项目时改名为“名称 (2)”；原文件夹已删时自动重建', async () => {
  const t = await env({ 'notes/x.md': 'old', 'y.md': 'Y' });
  const first = (await t.ops.trash({ paths: ['notes/x.md'] })).done[0];
  await fs.writeFile(path.join(t.root, 'notes', 'x.md'), 'new');
  const r = await t.ops.restore({ ids: [first.id] });
  assert.equal(r.done[0].path, 'notes/x (2).md'); assert.equal(r.done[0].renamed, true);
  assert.equal(await t.read('notes/x.md'), 'new'); assert.equal(await t.read('notes/x (2).md'), 'old');
  const second = (await t.ops.trash({ paths: ['notes/x (2).md'] })).done[0];
  await t.ops.trash({ paths: ['notes'] });   // the folder itself is gone now
  const again = await t.ops.restore({ ids: [second.id] });
  assert.equal(again.done[0].path, 'notes/x (2).md'); assert.equal(await t.read('notes/x (2).md'), 'old');
});

await test('永久删除：选中项或清空回收站，文件真正删除', async () => {
  const t = await env({ 'a': 'A', 'b': 'B', 'c': 'C' });
  const r = await t.ops.trash({ paths: ['a', 'b', 'c'] });
  await t.ops.purge({ ids: [r.done[0].id] });
  assert.equal((await t.ops.listTrash()).items.length, 2);
  await t.ops.purge({ all: true });
  assert.equal((await t.ops.listTrash()).items.length, 0);
  assert.deepEqual(await fs.readdir(path.join(t.root, TRASH_NAME)), []);
  // Per-item results, like the other bulk operations.
  assert.equal((await t.ops.restore({ ids: [r.done[1].id] })).failed[0].status, 404);
  assert.equal((await t.ops.restore({ ids: ['../../etc'] })).failed[0].status, 400);
  assert.equal((await t.ops.purge({ ids: ['../../etc'] })).failed[0].status, 400);
});

await test('符号链接：删除、复制、移动作用于链接本身，指向的内容不动；打包时跳过链接', async () => {
  const t = await env({ 'keep.txt': 'K' });
  await fs.symlink(path.join(t.outside, 'secret.txt'), path.join(t.root, 'link-out'));
  await fs.symlink('keep.txt', path.join(t.root, 'link-in'));
  await fs.mkdir(path.join(t.root, 'box'));
  await t.ops.copy({ paths: ['link-out'], to: 'box' });
  assert.ok((await fs.lstat(path.join(t.root, 'box', 'link-out'))).isSymbolicLink(), 'copied as a link');
  const zip = await t.ops.zip(['box']);
  assert.equal(zip.skipped.length, 1);
  await t.ops.trash({ paths: ['link-out', 'link-in'] });
  assert.equal(await fs.readFile(path.join(t.outside, 'secret.txt'), 'utf8'), 'outside', 'outside target untouched');
  assert.equal(await t.read('keep.txt'), 'K', 'inside target untouched');
  await status(t.ops.zip(['box/link-out']), 400);
});

await test('路径越界一律拒绝：..、绝对路径、根目录、经由指向外部的文件夹链接、回收站本身', async () => {
  const t = await env({ 'a.txt': 'A' });
  await fs.symlink(t.outside, path.join(t.root, 'out'));
  for (const bad of ['../x', '/etc/passwd', 'a/../../x']) await status(t.ops.trash({ paths: [bad] }).then(r => { if (r.failed.length) throw Object.assign(new Error(r.failed[0].error), { status: r.failed[0].status }); }), 403);
  await status(t.ops.trash({ paths: [''] }).then(r => { if (r.failed.length) throw Object.assign(new Error(r.failed[0].error), { status: r.failed[0].status }); }), 400);
  await status(t.ops.copy({ paths: ['out/secret.txt'], to: '' }), 403);
  await status(t.ops.copy({ paths: ['a.txt'], to: 'out' }), 403);
  await status(t.ops.rename({ path: 'a.txt', name: '../escape.txt' }), 400);
  await t.ops.trash({ paths: ['a.txt'] });
  await status(t.ops.copy({ paths: ['a.txt'], to: TRASH_NAME }), 400);
  const inTrash = (await fs.readdir(path.join(t.root, TRASH_NAME)))[0];
  await status(t.ops.rename({ path: `${TRASH_NAME}/${inTrash}`, name: 'x' }), 400);
  assert.deepEqual(await fs.readdir(t.outside), ['secret.txt'], 'nothing written outside');
});

await test('复制粘贴：同一文件夹得到“名称 副本.ext”“名称 副本 2.ext”；文件夹整体复制；不能复制到自身', async () => {
  const t = await env({ 'r.md': 'R', 'proj/a.py': 'print(1)', 'proj/sub/b.txt': 'b', 'dest': null });
  let r = await t.ops.copy({ paths: ['r.md'], to: '' }); assert.equal(r.done[0].to, 'r 副本.md');
  r = await t.ops.copy({ paths: ['r.md'], to: '' }); assert.equal(r.done[0].to, 'r 副本 2.md');
  r = await t.ops.copy({ paths: ['proj', 'r.md'], to: 'dest' });
  assert.deepEqual(r.done.map(item => item.to), ['dest/proj', 'dest/r.md']);
  assert.equal(await t.read('dest/proj/sub/b.txt'), 'b'); assert.equal(await t.read('proj/a.py'), 'print(1)', 'source kept');
  await status(t.ops.copy({ paths: ['proj'], to: 'proj/sub' }), 400);
  r = await t.ops.copy({ paths: ['proj'], to: '' }); assert.equal(r.done[0].to, 'proj 副本', 'folders get no fake extension');
});

await test('复制超过上限：明确报 413，什么都不复制', async () => {
  const t = await env({ 'big/a': 'x'.repeat(600), 'big/b': 'x'.repeat(600), 'dest': null }, { copyBytes: 1000, copyEntries: 100 });
  await status(t.ops.copy({ paths: ['big'], to: 'dest' }), 413);
  assert.deepEqual(await fs.readdir(path.join(t.root, 'dest')), []);
});

await test('剪切粘贴（移动）：同名冲突默认不动并报告；选“保留两者”得到“名称 (2)”；同一文件夹不变', async () => {
  const t = await env({ 'a.txt': 'new', 'f/a.txt': 'old', 'f/keep': 'k', 'g': null });
  let r = await t.ops.move({ paths: ['a.txt', 'f/keep'], to: 'f' });
  assert.deepEqual(r.conflicts, ['a.txt']); assert.deepEqual(r.done, []);
  assert.equal(await t.read('a.txt'), 'new', 'conflicting item not moved');
  r = await t.ops.move({ paths: ['a.txt'], to: 'f', conflict: 'rename' });
  assert.equal(r.done[0].to, 'f/a (2).txt'); assert.equal(await t.read('f/a.txt'), 'old');
  r = await t.ops.move({ paths: ['f'], to: 'g' }); assert.equal(r.done[0].to, 'g/f'); assert.equal(await t.read('g/f/keep'), 'k');
  r = await t.ops.move({ paths: ['g'], to: 'g/f' }); assert.equal(r.failed[0].status, 400, 'not into itself');
});

await test('重命名：非法名称、已存在、回收站保留名被拒绝；只改大小写可以', async () => {
  const t = await env({ 'a.txt': 'A', 'b.txt': 'B' });
  for (const bad of ['', '  ', '.', '..', 'x/y', 'x\\y', TRASH_NAME, 'a'.repeat(256)]) await status(t.ops.rename({ path: 'a.txt', name: bad }), 400);
  await status(t.ops.rename({ path: 'a.txt', name: 'b.txt' }), 409);
  let r = await t.ops.rename({ path: 'a.txt', name: ' 报告.txt ' }); assert.equal(r.to, '报告.txt'); assert.equal(await t.read('报告.txt'), 'A');
  // Case-only renames are meaningful on the Linux deployment filesystem, but this test also runs on
  // case-insensitive developer volumes (for example, default macOS APFS), where B.txt is the same entry.
  let caseSensitive = true;
  try { const probe = await fs.open(path.join(t.root, 'b.TXT'), 'wx'); await probe.close(); await fs.unlink(path.join(t.root, 'b.TXT')); }
  catch (error) { if (error.code === 'EEXIST') caseSensitive = false; else throw error; }
  if (caseSensitive) { r = await t.ops.rename({ path: 'b.txt', name: 'B.txt' }); assert.equal(r.to, 'B.txt'); }
  else assert.equal(await t.read('b.txt'), 'B');
  await status(t.ops.rename({ path: 'missing.txt', name: 'x' }), 404);
});

await test('打包下载：嵌套文件夹、中文名、空文件夹；用独立的 zip 解析器校验内容和 CRC', async () => {
  const t = await env({ '数据/结果.csv': 'a,b\n1,2\n', '数据/子目录/图.txt': 'x'.repeat(50_000), '数据/空': null, 'README.md': '# hi' });
  const archive = await t.ops.zip(['数据', 'README.md']);
  assert.equal(archive.filename, 'workspace-2项.zip');
  const sink = new PassThrough(); const chunks = []; sink.on('data', chunk => chunks.push(chunk));
  await archive.write(sink); sink.end();
  const file = path.join(t.base, 'out.zip'); await fs.writeFile(file, Buffer.concat(chunks));
  const check = execFileSync('python3', ['-I', '-c', `import zipfile,sys,json
z=zipfile.ZipFile(sys.argv[1]); bad=z.testzip()
print(json.dumps({"bad":bad,"names":sorted(z.namelist()),"csv":z.read("数据/结果.csv").decode(),"big":len(z.read("数据/子目录/图.txt"))}))`, file], { encoding: 'utf8' });
  const result = JSON.parse(check);
  assert.equal(result.bad, null, 'CRC ok');
  assert.deepEqual(result.names, ['README.md', '数据/', '数据/子目录/', '数据/子目录/图.txt', '数据/空/', '数据/结果.csv']);
  assert.equal(result.csv, 'a,b\n1,2\n'); assert.equal(result.big, 50_000);
  const single = await t.ops.zip(['数据']); assert.equal(single.filename, '数据.zip');
  return result;
});

await test('打包超过上限：在发送任何内容前报 413', async () => {
  const t = await env({ 'd/a': 'x'.repeat(800), 'd/b': 'x'.repeat(800) }, { zipBytes: 1000 });
  await status(t.ops.zip(['d']), 413);
});

await test('并发：同一文件同时删除和移动，只有一个成功，另一个明确失败，内容不丢', async () => {
  const t = await env({ 'x.txt': 'X', 'to': null });
  const [trashed, moved] = await Promise.all([t.ops.trash({ paths: ['x.txt'] }), t.ops.move({ paths: ['x.txt'], to: 'to' })]);
  assert.equal(trashed.done.length + moved.done.length, 1);
  assert.equal(trashed.failed.length + moved.failed.length, 1); assert.equal([...trashed.failed, ...moved.failed][0].status, 404);
  const list = await t.ops.listTrash();
  assert.ok(list.items.length === 1 || (await t.read('to/x.txt')) === 'X');
});

const summary = { kind: 'file operations (backend module, temporary workspace)', date: new Date().toISOString(), node: process.version,
  passed: results.filter(r => r.pass).length, failed: results.filter(r => !r.pass).length, tests: results };
if (out) await fs.writeFile(out, JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
process.exit(summary.failed ? 1 : 0);
