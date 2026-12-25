// Paged history: what the browser receives of a long conversation (backend/chat-history.mjs, chat-bridge.mjs, the
// real server and page; scripted fake CLI, no model). Usage: node tests/history-pages.cjs [port]
// Needs tmux and node_modules. With CW_PLAYWRIGHT=<playwright module> it also scrolls through the real page.
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto'); const assert = require('assert/strict');
const { startStack, repo } = require('./e2e/harness.cjs');
const WebSocket = require(path.join(process.env.CW_NODE_MODULES || path.join(repo, 'node_modules'), 'ws'));
const port = Number(process.argv[2] || 18690); const KB = 1024;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(probe, label, timeout = 10_000) { const end = Date.now() + timeout; for (;;) { const value = await probe(); if (value) return value; if (Date.now() > end) throw new Error('timeout waiting for ' + label); await sleep(30); } }
let passed = 0, failed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('PASS ', name); }
  catch (error) { failed++; console.log('FAIL ', name, '\n    ', String(error.stack).split('\n').slice(0, 3).join('\n     ')); }
}
const IMAGE = 'iVBORw0KGgo' + 'A'.repeat(300_000);
// `turns` questions; the one at `longTurn` runs 400 tools, so it spans several pages. Every tool result has an image
// (every 16th a big one), stored twice as Claude Code does. Tool calls run in parallel pairs.
function transcript(id, cwd, turns, longTurn) {
  const lines = []; const add = (type, message, extra = {}) => { const uuid = crypto.randomUUID(); lines.push(JSON.stringify({ type, uuid, sessionId: id, cwd, isSidechain: false, message, ...extra })); return uuid; };
  let tool = 0;
  for (let turn = 1; turn <= turns; turn++) {
    add('user', { role: 'user', content: `问题 ${turn} 😀` });
    const pairs = turn === longTurn ? 200 : 2;
    for (let pair = 0; pair < pairs; pair++) {
      const ids = [++tool, ++tool].map(number => 'toolu_' + number); const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: tool % 16 ? 'AAAA' : IMAGE } };
      for (const toolId of ids) add('assistant', { id: 'msg_' + toolId, role: 'assistant', model: 'fake', content: [{ type: 'thinking', thinking: '', signature: 'S'.repeat(900) }, { type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'echo ' + toolId + ' ' + '字'.repeat(150) } }] });
      for (const toolId of ids) add('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: [{ type: 'text', text: '结果 ' + toolId }, image] }] }, { toolUseResult: { stdout: 'x', originalFile: 'F'.repeat(2000), image } });
    }
    add('user', { role: 'user', content: 'hidden' }, { isMeta: true }); add('user', { role: 'user', content: 'hidden' }, { isSidechain: true });
    add('assistant', { id: 'end_' + turn, role: 'assistant', model: 'fake', content: [{ type: 'text', text: `回答 ${turn}` }] });
  }
  return { text: lines.join('\n') + '\n', tools: tool };
}
const textOf = message => typeof message.message.content === 'string' ? message.message.content : message.message.content.map(block => block.text || block.id || block.tool_use_id || '').join('');

