import http from 'node:http';
// The WebDAV entrypoint starts as root to install its narrow firewall, then drops to UID 1000.
// Docker health checks retain UID 0 but have no DAC override; use the socket owner's identity.
if (process.getuid?.() === 0) { process.setgid(1000); process.setuid(1000); }
const request = http.get({ socketPath: process.env.NAS_HEALTH_SOCKET || '/run/nas-sync/1/http.sock', path: '/health', timeout: 3000 }, response => process.exit(response.statusCode === 200 ? 0 : 1));
request.on('timeout', () => process.exit(1)); request.on('error', () => process.exit(1));
