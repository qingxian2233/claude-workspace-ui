// The fake NAS as a container for tests/docker-boundary.sh. /tls holds the throw-away certificate. The log says
// what arrived and never contains the password.
import fs from 'node:fs';
import { startWebDav } from './fake-webdav.mjs';
const nas = await startWebDav({ key: fs.readFileSync('/tls/tls.key', 'utf8'), cert: fs.readFileSync('/tls/tls.crt', 'utf8'), username: process.env.FAKE_USER, password: process.env.FAKE_PASSWORD, address: '0.0.0.0', port: 8443 });
nas.faults.push((req, _state, name) => { console.log(req.method, name); });
console.log('ready');
process.on('SIGTERM', () => process.exit(0));
