#!/usr/bin/env node
// Scripted stand-in for `claude` used ONLY by the local lifecycle tests (tests/*.mjs, tests/e2e-*.cjs).
// It speaks the stream-json subset the bridge relies on and writes a transcript file like Claude Code,
// but never contacts a model. Behaviour is selected by prompt markers and environment variables:
//   prompt "[slow N]"  stream N seconds of text        prompt "[tool NAME]"  Bash permission → `touch NAME`
//   prompt "[ask]"     AskUserQuestion                  prompt "/goal …"      synthetic goal text
//   cwd basename "crash-on-start" → exit 3 immediately
//   FAKE_EXIT_DELAY_MS   delay between stdin EOF and exit (default 600)
//   FAKE_INIT_DELAY_MS   answer `initialize` this late        FAKE_CRASH_ONCE  marker file → crash once
//   FAKE_REJECT_MODES / FAKE_HANG_MODES / FAKE_DELAY_MODES (+FAKE_DELAY_MS) / FAKE_REJECT_MODELS  control failures
//   FAKE_LOG             JSONL file receiving spawn/input/exit events (pid, transcript, time)
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
// FAKE_VERSION_FAIL_FILE=<file holding a number N>: the next N `--version` calls fail (exit 1, or hang for
// FAKE_VERSION_HANG_MS when set, to hit the caller's timeout); each call counts down. Used for the v1.5.1 boot check.
if (args.includes('--version')) {
  const counter = process.env.FAKE_VERSION_FAIL_FILE;
  const left = counter && fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) || 0 : 0;
  if (left > 0) {
    fs.writeFileSync(counter, String(left - 1));
    // A hang is a synchronous sleep, so nothing below runs either way.
    if (Number(process.env.FAKE_VERSION_HANG_MS) > 0) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_VERSION_HANG_MS)); process.exit(0); }
    process.stderr.write('simulated --version failure (cold start)\n'); process.exit(1);
  }
  process.stdout.write('0.0.0-fake (Claude Code test double)\n'); process.exit(0);
}
const flag = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const printMode = args.includes('-p');
const resumeId = flag('--resume');
const tid = resumeId || flag('--session-id') || crypto.randomUUID();
let permissionMode = flag('--permission-mode') || 'default';
let model = flag('--model') || 'default';
const list = name => (process.env[name] || '').split(',').map(item => item.trim()).filter(Boolean);
const log = event => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ time: Date.now(), pid: process.pid, tid, mode: printMode ? 'print' : 'interactive', ...event }) + '\n'); };
const cwd = process.cwd();
const home = process.env.HOME;
const transcriptDir = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
const transcript = path.join(transcriptDir, tid + '.jsonl');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

log({ event: 'spawn', args });
// FAKE_CRASH_ONCE=<marker file>: if the marker exists, remove it and crash (the next start works).
if (process.env.FAKE_CRASH_ONCE && fs.existsSync(process.env.FAKE_CRASH_ONCE)) { fs.unlinkSync(process.env.FAKE_CRASH_ONCE); process.stderr.write('fatal: simulated one-time crash\n'); log({ event: 'exit', code: 4 }); process.exit(4); }
if (path.basename(cwd) === 'crash-on-start') { process.stderr.write('fatal: simulated crash on start\n'); log({ event: 'exit', code: 3 }); process.exit(3); }
if (resumeId && !fs.existsSync(transcript)) { process.stderr.write(`No conversation found with session ID: ${resumeId}\n`); log({ event: 'exit', code: 1 }); process.exit(1); }
if (!resumeId && flag('--session-id') && fs.existsSync(transcript)) { process.stderr.write(`Session ID ${tid} is already in use.\n`); log({ event: 'exit', code: 1 }); process.exit(1); }
let exiting = false;
const exit = (code, reason) => { if (exiting) return; exiting = true; log({ event: 'exit', code, reason }); process.exit(code); };
process.on('SIGTERM', () => setTimeout(() => exit(0, 'sigterm'), 50));
process.on('SIGHUP', () => setTimeout(() => exit(0, 'sighup'), 50));

/* ── interactive mode: what a tmux terminal runs for "continue in terminal" ── */
if (!printMode) {
  process.stdout.write(`\x1b[38;2;216;138;109m✻ Fake Claude Code (test double)\x1b[0m\r\n  resumed transcript ${resumeId || '(new)'}\r\n  type "exit" to quit\r\n> `);
  process.stdin.setEncoding('utf8');
  let line = '';
  process.stdin.on('data', chunk => {
    for (const char of chunk) {
      if (char === '\r' || char === '\n') { if (line.trim() === 'exit') exit(0, 'user-exit'); process.stdout.write('\r\n> '); line = ''; }
      else { line += char; process.stdout.write(char); }
    }
  });
  process.stdin.on('end', () => exit(0, 'stdin-end'));
  setInterval(() => {}, 1 << 30);
} else {
  runPrint();
}