(async () => {
  const { readPage, slimMessage, PAGE_BYTES } = await import('../backend/chat-history.mjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-history-')); const stack = await startStack({ port, label: 'hist' });
  const id = crypto.randomUUID(); const TURNS = 60; const seeded = transcript(id, stack.workspace, TURNS, 30);
  fs.mkdirSync(stack.transcriptDir(), { recursive: true }); const file = path.join(stack.transcriptDir(), id + '.jsonl'); fs.writeFileSync(file, seeded.text);
  let cookie = ''; const call = async (method, url, body, headers = {}) => { const response = await fetch(stack.origin + url, { method, headers: { Origin: stack.origin, 'X-Workspace-Request': '1', 'Content-Type': 'application/json', Cookie: cookie, ...headers }, body: body && JSON.stringify(body) }); const text = await response.text(); return { status: response.status, bytes: Buffer.byteLength(text), body: JSON.parse(text), headers: response.headers }; };
  const chat = async (conversation, query = '') => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?chat=${conversation}${query}`, { headers: { Origin: stack.origin, Cookie: cookie } }); socket.frames = []; socket.bytes = 0;
    socket.on('message', raw => { socket.bytes += raw.length; socket.frames.push(JSON.parse(raw)); }); socket.on('error', () => {});
    await until(() => socket.frames.some(frame => frame.type === 'synced') || socket.readyState > 1, 'synced'); assert.equal(socket.readyState, 1); return socket;
  };
  const say = (socket, text) => socket.send(JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), text, attachments: [] }));
  try {
    cookie = (await call('POST', '/api/login', { account: 'owner', key: stack.key })).headers.get('set-cookie').split(';')[0];
    const conversation = (await call('POST', '/api/chat/open', { transcript: id })).body.id; const url = `/api/sessions/${conversation}/messages`;

    await step('只留页面会显示的内容：没有图片数据、签名、整份文件；长输出截断并保留原长度', async () => {
      const original = { type: 'user', uuid: 'u', parent_tool_use_id: null, tool_use_result: { originalFile: 'SECRET' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: [{ type: 'text', text: 'y'.repeat(20_000) }, { type: 'image', source: { data: IMAGE } }] }] } }; const copy = structuredClone(original);
      const result = slimMessage(original).message.content[0]; assert.deepEqual(original, copy, 'the argument is unchanged');
      assert.deepEqual([result.content.length, result.full_length, result.is_error], [12_000, 20_000 + '\n[图片]'.length, true]);
      assert.equal(slimMessage({ ...original, tool_use_result: { stdout: 'out', stderr: 'err' }, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: '' }] } }).message.content[0].content, 'out\nerr');
      const call = slimMessage({ type: 'assistant', message: { id: 'm', content: [{ type: 'thinking', thinking: 'T', signature: 'SIG' }, { type: 'tool_use', id: 't', name: 'Edit', input: { edits: [{ old_string: 'o'.repeat(9000), new_string: 'n' }], plan: 'p'.repeat(9000), flag: true } }] } });
      const [thinking, use] = call.message.content; assert.deepEqual(thinking, { type: 'thinking', thinking: 'T' });
      assert.deepEqual([use.input.edits[0].old_string.length, use.input.edits[0].new_string, use.input.plan.length, use.input.flag], [8001, 'n', 9000, true]);
    });

    await step('倒着读文件：跨块的长行、多字节字符、空行、坏行、没有结尾换行都正确', async () => {
      const toMessage = entry => entry.n === undefined ? null : { type: 'assistant', n: entry.n, message: { content: [{ type: 'text', text: entry.text }] } };
      const texts = ['', '字'.repeat(300_000), 'a', '😀'.repeat(70_000), 'b'.repeat(262_143), 'c'.repeat(262_144), 'z']; const rows = texts.map((text, n) => JSON.stringify({ n, text }));
      for (const [name, body] of [['plain', rows.join('\n') + '\n'], ['gaps', '\n\n' + rows.join('\n\n') + '\n\n'], ['bad', 'not json\n' + rows.join('\n{"cut":\nnull\n') + '\n{"half'], ['open', rows.join('\n')]]) {
        const target = path.join(temp, name); fs.writeFileSync(target, body); const seen = []; let before; let rounds = 0;
        do { const page = await readPage(target, { before, toMessage, pageBytes: 1, exact: before !== undefined }); seen.unshift(...page.messages); before = page.before; assert.ok(++rounds < 20); } while (before);
        assert.deepEqual(seen.map(message => message.n), texts.map((_, n) => n), name); seen.forEach((message, n) => assert.ok(message.message.content[0].text === texts[n], name + ' ' + n));
      }
      fs.writeFileSync(path.join(temp, 'empty'), ''); assert.deepEqual(await readPage(path.join(temp, 'empty'), { toMessage }), { messages: [], before: null, truncated: false });
    });

    await step(`打开 ${(seeded.text.length / KB / KB).toFixed(0)} MB 的对话：只收到最近一页，不到 200 KB`, async () => {
      const socket = await chat(conversation); const history = socket.frames.filter(frame => frame.type === 'history'); assert.equal(history.length, 1);
      assert.ok(socket.bytes < 200 * KB, 'received ' + socket.bytes); assert.ok(history[0].before > 0 && history[0].truncated);
      assert.equal(textOf(history[0].messages.at(-1)), `回答 ${TURNS}`); socket.close();
    });

    await step('逐页往前取：不漏、不重、顺序正确，调用和结果不拆开；取到开头为止', async () => {
      const socket = await chat(conversation); let page = socket.frames.find(frame => frame.type === 'history'); socket.close(); const all = [...page.messages]; let pages = 1;
      for (;;) {
        const calls = new Set(page.messages.flatMap(message => Array.isArray(message.message.content) ? message.message.content.filter(block => block.type === 'tool_use').map(block => block.id) : []));
        for (const message of page.messages) for (const block of Array.isArray(message.message.content) ? message.message.content : []) if (block.type === 'tool_result') assert.ok(calls.has(block.tool_use_id), 'split from its call: ' + block.tool_use_id);
        if (page.before === null) break;
        const reply = await call('GET', `${url}?before=${page.before}`); assert.equal(reply.status, 200); assert.ok(reply.bytes < 1.5 * PAGE_BYTES, 'page of ' + reply.bytes); page = reply.body; all.unshift(...page.messages); pages++;
      }
      assert.ok(pages > 2); const expected = seeded.text.trim().split('\n').map(line => JSON.parse(line)).filter(entry => !entry.isMeta && !entry.isSidechain).map(entry => entry.uuid);
      assert.deepEqual(all.map(message => message.uuid), expected);
    });

    await step('不是我们给出的位置会被拒绝；未登录、不存在的对话取不到', async () => {
      const { before } = (await call('GET', url)).body;
      for (const bad of ['0', '-1', '1.5', 'x', '', '1e99']) assert.equal((await call('GET', `${url}?before=${bad}`)).status, 400, bad);
      for (const bad of [before - 1, before + 1, seeded.text.length * 9]) assert.equal((await call('GET', `${url}?before=${bad}`)).status, 409, String(bad));
      assert.equal((await call('GET', url, undefined, { Cookie: '' })).status, 401); assert.equal((await call('GET', `/api/sessions/${crypto.randomUUID()}/messages`)).status, 404);
    });

    await step('一轮进行到一半时打开：不再收到已完成消息的逐字数据，等待中的确认还在', async () => {
      const live = (await call('POST', '/api/sessions', { kind: 'chat', name: 'live', permissionMode: 'default' })).body.id; const first = await chat(live);
      say(first, '[tool made.txt]'); await until(() => first.frames.some(frame => frame.type === 'permission_request'), 'permission');
      await until(() => first.frames.some(frame => frame.message?.event?.type === 'message_stop'), 'message_stop'); await sleep(100);
      const second = await chat(live); const kinds = second.frames.map(frame => frame.message?.type || frame.type);
      assert.ok(!kinds.includes('stream_event'), kinds.join()); assert.ok(kinds.includes('assistant') && kinds.includes('permission_request'));
      const request = second.frames.find(frame => frame.type === 'permission_request'); second.send(JSON.stringify({ type: 'permission', requestId: request.requestId, decision: 'allow' }));
      await until(() => first.frames.some(frame => frame.message?.type === 'result'), 'result');
      // A browser that lost the connection still gets exactly what it missed.
      const hello = first.frames.find(frame => frame.type === 'hello'); const last = Math.max(...first.frames.map(frame => frame.seq || 0)); const again = await chat(live, `&epoch=${hello.epoch}&after=${last}`);
      assert.ok(again.frames[0].resume); assert.ok(!again.frames.some(frame => frame.seq || frame.type === 'history')); for (const socket of [first, second, again]) socket.close();
    });

    if (process.env.CW_PLAYWRIGHT) {
      const { chromium } = require(process.env.CW_PLAYWRIGHT); const browser = await chromium.launch({ executablePath: process.env.CW_CHROME || undefined, args: ['--disable-dev-shm-usage', ...(process.env.CW_CHROME ? ['--no-sandbox'] : [])] });
      try {
        const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
        const shot = name => process.env.CW_SHOTS && (fs.mkdirSync(process.env.CW_SHOTS, { recursive: true }), page.screenshot({ path: path.join(process.env.CW_SHOTS, name + '.png') }));
        const questions = () => page.evaluate(() => [...document.querySelectorAll('.msg-user .bubble')].map(node => Number(/\d+/.exec(node.textContent)[0])));
        const more = () => page.evaluate(() => document.querySelector('.history-more')?.textContent || null);
        await page.goto(stack.origin); await page.fill('#account-name', 'owner'); await page.fill('#access-key', stack.key); await page.click('#login-submit'); await page.waitForSelector('#app:not(.hidden)');
        await page.evaluate(conversation => activate(conversation), conversation); await until(async () => (await questions()).at(-1) === TURNS, 'the newest question');

        await step('页面：打开就在最新处，只加载了一部分', async () => {
          await sleep(300); const place = await page.evaluate(() => { const box = document.querySelector('#chat-scroll'); return box.scrollHeight - box.scrollTop - box.clientHeight; });
          assert.ok(place < 5, 'distance from the bottom: ' + place); assert.equal(await more(), '加载更早的消息'); assert.ok((await questions())[0] > 1); await shot('newest');
        });
        await step('页面：加载失败时说明，并可点按重试；已有内容不受影响', async () => {
          await page.route('**/messages?before=*', route => route.abort()); const before = await questions();
          await page.evaluate(() => { document.querySelector('#chat-scroll').scrollTop = 0; }); await until(async () => /加载失败/.test(await more()), 'failure'); await sleep(200); assert.deepEqual(await questions(), before); await shot('failed');
          await page.unroute('**/messages?before=*'); await page.click('.history-more'); await until(async () => (await questions()).length > before.length || !(await more()), 'retry');
        });
        await step('页面：往上翻自动加载，正在看的内容不跳动，一直到第一条', async () => {
          let jumps = 0;
          for (let round = 0; await more(); round++) {
            assert.ok(round < 40);
            // Hold the reply back, note where one element is, and compare after the older page was put above it.
            let release; const held = new Promise(resolve => { release = resolve; }); await page.route('**/messages?before=*', async route => { await held; await route.continue(); });
            await page.evaluate(() => { document.querySelector('#chat-scroll').scrollTop = 0; }); await until(async () => /正在加载/.test(await more()), 'loading');
            const at = await page.evaluate(() => { const scroll = document.querySelector('#chat-scroll'); scroll.scrollTop = 100; window.mark = document.elementFromPoint(640, 400).closest('.tool-card, .md, .bubble') || document.querySelector('.tool-card'); return window.mark.getBoundingClientRect().top; });
            const count = await page.evaluate(() => document.querySelectorAll('.tool-card').length); await sleep(50); release();
            await until(async () => await page.evaluate(() => document.querySelectorAll('.tool-card').length) > count, 'older messages'); await page.unroute('**/messages?before=*'); await sleep(120);
            if (Math.abs(await page.evaluate(() => window.mark.getBoundingClientRect().top) - at) > 2) jumps++;
          }
          assert.equal(jumps, 0, jumps + ' jumps'); assert.deepEqual(await questions(), Array.from({ length: TURNS }, (_, index) => index + 1));
          const cards = await page.evaluate(() => [...document.querySelectorAll('.tool-card')].map(card => [card.dataset.id, card.dataset.state])); assert.equal(cards.length, seeded.tools); assert.ok(cards.every(([, state]) => state === 'done'));
          assert.deepEqual(cards.map(([name]) => Number(name.slice(6))), Array.from({ length: seeded.tools }, (_, index) => index + 1));
          assert.equal(await page.evaluate(() => document.querySelectorAll('.turn').length), TURNS, 'the long turn is one turn'); await page.evaluate(() => { document.querySelector('#chat-scroll').scrollTop = 0; }); await shot('oldest');
        });
        await step('页面：翻过历史后继续对话正常；刷新后又只加载最近一页', async () => {
          await page.fill('#composer-input', '接着问 61'); await page.keyboard.press('Enter'); await until(async () => page.evaluate(() => /测试替身/.test(document.querySelector('.turn:last-child')?.textContent || '') && Boolean(document.querySelector('.turn:last-child .turn-meta'))), 'reply');
          assert.equal((await questions()).length, TURNS + 1); await page.reload(); await page.waitForSelector('#app:not(.hidden)');
          await page.evaluate(conversation => activate(conversation), conversation); await until(async () => (await questions()).at(-1) === TURNS + 1, 'after reload'); assert.ok((await questions())[0] > 1); assert.deepEqual(errors, []);
        });
      } finally { await browser.close(); }
    }
  } finally { await stack.stop(); for (const dir of [temp, stack.base]) fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
