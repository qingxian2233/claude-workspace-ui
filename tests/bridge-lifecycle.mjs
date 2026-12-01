// Backend lifecycle tests for backend/chat-bridge.mjs with a scripted fake CLI (no model, no subscription).
// Usage: node tests/bridge-lifecycle.mjs [results.json]
// Each test owns a temporary HOME / workspace, so nothing touches ~/.claude.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { createChatBridge } from '../backend/chat-bridge.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
delete process.env.CLAUDE_CONFIG_DIR;   // tests use a temporary HOME; never the real Claude config
const FAKE = path.join(here, 'fixtures', 'fake-claude.mjs');
await fs.chmod(FAKE, 0o755).catch(() => {});   // spawned directly as the `claude` executable
const out = process.argv[2];
const results = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

class FakeSocket extends EventEmitter {
  readyState = 1; bufferedAmount = 0; frames = [];
  send(text) { this.frames.push(JSON.parse(text)); }
  close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.closeCode = code; this.closeReason = reason; this.emit('close', code, reason); }
  request(data) { this.emit('message', Buffer.from(JSON.stringify(data))); }
  async waitFor(predicate, timeout = 8000, label = 'frame') {
    const start = Date.now();
    for (;;) {
      const found = this.frames.find(predicate);
      if (found) return found;
      if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${label}; last frames: ${this.frames.slice(-4).map(f => f.type + (f.message ? ':' + f.message.type : '')).join(', ')}`);
      await sleep(25);
    }
  }
  text() { // assistant text as the browser would assemble it from full assistant messages
    return this.frames.filter(f => f.type === 'sdk' && f.message.type === 'assistant').flatMap(f => f.message.message.content).filter(b => b.type === 'text').map(b => b.text).join('\n');
  }
}

async function env(name, options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-bridge-'));
  const root = path.join(base, 'workspace'); const home = path.join(base, 'home');
  await fs.mkdir(root, { recursive: true }); await fs.mkdir(home, { recursive: true });
  const logFile = path.join(base, 'fake.jsonl'); await fs.writeFile(logFile, '');
  process.env.HOME = home; process.env.FAKE_LOG = logFile;
  for (const key of ['FAKE_EXIT_DELAY_MS', 'FAKE_REJECT_MODES', 'FAKE_HANG_MODES', 'FAKE_DELAY_MODES', 'FAKE_DELAY_MS', 'FAKE_VERSION_FAIL_FILE', 'FAKE_VERSION_HANG_MS']) delete process.env[key];
  Object.assign(process.env, options.env || {});
  const realRoot = await fs.realpath(root);
  const resolvePath = async relative => { const full = path.resolve(realRoot, relative || '.'); const real = await fs.realpath(full); if (!real.startsWith(realRoot)) throw new Error('outside'); return real; };
  const bridge = createChatBridge({ root: realRoot, resolvePath, claudePath: options.claudePath || FAKE, homeDir: home, idleMs: 60_000,
    controlTimeoutMs: options.controlTimeoutMs || 4000, stopGraceMs: options.stopGraceMs || 4000, maxProcesses: options.maxProcesses || 6,
    terminalAlive: options.terminalAlive || (async () => false), ...(options.bridge || {}) });
  const log = async () => (await fs.readFile(logFile, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const conv = (extra = {}) => ({ id: crypto.randomUUID(), kind: 'chat', name: 't', directory: '', model: 'default', permissionMode: 'default', claudeSessionId: crypto.randomUUID(), started: false, createdAt: new Date().toISOString(), ...extra });
  const open = async (c, cursor) => { const ws = new FakeSocket(); await bridge.attach(ws, c, cursor); await ws.waitFor(f => f.type === 'synced', 8000, 'synced'); return ws; };
  return { base, root: realRoot, home, bridge, log, conv, open, name };
}
async function send(ws, text, extra = {}) {
  const uuid = extra.uuid || crypto.randomUUID();
  ws.request({ type: 'user', uuid, text, attachments: extra.attachments || [] });
  const ack = await ws.waitFor(f => f.type === 'ack' && f.uuid === uuid && !ws.frames.slice(0, ws.frames.indexOf(f)).includes(f), 10000, 'ack ' + text);
  return { uuid, ack };
}
const waitResult = (ws, count = 1, timeout = 15000) => ws.waitFor(() => ws.frames.filter(f => f.type === 'sdk' && f.message.type === 'result').length >= count, timeout, `result #${count}`);
async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    if (detail?.skipped) { results.push({ test: name, pass: true, skipped: true, ms: Date.now() - started, reason: detail.skipped }); console.log('SKIP ', name, '—', detail.skipped); return; }
    results.push({ test: name, pass: true, ms: Date.now() - started, ...(detail ? { detail } : {}) }); console.log('PASS ', name);
  }
  catch (error) { results.push({ test: name, pass: false, ms: Date.now() - started, error: error.stack?.split('\n').slice(0, 3).join(' | ') || String(error) }); console.log('FAIL ', name, '\n   ', error.message); }
}

