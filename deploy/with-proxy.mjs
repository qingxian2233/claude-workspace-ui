import { startProxyRelay } from './proxy-relay.mjs';

const proxy = 'http://127.0.0.1:18080';
for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) process.env[name] = proxy;
process.env.NO_PROXY = process.env.no_proxy = 'localhost,127.0.0.1,::1';
process.env.WEB_NETWORK = 'proxy';
await startProxyRelay(process.env.EGRESS_SOCKET || '/run/claude-egress/proxy.sock');
console.log('Workspace loopback proxy ready; upstream is a Unix socket with no direct fallback.');
await import('../backend/server.mjs');
