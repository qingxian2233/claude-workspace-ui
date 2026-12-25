import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fs, createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';

const socketPath = process.env.WEB_SOCKET || '/run/claude-web/http.sock';
const stateDir = process.env.GATEWAY_STATE_DIR || '/state';
const routes = new Map(Object.entries(JSON.parse(process.env.WEB_ACCOUNTS_JSON || '{}')));
const nasRoutes = new Map(Object.entries(JSON.parse(process.env.WEB_NAS_ACCOUNTS_JSON || '{}')));
if (routes.size < 2 || [...routes].some(([name, socket]) => !/^[a-z][a-z0-9_-]{0,31}$/.test(name) || !path.isAbsolute(socket))
  || [...nasRoutes].some(([name, socket]) => !routes.has(name) || !path.isAbsolute(socket))) {
  throw new Error('Configure at least two fixed account names and absolute backend socket paths');
}
const publicOrigin = process.env.WEB_PUBLIC_ORIGIN || '';
const publicURL = publicOrigin ? new URL(publicOrigin) : null;
if (publicURL && (publicURL.protocol !== 'https:' || publicURL.origin !== publicOrigin
  || !publicURL.hostname.endsWith('.ts.net') || publicURL.username || publicURL.password)) throw new Error('Invalid public origin');
const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
await fs.mkdir(stateDir, { mode: 0o700, recursive: true });
const secretFile = path.join(stateDir, 'cookie-secret');
try { await fs.writeFile(secretFile, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
const secret = await fs.readFile(secretFile);
if (secret.length !== 32) throw new Error('Invalid gateway cookie secret');
const equal = (a, b) => {
  const x = Buffer.from(a || ''), y = Buffer.from(b || '');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const signature = value => crypto.createHmac('sha256', secret).update(value).digest('base64url');
const cookie = (req, name) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie || '')?.[1] || '';
const binding = value => crypto.createHash('sha256').update(value).digest('hex');
const isPublic = req => Boolean(publicURL && (req.headers.host || '').toLowerCase() === publicURL.host);
const allowed = req => isPublic(req) || /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host || '');
const originAllowed = req => isPublic(req) ? req.headers.origin === publicOrigin
  : [ `http://${req.headers.host}`, `https://${req.headers.host}` ].includes(req.headers.origin);
const cookieFlags = req => `; HttpOnly; SameSite=Strict; Path=/${isPublic(req) ? '; Secure' : ''}`;
function account(req) {
  const [name, expires, signed, extra] = cookie(req, 'cw_account').split('.');
  const value = cookie(req, 'cw_session');
  if (extra || !routes.has(name) || !value || !/^\d+$/.test(expires || '') || Number(expires) <= Date.now()) return null;
  return equal(signed, signature(`${name}.${expires}.${binding(value)}`)) ? name : null;
}
function securityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ws://localhost:* ws://127.0.0.1:*${publicURL ? ' ' + publicOrigin.replace(/^https:/, 'wss:') : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
}
function json(res, status, data) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); }
function backendHeaders(req) {
  const headers = { ...req.headers, cookie: `cw_session=${cookie(req, 'cw_session')}` };
  for (const name of ['connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']) delete headers[name];
  return headers;
}
function proxy(req, res, name, { body, onResponse } = {}) {
  const headers = backendHeaders(req);
  if (body) { headers['content-length'] = body.length; headers['content-type'] = 'application/json'; }
  const upstream = http.request({ socketPath: routes.get(name), method: req.method, path: req.url, headers }, response => {
    if (onResponse) return onResponse(response);
    const headers = { ...response.headers };
    delete headers.connection; delete headers['transfer-encoding'];
    if (req.url === '/api/logout') headers['set-cookie'] = [...(headers['set-cookie'] || []), `cw_account=${cookieFlags(req)}; Max-Age=0`];
    res.writeHead(response.statusCode, headers); response.pipe(res);
    response.on('error', () => res.destroy());
    res.on('close', () => response.destroy());
  });
  upstream.setTimeout(120000, () => upstream.destroy(new Error('Backend timeout')));
  upstream.on('error', () => { if (!res.headersSent) json(res, 502, { error: '工作区暂时不可用，请稍后重试。' }); else res.destroy(); });
  req.on('aborted', () => upstream.destroy());
  if (body) upstream.end(body); else req.pipe(upstream);
}
async function collect(stream, limit = 65536) {
  const chunks = []; let length = 0;
  for await (const chunk of stream) { length += chunk.length; if (length > limit) throw new Error('Body too large'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
function sessionFor(req, name) {
  return new Promise((resolve, reject) => {
    const check = http.request({ socketPath: routes.get(name), path: '/api/auth', headers: { host: req.headers.host || '', cookie: `cw_session=${cookie(req, 'cw_session')}` }, timeout: 10_000 }, response => {
      let text = ''; response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; if (text.length > 65536) check.destroy(new Error('too large')); });
      response.on('error', reject);
      response.on('end', () => { try { const data = JSON.parse(text); resolve(response.statusCode === 200 && data.authenticated === true ? data : null); } catch (error) { reject(error); } });
    });
    check.on('timeout', () => check.destroy(new Error('timeout'))); check.on('error', reject); check.end();
  });
}
async function forwardNas(req, res, name) {
  const reply = (status, error, code) => {
    if (res.headersSent || res.destroyed) return res.destroy();
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(JSON.stringify({ error, code }));
  };
  const nasSocket = nasRoutes.get(name);
  if (!nasSocket) return reply(503, 'NAS 同步服务没有启用或正在重启。', 'nas_unavailable');
  let session;
  try { session = await sessionFor(req, name); } catch { return reply(502, '工作区暂时不可用。', 'workspace_unavailable'); }
  if (!session) return reply(401, '请先输入访问密钥。', 'login_required');
  if (session.conversationRunning === true && req.method === 'POST' && new URL(req.url, 'http://localhost').pathname === '/api/nas/tasks') return reply(409, '还有对话在运行，文件可能没写完。请等它完成或停止后再同步。', 'conversation_running');
  const headers = {};
  for (const name of ['host', 'origin', 'content-type', 'content-length', 'x-workspace-request']) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  const upstream = http.request({ socketPath: nasSocket, method: req.method, path: req.url, headers }, response => {
    res.writeHead(response.statusCode || 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.pipe(res); response.on('error', () => res.destroy());
  });
  upstream.on('error', () => reply(503, 'NAS 同步服务没有启用或正在重启。', 'nas_unavailable'));
  res.on('close', () => upstream.destroy()); req.pipe(upstream);
}
const attempts = [];
const server = http.createServer(async (req, res) => {
  securityHeaders(res);
  try {
    if (!allowed(req)) return json(res, 403, { error: '仅允许已配置的工作区入口。' });
    if (!req.url.startsWith('/') || req.url.startsWith('//')) return json(res, 400, { error: '无效请求。' });
    const url = new URL(req.url, 'http://localhost');
    if (!['GET', 'HEAD'].includes(req.method) && (!originAllowed(req) || req.headers['x-workspace-request'] !== '1')) return json(res, 403, { error: '请从当前工作区页面发起操作。' });
    if (url.pathname === '/health' && req.method === 'GET') {
      const healthy = await Promise.all([...routes.values()].map(socketPath => new Promise(resolve => {
        const request = http.get({ socketPath, path: '/health', headers: { Host: 'localhost' }, timeout: 3000 }, response => { response.resume(); resolve(response.statusCode === 200); });
        request.on('timeout', () => request.destroy()); request.on('error', () => resolve(false));
      })));
      return json(res, healthy.every(Boolean) ? 200 : 503, { ok: healthy.every(Boolean) });
    }
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const now = Date.now();
      while (attempts.length && now - attempts[0] >= 60000) attempts.shift();
      if (attempts.length >= 20) return json(res, 429, { error: '尝试次数较多，请一分钟后重试。' });
      attempts.push(now);
      let data;
      try { data = JSON.parse((await collect(req, 4096)).toString()); } catch { return json(res, 400, { error: '请求格式不正确。' }); }
      if (!routes.has(data?.account) || typeof data.key !== 'string') return json(res, 401, { error: '账号或访问密钥不正确。' });
      return proxy(req, res, data.account, { body: Buffer.from(JSON.stringify({ account: data.account, key: data.key })), onResponse: async response => {
        try {
          await collect(response);
          if (response.statusCode !== 200) return json(res, response.statusCode, { error: response.statusCode === 429 ? '尝试次数较多，请一分钟后重试。' : '账号或访问密钥不正确。' });
          const cookies = response.headers['set-cookie'] || [];
          const session = cookies.find(value => value.startsWith('cw_session='))?.split(';')[0].slice('cw_session='.length);
          if (!session) return json(res, 502, { error: '工作区登录暂时不可用。' });
          const expires = Date.now() + 8 * 3600_000;
          const value = `${data.account}.${expires}`;
          res.setHeader('Set-Cookie', [...cookies, `cw_account=${value}.${signature(`${value}.${binding(session)}`)}${cookieFlags(req)}; Max-Age=28800`]);
          json(res, 200, { ok: true, account: data.account });
        } catch { if (!res.headersSent) json(res, 502, { error: '工作区登录暂时不可用。' }); else res.destroy(); }
      }});
    }
    const name = account(req);
    if (url.pathname === '/api/auth' && req.method === 'GET') {
      if (!name) return json(res, 200, { authenticated: false });
      return proxy(req, res, name, { onResponse: async response => {
        try {
          const data = JSON.parse((await collect(response)).toString());
          json(res, response.statusCode, { authenticated: data.authenticated === true, ...(data.authenticated ? { account: name } : {}) });
        } catch { json(res, 502, { error: '工作区暂时不可用。' }); }
      }});
    }
    if (/^\/api\/nas(?:[/?]|$)/.test(url.pathname)) {
      if (!name) return json(res, 401, { error: '请先选择账号并输入访问密钥。' });
      return forwardNas(req, res, name);
    }
    if (url.pathname.startsWith('/api/')) {
      if (!name) return json(res, 401, { error: '请先选择账号并输入访问密钥。' });
      return proxy(req, res, name);
    }
    if (!['GET', 'HEAD'].includes(req.method)) return json(res, 405, { error: '不支持此请求。' });
    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const filename = path.resolve(publicDir, relative);
    if (!filename.startsWith(publicDir)) return json(res, 403, { error: '无效路径。' });
    const stat = await fs.stat(filename);
    if (!stat.isFile()) return json(res, 404, { error: '页面不存在。' });
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'Content-Type': mime[path.extname(filename)] || 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') return res.end();
    const stream = createReadStream(filename); stream.on('error', () => res.destroy()); stream.pipe(res);
  } catch (error) { if (!res.headersSent) json(res, error.code === 'ENOENT' ? 404 : 500, { error: '操作失败，请稍后重试。' }); else res.destroy(); }
});

const tunnels = new Set();
server.on('upgrade', (req, socket, head) => {
  const name = account(req);
  const fail = code => socket.end(`HTTP/1.1 ${code} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  if (!allowed(req) || !originAllowed(req)) return fail(403);
  if (!name) return fail(401);
  if (req.url !== '/ws' && !req.url.startsWith('/ws?')) return fail(404);
  const upstream = http.request({ socketPath: routes.get(name), path: req.url, method: 'GET', headers: {
    ...backendHeaders(req), Connection: 'Upgrade', Upgrade: 'websocket',
  }});
  upstream.setTimeout(10000, () => upstream.destroy());
  upstream.on('upgrade', (response, backend, upstreamHead) => {
    backend.setTimeout(0);
    const headers = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'];
    for (const key of ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) if (response.headers[key]) headers.push(`${key}: ${response.headers[key]}`);
    socket.write(headers.join('\r\n') + '\r\n\r\n');
    if (head.length) backend.write(head); if (upstreamHead.length) socket.write(upstreamHead);
    tunnels.add(socket); tunnels.add(backend);
    const close = () => { tunnels.delete(socket); tunnels.delete(backend); socket.destroy(); backend.destroy(); };
    socket.on('error', close); backend.on('error', close); socket.on('close', close); backend.on('close', close);
    socket.pipe(backend).pipe(socket);
  });
  upstream.on('response', response => { response.resume(); fail(response.statusCode || 502); });
  upstream.on('error', () => { if (!socket.destroyed) fail(502); });
  socket.on('error', () => upstream.destroy());
  upstream.end();
});

await fs.mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
try {
  const stat = await fs.lstat(socketPath);
  if (!stat.isSocket()) throw new Error('Gateway path occupied by a non-socket file');
  const active = await new Promise(resolve => { const probe = net.createConnection(socketPath); probe.once('connect', () => { probe.destroy(); resolve(true); }); probe.once('error', () => resolve(false)); });
  if (active) throw new Error('Another gateway is running');
  await fs.unlink(socketPath);
} catch (error) { if (error.code !== 'ENOENT') throw error; }
server.listen(socketPath, async () => { await fs.chmod(socketPath, 0o600); console.log('Account gateway ready; backends selected only by authenticated account cookies.'); });
function shutdown() { for (const socket of tunnels) socket.destroy(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
