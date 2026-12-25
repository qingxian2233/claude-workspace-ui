// Browser part of nas-integration.cjs (only with CW_PLAYWRIGHT): settings page and sync window.
const fs = require('fs'); const path = require('path'); const assert = require('assert/strict');
exports.webdav = async ({ step, origin, stack, nas, exchange, conv, call, until, LOGIN, shots }) => {
  const { chromium } = require(process.env.CW_PLAYWRIGHT); const browser = await chromium.launch({ executablePath: process.env.CW_CHROME || undefined, args: ['--disable-dev-shm-usage', ...(process.env.CW_CHROME ? ['--no-sandbox'] : [])] }); const errors = [];
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const shot = (page, name) => (shots ? page.screenshot({ path: path.join(shots, name + '.png') }) : null);
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } }); const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    await call('DELETE', '/api/nas/credentials'); nas.requests.length = 0;
    await page.goto(origin); await page.fill('#account-name', 'owner'); await page.fill('#access-key', stack.key); await page.click('#login-submit'); await page.waitForSelector('#app:not(.hidden)');
    await step('页面：设置里填写凭据、保存、测试；密码不回显，不在 DOM 和浏览器存储里', async () => {
      await page.click('#open-settings'); await page.click('[data-settings-tab=nas]'); const panel = page.locator('[data-settings-panel=nas]');
      await panel.getByLabel('NAS 用户名').fill(LOGIN.username); await panel.getByLabel('NAS 密码').fill(LOGIN.password); await panel.getByRole('button', { name: '保存' }).click();
      const test = panel.getByRole('button', { name: '测试连接' }); await until(() => test.isEnabled(), 'saved'); await test.click(); await panel.getByText('连接成功').waitFor(); await shot(page, 'nas-settings');
      assert.equal(await panel.getByLabel('NAS 密码').inputValue(), ''); assert.equal(await panel.getByLabel('NAS 用户名').inputValue(), '');
      const kept = await page.evaluate(() => document.documentElement.outerHTML + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })); assert.ok(!kept.includes(LOGIN.password) && !kept.includes(LOGIN.username));
      await page.click('.settings-close');
    });
    await step('页面：对话完成后只显示提示；点“确认并同步”才上传；冲突写明原因，处理后可重试', async () => {
      await page.click('[data-sidebar-view=files]'); fs.writeFileSync(path.join(exchange, 'chart.csv'), 'a,b\n1,2\n'); fs.writeFileSync(path.join(exchange, 'summary.md'), 'new summary'); fs.writeFileSync(path.join(exchange, '.hidden'), 'x');
      nas.files.set('/dav/workspace/owner/summary.md', Buffer.from('old summary on NAS')); nas.requests.length = 0;
      const row = page.locator('#open-nas-sync'); await row.click(); const dialog = page.locator('#nas-dialog');
      for (const name of ['chart.csv', 'summary.md']) await dialog.locator(`input[data-path="${name}"]`).check();
      for (const name of ['report.md', 'half.md']) await dialog.locator(`input[data-path="${name}"]`).uncheck();
      await dialog.locator('#nas-remove').uncheck(); await dialog.getByText('已选 2 个文件').waitFor(); await shot(page, 'nas-select'); assert.equal(nas.uploads().length, 0);
      await dialog.getByRole('button', { name: '确认并同步' }).click(); await dialog.getByText('部分文件没有同步').waitFor(); await dialog.getByText('，没有覆盖').waitFor(); await shot(page, 'nas-conflict');
      assert.equal(nas.files.get('/dav/workspace/owner/summary.md').toString(), 'old summary on NAS'); assert.equal(nas.uploads().length, 1); await dialog.getByText('chart.csv').waitFor();
      nas.files.delete('/dav/workspace/owner/summary.md'); await dialog.getByRole('button', { name: '重试' }).click(); await dialog.getByText('全部同步完成').waitFor(); assert.equal(nas.files.get('/dav/workspace/owner/summary.md').toString(), 'new summary');
      await page.setViewportSize({ width: 390, height: 780 }); await shot(page, 'nas-mobile'); const box = await dialog.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= 390); await page.setViewportSize({ width: 1280, height: 800 });
      await dialog.locator('[data-close-dialog]').click();
    });
    await step('页面：对话在后台完成时，文件栏按钮出现“有待同步文件”标记，且预选这些文件', async () => {
      await page.reload(); await page.waitForSelector('#app:not(.hidden)'); await until(() => page.locator('#open-nas-sync').isVisible(), 'button'); await page.click('#nas-dialog [data-close-dialog]', { timeout: 500 }).catch(() => {});
      const WebSocket = require('ws'); const cookie = (await context.cookies()).map(item => `${item.name}=${item.value}`).join('; '); await call('POST', '/api/exchange/marks/dismiss', { sessionId: conv.id });
      const ws = new WebSocket(origin.replace('http', 'ws') + '/ws?chat=' + conv.id, { headers: { Cookie: cookie, Origin: origin } }); let synced = false; ws.on('message', raw => { if (JSON.parse(raw).type === 'synced') synced = true; }); await until(() => synced, 'synced');
      nas.requests.length = 0; await new Promise(resolve => setTimeout(resolve, 1200)); ws.send(JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), text: '[slow 1] 再写一个', attachments: [] })); await new Promise(resolve => setTimeout(resolve, 400)); fs.writeFileSync(path.join(exchange, 'final.md'), 'final');
      await page.locator('#nas-badge:not(.hidden)').waitFor({ state: 'attached' }); ws.close(); await page.click('#open-nas-sync'); const dialog = page.locator('#nas-dialog'); await dialog.getByText('个待同步文件').waitFor(); await shot(page, 'nas-pending');
      assert.equal(await dialog.locator('input[data-path="final.md"]').isChecked(), true); assert.equal(await dialog.locator('input[data-path="half.md"]').isChecked(), false); assert.equal(nas.requests.length, 0, 'nothing sent without the button');
    });
    await step('页面没有脚本错误', async () => { assert.deepEqual(errors, []); });
  } finally { await browser.close(); }
};

