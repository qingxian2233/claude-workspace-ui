// A small WebDAV server for the NAS sync tests: HTTPS on 127.0.0.1 with a throw-away certificate for "nas.test",
// files in memory, Basic auth, one user confined to /dav. `faults` are functions (req, state) → status | 'cut' |
// { status, headers } | undefined, tried on every request before it is served. Needs the openssl command.
import https from 'node:https';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { execFileSync } from 'node:child_process';

export async function certificate(directory, host = 'nas.test') {
  const key = path.join(directory, 'tls.key'); const cert = path.join(directory, 'tls.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=' + host, '-addext', 'subjectAltName=DNS:' + host], { stdio: 'ignore' });
  return { key: await fsp.readFile(key, 'utf8'), cert: await fsp.readFile(cert, 'utf8') };
}
export async function startWebDav({ key, cert, username = 'sync-user', password = 'correct horse', port = 0, address = '127.0.0.1' }) {
  const files = new Map(); const folders = new Set(['/dav']); const requests = []; const state = { files, folders, requests, faults: [], username, password };
  const parent = name => name.slice(0, name.lastIndexOf('/'));
  const server = https.createServer({ key, cert }, async (req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'https://nas.test').pathname).replace(/\/$/, '');
    const entry = { method: req.method, path: name, authorization: req.headers.authorization, host: req.headers.host }; requests.push(entry);
    const answer = (status, headers = {}, body = '') => { res.writeHead(status, headers); res.end(body); };
    for (const fault of state.faults) {
      const result = await fault(req, state, name); if (result === undefined) continue;
      if (result === 'cut') return req.socket.destroy();
      req.resume(); return typeof result === 'number' ? answer(result) : answer(result.status, result.headers);
    }
    if (req.headers.authorization !== 'Basic ' + Buffer.from(`${state.username}:${state.password}`).toString('base64')) { req.resume(); return answer(401); }
    if (name !== '/dav' && !name.startsWith('/dav/')) { req.resume(); return answer(404); }
    if (req.method === 'PUT') {
      const chunks = []; try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
      if (!folders.has(parent(name))) return answer(409);
      files.set(name, Buffer.concat(chunks)); return answer(201);
    }
    req.resume();
    if (req.method === 'PROPFIND') {
      const directory = folders.has(name); if (!directory && !files.has(name)) return answer(404);
      const props = directory ? '<D:resourcetype><D:collection xmlns:D="DAV:"/></D:resourcetype>' : `<D:resourcetype></D:resourcetype><D:getcontentlength>${files.get(name).length}</D:getcontentlength>`;
      return answer(207, { 'Content-Type': 'application/xml' }, `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>x</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
    }
    if (req.method === 'GET') return files.has(name) ? answer(200, {}, files.get(name)) : answer(404);
    if (req.method === 'MKCOL') { if (folders.has(name) || files.has(name)) return answer(405); if (!folders.has(parent(name))) return answer(409); folders.add(name); return answer(201); }
    if (req.method === 'DELETE') return answer(files.delete(name) ? 204 : 404);
    if (req.method === 'MOVE') {
      const target = new URL(req.headers.destination); const to = decodeURIComponent(target.pathname);
      if (target.host !== req.headers.host) return answer(502);
      if (!files.has(name)) return answer(404);
      if (files.has(to) && req.headers.overwrite === 'F') return answer(412);
      files.set(to, files.get(name)); files.delete(name); return answer(201);
    }
    answer(405);
  });
  await new Promise(resolve => server.listen(port, address, resolve));
  return Object.assign(state, { port: server.address().port, uploads: () => requests.filter(item => item.method === 'PUT'), close: () => { server.closeAllConnections(); server.close(); } });
}
