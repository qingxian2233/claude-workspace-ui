#!/usr/bin/env node
// Stands in for `ssh -N -L …` in tests/client.cjs: a plain TCP relay to the "server" port on this machine.
// FAKE_SSH_FILE holds the behaviour, read at each start: ok | wait | denied | refused | hostkey.
import fs from 'node:fs';
import net from 'node:net';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args) + '\n');
const mode = fs.readFileSync(process.env.FAKE_SSH_FILE, 'utf8').trim();
const quit = text => { process.stderr.write(text + '\r\n'); process.exit(255); };
if (mode === 'denied') quit('me@server.test: Permission denied (publickey,password).');
if (mode === 'refused') quit('ssh: connect to host server.test port 22: Connection refused');
if (mode === 'hostkey') quit('Host key verification failed.');
if (mode === 'wait') setInterval(() => {}, 1000);
else {
  const [, localPort, , remotePort] = args[args.indexOf('-L') + 1].split(':');
  net.createServer({ allowHalfOpen: true }, client => {
    const server = net.connect({ port: Number(remotePort), host: '127.0.0.1', allowHalfOpen: true });
    server.on('error', () => { process.stderr.write('channel 2: open failed: connect failed: Connection refused\r\n'); client.destroy(); });
    client.on('error', () => server.destroy()); client.on('close', () => server.destroy()); server.on('close', () => client.destroy());
    client.pipe(server).pipe(client);
  }).on('error', () => quit(`bind [127.0.0.1]:${localPort}: Address already in use\nCould not request local forwarding.`)).listen(Number(localPort), '127.0.0.1');
}
