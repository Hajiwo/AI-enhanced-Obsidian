'use strict';
// 插件管理（AI 中枢）: one page for the self-made plugins.
//  - status: enabled, version, hotkeys, model, last AI error, guide
//  - usage: every Claude / Gemini call the plugins report through api.record()
//  - health check of the outside tools the plugins depend on
//  - version protection: a git repository in .obsidian/plugins that tracks only the self-made plugins
//  - the shared AI runner: api.run() sends one prompt to the Claude CLI or to Gemini, whichever model the
//    (Gemini models listed by the Antigravity CLI `agy` run through `agy -p`; other gemini-* names use the API key)
//    calling plugin picked, and records the usage. api.models() is the list every model dropdown shows.

const obsidian = require('obsidian');
const { Plugin, ItemView, Notice, Setting, PluginSettingTab, Modal, setIcon } = obsidian;

const VIEW = 'ai-hub-view';
const MODELS = { haiku: 'Haiku（最省）', sonnet: 'Sonnet', opus: 'Opus（最强）' };
// Labels for the Gemini models offered next to Claude's when a Gemini key is saved. Which ones are
// offered is the geminiModels setting, because Google switches dated names off.
const GEMINI = {
  'gemini-flash-lite-latest': 'Gemini Flash-Lite（最省，免费额度最多）',
  'gemini-3.5-flash-lite': 'Gemini Flash-Lite 3.5',
  'gemini-3.5-flash': 'Gemini Flash 3.5',
  'gemini-flash-latest': 'Gemini Flash 最新版',
  'gemini-pro-latest': 'Gemini Pro（免费额度少）',
};
// Settings keys that hold a model, for plugins with more than one.
const MODEL_KEYS = { 'course-index': [['model', '写笔记'], ['identifyModel', '识别文件']], margins: [['aiModel', '']], 'diary-assistant': [['chatModel', '聊天'], ['draftModel', '写日记']] };
const DEFAULTS = { author: 'dong', autoCommit: true, keepDays: 60, guideDir: '5 系统/使用说明与示例', claudePath: '', loginWarn: true, geminiModels: 'gemini-flash-lite-latest, gemini-3.5-flash, gemini-pro-latest', agyPath: '', agyModels: {}, regulation: 'claude note regulation.md' };
const RUN_TIMEOUT = 180000;
const LOGIN_WARN_DAYS = 3;
const LOG_KEEP = 100;
const AUTO_COMMIT_MS = 10 * 60 * 1000;
const GUIDES = {
  'margin-notes': '侧栏批注/侧栏批注 使用说明',
  'course-index': '主题索引/主题索引 使用说明',
  'claude-task': 'Claude 任务/Claude 任务 使用说明',
  'code-runner': '画图/画图 使用说明',
  sandbox: '3D 与 Manim/3D 与 Manim 使用说明',
  margins: '页边/页边大纲与旁注 使用说明',
  english: '英语/英语词汇本 使用说明',
  'pdf-float': '浮动 PDF/浮动 PDF 使用说明',
  mathanim: 'MathAnim/MathAnim 使用说明',
  'voice-note': '语音批注/语音批注 使用说明',
  'ai-hub': '插件管理/插件管理 使用说明',
  'current-work': '当前工作/当前工作 使用说明',
  checkpoints: '断点日志/断点日志 使用说明',
  'vertical-tabs': '竖排标签页/竖排标签页 使用说明',
  'diary-assistant': '日记助手/日记助手 使用说明',
  'concept-network': '概念网络/概念网络 使用说明',
  'ai-complete': 'AI 补全/AI 补全 使用说明',
  'claude-mirror': 'Claude 对话镜像/Claude 对话镜像 使用说明',
  'block-link': '引用段落/引用段落 使用说明',
  'hajiwo-voice': '朗读/朗读 使用说明',
};
// Never tracked: settings, user data and rendered caches.
const IGNORED = ['data.json', 'cache/', 'manim-cache/', '__pycache__/', '/english/data/', '.DS_Store'];
const CLAUDE_CANDIDATES = ['~/.local/bin/claude', '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
const AGY_CANDIDATES = ['~/.local/bin/agy', '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
const TOOL_PATH = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/Library/TeX/texbin'];

const today = (d = new Date()) => d.toLocaleDateString('sv');
const fmtK = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0));
const home = (p) => String(p || '').replace(/^~(?=\/)/, require('os').homedir());
const exists = (p) => !!p && require('fs').existsSync(home(p));

function run(bin, args, opts = {}) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, { PATH: TOOL_PATH.concat(process.env.PATH || '').join(':') });
    require('child_process').execFile(bin, args, Object.assign({ timeout: 20000, maxBuffer: 8e6, env }, opts), (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || (err && err.message) || '').trim() });
    });
  });
}

// "git status --porcelain" lines → the plugin folders they touch.
function changedIds(porcelain) {
  const ids = new Set();
  for (const line of String(porcelain || '').split('\n')) {
    const p = line.replace(/^\s*\S{1,2}\s+/, '').split(' -> ').pop().replace(/^"|"$/g, '');
    if (!p) continue;
    ids.add(p.includes('/') ? p.split('/')[0] : p);
  }
  return [...ids];
}

function gitignoreFor(ids) {
  return ['# Written by the 插件管理 plugin: only the self-made plugins are tracked.', '/*', '!/.gitignore']
    .concat(ids.slice().sort().map((id) => `!/${id}/`), IGNORED).join('\n') + '\n';
}

