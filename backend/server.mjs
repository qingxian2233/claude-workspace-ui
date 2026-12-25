import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import pty from 'node-pty';
import { WebSocketServer, WebSocket } from 'ws';
import { createChatBridge, ChatError, CHAT_PERMISSION_MODES } from './chat-bridge.mjs';
import { createClaudeService } from './claude-service.mjs';
import { createFileOps, TRASH_NAME } from './file-ops.mjs';
import { createExchangeMarks } from './exchange-marks.mjs';

const exec = promisify(execFile);
const root = await fsp.realpath(process.env.WORKSPACE_DIR || '/workspace');
const stateDir = process.env.WEB_STATE_DIR || '/home/node/.claude-web';
const socketPath = process.env.WEB_SOCKET || '/run/claude-web/http.sock';
const publicOrigin = process.env.WEB_PUBLIC_ORIGIN || '';
const accountName = process.env.WEB_ACCOUNT_NAME || 'owner';
const publicURL = publicOrigin ? new URL(publicOrigin) : null;
if (publicURL && (publicURL.protocol !== 'https:' || publicURL.origin !== publicOrigin
  || !publicURL.hostname.endsWith('.ts.net') || publicURL.username || publicURL.password)) {
  throw new Error('WEB_PUBLIC_ORIGIN must be one exact HTTPS Tailscale origin without a path');
}
const publicDir = path.resolve(fileURLToPath(new URL('../public/', import.meta.url)));
const sessionFile = path.join(stateDir, 'sessions.json');
const keyFile = path.join(stateDir, 'access-key');
const tmuxBase = ['-L', process.env.WEB_TMUX_SOCKET || 'claude-workspace', '-f', fileURLToPath(new URL('./tmux.conf', import.meta.url))];
// Same executable as before; overridable only so local tests can substitute a scripted CLI.
const claudePath = process.env.WEB_CLAUDE_PATH || '/usr/local/bin/claude';
// Claude Code's config directory, by its own rule: $CLAUDE_CONFIG_DIR (set in the workspace containers), else ~/.claude.
const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : undefined;
const envNumber = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);
const MAX_UPLOAD = 50 * 1024 * 1024;
const MAX_EDIT = 2 * 1024 * 1024;
const connections = new Map();
await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
try { await fsp.writeFile(keyFile, crypto.randomBytes(24).toString('base64url'), { mode: 0o600, flag: 'wx' }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
const accessKey = (await fsp.readFile(keyFile, 'utf8')).trim();
let sessions = [];
try { sessions = JSON.parse(await fsp.readFile(sessionFile, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
// Migration from v1.2: one conversation per transcript. v1.2 created a new entry each time a
// history item was opened; keep the oldest entry for each transcript and drop the duplicates
// (records only — no transcript is touched).
{
  const seen = new Set();
  sessions = sessions.filter(session => {
    if (session.kind !== 'chat') return true;
    session.updatedAt ||= Date.parse(session.createdAt) || Date.now();
    if (seen.has(session.claudeSessionId)) return false;
    seen.add(session.claudeSessionId); return true;
  });
}

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const tmux = args => exec('tmux', [...tmuxBase, ...args], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
const equal = (a, b) => {
  const first = Buffer.from(a || ''); const second = Buffer.from(b || '');
  return first.length === second.length && crypto.timingSafeEqual(first, second);
};
function signature(value) { return crypto.createHmac('sha256', accessKey).update(value).digest('base64url'); }
function authorized(req) {
  const value = /(?:^|;\s*)cw_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  if (!value) return false;
  const [timestamp, nonce, signed] = value.split('.');
  const created = Number(timestamp);
  return Number.isFinite(created) && created <= Date.now() && Date.now() - created < 8 * 3600_000
    && equal(signed, signature(`${timestamp}.${nonce}`));
}
const isPublic = req => Boolean(publicURL && (req.headers.host || '').toLowerCase() === publicURL.host);
function hostAllowed(req) {
  return isPublic(req) || /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host || '');
}
function checkOrigin(req) {
  const valid = isPublic(req) ? req.headers.origin === publicOrigin
    : req.headers.origin === `http://${req.headers.host}` || req.headers.origin === `https://${req.headers.host}`;
  if (!valid) {
    throw new ApiError(403, '请从当前工作区页面发起操作。');
  }
}
function headers(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ws://localhost:* ws://127.0.0.1:*${publicURL ? ' ' + publicOrigin.replace(/^https:/, 'wss:') : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
}
function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
async function readBody(req, limit = 65536) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ApiError(413, '文件或请求过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function bodyJSON(req) {
  try { return JSON.parse((await readBody(req)).toString('utf8')); }
  catch (error) { if (error instanceof ApiError) throw error; throw new ApiError(400, '请求格式不正确。'); }
}
const within = full => full === root || full.startsWith(root + path.sep);
async function resolvePath(relative = '', create = false) {
  if (typeof relative !== 'string' || relative.includes('\0') || relative.includes('\\')) throw new ApiError(400, '无效路径。');
  const candidate = path.resolve(root, relative || '.');
  if (!within(candidate)) throw new ApiError(403, '文件操作仅限项目目录。');
  let real;
  try { real = await fsp.realpath(candidate); }
  catch (error) {
    if (error.code !== 'ENOENT' || !create) throw new ApiError(error.code === 'ENOENT' ? 404 : 403, '文件不存在或无法访问。');
    const parent = await resolvePath(path.relative(root, path.dirname(candidate)));
    real = path.join(parent, path.basename(candidate));
    // A dangling link must not turn into a write outside the workspace.
    try { if ((await fsp.lstat(candidate)).isSymbolicLink()) throw new ApiError(403, '无法写入符号链接。'); }
    catch (linkError) { if (linkError.code !== 'ENOENT') throw linkError; }
  }
  if (!within(real)) throw new ApiError(403, '无法访问项目目录以外的链接。');
  return real;
}
// “有待同步文件” marks for the NAS sync window. Only a note: this process has no NAS access and no NAS credentials.
const exchangeMarks = await createExchangeMarks({ root, stateDir, onChange: () => pushStatus({ type: 'exchange-marks' }),
  describe: id => sessions.find(item => item.id === id)?.name });
const statusClients = new Set();
function pushStatus(frame) {
  const text = JSON.stringify(frame);
  for (const ws of statusClients) if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 1024 * 1024) ws.send(text);
}
async function paneAlive(name) {
  try { return (await tmux(['list-panes', '-t', name, '-F', '#{pane_dead}'])).stdout.split('\n').some(line => line.trim() === '0'); }
  catch { return false; }
}
const chat = createChatBridge({ root, resolvePath, claudePath, configDir: claudeConfigDir,
  idleMs: envNumber('WEB_CHAT_IDLE_MS', 20 * 60_000), maxProcesses: envNumber('WEB_CHAT_MAX_PROCESSES', 6),
  controlTimeoutMs: envNumber('WEB_CHAT_CONTROL_TIMEOUT_MS', 15_000), stopGraceMs: envNumber('WEB_CHAT_STOP_GRACE_MS', 5_000),
  // Claude Code availability check (v1.5.1): retried after a failure; both only set by tests.
  versionTimeoutMs: envNumber('WEB_CLAUDE_VERSION_TIMEOUT_MS', 30_000),
  ...((retry => retry.length ? { versionRetryMs: retry } : {})(String(process.env.WEB_CLAUDE_VERSION_RETRY_MS || '').split(',').map(Number).filter(value => value > 0))),
  terminalAlive: async conv => {
    const terminal = sessions.find(item => item.id === conv.terminalSessionId);
    return Boolean(terminal && await paneAlive(terminal.tmux));
  },
  onPersist: () => { saveSessions().catch(() => {}); },
  onStatus: (id, status) => { pushStatus({ type: 'status', id, status }); exchangeMarks.observe(id, status); } });
const listChanged = () => pushStatus({ type: 'sessions-changed' });
// Plan usage and Claude Code settings, read through Claude Code itself (see claude-service.mjs).
// The project whose effective settings are shown: a workspace folder, checked by resolvePath (no host paths).
async function claudeScope(directory) {
  const real = await resolvePath(typeof directory === 'string' ? directory : '');
  if (!(await fsp.stat(real)).isDirectory()) throw new ApiError(400, '请选择一个文件夹。');
  return { cwd: real, directory: path.relative(root, real) };
}
// Files sidebar: trash (recoverable delete), copy, move / rename, zip download (see file-ops.mjs).
const fileOps = createFileOps({ root, resolvePath });
const claudeService = createClaudeService({ claudePath, root, configDir: claudeConfigDir, workDir: path.join(stateDir, 'claude-service') });
let saveQueue = Promise.resolve();
function saveSessions() {
  const snapshot = JSON.stringify(sessions, null, 2);
  saveQueue = saveQueue.catch(() => {}).then(async () => {
    await fsp.writeFile(sessionFile + '.tmp', snapshot, { mode: 0o600 });
    await fsp.rename(sessionFile + '.tmp', sessionFile);
  });
  return saveQueue;
}
// A conversation handed to a terminal returns to the web once that terminal's Claude has exited
// (user quit, pane died). Dead terminal records that no longer carry a conversation are removed.
async function releaseFinishedTerminals() {
  for (const conv of sessions.filter(item => item.kind === 'chat' && item.terminalSessionId)) await chat.runtime(conv).refreshWriter().catch(() => {});
  const stale = [];
  for (const item of sessions.filter(entry => entry.linkedChat)) {
    const owner = sessions.find(conv => conv.id === item.linkedChat);
    if (owner?.terminalSessionId === item.id) continue;
    if (!(await paneAlive(item.tmux))) stale.push(item);
  }
  if (!stale.length) return;
  for (const item of stale) { try { await tmux(['kill-session', '-t', item.tmux]); } catch { /* already gone */ } }
  sessions = sessions.filter(item => !stale.includes(item)); await saveSessions(); listChanged();
}
async function listSessions() {
  await releaseFinishedTerminals();
  let rows = [];
  try { rows = (await tmux(['list-panes', '-a', '-F', '#{session_name}|#{session_attached}|#{pane_current_command}|#{pane_dead}'])).stdout.trim().split('\n'); }
  catch { /* No tmux server is the initial empty state. */ }
  const live = new Map(rows.map(row => { const [name, attached, command, dead] = row.split('|'); return [name, { attached: Number(attached), command, dead: dead === '1' }]; }));
  return sessions.map(session => session.kind === 'chat'
    ? { ...session, status: chat.status(session), available: true, command: 'claude -p' }
    : { ...session, running: live.has(session.tmux) && !live.get(session.tmux).dead,
      available: live.has(session.tmux), command: live.get(session.tmux)?.command || '',
      clients: connections.get(session.id)?.size || 0 });
}
function findSession(id) {
  const session = sessions.find(item => item.id === id);
  if (!session) throw new ApiError(404, '会话不存在。');
  return session;
}
const MAX_TERMINALS = 24;
const MAX_CONVERSATIONS = 500;
const apiError = error => (error instanceof ChatError ? new ApiError(error.status, error.message) : error);
function newConversation(data, directory, extra) {
  const now = Date.now();
  return { id: crypto.randomUUID(), kind: 'chat', name: String(data.name || '新对话').slice(0, 80), directory: path.relative(root, directory),
    createdAt: new Date(now).toISOString(), updatedAt: now, archived: false, ...extra };
}
// Opening history is idempotent: one conversation per transcript, created atomically under a lock.
async function openTranscript(transcriptId, data = {}) {
  const id = String(transcriptId || '');
  return chat.lock('open:' + id, async () => {
    const existing = sessions.find(item => item.kind === 'chat' && item.claudeSessionId === id);
    if (existing) {
      if (existing.archived) { existing.archived = false; await saveSessions(); listChanged(); }
      return { session: existing, existing: true };
    }
    const file = await chat.findTranscript(id);
    if (!file) throw new ApiError(404, '找不到这段历史对话。');
    if (sessions.filter(item => item.kind === 'chat').length >= MAX_CONVERSATIONS) throw new ApiError(409, `对话数量已达上限（${MAX_CONVERSATIONS}），请先删除不用的对话。`);
    const transcripts = await chat.listTranscripts(500);
    const meta = transcripts.find(item => item.id === id);
    const directory = await resolvePath(meta?.directory ?? data.directory ?? '');
    const session = newConversation({ name: data.name || meta?.title || '历史对话' }, directory,
      { model: 'default', permissionMode: 'default', claudeSessionId: id, started: true, updatedAt: meta?.updatedAt || Date.now() });
    sessions.push(session); await saveSessions(); listChanged();
    return { session, existing: false };
  });
}
async function startTerminal({ name, directory, command, extra = {} }) {
  const id = crypto.randomUUID();
  const session = { id, tmux: `cw-${id}`, kind: extra.kind || 'claude', name: String(name).slice(0, 80), directory, createdAt: new Date().toISOString(), ...extra };
  await tmux(['new-session', '-d', '-s', session.tmux, '-c', path.join(root, directory), '-x', '120', '-y', '32', ...command]);
  sessions.push(session); await saveSessions(); listChanged();
  return session;
}
async function endTerminal(session) {
  try { await tmux(['kill-session', '-t', session.tmux]); } catch { /* Already ended. */ }
  for (const ws of connections.get(session.id) || []) ws.close(1000, 'Session closed');
  sessions = sessions.filter(item => item.id !== session.id); await saveSessions(); listChanged();
}
// Web → terminal. The bridge stops the web writer and waits for it to exit before this runs.
async function handoffToTerminal(conv) {
  let created;
  await chat.handoffToTerminal(conv, async transcriptId => {
    created = await startTerminal({ name: conv.name + '（终端）', directory: conv.directory || '', command: [claudePath, '--resume', transcriptId],
      extra: { kind: 'resume', linkedChat: conv.id } });
    return created.id;
  }).catch(error => { throw apiError(error); });
  return created;
}
// Terminal → web. Ends the tmux session and waits until no Claude process writes the transcript.
async function reclaimFromTerminal(conv) {
  await chat.reclaimFromTerminal(conv, async terminalId => {
    const terminal = sessions.find(item => item.id === terminalId);
    if (terminal) await endTerminal(terminal);
  }).catch(error => { throw apiError(error); });
  await saveSessions();
}
async function folderDefaultMode(directory) {
  const relative = path.relative(root, directory); const where = '/workspace' + (relative ? '/' + relative : '');
  let settings;
  try { settings = await claudeService.settings({ cwd: directory, directory: relative }); }
  catch (error) { throw new ApiError(503, `没有读到 ${where} 的默认权限模式，对话没有创建：${error.message}。可以重试，或在权限菜单里明确选择一个模式。`); }
  const mode = settings.values?.defaultMode || 'default';
  if (!CHAT_PERMISSION_MODES.includes(mode)) throw new ApiError(409, `${where} 的默认权限模式是“${mode}”，网页不提供这个模式，对话没有创建。请在权限菜单里明确选择一个模式。`);
  return { permissionMode: mode, permissionModeFrom: 'folder-default' };
}
async function createSession(data) {
  const kind = data.kind || 'claude';
  if (!['claude', 'shell', 'resume', 'chat'].includes(kind)) throw new ApiError(400, '无效会话类型。');
  if (kind === 'chat' && data.resume) return openTranscript(data.resume, data);
  if (kind === 'resume' && data.resumeChat) {
    const source = findSession(String(data.resumeChat));
    if (source.kind !== 'chat') throw new ApiError(400, '只能把对话转到终端。');
    return { session: await handoffToTerminal(source), existing: false };
  }
  const directory = await resolvePath(data.directory || '');
  if (!(await fsp.stat(directory)).isDirectory()) throw new ApiError(400, '工作路径必须是文件夹。');
  if (kind === 'chat') {
    // Structured chat: no tmux; the bridge starts `claude -p` when the first message is sent.
    if (sessions.filter(item => item.kind === 'chat').length >= MAX_CONVERSATIONS) throw new ApiError(409, `对话数量已达上限（${MAX_CONVERSATIONS}），请先删除不用的对话。`);
    const ids = chat.newIds(data);
    // No explicit choice: the default permission mode in force in this folder, read by a Claude Code started
    // there at creation time — never a value the page read earlier for another folder (v1.4.2 review R3-A).
    if (data.permissionMode === undefined || data.permissionMode === null) Object.assign(ids, await folderDefaultMode(directory));
    const session = newConversation(data, directory, ids);
    sessions.push(session); await saveSessions(); listChanged();
    return { session, existing: false };
  }
  if (sessions.filter(item => item.kind !== 'chat').length >= MAX_TERMINALS) throw new ApiError(409, `最多保留 ${MAX_TERMINALS} 个终端，请先关闭不用的会话。`);
  const name = data.name || (kind === 'shell' ? 'Shell' : kind === 'resume' ? '恢复 Claude' : 'Claude Code');
  const command = kind === 'shell' ? ['/bin/bash', '-l'] : [claudePath, ...(kind === 'resume' ? ['--resume'] : [])];
  return { session: await startTerminal({ name, directory: path.relative(root, directory), command, extra: { kind } }), existing: false };
}
const loginAttempts = new Map();
const server = http.createServer(async (req, res) => {
  headers(res);
  try {
    if (!hostAllowed(req)) throw new ApiError(403, '仅允许已配置的工作区入口访问。');
    const url = new URL(req.url, 'http://localhost');
    const method = req.method;
    if (!['GET', 'HEAD'].includes(method)) {
      checkOrigin(req);
      if (req.headers['x-workspace-request'] !== '1') throw new ApiError(403, '请求验证失败。');
    }
    if (url.pathname === '/health' && method === 'GET') return json(res, 200, { ok: true });
    if (url.pathname === '/api/auth' && method === 'GET') {
      if (!authorized(req)) return json(res, 200, { authenticated: false });
      // conversationRunning: the gateway accepts no new sync meanwhile, since files may be half written.
      return json(res, 200, { authenticated: true, account: accountName, conversationRunning: sessions.some(item => item.kind === 'chat' && chat.status(item).activity !== 'idle') });
    }
    if (url.pathname === '/api/login' && method === 'POST') {
      const address = req.socket.remoteAddress || 'unix';
      const now = Date.now();
      const attempts = (loginAttempts.get(address) || []).filter(time => now - time < 60000);
      if (attempts.length >= 10) throw new ApiError(429, '尝试次数较多，请一分钟后重试。');
      attempts.push(now); loginAttempts.set(address, attempts);
      const data = await bodyJSON(req);
      if (typeof data.account !== 'string' || data.account.trim() !== accountName) throw new ApiError(401, '网页账号不正确。');
      if (!equal(data.key, accessKey)) throw new ApiError(401, '访问密钥不正确。');
      loginAttempts.delete(address);
      const value = `${Date.now()}.${crypto.randomBytes(12).toString('base64url')}`;
      res.setHeader('Set-Cookie', `cw_session=${value}.${signature(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${isPublic(req) ? '; Secure' : ''}`);
      return json(res, 200, { ok: true, account: accountName });
    }
    if (url.pathname.startsWith('/api/')) {
      if (!authorized(req)) throw new ApiError(401, '请先输入访问密钥。');
      if (url.pathname === '/api/logout' && method === 'POST') {
        res.setHeader('Set-Cookie', `cw_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isPublic(req) ? '; Secure' : ''}`);
        return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/info' && method === 'GET') {
        return json(res, 200, { hostname: process.env.WEB_HOST_LABEL || os.hostname(), account: accountName, role: 'owner', remoteBrowserUrl: process.env.WEB_REMOTE_BROWSER_URL || '', workspace: '/workspace', network: process.env.WEB_NETWORK || 'offline', claudeVersion: process.env.WEB_CLAUDE_VERSION || 'see capabilities', maxUpload: MAX_UPLOAD, maxEdit: MAX_EDIT });
      }
      // recheck=1: a failed Claude Code check is run again now (the page's 重试 button); a success is kept.
      if (url.pathname === '/api/chat/capabilities' && method === 'GET') return json(res, 200, await chat.capabilities({ recheck: url.searchParams.get('recheck') === '1' }));
      if (url.pathname === '/api/chat/catalog' && method === 'GET') return json(res, 200, await chat.catalog());
      if (url.pathname === '/api/claude/usage' && method === 'GET') return json(res, 200, await claudeService.usage({ refresh: url.searchParams.get('refresh') === '1' }));
      if (url.pathname === '/api/claude/settings' && method === 'GET') return json(res, 200, await claudeService.settings(await claudeScope(url.searchParams.get('directory'))));
      if (url.pathname === '/api/claude/config' && method === 'GET') return json(res, 200, await claudeService.config(await claudeScope(url.searchParams.get('directory'))));
      const panelMatch = /^\/api\/claude\/panels\/([a-z]+)$/.exec(url.pathname);
      if (panelMatch && method === 'GET') return json(res, 200, await claudeService.panel(panelMatch[1]));
      const inspectMatch = /^\/api\/chat\/([0-9a-f-]{36})\/inspect$/.exec(url.pathname);
      if (inspectMatch && method === 'GET') {
        const conv = findSession(inspectMatch[1]);
        if (conv.kind !== 'chat') throw new ApiError(400, '只有对话可以查看。');
        const kind = url.searchParams.get('kind');
        const data = await chat.inspect(conv, kind);
        // Same sanitising as the panels: no home or workspace paths in what the page shows.
        const text = JSON.stringify(data).split(process.env.HOME || '/home/node').join('~').split(root).join('/workspace');
        return json(res, 200, { kind, ...JSON.parse(text) });
      }
      if (url.pathname === '/api/claude/settings' && method === 'PUT') {
        const data = await bodyJSON(req);
        return json(res, 200, await claudeService.update(String(data.key || ''), data.value, await claudeScope(data.directory)));
      }
      if (url.pathname === '/api/chat/transcripts' && method === 'GET') {
        const byTranscript = new Map(sessions.filter(item => item.kind === 'chat').map(item => [item.claudeSessionId, item]));
        const transcripts = (await chat.listTranscripts()).map(item => ({ ...item, conversationId: byTranscript.get(item.id)?.id || null, archived: Boolean(byTranscript.get(item.id)?.archived) }));
        return json(res, 200, { transcripts });
      }
      if (url.pathname === '/api/chat/open' && method === 'POST') {
        const data = await bodyJSON(req);
        const { session, existing } = await openTranscript(data.transcript, data);
        return json(res, existing ? 200 : 201, { ...session, status: chat.status(session), existing });
      }
      const handoffMatch = /^\/api\/chat\/([0-9a-f-]{36})\/handoff$/.exec(url.pathname);
      if (handoffMatch && method === 'POST') {
        const conv = findSession(handoffMatch[1]);
        if (conv.kind !== 'chat') throw new ApiError(400, '只有对话可以交接。');
        const data = await bodyJSON(req);
        if (data.to === 'terminal') { const terminal = await handoffToTerminal(conv); return json(res, 201, { terminal, status: chat.status(conv) }); }
        if (data.to === 'web') { await reclaimFromTerminal(conv); return json(res, 200, { ok: true, status: chat.status(conv) }); }
        throw new ApiError(400, '无效的交接方向。');
      }
      if (url.pathname === '/api/sessions' && method === 'GET') return json(res, 200, await listSessions());
      if (url.pathname === '/api/sessions' && method === 'POST') {
        const { session, existing } = await createSession(await bodyJSON(req));
        return json(res, existing ? 200 : 201, { ...session, ...(session.kind === 'chat' ? { status: chat.status(session) } : {}), existing });
      }
      const sessionMatch = /^\/api\/sessions\/([0-9a-f-]{36})(\/transcript|\/messages)?$/.exec(url.pathname);
      if (sessionMatch) {
        const session = findSession(sessionMatch[1]);
        if (sessionMatch[2] === '/messages' && method === 'GET') {
          if (session.kind !== 'chat') throw new ApiError(400, '只有对话会话有结构化记录。');
          const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined;
          if (before !== undefined && !(Number.isSafeInteger(before) && before > 0)) throw new ApiError(400, '无效的历史位置。');
          const page = await chat.readTranscript(session.claudeSessionId, { before, exact: before !== undefined });
          if (!page) throw new ApiError(409, '历史记录已变化，请重新打开对话。');
          return json(res, 200, page);
        }
        if (sessionMatch[2] && session.kind === 'chat') throw new ApiError(400, '对话会话请在页面中查看记录。');
        if (sessionMatch[2] && method === 'GET') {
          const result = await tmux(['capture-pane', '-p', '-e', '-t', session.tmux, '-S', '-20000']);
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="terminal.txt"' });
          return res.end(result.stdout);
        }
        if (method === 'PATCH') {
          const data = await bodyJSON(req);
          if (data.name !== undefined) session.name = String(data.name || session.name).slice(0, 80);
          if (data.archived !== undefined && session.kind === 'chat') {
            // Archive only hides the conversation; a running turn must be stopped first.
            if (data.archived && chat.status(session).activity !== 'idle') throw new ApiError(409, '这段对话正在生成，请先停止生成再归档。');
            session.archived = Boolean(data.archived);
          }
          await saveSessions(); listChanged(); return json(res, 200, session);
        }
        if (method === 'DELETE') {
          if (session.kind === 'chat') {
            // Delete removes the web entry; ?purge=1 also deletes Claude Code's transcript file.
            const purge = url.searchParams.get('purge') === '1';
            const status = chat.status(session);
            if (status.writer !== 'web') throw new ApiError(409, '这段对话正在终端中进行，请先收回到对话或在终端中退出 Claude。');
            await chat.lock('open:' + session.claudeSessionId, async () => {
              await chat.forget(session).catch(error => { throw apiError(error); });
              // From here the conversation is deleted in the bridge (it can never start again), so the
              // web entry is always removed; a transcript that is still being written is kept and reported.
              let purged = false; let purgeError = '';
              if (purge) {
                const writers = await chat.externalWriters(session.claudeSessionId);
                if (writers.length) purgeError = `另一个 Claude 进程（PID ${writers.join(', ')}）仍在写入这段记录，记录文件没有删除。`;
                else purged = await chat.deleteTranscript(session.claudeSessionId);
              }
              sessions = sessions.filter(item => item.id !== session.id);
              await saveSessions(); listChanged();
              json(res, 200, { ok: true, purged, ...(purgeError ? { purgeError } : {}) });
            });
            return;
          }
          const linked = session.linkedChat && sessions.find(item => item.id === session.linkedChat);
          if (linked) { await reclaimFromTerminal(linked); return json(res, 200, { ok: true }); }
          await endTerminal(session); return json(res, 200, { ok: true });
        }
      }
      if (url.pathname === '/api/files' && method === 'GET') {
        const relative = url.searchParams.get('path') || '';
        const directory = await resolvePath(relative);
        // The trash folder of the files sidebar is not listed (it is managed in the 回收站 window).
        const entries = (await fsp.readdir(directory, { withFileTypes: true })).filter(entry => !(directory === root && entry.name === TRASH_NAME));
        const result = entries.slice(0, 2000).map(entry => ({ name: entry.name,
          type: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'link' : 'file' }));
        result.sort((a, b) => (a.type !== b.type ? (a.type === 'directory' ? -1 : b.type === 'directory' ? 1 : 0) : 0) || a.name.localeCompare(b.name));
        return json(res, 200, { path: relative, entries: result, truncated: entries.length > 2000 });
      }
      if (url.pathname === '/api/file' && method === 'GET') {
        const filename = await resolvePath(url.searchParams.get('path'));
        const stat = await fsp.stat(filename);
        if (!stat.isFile()) throw new ApiError(400, '请选择文件。');
        if (url.searchParams.get('download') === '1') {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filename))}` });
          fs.createReadStream(filename).pipe(res); return;
        }
        if (stat.size > MAX_EDIT) throw new ApiError(413, '文件大于 2 MB，请下载或在终端中编辑。');
        const data = await fsp.readFile(filename);
        if (data.includes(0)) throw new ApiError(415, '此文件无法作为文本编辑，请下载查看。');
        return json(res, 200, { path: url.searchParams.get('path'), content: data.toString('utf8'), size: stat.size });
      }
      if (url.pathname === '/api/file' && method === 'PUT') {
        const filename = await resolvePath(url.searchParams.get('path'), true);
        if (filename === root) throw new ApiError(400, '请选择文件名。');
        if (url.searchParams.get('overwrite') !== '1') {
          try { await fsp.lstat(filename); throw new ApiError(409, '文件已存在。'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        const data = await readBody(req, MAX_UPLOAD);
        await fsp.writeFile(filename, data, { flag: url.searchParams.get('overwrite') === '1' ? 'w' : 'wx', mode: 0o600 });
        return json(res, 200, { ok: true, size: data.length });
      }
      if (url.pathname === '/api/folders' && method === 'POST') {
        const data = await bodyJSON(req);
        await fsp.mkdir(await resolvePath(data.path, true), { mode: 0o700 });
        return json(res, 201, { ok: true });
      }
      if (url.pathname === '/api/files/archive' && method === 'GET') {
        const archive = await fileOps.zip(url.searchParams.getAll('path'));   // checked before any byte is sent
        // check=1: only the check (name, entries, skipped links), so the page can report an error instead of saving one.
        if (url.searchParams.get('check') === '1') return json(res, 200, { filename: archive.filename, entries: archive.entries, skipped: archive.skipped.length });
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(archive.filename)}`,
          'Cache-Control': 'no-store', 'X-Skipped-Links': String(archive.skipped.length) });
        try { await archive.write(res); res.end(); } catch { res.destroy(); }   // a file vanished mid-stream: the download fails visibly
        return;
      }
      const fileAction = /^\/api\/files\/(copy|move|rename|trash)$/.exec(url.pathname);
      if (fileAction && method === 'POST') return json(res, 200, await fileOps[fileAction[1]](await bodyJSON(req)));
      if (url.pathname === '/api/exchange/marks' && method === 'GET') return json(res, 200, exchangeMarks.list());
      if (url.pathname === '/api/exchange/marks/dismiss' && method === 'POST') return json(res, 200, await exchangeMarks.dismiss((await bodyJSON(req)).sessionId));
      if (url.pathname === '/api/exchange/clean' && method === 'POST') return json(res, 200, await exchangeMarks.clean((await bodyJSON(req)).files));
      if (url.pathname === '/api/exchange/held' && method === 'GET') return json(res, 200, await exchangeMarks.held());
      if (url.pathname === '/api/exchange/held/restore' && method === 'POST') return json(res, 200, await exchangeMarks.restore((await bodyJSON(req)).ids));
      if (url.pathname === '/api/trash' && method === 'GET') return json(res, 200, await fileOps.listTrash());
      if (url.pathname === '/api/trash/restore' && method === 'POST') return json(res, 200, await fileOps.restore(await bodyJSON(req)));
      if (url.pathname === '/api/trash/purge' && method === 'POST') return json(res, 200, await fileOps.purge(await bodyJSON(req)));
      if (url.pathname === '/api/file' && method === 'DELETE') {
        const filename = await resolvePath(url.searchParams.get('path'));
        if (filename === root || !(await fsp.lstat(filename)).isFile()) throw new ApiError(400, '此操作仅支持普通文件。');
        await fsp.unlink(filename);
        return json(res, 200, { ok: true });
      }
      throw new ApiError(404, '接口不存在。');
    }
    if (method !== 'GET' && method !== 'HEAD') throw new ApiError(405, '不支持此请求。');
    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const filename = path.resolve(publicDir, relative);
    if (!filename.startsWith(publicDir + path.sep)) throw new ApiError(403, '无效路径。');
    const stat = await fsp.stat(filename);
    if (!stat.isFile()) throw new ApiError(404, '页面不存在。');
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'Content-Type': mime[path.extname(filename)] || 'application/octet-stream', 'Content-Length': stat.size });
    if (method === 'HEAD') return res.end();
    fs.createReadStream(filename).pipe(res);
  } catch (caught) {
    const error = caught.code === 'EROFS' ? new ApiError(403, '这个位置是只读的。inbox 里的资料可以复制到别处再修改；要移除，请用“NAS 同步”窗口里的“从 NAS 取”。') : caught;
    if (!res.headersSent) json(res, error.status || (error.code === 'ENOENT' ? 404 : 500), { error: error.status ? error.message : '操作失败，请检查终端或服务日志。' });
    else res.destroy();
    if (!error.status && error.code !== 'ENOENT') console.error('Request failed:', error.code || error.name);
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
server.on('upgrade', (req, socket, head) => {
  try {
    if (!hostAllowed(req) || !authorized(req)) throw new ApiError(401, 'Unauthorized');
    checkOrigin(req);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') throw new ApiError(404, 'Not found');
    if (url.searchParams.has('chat')) {
      // Structured chat shares the /ws path so the account gateway forwards it unchanged.
      // epoch/after let a reconnecting browser continue from its last event without gaps.
      const chatSession = findSession(url.searchParams.get('chat'));
      if (chatSession.kind !== 'chat') throw new ApiError(404, 'Not found');
      const cursor = { epoch: url.searchParams.get('epoch') || '', after: url.searchParams.has('after') ? Number(url.searchParams.get('after')) : undefined };
      return wss.handleUpgrade(req, socket, head, ws => { chat.attach(ws, chatSession, cursor).catch(() => ws.close(1011, 'Chat unavailable')); });
    }
    if (url.searchParams.has('events')) {
      // Account-wide status feed for the sidebar (state of every conversation, not their content).
      return wss.handleUpgrade(req, socket, head, ws => {
        if (statusClients.size >= 16) return ws.close(1008, 'Too many connections');
        statusClients.add(ws);
        ws.on('error', () => {}); ws.on('close', () => statusClients.delete(ws));
        ws.on('message', () => {});
        ws.send(JSON.stringify({ type: 'hello' }));
      });
    }
    const session = findSession(url.searchParams.get('session'));
    if (session.kind === 'chat') throw new ApiError(404, 'Not found');
    const cols = Math.max(20, Math.min(400, Number(url.searchParams.get('cols')) || 120));
    const rows = Math.max(5, Math.min(200, Number(url.searchParams.get('rows')) || 32));
    wss.handleUpgrade(req, socket, head, ws => {
      const clients = connections.get(session.id) || new Set();
      if (clients.size >= 8) return ws.close(1008, 'Too many connections');
      clients.add(ws); connections.set(session.id, clients);
      let terminal;
      try {
        terminal = pty.spawn('tmux', [...tmuxBase, 'attach-session', '-t', session.tmux], {
          name: 'xterm-256color', cols, rows, cwd: root,
          env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'C.UTF-8' },
        });
      } catch {
        clients.delete(ws); return ws.close(1011, 'Unable to attach terminal');
      }
      ws.send(JSON.stringify({ type: 'ready', session: session.id }));
      terminal.onData(data => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount > 8 * 1024 * 1024) return ws.close(1013, 'Client too slow');
        ws.send(JSON.stringify({ type: 'output', data }));
      });
      terminal.onExit(({ exitCode }) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'exit', code: exitCode })); ws.close(1000, 'Terminal detached');
        }
      });
      ws.on('message', message => {
        try {
          const data = JSON.parse(message.toString());
          if (data.type === 'input' && typeof data.data === 'string' && data.data.length <= 262144) terminal.write(data.data);
          else if (data.type === 'resize' && Number.isInteger(data.cols) && Number.isInteger(data.rows)) {
            terminal.resize(Math.max(20, Math.min(400, data.cols)), Math.max(5, Math.min(200, data.rows)));
          }
        } catch { ws.close(1008, 'Invalid terminal message'); }
      });
      ws.on('error', () => {});
      ws.on('close', () => {
        clients.delete(ws);
        try { terminal.kill(); } catch { /* Client is already detached. */ }
      });
    });
  } catch (error) {
    socket.end(`HTTP/1.1 ${error.status || 400} Rejected\r\nConnection: close\r\n\r\n`);
  }
});

// Remove only a stale socket, never an arbitrary file at this location.
await fsp.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
try {
  const stat = await fsp.lstat(socketPath);
  if (!stat.isSocket()) throw new Error('Web socket path is occupied by a non-socket file');
  const active = await new Promise(resolve => {
    const probe = net.createConnection(socketPath);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => resolve(false));
  });
  if (active) throw new Error('Another workspace server is already running');
  await fsp.unlink(socketPath);
} catch (error) { if (error.code !== 'ENOENT') throw error; }
server.listen(socketPath, async () => {
  await fsp.chmod(socketPath, 0o600);
  console.log('Claude Workspace ready on private Unix socket; access key stored in the private user volume.');
});
async function shutdown() {
  exchangeMarks.close();   // turns cut off by a restart are not finished turns
  setTimeout(() => process.exit(0), 12000).unref();
  for (const clients of connections.values()) for (const ws of clients) ws.close(1001, 'Server restarting');
  for (const ws of statusClients) ws.close(1001, 'Server restarting');
  // Wait for every chat process to exit so none is left writing a transcript.
  await chat.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