/* ── REVIEW.md P1: missing CLI must not crash the host ── */
await test('CLI 不存在：宿主不退出，转成会话级错误，能力检测给出原因', async () => {
  const t = await env('missing', { claudePath: '/nonexistent/claude-review-missing' });
  const caps = await t.bridge.capabilities();
  assert.equal(caps.chat, false); assert.match(caps.reason, /找不到 Claude Code/);
  const ws = await t.open(t.conv());
  const { ack } = await send(ws, 'hello');
  assert.equal(ack.ok, false); assert.match(ack.error, /找不到 Claude Code|ENOENT/);
  const state = [...ws.frames].reverse().find(f => f.type === 'state').state;
  assert.equal(state.process, 'none'); assert.ok(state.error);
  // A second conversation on the same host still gets a clean error, i.e. the process survived.
  const ws2 = await t.open(t.conv()); const second = await send(ws2, 'again'); assert.equal(second.ack.ok, false);
  return { reason: caps.reason, ackError: ack.error };
});

/* ── v1.5.1: a failed `claude --version` check at boot no longer disables chat until a restart ── */
await test('开机时 Claude Code 检查失败：返回原因并可重试；后台自动重试成功后对话恢复，不需要重启服务', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-version-')); const counter = path.join(base, 'fails'); await fs.writeFile(counter, '2');
  const logs = [];
  const t = await env('version-retry', { env: { FAKE_VERSION_FAIL_FILE: counter }, bridge: { versionRetryMs: [300, 300, 300], log: line => logs.push(line) } });
  const first = await t.bridge.capabilities();
  assert.equal(first.chat, false); assert.equal(first.retryable, true); assert.ok(first.retryInMs >= 1000 || first.retryInMs > 0);
  assert.match(first.reason, /启动失败（退出码 1）：simulated --version failure/);
  const deadline = Date.now() + 8000; let caps = first;
  while (Date.now() < deadline && caps.chat !== true) { await sleep(150); caps = await t.bridge.capabilities(); }
  assert.equal(caps.chat, true, 'recovered without a restart: ' + JSON.stringify(caps));
  assert.ok(logs.some(line => /claude --version failed \(check 1/.test(line)), 'failure logged with details');
  assert.ok(logs.some(line => /available again .*after 2 failed check/.test(line)), 'recovery logged: ' + logs.join(' | '));
  // A conversation works normally afterwards.
  const ws = await t.open(t.conv()); const { ack } = await send(ws, 'after recovery'); assert.ok(ack.ok); await waitResult(ws);
  await t.bridge.shutdown();
  return { first: first.reason, logs };
});

await test('检查超时：说明是超时；“立即重试”（recheck）马上重新检查，成功后保留结果', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-version-')); const counter = path.join(base, 'fails'); await fs.writeFile(counter, '1');
  const t = await env('version-timeout', { env: { FAKE_VERSION_FAIL_FILE: counter, FAKE_VERSION_HANG_MS: '3000' }, bridge: { versionTimeoutMs: 600, versionRetryMs: [60_000], log: () => {} } });
  const first = await t.bridge.capabilities();
  assert.equal(first.chat, false); assert.match(first.reason, /秒内没有响应/);
  assert.ok(first.retryInMs > 30_000, 'next automatic check is far away');
  assert.equal((await t.bridge.capabilities()).chat, false, 'without recheck the back-off is respected');
  const now = await t.bridge.capabilities({ recheck: true });
  assert.equal(now.chat, true, 'recheck runs the check again now');
  assert.equal((await t.bridge.capabilities({ recheck: true })).chat, true, 'a success is kept');
  await t.bridge.shutdown();
  return { timeout: first.reason };
});

/* ── REVIEW.md P1: one writer per transcript ── */
await test('同一 transcript 两条记录并发发送：只启动一个 CLI 进程', async () => {
  const t = await env('dup');
  const shared = crypto.randomUUID();
  const a = t.conv({ claudeSessionId: shared }); const b = t.conv({ claudeSessionId: shared });
  const [wa, wb] = await Promise.all([t.open(a), t.open(b)]);
  const [ra, rb] = await Promise.all([send(wa, '第一条'), send(wb, '第二条')]);
  assert.ok(ra.ack.ok && rb.ack.ok);
  await waitResult(wa, 2);
  const spawns = (await t.log()).filter(e => e.event === 'spawn' && e.tid === shared);
  assert.equal(spawns.length, 1, `spawns: ${spawns.length}`);
  await t.bridge.shutdown();
  return { spawns: spawns.length, pid: spawns[0].pid };
});

