// Runs the real nas-sync service as its own process against the fake WebDAV server on loopback (which the
// production configuration refuses). argv: JSON file with { mode, endpoint, accounts: { name: { remoteDir, exchangeDir, socketPath } }, stateDir, limits }.
import fs from 'node:fs';
import { createNasSync } from '../../nas-sync/service.mjs';
import { readKey } from '../../nas-sync/config.mjs';
const options = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const service = await createNasSync({ mode: options.mode, endpoint: options.endpoint, stateDir: options.stateDir, limits: options.limits, key: options.mode === 'folder' ? undefined : readKey(),
  accounts: new Map(Object.entries(options.accounts)), retryDelays: [50, 50], settle: options.settle });
for (const [account, server] of service.servers) server.listen(options.accounts[account].socketPath);
process.on('SIGTERM', async () => { await service.stop(); process.exit(0); });