// Claude CLI usage or plain numbers → { in, out }.
function tokensOf(e) {
  const u = e.usage || {};
  return {
    in: e.in != null ? e.in : (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
    out: e.out != null ? e.out : u.output_tokens || 0,
  };
}

function withTimeout(promise, ms, message) {
  let timer;
  const late = new Promise((_, reject) => { timer = window.setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, late]).finally(() => window.clearTimeout(timer));
}

const isGemini = (model) => /^gemini/.test(String(model || ''));

function hotkeyText(h) {
  const mods = { Mod: '⌘', Meta: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧' };
  return ['Ctrl', 'Alt', 'Shift', 'Mod', 'Meta'].filter((m) => (h.modifiers || []).includes(m)).map((m) => mods[m]).join('') + String(h.key || '').toUpperCase();
}

class AiHubPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULTS, saved.settings);
    this.days = saved.days || {};
    this.log = saved.log || [];
    this.git = { ready: false, dirty: [], last: '', error: '' };
    this.health = null;
    this.api = {
      record: (e) => this.record(e),
      snapshot: (msg) => this.snapshot(msg),
      run: (o) => this.runAi(o),
      models: () => this.models(),
      agyBin: () => this.agyBin(),
      claudeBin: () => this.claudeBin(),
    };
    this.saveSoon = obsidian.debounce(() => this.persist(), 1500, true);
    this.refreshSoon = obsidian.debounce(() => this.views().forEach((v) => v.render()), 400, true);

    this.registerView(VIEW, (leaf) => new HubView(leaf, this));
    this.addRibbonIcon('layout-dashboard', '插件管理', () => this.open());
    this.addCommand({ id: 'open', name: '打开插件管理页', callback: () => this.open() });
    this.addCommand({
      id: 'copy-position',
      name: '复制当前位置给 Claude（放一个标记）',
      icon: 'map-pin',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'U' }],
      editorCallback: (editor, ctx) => this.copyPosition(editor, ctx.file),
    });
    this.addCommand({ id: 'snapshot', name: '保存插件版本（git 提交）', callback: async () => {
      const r = await this.snapshot();
      new Notice(r ? '已保存版本：' + r.join('、') : this.git.error || '插件没有改动');
    } });
    this.addCommand({ id: 'health', name: '体检：检查外部依赖', callback: async () => { await this.open(); await this.runHealth(); } });
    this.addSettingTab(new HubSettingTab(this.app, this));
    // obsidian://ai-hub opens the page; obsidian://ai-hub?open=regulation opens the note-writing rules.
    this.registerObsidianProtocolHandler('ai-hub', (q) => (q.open === 'regulation' ? this.openRegulation() : this.open()));

    this.app.workspace.onLayoutReady(async () => {
      await this.ensureRepo();
      if (this.settings.autoCommit) await this.snapshot();
      this.refreshSoon();
      if (this.settings.loginWarn) window.setTimeout(() => this.warnLogin(), 8000);
      window.setTimeout(() => this.refreshAgyModels().catch((e) => console.warn('[ai-hub] agy models', e)), 10000);
    });
    this.registerInterval(window.setInterval(() => { if (this.settings.autoCommit) this.snapshot(); }, AUTO_COMMIT_MS));
  }

  async persist() {
    const cut = today(new Date(Date.now() - this.settings.keepDays * 864e5));
    for (const d of Object.keys(this.days)) if (d < cut) delete this.days[d];
    await this.saveData({ settings: this.settings, days: this.days, log: this.log.slice(0, LOG_KEEP) });
  }

  views() { return this.app.workspace.getLeavesOfType(VIEW).map((l) => l.view).filter((v) => v instanceof HubView); }

  async open() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW)[0];
    if (!leaf) { leaf = workspace.getLeaf('tab'); await leaf.setViewState({ type: VIEW, active: true }); }
    workspace.revealLeaf(leaf);
  }

  openRegulation() {
    const f = this.app.vault.getAbstractFileByPath(this.settings.regulation);
    if (f) return this.app.workspace.getLeaf('tab').openFile(f);
    new Notice('找不到笔记生成规范：' + this.settings.regulation);
  }

  // --- AI runner -------------------------------------------------------------

  // ⌘⇧U: put a small marker at the cursor and copy a description of the place (file, line,
  // headings, nearby lines) to the clipboard, to paste into Claude Code: "put a figure here".
  // The marker keeps the place exact even if the note changes before Claude edits it.
  // Pressed on a line that already has a marker, it removes that marker instead.
  async copyPosition(editor, file) {
    if (!file) return;
    const MARK = /%%here-[a-z0-9]{3}%%/;
    const cur = editor.getCursor('to');
    const old = MARK.exec(editor.getLine(cur.line));
    if (old) {
      editor.replaceRange('', { line: cur.line, ch: old.index }, { line: cur.line, ch: old.index + old[0].length });
      new obsidian.Notice('已移除这一行的位置标记');
      return;
    }
    const selected = editor.getSelection();
    const id = Math.random().toString(36).slice(2, 5).padEnd(3, '0');
    const marker = `%%here-${id}%%`;
    editor.replaceRange(marker, cur);
    editor.setCursor({ line: cur.line, ch: cur.ch + marker.length });
    const heads = [];
    for (let i = cur.line; i >= 0; i--) {
      const m = /^(#{1,6})\s+(.*)$/.exec(editor.getLine(i));
      if (m && (!heads.length || m[1].length < heads[0].level)) heads.unshift({ level: m[1].length, text: m[2].trim() });
      if (heads.length && heads[0].level === 1) break;
    }
    const near = (from, to) => {
      const out = [];
      for (let i = Math.max(0, from); i <= Math.min(editor.lastLine(), to); i++) out.push(`${i + 1}: ${editor.getLine(i).slice(0, 200)}`);
      return out;
    };
    const text = [
      'Obsidian position',
      `vault: ${this.app.vault.adapter.basePath || ''}`,
      `file: ${file.path}`,
      `line: ${cur.line + 1}`,
      `marker: ${marker} (it marks the exact place; put the result there and remove the marker)`,
      heads.length ? `section: ${heads.map((h) => h.text).join(' > ')}` : '',
      selected ? `selected text:\n${selected.slice(0, 1500)}` : '',
      'nearby lines:',
      ...near(cur.line - 3, cur.line + 3),
    ].filter(Boolean).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      new obsidian.Notice(`位置已复制（标记 ${marker}），粘贴给 Claude 即可。再按一次 ⌘⇧U 移除标记。`);
    } catch (e) {
      new obsidian.Notice('复制失败：' + (e.message || e));
    }
  }

  claudeBin() {
    const P = this.app.plugins.plugins;
    const old = ['margin-notes', 'course-index', 'claude-task'].map((id) => P[id] && P[id].settings && P[id].settings.claudePath);
    return [this.settings.claudePath].concat(old, CLAUDE_CANDIDATES).filter(Boolean).map(home).find(exists) || null;
  }

  geminiKey() {
    const P = this.app.plugins.plugins;
    if (P['claude-task'] && P['claude-task'].geminiKey) return P['claude-task'].geminiKey();
    const name = P['gemini-scribe'] && P['gemini-scribe'].settings && P['gemini-scribe'].settings.apiKeySecretName;
    try { return name && this.app.secretStorage ? this.app.secretStorage.getSecret(name) || '' : ''; } catch (e) { return ''; }
  }

  agyBin() {
    return [this.settings.agyPath].concat(AGY_CANDIDATES).filter(Boolean).map(home).find(exists) || null;
  }

  // The Gemini models of the Antigravity CLI ("agy models"), saved so the list is there at start-up.
  async refreshAgyModels() {
    const bin = this.agyBin();
    if (!bin) return {};
    const r = await run(bin, ['models']);
    const found = {};
    for (const line of r.out.split('\n')) {
      const m = /^(gemini\S*)\t(.+)$/.exec(line.trim());
      // Orchestrators run sub-agents: not for one prompt in, one text out.
      if (m && !/orchestrator/.test(m[1])) found[m[1]] = m[2].trim();
    }
    if (Object.keys(found).length) { this.settings.agyModels = found; await this.persist(); }
    return this.settings.agyModels;
  }

  isAgy(model) {
    return !!this.agyBin() && Object.prototype.hasOwnProperty.call(this.settings.agyModels || {}, model);
  }

  // Every model a plugin may pick: Claude's, the Gemini models of agy, and the API ones once a key is saved.
  models() {
    const out = Object.assign({}, MODELS);
    if (this.agyBin()) for (const [m, label] of Object.entries(this.settings.agyModels || {})) out[m] = label + ' · agy';
    if (this.geminiKey()) for (const m of this.settings.geminiModels.split(/[,，\s]+/).filter(isGemini)) if (!out[m]) out[m] = (GEMINI[m] || m) + ' · API';
    return out;
  }

  // One prompt in, one text out, with no tools. o: { plugin, model, system, input, timeout, config?, retry? }.
  // Returns { text, usage: { input_tokens, output_tokens, … } }; the call is recorded either way.
  async runAi(o) {
    const model = o.model || 'haiku';
    const name = isGemini(model) ? model : 'claude-' + model;
    const t = Date.now();
    try {
      const r = await (this.isAgy(model) ? this.runAgy(model, o) : isGemini(model) ? this.runGemini(model, o) : this.runClaude(model, o));
      this.record({ plugin: o.plugin, model: name, usage: r.usage, ms: Date.now() - t });
      return r;
    } catch (e) {
      this.record({ plugin: o.plugin, model: name, ms: Date.now() - t, ok: false, error: e.message });
      throw e;
    }
  }

  // Claude CLI in print mode with no tools, no project settings and only the given system prompt.
  runClaude(model, { system, input, timeout = RUN_TIMEOUT }) {
    const bin = this.claudeBin();
    if (!bin) return Promise.reject(new Error('找不到 claude 命令，请在「设置 → 插件管理」里填写它的路径'));
    const args = [
      '-p', '--output-format', 'json', '--model', model,
      '--tools', '', '--system-prompt', system,
      '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
    ];
    const env = Object.assign({}, process.env, { PATH: [require('path').dirname(bin)].concat(TOOL_PATH, process.env.PATH || '').join(':') });
    return new Promise((resolve, reject) => {
      // The prompt goes in on stdin; claude -p waits until stdin closes.
      const child = require('child_process').spawn(bin, args, { cwd: require('os').tmpdir(), env });
      let out = '';
      let err = '';
      const timer = window.setTimeout(() => { child.kill(); reject(new Error(`Claude 超过 ${Math.round(timeout / 60000)} 分钟没有回应`)); }, timeout);
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { window.clearTimeout(timer); reject(e); });
      child.on('close', () => {
        window.clearTimeout(timer);
        let data;
        try { data = JSON.parse(out); } catch (e) { reject(new Error((err || out).trim().slice(0, 200) || 'claude 没有返回结果')); return; }
        const text = String(data.result || '').trim();
        if (data.is_error) { reject(new Error(/not logged in|\/login/i.test(text) ? 'Claude 命令行还没登录：在终端运行 claude，输入 /login' : text.slice(0, 200))); return; }
        resolve({ text, usage: data.usage || {} });
      });
      child.stdin.end(input);
    });
  }

  // Antigravity CLI in print mode, in an empty folder with no project, slash commands or saved settings.
  // agy has no system-prompt flag, so the instructions go in front of the input.
  runAgy(model, { system, input, timeout = RUN_TIMEOUT }) {
    const bin = this.agyBin();
    if (!bin) return Promise.reject(new Error('找不到 agy 命令，请在「设置 → 插件管理」里填写它的路径'));
    const path = require('path');
    const os = require('os');
    const fs = require('fs');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-agy-'));
    const prompt = `${system}\n\nDo not use any tools or files. Reply only with the answer to the input below.\n\n<input>\n${input}\n</input>`;
    const args = ['-p', prompt, '--model', model, '--output-format', 'json', '--disable-slash-commands', '--sandbox',
      '--print-timeout', `${Math.round(timeout / 1000)}s`];
    const env = Object.assign({}, process.env, { PATH: [path.dirname(bin)].concat(TOOL_PATH, process.env.PATH || '').join(':') });
    return new Promise((resolve, reject) => {
      // agy's shell commands can write even in headless mode: macOS's sandbox blocks writes in the vault.
      const vault = fs.realpathSync(this.app.vault.adapter.basePath);
      const profile = `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(vault)}))`;
      const child = require('child_process').spawn('/usr/bin/sandbox-exec', ['-p', profile, bin].concat(args), { cwd, env });
      let out = '';
      let err = '';
      const done = () => { try { fs.rmSync(cwd, { recursive: true, force: true }); } catch (e) { /* tmp */ } };
      const timer = window.setTimeout(() => { child.kill(); done(); reject(new Error(`agy 超过 ${Math.round(timeout / 60000)} 分钟没有回应`)); }, timeout + 5000);
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { window.clearTimeout(timer); done(); reject(e); });
      child.on('close', () => {
        window.clearTimeout(timer);
        done();
        let data;
        try { data = JSON.parse(out.slice(out.indexOf('{'))); } catch (e) { reject(new Error((err || out).trim().slice(0, 200) || 'agy 没有返回结果')); return; }
        const text = String(data.response || '').trim();
        if (data.status !== 'SUCCESS' || !text) { reject(new Error(`agy ${model}：${String(data.error || data.status || '没有返回内容').slice(0, 200)}`)); return; }
        const u = data.usage || {};
        resolve({ text, usage: { input_tokens: u.input_tokens || 0, output_tokens: (u.output_tokens || 0) + (u.thinking_tokens || 0), thinking_tokens: u.thinking_tokens || 0, cache_read_input_tokens: u.cache_read_tokens || 0 } });
      });
      child.stdin.end();
    });
  }

  // Gemini API, one generateContent call; a busy or rate-limited model is tried three times.
  // config: extra generationConfig (e.g. maxOutputTokens); retry: false = one attempt (autocomplete wants speed);
  // keepSpace: keep a leading space (autocomplete inserts the text verbatim); allowEmpty: '' is a valid reply.
  async runGemini(model, { system, input, timeout = RUN_TIMEOUT, config, retry = true, keepSpace = false, allowEmpty = false }) {
    const key = this.geminiKey();
    if (!key) throw new Error('还没有 Gemini key：在插件管理页的「AI 设置」里填入');
    const ct = this.app.plugins.plugins['claude-task'];
    let res;
    let data = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await withTimeout(obsidian.requestUrl({
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        method: 'POST',
        contentType: 'application/json',
        headers: { 'x-goog-api-key': key },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: input }] }], generationConfig: Object.assign({ temperature: 0.2 }, config) }),
        throw: false,
      }), timeout, `Gemini 超过 ${Math.round(timeout / 60000)} 分钟没有回应`);
      data = null;
      try { data = res.json; } catch (e) { /* not JSON */ }
      if (res.status === 429 && ct && ct.noteLimit) { ct.noteLimit(model, data); ct.persist(); }
      if (![429, 500, 503].includes(res.status) || !retry) break;
      if (attempt < 2) await new Promise((r) => window.setTimeout(r, 2000 * (attempt + 1)));
    }
    if (res.status >= 400) {
      const msg = (data && data.error && data.error.message) || '';
      throw new Error(res.status === 429 ? `Gemini ${model} 的额度用完了或太频繁（429），换一个模型或稍后再试` : `Gemini ${model} 出错（${res.status}）${msg ? '：' + msg.slice(0, 140) : ''}` + (res.status === 404 ? '。在「设置 → 插件管理」里换掉这个模型名' : ''));
    }
    const cand = data && data.candidates && data.candidates[0];
    const text = ((cand && cand.content && cand.content.parts) || []).filter((p) => !p.thought).map((p) => p.text || '').join('')[keepSpace ? 'trimEnd' : 'trim']();
    if (!text && !allowEmpty) throw new Error('Gemini 没有返回内容' + (cand && cand.finishReason ? `（${cand.finishReason}）` : ''));
    const um = data.usageMetadata || {};
    const usage = { input_tokens: um.promptTokenCount || 0, output_tokens: (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0) };
    // Counts toward the daily Gemini quota shown in the Claude 任务 panel (true: already recorded here).
    if (ct && ct.track) ct.track(model, 1, usage.input_tokens, usage.output_tokens, true);
    return { text, usage };
  }

  // Claude login state from "claude auth status" (costs no tokens). null when claude is missing.
  async claudeLogin() {
    const bin = this.claudeBin();
    if (!bin) return null;
    const auth = await run(bin, ['auth', 'status']);
    let info = null;
    try { info = JSON.parse(auth.out); } catch (e) { /* not JSON */ }
    const exp = info && info.loginExpiresAt ? new Date(info.loginExpiresAt) : null;
    return { bin, loggedIn: !!(info && info.loggedIn), plan: (info && (info.subscriptionType || info.authMethod)) || '', expires: exp && !isNaN(exp) ? exp : null };
  }

  // Quiet check after start-up: speak up only when a call would fail, or soon will.
  async warnLogin() {
    const l = await this.claudeLogin();
    if (!l) return;
    if (!l.loggedIn) new Notice('Claude 命令行没有登录，问 Claude / 生成笔记会失败。在终端运行 claude，输入 /login。', 15000);
    else if (l.expires && l.expires - Date.now() < LOGIN_WARN_DAYS * 864e5) new Notice(`Claude 登录将在 ${window.moment(l.expires).fromNow()}到期（${window.moment(l.expires).format('MM-DD HH:mm')}）。在终端运行 claude，输入 /login 续期。`, 15000);
  }

  // --- plugins ---------------------------------------------------------------

  // The model settings of a plugin: [{ key, label, value }]. Claude 任务 has one, kept as provider + model.
  modelSlots(id) {
    const p = this.app.plugins.plugins[id];
    const s = p && p.settings;
    if (!s) return [];
    if (id === 'claude-task') return [{ key: 'model', label: '', value: s.provider === 'gemini' ? p.geminiModel() : s.model }];
    return (MODEL_KEYS[id] || [['model', '']]).filter(([k]) => typeof s[k] === 'string').map(([key, label]) => ({ key, label, value: s[key] }));
  }

  ownManifests() {
    return Object.values(this.app.plugins.manifests).filter((m) => m.author === this.settings.author)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }

  hotkeys(id) {
    const out = [];
    const hk = this.app.hotkeyManager;
    for (const c of Object.values(this.app.commands.commands)) {
      if (!c.id.startsWith(id + ':')) continue;
      const keys = (hk.getHotkeys(c.id) || hk.getDefaultHotkeys(c.id) || []);
      for (const h of keys) out.push({ key: hotkeyText(h), name: c.name.replace(/^[^:：]*[:：]\s*/, '') });
    }
    return out;
  }

  async setModel(id, model, key = 'model') {
    const p = this.app.plugins.plugins[id];
    if (!p || !p.settings) return;
    if (id === 'claude-task') {
      const provider = isGemini(model) ? 'gemini' : 'claude';
      const ctp = this.app.plugins.plugins['claude-task'];
      const views = (ctp && ctp.views ? ctp.views() : this.app.workspace.getLeavesOfType('claude-task-view').map((l) => l.view)).filter((v) => v && v.pickModel);
      if (views.length) { for (const v of views) await v.pickModel(provider, model); return; }
      p.settings.provider = provider;
      p.settings[provider === 'gemini' ? 'geminiModel' : 'model'] = model;
      await p.persist();
      return;
    }
    if (p.settings[key] === model) return;
    p.settings[key] = model;
    await (p.saveSettings ? p.saveSettings() : p.save ? p.save() : p.persist ? p.persist() : p.saveData(p.settings));
  }

  async reload(id) {
    const pl = this.app.plugins;
    if (!pl.enabledPlugins.has(id)) return;
    if (id === this.manifest.id) { window.setTimeout(async () => { await pl.disablePlugin(id); await pl.enablePlugin(id); }, 50); return; }
    await pl.disablePlugin(id);
    await pl.enablePlugin(id);
  }

  // --- usage -----------------------------------------------------------------

  // e: { plugin, model, usage | in/out, req, ms, ok, error }
  record(e) {
    try {
      const t = tokensOf(e);
      const ok = e.ok !== false;
      const day = (this.days[today()] = this.days[today()] || {});
      const k = e.plugin + '|' + e.model;
      const m = (day[k] = day[k] || { req: 0, in: 0, out: 0, err: 0 });
      m.req += e.req || 1; m.in += t.in; m.out += t.out; if (!ok) m.err += 1;
      this.log.unshift({ t: Date.now(), plugin: e.plugin, model: e.model, in: t.in, out: t.out, ms: e.ms || 0, ok, error: ok ? '' : String(e.error || '').slice(0, 200) });
      this.log.length = Math.min(this.log.length, LOG_KEEP);
      this.saveSoon();
      this.refreshSoon();
    } catch (x) { console.error('ai-hub record', x); }
  }

  // Totals per plugin|model over the last `n` days (today included).
  totals(n) {
    const cut = today(new Date(Date.now() - (n - 1) * 864e5));
    const out = {};
    for (const [d, rows] of Object.entries(this.days)) {
      if (d < cut) continue;
      for (const [k, m] of Object.entries(rows)) {
        const o = (out[k] = out[k] || { req: 0, in: 0, out: 0, err: 0 });
        o.req += m.req; o.in += m.in; o.out += m.out; o.err += m.err;
      }
    }
    return out;
  }

  lastError(id) {
    const last = this.log.find((l) => l.plugin === id);
    return last && !last.ok ? last : null;
  }

  // --- git -------------------------------------------------------------------

  get repoDir() { return require('path').join(this.app.vault.adapter.basePath, this.app.vault.configDir, 'plugins'); }

  gitRun(args) { return run('git', args, { cwd: this.repoDir }); }

  async ensureRepo() {
    const fs = require('fs');
    const path = require('path');
    const g = this.git;
    const v = await run('git', ['--version']);
    if (!v.ok) { g.ready = false; g.error = '找不到 git 命令'; return false; }
    // A repository that belongs to a parent folder must not be used.
    const top = await this.gitRun(['rev-parse', '--show-toplevel']);
    const here = top.ok && fs.realpathSync(top.out) === fs.realpathSync(this.repoDir);
    if (top.ok && !here) { g.ready = false; g.error = '插件文件夹已经在另一个 git 仓库里：' + top.out; return false; }
    if (!here) {
      const init = await this.gitRun(['init', '-q']);
      if (!init.ok) { g.ready = false; g.error = init.err; return false; }
    }
    const want = gitignoreFor(this.ownManifests().map((m) => m.id));
    const file = path.join(this.repoDir, '.gitignore');
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== want) fs.writeFileSync(file, want);
    g.ready = true; g.error = '';
    await this.refreshGit();
    return true;
  }

  async refreshGit() {
    if (!this.git.ready) return;
    const st = await this.gitRun(['status', '--porcelain']);
    this.git.dirty = st.ok ? changedIds(st.out) : [];
    const last = await this.gitRun(['log', '-1', '--format=%ct|%s']);
    this.git.last = last.ok ? last.out : '';
  }

  // Commit whatever changed in the self-made plugins. Returns the changed ids, or null.
  async snapshot(message) {
    if (this.committing) return null;
    this.committing = true;
    try {
      if (!(await this.ensureRepo())) return null;
      const ids = this.git.dirty;
      if (!ids.length) return null;
      await this.gitRun(['add', '-A']);
      const who = (await this.gitRun(['config', 'user.name'])).out ? [] : ['-c', 'user.name=AI Hub', '-c', 'user.email=ai-hub@localhost'];
      const res = await this.gitRun(who.concat(['commit', '-q', '-m', message || '自动保存：' + ids.join(', ')]));
      if (!res.ok) { this.git.error = res.err.slice(0, 200); return null; }
      await this.refreshGit();
      this.refreshSoon();
      return ids;
    } finally { this.committing = false; }
  }

  async history(id, n = 20) {
    const res = await this.gitRun(['log', '-' + n, '--format=%h|%ct|%s', '--', id]);
    if (!res.ok || !res.out) return [];
    return res.out.split('\n').map((l) => { const [hash, ct, ...s] = l.split('|'); return { hash, time: Number(ct) * 1000, subject: s.join('|') }; });
  }

  // Put one plugin's files back to how they were at `hash` (as a new commit, so it can be undone too).
  async restore(id, hash) {
    await this.snapshot('恢复前自动保存');
    // Remove first, so files added after `hash` do not stay behind; ignored files (settings, caches) are untouched.
    await this.gitRun(['rm', '-r', '-q', '--', id]);
    const co = await this.gitRun(['checkout', hash, '--', id]);
    if (!co.ok) { await this.gitRun(['checkout', 'HEAD', '--', id]); throw new Error(co.err.slice(0, 200)); }
    await this.refreshGit();
    if (this.git.dirty.length) await this.snapshot(`恢复 ${id} 到 ${hash}`);
    await this.reload(id);
  }

  // --- health ----------------------------------------------------------------

  async runHealth() {
    const P = this.app.plugins.plugins;
    const checks = [];
    const add = (name, ok, detail, fix) => checks.push({ name, ok, detail: detail || '', fix: ok ? '' : fix || '' });

    const login = await this.claudeLogin();
    if (!login) add('Claude 命令行', false, '没找到 claude', '安装 Claude Code，或在「设置 → 插件管理」里填 claude 的路径');
    else {
      const ver = await run(login.bin, ['--version']);
      add('Claude 命令行', ver.ok, ver.ok ? ver.out.split('\n')[0] : ver.err.slice(0, 120), '在终端运行 claude 看报错');
      const exp = login.expires ? '，登录有效期到 ' + window.moment(login.expires).format('YYYY-MM-DD') : '';
      add('Claude 登录', login.loggedIn, login.loggedIn ? `已登录（${login.plan}）${exp}` : '没有登录', '在终端运行 claude，输入 /login');
    }

    const agy = this.agyBin();
    if (!agy) add('Antigravity 命令行 (agy)', false, '没找到 agy', '安装 Antigravity CLI，或在「设置 → 插件管理」里填 agy 的路径');
    else {
      const models = await this.refreshAgyModels();
      const n = Object.keys(models).length;
      add('Antigravity 命令行 (agy)', n > 0, n ? `${agy}，${n} 个 Gemini 模型` : '列不出模型', '在终端运行 agy models 看报错（可能需要登录）');
    }

    const ct = P['claude-task'];
    if (ct && ct.geminiKey && ct.checkGeminiKey) {
      const key = ct.geminiKey();
      if (!key) add('Gemini API key', false, '还没有填', '在本页「Gemini key」处填入');
      else { const msg = await ct.checkGeminiKey(key); add('Gemini API key', !msg, msg ? String(msg).slice(0, 120) : '有效', '在本页「Gemini key」处更换'); }
    }

    const cr = P['code-runner'];
    if (cr && cr.pythonBin) {
      const py = cr.pythonBin();
      if (!py) add('Python（运行代码）', false, '没找到 python', '在「设置 → 运行代码」里填 python 路径');
      else {
        const r = await run(py, ['-c', 'import sys, numpy, matplotlib; print(sys.version.split()[0], "numpy", numpy.__version__, "matplotlib", matplotlib.__version__)']);
        add('Python（运行代码）', r.ok, r.ok ? r.out + ' · ' + py.replace(require('os').homedir(), '~') : r.err.split('\n').pop().slice(0, 140), '用这个 python 安装 numpy 和 matplotlib');
      }
    }

    const manim = new Set();
    for (const id of ['sandbox', 'mathanim']) {
      if (!P[id]) continue;
      const s = P[id].settings || {};
      manim.add(home((s.manim && s.manim.manimgl) || s.manimgl || '~/manim/.venv/bin/manimgl'));
    }
    for (const bin of manim) add('ManimGL', exists(bin), bin.replace(require('os').homedir(), '~'), '在「设置 → 交互沙盒 / MathAnim」里填 manimgl 路径');
    if (manim.size) {
      const tex = ['/Library/TeX/texbin/latex', '/opt/homebrew/bin/latex', '/usr/local/bin/latex'].find(exists);
      add('LaTeX（Manim 公式）', !!tex, tex || '没找到 latex', '安装 MacTeX 或 BasicTeX');
      const ff = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find(exists);
      add('ffmpeg（Manim 视频）', !!ff, ff || '没找到 ffmpeg', '运行 brew install ffmpeg');
    }

    if (P.sandbox) {
      let ok = false; let detail = '';
      try {
        const res = await obsidian.requestUrl({ url: 'https://cdn.jsdelivr.net/npm/three/package.json', throw: false });
        ok = res.status < 400; detail = ok ? 'cdn.jsdelivr.net 可以访问' : 'HTTP ' + res.status;
      } catch (e) { detail = String(e.message || e).slice(0, 100); }
      add('CDN（3D / 交互演示）', ok, detail, '检查网络或代理；断网时 3D 和 Plotly 演示打不开');
    }

    const en = P.english;
    if (en && en.settings && en.settings.python) {
      const r = await run(home(en.settings.python), ['--version']);
      add('Python（英语词汇本）', r.ok, r.ok ? (r.out || r.err) + ' · ' + en.settings.python : r.err.slice(0, 120), '在「设置 → 英语词汇本」里填 python 路径');
    }

    await this.ensureRepo();
    add('git 版本保护', this.git.ready, this.git.ready ? (this.git.dirty.length ? '有未保存的改动：' + this.git.dirty.join('、') : '所有改动都已保存') : this.git.error, '安装 git（xcode-select --install）');

    this.health = { time: Date.now(), checks };
    this.refreshSoon();
    return checks;
  }
}