await test('停止会等待旧进程真正退出（FAKE_EXIT_DELAY_MS=1500）', async () => {
  const t = await env('stop', { env: { FAKE_EXIT_DELAY_MS: '1500' } });
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, 'hi'); await waitResult(ws);
  const pid = (await t.log()).find(e => e.event === 'spawn').pid;
  const before = Date.now(); await t.bridge.stop(c); const after = Date.now();
  const exit = (await t.log()).find(e => e.event === 'exit' && e.pid === pid);
  assert.ok(exit, 'fake CLI logged exit'); assert.ok(!alive(pid), 'old pid gone when stop() resolves');
  assert.ok(exit.time <= after, 'exit happened before stop() resolved');
  assert.ok(after - before >= 1200, `stop waited ${after - before} ms`);
  assert.equal(t.bridge.status(c).process, 'none');
  return { waitedMs: after - before, pid };
});

await test('网页→终端交接：旧进程退出后才启动终端写入者；收回时终端退出后才重启网页进程', async () => {
  if (process.platform !== 'linux') return { skipped: 'This verifies external writer detection through Linux /proc.' };
  const t = await env('handoff', { env: { FAKE_EXIT_DELAY_MS: '1200' } });
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, 'hi'); await waitResult(ws);
  let terminal = null;
  const terminalId = await t.bridge.handoffToTerminal(c, async tid => {
    terminal = spawn(FAKE, ['--resume', tid], { cwd: t.root, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    await sleep(300); return 'term-1';
  });
  assert.equal(terminalId, 'term-1');
  const events = await t.log();
  const webSpawn = events.find(e => e.event === 'spawn' && e.mode === 'print');
  const webExit = events.find(e => e.event === 'exit' && e.pid === webSpawn.pid);
  const termSpawn = events.find(e => e.event === 'spawn' && e.mode === 'interactive');
  assert.ok(webExit && termSpawn && webExit.time <= termSpawn.time, 'web writer exited before terminal writer started');
  assert.equal(t.bridge.status(c).writer, 'terminal');
  // While the terminal writes, the web refuses to start a second writer.
  const blocked = await send(ws, 'should be refused');
  assert.equal(blocked.ack.ok, false); assert.match(blocked.ack.error, /终端/);
  await t.bridge.reclaimFromTerminal(c, async () => { terminal.kill('SIGHUP'); });
  assert.equal(t.bridge.status(c).writer, 'web');
  const ws2 = await t.open(c);
  const resumed = await send(ws2, '回到网页'); assert.ok(resumed.ack.ok); await waitResult(ws2);
  const after = await t.log();
  const termExit = after.find(e => e.event === 'exit' && e.pid === termSpawn.pid);
  const webAgain = after.filter(e => e.event === 'spawn' && e.mode === 'print')[1];
  assert.ok(termExit && webAgain && termExit.time <= webAgain.time, 'terminal writer exited before web restarted');
  assert.ok(webAgain.args.includes('--resume'), 'web resumed the same transcript');
  await t.bridge.shutdown();
  return { webExit: webExit.time, termSpawn: termSpawn.time, termExit: termExit.time, webRestart: webAgain.time };
});

await test('外部进程正在写同一 transcript（终端里 claude --resume）：网页拒绝启动第二个写入者', async () => {
  if (process.platform !== 'linux') return { skipped: 'This verifies external writer detection through Linux /proc.' };
  const t = await env('external');
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, 'create transcript'); await waitResult(ws); await t.bridge.stop(c);
  const outsider = spawn(FAKE, ['--resume', c.claudeSessionId], { cwd: t.root, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  await sleep(400);
  const refused = await send(ws, 'second writer?');
  assert.equal(refused.ack.ok, false); assert.match(refused.ack.error, /另一个 Claude 进程/);
  outsider.kill('SIGTERM'); await sleep(300);
  const ok = await send(ws, 'now alone'); assert.ok(ok.ack.ok);
  await waitResult(ws, 2); await t.bridge.shutdown();
  return { refused: refused.ack.error };
});

await test('外部写入者识别不把 tmux 服务器算进去（否则收回时会结束所有终端）', async () => {
  const t = await env('procfs');
  const proc = path.join(t.base, 'proc'); const tid = crypto.randomUUID();
  const fakeProc = async (pid, argv, comm) => { await fs.mkdir(path.join(proc, String(pid)), { recursive: true }); await fs.writeFile(path.join(proc, String(pid), 'cmdline'), argv.join('\0') + '\0'); await fs.writeFile(path.join(proc, String(pid), 'comm'), comm + '\n'); };
  await fakeProc(4101, ['tmux', '-L', 'claude-workspace', 'new-session', '-d', '-s', 'cw-x', '/usr/local/bin/claude', '--resume', tid], 'tmux: server');
  await fakeProc(4102, ['/usr/bin/tmux', '-L', 'claude-workspace', 'new-session', '/usr/local/bin/claude', '--resume', tid], 'tmux: client');
  await fakeProc(4103, ['/usr/local/bin/claude', '--resume', tid], 'claude');
  await fakeProc(4104, ['/usr/local/bin/claude', '--resume', crypto.randomUUID()], 'claude');
  const bridge = createChatBridge({ root: t.root, resolvePath: async r => r, claudePath: FAKE, homeDir: t.home, procDir: proc });
  const writers = await bridge.externalWriters(tid);
  assert.deepEqual(writers, [4103]);
  return { writers };
});

await test('工作目录被删除：返回会话级错误，其他会话正常', async () => {
  const t = await env('cwd');
  await fs.mkdir(path.join(t.root, 'gone'));
  const c = t.conv({ directory: 'gone' }); const ws = await t.open(c);
  await fs.rm(path.join(t.root, 'gone'), { recursive: true });
  const { ack } = await send(ws, 'hi');
  assert.equal(ack.ok, false); assert.match(ack.error, /工作文件夹不存在/);
  const other = await t.open(t.conv()); const fine = await send(other, 'still fine'); assert.ok(fine.ack.ok); await waitResult(other);
  await t.bridge.shutdown();
  return { error: ack.error };
});

await test('启动后立即异常退出：错误带 stderr，busy 清除，宿主存活', async () => {
  const t = await env('crash');
  await fs.mkdir(path.join(t.root, 'crash-on-start'));
  const c = t.conv({ directory: 'crash-on-start' }); const ws = await t.open(c);
  const { ack } = await send(ws, 'hi');
  assert.equal(ack.ok, false); assert.match(ack.error, /simulated crash/);
  const status = t.bridge.status(c); assert.equal(status.activity, 'idle'); assert.equal(status.process, 'none'); assert.ok(status.error);
  return { error: ack.error };
});

await test('消息去重：同一 uuid 重发只写入一次；服务重启后靠 transcript 去重', async () => {
  const t = await env('dedupe');
  const c = t.conv(); const ws = await t.open(c);
  const uuid = crypto.randomUUID();
  const first = await send(ws, '只发一次', { uuid }); assert.ok(first.ack.ok && !first.ack.duplicate);
  ws.request({ type: 'user', uuid, text: '只发一次', attachments: [] });
  const second = await ws.waitFor(f => f.type === 'ack' && f.uuid === uuid && f.duplicate === true, 5000, 'duplicate ack');
  await waitResult(ws); await t.bridge.shutdown();
  // A fresh bridge (= server restart) still recognises the uuid from the transcript.
  const restarted = createChatBridge({ root: t.root, resolvePath: async r => path.resolve(t.root, r), claudePath: FAKE, homeDir: t.home });
  const ws2 = new FakeSocket(); await restarted.attach(ws2, { ...c, started: true }); await ws2.waitFor(f => f.type === 'synced');
  ws2.request({ type: 'user', uuid, text: '只发一次', attachments: [] });
  const third = await ws2.waitFor(f => f.type === 'ack' && f.uuid === uuid, 5000, 'ack after restart');
  assert.equal(third.duplicate, true);
  const inputs = (await t.log()).filter(e => e.event === 'input' && e.uuid === uuid);
  assert.equal(inputs.length, 1, `CLI received the message ${inputs.length} times`);
  await restarted.shutdown();
  return { duplicateAck: second.duplicate, afterRestart: third.duplicate, cliInputs: inputs.length };
});

await test('断线重连游标：生成中途按 seq 续传，无缺口、无重复；新连接拿到快照+缓冲', async () => {
  const t = await env('cursor');
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, '[slow 2] 游标测试');
  await ws.waitFor(() => ws.frames.filter(f => f.type === 'sdk' && f.message.type === 'stream_event').length > 4, 5000, 'some stream');
  const cut = Math.max(...ws.frames.filter(f => f.seq).map(f => f.seq));
  const epoch = ws.frames.find(f => f.type === 'hello').epoch;
  ws.close(1006); // simulated network loss
  await sleep(600);
  const resumed = new FakeSocket(); await t.bridge.attach(resumed, c, { epoch, after: cut });
  const fresh = new FakeSocket(); await t.bridge.attach(fresh, c, {});
  await waitResult(resumed); await waitResult(fresh);
  assert.equal(resumed.frames.find(f => f.type === 'hello').resume, true);
  const seqs = resumed.frames.filter(f => f.seq).map(f => f.seq);
  assert.equal(seqs[0], cut + 1, 'continues right after the cursor');
  assert.equal(new Set(seqs).size, seqs.length, 'no duplicate events');
  for (let i = 1; i < seqs.length; i++) assert.equal(seqs[i], seqs[i - 1] + 1, 'no gap');
  assert.equal(fresh.frames.find(f => f.type === 'hello').resume, false);
  assert.ok(fresh.frames.some(f => f.type === 'history'), 'fresh client got a history snapshot');
  const full = fresh.text(); assert.match(full, /第 10 行/);
  // Stale cursor (other epoch) falls back to a full snapshot instead of silently missing events.
  const stale = new FakeSocket(); await t.bridge.attach(stale, c, { epoch: 'deadbeef', after: 3 }); await stale.waitFor(f => f.type === 'synced');
  assert.equal(stale.frames.find(f => f.type === 'hello').resume, false);
  // Snapshot = transcript before this process started + buffered events; together they hold the full reply.
  assert.ok(stale.frames.some(f => f.type === 'history'), 'stale client gets a history frame');
  assert.match(stale.text(), /第 10 行/, 'stale client sees the whole reply');
  await t.bridge.shutdown();
  return { cut, replayed: seqs.length, firstReplayed: seqs[0] };
});

await test('权限切换被 CLI 拒绝：返回失败，后端仍为原值', async () => {
  const t = await env('reject', { env: { FAKE_REJECT_MODES: 'plan' } });
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, 'start process'); await waitResult(ws);
  ws.request({ type: 'control', requestId: 'r1', op: 'set_permission_mode', value: 'plan' });
  const result = await ws.waitFor(f => f.type === 'control_result' && f.requestId === 'r1');
  assert.equal(result.ok, false); assert.match(result.error, /拒绝|simulated rejection/);
  assert.equal(result.state.permissionMode, 'default'); assert.equal(c.permissionMode, 'default');
  ws.request({ type: 'control', requestId: 'r2', op: 'set_permission_mode', value: 'acceptEdits' });
  const okResult = await ws.waitFor(f => f.type === 'control_result' && f.requestId === 'r2');
  assert.equal(okResult.ok, true); assert.equal(c.permissionMode, 'acceptEdits');
  await t.bridge.shutdown();
  return { rejected: result.error };
});

