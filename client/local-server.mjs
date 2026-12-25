// The page's own server on this computer: static files from the package, everything else streamed to the
// SSH tunnel. The browser sees one origin. Host, Origin and Cookie travel on unchanged, so the server's own
// login and origin checks keep deciding; the checks here only come in addition.
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { pipeline } from 'node:stream';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const HOP_BY_HOP = ['connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'expect'];
const without = (headers, names) => { const result = { ...headers }; for (const name of names) delete result[name]; return result; };

// Every file is read once at start: a request can only name an entry of this map, never a path on the disk.
export async function loadPublic(directory) {
  const files = new Map();
  async function walk(folder, prefix) {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(full, `${prefix}${entry.name}/`);
      else if (entry.isFile()) files.set(prefix + entry.name, { body: await fs.readFile(full), type: MIME[path.extname(entry.name)] || 'application/octet-stream' });
    }
  }
  await walk(directory, '/');
  if (!files.has('/index.html')) throw new Error('index.html is missing');
  files.set('/', files.get('/index.html'));
  return files;
}

export function createLocalServer({ files, port, tunnelPort, isUp }) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const ownOrigin = req => req.headers.origin === `http://${req.headers.host}`;
  // Reusing a connection saves one round trip through the tunnel for each GET.
  const agent = new http.Agent({ keepAlive: true, maxFreeSockets: 6 });
  // Everything else gets a fresh connection, but without "Connection: close": a server that answers before the end
  // of an upload (409, 413) would then cut the line, and the answer could get lost.
  const freshAgent = new http.Agent({ keepAlive: true });
  freshAgent.keepSocketAlive = () => false;   // never used twice: a request that changes something cannot be repeated
  const target = { host: '127.0.0.1', port: tunnelPort };
  const webSockets = new Set();

  // The same headers as the server sends with its own copy of the page.
  function securityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ws://127.0.0.1:${port} ws://localhost:${port}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
  }
  function fail(res, status, error, code) {
    if (res.headersSent || res.destroyed) return res.destroy();
    securityHeaders(res);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error, code }));
  }

  function forward(req, res, retried = false) {
    const plain = req.method === 'GET' || req.method === 'HEAD';   // no body: may use a kept connection and be repeated
    const headers = without(req.headers, plain ? [...HOP_BY_HOP, 'content-length', 'transfer-encoding'] : HOP_BY_HOP);
    const upstream = http.request({ ...target, method: req.method, path: req.url, headers, agent: plain ? agent : freshAgent });
    let answered = false;
    upstream.on('response', response => {
      answered = true;
      res.writeHead(response.statusCode, without(response.headers, ['connection', 'keep-alive', 'transfer-encoding', 'trailer']));
      // Streams with back-pressure; a download cut off on the way is cut off for the browser too.
      pipeline(response, res, () => {});
    });
    upstream.on('error', error => {
      if (answered || res.destroyed) return;
      // The other side closed an idle connection at the moment it was used again.
      if (plain && !retried && upstream.reusedSocket && error.code === 'ECONNRESET') return forward(req, res, true);
      if (isUp()) fail(res, 502, '服务器上的工作区没有响应，请稍后重试。', 'workspace_unavailable');
      else fail(res, 503, '与服务器的连接已断开，请查看客户端窗口。', 'tunnel_down');
    });
    res.once('close', () => upstream.destroy());   // the browser cancelled
    if (plain) return upstream.end();
    // After such an early answer: read the rest away, or the browser never sees it.
    res.once('finish', () => { req.unpipe(upstream); req.resume(); });
    req.pipe(upstream);
  }

  const server = http.createServer((req, res) => {
    if (!hosts.has(req.headers.host)) return fail(res, 403, `请从 http://127.0.0.1:${port}/ 打开。`, 'host_refused');
    if (!req.url.startsWith('/') || req.url.startsWith('//')) return fail(res, 400, '无效请求。', 'bad_request');
    const pathname = req.url.split('?')[0];
    if (pathname.startsWith('/api/') || pathname === '/health') {
      if (!['GET', 'HEAD'].includes(req.method) && !ownOrigin(req)) return fail(res, 403, '请从当前工作区页面发起操作。', 'origin_refused');
      if (!isUp()) return fail(res, 503, '与服务器的连接已断开，请查看客户端窗口。', 'tunnel_down');
      return forward(req, res);
    }
    if (!['GET', 'HEAD'].includes(req.method)) return fail(res, 405, '不支持此请求。', 'method_refused');
    const file = files.get(pathname);
    if (!file) return fail(res, 404, '页面不存在。', 'not_found');
    securityHeaders(res);
    res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.body.length });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  });
  server.requestTimeout = 0;   // an upload over a slow line may take longer than Node's 5 minutes

  server.on('upgrade', (req, client, head) => {
    client.on('error', () => client.destroy());
    const refuse = status => { if (!client.destroyed) client.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (!hosts.has(req.headers.host) || !ownOrigin(req)) return refuse(403);
    if (req.url.split('?')[0] !== '/ws') return refuse(404);
    if (!isUp()) return refuse(503);
    const upstream = http.request({ ...target, path: req.url, agent: false, headers: { ...without(req.headers, HOP_BY_HOP), connection: 'Upgrade', upgrade: 'websocket' } });
    client.once('close', () => upstream.destroy());
    upstream.on('upgrade', (response, backend, backendHead) => {
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      client.write(lines.join('\r\n') + '\r\n\r\n');
      if (backendHead.length) client.write(backendHead);
      if (head.length) backend.write(head);
      for (const socket of [client, backend]) { socket.setTimeout(0); socket.setNoDelay(true); }
      webSockets.add(client);
      backend.on('error', () => backend.destroy());
      backend.on('close', () => client.end());   // end, not destroy: what already arrived still reaches the browser
      client.on('close', () => { webSockets.delete(client); backend.destroy(); });
      client.pipe(backend); backend.pipe(client);
    });
    upstream.on('response', response => { response.resume(); refuse(response.statusCode); });
    upstream.on('error', () => refuse(502));
    upstream.end();
  });

  return {
    listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }),
    dropIdle: () => agent.destroy(),
    close() { server.close(); server.closeAllConnections(); for (const socket of webSockets) socket.destroy(); agent.destroy(); freshAgent.destroy(); },
  };
}
