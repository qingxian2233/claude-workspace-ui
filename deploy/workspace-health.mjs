import net from 'node:net';

const socketPath = process.env.WEB_SOCKET || '/run/claude-web/http.sock';
const socket = net.createConnection(socketPath);
const timer = setTimeout(() => { socket.destroy(); process.exit(1); }, 3000);
let response = '';
socket.on('connect', () => socket.write('GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'));
socket.on('data', chunk => {
  response += chunk.toString('utf8');
  if (response.includes('\r\n\r\n')) {
    clearTimeout(timer);
    socket.destroy();
    process.exit(/^HTTP\/1\.1 200\b/.test(response) ? 0 : 1);
  }
});
socket.on('error', () => { clearTimeout(timer); process.exit(1); });
