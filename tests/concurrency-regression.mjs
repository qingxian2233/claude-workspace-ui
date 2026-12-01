// Concurrency regressions for the two v1.3.0 review findings (backend/chat-bridge.mjs, scripted fake CLI,
// real child processes, no model). Usage: node tests/concurrency-regression.mjs [results.json]
//   A. same-uuid submissions: one real attempt shared by all concurrent requests; failures are never acked as success
//   B. delete vs first send / start / initialize / handoff / reopen: no orphan or overlapping writer, counts stay right
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { createChatBridge } from '../backend/chat-bridge.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
delete process.env.CLAUDE_CONFIG_DIR;   // tests use a temporary HOME; never the real Claude config
const FAKE = path.join(here, 'fixtures', 'fake-claude.mjs');
await fs.chmod(FAKE, 0o755).catch(() => {});
const out = process.argv[2];
const results = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const settle = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, code: error.code, error: error.message }));

class FakeSocket extends EventEmitter {
  readyState = 1; bufferedAmount = 0; frames = [];
  send(text) { this.frames.push(JSON.parse(text)); }
  close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.closeCode = code; this.closeReason = reason; this.emit('close', code, reason); }
  request(data) { this.emit('message', Buffer.from(JSON.stringify(data))); }
  async waitFor(predicate, timeout = 8000, label = 'frame') {
    const start = Date.now();
    for (;;) { const found = this.frames.find(predicate); if (found) return found; if (Date.now() - start > timeout) throw new Error('timeout waiting for ' + label); await sleep(20); }
  }
}

async function env(options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-conc-'));
  const root = await fs.realpath(await fs.mkdir(path.join(base, 'workspace'), { recursive: true }).then(() => path.join(base, 'workspace')));
  const home = path.join(base, 'home'); await fs.mkdir(home, { recursive: true });
  const logFile = path.join(base, 'fake.jsonl'); await fs.writeFile(logFile, '');
  process.env.HOME = home; process.env.FAKE_LOG = logFile;
  for (const key of ['FAKE_EXIT_DELAY_MS', 'FAKE_INIT_DELAY_MS', 'FAKE_CRASH_ONCE']) delete process.env[key];
  process.env.FAKE_EXIT_DELAY_MS = '300';
  Object.assign(process.env, options.env || {});
  const hooks = { onSpawn: null };
  const resolvePath = options.resolvePath || (async relative => { const real = await fs.realpath(path.resolve(root, relative || '.')); if (!real.startsWith(root)) throw new Error('outside'); return real; });
  const bridge = createChatBridge({ root, resolvePath, claudePath: FAKE, homeDir: home, idleMs: 60_000, maxProcesses: options.maxProcesses || 6,
    controlTimeoutMs: 4000, initTimeoutMs: 6000, stopGraceMs: 2000, killWaitMs: 1500,
    spawnImpl: (file, args, opts) => { const child = nodeSpawn(file, args, opts); hooks.onSpawn?.(child, args); return child; } });
  const log = async () => (await fs.readFile(logFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const conv = (extra = {}) => ({ id: crypto.randomUUID(), kind: 'chat', name: 't', directory: '', model: 'default', permissionMode: 'default', claudeSessionId: crypto.randomUUID(), started: false, createdAt: new Date().toISOString(), ...extra });
  const open = async c => { const ws = new FakeSocket(); await bridge.attach(ws, c); await ws.waitFor(f => f.type === 'synced', 8000, 'synced'); return ws; };
  const pidsFor = async tid => (await log()).filter(e => e.event === 'spawn' && e.tid === tid).map(e => e.pid);
  const inputsFor = async uuid => (await log()).filter(e => e.event === 'input' && e.type === 'user' && e.uuid === uuid).length;
  // Writers of one transcript must never overlap: [spawn, exit] intervals are disjoint.
  const assertNoOverlap = async tid => {
    const events = await log();
    const spans = events.filter(e => e.event === 'spawn' && e.tid === tid).map(e => ({ pid: e.pid, mode: e.mode, start: e.time, end: (events.find(x => x.event === 'exit' && x.pid === e.pid) || { time: alive(e.pid) ? Infinity : e.time }).time }));
    spans.sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) assert.ok(spans[i].start >= spans[i - 1].end, `writers overlap: ${JSON.stringify(spans)}`);
    return spans;
  };
  return { base, root, home, bridge, log, conv, open, hooks, pidsFor, inputsFor, assertNoOverlap };
}
async function waitResult(ws, count = 1, timeout = 15000) {
  const start = Date.now();
  while (ws.frames.filter(f => f.type === 'sdk' && f.message.type === 'result').length < count) { if (Date.now() - start > timeout) throw new Error('timeout result'); await sleep(25); }
}
async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    if (detail?.skipped) { results.push({ test: name, pass: true, skipped: true, ms: Date.now() - started, reason: detail.skipped }); console.log('SKIP ', name, '—', detail.skipped); return; }
    results.push({ test: name, pass: true, ms: Date.now() - started, ...(detail ? { detail } : {}) }); console.log('PASS ', name);
  }
  catch (error) { results.push({ test: name, pass: false, ms: Date.now() - started, error: error.stack?.split('\n').slice(0, 3).join(' | ') }); console.log('FAIL ', name, '\n    ', error.message.split('\n')[0]); }
}
// After a deletion: nothing of that transcript may be alive or start later, and the bridge counts are clean.
async function assertGone(t, c, sinceTime, label) {
  for (const pid of await t.pidsFor(c.claudeSessionId)) assert.ok(!alive(pid), `${label}: pid ${pid} still alive after forget resolved`);
  assert.equal(t.bridge.processCount, 0, `${label}: processCount`);
  assert.equal(t.bridge.runtimeCount, 0, `${label}: hidden runtime left`);
  await sleep(1200);
  const late = (await t.log()).filter(e => e.event === 'spawn' && e.tid === c.claudeSessionId && e.time > sinceTime);
  assert.equal(late.length, 0, `${label}: a process started after the deletion`);
  assert.throws(() => t.bridge.runtime(c), /已删除/, `${label}: deleted conversation can be revived`);
  await t.bridge.shutdown();
  assert.equal(t.bridge.processCount, 0);
}

