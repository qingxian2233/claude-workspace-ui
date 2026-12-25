// Builds the client package: node client/build.mjs [output.zip]     (default: dist/claude-workspace-client.zip)
// Only the files named here go in; config.json (the address someone entered) never does.
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadPublic } from './local-server.mjs';

const client = path.dirname(fileURLToPath(import.meta.url)); const repo = path.dirname(client);
const output = path.resolve(process.argv[2] || path.join(repo, 'dist', 'claude-workspace-client.zip'));
const TOP = 'claude-workspace/';
const entries = [];   // { name, body, mode }
const add = async (name, source, mode = 0o644) => entries.push({ name: TOP + name, body: await fs.readFile(source), mode });

const cmd = (await fs.readFile(path.join(client, 'start-windows.cmd'), 'latin1')).replace(/\r?\n/g, '\r\n');
if (/[^\x00-\x7f]/.test(cmd)) throw new Error('start-windows.cmd must stay ASCII: cmd.exe reads it in the local code page');
entries.push({ name: TOP + 'start-windows.cmd', body: Buffer.from(cmd, 'latin1'), mode: 0o644 });
await add('start-macos.command', path.join(client, 'start-macos.command'), 0o755);
for (const name of ['claude-workspace.mjs', 'local-server.mjs', 'tunnel.mjs', '说明.md']) await add(name, path.join(client, name));
for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.md']) await add(name, path.join(repo, name));
for (const name of (await fs.readdir(path.join(repo, 'licenses'))).sort()) await add('licenses/' + name, path.join(repo, 'licenses', name));

const pages = await loadPublic(path.join(repo, 'public')); pages.delete('/');
const html = pages.get('/index.html').body.toString('utf8');
for (const [, url] of html.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)="([^"]+)"/g)) if (!pages.has(url)) throw new Error(`index.html refers to ${url}, which is not in public/`);
const digest = crypto.createHash('sha256');
for (const name of [...pages.keys()].sort()) {
  const { body } = pages.get(name);
  digest.update(`${name}\0${body.length}\0`).update(body);
  entries.push({ name: `${TOP}public${name}`, body, mode: 0o644 });
}
const { version } = JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8'));
entries.push({ name: TOP + 'version.txt', body: Buffer.from(`Claude Workspace ${version}\nfrontend ${digest.digest('hex').slice(0, 16)}\n`), mode: 0o644 });

function crc32(buffer) {   // zlib.crc32 needs Node 20.15 / 22.2
  let crc = -1;
  for (const byte of buffer) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  return ~crc >>> 0;
}
const now = new Date();
const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
const parts = []; const directory = []; let offset = 0;
for (const { name, body, mode } of entries) {
  const file = Buffer.from(name, 'utf8'); const data = zlib.deflateRawSync(body, { level: 9 });
  const common = Buffer.alloc(26);   // the fields both headers share, from "version needed" on
  common.writeUInt16LE(20, 0); common.writeUInt16LE(0x0800, 2); common.writeUInt16LE(8, 4);   // UTF-8 names, deflate
  common.writeUInt16LE(time, 6); common.writeUInt16LE(date, 8); common.writeUInt32LE(crc32(body), 10);
  common.writeUInt32LE(data.length, 14); common.writeUInt32LE(body.length, 18); common.writeUInt16LE(file.length, 22);
  parts.push(Buffer.from('PK\x03\x04', 'latin1'), common, file, data);
  const rest = Buffer.alloc(14); rest.writeUInt32LE((0o100000 | mode) * 0x10000, 6); rest.writeUInt32LE(offset, 10);   // Unix mode: start-macos.command stays executable
  directory.push(Buffer.from('PK\x01\x02\x14\x03', 'latin1'), common, rest, file);
  offset += 30 + file.length + data.length;
}
const index = Buffer.concat(directory); const end = Buffer.alloc(22);
end.write('PK\x05\x06', 0, 'latin1'); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(index.length, 12); end.writeUInt32LE(offset, 16);
await fs.mkdir(path.dirname(output), { recursive: true });
await fs.writeFile(output, Buffer.concat([...parts, index, end]));
console.log(`${output}: ${entries.length} files, ${Math.round((offset + index.length + 22) / 1024)} KB`);
