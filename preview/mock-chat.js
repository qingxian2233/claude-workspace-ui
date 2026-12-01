/* Development preview only — simulated structured chat. Never deploy.
   Emulates the backend contract in docs/CHAT_API.md (protocol 2): conversations with a runtime that
   outlives sockets (switching away does not stop a demo turn), seq-numbered events with cursor
   replay, uuid acknowledgements, backend-confirmed model/permission changes, archive, delete,
   terminal handoff and the /ws?events=1 status feed. Every reply is marked as demo content and
   capabilities report simulated: true. */
(() => {
  'use strict';
  const previousFetch = window.fetch;
  const PreviousSocket = window.WebSocket;
  const mode = new URLSearchParams(location.search).get('view');
  const CHAT_A = '44444444-4444-4444-8444-444444444444';
  const CHAT_B = '55555555-5555-4555-8555-555555555555';
  const storeActive = id => { try { if (id) localStorage.setItem('cw:owner:active', JSON.stringify(id)); else localStorage.removeItem('cw:owner:active'); localStorage.setItem('cw:owner:tabs', JSON.stringify(id ? [id] : [])); } catch { /* storage blocked */ } };
  if (mode === 'chat') storeActive(CHAT_A);
  if (mode === 'chat-new') storeActive(null);
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  const uid = () => crypto.randomUUID();
  const text = value => ({ type: 'text', text: value });
  const user = (value, uuid) => ({ type: 'user', uuid, message: { role: 'user', content: [text(value)] }, parent_tool_use_id: null });
  const assistant = (id, content) => ({ type: 'assistant', message: { id, role: 'assistant', content }, parent_tool_use_id: null });
  const toolResult = (id, content, isError = false) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] }, parent_tool_use_id: null });

  const CATALOG = {
    commands: [
      { name: 'goal', description: 'Set a goal — keep working until the condition is met', argumentHint: '', builtin: true },
      { name: 'compact', description: 'Clear conversation history but keep a summary in context', argumentHint: '[instructions]', builtin: true },
      { name: 'clear', description: 'Clear conversation history and free up context', argumentHint: '', builtin: true },
      { name: 'context', description: 'Visualize current context usage', argumentHint: '', builtin: true },
      { name: 'model', description: 'Set the AI model for Claude Code', argumentHint: '[model]', builtin: true },
      { name: 'effort', description: 'Set effort level', argumentHint: '[low|medium|high|xhigh|max]', builtin: true },
      { name: 'usage', description: 'Show plan usage limits', argumentHint: '', builtin: true },
      { name: 'init', description: 'Initialize a new CLAUDE.md file with codebase documentation', argumentHint: '', builtin: true },
      { name: 'recap', description: 'Summarize the session so far', argumentHint: '', builtin: true },
      { name: 'security-review', description: 'Complete a security review of the pending changes on the current branch', argumentHint: '', builtin: true },
      { name: 'code-review', description: 'Review the current diff for correctness bugs', argumentHint: '[level] [target]', builtin: true },
      { name: 'simplify', description: 'Review changed code for reuse, quality, and efficiency, then fix any issues found', argumentHint: '', builtin: true },
      { name: 'verify', description: 'Verify a change works by running the app', argumentHint: '', builtin: true },
      { name: 'debug', description: 'Debug an issue in the current session', argumentHint: '[issue]', builtin: true },
      { name: 'dataviz', description: 'Create charts and data visualizations', argumentHint: '', builtin: true },
      { name: 'demo-plugin:hello', description: '演示插件命令（仅预览数据，不代表真实环境）', argumentHint: '[name]' },
      { name: 'color', description: 'Set the prompt bar color', argumentHint: '', builtin: true },
    ],
    skills: ['code-review', 'simplify', 'verify', 'debug', 'dataviz'],
    plugins: [{ name: 'cc-plugin-agents-md', path: 'builtin' }, { name: 'demo-plugin', path: 'preview' }],
    terminalCommands: ['color'],
    models: [
      { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'opus', displayName: 'Opus', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'claude-fable-5-1[1m]', displayName: 'Fable', description: 'Fable 5.1 · Most capable for your hardest and longest-running tasks' },
      { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5.5 · Fast and capable' },
      { value: 'haiku', displayName: 'Haiku', description: 'Haiku 5.5 · Fastest for quick answers' },
    ],
    permissionModes: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'],
  };
  const TRANSCRIPTS = [
    { id: '66666666-6666-4666-8666-666666666666', title: '整理阅读笔记的结构', directory: 'notes', updatedAt: Date.now() - 3600_000, messageCount: 12 },
    { id: '77777777-7777-4777-8777-777777777777', title: '在终端里调试数据加载（演示）', directory: 'experiments', updatedAt: Date.now() - 86400_000, messageCount: 31 },
  ];
  const DEMO_CONFIG = { autoContinueAtUsageLimit: true, askUserQuestionTimeout: 'never', timeFormat: 'auto' };
  const DEMO_CONFIG_KEYS = new Set(Object.keys(DEMO_CONFIG));
  const DEMO_SETTINGS = { model: 'opus', effortLevel: 'high', defaultMode: 'default', language: '', alwaysThinkingEnabled: false, outputStyle: 'default' };
  const transcriptOf = { [CHAT_A]: '88888888-8888-4888-8888-888888888888', [CHAT_B]: '99999999-9999-4999-8999-999999999999' };

  function seedHistory(id) {
    if (id === CHAT_A) {
      const t1 = 'toolu_demo_read', t2 = 'toolu_demo_bash', t3 = 'toolu_demo_todo';
      return [
        user('帮我检查 experiments 里的 baseline 脚本能不能直接跑，有问题先告诉我。', uid()),
        assistant('msg_demo_1', [{ type: 'thinking', thinking: '先读脚本，确认依赖和入口，再用最小命令运行一次。' }, text('（演示回复）我先看一下脚本内容。'), { type: 'tool_use', id: t1, name: 'Read', input: { file_path: '/workspace/experiments/baseline.py' } }]),
        toolResult(t1, '1\t# 仅作文件编辑器预览\n2\tprint("Hello, research!")'),
        assistant('msg_demo_2', [{ type: 'tool_use', id: t3, name: 'TodoWrite', input: { todos: [
          { content: '阅读 baseline.py', status: 'completed', activeForm: '阅读 baseline.py' },
          { content: '运行脚本确认输出', status: 'completed', activeForm: '运行脚本' },
          { content: '整理检查结论', status: 'in_progress', activeForm: '整理检查结论' } ] } },
          { type: 'tool_use', id: t2, name: 'Bash', input: { command: 'cd experiments && python baseline.py', description: '运行 baseline 脚本' } }]),
        toolResult(t3, 'Todos have been modified successfully.'),
        toolResult(t2, 'Hello, research!'),
        assistant('msg_demo_3', [text('脚本可以直接运行，输出正常。检查结论如下：\n\n## 结论\n\n| 项目 | 状态 | 说明 |\n|---|---|---|\n| 语法与依赖 | ✓ 通过 | 只用到标准库 |\n| 运行结果 | ✓ 通过 | 输出 `Hello, research!` |\n| 可复现性 | 待补充 | 尚未固定随机种子 |\n\n## 建议\n\n1. 在入口处固定随机种子，保证多次运行结果一致；\n2. 把超参数移到配置文件，方便对比实验。\n\n示例：\n\n```python\nimport random\n\nSEED = 42  # 固定随机种子\nrandom.seed(SEED)\nprint("Hello, research!")\n```\n\n> 这是**演示数据**，用于预览界面，不是真实 Claude 的回复。')]),
      ];
    }
    if (id === CHAT_B) return [
      user('README 的语气改得更正式一些，保留原有结构。', uid()),
      assistant('msg_demo_b1', [text('（演示回复）可以。我会只调整措辞，不改动标题层级和列表结构。需要我直接修改 `README.md` 吗？')]),
    ];
    return [];
  }

  /* ───────── runtimes: per conversation, independent of sockets ───────── */
  const runtimes = new Map();
  const statusSockets = new Set();
  const sleep = (ms, run) => new Promise((resolve, reject) => { const timer = setTimeout(() => (run.aborted ? reject(new Error('aborted')) : resolve()), ms); run.timers.push(timer); });
  function bankSession(id) { return window.__previewBank?.()?.sessions.find(item => item.id === id); }
  class Runtime {
    constructor(id, settings = {}) {
      this.id = id; this.epoch = uid().slice(0, 8); this.seq = 0; this.events = []; this.baseSeq = 0; this.clients = new Set();
      this.history = seedHistory(id); this.baseLen = this.history.length; this.queue = []; this.run = null; this.accepted = new Set(); this.permissionWait = null;
      this.state = { process: 'none', activity: 'idle', lastTurn: null, writer: 'web', terminalSessionId: null, error: null,
        model: settings.model || 'default', resolvedModel: null, permissionMode: settings.permissionMode || 'default', goal: null, pending: [] };
    }
    summary() { const s = this.state; return { process: s.process, activity: s.activity, lastTurn: s.lastTurn, writer: s.writer, pending: s.pending.length, error: s.error?.message || null, model: s.model, permissionMode: s.permissionMode, updatedAt: bankSession(this.id)?.updatedAt }; }
    changed() {
      for (const client of this.clients) if (client.synced) client.deliver({ type: 'state', state: this.state });
      const session = bankSession(this.id); if (session) session.status = this.summary();
      for (const socket of statusSockets) socket.deliver({ type: 'status', id: this.id, status: this.summary() });
    }
    emit(frame) {
      this.seq += 1; const event = { ...frame, seq: this.seq }; this.events.push(event);
      for (const client of this.clients) if (client.synced) client.deliver(event);
    }
    sdk(message, record = true) { if (record && ['user', 'assistant'].includes(message.type)) this.history.push(message); this.emit({ type: 'sdk', message }); }
    rebase() { this.events = []; this.baseSeq = this.seq; this.baseLen = this.history.length; }
    attach(client, epoch, after) {
      this.clients.add(client);
      const resume = epoch === this.epoch && Number.isInteger(after) && after >= this.baseSeq && after <= this.seq;
      client.deliver({ type: 'hello', conversation: this.id, epoch: this.epoch, resume, state: this.state });
      client.deliver({ type: 'catalog', catalog: CATALOG });
      let from = after;
      if (!resume) { client.deliver({ type: 'history', epoch: this.epoch, messages: this.history.slice(0, this.baseLen), truncated: false }); from = this.baseSeq; }
      for (const event of this.events) if (event.seq > from) client.deliver(event);
      client.deliver({ type: 'state', state: this.state }); client.deliver({ type: 'synced', cursor: this.seq, epoch: this.epoch });
      client.synced = true;
    }
    receive(client, data) {
      if (data.type === 'user') {
        if (this.state.writer !== 'web') return client.deliver({ type: 'ack', uuid: data.uuid, ok: false, error: '这段对话正在原生终端中进行（演示）。' });
        if (this.accepted.has(data.uuid)) return client.deliver({ type: 'ack', uuid: data.uuid, ok: true, duplicate: true });
        this.accepted.add(data.uuid);
        const content = data.text + (data.attachments?.length ? '\n\n' + data.attachments.map(item => '[附件] /workspace/' + String(item.path).replace(/^\/workspace\//, '')).join('\n') : '');
        client.deliver({ type: 'ack', uuid: data.uuid, ok: true, duplicate: false });
        const session = bankSession(this.id); if (session) session.updatedAt = Date.now();
        if (this.state.process !== 'running') this.state.effectiveEffort = this.state.effortLevel || DEMO_SETTINGS.effortLevel;
        this.state.process = 'running';
        this.sdk({ ...user(content, data.uuid), isReplay: true });
        if (this.run && !this.run.done) { this.queue.push({ text: data.text, attachments: data.attachments || [] }); return; }
        this.start(data.text, data.attachments || []);
      } else if (data.type === 'interrupt') this.interrupt();
      else if (data.type === 'permission' && this.permissionWait?.requestId === data.requestId) this.permissionWait.resolve(data);
      else if (data.type === 'control') {
        setTimeout(() => {
          // Demo rule so the rollback can be seen: “不询问” is rejected while a turn is running.
          if (data.op === 'set_permission_mode' && data.value === 'dontAsk' && this.state.activity !== 'idle') {
            return client.deliver({ type: 'control_result', requestId: data.requestId, op: data.op, ok: false, error: 'Claude Code 拒绝了这个操作（演示：生成中不能切到“不询问”）', state: this.state });
          }
          if (data.op === 'set_model') this.state.model = data.value; else if (data.op === 'set_effort') { this.state.effortLevel = data.value; this.state.effectiveEffort = this.state.process === 'running' ? data.value || DEMO_SETTINGS.effortLevel : null; } else this.state.permissionMode = data.value;
          this.changed(); client.deliver({ type: 'control_result', requestId: data.requestId, op: data.op, ok: true, state: this.state });
        }, 450);
      }
    }
    setActivity(activity, lastTurn) { this.state.activity = activity; if (lastTurn !== undefined) this.state.lastTurn = lastTurn; this.changed(); }
    interrupt() {
      if (!this.run || this.run.done) return;
      this.run.aborted = true; this.run.timers.forEach(clearTimeout);
      this.setActivity('interrupting');
      if (this.permissionWait) { this.emit({ type: 'permission_resolved', requestId: this.permissionWait.requestId, decision: 'cancel' }); this.permissionWait.reject(new Error('aborted')); this.permissionWait = null; this.state.pending = []; }
      setTimeout(() => this.finish({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', duration_ms: Date.now() - this.run.started }, 'stopped'), 250);
    }
    finish(result, lastTurn) {
      if (this.run) this.run.done = true;
      this.sdk(result, false);
      this.setActivity('idle', lastTurn);
      const next = this.queue.shift();
      if (next) setTimeout(() => this.start(next.text, next.attachments), 300); else this.rebase();
    }
    async start(prompt, attachments) {
      const run = { aborted: false, timers: [], started: Date.now(), done: false };
      this.run = run; this.setActivity('generating', null);
      try {
        this.sdk({ type: 'system', subtype: 'status', status: 'requesting' }, false);
        await sleep(450, run);
        const trimmed = prompt.trim();
        if (trimmed.startsWith('/goal')) await this.goal(trimmed.slice(5).trim(), run);
        else if (trimmed.startsWith('/')) await this.say(`（演示回复）已在当前会话执行 \`${trimmed.split(/\s+/)[0]}\`。真实输出需要接通后端后由 Claude Code 返回。`, run);
        else await this.work(trimmed, attachments, run);
        if (!run.aborted) this.finish({ type: 'result', subtype: 'success', is_error: false, duration_ms: Date.now() - run.started, num_turns: run.turns || 1, result: '' }, 'completed');
      } catch (error) { if (error.message !== 'aborted') console.error(error); }
    }
    async stream(blockType, value, run, index, msgId) {
      this.sdk({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: blockType === 'text' ? text('') : { type: 'thinking', thinking: '' } } }, false);
      for (let i = 0; i < value.length;) {
        const step = 2 + Math.floor(Math.random() * 5); const chunk = value.slice(i, i + step); i += step;
        this.sdk({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: blockType === 'text' ? { type: 'text_delta', text: chunk } : { type: 'thinking_delta', thinking: chunk } } }, false);
        await sleep(22, run);
      }
      this.sdk({ type: 'stream_event', event: { type: 'content_block_stop', index } }, false);
      this.sdk(assistant(msgId, [blockType === 'text' ? text(value) : { type: 'thinking', thinking: value }]));
    }
    async say(value, run) {
      const id = 'msg_' + uid().slice(0, 8);
      this.sdk({ type: 'stream_event', event: { type: 'message_start', message: { id } } }, false);
      await this.stream('text', value, run, 0, id);
      this.sdk({ type: 'stream_event', event: { type: 'message_stop' } }, false);
    }
    async tool(name, input, output, run, { ask = true } = {}) {
      const id = 'toolu_' + uid().slice(0, 12); const msgId = 'msg_' + uid().slice(0, 8);
      this.sdk({ type: 'stream_event', event: { type: 'message_start', message: { id: msgId } } }, false);
      this.sdk({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } } }, false);
      const raw = JSON.stringify(input);
      for (let i = 0; i < raw.length; i += 18) { this.sdk({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: raw.slice(i, i + 18) } } }, false); await sleep(18, run); }
      this.sdk({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }, false);
      this.sdk(assistant(msgId, [{ type: 'tool_use', id, name, input }]));
      this.sdk({ type: 'stream_event', event: { type: 'message_stop' } }, false);
      run.turns = (run.turns || 1) + 1;
      const modeNow = this.state.permissionMode;
      let decision = { decision: 'allow' };
      const autoAllowed = !ask || modeNow === 'auto' || (modeNow === 'acceptEdits' && ['Edit', 'Write'].includes(name));
      if (modeNow === 'dontAsk' && !autoAllowed) decision = { decision: 'deny', message: '权限模式为“不询问”，未预先允许的操作已自动拒绝。' };
      else if (modeNow === 'plan' && ['Bash', 'Edit', 'Write'].includes(name)) decision = { decision: 'deny', message: '规划模式下不执行修改。' };
      else if (!autoAllowed) {
        const requestId = 'perm_' + uid().slice(0, 8);
        const request = { type: 'permission_request', requestId, kind: 'permission', toolName: name, toolUseId: id, input, description: input.description || '', suggestions: [{ type: 'addRules', rules: [{ toolName: name }], behavior: 'allow', destination: 'session' }] };
        decision = await new Promise((resolve, reject) => {
          this.permissionWait = { requestId, resolve, reject };
          this.state.pending = [request]; this.emit(request); this.changed();
        });
        this.permissionWait = null; this.state.pending = [];
        this.emit({ type: 'permission_resolved', requestId, decision: decision.decision, reason: decision.message || '' }); this.changed();
      }
      await sleep(decision.decision === 'allow' ? 650 : 200, run);
      if (decision.decision === 'allow') this.sdk(toolResult(id, output));
      else this.sdk(toolResult(id, decision.message ? `用户拒绝了这次操作：${decision.message}` : '用户拒绝了这次操作。', true));
      return decision.decision === 'allow';
    }
    async work(prompt, attachments, run) {
      const thinkingId = 'msg_' + uid().slice(0, 8);
      this.sdk({ type: 'stream_event', event: { type: 'message_start', message: { id: thinkingId } } }, false);
      await this.stream('thinking', `用户说：“${prompt.slice(0, 40)}”。先看看项目结构，再运行最小检查。`, run, 0, thinkingId);
      await this.stream('text', `（演示回复）好的，我先确认项目结构并运行一次检查。${attachments.length ? `\n\n已收到 ${attachments.length} 个附件：${attachments.map(item => '`' + item.name + '`').join('、')}。` : ''}`, run, 1, thinkingId);
      this.sdk({ type: 'stream_event', event: { type: 'message_stop' } }, false);
      const allowed = await this.tool('Bash', { command: 'ls experiments && python -m pytest -q', description: '列出实验文件并运行单元测试' }, 'baseline.py\ntest_baseline.py\n...\n3 passed in 0.42s', run);
      if (!allowed) { await this.say('好的，我不运行这个命令。你可以告诉我改用什么方式检查，或者把权限模式切换为“只做规划”，我先给出计划。', run); return; }
      await this.say('测试全部通过。我顺手给脚本加上固定随机种子，便于复现：', run);
      await this.tool('Edit', { file_path: '/workspace/experiments/baseline.py', old_string: 'print("Hello, research!")', new_string: 'import random\n\nrandom.seed(42)\nprint("Hello, research!")' }, 'The file /workspace/experiments/baseline.py has been updated.', run);
      await this.say('完成。总结如下：\n\n- **测试**：3 项全部通过（0.42 秒）\n- **修改**：`experiments/baseline.py` 增加 `random.seed(42)`\n\n```bash\ncd experiments && python baseline.py\n```\n\n> 以上为**演示数据**，用于预览界面交互，不代表真实执行结果。', run);
    }
    synthetic(value) {
      // Mirrors Claude Code: /goal reports through a synthetic assistant message, not active_goal.
      this.sdk({ type: 'assistant', message: { id: 'syn_' + uid().slice(0, 8), model: '<synthetic>', role: 'assistant', content: [text(value)] }, parent_tool_use_id: null });
    }
    async goal(arg, run) {
      if (!arg) { this.synthetic('No goal set. Usage: `/goal <condition>`'); return; }
      if (arg === 'clear') { const previous = this.state.goal; this.state.goal = null; this.synthetic(previous ? `Goal cleared: ${previous.condition}` : 'No goal set. Usage: `/goal <condition>`'); return; }
      this.state.goal = { condition: arg };
      this.synthetic(`Goal set: ${arg}`);
      await sleep(400, run);
      await this.say(`（演示回复）收到目标：**${arg}**。我会在每次准备停下前检查这个条件，未满足就继续工作。`, run);
    }
  }
  const runtimeFor = (id, settings) => { if (!runtimes.has(id)) runtimes.set(id, new Runtime(id, settings)); return runtimes.get(id); };

  function ensureSessions() {
    const bank = window.__previewBank?.();
    if (!bank || bank.chatSeeded) return bank;
    bank.chatSeeded = true;
    const now = Date.now();
    bank.sessions.unshift(
      { id: CHAT_A, kind: 'chat', name: '复现 baseline · 数据检查', directory: 'experiments', claudeSessionId: transcriptOf[CHAT_A], model: 'default', permissionMode: 'default', archived: false, createdAt: new Date(now - 7200_000).toISOString(), updatedAt: now - 60_000, available: true },
      { id: CHAT_B, kind: 'chat', name: 'README 措辞润色', directory: '', claudeSessionId: transcriptOf[CHAT_B], model: 'default', permissionMode: 'default', archived: false, createdAt: new Date(now - 9000_000).toISOString(), updatedAt: now - 1800_000, available: true });
    for (const session of bank.sessions) if (session.kind === 'chat') session.status = runtimeFor(session.id).summary();
    return bank;
  }

  window.fetch = async (input, options = {}) => {
    const request = input instanceof Request ? input : new Request(new URL(input, location.href), options);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return previousFetch(input, options);
    if (!window.__previewAuthed?.()) return previousFetch(input, options);
    const bank = ensureSessions();
    const body = async () => JSON.parse(await request.clone().text() || '{}');
    if (url.pathname === '/api/chat/capabilities') return json({ chat: true, simulated: true, protocol: 2, transport: 'preview-mock', claudeVersion: 'demo', terminalResume: true });
    if (url.pathname === '/api/chat/catalog') return json(CATALOG);
    // Usage and Claude Code settings (demo values, marked simulated).
    if (url.pathname === '/api/claude/usage') {
      const reset = hours => new Date(Date.now() + hours * 3600_000).toISOString();
      return json({ simulated: true, fetchedAt: Date.now(), subscriptionType: 'pro', subscriptionLabel: '订阅账号（演示）', available: true,
        fiveHour: { utilization: 54, resets_at: reset(1.7) }, sevenDay: { utilization: 20, resets_at: reset(35) },
        limits: [{ kind: 'session', group: 'session', percent: 54, severity: 'normal', resetsAt: reset(1.7), isActive: true, scope: null },
          { kind: 'weekly_all', group: 'weekly', percent: 20, severity: 'normal', resetsAt: reset(35), isActive: false, scope: null },
          { kind: 'weekly_scoped', group: 'weekly', percent: 0, severity: 'normal', resetsAt: reset(35), isActive: false, scope: { model: 'Fable' } }],
        modelScoped: [{ name: 'Fable', utilization: 0, resetsAt: reset(35) }],
        extraUsage: { enabled: false, utilization: null, usedCredits: null, monthlyLimit: null, currency: null, spendLimitReached: false },
        breakdown: { asOf: new Date().toISOString(), rows: [{ key: 'claude_code', display_name: 'Claude Code', percent: 100 }, { key: 'chat', display_name: 'Chats', percent: 0 }] },
        behaviors: { week: { requests: 397, sessions: 12, recommendations: [{ key: 'cron', pct: 96, title: 'Stop sessions you no longer need', detail: 'some ran 8 hours or more' }, { key: 'long_context', pct: 90, title: 'Start fresh when you switch tasks', detail: 'run /clear' }] } } });
    }
    // Demo of project settings: any folder other than the root sets permissions.defaultMode=plan and
    // timeFormat=24-hour in its .claude/settings.json, so “你的默认值” and “实际生效” can be told apart.
    const demoScope = () => { const directory = url.searchParams.get('directory') || ''; return { directory, path: '/workspace' + (directory ? '/' + directory : '') }; };
    if (url.pathname === '/api/claude/config') {
      const scope = demoScope(); const project = scope.directory ? { timeFormat: '24-hour' } : {};
      const item = (key, label, type, value, storage, options) => {
        const over = storage === 'user' && key in project;
        return { key, label, description: '演示数据', note: '', type, options: options || null, storage, cli: label, writable: storage === 'user', value: over ? project[key] : value, isDefault: false,
          userValue: storage === 'user' ? value : null, source: storage === 'user' ? (over ? 'projectSettings' : 'userSettings') : null, overridden: over, overriddenBy: over ? '项目设置（.claude/settings.json）' : null };
      };
      return json({ simulated: true, scope, groups: [
        { id: 'conversation', label: '对话行为', note: '', items: [item('autoContinueAtUsageLimit', '达到额度上限后自动继续', 'boolean', DEMO_CONFIG.autoContinueAtUsageLimit, 'user'), item('askUserQuestionTimeout', '提问自动继续', 'enum', DEMO_CONFIG.askUserQuestionTimeout, 'user', ['60s', '5m', '10m', 'never']), item('autoCompactEnabled', '自动压缩', 'boolean', true, 'global')] },
        { id: 'display', label: '显示（原生终端）', note: '这些选项只影响原生终端里的 Claude Code 界面。', items: [item('timeFormat', '时间格式', 'enum', DEMO_CONFIG.timeFormat, 'user', ['auto', '12-hour', '24-hour', '24-hour-utc']), item('theme', '主题', 'text', 'dark', 'global')] },
      ] });
    }
    const panelMatch = /^\/api\/claude\/panels\/([a-z]+)$/.exec(url.pathname);
    if (panelMatch) {
      const demo = { memory: { files: [{ kind: 'user', label: 'User instructions', path: '~/.claude/CLAUDE.md', exists: false }, { kind: 'project', label: 'Project instructions', path: '/workspace/CLAUDE.md', exists: true }], memories: [], auto_memory: { status: 'on' } },
        mcp: { servers: [] }, permissions: { rules: [{ rule: 'Bash(ls)', behavior: 'allow', source: 'userSettings' }], directories: ['/workspace'] }, skills: { skills: [{ name: 'dataviz', source: 'builtin', state: 'on' }] },
        hooks: { hooks: [], catalog: [{ name: 'PreToolUse', summary: 'Before tool execution' }] }, agents: { agents: [{ name: 'Explore', description: '只读搜索代理（演示）' }] },
        status: { sections: [{ title: 'Session', rows: [{ label: 'Version', value: '演示版本' }, { label: 'Login method', value: 'subscription account (simulated)' }] }] },
        context: { totalTokens: 15800, maxTokens: 1000000, percentage: 2, isAutoCompactEnabled: true, autoCompactThreshold: 967000, categories: [{ name: 'System prompt', tokens: 1912, kind: 'used' }, { name: 'System tools', tokens: 11816, kind: 'used' }] } }[panelMatch[1]];
      return demo ? json({ simulated: true, panel: panelMatch[1], ...demo }) : json({ error: '没有这个面板。' }, 404);
    }
    const inspect = /^\/api\/chat\/([^/]+)\/inspect$/.exec(url.pathname);
    if (inspect) return url.searchParams.get('kind') === 'cost' ? json({ kind: 'cost', text: 'Total cost: $0.0000（演示数据）' }) : json({ kind: 'context', totalTokens: 42000, maxTokens: 1000000, percentage: 4, isAutoCompactEnabled: true, autoCompactThreshold: 967000, categories: [{ name: 'Messages', tokens: 26000, kind: 'used' }, { name: 'System tools', tokens: 11816, kind: 'used' }] });
    if (url.pathname === '/api/claude/settings' && method === 'PUT' && DEMO_CONFIG_KEYS.has((await body()).key)) {
      const data = await body(); DEMO_CONFIG[data.key] = data.value; await new Promise(resolve => setTimeout(resolve, 300));
      const response = await window.fetch('/api/claude/config?directory=' + encodeURIComponent(data.directory || '')); const config = await response.json();
      const item = config.groups.flatMap(group => group.items).find(entry => entry.key === data.key);
      return json({ config, item, saved: item.userValue === data.value, applied: item.userValue === data.value, effective: item.value, effectiveMatches: item.value === data.value, overriddenBy: item.overriddenBy });
    }
    if (url.pathname === '/api/claude/settings') {
      let put = null;
      if (method === 'PUT') { put = await body(); DEMO_SETTINGS[put.key] = put.value; await new Promise(resolve => setTimeout(resolve, 350)); }
      const scope = put ? { directory: put.directory || '', path: '/workspace' + (put.directory ? '/' + put.directory : '') } : demoScope();
      const project = scope.directory ? { defaultMode: 'plan' } : {};
      const values = { ...DEMO_SETTINGS, ...project }; const overridden = Object.keys(project);
      const overriddenBy = Object.fromEntries(overridden.map(key => [key, '项目设置（.claude/settings.json）']));
      const outcome = put ? { requested: { key: put.key, value: put.value }, saved: true, applied: true, effective: values[put.key], effectiveMatches: values[put.key] === put.value, overriddenBy: overriddenBy[put.key] || null } : {};
      return json({ simulated: true, scope, values, userValues: { ...DEMO_SETTINGS }, overridden, overriddenBy, sourceOf: {}, resolvedModel: 'claude-opus-5-5', userResolvedModel: 'claude-opus-5-5', sources: ['userSettings', ...(overridden.length ? ['projectSettings'] : [])], ...outcome,
        options: { models: CATALOG.models.map(model => ({ ...model, effortLevels: model.value === 'haiku' ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'xhigh', 'max'] })), outputStyles: ['default', 'Proactive', 'Concise', 'Explanatory', 'Learning'], permissionModes: CATALOG.permissionModes, effortLevels: ['low', 'medium', 'high', 'xhigh'], sessionEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        about: { claudeVersion: '演示版本', subscription: '订阅账号（演示）' } });
    }
    if (url.pathname === '/api/chat/transcripts') {
      const rows = [...TRANSCRIPTS, ...bank.sessions.filter(item => item.kind === 'chat').map(item => ({ id: item.claudeSessionId, title: item.name, directory: item.directory, updatedAt: item.updatedAt, messageCount: runtimeFor(item.id).history.length }))];
      return json({ transcripts: rows.map(row => { const conv = bank.sessions.find(item => item.kind === 'chat' && item.claudeSessionId === row.id); return { ...row, conversationId: conv?.id || null, archived: Boolean(conv?.archived) }; }) });
    }
    if (url.pathname === '/api/chat/open' && method === 'POST') {
      const data = await body();
      const existing = bank.sessions.find(item => item.kind === 'chat' && item.claudeSessionId === data.transcript);
      if (existing) { existing.archived = false; return json({ ...existing, existing: true }); }
      const meta = TRANSCRIPTS.find(item => item.id === data.transcript);
      if (!meta) return json({ error: '找不到这段历史对话。' }, 404);
      const conv = { id: uid(), kind: 'chat', name: meta.title, directory: meta.directory, claudeSessionId: meta.id, model: 'default', permissionMode: 'default', archived: false, createdAt: new Date().toISOString(), updatedAt: meta.updatedAt, available: true };
      const runtime = runtimeFor(conv.id); runtime.history = [user('（演示）这是从历史记录恢复的对话。', uid()), assistant('msg_resume', [text('（演示回复）已载入历史对话，可以继续提问。')])]; runtime.baseLen = runtime.history.length;
      conv.status = runtime.summary(); bank.sessions.unshift(conv);
      return json({ ...conv, existing: false }, 201);
    }
    const handoff = /^\/api\/chat\/([^/]+)\/handoff$/.exec(url.pathname);
    if (handoff && method === 'POST') {
      const data = await body(); const conv = bank.sessions.find(item => item.id === handoff[1]); const runtime = runtimeFor(handoff[1]);
      if (data.to === 'terminal') {
        const terminal = { id: uid(), kind: 'resume', name: conv.name + '（终端）', directory: conv.directory, linkedChat: conv.id, available: true, running: true, createdAt: new Date().toISOString() };
        bank.sessions.push(terminal); runtime.state.writer = 'terminal'; runtime.state.terminalSessionId = terminal.id; runtime.state.process = 'none'; runtime.changed();
        return json({ terminal, status: runtime.summary() }, 201);
      }
      bank.sessions = bank.sessions.filter(item => item.id !== runtime.state.terminalSessionId);
      runtime.state.writer = 'web'; runtime.state.terminalSessionId = null; runtime.changed();
      return json({ ok: true, status: runtime.summary() });
    }
    const messages = /^\/api\/sessions\/([^/]+)\/messages$/.exec(url.pathname);
    if (messages && method === 'GET') return json({ messages: runtimeFor(messages[1]).history, truncated: false });
    const one = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (one && method === 'PATCH') {
      const conv = bank.sessions.find(item => item.id === one[1]);
      const data = await body();
      if (conv?.kind === 'chat' && data.archived !== undefined) {
        if (data.archived && runtimeFor(conv.id).state.activity !== 'idle') return json({ error: '这段对话正在生成，请先停止生成再归档。' }, 409);
        conv.archived = Boolean(data.archived); if (data.name) conv.name = data.name; return json(conv);
      }
    }
    if (one && method === 'DELETE') {
      const conv = bank.sessions.find(item => item.id === one[1]);
      if (conv?.kind === 'chat') { runtimes.get(conv.id)?.interrupt(); runtimes.delete(conv.id); bank.sessions = bank.sessions.filter(item => item !== conv); return json({ ok: true, purged: url.searchParams.get('purge') === '1' }); }
      if (conv?.linkedChat) { const runtime = runtimeFor(conv.linkedChat); runtime.state.writer = 'web'; runtime.state.terminalSessionId = null; runtime.changed(); }
    }
    if (url.pathname === '/api/sessions' && method === 'GET') { for (const session of bank.sessions) if (session.kind === 'chat') session.status = runtimeFor(session.id).summary(); }
    if (url.pathname === '/api/sessions' && method === 'POST') {
      const data = await body();
      if (data.kind === 'chat') {
        // Like the real server: without an explicit choice, the default in force in that folder (demo: any
        // folder other than the root has project settings with defaultMode=plan).
        const folderDefault = data.directory ? 'plan' : DEMO_SETTINGS.defaultMode;
        const item = { id: uid(), kind: 'chat', name: data.name || '新对话', directory: data.directory || '', claudeSessionId: uid(), model: data.model || 'default', permissionMode: data.permissionMode || folderDefault, archived: false, createdAt: new Date().toISOString(), updatedAt: Date.now(), available: true };
        item.status = runtimeFor(item.id, item).summary();
        bank.sessions.unshift(item);
        return json({ ...item, existing: false }, 201);
      }
    }
    return previousFetch(input, options);
  };

  class MockSocket extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(target) {
      super(); this.url = String(target); this.readyState = 0; this.synced = false;
      const parsed = new URL(target, location.href);
      this.kind = parsed.searchParams.has('events') ? 'events' : 'chat';
      this.chatId = parsed.searchParams.get('chat');
      const epoch = parsed.searchParams.get('epoch') || ''; const after = parsed.searchParams.has('after') ? Number(parsed.searchParams.get('after')) : undefined;
      setTimeout(() => {
        if (this.readyState !== 0) return;
        const bank = ensureSessions();
        if (this.kind === 'chat' && !bank?.sessions.some(item => item.id === this.chatId)) { this.readyState = 3; this.dispatchEvent(new CloseEvent('close', { code: 1008, reason: '对话不存在。' })); return; }
        this.readyState = 1; this.dispatchEvent(new Event('open'));
        if (this.kind === 'events') { statusSockets.add(this); this.deliver({ type: 'hello' }); return; }
        const session = bank.sessions.find(item => item.id === this.chatId);
        this.runtime = runtimeFor(this.chatId, session); this.runtime.attach(this, epoch, after);
      }, 120);
    }
    deliver(data) { if (this.readyState === 1) setTimeout(() => { if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }, 0); }
    send(raw) { if (this.readyState === 1 && this.runtime) this.runtime.receive(this, JSON.parse(raw)); }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3; this.runtime?.clients.delete(this); statusSockets.delete(this);
      this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean: true }));
    }
  }
  window.WebSocket = class extends EventTarget {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(target, protocols) {
      const parsed = new URL(target, location.href);
      if (parsed.searchParams.has('chat') || parsed.searchParams.has('events')) return new MockSocket(target);
      return new PreviousSocket(target, protocols);
    }
  };
})();