exports.folder = async ({ step, origin, stack, exchange, library, inbox, until, shots }) => {
  const { chromium } = require(process.env.CW_PLAYWRIGHT); const browser = await chromium.launch({ executablePath: process.env.CW_CHROME || undefined, args: ['--disable-dev-shm-usage', ...(process.env.CW_CHROME ? ['--no-sandbox'] : [])] }); const errors = [];
  const shot = (page, name) => (shots ? page.screenshot({ path: path.join(shots, name + '.png') }) : null);
  const target = name => { try { return fs.readFileSync(path.join(library('owner'), name), 'utf8'); } catch { return null; } };
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage(); page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin); await page.fill('#account-name', 'owner'); await page.fill('#access-key', stack.key); await page.click('#login-submit'); await page.waitForSelector('#app:not(.hidden)');
    await step('页面（本机文件夹）：设置页只显示固定文件夹和空间，没有账号密码框', async () => {
      await page.click('#open-settings'); await page.click('[data-settings-tab=nas]'); const panel = page.locator('[data-settings-panel=nas]');
      await panel.getByText('/mnt/nas/public/owner').waitFor(); await panel.getByText('可用空间').waitFor(); assert.equal(await panel.locator('input').count(), 0); await shot(page, 'folder-settings'); await page.click('.settings-close');
    });
    await step('页面（本机文件夹）：同步后从 exchange 移走；修改过的显示“将更新”，确认后旧版进 .history；取消勾选则保留', async () => {
      await page.click('[data-sidebar-view=files]'); const dialog = page.locator('#nas-dialog'); const file = path.join(exchange, 'plan.md'); fs.writeFileSync(file, 'plan v1');
      const only = async name => { await dialog.locator('#nas-refresh').click(); await dialog.locator(`input[data-path="${name}"]`).waitFor(); if (await dialog.locator('#nas-all').isChecked()) await dialog.locator('#nas-all').click(); for (const box of await dialog.locator('#nas-files input:checked').all()) await box.uncheck(); await dialog.locator(`input[data-path="${name}"]`).check(); };
      await page.click('#open-nas-sync'); await only('plan.md'); await dialog.getByRole('button', { name: '确认并同步' }).click(); await dialog.getByText('全部同步完成').waitFor(); await until(() => !fs.existsSync(file), 'moved out of exchange'); assert.equal(target('plan.md'), 'plan v1');
      fs.writeFileSync(file, 'plan v2'); await only('plan.md'); await dialog.getByText('将更新').waitFor(); await shot(page, 'folder-update'); await dialog.locator('#nas-remove').uncheck(); assert.equal(target('plan.md'), 'plan v1', 'nothing before the button');
      await dialog.getByRole('button', { name: '确认并同步' }).click(); await until(() => target('plan.md') === 'plan v2', 'updated'); await dialog.getByText('已同步', { exact: false }).first().waitFor(); assert.ok(fs.existsSync(file)); assert.equal(fs.readdirSync(path.join(library('owner'), '.history')).length, 1);
      await dialog.getByRole('button', { name: '清理已同步的文件' }).click(); await until(() => !fs.existsSync(file), 'cleaned'); assert.equal(target('plan.md'), 'plan v2');
    });
    await step('页面（本机文件夹）：移走的文件列出个数和大小，可以恢复，没有删除按钮', async () => {
      const dialog = page.locator('#nas-dialog'); const box = dialog.locator('#nas-held'); const file = path.join(exchange, 'plan.md'); await box.getByText('已移走的文件：3 个').waitFor(); await box.locator('summary').click(); await shot(page, 'folder-held');
      await box.locator('.nas-file').first().getByRole('button', { name: '恢复' }).click(); await until(() => fs.existsSync(file), 'restored'); assert.equal(fs.readFileSync(file, 'utf8'), 'plan v2'); await box.getByText('已移走的文件：2 个').waitFor();
      assert.equal(await box.getByRole('button', { name: /删除|清/ }).count(), 0, 'no button deletes held files'); await box.locator('.nas-file').first().getByRole('button', { name: '恢复' }).click(); await box.getByText('已移走的文件：1 个').waitFor(); assert.match(await box.locator('.nas-file').innerText(), /^local\.md/, 'restored by an earlier step, whose copy in the outbox was deleted');
      assert.equal(target('plan.md'), 'plan v2'); for (const name of fs.readdirSync(exchange)) if (name.startsWith('plan')) fs.rmSync(path.join(exchange, name));
    });
    await step('页面（从 NAS 取）：另一个标签页；默认不选；取来后显示“已取”和占用；NAS 有新版时提示；移除前确认，原件不动', async () => {
      const dialog = page.locator('#nas-dialog'); const nas = name => path.join(library('owner'), name); const copy = name => { try { return fs.readFileSync(path.join(inbox, name), 'utf8'); } catch { return null; } };
      fs.mkdirSync(nas('论文')); fs.writeFileSync(nas('论文/参考 1.pdf'), 'pdf one'); fs.writeFileSync(nas('数据.csv'), 'a,b'); await dialog.getByRole('tab', { name: '从 NAS 取' }).click(); const box = name => dialog.locator(`#nas-in-files input[data-path="${name}"]`);
      await box('论文/参考 1.pdf').waitFor(); assert.equal(await dialog.locator('#nas-out').isVisible(), false); assert.equal(await dialog.locator('#nas-in-files input:checked').count(), 0); assert.equal(await dialog.locator('#nas-in-confirm').isDisabled(), true); await dialog.getByText('从工作区同步来的').first().waitFor();
      await dialog.locator('#nas-in-all').click(); assert.equal(await box('论文/参考 1.pdf').isChecked(), true); assert.equal(await box('plan.md').isChecked(), false, 'files that came from the workspace are not in “all”'); await dialog.getByText('已选 2 个文件').waitFor(); await shot(page, 'inbox-select'); assert.equal(copy('数据.csv'), null, 'nothing before the button');
      await dialog.getByRole('button', { name: '取到工作区' }).click(); await dialog.locator('#nas-in-task').getByText('全部同步完成').waitFor(); await dialog.getByText('工作区里的资料：2 个').waitFor(); assert.equal(copy('论文/参考 1.pdf'), 'pdf one'); await dialog.locator('#nas-in-files').getByText('已取').first().waitFor();
      await dialog.locator('#nas-in-copies summary').click(); await shot(page, 'inbox-done'); fs.writeFileSync(nas('数据.csv'), 'a,b,c'); await dialog.locator('#nas-in-refresh').click(); await dialog.getByText('NAS 上有新版，将更新').waitFor({ timeout: 9000 }); await box('数据.csv').check(); await dialog.getByRole('button', { name: '取到工作区' }).click(); await until(() => copy('数据.csv') === 'a,b,c', 'updated');
      await dialog.locator('#nas-in-task').getByText('全部同步完成').waitFor(); await until(() => dialog.locator('#nas-in-files .nas-file', { hasText: '数据.csv' }).getByText('已取').isVisible(), 'listed again'); const row = name => dialog.locator('#nas-in-copies .nas-file', { hasText: name });
      await row('数据.csv').getByRole('button', { name: '移除' }).click(); const ask = page.locator('#action-dialog'); await ask.getByText('NAS 上的原件不受影响').waitFor(); await shot(page, 'inbox-remove'); await ask.getByRole('button', { name: '取消' }).click(); assert.equal(copy('数据.csv'), 'a,b,c');
      fs.rmSync(nas('论文'), { recursive: true }); await dialog.locator('#nas-in-refresh').click(); await box('论文/参考 1.pdf').waitFor({ state: 'detached' }); await dialog.getByRole('button', { name: '全部移除' }).click(); await ask.getByText('其中 1 个在 NAS 上已经没有相同的原件').waitFor(); await ask.locator('button[type=submit]').click(); await until(() => fs.readdirSync(inbox).length === 0, 'removed'); assert.equal(fs.readFileSync(nas('数据.csv'), 'utf8'), 'a,b,c');
      await page.setViewportSize({ width: 390, height: 780 }); await shot(page, 'inbox-mobile'); const size = await dialog.boundingBox(); assert.ok(size.x >= 0 && size.x + size.width <= 390); await page.setViewportSize({ width: 1280, height: 800 }); await dialog.getByRole('tab', { name: '同步到 NAS' }).click(); assert.equal(await dialog.locator('#nas-confirm').isVisible(), true);
    });
    await step('页面（本机文件夹）：硬盘没挂上时说明原因，不能点确认', async () => {
      fs.writeFileSync(path.join(exchange, 'x.md'), 'x'); fs.renameSync(library('owner'), library('away')); fs.mkdirSync(library('owner')); await page.reload(); await page.waitForSelector('#app:not(.hidden)'); await until(() => page.locator('#open-nas-sync').isVisible(), 'button'); await page.click('#open-nas-sync'); const dialog = page.locator('#nas-dialog');
      await dialog.locator('input[data-path="x.md"]').check(); await dialog.getByText('可能是硬盘没有挂上').waitFor(); assert.equal(await dialog.locator('#nas-confirm').isDisabled(), true); await shot(page, 'folder-unmounted'); fs.rmdirSync(library('owner')); fs.renameSync(library('away'), library('owner'));
    });
    await step('页面（本机文件夹）没有脚本错误', async () => { assert.deepEqual(errors, []); });
  } finally { await browser.close(); }
};
