import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const publicRoot = path.join(root, 'public');
const port = Number(process.env.PORT || 18460);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.py': 'text/plain; charset=utf-8' };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('/api/')) {
      if (req.method === 'GET' && (pathname === '/api/file' || pathname.endsWith('/transcript'))) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="preview.txt"' });
        return res.end('Claude Workspace frontend preview. This is demonstration content only.\n');
      }
      res.writeHead(501, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'This preview has no real backend. API calls are simulated in preview/mock.js.' }));
    }
    const previewName = { '/__preview__/mock.js': 'mock.js', '/__preview__/mock-chat.js': 'mock-chat.js' }[pathname];
    const base = previewName ? path.join(root, 'preview') : publicRoot;
    const target = path.resolve(base, previewName || '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!target.startsWith(base + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    let content = await fs.readFile(target);
    if (path.extname(target) === '.html') {
      content = Buffer.from(content.toString('utf8').replace('<head>', '<head>\n<script src="/__preview__/mock.js"></script>\n<script src="/__preview__/mock-chat.js"></script>'));
    }
    res.writeHead(200, { 'Content-Type': mime[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'" });
    res.end(content);
  } catch (error) { res.writeHead(error.code === 'ENOENT' ? 404 : 400); res.end('Not found'); }
});
server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n'));
server.listen(port, '127.0.0.1', () => console.log(`Frontend preview: http://127.0.0.1:${port}/\nLogin: owner or member; any non-empty demo key. Ctrl+C to stop.`));