function readUserSettings() { try { return JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')); } catch { return {}; } }
let flagEffort = null;
function runPrint() {
  const emit = message => { if (!exiting) process.stdout.write(JSON.stringify(message) + '\n'); };
  const record = entry => { fs.mkdirSync(transcriptDir, { recursive: true }); fs.appendFileSync(transcript, JSON.stringify({ sessionId: tid, cwd, timestamp: new Date().toISOString(), isSidechain: false, ...entry }) + '\n'); };
  const queue = []; let turn = null; const waiting = new Map();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    log({ event: 'input', type: message.type, subtype: message.request?.subtype || message.response?.subtype, uuid: message.uuid, value: message.request?.mode || message.request?.model });
    if (message.type === 'control_request') return control(message);
    if (message.type === 'control_response') { const waiter = waiting.get(message.response?.request_id); if (waiter) { waiting.delete(message.response.request_id); waiter(message.response.response || {}); } return; }
    if (message.type === 'user') {
      const content = message.message?.content;
      record({ type: 'user', uuid: message.uuid, message: { role: 'user', content } });
      emit({ type: 'user', uuid: message.uuid, isReplay: true, session_id: tid, parent_tool_use_id: null, message: { role: 'user', content } });
      queue.push(typeof content === 'string' ? content : (content || []).filter(block => block.type === 'text').map(block => block.text).join('\n'));
      if (!turn) next();
    }
  });
  rl.on('close', () => { log({ event: 'stdin_closed' }); setTimeout(() => exit(0, 'stdin-closed'), Number(process.env.FAKE_EXIT_DELAY_MS || 600)); });

  function control(message) {
    const { subtype } = message.request; const id = message.request_id;
    const ok = response => emit({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
    const fail = error => emit({ type: 'control_response', response: { subtype: 'error', request_id: id, error } });
    if (subtype === 'initialize' && Number(process.env.FAKE_INIT_DELAY_MS) > 0 && !message.delayed) {
      // FAKE_INIT_DELAY_MS: answer initialize late, to test deletion while a start is initializing.
      setTimeout(() => control({ ...message, delayed: true }), Number(process.env.FAKE_INIT_DELAY_MS)); return;
    }
    if (subtype === 'initialize') return ok({ commands: [{ name: 'goal', description: 'Set a goal', argumentHint: '', builtin: true }, { name: 'compact', description: 'Compact context', argumentHint: '', builtin: true }],
      models: [{ value: 'default', displayName: 'Default (recommended)', description: 'Test double' }, { value: 'haiku', displayName: 'Haiku', description: 'Test double' }, { value: 'sonnet', displayName: 'Sonnet', description: 'Test double' }],
      account: { subscriptionType: 'Test double', email: 'should-not-leak@example.com' }, agents: [{ name: 'Explore', description: 'Fast read-only search agent (test double)' }], claude_code_version: '0.0.0-fake', available_output_styles: ['default', 'Concise', 'Explanatory'] });
    // Usage and settings, shaped like Claude Code 2.1.316 (values are fixed test numbers, FAKE_USAGE_SESSION overrides).
    if (subtype === 'get_usage') {
      const session = Number(process.env.FAKE_USAGE_SESSION || 42);
      const reset = hours => new Date(Date.now() + hours * 3600_000).toISOString();
      return ok({ subscription_type: 'pro', rate_limits_available: true, rate_limits: {
        five_hour: { utilization: session, resets_at: reset(2.5), locked_reason: null }, seven_day: { utilization: 18, resets_at: reset(40), locked_reason: null },
        tangelo: null, limits: [
          { kind: 'session', group: 'session', percent: session, severity: session >= 90 ? 'critical' : session >= 75 ? 'warning' : 'normal', resets_at: reset(2.5), scope: null, is_active: true },
          { kind: 'weekly_all', group: 'weekly', percent: 18, severity: 'normal', resets_at: reset(40), scope: null, is_active: false },
          { kind: 'weekly_scoped', group: 'weekly', percent: 3, severity: 'normal', resets_at: reset(40), scope: { model: { id: null, display_name: 'Fable' } }, is_active: false }],
        model_scoped: [{ display_name: 'Fable', utilization: 3, resets_at: reset(40) }],
        extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null, spend_limit_reached: false },
        seven_day_breakdown: { as_of: new Date().toISOString(), rows: [{ key: 'claude_code', display_name: 'Claude Code', percent: 90 }, { key: 'chat', display_name: 'Chats', percent: 10 }] } },
        behaviors: { week: { request_count: 120, session_count: 6, recommendations: [{ key: 'long_context', pct: 80, title: 'Start fresh when you switch tasks', detail: 'run /clear' }] } } });
    }
    if (subtype === 'get_settings') {
      // FAKE_SETTINGS_FAIL_DIRS=a,b: get_settings fails when started in a folder with one of these names.
      if ((process.env.FAKE_SETTINGS_FAIL_DIRS || '').split(',').filter(Boolean).includes(path.basename(cwd))) return fail('simulated get_settings failure');
      // Like Claude Code: user < project (.claude/settings.json) < local (.claude/settings.local.json) in the cwd.
      const user = readUserSettings();
      const read = file => { try { return JSON.parse(fs.readFileSync(path.join(cwd, '.claude', file), 'utf8')); } catch { return null; } };
      const sources = [{ source: 'userSettings', settings: user }];
      const project = read('settings.json'); if (project && path.join(cwd, '.claude') !== path.join(home, '.claude')) sources.push({ source: 'projectSettings', settings: project });
      const local = read('settings.local.json'); if (local) sources.push({ source: 'localSettings', settings: local });
      const merge = (a, b) => { const out = { ...a }; for (const [k, v] of Object.entries(b)) out[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? merge(a[k], v) : v; return out; };
      const effective = sources.reduce((acc, item) => merge(acc, item.settings), {});
      // The session's model (--model / set_model) wins over the settings' model, as in Claude Code.
      const current = model !== 'default' ? model : effective.model;
      const resolved = current && current !== 'default' ? 'fake-' + current : 'fake-default';
      const applied = { model: resolved, effort: flagEffort || effective.modelSettings?.[resolved]?.effortLevel || effective.effortLevel || 'high' };
      log({ event: 'applied', effort: applied.effort, model: resolved });
      return ok({ effective, sources, applied });
    }
    if (subtype === 'apply_flag_settings') {
      const settings = message.request.settings || {};
      // Mirrors Claude Code 2.1.316: effortLevel:null does not restore the saved default, it yields a built-in 'medium'.
      if (Object.hasOwn(settings, 'effortLevel')) flagEffort = settings.effortLevel === null ? 'medium' : settings.effortLevel;
      log({ event: 'flag', effort: flagEffort }); return ok({});
    }
    // resolvedModel as in Claude Code's list (the fake resolves '<alias>' to 'fake-<alias>').
    if (subtype === 'list_models') return ok({ models: [{ value: 'default', displayName: 'Default (recommended)', resolvedModel: 'fake-default', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'opus', displayName: 'Opus', resolvedModel: 'fake-opus', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'haiku', displayName: 'Haiku', resolvedModel: 'fake-haiku', supportedEffortLevels: ['low', 'medium', 'high'] }, { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'fake-sonnet', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }] });
    if (subtype === 'get_memory_dialog') return ok({ files: [{ kind: 'user', path: home + '/.claude/CLAUDE.md', label: 'User instructions', description: 'Saved in ~/.claude/CLAUDE.md', exists: false }, { kind: 'project', path: cwd + '/CLAUDE.md', label: 'Project instructions', description: 'Saved in ./CLAUDE.md', exists: true }], folders: [], memories: [], auto_memory: { enabled: true, toggleable: true, status: 'on' } });
    if (subtype === 'mcp_status') return ok({ mcpServers: [{ name: 'fake-docs', status: 'connected', scope: 'user', tools: [{ name: 'search' }] }] });
    if (subtype === 'list_permission_rules') return ok({ state: { rules: [{ rule: 'Bash(ls)', behavior: 'allow', source: 'userSettings' }], workspaceDirectories: [cwd], originalCwd: cwd, managedOnly: false } });
    if (subtype === 'get_skills_dialog') return ok({ skills: [{ name: 'fake-skill', source: 'user', tokens: 120, state: 'on' }] });
    if (subtype === 'get_hooks_listing') return ok({ events: [], hooks: [], eventCatalog: [{ name: 'PreToolUse', summary: 'Before tool execution', supportsMatcher: true }], policy: {} });
    if (subtype === 'get_status') return ok({ sections: [{ title: 'Session', rows: [{ label: 'Version', value: '0.0.0-fake' }, { label: 'Email', value: 'should-not-leak@example.com' }, { label: 'Peer address', value: 'uds:/tmp/fake.sock' }, { label: 'Login method', value: 'Test double' }] }] });
    if (subtype === 'get_context_usage') return ok({ totalTokens: 15000 + (turn ? 0 : 0), maxTokens: 200000, percentage: 8, model: 'fake', categories: [{ id: 'system_prompt', name: 'System prompt', tokens: 2000, kind: 'used' }, { id: 'messages', name: 'Messages', tokens: 13000, kind: 'used' }], isAutoCompactEnabled: true, autoCompactThreshold: 180000 });
    if (subtype === 'get_session_cost') return ok({ text: 'Total cost:            $0.0000\nTotal duration (API):  0s\n(test double)' });
    if (subtype === 'update_settings') {
      if (message.request.source !== 'userSettings' || Object.keys(message.request.settings || {}).join() !== 'effortLevel') return fail('userSettings takes effortLevel only');
      const user = readUserSettings(); const resolved = model === 'default' ? 'fake-default' : 'fake-' + model;
      user.modelSettings = { ...(user.modelSettings || {}), [resolved]: { ...(user.modelSettings?.[resolved] || {}), effortLevel: message.request.settings.effortLevel } };
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(user, null, 2));
      return ok({});
    }
    if (subtype === 'interrupt') {
      if (turn) turn.aborted = true;
      // Like Claude Code: pending permission prompts are withdrawn when the turn is interrupted.
      for (const [requestId, resolve] of waiting) { emit({ type: 'control_cancel_request', request_id: requestId }); resolve({ behavior: 'deny', message: 'interrupted' }); }
      waiting.clear(); turn?.wake?.(); return ok({});
    }
    if (subtype === 'set_permission_mode') {
      if (list('FAKE_HANG_MODES').includes(message.request.mode)) return;
      if (list('FAKE_DELAY_MODES').includes(message.request.mode)) { setTimeout(() => { permissionMode = message.request.mode; ok({}); }, Number(process.env.FAKE_DELAY_MS || 2000)); return; }
      if (list('FAKE_REJECT_MODES').includes(message.request.mode)) return fail(`Cannot set permission mode to ${message.request.mode} (simulated rejection)`);
      permissionMode = message.request.mode; return ok({});
    }
    if (subtype === 'set_model') {
      if (list('FAKE_REJECT_MODELS').includes(message.request.model)) return fail(`Model ${message.request.model} is not available (simulated)`);
      model = message.request.model || 'default'; return ok({});
    }
    return fail('unsupported in fake CLI');
  }
  async function next() {
    const prompt = queue.shift(); if (prompt === undefined) { turn = null; return; }
    turn = { aborted: false, started: Date.now(), steps: 1 };
    const current = turn;
    try {
      emit({ type: 'system', subtype: 'init', session_id: tid, model: model === 'default' ? 'fake-default' : 'fake-' + model, permissionMode, claude_code_version: 'fake', tools: [], skills: [], plugins: [] });
      emit({ type: 'system', subtype: 'status', status: 'requesting' });
      await sleep(150);
      const slow = /\[slow (\d+(?:\.\d+)?)\]/.exec(prompt);
      const tool = /\[tool ([\w.-]+)\]/.exec(prompt);
      if (prompt.startsWith('/goal')) await goal(prompt.slice(5).trim());
      else if (/\[ask\]/.test(prompt)) await ask(current);
      else if (tool) await bash(current, tool[1]);
      else if (slow) await say(current, Array.from({ length: Math.max(1, Math.round(Number(slow[1]) * 5)) }, (_, i) => `第 ${i + 1} 行：${prompt.replace(/\[[^\]]*\]/g, '').trim().slice(0, 20)}`).join('\n'), 200);
      else await say(current, `收到：${prompt.slice(0, 60)}\n\n这是**测试替身**的回复，不是真实模型输出。`, 60);
      if (current.aborted) throw new Error('aborted');
      emit({ type: 'result', subtype: 'success', is_error: false, duration_ms: Date.now() - current.started, num_turns: current.steps, result: '' });
    } catch (error) {
      if (error.message !== 'aborted') throw error;
      record({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
      emit({ type: 'user', session_id: tid, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
      emit({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', duration_ms: Date.now() - current.started, num_turns: current.steps });
    }
    turn = null; next();
  }
  async function wait(current, ms) {
    await new Promise(resolve => { current.wake = resolve; setTimeout(resolve, ms); });
    current.wake = null;
    if (current.aborted) throw new Error('aborted');
  }
  async function say(current, text, delay) {
    const id = 'msg_' + crypto.randomUUID().slice(0, 12);
    emit({ type: 'stream_event', event: { type: 'message_start', message: { id } }, parent_tool_use_id: null });
    emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, parent_tool_use_id: null });
    const parts = text.split(/(?<=\n)/);
    for (const part of parts) { emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } }, parent_tool_use_id: null }); await wait(current, delay); }
    emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 }, parent_tool_use_id: null });
    const message = { id, role: 'assistant', model: 'fake', content: [{ type: 'text', text }] };
    record({ type: 'assistant', uuid: crypto.randomUUID(), message });
    emit({ type: 'assistant', message, parent_tool_use_id: null, session_id: tid });
    emit({ type: 'stream_event', event: { type: 'message_stop' }, parent_tool_use_id: null });
  }
  function permission(name, input, toolUseId, suggestions = []) {
    const requestId = crypto.randomUUID();
    return new Promise(resolve => {
      waiting.set(requestId, resolve);
      emit({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: name, input, tool_use_id: toolUseId, permission_suggestions: suggestions } });
    });
  }
  async function toolUse(current, name, input) {
    const id = 'toolu_' + crypto.randomUUID().slice(0, 12); const msgId = 'msg_' + crypto.randomUUID().slice(0, 12);
    emit({ type: 'stream_event', event: { type: 'message_start', message: { id: msgId } }, parent_tool_use_id: null });
    emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } }, parent_tool_use_id: null });
    emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }, parent_tool_use_id: null });
    emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 }, parent_tool_use_id: null });
    const message = { id: msgId, role: 'assistant', model: 'fake', content: [{ type: 'tool_use', id, name, input }] };
    record({ type: 'assistant', uuid: crypto.randomUUID(), message });
    emit({ type: 'assistant', message, parent_tool_use_id: null, session_id: tid });
    emit({ type: 'stream_event', event: { type: 'message_stop' }, parent_tool_use_id: null });
    current.steps += 1;
    return id;
  }
  function toolResult(id, content, isError) {
    const message = { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] };
    record({ type: 'user', uuid: crypto.randomUUID(), message });
    emit({ type: 'user', message, parent_tool_use_id: null, session_id: tid });
  }
  async function bash(current, name) {
    const input = { command: `touch ${name}`, description: `创建文件 ${name}` };
    const id = await toolUse(current, 'Bash', input);
    const decision = permissionMode === 'plan' ? { behavior: 'deny', message: 'plan mode' } : await Promise.race([permission('Bash', input, id, [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }]),
      new Promise(resolve => { current.wake = () => resolve({ behavior: 'deny', message: 'interrupted' }); })]);
    current.wake = null;
    if (current.aborted) throw new Error('aborted');
    if (decision.behavior === 'allow') { fs.writeFileSync(path.join(cwd, name), 'created by fake CLI\n'); toolResult(id, `(created ${name})`, false); await say(current, `已创建 ${name}。`, 30); }
    else { toolResult(id, decision.message || 'denied', true); await say(current, `好的，没有创建 ${name}。`, 30); }
  }
  async function ask(current) {
    const input = { questions: [{ question: '用哪种格式导出结果？', header: '格式', multiSelect: false, options: [{ label: 'CSV', description: '表格' }, { label: 'JSON', description: '结构化' }] }] };
    const id = await toolUse(current, 'AskUserQuestion', input);
    const decision = await permission('AskUserQuestion', input, id);
    if (current.aborted) throw new Error('aborted');
    if (decision.behavior === 'allow') {
      const answer = decision.updatedInput?.answers?.['用哪种格式导出结果？'];
      toolResult(id, `User answered: ${JSON.stringify(decision.updatedInput?.answers || {})}`, false);
      await say(current, `你选择了 ${answer || '（无）'}。`, 30);
    } else { toolResult(id, decision.message || 'skipped', true); await say(current, '好的，先不导出。', 30); }
  }
  async function goal(arg) {
    const id = 'syn_' + crypto.randomUUID().slice(0, 8);
    const text = !arg ? 'No goal set. Usage: `/goal <condition>`' : arg === 'clear' ? 'Goal cleared' : `Goal set: ${arg}`;
    emit({ type: 'assistant', message: { id, role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: tid });
  }
}
