// Claude Workspace — structured chat bridge.
//
// One Claude Code process per conversation, driven with the documented headless protocol:
//   claude -p --input-format stream-json --output-format stream-json --verbose
//          --include-partial-messages --replay-user-messages --permission-prompt-tool stdio
// Protocol facts were verified against Claude Code 2.1.316 (see docs/CHAT_API.md).
//
// Identities (docs/SESSION_MODEL.md):
//   conversation  stable web id (server sessions.json, kind 'chat'); 1:1 with a transcript
//   transcript    Claude Code session id (claudeSessionId, ~/.claude/projects/…/<id>.jsonl)
//   runtime       this module's per-transcript state; outlives browser connections
//   process       one `claude -p` child of a runtime; at most one per transcript (single writer)
//   client        one browser WebSocket; only watches a runtime
//
// Security model
// - The browser never writes raw stream-json or control requests. It can only send: user text
//   (+ workspace attachments), a decision for a pending permission/question, interrupt, and
//   set_model / set_permission_mode (allow-list; bypassPermissions refused).
// - The child inherits the server environment unchanged, so it uses the same Claude login
//   (~/.claude, subscription OAuth) and the same loopback proxy as terminal sessions. No API key,
//   no --bare, and no proxy override: DIRECT egress stays impossible exactly as before.
// - Account isolation is unchanged: this runs inside each account's own workspace container.
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { readPage, slimMessage } from './chat-history.mjs';

export const CHAT_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'];
// Per-conversation thinking effort (session-only flag layer, so 'max' is allowed here).
export const CHAT_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const FORWARD_TYPES = new Set(['system', 'stream_event', 'assistant', 'user', 'result', 'active_goal', 'rate_limit_event', 'tool_progress']);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ATTACHMENTS = 10;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class ChatError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

