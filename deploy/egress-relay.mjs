import net from 'node:net';
import fs from 'node:fs';

const socketPath = process.env.EGRESS_SOCKET || '/run/claude-egress/proxy.sock';
const peer = process.env.EGRESS_PEER_ADDRESS;
const port = Number(process.env.EGRESS_RELAY_PORT || 18882);
if (!peer || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('WireGuard relay target is not configured');
process.umask(0o077);
try { fs.unlinkSync(socketPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const clients = new Set();

const server = net.createServer(client => {
  clients.add(client);
  client.once('close', () => clients.delete(client));
  const upstream = net.createConnection({ host: peer, port });
  const timeout = setTimeout(() => upstream.destroy(new Error('WireGuard relay timeout')), 10000);
  let connected = false;
  upstream.once('connect', () => { connected = true; clearTimeout(timeout); });
  upstream.on('error', () => {
    clearTimeout(timeout);
    if (!connected && !client.destroyed) client.end('HTTP/1.1 502 Proxy Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    else client.destroy();
  });
  client.on('error', () => upstream.destroy());
  client.on('close', () => { clearTimeout(timeout); upstream.destroy(); });
  upstream.on('close', () => { clearTimeout(timeout); if (!client.destroyed) client.end(); });
  client.pipe(upstream).pipe(client);
});

server.on('error', error => { console.error(error.message); process.exit(1); });
server.listen(socketPath, () => {
  fs.chmodSync(socketPath, 0o600);
  console.log(`WireGuard Unix proxy ready for tunnel peer ${peer}:${port}; direct fallback is blocked.`);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  for (const client of clients) client.destroy();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
});