await test('权限切换超时：报告超时并保留原值；迟到的确认按真实值更新', async () => {
  const t = await env('hang', { env: { FAKE_HANG_MODES: 'dontAsk', FAKE_DELAY_MODES: 'acceptEdits', FAKE_DELAY_MS: '2000' }, controlTimeoutMs: 1200 });
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, 'start'); await waitResult(ws);
  ws.request({ type: 'control', requestId: 'h1', op: 'set_permission_mode', value: 'dontAsk' });
  const result = await ws.waitFor(f => f.type === 'control_result' && f.requestId === 'h1', 5000);
  assert.equal(result.ok, false); assert.match(result.error, /没有确认/);
  assert.equal(c.permissionMode, 'default');
  // FAKE_DELAY_MODES=acceptEdits answers after 2 s: reported as timeout first, then the late success wins.
  ws.request({ type: 'control', requestId: 'late', op: 'set_permission_mode', value: 'acceptEdits' });
  const late = await ws.waitFor(f => f.type === 'control_result' && f.requestId === 'late', 5000);
  assert.equal(late.ok, false); assert.equal(c.permissionMode, 'default');
  await ws.waitFor(f => f.type === 'state' && f.state.permissionMode === 'acceptEdits', 5000, 'late confirmation state');
  assert.equal(c.permissionMode, 'acceptEdits');
  ws.request({ type: 'control', requestId: 'h2', op: 'set_model', value: 'not-in-catalog' });
  const bad = await ws.waitFor(f => f.type === 'control_result' && f.requestId === 'h2');
  assert.equal(bad.ok, false);
  await t.bridge.shutdown();
  return { timeout: result.error };
});