/* ───────── A. same-uuid submissions ───────── */
await test('A1 新运行时：两个连接同时提交同一 uuid → 只写入一次，两个确认都成功且一致', async () => {
  const t = await env();
  const c = t.conv(); const [w1, w2] = [await t.open(c), await t.open(c)];
  const uuid = crypto.randomUUID();
  const message = { type: 'user', uuid, text: '同一条消息', attachments: [] };
  w1.request(message); w2.request(message);
  const [a1, a2] = [await w1.waitFor(f => f.type === 'ack' && f.uuid === uuid), await w2.waitFor(f => f.type === 'ack' && f.uuid === uuid)];
  assert.ok(a1.ok && a2.ok, 'both acknowledged');
  assert.deepEqual([a1.duplicate, a2.duplicate].sort(), [false, true]);
  await waitResult(w1);
  assert.equal(await t.inputsFor(uuid), 1, 'CLI received the message once');
  // The direct API behaves the same with three concurrent callers (the reviewer's reproduction).
  const uuid2 = crypto.randomUUID(); const rt = t.bridge.runtime(c);
  const replies = await Promise.all([rt.sendUser({ uuid: uuid2, text: 'x' }), rt.sendUser({ uuid: uuid2, text: 'x' }), rt.sendUser({ uuid: uuid2, text: 'x' })]);
  assert.deepEqual(replies.map(r => r.duplicate).sort(), [false, true, true]);
  await waitResult(w1, 2); assert.equal(await t.inputsFor(uuid2), 1);
  await t.bridge.shutdown();
  return { acks: [a1, a2].map(a => ({ ok: a.ok, duplicate: a.duplicate })), cliInputs: 1 };
});

await test('A2 已预热运行时：附件校验期间同 uuid 重试，原请求失败 → 所有等待者都失败；之后同 uuid 正确重试成功', async () => {
  let entered, release; const enteredPromise = new Promise(r => { entered = r; }); const gate = new Promise(r => { release = r; });
  let calls = 0;
  const t = await env({ resolvePath: async () => { calls++; if (calls === 1) { entered(); await gate; throw new Error('fixture: attachment has disappeared'); } throw new Error('unexpected'); } });
  const c = t.conv(); const rt = t.bridge.runtime(c);
  await rt.scanTranscriptUuids();
  const uuid = crypto.randomUUID(); const message = { uuid, text: '带附件', attachments: [{ name: 'gone.txt', path: 'gone.txt' }] };
  const first = settle(rt.sendUser(message));
  await enteredPromise;
  const retry = settle(rt.sendUser(message));
  await sleep(50);
  release();
  const [r1, r2] = await Promise.all([first, retry]);
  assert.equal(r1.ok, false); assert.equal(r2.ok, false, 'retry must not be acknowledged while the original fails');
  assert.equal(r1.code, 'bad_attachment'); assert.equal(r2.code, 'bad_attachment');
  assert.equal(rt.accepted.has(uuid), false);
  assert.equal((await t.pidsFor(c.claudeSessionId)).length, 0, 'no CLI started');
  const ws = await t.open(c);
  const again = await rt.sendUser({ uuid, text: '带附件（改正后）', attachments: [] });
  assert.equal(again.duplicate, false, 'the same uuid can be retried after a failure');
  await waitResult(ws); assert.equal(await t.inputsFor(uuid), 1);
  await t.bridge.shutdown();
  return { original: r1.code, retry: r2.code, later: again };
});

