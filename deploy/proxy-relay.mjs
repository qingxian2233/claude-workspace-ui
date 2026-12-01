import net from 'node:net';

// The workspace has only loopback networking. This relay's upstream is always
// one mounted Unix socket; it never resolves or connects to an Internet host.
export function startProxyRelay(socketPath = '/run/claude-egress/proxy.sock', port = 18080) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(client => {
      let connected = false;
      const upstream = net.createConnection(socketPath);
      upstream.once('connect', () => { connected = true; });
      upstream.on('error', () => {
        if (!connected && !client.destroyed) client.end('HTTP/1.1 502 Proxy Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        else client.destroy();
      });
      client.on('error', () => upstream.destroy());
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => { if (!client.destroyed) client.end(); });
      client.pipe(upstream).pipe(client);
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