await test('无进程时切换权限：由后端保存并确认，下次启动用命令行参数生效', async () => {
  const t = await env('offline-mode');
  const c = t.conv(); const ws = await t.open(c);
  ws.request({ type: 'control', requestId: 'o1', op: 'set_permission_mode', value: 'plan' });
  const result = await ws.waitFor(f => f.type === 'control_result' && f.requestId === 'o1');
  assert.equal(result.ok, true); assert.equal(c.permissionMode, 'plan');
  await send(ws, 'go'); await waitResult(ws);
  const spawnArgs = (await t.log()).find(e => e.event === 'spawn').args;
  assert.equal(spawnArgs[spawnArgs.indexOf('--permission-mode') + 1], 'plan');
  await t.bridge.shutdown();
  return { args: spawnArgs.join(' ') };
});

await test('等待中的授权：断线后新连接仍能看到并作答，只作用于本会话', async () => {
  const t = await env('perm');
  const a = t.conv(); const b = t.conv();
  const wa = await t.open(a); const wb = await t.open(b);
  await send(wa, '[tool from-a.txt]');
  const request = await wa.waitFor(f => f.type === 'permission_request', 8000);
  wa.close(1006);
  await send(wb, 'B 正常对话'); await waitResult(wb);
  assert.ok(!wb.frames.some(f => f.type === 'permission_request'), 'B never sees A\'s request');
  const wa2 = await t.open(a);
  const state = [...wa2.frames].reverse().find(f => f.type === 'state').state;
  assert.equal(state.pending.length, 1); assert.equal(state.pending[0].requestId, request.requestId);
  wa2.request({ type: 'permission', requestId: request.requestId, decision: 'allow' });
  await waitResult(wa2);
  await fs.access(path.join(t.root, 'from-a.txt'));
  await t.bridge.shutdown();
  return { requestId: request.requestId };
});