await test('A3 CLI 启动/初始化期间同 uuid 重试，启动失败 → 两者同样失败；之后同 uuid 重试成功、只写一次', async () => {
  const marker = path.join(os.tmpdir(), 'cw-crash-once-' + crypto.randomUUID()); await fs.writeFile(marker, '1');
  const t = await env({ env: { FAKE_CRASH_ONCE: marker } });
  const c = t.conv(); const rt = t.bridge.runtime(c);
  const uuid = crypto.randomUUID(); const message = { uuid, text: '启动会失败一次' };
  let retry;
  t.hooks.onSpawn = () => { t.hooks.onSpawn = null; retry = settle(rt.sendUser(message)); };   // retried while the CLI is starting
  const first = await settle(rt.sendUser(message));
  const second = await retry;
  assert.equal(first.ok, false); assert.equal(second.ok, false);
  assert.match(first.error, /one-time crash/); assert.equal(second.error, first.error, 'waiters get the real (same) failure');
  const ws = await t.open(c);
  const later = await rt.sendUser(message);
  assert.equal(later.duplicate, false);
  await waitResult(ws); assert.equal(await t.inputsFor(uuid), 1);
  await t.bridge.shutdown();
  return { failure: first.error };
});

await test('A4 原请求成功但确认丢失，用原 uuid 重试 → 不再写入，返回真实的 duplicate 成功', async () => {
  const t = await env();
  const c = t.conv(); const ws = await t.open(c); const uuid = crypto.randomUUID();
  ws.request({ type: 'user', uuid, text: '确认丢失', attachments: [] });
  await ws.waitFor(f => f.type === 'ack' && f.uuid === uuid);
  ws.close(1006);                                  // the browser never saw that ack
  const ws2 = await t.open(c);
  ws2.request({ type: 'user', uuid, text: '确认丢失', attachments: [] });
  const ack = await ws2.waitFor(f => f.type === 'ack' && f.uuid === uuid);
  assert.equal(ack.ok, true); assert.equal(ack.duplicate, true);
  await waitResult(ws2); await sleep(200);
  assert.equal(await t.inputsFor(uuid), 1);
  await t.bridge.shutdown();
});

/* ───────── B. delete vs. start / send ───────── */
await test('B1 首次提交与删除并发：删除插在历史扫描处（审核复现）→ 发送失败，无进程，计数正确', async () => {
  const t = await env();
  const c = t.conv(); const rt = t.bridge.runtime(c);
  const sending = settle(rt.sendUser({ uuid: crypto.randomUUID(), text: '[slow 3] 删除时的消息' }));
  await t.bridge.forget(c); const at = Date.now();
  const result = await sending;
  assert.equal(result.ok, false); assert.equal(result.code, 'deleted');
  await assertGone(t, c, at, 'scan');
  return { send: result.code };
});

await test('B2 删除插在启动前（附件读取中）→ 不会启动 CLI', async () => {
  let entered, release; const enteredPromise = new Promise(r => { entered = r; }); const gate = new Promise(r => { release = r; });
  const t = await env({ resolvePath: async relative => { entered(); await gate; return path.join(os.tmpdir(), relative); } });
  await fs.writeFile(path.join(os.tmpdir(), 'cw-note.txt'), 'x');
  const c = t.conv(); const rt = t.bridge.runtime(c);
  const sending = settle(rt.sendUser({ uuid: crypto.randomUUID(), text: 'x', attachments: [{ name: 'note', path: 'cw-note.txt' }] }));
  await enteredPromise;
  const forgetting = t.bridge.forget(c);
  release();
  await forgetting; const at = Date.now();
  assert.equal((await sending).code, 'deleted');
  assert.equal((await t.pidsFor(c.claudeSessionId)).length, 0, 'no CLI was started');
  await assertGone(t, c, at, 'before-start');
});

