import { promises as fsp } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Write-then-rename with fsync: after a crash the file holds either the old state or the new one, never half.
export async function writeAtomic(file, data) {
  const temporary = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const handle = await fsp.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    await fsp.rename(temporary, file);
  } catch (error) { await fsp.rm(temporary, { force: true }).catch(() => {}); throw error; }
  const directory = await fsp.open(path.dirname(file), 'r').catch(() => null);
  if (directory) { await directory.sync().catch(() => {}); await directory.close(); }
}