await test('AskUserQuestion：按问题作答，不当作“允许工具”', async () => {
  const t = await env('ask');
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, '[ask]');
  const request = await ws.waitFor(f => f.type === 'permission_request');
  assert.equal(request.kind, 'question');
  ws.request({ type: 'permission', requestId: request.requestId, decision: 'answer', answers: { '用哪种格式导出结果？': 'JSON' } });
  await waitResult(ws);
  assert.match(ws.text(), /你选择了 JSON/);
  const resolved = ws.frames.find(f => f.type === 'permission_resolved'); assert.equal(resolved.decision, 'answer');
  await t.bridge.shutdown();
});

await test('停止生成后可继续：本轮标记为已停止，会话保留', async () => {
  const t = await env('interrupt');
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, '[slow 4] 要被打断');
  await ws.waitFor(() => ws.frames.filter(f => f.type === 'sdk' && f.message.type === 'stream_event').length > 3);
  ws.request({ type: 'interrupt' });
  await waitResult(ws);
  assert.equal(t.bridge.status(c).lastTurn, 'stopped');
  const next = await send(ws, '继续'); assert.ok(next.ack.ok); await waitResult(ws, 2);
  assert.equal(t.bridge.status(c).lastTurn, 'completed');
  const spawns = (await t.log()).filter(e => e.event === 'spawn').length; assert.equal(spawns, 1, 'same process continued');
  await t.bridge.shutdown();
});

await test('进程上限：空闲进程先真正退出再让出名额；全忙时明确拒绝', async () => {
  const t = await env('capacity', { maxProcesses: 2, env: { FAKE_EXIT_DELAY_MS: '800' } });
  const [a, b, c, d] = [t.conv(), t.conv(), t.conv(), t.conv()];
  const wa = await t.open(a); await send(wa, 'A idle'); await waitResult(wa);
  const wb = await t.open(b); await send(wb, '[slow 6] B busy');
  const wc = await t.open(c); const sc = await send(wc, '[slow 6] C busy'); assert.ok(sc.ack.ok);
  const events = await t.log();
  const aPid = events.find(e => e.event === 'spawn' && e.tid === a.claudeSessionId).pid;
  const aExit = events.find(e => e.event === 'exit' && e.pid === aPid);
  const cSpawn = events.find(e => e.event === 'spawn' && e.tid === c.claudeSessionId);
  assert.ok(aExit && aExit.time <= cSpawn.time, 'A exited before C took its slot');
  const wd = await t.open(d); const sd = await send(wd, 'D');
  assert.equal(sd.ack.ok, false); assert.match(sd.ack.error, /上限/);
  assert.equal(t.bridge.processCount, 2);
  await t.bridge.shutdown();
  return { evicted: aPid, refused: sd.ack.error };
});

await test('附件：超过 10 个或不在工作区时明确报错（不再静默截断/跳过）', async () => {
  const t = await env('attach');
  const c = t.conv(); const ws = await t.open(c);
  const many = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, path: path.join(t.root, `f${i}`) }));
  const tooMany = await send(ws, 'x', { attachments: many }); assert.equal(tooMany.ack.ok, false); assert.match(tooMany.ack.error, /最多/);
  const outside = await send(ws, 'x', { attachments: [{ name: 'passwd', path: '/etc/passwd' }] }); assert.equal(outside.ack.ok, false); assert.match(outside.ack.error, /不在工作区/);
  const escape = await send(ws, 'x', { attachments: [{ name: 'passwd', path: '../../etc/passwd' }] }); assert.equal(escape.ack.ok, false); assert.match(escape.ack.error, /不在工作区/);
  const missing = await send(ws, 'x', { attachments: [{ name: 'gone.txt', path: 'gone.txt' }] }); assert.equal(missing.ack.ok, false); assert.match(missing.ack.error, /无法读取/);
  await fs.writeFile(path.join(t.root, 'note.txt'), 'hi');
  const good = await send(ws, '看附件', { attachments: [{ name: 'note.txt', path: 'note.txt' }] }); assert.ok(good.ack.ok);
  const absolute = await send(ws, '绝对路径也可', { attachments: [{ name: 'note.txt', path: path.join(t.root, 'note.txt') }] }); assert.ok(absolute.ack.ok);
  await waitResult(ws); await t.bridge.shutdown();
});

