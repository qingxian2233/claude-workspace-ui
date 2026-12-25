// Minimal WebDAV client bound to one NAS.
//
// - Every request goes to the configured HTTPS origin; callers pass path segments, never a URL.
// - The TCP addresses are pinned (no DNS), the certificate must match the configured host name.
// - Redirects are never followed, to any host: a 3xx is an error. So the Authorization header can only ever
//   reach the configured origin. (Node's https module also ignores proxy environment variables.)
// - Errors carry our own text only; NAS response bodies and headers are not repeated.
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fail } from './errors.mjs';

const PROPFIND = '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/><getcontentlength/></prop></propfind>';
const TLS_ERRORS = /CERT|SELF_SIGNED|UNABLE_TO_|ERR_TLS|ERR_SSL|EPROTO/;

export function createDav({ endpoint, idleMs = 60_000, uploadReplyMs = 15 * 60_000, connectMs = 5000 }) {
  const agent = new https.Agent({ keepAlive: false, maxSockets: 4 });
  const pathOf = parts => '/' + [...endpoint.base, ...parts].map(encodeURIComponent).join('/');

  function networkError(error) {
    if (error?.status) return error;
    const code = String(error?.code || '');
    if (error?.name === 'AbortError' || code === 'ABORT_ERR') return fail(503, 'interrupted', '同步服务正在停止，任务已中断。');
    if (TLS_ERRORS.test(code)) return fail(502, 'tls', 'NAS 的 HTTPS 证书没有通过校验。');
    if (code === 'ECONNREFUSED') return fail(502, 'refused', 'NAS 拒绝连接，请检查地址、端口和服务状态。', { retryable: true });
    return fail(502, 'network', '与 NAS 的连接中断或无法建立。', { retryable: true });
  }

  // Resolves with the response (body unread). `body` is { stream, size, type }.
  async function send(credentials, method, parts, { headers = {}, body, signal } = {}) {
    const request = https.request({
      protocol: 'https:', hostname: endpoint.hostname, port: endpoint.port, path: pathOf(parts), method, agent, signal,
      ca: endpoint.ca, rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(net.isIP(endpoint.hostname) ? {} : { servername: endpoint.hostname }),
      // With several pinned addresses, one that does not answer is skipped for the next.
      autoSelectFamily: true, autoSelectFamilyAttemptTimeout: connectMs,
      lookup: (_host, options, done) => (options.all ? done(null, endpoint.addresses.map(address => ({ address, family: 4 }))) : done(null, endpoint.addresses[0], 4)),
      headers: { ...headers, Host: endpoint.host, 'User-Agent': 'claude-workspace-nas-sync',
        Authorization: 'Basic ' + Buffer.from(`${credentials.username}:${credentials.password}`, 'utf8').toString('base64'),
        ...(body ? { 'Content-Length': body.size, 'Content-Type': body.type || 'application/octet-stream' } : {}) },
    });
    request.setTimeout(idleMs, () => request.destroy(fail(504, 'timeout', 'NAS 长时间没有响应。', { retryable: true })));
    const responded = new Promise((resolve, reject) => { request.once('response', resolve); request.on('error', reject); });
    let feeding = Promise.resolve(); let feedError = null;
    if (body) feeding = pipeline(body.stream, request).then(() => { request.setTimeout(uploadReplyMs); }, error => { feedError = error; });
    else request.end();
    let response;
    try { response = await responded; }
    catch (error) { if (body) { await feeding; if (feedError?.status) throw feedError; } throw networkError(error); }
    response.on('error', () => {});
    const { statusCode } = response;
    if (statusCode >= 300 && !(statusCode === 404 || statusCode === 405 || statusCode === 409 || statusCode === 412)) {
      response.destroy(); request.destroy();
      if (statusCode < 400) throw fail(502, 'redirect', 'NAS 返回了重定向，已拒绝跟随。请使用 WebDAV 的最终地址，并在 AList 中关闭 302 直链（改用本机代理）。');
      if (statusCode === 401) throw fail(502, 'auth', 'NAS 不接受这个账号或密码。');
      if (response.headers['cf-mitigated']) throw fail(502, 'challenge', 'Cloudflare 拦截了同步请求（人机验证或防火墙规则）。请为这个域名的 WebDAV 路径放行，或改用不经过 Cloudflare 的地址。');
      if (statusCode === 413) throw fail(502, 'too_large_remote', 'NAS 或它前面的代理不接受这么大的文件（Cloudflare 免费版上限为 100 MB）。');
      if (statusCode === 403) throw fail(502, 'forbidden', 'NAS 账号没有这个操作的权限（需要 WebDAV 读取、管理，以及创建目录/上传、重命名、删除）。');
      if (statusCode === 507) throw fail(502, 'no_space', 'NAS 存储空间不足。');
      const retryable = statusCode >= 500 || statusCode === 423 || statusCode === 429 || statusCode === 408;
      throw fail(502, 'nas_status', `NAS 返回错误状态 ${statusCode}。`, { retryable });
    }
    if (body && statusCode < 300) { await feeding; if (feedError) { request.destroy(); throw networkError(feedError); } }
    return response;
  }
  async function drain(response, limit = 256 * 1024) {
    const chunks = []; let size = 0;
    try { for await (const chunk of response) { size += chunk.length; if (size > limit) throw fail(502, 'bad_reply', 'NAS 的回应过大，已停止读取。'); chunks.push(chunk); } }
    catch (error) { throw networkError(error); }
    return Buffer.concat(chunks).toString('utf8');
  }
  const unexpected = (response, action) => { response.destroy(); return fail(502, 'nas_status', `${action}失败，NAS 返回 ${response.statusCode}。`); };

  return {
    // null when there is nothing at this path.
    async stat(credentials, parts, { signal } = {}) {
      const response = await send(credentials, 'PROPFIND', parts, { headers: { Depth: '0' }, body: { stream: [Buffer.from(PROPFIND)], size: Buffer.byteLength(PROPFIND), type: 'application/xml; charset=utf-8' }, signal });
      if (response.statusCode === 404) { response.destroy(); return null; }
      if (response.statusCode !== 207) throw unexpected(response, '读取目录信息');
      const xml = (await drain(response)).replace(/<(\/?)[\w.-]+:/g, '<$1');
      if (!/<multistatus\b/.test(xml)) throw fail(502, 'bad_reply', '这个地址没有返回 WebDAV 内容，请检查 WebDAV 路径（AList 通常是 /dav）。');
      const length = /<getcontentlength\b[^>]*>\s*(\d+)\s*</.exec(xml);
      return { directory: /<collection\b/.test(xml), size: length ? Number(length[1]) : null };
    },
    async mkdir(credentials, parts, { signal } = {}) {
      const response = await send(credentials, 'MKCOL', parts, { signal });
      if (response.statusCode !== 201 && response.statusCode !== 200 && response.statusCode !== 405) throw unexpected(response, '创建文件夹');
      response.resume();
    },
    async put(credentials, parts, stream, size, { signal } = {}) {
      const response = await send(credentials, 'PUT', parts, { body: { stream, size }, signal });
      if (![200, 201, 204].includes(response.statusCode)) throw unexpected(response, '上传');
      response.resume();
    },
    // Content of a remote file as SHA-256; null when it is not exactly `size` bytes.
    async sha256(credentials, parts, size, { signal } = {}) {
      const response = await send(credentials, 'GET', parts, { signal });
      if (response.statusCode !== 200) throw unexpected(response, '读取 NAS 上的同名文件');
      const hash = crypto.createHash('sha256'); let seen = 0;
      try { for await (const chunk of response) { seen += chunk.length; if (seen > size) { response.destroy(); return null; } hash.update(chunk); } }
      catch (error) { throw networkError(error); }
      return seen === size ? hash.digest('hex') : null;
    },
    // Never replaces: `Overwrite: F` makes a WebDAV server answer 412 when the target exists. Returns false then.
    async move(credentials, from, to, { signal } = {}) {
      const response = await send(credentials, 'MOVE', from, { headers: { Destination: endpoint.origin + pathOf(to), Overwrite: 'F' }, signal });
      if (response.statusCode === 412) { response.destroy(); return false; }
      if (![200, 201, 204].includes(response.statusCode)) throw unexpected(response, '完成上传（重命名）');
      response.resume(); return true;
    },
    async remove(credentials, parts, { signal } = {}) { (await send(credentials, 'DELETE', parts, { signal })).resume(); },
  };
}
