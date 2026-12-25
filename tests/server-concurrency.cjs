// Concurrency regressions through the REAL HTTP/WS server (backend/server.mjs + chat-bridge.mjs) with the
// scripted fake CLI — no browser, no model. Usage: node tests/server-concurrency.cjs [results.json] [port]
// Needs tmux and the `ws` package from local node_modules or CW_NODE_MODULES.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { startStack, repo } = require('./e2e/harness.cjs');
const WebSocket = require(path.join(process.env.CW_NODE_MODULES || path.join(repo, 'node_modules'), 'ws'));

const out = process.argv[2];
const port = Number(process.argv[3] || 18660);
const results = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const check = (condition, message) => { if (!condition) throw new Error(message); };
async function step(name, fn) {
  // As in concurrency-regression.mjs: the server finds a terminal's Claude process through Linux /proc.
  if (process.platform !== 'linux' && name.startsWith('S4') && name.includes('交接已启动终端时删除')) { results.push({ test: name, pass: true, skipped: true }); console.log('SKIP ', name, '— needs Linux /proc; run npm run test:linux'); return; }
  const started = Date.now();
  try { const detail = await fn(); results.push({ test: name, pass: true, ms: Date.now() - started, ...(detail ? { detail } : {}) }); console.log('PASS ', name); }
  catch (error) { results.push({ test: name, pass: false, ms: Date.now() - started, error: String(error.message).slice(0, 500) }); console.log('FAIL ', name, '\n    ', error.message); }
}

