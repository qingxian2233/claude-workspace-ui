// NAS credentials, encrypted with AES-256-GCM under the Docker-secret key. The file is keyed by web account.
//
// The account and the NAS origin are authenticated with each record. A record copied to another account, or
// kept after the administrator points the service at another NAS, does not decrypt — so a password can never
// be sent to an origin it was not entered for.
import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { fail } from './errors.mjs';
import { writeAtomic } from './atomic.mjs';

export function createCredentialStore({ stateDir, key, origin }) {
  const file = path.join(stateDir, 'credentials.json');
  let queue = Promise.resolve();
  const serial = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };
  const aad = account => Buffer.from(JSON.stringify(['claude-workspace-nas-credential', 1, account, origin]));

  async function read() {
    let text;
    try { text = await fsp.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return new Map(); throw error; }
    const data = JSON.parse(text);
    if (data?.version !== 1 || typeof data.accounts !== 'object') throw fail(500, 'credentials_unreadable', '凭据文件的格式无法识别。');
    return new Map(Object.entries(data.accounts));
  }
  const write = records => writeAtomic(file, JSON.stringify({ version: 1, accounts: Object.fromEntries(records) }, null, 2));

  function check(username, password) {
    const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
    if (!text(username, 128) || username.includes(':') || username !== username.trim()) throw fail(400, 'bad_username', 'NAS 用户名无效。');
    if (!text(password, 1024)) throw fail(400, 'bad_password', 'NAS 密码无效。');
    if (username.toLowerCase() === 'admin') throw fail(400, 'admin_refused', '不能使用 AList 管理员账号，请新建一个只能访问同步目录的低权限账号。');
  }

  return {
    set(account, { username, password }) {
      check(username, password);
      return serial(async () => {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(aad(account));
        const data = Buffer.concat([cipher.update(JSON.stringify({ username, password }), 'utf8'), cipher.final()]);
        const records = await read();
        records.set(account, { alg: 'A256GCM', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'), updatedAt: new Date().toISOString() });
        await write(records);
      });
    },
    remove(account) { return serial(async () => { const records = await read(); if (records.delete(account)) await write(records); }); },
    // What the page may know: whether credentials exist and are usable. Never the user name or the password.
    async status(account) {
      const record = (await read()).get(account);
      if (!record) return { configured: false };
      try { await this.get(account); return { configured: true, updatedAt: record.updatedAt }; }
      catch (error) { if (error.code !== 'credentials_unusable') throw error; return { configured: false, updatedAt: record.updatedAt, problem: error.message }; }
    },
    async get(account) {
      const record = (await read()).get(account);
      if (!record) throw fail(409, 'no_credentials', '还没有配置 NAS 账号，请先在设置里填写。');
      try {
        const tag = Buffer.from(record.tag, 'base64'); if (tag.length !== 16) throw new Error('tag');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv, 'base64'), { authTagLength: 16 });
        decipher.setAAD(aad(account)); decipher.setAuthTag(tag);
        const { username, password } = JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.data, 'base64')), decipher.final()]).toString('utf8'));
        return { username, password };
      } catch { throw fail(409, 'credentials_unusable', '保存的 NAS 凭据无法解密（密钥或 NAS 地址已更换），请重新填写。'); }
    },
  };
}
