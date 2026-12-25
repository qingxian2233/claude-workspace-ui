import http from 'node:http';
import net from 'node:net';

const socketPath = process.env.WEB_SOCKET || '/run/claude-web/http.sock';
const nasSocketPath = process.env.NAS_SOCKET || '/run/nas-sync/http.sock';
const port = Number(process.env.PORT || 8080);
const hopByHop = new Set(['connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function requestHeaders(headers) {
  const result = { ...headers };
  for (const name of hopByHop) delete result[name];
  return result;
}

// NAS sync requests go straight to the nas-sync service: NAS credentials never pass through the workspace
// container, where Claude runs. The workspace is only asked who is logged in (it owns the login), with the
// browser's cookie and Host; its host check therefore applies here too. Which account it is does not depend on
// that answer: this gateway's nas-sync socket belongs to one account.
function login(req) {
  return new Promise((resolve, reject) => {
    const check = http.request({ socketPath, path: '/api/auth', headers: { host: req.headers.host || '', cookie: req.headers.cookie || '' }, timeout: 10_000 }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; if (text.length > 65536) check.destroy(new Error('too large')); });
      response.on('error', reject);
      response.on('end', () => {
        try { const data = JSON.parse(text); resolve(response.statusCode === 200 && data.authenticated === true ? data : null); }
        catch (error) { reject(error); }
      });
    });
    check.on('timeout', () => check.destroy(new Error('timeout'))); check.on('error', reject); check.end();
  });
}
async function forwardToNas(req, res) {
  const reply = (status, error, code) => {
    if (res.headersSent || res.destroyed) return res.destroy();
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close' }); res.end(JSON.stringify({ error, code }));
  };
  let session;
  try { session = await login(req); } catch { return reply(502, '工作区暂时不可用。', 'workspace_unavailable'); }
  if (!session) return reply(401, '请先输入访问密钥。', 'login_required');
  // Syncing starts only after the conversations have ended their turn.
  if (session.conversationRunning === true && req.method === 'POST' && new URL(req.url, 'http://localhost').pathname === '/api/nas/tasks') return reply(409, '还有对话在运行，文件可能没写完。请等它完成或停止后再同步。', 'conversation_running');
  // Only these headers travel on; the cookie does not.
  const headers = {};
  for (const name of ['host', 'origin', 'content-type', 'content-length', 'x-workspace-request']) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  const upstream = http.request({ socketPath: nasSocketPath, method: req.method, path: req.url, headers }, response => {
    res.writeHead(response.statusCode || 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.pipe(res); response.on('error', () => res.destroy());
  });
  upstream.on('error', () => reply(503, 'NAS 同步服务没有启用或正在重启。', 'nas_unavailable'));
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  if (/^\/api\/nas(?:[/?]|$)/.test(req.url)) { forwardToNas(req, res).catch(() => res.destroy()); return; }
  const upstream = http.request({ socketPath, method: req.method, path: req.url, headers: requestHeaders(req.headers) }, response => {
    const headers = { ...response.headers };
    delete headers.connection;
    delete headers['transfer-encoding'];
    res.writeHead(response.statusCode || 502, headers);
    response.pipe(res);
    response.on('error', () => res.destroy());
  });
  upstream.setTimeout(0);
  upstream.on('error', () => {
    if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Connection': 'close' }); res.end('Workspace unavailable'); }
    else res.destroy();
  });
  req.on('aborted', () => upstream.destroy());
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});

server.on('upgrade', (req, client, head) => {
  const upstream = http.request({ socketPath, method: 'GET', path: req.url, headers: { ...requestHeaders(req.headers), connection: 'Upgrade', upgrade: 'websocket' } });
  upstream.setTimeout(0);
  upstream.on('upgrade', (response, backend, upstreamHead) => {
    backend.setTimeout(0);
    const lines = [`HTTP/1.1 ${response.statusCode || 101} ${response.statusMessage || 'Switching Protocols'}`];
    for (const [name, value] of Object.entries(response.headers)) {
      if (Array.isArray(value)) for (const item of value) lines.push(`${name}: ${item}`);
      else if (value !== undefined) lines.push(`${name}: ${value}`);
    }
    client.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length) backend.write(head);
    if (upstreamHead.length) client.write(upstreamHead);
    const close = () => { client.destroy(); backend.destroy(); };
    client.on('error', close); backend.on('error', close);
    client.on('close', close); backend.on('close', close);
    client.pipe(backend).pipe(client);
  });
  upstream.on('response', response => {
    response.resume();
    if (!client.destroyed) client.end(`HTTP/1.1 ${response.statusCode || 502} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  upstream.on('error', () => { if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); });
  client.on('error', () => upstream.destroy());
  client.on('close', () => upstream.destroy());
  upstream.end();
});

server.on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));
server.listen(port, '0.0.0.0', () => console.log(`Local-only workspace gateway listening on ${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
