import http from 'node:http';
import net from 'node:net';

const socketPath = process.env.WEB_SOCKET || '/run/claude-web/http.sock';
const port = Number(process.env.PORT || 8080);
const hopByHop = new Set(['connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function requestHeaders(headers) {
  const result = { ...headers };
  for (const name of hopByHop) delete result[name];
  return result;
}

const server = http.createServer((req, res) => {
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