await test('B3 删除插在 CLI 刚启动时（initialize 之前）→ 删除返回时进程已退出', async () => {
  const t = await env({ env: { FAKE_INIT_DELAY_MS: '600' } });
  const c = t.conv(); const rt = t.bridge.runtime(c);
  let forgetting;
  t.hooks.onSpawn = () => { t.hooks.onSpawn = null; forgetting = t.bridge.forget(c); };
  const sending = settle(rt.sendUser({ uuid: crypto.randomUUID(), text: 'x' }));
  while (!forgetting) await sleep(5);
  await forgetting; const at = Date.now();
  assert.equal((await sending).code, 'deleted');
  assert.equal((await t.pidsFor(c.claudeSessionId)).length, 1);
  await assertGone(t, c, at, 'spawn');
});

await test('B4 删除插在初始化中 → 删除返回时进程已退出，消息没有写入', async () => {
  const t = await env({ env: { FAKE_INIT_DELAY_MS: '1200' } });
  const c = t.conv(); const rt = t.bridge.runtime(c); const uuid = crypto.randomUUID();
  const sending = settle(rt.sendUser({ uuid, text: 'x' }));
  while (!(await t.pidsFor(c.claudeSessionId)).length) await sleep(10);
  await sleep(200);
  await t.bridge.forget(c); const at = Date.now();
  assert.equal((await sending).code, 'deleted');
  assert.equal(await t.inputsFor(uuid), 0, 'message never written');
  await assertGone(t, c, at, 'initialize');
});

await test('B5 生成中删除 → 进程停止并退出；同一 shutdown 统计为 0', async () => {
  const t = await env();
  const c = t.conv(); const ws = await t.open(c);
  ws.request({ type: 'user', uuid: crypto.randomUUID(), text: '[slow 6] 正在生成', attachments: [] });
  await ws.waitFor(f => f.type === 'sdk' && f.message.type === 'stream_event');
  await t.bridge.forget(c); const at = Date.now();
  assert.equal(ws.closeCode, 1008, 'client told the conversation was deleted');
  await assertGone(t, c, at, 'generating');
});

await test('B6 删除释放的容量真实可用（上限 1）：删除后另一对话能立即启动', async () => {
  const t = await env({ maxProcesses: 1 });
  const a = t.conv(); const wa = await t.open(a);
  wa.request({ type: 'user', uuid: crypto.randomUUID(), text: '[slow 6] A', attachments: [] });
  await wa.waitFor(f => f.type === 'sdk' && f.message.type === 'stream_event');
  await t.bridge.forget(a);
  const b = t.conv(); const wb = await t.open(b);
  wb.request({ type: 'user', uuid: crypto.randomUUID(), text: 'B', attachments: [] });
  const ack = await wb.waitFor(f => f.type === 'ack');
  assert.equal(ack.ok, true, 'capacity freed: ' + ack.error);
  await waitResult(wb);
  assert.equal(t.bridge.processCount, 1);
  await t.bridge.shutdown(); assert.equal(t.bridge.processCount, 0);
});

/* ───────── B. delete vs. reopen / handoff ───────── */
await test('B7 删除与重新打开同一历史并发 → 单一写入者（顺序进行或明确冲突），旧运行时不残留', async () => {
  const t = await env({ env: { FAKE_EXIT_DELAY_MS: '800' } });
  const tid = crypto.randomUUID();
  const c1 = t.conv({ claudeSessionId: tid }); const w1 = await t.open(c1);
  w1.request({ type: 'user', uuid: crypto.randomUUID(), text: 'first', attachments: [] }); await waitResult(w1);
  const oldPid = (await t.pidsFor(tid))[0];
  const forgetting = t.bridge.forget(c1);
  const c2 = t.conv({ claudeSessionId: tid, started: true });          // reopened from history: new conversation object
  const w2 = await t.open(c2);
  w2.request({ type: 'user', uuid: crypto.randomUUID(), text: 'reopened', attachments: [] });
  await forgetting;
  assert.ok(!alive(oldPid), 'the deleted conversation\'s process has exited when the deletion returns');
  const ack = await w2.waitFor(f => f.type === 'ack');
  if (ack.ok) await waitResult(w2);
  const spans = await t.assertNoOverlap(tid);
  assert.ok(ack.ok || /另一个 Claude 进程|external/.test(ack.error), 'either sequential or an explicit conflict: ' + ack.error);
  assert.equal(t.bridge.runtimeCount, 1, 'only the reopened conversation\'s runtime remains');
  await t.bridge.shutdown(); assert.equal(t.bridge.processCount, 0);
  return { reopenedAck: ack.ok ? 'ok' : ack.error, writers: spans.length };
});

