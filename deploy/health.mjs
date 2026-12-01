import net from 'node:net';

const socketPath = process.env.EGRESS_SOCKET || '/run/claude-egress/proxy.sock';
const socket = net.createConnection(socketPath);
const timer = setTimeout(() => { socket.destroy(); process.exit(1); }, 7000);
let response = '';
socket.on('connect', () => socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Connection: Keep-Alive\r\n\r\n'));
socket.on('data', chunk => {
  response += chunk.toString('latin1');
  if (response.includes('\r\n\r\n')) {
    clearTimeout(timer);
    socket.destroy();
    process.exit(/^HTTP\/1\.\d 200\b/.test(response) ? 0 : 1);
  }
});
socket.on('error', () => { clearTimeout(timer); process.exit(1); });