// --- page ----------------------------------------------------------------------

class HubView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; }
  getViewType() { return VIEW; }
  getDisplayText() { return '插件管理'; }
  getIcon() { return 'layout-dashboard'; }

  async onOpen() {
    this.contentEl.addClass('ai-hub');
    this.render();
    await this.plugin.refreshGit();
    this.render();
  }

  section(title, icon) {
    const el = this.contentEl.createDiv('ai-hub-section');
    const h = el.createDiv('ai-hub-h');
    setIcon(h.createSpan('ai-hub-h-icon'), icon);
    h.createSpan({ text: title });
    return { el, head: h };
  }

  render() {
    const top = this.contentEl.scrollTop;
    this.contentEl.empty();
    this.renderPlugins();
    this.renderAi();
    this.renderUsage();
    this.renderHealth();
    this.renderGit();
    this.contentEl.scrollTop = top;
  }

  fillModels(sel, current) {
    const list = this.plugin.models();
    for (const [k, v] of Object.entries(list)) sel.createEl('option', { text: v, value: k });
    if (current && !list[current]) sel.createEl('option', { text: current, value: current });
    if (current) sel.value = current;
  }

  renderPlugins() {
    const p = this.plugin;
    const pl = this.app.plugins;
    const { el } = this.section('自制插件', 'puzzle');
    const table = el.createEl('table', { cls: 'ai-hub-table' });
    const head = table.createEl('tr');
    for (const t of ['', '插件', '模型', '快捷键', '最近一次 AI 调用', '']) head.createEl('th', { text: t });
    for (const m of p.ownManifests()) {
      const on = pl.enabledPlugins.has(m.id);
      const inst = pl.plugins[m.id];
      const tr = table.createEl('tr', { cls: on ? '' : 'ai-hub-off' });

      const tog = tr.createEl('td').createEl('input', { attr: { type: 'checkbox' } });
      tog.checked = on;
      tog.disabled = m.id === p.manifest.id;
      tog.onchange = async () => {
        await (tog.checked ? pl.enablePluginAndSave(m.id) : pl.disablePluginAndSave(m.id));
        this.render();
      };

      const name = tr.createEl('td');
      name.createDiv({ text: m.name, cls: 'ai-hub-name' });
      name.createDiv({ text: `${m.id} · v${m.version}` + (p.git.dirty.includes(m.id) ? ' · 有未保存的改动' : ''), cls: 'ai-hub-sub' });

      const model = tr.createEl('td');
      const slots = p.modelSlots(m.id);
      for (const slot of slots) {
        const row = model.createDiv('ai-hub-model');
        if (slot.label) row.createSpan({ text: slot.label, cls: 'ai-hub-sub' });
        const sel = row.createEl('select', { cls: 'dropdown' });
        this.fillModels(sel, slot.value);
        sel.onchange = async () => { await p.setModel(m.id, sel.value, slot.key); this.render(); };
      }
      if (!slots.length) model.createSpan({ text: on ? '不调用 AI' : '', cls: 'ai-hub-sub' });

      const keys = tr.createEl('td');
      for (const h of on ? p.hotkeys(m.id) : []) {
        const k = keys.createDiv('ai-hub-key');
        k.createEl('kbd', { text: h.key });
        k.createSpan({ text: ' ' + h.name });
      }

      const last = tr.createEl('td');
      const l = p.log.find((x) => x.plugin === m.id);
      if (l) {
        last.createDiv({ text: (l.ok ? '✓ ' : '✗ ') + window.moment(l.t).fromNow() + ' · ' + l.model, cls: l.ok ? 'ai-hub-ok' : 'ai-hub-bad' });
        if (!l.ok) last.createDiv({ text: l.error, cls: 'ai-hub-sub ai-hub-bad' });
      }

      const act = tr.createEl('td', { cls: 'ai-hub-actions' });
      const btn = (icon, tip, fn) => { const b = act.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': tip } }); setIcon(b, icon); b.onclick = fn; return b; };
      const guide = GUIDES[m.id] && this.app.vault.getAbstractFileByPath(`${p.settings.guideDir}/${GUIDES[m.id]}.md`);
      if (guide) btn('book-open', '使用说明', () => this.app.workspace.getLeaf('tab').openFile(guide));
      if (on && this.app.setting.pluginTabs.some((t) => t.id === m.id)) btn('settings', '设置', () => { this.app.setting.open(); this.app.setting.openTabById(m.id); });
      btn('history', '版本历史 / 恢复', () => new HistoryModal(this.app, p, m).open());
      if (on) btn('refresh-cw', '重新加载', async () => { await p.reload(m.id); new Notice('已重新加载 ' + m.name); this.render(); });
    }
  }

  renderAi() {
    const p = this.plugin;
    const pl = this.app.plugins.plugins;
    const { el } = this.section('AI 设置', 'sparkles');
    const users = p.ownManifests().filter((m) => p.modelSlots(m.id).length);
    const list = p.models();
    new Setting(el).setName('全部插件的模型').setDesc(`一次改掉 ${users.map((m) => m.name).join('、')} 的主模型。每个插件单独用哪个模型，在上面的表里选。`)
      .addDropdown((d) => {
        d.addOption('', '选择…');
        for (const [k, v] of Object.entries(list)) d.addOption(k, v);
        d.onChange(async (v) => {
          if (!v) return;
          for (const m of users) await p.setModel(m.id, v);
          new Notice('已全部设为 ' + list[v]);
          this.render();
        });
      });
    new Setting(el).setName('笔记生成规范').setDesc('所有写笔记的 AI 都照这篇笔记里的规则写。直接改，保存后下一次生成就生效。')
      .addButton((b) => b.setButtonText('打开编辑').onClick(() => p.openRegulation()));
    const ct = pl['claude-task'];
    if (ct && ct.geminiKey) {
      const has = !!ct.geminiKey();
      new Setting(el).setName('Gemini key').setDesc(has ? `已保存在 Obsidian 的密钥库里（${ct.geminiSecretName ? ct.geminiSecretName() : ''}）。有 key 时，每个插件的模型列表里都能选 Gemini。` : '还没有填。填了以后，每个插件的模型列表里都能选 Gemini。')
        .addButton((b) => b.setButtonText(has ? '更换 key…' : '填入 key…').onClick(() => {
          if (ct.openKeyModal) ct.openKeyModal(() => this.render());
          else { this.app.setting.open(); this.app.setting.openTabById('claude-task'); }
        }));
    }
  }

  renderUsage() {
    const p = this.plugin;
    const names = Object.fromEntries(p.ownManifests().map((m) => [m.id, m.name]));
    const { el } = this.section('用量', 'bar-chart-3');
    const day = p.totals(1);
    const week = p.totals(7);
    const keys = Object.keys(week).sort();
    if (!keys.length) { el.createDiv({ text: '还没有记录。之后每次 ⌘⇧K、⌘⇧L、生成笔记、Claude 任务的调用都会记在这里。', cls: 'ai-hub-sub' }); return; }
    const maxTok = Math.max(1, ...keys.map((k) => week[k].in + week[k].out));
    const table = el.createEl('table', { cls: 'ai-hub-table' });
    const head = table.createEl('tr');
    for (const t of ['插件', '模型', '今天', '近 7 天', '失败']) head.createEl('th', { text: t });
    const cell = (m) => (m ? `${m.req} 次 · ${fmtK(m.in)} 入 / ${fmtK(m.out)} 出` : '—');
    for (const k of keys) {
      const [id, model] = k.split('|');
      const tr = table.createEl('tr');
      tr.createEl('td', { text: names[id] || id });
      tr.createEl('td', { text: model });
      tr.createEl('td', { text: cell(day[k]) });
      const wk = tr.createEl('td');
      wk.createDiv({ text: cell(week[k]) });
      wk.createDiv({ cls: 'ai-hub-bar' }).createDiv({ cls: 'ai-hub-bar-fill' }).style.width = `${Math.max(2, Math.round((100 * (week[k].in + week[k].out)) / maxTok))}%`;
      tr.createEl('td', { text: week[k].err ? String(week[k].err) : '', cls: 'ai-hub-bad' });
    }
    el.createDiv({ text: '入 = 输入 tokens（含缓存），出 = 输出 tokens。Gemini 的每日额度在「Claude 任务」面板里看。', cls: 'ai-hub-sub' });

    const det = el.createEl('details', { cls: 'ai-hub-log' });
    det.createEl('summary', { text: `最近 ${Math.min(p.log.length, 20)} 次调用` });
    for (const l of p.log.slice(0, 20)) {
      const row = det.createDiv({ cls: 'ai-hub-logrow ' + (l.ok ? '' : 'ai-hub-bad') });
      row.setText(`${window.moment(l.t).format('MM-DD HH:mm')} · ${names[l.plugin] || l.plugin} · ${l.model} · ${fmtK(l.in)} / ${fmtK(l.out)}` + (l.ms ? ` · ${Math.round(l.ms / 1000)} 秒` : '') + (l.ok ? '' : ' · ✗ ' + l.error));
    }
  }

  renderHealth() {
    const p = this.plugin;
    const { el, head } = this.section('体检', 'stethoscope');
    const b = head.createEl('button', { text: this.checking ? '检查中…' : '开始检查', cls: 'ai-hub-hbtn' });
    b.disabled = !!this.checking;
    b.onclick = async () => {
      this.checking = true; this.render();
      try { await p.runHealth(); } finally { this.checking = false; this.render(); }
    };
    if (!p.health) { el.createDiv({ text: '检查 Claude 登录、Gemini key、Python、ManimGL、LaTeX、CDN 和 git。不花 token。', cls: 'ai-hub-sub' }); return; }
    for (const c of p.health.checks) {
      const row = el.createDiv('ai-hub-check');
      row.createSpan({ text: c.ok ? '✓' : '✗', cls: c.ok ? 'ai-hub-ok' : 'ai-hub-bad' });
      row.createSpan({ text: c.name, cls: 'ai-hub-name' });
      row.createSpan({ text: c.detail, cls: 'ai-hub-sub' });
      if (c.fix) row.createDiv({ text: '怎么修：' + c.fix, cls: 'ai-hub-fix' });
    }
    el.createDiv({ text: '检查于 ' + window.moment(p.health.time).format('HH:mm:ss'), cls: 'ai-hub-sub' });
  }

  renderGit() {
    const p = this.plugin;
    const g = p.git;
    const { el, head } = this.section('版本保护（git）', 'git-branch');
    if (!g.ready) { el.createDiv({ text: g.error || '正在准备…', cls: g.error ? 'ai-hub-bad' : 'ai-hub-sub' }); return; }
    const b = head.createEl('button', { text: '立即保存版本', cls: 'ai-hub-hbtn' });
    b.disabled = !g.dirty.length;
    b.onclick = async () => { const r = await p.snapshot('手动保存：' + g.dirty.join(', ')); new Notice(r ? '已保存：' + r.join('、') : g.error || '没有改动'); this.render(); };
    const [ct, ...s] = g.last.split('|');
    el.createDiv({ text: g.last ? `上次保存：${window.moment(Number(ct) * 1000).format('MM-DD HH:mm')} · ${s.join('|')}` : '还没有保存过版本' });
    el.createDiv({ text: g.dirty.length ? '未保存的改动：' + g.dirty.join('、') : '所有改动都已保存。', cls: g.dirty.length ? 'ai-hub-bad' : 'ai-hub-ok' });
    el.createDiv({ text: `仓库在 ${this.app.vault.configDir}/plugins，只跟踪自制插件的代码；设置（data.json）和缓存不进仓库。` + (p.settings.autoCommit ? '打开 Obsidian 时和之后每 10 分钟，有改动就自动保存一版。' : '自动保存已关闭。') + '每个插件的历史在表格右侧的时钟按钮里。', cls: 'ai-hub-sub' });
  }
}