// simultaneous: deletion marks the conversation first → the in-flight handoff is refused before any terminal starts
// terminal-started: deletion requested after the terminal Claude has spawned → the handoff wins, deletion is refused (409)
for (const order of ['simultaneous', 'terminal-started']) {
  await test(`B8 删除与终端交接并发（${order}）→ 只有一个成功，另一个明确冲突，无孤儿、无重叠`, async () => {
    if (order === 'terminal-started' && process.platform !== 'linux') return { skipped: 'This race verifies external writer detection through Linux /proc.' };
    const t = await env({ env: { FAKE_EXIT_DELAY_MS: '500' } });
    const c = t.conv(); const ws = await t.open(c);
    ws.request({ type: 'user', uuid: crypto.randomUUID(), text: 'hi', attachments: [] }); await waitResult(ws);
    let terminal = null; let started = 0; let lateRemoval = null;
    const startTerminal = async tid => {
      started++; terminal = nodeSpawn(FAKE, ['--resume', tid], { cwd: t.root, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
      await sleep(300);
      if (order === 'terminal-started') lateRemoval = settle(t.bridge.forget(c));
      return 'term-1';
    };
    let handoff, removal;
    if (order === 'simultaneous') [handoff, removal] = await Promise.all([settle(t.bridge.handoffToTerminal(c, startTerminal)), settle(t.bridge.forget(c))]);
    else { handoff = await settle(t.bridge.handoffToTerminal(c, startTerminal)); removal = await lateRemoval; }
    if (handoff.ok) {
      assert.equal(removal.ok, false); assert.equal(removal.code, 'terminal_writer');
      assert.equal(t.bridge.status(c).writer, 'terminal', 'conversation kept, owned by the terminal');
      assert.doesNotThrow(() => t.bridge.runtime(c), 'a refused deletion leaves the conversation usable');
      terminal.kill('SIGHUP'); await sleep(400);
    } else {
      assert.equal(removal.ok, true); assert.equal(handoff.code, 'deleted'); assert.equal(started, 0, 'no terminal started for a deleted conversation');
    }
    if (order === 'terminal-started') assert.ok(handoff.ok, 'the handoff that already started its terminal wins');
    await t.assertNoOverlap(c.claudeSessionId);
    await t.bridge.shutdown(); assert.equal(t.bridge.processCount, 0);
    return { handoff: handoff.ok ? 'ok' : handoff.code, delete: removal.ok ? 'ok' : removal.code };
  });
}

await test('B9 服务关闭与启动并发 → 关闭返回时无存活进程，之后的发送被明确拒绝', async () => {
  const t = await env({ env: { FAKE_INIT_DELAY_MS: '800' } });
  const c = t.conv(); const rt = t.bridge.runtime(c);
  const sending = settle(rt.sendUser({ uuid: crypto.randomUUID(), text: 'x' }));
  while (!(await t.pidsFor(c.claudeSessionId)).length) await sleep(10);
  await t.bridge.shutdown();
  for (const pid of await t.pidsFor(c.claudeSessionId)) assert.ok(!alive(pid), 'no process survives shutdown');
  assert.equal(t.bridge.processCount, 0);
  assert.equal((await sending).ok, false);
  const after = await settle(rt.sendUser({ uuid: crypto.randomUUID(), text: 'y' }));
  assert.equal(after.code, 'shutting_down');
});

const summary = { kind: 'concurrency regressions (backend module + scripted fake CLI, real child processes)', realClaudeUsed: false,
  date: new Date().toISOString(), node: process.version, passed: results.filter(r => r.pass && !r.skipped).length,
  skipped: results.filter(r => r.skipped).length, failed: results.filter(r => !r.pass).length, tests: results };
if (out) await fs.writeFile(out, JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed} passed, ${summary.skipped} skipped, ${summary.failed} failed`);
process.exit(summary.failed ? 1 : 0);