await test('对话思考强度（含 max）：经 Claude Code 确认后生效；进程重启后自动重新应用', async () => {
  const t = await env('effort');
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, 'hi'); await waitResult(ws);
  ws.request({ type: 'control', requestId: 'e1', op: 'set_effort', value: 'max' });
  const result = await ws.waitFor(f => f.type === 'control_result' && f.requestId === 'e1');
  assert.equal(result.ok, true); assert.equal(result.state.effortLevel, 'max'); assert.equal(c.effortLevel, 'max');
  ws.request({ type: 'control', requestId: 'e2', op: 'set_effort', value: 'ultra' });
  assert.equal((await ws.waitFor(f => f.type === 'control_result' && f.requestId === 'e2')).ok, false);
  await t.bridge.stop(c);
  const ws2 = await t.open(c); await send(ws2, 'again'); await waitResult(ws2);
  const flags = (await t.log()).filter(e => e.event === 'flag');
  assert.equal(flags.length, 2, 'applied once live and once after the restart'); assert.ok(flags.every(e => e.effort === 'max'));
  await t.bridge.shutdown();
  return { flags: flags.length };
});

/* ── v1.4.1 review R2: the effort shown must be the one Claude Code reports in force (get_settings.applied.effort) ── */
// The fake CLI's own answer: the last applied effort it reported, and its flag layer (like the real CLI,
// apply_flag_settings {effortLevel:null} gives a built-in 'medium', not the saved default).
const lastApplied = async t => (await t.log()).filter(e => e.event === 'applied').at(-1)?.effort ?? null;
const effortEnv = async (name, defaultEffort = 'low') => {
  const t = await env(name);
  await fs.mkdir(path.join(t.home, '.claude'), { recursive: true });
  await fs.writeFile(path.join(t.home, '.claude', 'settings.json'), JSON.stringify({ effortLevel: defaultEffort }));
  return t;
};
// Latest state the page received on this socket (what the browser shows).
const shown = ws => [...ws.frames].reverse().find(f => f.type === 'state')?.state || {};
const control = async (ws, op, value) => { const requestId = crypto.randomUUID(); ws.request({ type: 'control', requestId, op, value }); return ws.waitFor(f => f.type === 'control_result' && f.requestId === requestId, 8000, 'control ' + op); };

await test('R2 思考强度 · 运行且空闲（默认 low）：max 生效；跟随默认回到 low，并由 CLI 确认', async () => {
  const t = await effortEnv('effort-idle');
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, 'hi'); await waitResult(ws);
  assert.equal(shown(ws).effectiveEffort, 'low', 'the saved default (not high) right after start');
  const max = await control(ws, 'set_effort', 'max');
  assert.equal(max.ok, true); assert.equal(max.state.effectiveEffort, 'max'); assert.equal(await lastApplied(t), 'max');
  const back = await control(ws, 'set_effort', null);
  assert.equal(back.ok, true);
  assert.equal(back.state.effortLevel, null); assert.equal(back.state.effortAfterRestart, false);
  assert.equal(back.state.effectiveEffort, 'low', 'the saved default, not max and not the built-in medium');
  assert.equal(await lastApplied(t), 'low', 'CLI get_settings.applied.effort');
  await t.bridge.shutdown();
  return { afterMax: 'max', afterFollowDefault: back.state.effectiveEffort, cliApplied: await lastApplied(t) };
});

await test('R2 思考强度 · 正在生成：切换不打断生成，确认值来自 CLI', async () => {
  const t = await effortEnv('effort-busy', 'medium');
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, '[slow 2] long answer');
  await ws.waitFor(() => t.bridge.status(c).activity === 'generating', 5000, 'generating');
  const max = await control(ws, 'set_effort', 'max');
  assert.equal(max.ok, true); assert.equal(max.state.effectiveEffort, 'max'); assert.equal(await lastApplied(t), 'max');
  assert.equal(t.bridge.status(c).activity, 'generating', 'still generating after the change');
  const back = await control(ws, 'set_effort', null);
  assert.equal(back.state.effectiveEffort, 'medium'); assert.equal(await lastApplied(t), 'medium');
  await waitResult(ws);
  const interrupts = (await t.log()).filter(e => e.event === 'input' && e.subtype === 'interrupt');
  assert.equal(interrupts.length, 0, 'no interrupt was sent');
  const result = ws.frames.find(f => f.type === 'sdk' && f.message.type === 'result');
  assert.notEqual(result.message.subtype, 'error_during_execution');
  await t.bridge.shutdown();
  return { interrupts: interrupts.length, during: 'generating', effective: back.state.effectiveEffort };
});