class HistoryModal extends Modal {
  constructor(app, plugin, manifest) { super(app); this.plugin = plugin; this.m = manifest; }
  async onOpen() {
    const { contentEl, plugin, m } = this;
    this.titleEl.setText(m.name + ' · 版本历史');
    contentEl.addClass('ai-hub-history');
    await plugin.refreshGit();
    const list = await plugin.history(m.id);
    if (plugin.git.dirty.includes(m.id)) contentEl.createDiv({ text: '现在的文件有还没保存的改动；恢复前会先自动保存一版。', cls: 'ai-hub-sub' });
    if (!list.length) { contentEl.createDiv({ text: plugin.git.ready ? '还没有保存过版本。' : plugin.git.error }); return; }
    list.forEach((c, i) => {
      const row = contentEl.createDiv('ai-hub-commit');
      const info = row.createDiv();
      info.createDiv({ text: c.subject });
      info.createDiv({ text: `${window.moment(c.time).format('YYYY-MM-DD HH:mm')} · ${c.hash}` + (i === 0 ? ' · 最新' : ''), cls: 'ai-hub-sub' });
      const b = row.createEl('button', { text: '恢复到这一版' });
      b.disabled = i === 0 && !plugin.git.dirty.includes(m.id);
      b.onclick = async () => {
        b.disabled = true; b.setText('恢复中…');
        try {
          await plugin.restore(m.id, c.hash);
          new Notice(`${m.name} 已恢复到 ${window.moment(c.time).format('MM-DD HH:mm')} 的版本`);
          this.close();
        } catch (e) { new Notice('恢复失败：' + e.message); b.disabled = false; b.setText('恢复到这一版'); }
      };
    });
  }
  onClose() { this.contentEl.empty(); }
}

class HubSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    new Setting(containerEl).setName('打开管理页').addButton((b) => b.setButtonText('打开').setCta().onClick(() => { this.app.setting.close(); this.plugin.open(); }));
    const found = this.plugin.claudeBin();
    new Setting(containerEl).setName('claude 命令的路径').setDesc(found ? `当前使用：${found}` : '没找到 claude 命令，请填写完整路径（终端里运行 which claude 可以查到）')
      .addText((t) => t.setPlaceholder('自动查找').setValue(s.claudePath).onChange(async (v) => { s.claudePath = v.trim(); await this.plugin.persist(); }));
    new Setting(containerEl).setName('启动时检查 Claude 登录').setDesc(`没登录、或登录 ${LOGIN_WARN_DAYS} 天内到期时提醒一次。不花 token。`)
      .addToggle((t) => t.setValue(s.loginWarn).onChange(async (v) => { s.loginWarn = v; await this.plugin.persist(); }));
    const agy = this.plugin.agyBin();
    const n = Object.keys(s.agyModels || {}).length;
    new Setting(containerEl).setName('agy 命令的路径').setDesc(agy ? `当前使用：${agy}。Gemini 模型通过 agy 运行（不用 API key），列表里有 ${n} 个。` : '没找到 agy 命令（Antigravity CLI），请填写完整路径')
      .addText((t) => t.setPlaceholder('自动查找').setValue(s.agyPath).onChange(async (v) => { s.agyPath = v.trim(); await this.plugin.persist(); }))
      .addButton((b) => b.setButtonText('刷新模型列表').onClick(async () => { b.setDisabled(true); await this.plugin.refreshAgyModels(); b.setDisabled(false); this.display(); }));
    new Setting(containerEl).setName('模型列表里的 Gemini API 模型').setDesc('用逗号分开，只在填了 Gemini key 时出现（标着 · API）。Google 停用旧名字（报 404）时在这里换成新的。')
      .addText((t) => t.setValue(s.geminiModels).onChange(async (v) => { s.geminiModels = v.trim(); await this.plugin.persist(); }));
    new Setting(containerEl).setName('笔记生成规范的路径')
      .addText((t) => t.setValue(s.regulation).onChange(async (v) => { s.regulation = v.trim() || DEFAULTS.regulation; await this.plugin.persist(); }));
    new Setting(containerEl).setName('自制插件的作者名').setDesc('manifest.json 里 author 是这个名字的插件会出现在管理页并进入 git。')
      .addText((t) => t.setValue(s.author).onChange(async (v) => { s.author = v.trim() || DEFAULTS.author; await this.plugin.persist(); }));
    new Setting(containerEl).setName('自动保存版本').setDesc('打开 Obsidian 时和之后每 10 分钟，插件代码有改动就自动 git 提交。')
      .addToggle((t) => t.setValue(s.autoCommit).onChange(async (v) => { s.autoCommit = v; await this.plugin.persist(); }));
    new Setting(containerEl).setName('使用说明所在的文件夹')
      .addText((t) => t.setValue(s.guideDir).onChange(async (v) => { s.guideDir = v.trim().replace(/\/$/, ''); await this.plugin.persist(); }));
    new Setting(containerEl).setName('用量保留天数')
      .addText((t) => t.setValue(String(s.keepDays)).onChange(async (v) => { s.keepDays = Math.max(7, parseInt(v, 10) || DEFAULTS.keepDays); await this.plugin.persist(); }));
  }
}

module.exports = AiHubPlugin;
module.exports.changedIds = changedIds;
module.exports.gitignoreFor = gitignoreFor;
module.exports.tokensOf = tokensOf;
module.exports.hotkeyText = hotkeyText;
