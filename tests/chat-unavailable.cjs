// Frontend against a backend WITHOUT the chat bridge (mock-chat removed → /api/chat/* not served).
const { chromium } = require('playwright');
(async () => { const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = []; p.on('pageerror', e => errors.push(e.message));
  await p.route('**/__preview__/mock-chat.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: '' }));
  await p.goto((process.env.BASE || 'http://127.0.0.1:18460/') + '?view=workspace', { waitUntil: 'networkidle' }); await p.waitForTimeout(600);
  const r = { notice: await p.isVisible('#chat-unavailable'), text: (await p.textContent('#chat-unavailable')).replace(/\s+/g, ' ').trim(), sendDisabled: await p.isDisabled('#composer-send'),
    kindChatDisabled: await p.isDisabled('#session-kind-chat'), historyHidden: !(await p.isVisible('#chat-history-button')) };
  await p.fill('#composer-input', '帮我看看项目结构'); await p.screenshot({ path: process.argv[2] + '/c25-chat-unavailable.png' });
  await p.click('#chat-fallback-terminal'); await p.waitForTimeout(800);
  r.terminalOpened = await p.isVisible('#terminal-frame'); r.composePrefilled = await p.inputValue('#compose-input'); r.errors = errors;
  console.log(JSON.stringify(r, null, 1)); await b.close(); })();