(async () => {
  // Every start answers `initialize` 700 ms late, so deletions can land while a process is initializing.
  const stack = await startStack({ port, label: 'conc', env: { FAKE_EXIT_DELAY_MS: '400', FAKE_INIT_DELAY_MS: '700' } });
  let cookie = '';
  const headers = extra => ({ 'X-Workspace-Request': '1', Origin: stack.origin, Cookie: cookie, ...extra });
  const http = async (method, url, data) => {
    const response = await fetch(stack.origin + url, { method, headers: headers(data ? { 'Content-Type': 'application/json' } : {}), body: data ? JSON.stringify(data) : undefined });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
  await step('根页面与静态资源由生产后端提供', async () => {
    const page = await fetch(stack.origin + '/'); const html = await page.text();
    check(page.status === 200 && html.includes('Claude Workspace'), 'index.html not served: ' + page.status);
    const script = await fetch(stack.origin + '/app.js');
    check(script.status === 200 && (script.headers.get('content-type') || '').includes('javascript'), 'app.js not served');
    return { pageStatus: page.status, scriptStatus: script.status };
  });
  await step('单实例拒绝第二个网页账号名', async () => {
    const response = await fetch(stack.origin + '/api/login', { method: 'POST', headers: { 'X-Workspace-Request': '1', Origin: stack.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ account: 'member', key: stack.key }) });
    check(response.status === 401, 'unexpected login status ' + response.status);
    return { rejected: 'member', allowed: 'owner' };
  });
  const login = await fetch(stack.origin + '/api/login', { method: 'POST', headers: { 'X-Workspace-Request': '1', Origin: stack.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ account: 'owner', key: stack.key }) });
  cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const socket = conversationId => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?chat=${conversationId}`, { headers: { Cookie: cookie, Origin: stack.origin } });
    ws.frames = []; ws.closed = null;
    ws.on('message', raw => ws.frames.push(JSON.parse(raw.toString())));
    ws.on('close', (code, reason) => { ws.closed = { code, reason: reason.toString() }; });
    ws.on('error', reject);
    ws.waitFor = async (predicate, timeout = 10000, label = 'frame') => { const end = Date.now() + timeout; for (;;) { const found = ws.frames.find(predicate); if (found) return found; if (Date.now() > end) throw new Error('timeout ' + label); await sleep(20); } };
    ws.on('open', async () => { try { await ws.waitFor(f => f.type === 'synced'); resolve(ws); } catch (error) { reject(error); } });
  });
  const user = (ws, uuid, text) => ws.send(JSON.stringify({ type: 'user', uuid, text, attachments: [] }));
  const newConv = async name => (await http('POST', '/api/sessions', { kind: 'chat', name })).body;
  const spawns = tid => stack.log().filter(e => e.event === 'spawn' && e.tid === tid);
  const aliveFor = tid => spawns(tid).filter(e => stack.alive(e.pid));
  const waitSpawn = async tid => { const end = Date.now() + 8000; while (!spawns(tid).length) { if (Date.now() > end) throw new Error('no spawn'); await sleep(10); } };
  // After DELETE has answered: no process of the transcript is alive, none starts later, the record is gone.
  const assertDeleted = async (conv, label) => {
    check(aliveFor(conv.claudeSessionId).length === 0, `${label}: process alive right after DELETE returned`);
    const at = Date.now(); await sleep(1200);
    check(!stack.log().some(e => e.event === 'spawn' && e.tid === conv.claudeSessionId && e.time > at), `${label}: a process started after DELETE`);
    check(!(await http('GET', '/api/sessions')).body.some(item => item.id === conv.id), `${label}: record still listed`);
  };

  try {
    await step('S1 两个 WebSocket 同时提交同一 uuid → CLI 只收到一次，两个 ack 都成功', async () => {
      const conv = await newConv('同 uuid');
      const [a, b] = [await socket(conv.id), await socket(conv.id)];
      const uuid = crypto.randomUUID();
      user(a, uuid, '同一条'); user(b, uuid, '同一条');
      const [ackA, ackB] = [await a.waitFor(f => f.type === 'ack' && f.uuid === uuid), await b.waitFor(f => f.type === 'ack' && f.uuid === uuid)];
      check(ackA.ok && ackB.ok, 'both ok');
      check([ackA.duplicate, ackB.duplicate].sort().join() === 'false,true', 'one original, one duplicate');
      await a.waitFor(f => f.type === 'sdk' && f.message.type === 'result');
      const inputs = stack.log().filter(e => e.event === 'input' && e.type === 'user' && e.uuid === uuid).length;
      check(inputs === 1, `CLI inputs ${inputs}`);
      a.close(); b.close();
      return { acks: [ackA.duplicate, ackB.duplicate], cliInputs: inputs };
    });

    for (const timing of ['立即（历史扫描/启动前）', '进程已启动、初始化中']) {
      await step(`S2 首条消息与 HTTP DELETE 并发：${timing} → DELETE 返回时无存活进程，之后也不会启动`, async () => {
        const conv = await newConv('删除竞争 ' + timing);
        const ws = await socket(conv.id);
        user(ws, crypto.randomUUID(), '[slow 3] 第一条');
        if (timing.startsWith('进程')) await waitSpawn(conv.claudeSessionId);
        const response = await http('DELETE', '/api/sessions/' + conv.id);
        check(response.status === 200, 'DELETE ' + response.status + ' ' + JSON.stringify(response.body));
        await assertDeleted(conv, timing);
        const ack = ws.frames.find(f => f.type === 'ack');
        check(!ack || (ack.ok === false && ack.code === 'deleted'), 'never a success ack for a deleted conversation: ' + JSON.stringify(ack));
        check(ws.closed && ws.closed.code === 1008, 'socket closed as deleted: ' + JSON.stringify(ws.closed));
        return { spawned: spawns(conv.claudeSessionId).length, ack: ack ? (ack.ok ? 'ok' : ack.code) : 'none' };
      });
    }

    await step('S3 DELETE 与 POST /api/chat/open（同一历史）并发 → 至多一条记录、无残留进程；之后重新打开可正常使用', async () => {
      const conv = await newConv('删除与重开');
      const ws = await socket(conv.id); user(ws, crypto.randomUUID(), '建立记录');
      await ws.waitFor(f => f.type === 'sdk' && f.message.type === 'result', 15000); ws.close();
      const [removed, reopened] = await Promise.all([http('DELETE', '/api/sessions/' + conv.id), http('POST', '/api/chat/open', { transcript: conv.claudeSessionId })]);
      check(removed.status === 200, 'delete ' + removed.status);
      check([200, 201].includes(reopened.status), 'open ' + reopened.status);
      const records = (await http('GET', '/api/sessions')).body.filter(item => item.claudeSessionId === conv.claudeSessionId);
      check(records.length <= 1, 'at most one record: ' + records.length);
      check(aliveFor(conv.claudeSessionId).length === 0, 'no process left');
      const fresh = (await http('POST', '/api/chat/open', { transcript: conv.claudeSessionId })).body;
      check(fresh.id && fresh.id !== conv.id, 'reopen gives a new conversation');
      const ws2 = await socket(fresh.id); user(ws2, crypto.randomUUID(), '重新打开后继续');
      await ws2.waitFor(f => f.type === 'sdk' && f.message.type === 'result', 15000);
      check(aliveFor(conv.claudeSessionId).length === 1, 'exactly one writer');
      ws2.close();
      return { reopenedDuringDelete: reopened.status, recordsAfter: records.length };
    });

    // a) both requests at once: the deletion marks the conversation first, the in-flight handoff is refused (410) before it starts a terminal
    // b) DELETE sent the moment the terminal Claude has spawned (handoff still in flight): the handoff wins, DELETE gets a clear 409
    for (const order of ['同时发出', '交接已启动终端时删除']) {
      await step(`S4 DELETE 与终端交接并发（${order}）→ 一个成功、另一个明确冲突，无孤儿终端、无重叠写入者`, async () => {
        const conv = await newConv('删除与交接 ' + order);
        const ws = await socket(conv.id); user(ws, crypto.randomUUID(), 'hi');
        await ws.waitFor(f => f.type === 'sdk' && f.message.type === 'result', 15000);
        const tid = conv.claudeSessionId;
        let handoff, removal;
        if (order === '同时发出') [handoff, removal] = await Promise.all([http('POST', `/api/chat/${conv.id}/handoff`, { to: 'terminal' }), http('DELETE', '/api/sessions/' + conv.id)]);
        else {
          const pending = http('POST', `/api/chat/${conv.id}/handoff`, { to: 'terminal' });
          const end = Date.now() + 10000;
          while (!spawns(tid).some(e => e.mode === 'interactive')) { if (Date.now() > end) throw new Error('terminal never started'); await sleep(5); }
          removal = await http('DELETE', '/api/sessions/' + conv.id); handoff = await pending;
        }
        const ok = [handoff.status === 201, removal.status === 200];
        check(ok.filter(Boolean).length === 1, `exactly one succeeds: handoff ${handoff.status}, delete ${removal.status}`);
        if (order === '交接已启动终端时删除') check(ok[0] && removal.status === 409, 'handoff won, delete refused with 409');
        await sleep(600);
        const list = (await http('GET', '/api/sessions')).body;
        const interactive = spawns(tid).filter(e => e.mode === 'interactive');
        if (ok[0]) {
          check(list.some(item => item.id === conv.id && item.status.writer === 'terminal'), 'conversation kept, owned by the terminal');
          check(interactive.length === 1, 'one terminal writer');
          const back = await http('POST', `/api/chat/${conv.id}/handoff`, { to: 'web' });
          check(back.status === 200, 'reclaim after the refused delete');
          const again = await http('DELETE', '/api/sessions/' + conv.id);
          check(again.status === 200, 'deletion works once the web owns it again');
          check(aliveFor(tid).length === 0, 'nothing alive after the final delete');
        } else {
          check(!list.some(item => item.id === conv.id), 'conversation deleted');
          check(!list.some(item => item.linkedChat === conv.id), 'no orphan terminal for the deleted conversation');
          check(interactive.length === 0, 'no terminal Claude started');
        }
        const events = stack.log();
        const spans = events.filter(e => e.event === 'spawn' && e.tid === tid).map(e => ({ start: e.time, end: (events.find(x => x.event === 'exit' && x.pid === e.pid) || { time: Infinity }).time })).sort((a, b) => a.start - b.start);
        for (let i = 1; i < spans.length; i++) check(spans[i].start >= spans[i - 1].end, 'writers overlap');
        ws.close();
        return { handoff: handoff.status, delete: removal.status, conflict: (ok[0] ? removal : handoff).body.error };
      });
    }
  } finally {
    // S5: SIGTERM while a start is initializing → the server waits for its children before exiting.
    await step('S5 服务关闭与启动并发 → 进程退出时没有遗留的 CLI', async () => {
      const conv = await newConv('关闭竞争');
      const ws = await socket(conv.id); user(ws, crypto.randomUUID(), '[slow 3] 关闭时');
      await waitSpawn(conv.claudeSessionId);
      const code = await stack.stop();
      check(code === 0, 'server exit code ' + code);
      await sleep(200);
      const left = stack.log().filter(e => e.event === 'spawn' && stack.alive(e.pid));
      check(left.length === 0, 'CLI processes left: ' + left.map(e => e.pid).join(','));
      return { serverExit: code };
    });
  }
  const summary = { kind: 'concurrency regressions through the real server.mjs (HTTP + WebSocket) with the scripted fake CLI', realClaudeUsed: false,
    date: new Date().toISOString(), passed: results.filter(r => r.pass).length, failed: results.filter(r => !r.pass).length, tests: results };
  if (out) fs.writeFileSync(out, JSON.stringify(summary, null, 2));
  console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
  process.exit(summary.failed ? 1 : 0);
})();