export function createChatBridge({ root, resolvePath, claudePath = '/usr/local/bin/claude', homeDir = os.homedir(),
  idleMs = 20 * 60_000, maxProcesses = 6, maxImageBytes = 5 * 1024 * 1024, maxBufferBytes = 512 * 1024,
  controlTimeoutMs = 15_000, initTimeoutMs = 30_000, stopGraceMs = 5_000, killWaitMs = 3_000,
  versionTimeoutMs = 30_000, versionRetryMs = [5_000, 10_000, 30_000, 60_000], log = (...args) => console.error(...args),
  spawnImpl = nodeSpawn, procDir = '/proc', terminalAlive = async () => false, configDir,
  onPersist = () => {}, onStatus = () => {} }) {
  const runtimes = new Map();            // transcript id → Runtime
  const retiring = new Set();            // runtimes being deleted: still counted until their process has exited
  const deleting = new WeakSet();        // conversations whose deletion is in progress (revertible on conflict)
  const deleted = new WeakSet();         // conversations that were deleted: never start or attach again
  const locks = new Map();               // key → promise chain (per-transcript serialisation)
  let shuttingDown = false;
  // Lock order (never taken in the opposite direction, so no deadlock): 'open:<tid>' → 't:<tid>' → 'spawn'.
  //   open:<tid>  open-or-create a conversation for a transcript; deletion of that conversation
  //   t:<tid>     every change of the writer: start, stop-for-delete, terminal handoff and reclaim
  //   spawn       account-wide capacity check + spawn
  const allRuntimes = () => [...runtimes.values(), ...retiring];
  let catalogCache = null;
  const projectsDir = path.join(configDir || path.join(homeDir, '.claude'), 'projects');   // transcripts live under Claude Code's config dir
  const encodeDir = dir => dir.replace(/[^A-Za-z0-9]/g, '-');
  const rootKey = encodeDir(root);
  const stripAnsi = value => String(value).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

  // Capability probe: a missing or broken CLI makes chat unavailable with a real reason.
  // Can Claude Code run at all (`claude --version`)? Checked when the service starts. A success is kept; a
  // failure is NOT: it is checked again after a short back-off — in the background and on the next request —
  // so a check that failed at boot (cold disk, every container starting at once) no longer disables chat until
  // the service is restarted.
  const version = { info: null, inflight: null, failures: 0, retryAt: 0, timer: null };
  function runVersionCheck() {
    if (version.inflight) return version.inflight;
    const started = Date.now();
    version.inflight = new Promise(resolve => {
      try {
        execFile(claudePath, ['--version'], { timeout: versionTimeoutMs }, (error, stdout, stderr) => {
          if (error) resolve({ ok: false, reason: versionReason(error, stderr), detail: { code: error.code ?? null, signal: error.signal ?? null, killed: Boolean(error.killed), stderr: String(stderr || '').trim().slice(0, 500) } });
          else resolve({ ok: true, version: String(stdout).trim().split(/\s+/)[0] });
        });
      } catch (error) { resolve({ ok: false, reason: spawnReason(error), detail: { code: error.code ?? null } }); }
    }).then(info => {
      info.ms = Date.now() - started; info.checkedAt = Date.now();
      const failedBefore = version.info && !version.info.ok;
      version.info = info; version.inflight = null; clearTimeout(version.timer);
      if (info.ok) {
        if (failedBefore) log(`[chat] Claude Code is available again (${info.version}, ${info.ms} ms, after ${version.failures} failed check(s)).`);
        version.failures = 0; version.retryAt = 0;
      } else {
        const delay = versionRetryMs[Math.min(version.failures, versionRetryMs.length - 1)];
        version.failures++; version.retryAt = Date.now() + delay;
        log(`[chat] claude --version failed (check ${version.failures}, ${info.ms} ms): ${info.reason} ${JSON.stringify(info.detail)}; retrying in ${delay / 1000} s.`);
        version.timer = setTimeout(() => { runVersionCheck(); }, delay); version.timer.unref?.();
      }
      return info;
    });
    return version.inflight;
  }
  // The last result, re-checked when it is a failure whose back-off has passed. recheck: a failure is checked
  // again now (the page's 重试 button).
  function versionInfo({ recheck = false } = {}) {
    if (version.info?.ok) return Promise.resolve(version.info);
    if (version.inflight) return version.inflight;
    if (version.info && !recheck && Date.now() < version.retryAt) return Promise.resolve(version.info);
    return runVersionCheck();
  }
  function versionReason(error, stderr) {
    if (error.code === 'ENOENT' || error.code === 'EACCES') return spawnReason(error);
    if (error.killed || error.signal) return `Claude Code 在 ${Math.round(versionTimeoutMs / 1000)} 秒内没有响应（服务器刚开机、很忙时可能出现）。`;
    const output = String(stderr || '').trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);
    return `Claude Code 启动失败（退出码 ${error.code ?? '未知'}）` + (output ? `：${output}` : '，没有错误输出。');
  }
  runVersionCheck();
  function spawnReason(error) {
    if (error?.code === 'ENOENT') return `找不到 Claude Code 可执行文件（${claudePath}）。`;
    if (error?.code === 'EACCES') return `没有权限运行 Claude Code（${claudePath}）。`;
    return `无法运行 Claude Code：${error?.message || error}`;
  }

  function lock(key, fn) {
    const previous = locks.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    locks.set(key, tail);
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
    return run;
  }

  class Runtime {
    constructor(conv, { probe = false } = {}) {
      this.tid = conv.claudeSessionId; this.conv = conv; this.probe = probe;
      this.epoch = crypto.randomUUID().slice(0, 8);
      this.child = null; this.process = 'none'; this.activity = 'idle'; this.lastTurn = null; this.error = null;
      this.writer = conv.terminalSessionId ? 'terminal' : 'web';
      this.seq = 0; this.events = []; this.eventsBytes = 0; this.baseSeq = 0; this.baseOffset = Infinity;
      this.clients = new Set(); this.pending = new Map(); this.waiters = new Map(); this.lateControls = new Map();
      // uuid → promise of the real submission result, registered before the first await (see sendUser).
      this.accepted = new Map(); this.submissions = new Map(); this.scanPromise = null; this.disposed = false;
      this.catalog = null; this.goal = null; this.resolvedModel = null; this.stderr = '';
      // Thinking effort as Claude Code reports it (get_settings.applied.effort), never a planned value.
      this.effectiveEffort = null; this.defaultEffort = null; this.defaultEffortModel = null; this.effortAfterRestart = false;
      this.idleTimer = null; this.rebaseTimer = null; this.startPromise = null; this.exitPromise = null; this.stopRequested = false;
      this.lastUsed = Date.now(); this.opChain = Promise.resolve();
    }
    get state() {
      return { process: this.process, activity: this.activity, lastTurn: this.lastTurn, writer: this.writer,
        terminalSessionId: this.conv.terminalSessionId || null, error: this.error,
        model: this.conv.model || 'default', resolvedModel: this.resolvedModel, permissionMode: this.conv.permissionMode || 'default', effortLevel: this.conv.effortLevel || null,
        effectiveEffort: this.effectiveEffort, effortAfterRestart: this.effortAfterRestart,
        goal: this.goal, pending: [...this.pending.values()].map(item => item.public), pid: this.child?.pid || null };
    }
    summary() {
      return { process: this.process, activity: this.activity, lastTurn: this.lastTurn, writer: this.writer,
        pending: this.pending.size, error: this.error?.message || null, model: this.conv.model || 'default',
        permissionMode: this.conv.permissionMode || 'default', updatedAt: this.conv.updatedAt || this.conv.createdAt };
    }
    changed() {
      if (this.probe) return;
      const frame = JSON.stringify({ type: 'state', state: this.state });
      for (const client of this.clients) if (client.synced) sendRaw(client, frame);
      onStatus(this.conv.id, this.summary());
    }
    // Every frame that changes the conversation's content carries a sequence number and is kept
    // so that a reconnecting browser can continue from its last seq without gaps or repeats.
    emit(frame, kind = 'other') {
      this.seq += 1;
      const text = JSON.stringify({ ...frame, seq: this.seq });
      this.events.push({ seq: this.seq, text, kind });
      this.eventsBytes += text.length;
      for (const client of this.clients) if (client.synced) sendRaw(client, text);
    }
    rebase(offset) {
      this.events = []; this.eventsBytes = 0; this.baseSeq = this.seq; this.baseOffset = offset;
    }
    compactStream() {
      // Finished messages no longer need token deltas: the complete assistant messages are kept.
      const kept = this.events.filter(event => event.kind !== 'stream');
      this.events = kept; this.eventsBytes = kept.reduce((sum, event) => sum + event.text.length, 0);
    }
    touch(persist = false) { this.conv.updatedAt = Date.now(); this.lastUsed = Date.now(); if (persist) onPersist(); }

    // Re-checked after every await on the start/send paths: a deleted conversation never starts a process.
    assertAlive() {
      if (this.disposed || deleted.has(this.conv) || deleting.has(this.conv)) throw new ChatError(410, '这段对话已删除或正在删除。', 'deleted');
      if (shuttingDown) throw new ChatError(503, '工作区服务正在关闭。', 'shutting_down');
    }

    /* ── process lifecycle ── */
    async ensureStarted() {
      this.assertAlive();
      if (this.writer !== 'web') await this.refreshWriter();
      this.assertAlive();
      if (this.writer === 'terminal') throw new ChatError(409, '这段对话正在原生终端中进行。请先在对话页“收回到对话”，再从网页发送。', 'terminal_writer');
      if (this.writer === 'transferring') throw new ChatError(409, '正在交接这段对话，请稍候。', 'transferring');
      if (this.child && this.process === 'running') return;
      // Starts share the per-transcript lock with terminal handoff, so the two can never overlap.
      if (!this.startPromise) this.startPromise = lock('t:' + this.tid, async () => {
        this.assertAlive();
        if (this.writer !== 'web') throw new ChatError(409, '这段对话正在原生终端中进行。', 'terminal_writer');
        if (this.child && this.process === 'running') return;
        await this.start();
      }).finally(() => { this.startPromise = null; });
      return this.startPromise;
    }
    async start() {
      if (this.process === 'stopping') await this.waitExit(stopGraceMs + 2 * killWaitMs);
      this.process = 'starting'; this.error = null; this.stopRequested = false; this.changed();
      try {
        const others = await externalWriters(this.tid, this.child?.pid);
        this.assertAlive();
        if (others.length) throw new ChatError(409, `另一个 Claude 进程（PID ${others.join(', ')}）正在写入这段对话，网页不会同时启动第二个写入者。`, 'external_writer');
        const cwd = path.join(root, this.conv.directory || '');
        let stat = null; try { stat = await fsp.stat(cwd); } catch { /* reported below */ }
        if (!stat?.isDirectory()) throw new ChatError(409, `工作文件夹不存在：/workspace${this.conv.directory ? '/' + this.conv.directory : ''}。可以新建同名文件夹，或删除这段对话。`, 'cwd_missing');
        // Capacity check and spawn are serialised account-wide so two starts cannot both take the last slot.
        await lock('spawn', async () => {
          this.assertAlive();
          await ensureCapacity(this);
          this.assertAlive();
          const file = await findTranscript(this.tid);
          const started = Boolean(this.conv.started || file);
          let size = 0; if (file) { try { size = (await fsp.stat(file)).size; } catch { /* new */ } }
          this.rebase(size);
          const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
            '--replay-user-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', this.conv.permissionMode || 'default'];
          if (this.conv.model && this.conv.model !== 'default') args.push('--model', this.conv.model);
          args.push(started ? '--resume' : '--session-id', this.tid);
          this.assertAlive();
          await this.spawnChild(args, cwd);
        });
        const response = await this.control('initialize', {}, initTimeoutMs);
        this.catalog = mergeCatalog(this.catalog, {
          commands: (response.commands || []).map(({ name, description, argumentHint, builtin, aliases }) => ({ name, description, argumentHint, builtin, aliases })),
          models: (response.models || []).map(({ value, displayName, description, resolvedModel }) => ({ value, displayName, description, resolvedModel })),
          subscriptionType: response.account?.subscriptionType,
        });
        catalogCache = mergeCatalog(catalogCache, this.catalog);
        this.broadcastFrame({ type: 'catalog', catalog: this.catalog });
        if (!this.child) throw new ChatError(500, this.error?.message || 'Claude 进程在初始化后立即退出。', 'exited');
        this.assertAlive();   // deleted during initialize → the catch below stops the child
        // The conversation's effort lives in the session-only flag layer: re-apply it on every start.
        // The startup effort (before this conversation's own choice) is the real default for this model:
        // Claude Code 2.1.316 has no way to clear the session flag back to it (effortLevel:null gives a
        // built-in value, not the saved default), so “跟随默认” re-applies this value explicitly.
        this.defaultEffort = await this.readEffort().catch(() => null); this.defaultEffortModel = this.conv.model || 'default';
        this.effortAfterRestart = false;
        if (this.conv.effortLevel) await this.control('apply_flag_settings', { settings: { effortLevel: this.conv.effortLevel } }).catch(error => { this.error = { message: `思考强度没有生效：${error.message}`, code: 'effort_failed', at: Date.now() }; });
        this.effectiveEffort = this.conv.effortLevel ? await this.readEffort().catch(() => null) : this.defaultEffort;
        this.process = 'running'; this.changed();
      } catch (error) {
        const failure = error instanceof ChatError ? error : new ChatError(500, error.message || String(error), 'start_failed');
        if (failure.code !== 'deleted' && failure.code !== 'shutting_down') this.error = { message: failure.message, code: failure.code, at: Date.now() };
        if (this.child) {
          this.stopRequested = true;
          try { this.child.kill('SIGTERM'); } catch { /* gone */ }
          await this.waitExit(killWaitMs).catch(async () => { try { this.child?.kill('SIGKILL'); } catch { /* gone */ } await this.waitExit(killWaitMs).catch(() => {}); });
        }
        if (this.process !== 'none' && !this.child) this.process = 'none';
        this.changed();
        throw failure;
      }
    }
    spawnChild(args, cwd) {
      return new Promise((resolve, reject) => {
        let child;
        try { child = spawnImpl(claudePath, args, { cwd, env: { ...process.env, LANG: process.env.LANG || 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'] }); }
        catch (error) { reject(new ChatError(500, spawnReason(error), 'spawn_failed')); return; }
        this.child = child; this.stderr = '';
        let settled = false; let exited = false;
        this.exitPromise = new Promise(done => { this.resolveExit = done; });
        const finish = (code, signal, error) => {
          if (exited) return; exited = true;
          if (this.child === child) this.onExit(code, signal, error);
          if (!settled) { settled = true; reject(new ChatError(500, error ? spawnReason(error) : this.exitMessage(code, signal), error ? 'spawn_failed' : 'exited')); }
        };
        // Without this listener a missing executable (ENOENT) would crash the whole HTTP server.
        child.on('error', error => finish(null, null, error));
        child.on('exit', (code, signal) => finish(code, signal, null));
        child.stdin?.on('error', () => {});
        child.stdout?.on('error', () => {});
        child.stderr?.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-4000); });
        if (child.stdout) readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => this.onLine(line));
        child.on('spawn', () => { if (!settled) { settled = true; resolve(); } });
        // Some spawn implementations (and test doubles) never emit 'spawn'; a pid means it started.
        if (child.pid && typeof child.once === 'function') setImmediate(() => { if (!settled && !exited) { settled = true; resolve(); } });
      });
    }
    exitMessage(code, signal) {
      const detail = this.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300);
      return `Claude 进程已退出（${signal || code}）${detail ? '：' + stripAnsi(detail) : ''}。`;
    }
    onExit(code, signal, error) {
      const child = this.child; const wasRunning = this.process === 'running' || this.process === 'stopping';
      this.child = null; this.process = 'none';
      // The effort in force belonged to that process; the next start reports its own (stored choice or default).
      this.effectiveEffort = null; this.effortAfterRestart = false;
      clearTimeout(this.idleTimer); clearTimeout(this.rebaseTimer);
      const wasBusy = this.activity !== 'idle';
      this.activity = 'idle';
      for (const id of this.pending.keys()) this.emit({ type: 'permission_resolved', requestId: id, decision: 'cancel', reason: '进程已结束' });
      this.pending.clear();
      const abnormal = !this.stopRequested && (error || (code !== 0 && code !== null) || (signal && signal !== 'SIGTERM'));
      const reason = error ? spawnReason(error) : abnormal ? this.exitMessage(code, signal) : 'Claude 进程已结束，操作没有生效。';
      for (const waiter of this.waiters.values()) waiter.reject(new ChatError(500, reason, 'exited'));
      this.waiters.clear();
      if (abnormal) {
        this.error = { message: reason, code: 'exited', at: Date.now() };
        if (wasBusy) this.lastTurn = 'error';
        // A failed start is reported to the sender (ack) and in state; only a crash of a running process gets a notice.
        if (wasRunning) this.emit({ type: 'notice', level: 'error', text: this.error.message + ' 发送新消息会自动恢复对话。' });
      } else if (wasBusy) this.lastTurn = 'stopped';
      // The transcript is complete once the writer has exited: history again comes from the file.
      this.rebase(Infinity);
      this.resolveExit?.({ code, signal, pid: child?.pid });
      this.changed(); if (!this.probe) onPersist();
    }
    waitExit(timeout) {
      if (!this.child) return Promise.resolve();
      return Promise.race([this.exitPromise, sleep(timeout).then(() => { if (this.child) throw new ChatError(504, 'Claude 进程没有在限定时间内退出。', 'stop_timeout'); })]);
    }
    // Stop resolves only after the child has exited, so callers can safely start another writer.
    stopProcess(reason = 'stop') {
      clearTimeout(this.idleTimer);
      if (!this.child) return Promise.resolve();
      if (this.stopping) return this.stopping;
      const child = this.child;
      this.stopRequested = true; this.process = 'stopping'; this.changed();
      for (const id of this.pending.keys()) this.emit({ type: 'permission_resolved', requestId: id, decision: 'cancel', reason: '对话进程正在停止' });
      this.pending.clear();
      this.stopping = (async () => {
        try { child.stdin?.end(); } catch { /* closed */ }
        try { await this.waitExit(stopGraceMs); return; } catch { /* escalate */ }
        try { child.kill('SIGTERM'); } catch { /* gone */ }
        try { await this.waitExit(killWaitMs); return; } catch { /* escalate */ }
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        await this.waitExit(killWaitMs);
      })().catch(error => {
        this.error = { message: `无法结束旧的 Claude 进程（PID ${child.pid}）：${error.message}`, code: 'stop_timeout', at: Date.now() };
        this.changed(); throw new ChatError(504, this.error.message, 'stop_timeout');
      }).finally(() => { this.stopping = null; });
      void reason;
      return this.stopping;
    }
    write(object) {
      if (!this.child?.stdin || this.child.stdin.destroyed) throw new ChatError(503, 'Claude 进程未运行。', 'not_running');
      this.child.stdin.write(JSON.stringify(object) + '\n');
    }
    control(subtype, payload, timeout = controlTimeoutMs) {
      const requestId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiters.delete(requestId);
          this.lateControls.set(requestId, { subtype, payload });
          reject(new ChatError(504, `Claude Code 在 ${Math.round(timeout / 1000)} 秒内没有确认（${subtype}）。`, 'control_timeout'));
        }, timeout);
        this.waiters.set(requestId, { subtype, resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
        try { this.write({ type: 'control_request', request_id: requestId, request: { subtype, ...payload } }); }
        catch (error) { clearTimeout(timer); this.waiters.delete(requestId); reject(error); }
      });
    }

    /* ── CLI output ── */
    onLine(line) {
      let message; try { message = JSON.parse(line); } catch { return; }
      this.lastUsed = Date.now();
      if (message.type === 'control_response') {
        const response = message.response || {}; const waiter = this.waiters.get(response.request_id);
        if (waiter) {
          this.waiters.delete(response.request_id);
          if (response.subtype === 'success') waiter.resolve(response.response || {});
          else waiter.reject(new ChatError(409, `Claude Code 拒绝了这个操作：${response.error || '未说明原因'}`, 'control_rejected'));
        } else if (this.lateControls.has(response.request_id)) {
          // A confirmation that arrives after we reported a timeout still changes the real state.
          const late = this.lateControls.get(response.request_id); this.lateControls.delete(response.request_id);
          if (response.subtype === 'success') this.applyOption(late.subtype, late.payload);
        }
        return;
      }
      if (message.type === 'control_request') {
        const request = message.request || {};
        if (request.subtype !== 'can_use_tool') {
          try { this.write({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'Not supported by the web chat bridge' } }); } catch { /* exited */ }
          return;
        }
        const kind = request.tool_name === 'AskUserQuestion' ? 'question' : 'permission';
        const pub = { requestId: message.request_id, kind, toolName: request.tool_name, toolUseId: request.tool_use_id, input: request.input,
          description: request.description || '', decisionReason: stripAnsi(request.decision_reason || ''), suggestions: kind === 'permission' ? request.permission_suggestions || [] : [] };
        this.pending.set(message.request_id, { input: request.input, suggestions: request.permission_suggestions || [], public: pub });
        clearTimeout(this.idleTimer);
        this.emit({ type: 'permission_request', ...pub });
        this.changed();
        return;
      }
      if (message.type === 'control_cancel_request') {
        if (this.pending.delete(message.request_id)) { this.emit({ type: 'permission_resolved', requestId: message.request_id, decision: 'cancel' }); this.changed(); }
        return;
      }
      if (message.type === 'system' && message.subtype === 'init') {
        if (!this.conv.started) { this.conv.started = true; onPersist(); }
        this.catalog = mergeCatalog(this.catalog, { skills: message.skills || [], plugins: (message.plugins || []).map(({ name, path: where, source }) => ({ name, path: where, source })),
          terminalCommands: message.terminal_slash_commands || [] });
        catalogCache = mergeCatalog(catalogCache, this.catalog);
        this.broadcastFrame({ type: 'catalog', catalog: this.catalog });
        if (message.model) this.resolvedModel = message.model;
        // The CLI's own report is authoritative for the mode actually in force.
        if (CHAT_PERMISSION_MODES.includes(message.permissionMode) && message.permissionMode !== this.conv.permissionMode) { this.conv.permissionMode = message.permissionMode; onPersist(); }
        const { session_id, model, permissionMode, claude_code_version } = message;
        this.emit({ type: 'sdk', message: { type: 'system', subtype: 'init', session_id, model, permissionMode, claude_code_version } });
        this.changed();
        return;
      }
      if (message.type === 'system' && CHAT_PERMISSION_MODES.includes(message.permissionMode) && message.permissionMode !== this.conv.permissionMode) {
        this.conv.permissionMode = message.permissionMode; onPersist(); this.changed();
      }
      if (message.type === 'system' && message.subtype === 'status' && message.status === 'requesting' && this.activity === 'idle') {
        this.activity = 'generating'; this.lastTurn = null; clearTimeout(this.idleTimer); this.changed();
      }
      if (message.type === 'active_goal') this.goal = message.value || null;
      if (message.type === 'assistant' && message.message?.model === '<synthetic>') {
        // 2.1.316 reports /goal through synthetic text in stream-json mode (no active_goal event).
        const text = (message.message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
        const set = /^Goal set: ([\s\S]+)$/.exec(text);
        if (set) this.goal = { condition: set[1].trim(), iterations: 0, set_at: Date.now() };
        else if (/^(Goal (cleared|achieved)|No goal set)/.test(text)) this.goal = null;
      }
      if (message.type === 'user' && message.isReplay && message.uuid) this.accepted.set(message.uuid, Date.now());
      if (FORWARD_TYPES.has(message.type)) this.emit({ type: 'sdk', message: slimMessage(message) }, message.type === 'stream_event' || message.type === 'tool_progress' ? 'stream' : 'other');
      // The complete message was sent before this: a page opened later in a long turn does not need its deltas.
      if (message.type === 'stream_event' && message.event?.type === 'message_stop' && !message.parent_tool_use_id) this.compactStream();
      if (message.type === 'result') this.onResult(message);
    }
    onResult(message) {
      const stopped = this.activity === 'interrupting' || /abort|interrupt/i.test(message.terminal_reason || '');
      this.activity = 'idle';
      this.lastTurn = message.subtype === 'success' && !message.is_error ? 'completed' : stopped ? 'stopped' : 'error';
      for (const id of this.pending.keys()) this.emit({ type: 'permission_resolved', requestId: id, decision: 'cancel', reason: '本轮已结束' });
      this.pending.clear();
      this.compactStream(); this.touch(true); this.changed(); this.scheduleIdle();
      if (this.eventsBytes > maxBufferBytes) {
        // Let Claude Code finish writing the transcript before history takes over from the buffer.
        clearTimeout(this.rebaseTimer);
        this.rebaseTimer = setTimeout(async () => {
          if (this.activity !== 'idle' || !this.child) return;
          const file = await findTranscript(this.tid);
          if (file && this.activity === 'idle') { try { this.rebase((await fsp.stat(file)).size); } catch { /* keep buffer */ } }
        }, 1500);
        this.rebaseTimer.unref?.();
      }
    }
    scheduleIdle() {
      clearTimeout(this.idleTimer);
      if (!this.child || this.activity !== 'idle' || this.pending.size) return;
      // Idle processes are reaped regardless of viewers; history stays and the next message resumes it.
      this.idleTimer = setTimeout(() => { if (this.activity === 'idle' && !this.pending.size) this.stopProcess('idle').catch(() => {}); }, idleMs);
      this.idleTimer.unref?.();
    }
    broadcastFrame(frame) {
      const text = JSON.stringify(frame);
      for (const client of this.clients) if (client.synced) sendRaw(client, text);
    }

    /* ── browser requests ── */
    // Deduplication by uuid. The submission is registered synchronously — before the first await — so
    // concurrent requests with the same uuid share ONE real attempt and all receive its actual outcome:
    // success (the original gets duplicate:false, the others duplicate:true) or the same failure. After a
    // failure the uuid is free again, so a later retry with it is a fresh attempt.
    sendUser({ uuid, text, attachments }) {
      try {
        if (!UUID.test(uuid || '')) throw new ChatError(400, '消息缺少有效的 uuid。', 'bad_uuid');
        if (typeof text !== 'string' || text.length > 100000) throw new ChatError(413, '消息过长（最多 10 万字符）。', 'too_long');
        if (attachments !== undefined && !Array.isArray(attachments)) throw new ChatError(400, '附件格式不正确。', 'bad_attachments');
        if ((attachments || []).length > MAX_ATTACHMENTS) throw new ChatError(400, `一次最多发送 ${MAX_ATTACHMENTS} 个附件，当前 ${attachments.length} 个。`, 'too_many_attachments');
        this.assertAlive();
      } catch (error) { return Promise.reject(error); }
      const running = this.submissions.get(uuid);
      if (running) return running.then(() => ({ duplicate: true }));
      if (this.accepted.has(uuid)) return Promise.resolve({ duplicate: true });
      const submission = this.submit(uuid, text, attachments || []);
      this.submissions.set(uuid, submission);
      const clear = () => { if (this.submissions.get(uuid) === submission) this.submissions.delete(uuid); };
      submission.then(clear, clear);
      return submission;
    }
    async submit(uuid, text, files) {
      await this.scanTranscriptUuids();
      this.assertAlive();
      if (this.accepted.has(uuid)) return { duplicate: true };
      const lines = []; const images = [];
      for (const file of files) {
        // Paths are workspace-relative; absolute paths are accepted only inside the workspace root.
        const given = typeof file?.path === 'string' ? file.path : '';
        const relative = path.isAbsolute(given) ? path.relative(root, given) : given;
        if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || relative.startsWith('../') || path.isAbsolute(relative)) throw new ChatError(400, `附件 ${file?.name || given} 不在工作区内，已取消发送。`, 'bad_attachment');
        let real;
        try { real = await resolvePath(relative.split(path.sep).join('/')); }
        catch (error) { throw new ChatError(400, `附件 ${file.name || file.path} 无法读取：${error.message}`, 'bad_attachment'); }
        lines.push('[附件] ' + real);
        const type = IMAGE_TYPES[path.extname(real).toLowerCase()];
        if (type) {
          const stat = await fsp.stat(real);
          if (stat.size <= maxImageBytes) images.push({ type: 'image', source: { type: 'base64', media_type: type, data: (await fsp.readFile(real)).toString('base64') } });
        }
      }
      const body = text + (lines.length ? (text ? '\n\n' : '') + lines.join('\n') : '');
      if (!body.trim()) throw new ChatError(400, '消息为空。', 'empty');
      this.assertAlive();
      await this.ensureStarted();
      this.assertAlive();   // synchronous from here to the write: deletion cannot slip in between
      const content = images.length ? [{ type: 'text', text: body }, ...images] : body;
      clearTimeout(this.idleTimer);
      this.write({ type: 'user', uuid, session_id: '', parent_tool_use_id: null, message: { role: 'user', content } });
      this.accepted.set(uuid, Date.now());
      if (this.accepted.size > 2000) this.accepted.delete(this.accepted.keys().next().value);
      if (this.activity === 'idle') { this.activity = 'generating'; this.lastTurn = null; }
      this.touch(true); this.changed();
      return { duplicate: false };
    }
    // After a server restart the in-memory set is empty; the transcript keeps the browser's uuid.
    // One shared scan: every submission waits for it to finish before checking for duplicates.
    scanTranscriptUuids() {
      if (!this.scanPromise) this.scanPromise = (async () => {
        const file = await findTranscript(this.tid); if (!file) return;
        try {
          const raw = await fsp.readFile(file, 'utf8');
          for (const match of raw.matchAll(/"type":"user"[^\n]*?"uuid":"([0-9a-f-]{36})"/g)) if (!this.accepted.has(match[1])) this.accepted.set(match[1], 0);
        } catch { /* unreadable → no dedupe history */ }
      })();
      return this.scanPromise;
    }
    answer({ requestId, decision, remember, message, answers }) {
      const pending = this.pending.get(requestId);
      if (!pending) throw new ChatError(409, '这个确认请求已经处理或已失效。', 'stale_request');
      let response;
      if (pending.public.kind === 'question') {
        if (decision === 'answer') {
          const questions = Array.isArray(pending.input?.questions) ? pending.input.questions : [];
          const clean = {};
          for (const item of questions) {
            const value = answers?.[item.question];
            if (Array.isArray(value)) clean[item.question] = value.map(String).join(', ').slice(0, 2000);
            else if (typeof value === 'string' && value.trim()) clean[item.question] = value.slice(0, 2000);
          }
          if (!Object.keys(clean).length) throw new ChatError(400, '请至少回答一个问题。', 'no_answer');
          response = { behavior: 'allow', updatedInput: { ...pending.input, answers: clean } };
        } else response = { behavior: 'deny', message: String(message || '').slice(0, 500) || '用户在网页中跳过了这些问题。' };
      } else if (decision === 'allow') {
        response = { behavior: 'allow', updatedInput: pending.input, ...(remember && pending.suggestions.length ? { updatedPermissions: pending.suggestions } : {}) };
      } else response = { behavior: 'deny', message: String(message || '').slice(0, 500) || '用户在网页中拒绝了这次操作。' };
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
      this.pending.delete(requestId);
      const resolved = response.behavior === 'allow' ? (pending.public.kind === 'question' ? 'answer' : 'allow') : 'deny';
      this.emit({ type: 'permission_resolved', requestId, decision: resolved, reason: resolved === 'deny' ? String(message || '').slice(0, 200) : '' });
      this.changed();
    }
    async interrupt() {
      if (!this.child || this.activity === 'idle') return;
      this.activity = 'interrupting';
      for (const id of this.pending.keys()) this.emit({ type: 'permission_resolved', requestId: id, decision: 'cancel', reason: '已停止生成' });
      this.pending.clear(); this.changed();
      try { await this.control('interrupt', {}); }
      catch (error) { if (this.activity === 'interrupting') { this.activity = 'generating'; this.changed(); } throw error; }
    }
    // Model / permission changes take effect only when Claude Code confirms them.
    setOption(op, value) {
      const run = async () => {
        if (op === 'set_model') {
          const models = (this.catalog || catalogCache)?.models || [];
          if (typeof value !== 'string' || (models.length && !models.some(model => model.value === value))) throw new ChatError(400, '当前环境不支持这个模型。', 'bad_model');
          if (!models.length && !/^[\w.\-[\]:]{1,64}$/.test(value)) throw new ChatError(400, '模型名称无效。', 'bad_model');
        } else if (op === 'set_permission_mode') {
          if (!CHAT_PERMISSION_MODES.includes(value)) throw new ChatError(400, '不允许的权限模式。', 'bad_mode');
        } else if (op === 'set_effort') {
          if (value !== null && !CHAT_EFFORT_LEVELS.includes(value)) throw new ChatError(400, '不支持的思考强度。', 'bad_effort');
        } else throw new ChatError(400, '未知操作。', 'bad_op');
        this.assertAlive();
        if (this.writer !== 'web') throw new ChatError(409, '这段对话正在终端中进行，网页暂不能修改设置。', 'terminal_writer');
        if (this.startPromise) await this.startPromise.catch(() => {});
        this.assertAlive();
        if (op === 'set_effort') {
          const running = this.child && this.process === 'running';
          if (!running) {
            // No process: stored now, applied (or the default used) when the next process starts.
            this.conv.effortLevel = value || null; this.effectiveEffort = null; this.effortAfterRestart = false;
            onPersist(); this.changed(); return;
          }
          if (value) {
            await this.control('apply_flag_settings', { settings: { effortLevel: value } });
            this.conv.effortLevel = value; this.effortAfterRestart = false;
          } else if (this.defaultEffort && this.defaultEffortModel === (this.conv.model || 'default')) {
            // Back to the default this process started with, applied explicitly and then verified below.
            await this.control('apply_flag_settings', { settings: { effortLevel: this.defaultEffort } });
            this.conv.effortLevel = null; this.effortAfterRestart = false;
          } else {
            // The default for the current model is not known in this process: say so instead of pretending.
            this.conv.effortLevel = null; this.effortAfterRestart = true;
          }
          this.effectiveEffort = await this.readEffort().catch(() => this.effectiveEffort);
          onPersist(); this.changed();
          return;
        }
        const payload = op === 'set_model' ? { model: value === 'default' ? null : value } : { mode: value };
        if (this.child && this.process === 'running') {
          await this.control(op, payload);
          if (op === 'set_model') this.effectiveEffort = await this.readEffort().catch(() => this.effectiveEffort);
        }
        // With no process the stored value is applied by command-line flags on the next start.
        this.applyOption(op, payload);
      };
      const result = this.opChain.then(run, run);
      this.opChain = result.catch(() => {});
      return result;
    }
    async readEffort() { return (await this.control('get_settings')).applied?.effort || null; }
    applyOption(op, payload) {
      if (op === 'set_model') this.conv.model = payload.model || 'default';
      else if (op === 'set_permission_mode') this.conv.permissionMode = payload.mode;
      onPersist(); this.changed();
    }
    async refreshWriter() {
      if (this.writer !== 'terminal') return;
      if (await terminalAlive(this.conv)) return;
      if ((await externalWriters(this.tid)).length) return;
      this.writer = 'web'; this.conv.terminalSessionId = null; onPersist(); this.changed();
    }
  }

  function sendRaw(client, text) {
    const ws = client.ws;
    if (ws.readyState !== 1) return;
    if (ws.bufferedAmount > 8 * 1024 * 1024) { ws.close(1013, 'Client too slow'); return; }
    ws.send(text);
  }
  function mergeCatalog(base, next) {
    const merged = { commands: [], models: [], skills: [], plugins: [], terminalCommands: [], ...(base || {}) };
    for (const [key, value] of Object.entries(next || {})) if (value !== undefined && !(Array.isArray(value) && !value.length && merged[key]?.length)) merged[key] = value;
    merged.permissionModes = CHAT_PERMISSION_MODES;
    return merged;
  }
  async function ensureCapacity(current) {
    // A process counts until it has actually exited; removing it from a map does not free a slot.
    for (;;) {
      const live = allRuntimes().filter(runtime => runtime !== current && runtime.child);
      if (live.length < maxProcesses) return;
      const idle = live.filter(runtime => runtime.process === 'running' && runtime.activity === 'idle' && !runtime.pending.size && !runtime.startPromise)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      const stopping = live.find(runtime => runtime.process === 'stopping');
      if (idle) await idle.stopProcess('capacity');
      else if (stopping) await stopping.waitExit(stopGraceMs + 2 * killWaitMs).catch(() => {});
      else throw new ChatError(429, `同时运行的对话已达上限（${maxProcesses} 个都在生成或等待确认）。请先停止其中一个，或稍后再发。`, 'capacity');
    }
  }
  async function externalWriters(tid, ownPid) {
    // Other processes whose command line names this transcript (e.g. `claude --resume <id>` in tmux).
    const found = [];
    let entries = []; try { entries = await fsp.readdir(procDir); } catch { return found; }
    // Only the caller's own child is excluded: any other process naming this transcript — including a
    // retiring runtime's child that has not exited yet — is another writer.
    const own = new Set([process.pid, ownPid].filter(Boolean));
    for (const name of entries) {
      if (!/^\d+$/.test(name) || own.has(Number(name))) continue;
      try {
        const cmdline = await fsp.readFile(path.join(procDir, name, 'cmdline'), 'utf8');
        if (!cmdline.includes(tid)) continue;
        const args = cmdline.split('\0');
        // The tmux server keeps the argv of the command that first started it (e.g. `tmux new-session …
        // claude --resume <id>`), so it would look like a writer forever — and signalling it would end every
        // terminal. Only the Claude process inside the pane counts.
        const comm = (await fsp.readFile(path.join(procDir, name, 'comm'), 'utf8').catch(() => '')).trim();
        if (/^tmux/.test(comm) || path.basename(args[0] || '') === 'tmux') continue;
        const index = args.findIndex(arg => arg === '--resume' || arg === '-r' || arg === '--session-id');
        if (index >= 0 && args[index + 1] === tid) found.push(Number(name));
      } catch { /* exited or not ours */ }
    }
    return found;
  }
  async function waitWritersGone(tid, { graceMs = 5000, killMs = 3000 } = {}) {
    const deadline = Date.now() + graceMs;
    let pids = await externalWriters(tid);
    while (pids.length && Date.now() < deadline) { await sleep(150); pids = await externalWriters(tid); }
    if (!pids.length) return;
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
    const hard = Date.now() + killMs;
    while (pids.length && Date.now() < hard) { await sleep(150); pids = await externalWriters(tid); }
    if (!pids.length) return;
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    await sleep(300); pids = await externalWriters(tid);
    if (pids.length) throw new ChatError(504, `终端里的 Claude 进程（PID ${pids.join(', ')}）没有退出，交接已取消。`, 'terminal_stop_timeout');
  }
  function runtimeFor(conv) {
    if (deleted.has(conv) || deleting.has(conv)) throw new ChatError(410, '这段对话已删除或正在删除。', 'deleted');
    let runtime = runtimes.get(conv.claudeSessionId);
    // A runtime that belongs to a conversation being deleted is never handed to another conversation
    // (e.g. the same history reopened meanwhile): it is retired and stopped by that deletion.
    if (runtime && runtime.conv !== conv && (deleting.has(runtime.conv) || deleted.has(runtime.conv))) runtime.disposed = true;
    if (runtime?.disposed) {
      // A conversation reopened from history while the old one is still being torn down gets a fresh
      // runtime; the old one stays counted (capacity, shutdown) until its process has exited, and the
      // new one cannot start before that because both use the same 't:<tid>' lock.
      retiring.add(runtime); runtimes.delete(conv.claudeSessionId); runtime = null;
    }
    if (!runtime) { runtime = new Runtime(conv); runtimes.set(conv.claudeSessionId, runtime); }
    runtime.conv = conv;
    return runtime;
  }

  /* ───────── transcripts (history) ───────── */
  async function projectDirs() {
    let names = []; try { names = await fsp.readdir(projectsDir); } catch { return []; }
    return names.filter(name => name === rootKey || name.startsWith(rootKey + '-')).map(name => path.join(projectsDir, name));
  }
  async function findTranscript(id) {
    if (!UUID.test(id || '')) return null;
    for (const dir of await projectDirs()) {
      const file = path.join(dir, id + '.jsonl');
      try { await fsp.access(file); return file; } catch { /* next */ }
    }
    return null;
  }
  function displayText(content) {
    if (typeof content !== 'string') return null;
    const command = /<command-name>([^<]*)<\/command-name>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/.exec(content);
    if (command) return (command[1].trim() + ' ' + command[2].trim()).trim();
    if (/^<(local-command-caveat|system-reminder|command-message)/.test(content.trim())) return null;
    return content;
  }
  // A transcript entry as the SDK message the page would have received live, or null when it is not shown.
  function entryMessage(entry) {
    if (entry.isSidechain) return null;
    if (entry.type === 'system' && entry.subtype === 'local_command' && typeof entry.content === 'string') {
      const out = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(entry.content);
      return out && out[1].trim() ? { type: 'assistant', message: { id: entry.uuid, role: 'assistant', content: [{ type: 'text', text: out[1].trim() }] }, parent_tool_use_id: null } : null;
    }
    if ((entry.type !== 'user' && entry.type !== 'assistant') || entry.isMeta) return null;
    let content = entry.message?.content;
    if (entry.type === 'user' && typeof content === 'string') { content = displayText(content); if (content === null) return null; }
    if (entry.type === 'user' && Array.isArray(content) && content.length === 1 && /^\[Request interrupted by user/.test(content[0]?.text || '')) return null;
    return { type: entry.type, uuid: entry.uuid, parent_tool_use_id: null, tool_use_result: entry.toolUseResult,
      message: { id: entry.message?.id, role: entry.message?.role, model: entry.message?.model, content } };
  }
  // One page of history (chat-history.mjs): the newest before `before`. With `exact`, null for a cursor that is not a line start.
  async function readTranscript(id, { before = Infinity, exact = false } = {}) {
    const file = await findTranscript(id);
    if (!file) return { messages: [], before: null, truncated: false };
    return readPage(file, { before, exact, toMessage: entryMessage });
  }
  async function listTranscripts(limit = 80) {
    const rows = [];
    for (const dir of await projectDirs()) {
      let names = []; try { names = (await fsp.readdir(dir)).filter(name => name.endsWith('.jsonl')); } catch { continue; }
      for (const name of names) {
        const file = path.join(dir, name);
        try { const stat = await fsp.stat(file); rows.push({ file, id: name.slice(0, -6), mtime: stat.mtimeMs, size: stat.size }); } catch { /* skip */ }
      }
    }
    rows.sort((a, b) => b.mtime - a.mtime);
    const result = [];
    for (const row of rows.slice(0, limit)) {
      if (!UUID.test(row.id)) continue;
      const handle = await fsp.open(row.file, 'r');
      try {
        const buffer = Buffer.alloc(Math.min(row.size, 256 * 1024)); await handle.read(buffer, 0, buffer.length, 0);
        let title = '', summary = '', cwd = '', count = 0;
        for (const line of buffer.toString('utf8').split('\n')) {
          let entry; try { entry = JSON.parse(line); } catch { continue; }
          if (entry.type === 'summary' && entry.summary) summary = entry.summary;
          if (!cwd && entry.cwd) cwd = entry.cwd;
          if ((entry.type === 'user' || entry.type === 'assistant') && !entry.isMeta && !entry.isSidechain) count++;
          if (!title && entry.type === 'user' && !entry.isMeta) { const text = displayText(entry.message?.content); if (text && !text.startsWith('/')) title = text.replace(/\s+/g, ' ').slice(0, 80); }
        }
        if (!cwd || !(cwd === root || cwd.startsWith(root + path.sep))) continue;
        result.push({ id: row.id, title: summary || title || '未命名对话', directory: path.relative(root, cwd), updatedAt: row.mtime, messageCount: count });
      } finally { await handle.close(); }
    }
    return result;
  }
  async function deleteTranscript(id) {
    const file = await findTranscript(id);
    if (!file) return false;
    await fsp.unlink(file);
    // Subagent / tool-result side files live in a sibling folder named after the same id.
    const side = file.slice(0, -'.jsonl'.length);
    try { if ((await fsp.lstat(side)).isDirectory()) await fsp.rm(side, { recursive: true, force: true }); } catch { /* none */ }
    return true;
  }

  /* ───────── client attachment & replay ───────── */
  async function attach(ws, conv, { epoch, after } = {}) {
    let runtime;
    try { runtime = runtimeFor(conv); } catch (error) { ws.close(1008, error.code === 'deleted' ? '对话已删除' : 'Chat unavailable'); return; }
    const client = { ws, synced: false };
    if (runtime.clients.size >= 8) { ws.close(1008, 'Too many connections'); return; }
    runtime.clients.add(client);
    ws.on('error', () => {});
    ws.on('close', () => { runtime.clients.delete(client); });
    ws.on('message', raw => handleClient(runtime, client, raw));
    await runtime.refreshWriter().catch(() => {});
    if (ws.readyState !== 1) return;
    const cursor = Number(after);
    const resume = epoch === runtime.epoch && Number.isInteger(cursor) && cursor >= runtime.baseSeq && cursor <= runtime.seq;
    sendRaw(client, JSON.stringify({ type: 'hello', conversation: conv.id, epoch: runtime.epoch, resume, state: runtime.state }));
    if (runtime.catalog || catalogCache) sendRaw(client, JSON.stringify({ type: 'catalog', catalog: runtime.catalog || catalogCache }));
    let from = cursor;
    if (!resume) {
      // Snapshot = transcript up to the live buffer's start + the buffered events after it.
      for (let attempt = 0; attempt < 5; attempt++) {
        const base = { offset: runtime.baseOffset, seq: runtime.baseSeq };
        let history;
        try { history = await readTranscript(runtime.tid, { before: base.offset }); }
        catch (error) { log(`[chat] reading the history failed: ${error.message}`); history = { messages: [], before: null, truncated: false, error: '读取历史失败。' }; }
        if (base.offset !== runtime.baseOffset || base.seq !== runtime.baseSeq) continue;
        if (ws.readyState !== 1) return;
        sendRaw(client, JSON.stringify({ type: 'history', epoch: runtime.epoch, ...history }));
        from = base.seq; break;
      }
    }
    // Synchronous from here on: nothing can be emitted between the replay and going live.
    for (const event of runtime.events) if (event.seq > from) sendRaw(client, event.text);
    sendRaw(client, JSON.stringify({ type: 'state', state: runtime.state }));
    sendRaw(client, JSON.stringify({ type: 'synced', cursor: runtime.seq, epoch: runtime.epoch }));
    client.synced = true;
  }
  async function handleClient(runtime, client, raw) {
    let data; try { data = JSON.parse(raw.toString()); } catch { client.ws.close(1008, 'Invalid chat message'); return; }
    const reply = frame => sendRaw(client, JSON.stringify(frame));
    try {
      if (data.type === 'user') {
        try { const result = await runtime.sendUser(data); reply({ type: 'ack', uuid: data.uuid, ok: true, duplicate: result.duplicate }); }
        catch (error) { reply({ type: 'ack', uuid: data.uuid, ok: false, code: error.code || 'failed', error: error.message || '发送失败。' }); }
      } else if (data.type === 'permission') runtime.answer(data);
      else if (data.type === 'interrupt') await runtime.interrupt();
      else if (data.type === 'control' || data.type === 'set_model' || data.type === 'set_permission_mode') {
        const op = data.type === 'control' ? data.op : data.type;
        const value = data.type === 'control' ? data.value : data.type === 'set_model' ? data.model : data.mode;
        try { await runtime.setOption(op, value); reply({ type: 'control_result', requestId: data.requestId, op, ok: true, state: runtime.state }); }
        catch (error) { reply({ type: 'control_result', requestId: data.requestId, op, ok: false, code: error.code, error: error.message, state: runtime.state }); }
      }
    } catch (error) { reply({ type: 'error', requestId: data.requestId, code: error.code, message: error.message || '操作失败。' }); }
  }

  return {
    async capabilities({ recheck = false } = {}) {
      const info = await versionInfo({ recheck });
      // retryable / retryInMs: the page checks again by itself instead of staying on “连接中”.
      if (!info.ok) return { chat: false, simulated: false, reason: info.reason, retryable: true, retryInMs: Math.max(1000, version.retryAt - Date.now()), failures: version.failures, checkedAt: info.checkedAt };
      return { chat: true, simulated: false, transport: 'claude-stream-json', protocol: 2, claudeVersion: info.version, terminalResume: true, permissionModes: CHAT_PERMISSION_MODES };
    },
    async catalog() {
      if (catalogCache?.commands?.length) return catalogCache;
      const info = await versionInfo();
      if (!info.ok) return { ...mergeCatalog(null, {}), error: info.reason };
      // Cold start: run a throwaway process for initialize only (no model request is made).
      const probe = new Runtime({ id: 'catalog', directory: '', claudeSessionId: crypto.randomUUID(), started: false, permissionMode: 'default' }, { probe: true });
      try {
        await probe.spawnChild(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio', '--session-id', probe.tid], root);
        const response = await probe.control('initialize', {}, initTimeoutMs);
        catalogCache = mergeCatalog(catalogCache, {
          commands: (response.commands || []).map(({ name, description, argumentHint, builtin, aliases }) => ({ name, description, argumentHint, builtin, aliases })),
          models: (response.models || []).map(({ value, displayName, description, resolvedModel }) => ({ value, displayName, description, resolvedModel })),
          subscriptionType: response.account?.subscriptionType });
        return catalogCache;
      } catch (error) { return { ...mergeCatalog(null, {}), error: error.message }; }
      finally { probe.stopRequested = true; try { probe.child?.kill('SIGTERM'); } catch { /* gone */ } }
    },
    newIds(data) {
      const model = typeof data.model === 'string' && /^[\w.\-[\]:]{1,64}$/.test(data.model) ? data.model : 'default';
      const permissionMode = CHAT_PERMISSION_MODES.includes(data.permissionMode) ? data.permissionMode : 'default';
      const effortLevel = CHAT_EFFORT_LEVELS.includes(data.effortLevel) ? data.effortLevel : null;
      return { model, permissionMode, effortLevel, claudeSessionId: crypto.randomUUID(), started: false };
    },
    lock, findTranscript, readTranscript, listTranscripts, deleteTranscript, externalWriters, waitWritersGone,
    status(conv) {
      const runtime = runtimes.get(conv.claudeSessionId);
      if (runtime) return runtime.summary();
      return { process: 'none', activity: 'idle', lastTurn: null, writer: conv.terminalSessionId ? 'terminal' : 'web', pending: 0, error: null,
        model: conv.model || 'default', permissionMode: conv.permissionMode || 'default', updatedAt: conv.updatedAt || conv.createdAt };
    },
    runtime: runtimeFor,
    attach,
    // Stop the writer and wait for it to exit. Never resolves while the old process is alive.
    async stop(conv) { const runtime = runtimes.get(conv.claudeSessionId); if (runtime) await runtime.stopProcess('stop'); },
    // Delete a conversation's runtime. Resolves only when no process of it is alive and no start or
    // send of it can still run; afterwards the conversation object can never start or attach again.
    async forget(conv) {
      const tid = conv.claudeSessionId;
      deleting.add(conv);   // synchronously: new sends/starts/attaches are refused from now on
      let runtime = null;
      try {
        await lock('t:' + tid, async () => {
          runtime = allRuntimes().find(item => item.conv === conv) || null;
          if (runtime) {
            await runtime.refreshWriter().catch(() => {});
            if (runtime.writer !== 'web') throw new ChatError(409, '这段对话正在终端中进行，请先收回到对话或在终端中退出 Claude。', 'terminal_writer');
            runtime.disposed = true;
            for (const client of runtime.clients) client.ws.close(1008, '对话已删除');
            await runtime.stopProcess('delete');
          }
          deleted.add(conv);
        });
      } catch (error) { deleting.delete(conv); throw error; }
      if (!runtime) return;
      // In-flight sends observe `disposed` at their next check and fail; wait for every one of them.
      await Promise.allSettled([...runtime.submissions.values()]);
      if (runtime.startPromise) await runtime.startPromise.catch(() => {});
      if (runtime.child) await runtime.stopProcess('delete');
      if (runtimes.get(tid) === runtime) runtimes.delete(tid);
      retiring.delete(runtime);
    },
    // Web → terminal: the web process must have exited before the terminal writer is started.
    handoffToTerminal(conv, startTerminal) {
      return lock('t:' + conv.claudeSessionId, async () => {
        const runtime = runtimeFor(conv);   // throws 'deleted' if the conversation was deleted meanwhile
        await runtime.refreshWriter();
        runtime.assertAlive();
        if (runtime.writer !== 'web') throw new ChatError(409, '这段对话已经在终端中进行。', 'terminal_writer');
        if (!conv.started && !(await findTranscript(conv.claudeSessionId))) throw new ChatError(400, '这个对话还没有可恢复的记录，先发送一条消息。', 'not_started');
        runtime.writer = 'transferring'; runtime.changed();
        try {
          if (runtime.activity !== 'idle') await runtime.interrupt().catch(() => {});
          await runtime.stopProcess('handoff');
          await waitWritersGone(conv.claudeSessionId, { graceMs: 1000 });
          runtime.assertAlive();
          const terminalId = await startTerminal(conv.claudeSessionId);
          conv.terminalSessionId = terminalId; runtime.writer = 'terminal'; runtime.error = null; onPersist();
          return terminalId;
        } catch (error) {
          runtime.writer = 'web';
          runtime.error = { message: `交接到终端失败：${error.message}`, code: error.code || 'handoff_failed', at: Date.now() };
          throw error instanceof ChatError ? error : new ChatError(500, error.message, 'handoff_failed');
        } finally { runtime.changed(); }
      });
    },
    // Terminal → web: end the terminal writer and wait for its Claude process to exit.
    reclaimFromTerminal(conv, stopTerminal) {
      return lock('t:' + conv.claudeSessionId, async () => {
        const runtime = runtimeFor(conv);
        if (runtime.writer === 'web' && !(await externalWriters(conv.claudeSessionId)).length) return;
        runtime.assertAlive();
        runtime.writer = 'transferring'; runtime.changed();
        try {
          if (conv.terminalSessionId) await stopTerminal(conv.terminalSessionId);
          await waitWritersGone(conv.claudeSessionId);
          conv.terminalSessionId = null; runtime.writer = 'web'; runtime.error = null; runtime.rebase(Infinity); onPersist();
          // Clients reload history: the terminal may have added messages to the transcript.
          for (const client of runtime.clients) client.ws.close(4001, 'reload');
        } catch (error) {
          runtime.writer = 'terminal';
          runtime.error = { message: error.message, code: error.code || 'reclaim_failed', at: Date.now() };
          throw error instanceof ChatError ? error : new ChatError(500, error.message, 'reclaim_failed');
        } finally { runtime.changed(); }
      });
    },
    async shutdown() {
      shuttingDown = true;   // no new starts; then wait for starts already running and stop everything
      await Promise.allSettled(allRuntimes().map(runtime => runtime.startPromise?.catch(() => {})));
      await Promise.allSettled(allRuntimes().map(runtime => runtime.child ? runtime.stopProcess('shutdown') : null));
    },
    get processCount() { return allRuntimes().filter(runtime => runtime.child).length; },
    // /context and /cost of a running conversation, read from its own process (no model request).
    async inspect(conv, kind) {
      const runtime = runtimes.get(conv.claudeSessionId);
      if (!runtime || runtime.conv !== conv || !runtime.child || runtime.process !== 'running') throw new ChatError(409, '这段对话的 Claude 进程没有在运行。发送一条消息后再查看；空闲 20 分钟后进程会被回收。', 'not_running');
      if (kind === 'context') return runtime.control('get_context_usage', { detail: 'summary' });
      if (kind === 'cost') return runtime.control('get_session_cost');
      throw new ChatError(404, '没有这个信息。', 'bad_kind');
    },
    get runtimeCount() { return runtimes.size + retiring.size; },
  };
}