await test('R2 思考强度 · 进程尚未启动：只记录选择，不显示为已生效；启动后由 CLI 确认', async () => {
  const t = await effortEnv('effort-cold', 'low');
  const c = t.conv(); const ws = await t.open(c);
  const stored = await control(ws, 'set_effort', 'xhigh');
  assert.equal(stored.ok, true); assert.equal(stored.state.effortLevel, 'xhigh'); assert.equal(stored.state.effectiveEffort, null, 'nothing is in force without a process');
  await send(ws, 'hi'); await waitResult(ws);
  assert.equal(shown(ws).effectiveEffort, 'xhigh'); assert.equal(await lastApplied(t), 'xhigh');
  // Follow-default chosen while stopped: the next start uses the default and applies no flag.
  await t.bridge.stop(c);
  assert.equal(shown(ws).process, 'none'); assert.equal(shown(ws).effectiveEffort, null, 'cleared when the process exits');
  const cleared = await control(ws, 'set_effort', null);
  assert.equal(cleared.state.effortLevel, null); assert.equal(cleared.state.effectiveEffort, null);
  const flagsBefore = (await t.log()).filter(e => e.event === 'flag').length;
  const ws2 = await t.open(c); await send(ws2, 'again'); await waitResult(ws2);
  assert.equal(shown(ws2).effectiveEffort, 'low'); assert.equal(await lastApplied(t), 'low');
  assert.equal((await t.log()).filter(e => e.event === 'flag').length, flagsBefore, 'no flag for “follow default”');
  await t.bridge.shutdown();
  return { stored: 'xhigh', afterStart: 'xhigh', afterDefaultRestart: 'low' };
});

await test('R2 思考强度 · 重启后：选择重新应用；换模型后默认未知时显示“下次启动后跟随默认”', async () => {
  const t = await effortEnv('effort-restart', 'low');
  const c = t.conv(); const ws = await t.open(c);
  await send(ws, 'hi'); await waitResult(ws);
  await control(ws, 'set_effort', 'max');
  await t.bridge.stop(c);
  const ws2 = await t.open(c); await send(ws2, 'again'); await waitResult(ws2);
  assert.equal(shown(ws2).effectiveEffort, 'max'); assert.equal(await lastApplied(t), 'max');
  // Another model in this process: the default it started with no longer applies, so no fake “default”.
  const model = await control(ws2, 'set_model', 'sonnet'); assert.equal(model.ok, true);
  const back = await control(ws2, 'set_effort', null);
  assert.equal(back.ok, true); assert.equal(back.state.effortLevel, null);
  assert.equal(back.state.effortAfterRestart, true);
  assert.equal(back.state.effectiveEffort, await lastApplied(t), 'shows what the CLI still applies');
  assert.equal(back.state.effectiveEffort, 'max');
  await t.bridge.stop(c);
  const ws3 = await t.open(c); await send(ws3, 'third'); await waitResult(ws3);
  const after = shown(ws3);
  assert.equal(after.effortAfterRestart, false); assert.equal(after.effectiveEffort, 'low'); assert.equal(await lastApplied(t), 'low');
  await t.bridge.shutdown();
  return { restartReapplied: 'max', afterModelChange: back.state.effectiveEffort, afterNextStart: after.effectiveEffort };
});

await test('对话的上下文与费用：进程运行时由该进程提供；未运行时明确说明', async () => {
  const t = await env('inspect');
  const c = t.conv(); const ws = await t.open(c);
  await assert.rejects(t.bridge.inspect(c, 'context'), /没有在运行/);
  await send(ws, 'hi'); await waitResult(ws);
  const context = await t.bridge.inspect(c, 'context'); assert.equal(context.totalTokens, 15000);
  const cost = await t.bridge.inspect(c, 'cost'); assert.match(cost.text, /Total cost/);
  await t.bridge.shutdown();
});

await test('关闭服务：所有子进程退出后才返回', async () => {
  const t = await env('shutdown', { env: { FAKE_EXIT_DELAY_MS: '700' } });
  const conversations = [t.conv(), t.conv(), t.conv()];
  for (const c of conversations) { const ws = await t.open(c); await send(ws, 'hi'); await waitResult(ws); }
  const pids = (await t.log()).filter(e => e.event === 'spawn').map(e => e.pid);
  await t.bridge.shutdown();
  assert.ok(pids.every(pid => !alive(pid)), 'no child left');
  return { pids };
});

const summary = { kind: 'fake-cli lifecycle (backend only)', date: new Date().toISOString(), node: process.version, realClaudeUsed: false,
  passed: results.filter(r => r.pass && !r.skipped).length, skipped: results.filter(r => r.skipped).length, failed: results.filter(r => !r.pass).length, tests: results };
if (out) await fs.writeFile(out, JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed} passed, ${summary.skipped} skipped, ${summary.failed} failed`);
process.exit(summary.failed ? 1 : 0);
