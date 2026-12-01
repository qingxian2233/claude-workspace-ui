// Chat UI screenshots + checks against the preview mock. Usage: node chatshots.cjs <outDir> [only]
const { chromium } = require('playwright');
const out = process.argv[2]; const only = process.argv[3];
const BASE = process.env.BASE || 'http://127.0.0.1:18460/';
const report = [];
async function run(browser, name, viewport, url, steps = async () => {}) {
  if (only && !name.includes(only)) return;
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 500 ? 2 : 1 });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('requestfailed', r => errors.push('requestfailed: ' + r.url()));
  await page.goto(BASE + url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const notes = {};
  try { await steps(page, notes); } catch (error) { errors.push('step: ' + error.message.split('\n')[0]); }
  await page.waitForTimeout(400);
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement; const issues = [];
    if (doc.scrollWidth > doc.clientWidth + 1) issues.push(`document scrollWidth ${doc.scrollWidth} > ${doc.clientWidth}`);
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
      if (el.closest('.sidebar:not(.open)') && innerWidth <= 760) continue;
      if (el.closest('.terminal-keys, #session-tabs, .xterm, .file-list, .session-list, .command-results, dialog:not([open]), .md-table, .md-codeblock pre, .chat-scroll, .attachment-row')) continue;
      if (r.right > innerWidth + 1 || r.left < -1) issues.push(`${el.tagName.toLowerCase()}#${el.id}.${String(el.className.baseVal ?? el.className).split(' ')[0]} x:${Math.round(r.left)}-${Math.round(r.right)}`);
    }
    return issues.slice(0, 8);
  });
  await page.screenshot({ path: `${out}/${name}.png` });
  report.push({ name, viewport: `${viewport.width}x${viewport.height}`, errors, overflow, ...notes });
  await ctx.close();
}
const waitIdle = async p => { await p.waitForSelector('.turn:last-child .turn-meta', { timeout: 30000 }); };
(async () => {
  const browser = await chromium.launch();
  const D = { width: 1440, height: 900 }, L = { width: 1280, height: 800 }, T = { width: 900, height: 760 }, M = { width: 390, height: 844 };
  await run(browser, 'c01-welcome-desktop', D, '?view=chat-new');
  await run(browser, 'c02-history-chat', D, '?view=chat', async p => { await p.waitForSelector('.tool-card'); });
  await run(browser, 'c03-command-menu', D, '?view=chat', async p => { await p.click('#composer-input'); await p.keyboard.type('/'); await p.waitForSelector('#command-menu:not(.hidden)'); });
  await run(browser, 'c04-command-filter-goal', D, '?view=chat', async (p, n) => { await p.click('#composer-input'); await p.keyboard.type('/go'); await p.waitForTimeout(150);
    n.goalListed = await p.isVisible('#command-menu .menu-item:has-text("/goal")'); n.terminalOnlyHidden = !(await p.isVisible('#command-menu .menu-item:has-text("/color")')); });
  await run(browser, 'c05-streaming', D, '?view=chat', async p => {
    await p.click('#composer-input'); await p.keyboard.type('帮我运行测试，看看 baseline 是否正常'); await p.keyboard.press('Enter');
    // The streaming state lasts a second or two; under load the page may already be at the next step.
    await p.waitForSelector('.md.streaming, .thinking.live, .permission-box', { timeout: 8000 }); await p.waitForTimeout(250);
  });
  await run(browser, 'c06-permission', D, '?view=chat', async (p, n) => {
    await p.click('#composer-input'); await p.keyboard.type('帮我运行测试'); await p.keyboard.press('Enter');
    await p.waitForSelector('.permission-box', { timeout: 15000 }); n.waitingState = await p.getAttribute('.tool-card[data-state=waiting]', 'data-state');
  });
  await run(browser, 'c07-full-turn-allowed', D, '?view=chat', async (p, n) => {
    await p.click('#composer-input'); await p.keyboard.type('帮我运行测试'); await p.keyboard.press('Enter');
    await p.click('.permission-box .primary', { timeout: 15000 });
    await p.click('.permission-box .primary', { timeout: 15000 });
    await waitIdle(p); n.turnMeta = await p.textContent('.turn:last-child .turn-meta'); n.doneCards = await p.locator('.turn:last-child .tool-card[data-state=done]').count();
  });
  await run(browser, 'c08-denied', L, '?view=chat', async (p, n) => {
    await p.click('#composer-input'); await p.keyboard.type('帮我运行测试'); await p.keyboard.press('Enter');
    await p.click('.permission-box .deny', { timeout: 15000 }); await p.fill('.permission-deny input', '先不要运行测试'); await p.click('.permission-deny .deny');
    await waitIdle(p); n.deniedCard = await p.locator('.turn:last-child .tool-card[data-state=denied]').count();
  });
  await run(browser, 'c09-stopped', L, '?view=chat', async (p, n) => {
    await p.click('#composer-input'); await p.keyboard.type('帮我运行测试'); await p.keyboard.press('Enter');
    await p.waitForSelector('.thinking.live, .md.streaming, .typing', { timeout: 8000 }); await p.click('#composer-stop');
    await waitIdle(p); n.meta = await p.textContent('.turn:last-child .turn-meta');
  });
  await run(browser, 'c09b-stop-during-permission', L, '?view=chat', async (p, n) => {
    await p.click('#composer-input'); await p.keyboard.type('帮我运行测试'); await p.keyboard.press('Enter');
    await p.waitForSelector('.permission-box', { timeout: 15000 }); await p.keyboard.press('Escape');
    await waitIdle(p); n.meta = await p.textContent('.turn:last-child .turn-meta'); n.boxGone = !(await p.isVisible('.permission-box'));
  });
  await run(browser, 'c09c-queue', L, '?view=chat', async (p, n) => {
    await p.click('#composer-input'); await p.keyboard.type('第一条'); await p.keyboard.press('Enter');
    await p.waitForSelector('.permission-box', { timeout: 15000 });
    await p.fill('#composer-input', '第二条（排队）'); await p.keyboard.press('Enter'); await p.waitForTimeout(200);
    n.queuedVisible = await p.isVisible('.msg-user.queued');
    await p.click('.permission-box .deny'); await p.click('.permission-deny .deny');
    await p.waitForSelector('.turn:last-child .permission-box', { timeout: 20000 });
    n.userBubbles = await p.locator('.msg-user').count(); n.queuedAfter = await p.locator('.msg-user.queued').count();
  });
  await run(browser, 'c10-goal', L, '?view=chat', async (p, n) => {
    await p.click('#composer-input'); await p.keyboard.type('/goal 所有单元测试通过'); await p.keyboard.press('Enter');
    await waitIdle(p); n.goalBanner = await p.isVisible('#goal-banner'); n.goalText = await p.textContent('#goal-text');
  });
  await run(browser, 'c11-model-menu', L, '?view=chat', async (p, n) => { await p.click('#composer-model'); n.models = await p.locator('#option-menu .menu-item').count(); });
  await run(browser, 'c12-permission-menu', L, '?view=chat', async (p, n) => { await p.click('#composer-permission'); n.modes = await p.locator('#option-menu .menu-item').count(); });
  await run(browser, 'c13-attachments', L, '?view=chat-new', async (p, n) => {
    await p.setInputFiles('#composer-file', [{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') }, { name: 'figure.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') }]);
    await p.waitForSelector('.attachment.ready'); await p.fill('#composer-input', '请参考这两个附件');
    n.chips = await p.locator('.attachment').count();
  });
  await run(browser, 'c14-new-chat-flow', L, '?view=chat-new', async (p, n) => {
    await p.fill('#composer-input', '新建对话测试：请概括项目结构'); await p.keyboard.press('Enter');
    await p.waitForSelector('#chat-panel:not(.hidden)'); await p.waitForSelector('.permission-box', { timeout: 15000 });
    n.title = await p.textContent('#active-title'); n.sidebarHasIt = await p.isVisible('.session-item.active:has-text("新建对话测试")');
  });
  await run(browser, 'c14b-new-session-dialog-chat', L, '?view=chat-new', async (p, n) => {
    await p.click('#new-tab-session'); await p.waitForSelector('#new-session-dialog[open]');
    await p.selectOption('#session-kind', 'chat'); await p.fill('#session-name', '命名对话'); await p.fill('#session-directory', 'notes'); await p.click('#create-session-submit');
    n.noEntryYet = !(await p.isVisible('.session-item:has-text("命名对话")')); n.projectChip = (await p.textContent('#composer-project-label')).trim();
    await p.fill('#composer-input', '第一条消息'); await p.keyboard.press('Enter'); await p.waitForSelector('#chat-panel:not(.hidden)');
    n.title = await p.textContent('#active-title');
  });
  await run(browser, 'c26-settings-usage', D, '?view=chat-new', async (p, n) => {
    await p.click('#usage-button'); await p.waitForSelector('#settings-dialog[open] .usage-meter');
    n.meters = await p.locator('.usage-meter').count(); n.ring = await p.textContent('#usage-percent'); n.simulatedBadge = await p.isVisible('.settings-badge.simulated');
  });
  await run(browser, 'c27-settings-claude-code', D, '?view=chat-new', async (p, n) => {
    await p.click('#open-settings'); await p.click('[data-settings-tab="claude"]'); await p.waitForSelector('[data-settings-panel="claude"] select');
    await p.click('[data-settings-panel="claude"] .model-effort .effort-tick:has-text("超高")');
    await p.waitForSelector('[data-settings-panel="claude"] [data-status-for="effortLevel"].ok'); n.saved = true;
  });
  await run(browser, 'c29-settings-config-panels', D, '?view=chat-new', async (p, n) => {
    await p.click('#open-settings'); await p.click('[data-settings-tab="config"]'); await p.waitForSelector('[data-settings-panel="config"] .config-group');
    n.configRows = await p.locator('[data-settings-panel="config"] .settings-row').count();
    await p.click('[data-settings-tab="panels"]'); await p.click('.panel-card[data-panel="memory"]'); await p.waitForSelector('#panel-dialog[open] .panel-list');
    n.panelOpened = true;
  });
  await run(browser, 'c28-mobile-settings', M, '?view=chat-new', async (p, n) => {
    await p.click('#toggle-sidebar'); await p.waitForSelector('#sidebar.open'); await p.click('#usage-button'); await p.waitForSelector('#settings-dialog[open] .usage-meter'); n.meters = await p.locator('.usage-meter').count();
  });
  await run(browser, 'c15-history-dialog', L, '?view=chat-new', async (p, n) => { await p.click('#chat-history-button'); await p.waitForSelector('.history-item'); n.items = await p.locator('.history-item').count(); });
  await run(browser, 'c16-tablet-chat', T, '?view=chat', async p => { await p.waitForSelector('.tool-card'); });
  await run(browser, 'c17-mobile-welcome', M, '?view=chat-new');
  await run(browser, 'c18-mobile-chat', M, '?view=chat', async p => { await p.waitForSelector('.tool-card'); });
  await run(browser, 'c19-mobile-permission', M, '?view=chat', async p => {
    await p.click('#composer-input'); await p.keyboard.type('帮我运行测试'); await p.keyboard.press('Enter'); await p.waitForSelector('.permission-box', { timeout: 15000 });
  });
  await run(browser, 'c20-mobile-command-menu', M, '?view=chat', async p => { await p.click('#composer-input'); await p.keyboard.type('/'); });
  await run(browser, 'c21-terminal-still-works', L, '?view=terminal', async (p, n) => { await p.waitForTimeout(400); n.connected = (await p.textContent('#connection-status')).includes('已连接'); n.xterm = await p.isVisible('.xterm'); });
  await run(browser, 'c22-files-editor', L, '?view=files', async (p, n) => { await p.click('.file-item:has-text("README.md")'); await p.waitForSelector('#editor-panel:not(.hidden)', { timeout: 5000 }).catch(() => {}); n.editor = await p.isVisible('#editor-panel'); });
  // v1.5.0 files sidebar actions (demo files in memory).
  await run(browser, 'c30-files-context-menu', L, '?view=files', async (p, n) => {
    await p.click('.file-item:has-text("README.md")', { button: 'right' }); await p.waitForSelector('#item-menu:not(.hidden)');
    n.menu = await p.$$eval('#item-menu .menu-label', items => items.map(item => item.textContent));
  });
  await run(browser, 'c31-files-multi-select-paste', L, '?view=files', async (p, n) => {
    await p.click('.file-item:has-text("notes")', { modifiers: ['Control'] }); await p.click('.file-item:has-text("README.md")', { modifiers: ['Control'] });
    n.bar = await p.textContent('#file-bar'); await p.click('#file-bar button:has-text("复制")');
    await p.click('.file-item:has-text("experiments")'); await p.waitForTimeout(300);
    await p.click('#file-bar button:has-text("粘贴到这里")'); await p.waitForTimeout(500);
    n.files = await p.$$eval('#file-list .file-name', items => items.map(item => item.textContent));
  });
  await run(browser, 'c32-files-trash-window', L, '?view=files', async (p, n) => {
    await p.click('.file-item:has-text("README.md")', { button: 'right' }); await p.click('#item-menu .menu-item:has-text("删除")'); await p.click('#action-confirm');
    await p.waitForSelector('#file-bar:has-text("撤销")'); await p.click('#open-trash'); await p.waitForSelector('#trash-dialog[open] .trash-row');
    n.trash = await p.$$eval('#trash-list .trash-row strong', items => items.map(item => item.textContent));
  });
  // v1.6.0: 对话导航 (turn rail) and the top bar without the 对话 / 终端 / Shell / 文件 switch.
  const askSome = async p => {
    for (const text of ['帮我整理一下实验目录的结构', '把 baseline.py 的学习率改成 3e-4', '对比两次实验的结果']) { await p.fill('#composer-input', text); await p.keyboard.press('Enter'); await p.waitForTimeout(250); }
    await p.waitForTimeout(600);
  };
  await run(browser, 'c34-turn-rail', D, '?view=chat', async (p, n) => {
    await askSome(p);
    n.topSwitch = await p.locator('.workspace-modes, [data-workspace-mode]').count();
    n.items = await p.evaluate(() => TurnRail.items.length);
    await p.hover('#turn-rail'); await p.waitForSelector('#turn-rail.open');
    n.listed = await p.$$eval('#turn-rail-list .turn-rail-text', items => items.map(item => item.textContent));
    await p.click('#turn-rail-list .turn-rail-item >> nth=0'); await p.waitForTimeout(700);
    n.activeAfterJump = await p.evaluate(() => TurnRail.active);
    n.closedAfterJump = !(await p.evaluate(() => document.querySelector('#turn-rail').classList.contains('open')));
    await p.hover('#turn-rail'); await p.waitForSelector('#turn-rail.open');   // screenshot with the list open
  });
  await run(browser, 'c35-mobile-turn-rail', M, '?view=chat', async (p, n) => {
    await askSome(p);
    await p.tap('#turn-rail').catch(() => p.click('#turn-rail', { position: { x: 6, y: 20 } }));
    await p.waitForSelector('#turn-rail.open', { timeout: 3000 }).catch(() => {});
    n.openOnTap = await p.evaluate(() => document.querySelector('#turn-rail').classList.contains('open'));
  });
  await run(browser, 'c33-mobile-files-actions', M, '?view=files', async (p, n) => {
    await p.click('#toggle-sidebar').catch(() => {}); await p.waitForTimeout(400);
    await p.click('.file-row:has-text("README.md") .file-more'); await p.waitForSelector('#item-menu:not(.hidden)');
    n.menu = await p.$$eval('#item-menu .menu-label', items => items.length);
  });
  await run(browser, 'c23-sidebar-collapsed-chat', L, '?view=chat', async p => { await p.click('#collapse-sidebar'); await p.waitForTimeout(300); });
  await run(browser, 'c24-friend-chat', L, '?view=login', async (p, n) => {
    await p.fill('#account-name', 'friend'); await p.fill('#access-key', 'demo'); await p.click('#login-submit'); await p.waitForSelector('#app:not(.hidden)'); await p.waitForTimeout(400);
    n.browserEntry = await p.isVisible('#open-login-browser'); n.chatAvailable = await p.isVisible('#composer');
  });
  await browser.close();
  console.log(JSON.stringify(report, null, 1));
})();
