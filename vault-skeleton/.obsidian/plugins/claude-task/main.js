'use strict';
// Claude 任务 — give Claude a vault task from inside Obsidian.
//
// Claude Code runs headless (`claude -p`) in the vault folder with read-only
// tools (Read, Glob, Grep) and answers with a JSON plan of file operations.
// The plan is shown in a side panel; nothing changes until you press 执行.
// The plugin then carries it out with Obsidian's own APIs, so moves and
// renames update every link, and keeps what it needs to undo the whole task.

const obsidian = require('obsidian');
const { Plugin, ItemView, Notice, TFile, TFolder, normalizePath, PluginSettingTab, Setting, setIcon, MarkdownRenderer, Menu, FuzzySuggestModal, Modal } = obsidian;

const VIEW = 'claude-task-view';
const GEMINI_TIMEOUT = 120000;
// Speech input (mic button): mlx-whisper in the Desktop AI Robot venv, model cache on the Kingston drive.
const STT_PYTHON = process.env.OBSIDIAN_STT_PYTHON || 'python3';
const STT_HF_HOME = '/Volumes/KINGSTON/MacOffload/AI-Robot-models/huggingface';
const STT_IDLE_MS = 15 * 60 * 1000;
// A promise that rejects after `ms` (requestUrl has no timeout of its own).
function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = window.setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => window.clearTimeout(t));
}
const fmtK = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1) + 'k' : String(n || 0));
const DEFAULTS = { provider: 'claude', model: 'sonnet', claudePath: '', geminiModel: 'gemini-3.5-flash', geminiSecret: '' };
const MODELS = { haiku: 'Haiku（最省）', sonnet: 'Sonnet（默认）', opus: 'Opus（最强）' };
// Quick picks in the panel's model menu; 「更多…」 lists everything the key can use.
const GEMINI_PICKS = {
  'gemini-flash-lite-latest': 'Flash-Lite 最新版（最快最省）',
  'gemini-3.5-flash-lite': 'Flash-Lite 3.5',
  'gemini-3.5-flash': 'Flash 3.5（稳定）',
  'gemini-flash-latest': 'Flash 最新版',
  'gemini-pro-latest': 'Pro 最新版（最强，慢，免费额度少）',
};
// Names Google has switched off (404), and what replaces them in saved settings.
const GEMINI_RETIRED = { 'gemini-2.5-flash': 'gemini-3.5-flash', 'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite', 'gemini-2.5-pro': 'gemini-pro-latest' };
// Models that can't do text tasks with tools.
const GEMINI_SKIP_RE = /tts|image|banana|lyria|robotics|computer-use|transcribe|deep-research|antigravity|customtools|omni|gemma|embedding|aqa/i;

const SYSTEM_PROMPT = `You reorganise a student's Obsidian vault on request. The working directory is the vault root.
You can only read (Read, Glob, Grep); you never change files yourself. Look at what you need (keep it focused: read the files involved, glob folders, don't read the whole vault), then reply with ONE JSON plan. An Obsidian plugin shows the plan to the student and, if they approve, carries it out with Obsidian's own APIs: moving or renaming a file or folder updates every link to it automatically.

Vault conventions:
- Home.md is the root index. Area indexes have front matter \`index: true\`, \`title\`, \`icon\`; then a nav link, a \`\`\`index\`\`\` block, a "## Children" section holding a callout "> [!list]- Children" whose lines are "> **Group**" and "> - [[Note]]: description #ongoing|#done|#stopped", then "## My notes".
- A topic is a folder with a hub note "<Topic> Index.md" (front matter \`topic: true\`), a \`\`\`topic\`\`\` block and the fixed sections ## Lectures (table | # | Lecture | Slides | Notes |), ## Exercises (| # | Exercise | File | Notes |), ## Others (- [[file]]: what it is), ## Notes (- [[note]]), ## My notes; subfolders slides/ exercises/ notes/ others/.
- Every note starts, after its front matter, with nav links: [[Home]] and, on the next line, its parent index.
- A note may name its material in front matter \`source:\`.
- A PDF may have a text version beside it, "<PDF name> 文字版.md" (front matter \`pdf-text\`): one section "## p.N title" per page with a link to that page. Read or grep the text version instead of the PDF (much cheaper); read the PDF itself only when there is no text version. When you point to a page or figure, link it as [[file.pdf#page=N]].
- Link by file name ([[Note]]), not by path, unless names collide.
- In note content you write: Graphs: never draw plots, curves, axes or diagrams as ASCII or character art. For a function graph or data plot that helps understanding, write a short self-contained \`\`\`python block using only numpy and matplotlib (import numpy as np; import matplotlib.pyplot as plt; label the axes, English titles and labels, end with plt.show(); no files, no savefig, no input()); the note runs it and shows the figure under the block. When the reader should explore by changing a parameter, write a \`\`\`sandbox block instead: first the lines \`height: 360\` and \`libs: plotly\`, then a line \`---\`, then HTML with a <div id="plot"> and a <script> that draws with Plotly and an <input type="range"> slider. Mermaid only for flowcharts and structure.
- Never touch .obsidian/. Never lose the student's writing: when merging, keep all content of both notes (their "My notes" sections joined); only trash a file that is empty or fully merged elsewhere.

Reply with only this JSON (no prose around it):
{"summary": "1–2 sentences in Chinese: what will change",
 "ops": [ ...operations in execution order... ],
 "notes": "optional caveats in Chinese"}
If the request is ambiguous or risky, reply {"question": "your question in Chinese"} instead.
If the student only asks something (explain, summarise, find, check) and nothing should change, reply {"answer": "Markdown answer in Chinese; link notes as [[Note]]"}.
Where to look: the note open in Obsidian comes first. "This note", "here", "this part", the selected text, or any thing the student mentions without saying where it is refers to the open note first; its text (and the selection, if any) is included in the message, so don't Read it again. Only if it isn't there, look in the workspace, then in the rest of the vault.
Operations (paths relative to the vault root, with extension; each may carry "why": short Chinese reason):
 {"op":"move","from":"a/b.md","to":"c/b.md"}   file or folder; also renames. Don't add link edits for moves.
 {"op":"mkdir","path":"c/d"}
 {"op":"create","path":"c/x.md","content":"..."}
 {"op":"write","path":"c/x.md","content":"..."}  full new content of an existing file (rewrites, merges)
 {"op":"replace","path":"c/x.md","find":"exact text occurring once","with":"..."}  small edit
 {"op":"frontmatter","path":"c/x.md","set":{"key":"value"},"remove":["key"]}
 {"op":"trash","path":"c/x.md"}
Later operations see the effect of earlier ones (after a move, use the new path). Keep plans minimal.`;

// ---------------------------------------------------------------------------
// Note regulation: the student's own style rules in "claude note regulation.md"
// at the vault root replace the built-in style rules when the file exists.
const REGULATION_PATH = 'claude note regulation.md';
function regulationText(doc) {
  const lines = String(doc || '').replace(/^---\n[\s\S]*?\n---\n?/, '')
    .replace(/%%[\s\S]*?%%/g, '').replace(/<!--[\s\S]*?-->/g, '').split('\n');
  let i = 0; // skip nav links, blank lines and the intro callout before the rules
  while (i < lines.length && (/^\s*$/.test(lines[i]) || /^\s*>/.test(lines[i]) || /^\s*(?:\[\[[^\]]*\]\]\s*[·,|]?\s*)+$/.test(lines[i]))) i++;
  return lines.slice(i).join('\n').trim();
}
async function loadRegulation(app) {
  try {
    const f = app.vault.getAbstractFileByPath(REGULATION_PATH);
    return f ? regulationText(await app.vault.read(f)) : '';
  } catch (e) { return ''; }
}
const regulationBlock = (reg, scope) => `\n\nNote regulation — the student's own rules for how notes look. Follow them${scope ? ` (${scope})` : ''}; they override any example note:\n${reg}`;

// With the note regulation, its rules replace the built-in graph rule for note content.
const GRAPH_RULE_RE = /- In note content you write: Graphs:[^\n]*\n/;
async function promptWithRegulation(app, prompt) {
  const reg = await loadRegulation(app);
  if (!reg) return prompt;
  return prompt.replace(GRAPH_RULE_RE, '- Note content you write (create, write, replace) follows the note regulation at the end.\n')
    + regulationBlock(reg, 'for note content you write');
}

// Gemini gets the same instructions, with plugin-side read-only tools.
const GEMINI_PROMPT = SYSTEM_PROMPT
  .replace('The working directory is the vault root.\n', 'Paths are relative to the vault root.\n')
  .replace('You can only read (Read, Glob, Grep)', 'You can only read, with the tools read_file, list_folder and search')
  + '\nUse only exact paths you have seen in the message or in tool results; if you are not sure where a file is, call search or list_folder first. Never guess a path.';

const GEMINI_TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file in the vault (Markdown/text; for a PDF, its extracted text). Returns up to 30k characters.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Path relative to the vault root, with extension' } }, required: ['path'] },
  },
  {
    name: 'list_folder',
    description: 'List the files and subfolders of a folder ("" = vault root). Folders end with "/".',
    parameters: { type: 'object', properties: { path: { type: 'string' }, recursive: { type: 'boolean' } }, required: ['path'] },
  },
  {
    name: 'search',
    description: 'Case-insensitive plain-text search in Markdown notes and file names; separate alternatives with " OR ". Returns matching "path:line: text" lines.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, folder: { type: 'string', description: 'Limit to this folder (optional)' } }, required: ['query'] },
  },
];

// ---------- pure helpers ----------

function lastJSON(text) {
  const s = String(text || '');
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n```/g;
  let m;
  let last = null;
  while ((m = fence.exec(s))) last = m[1];
  const body = last || s;
  const a = body.indexOf('{');
  const b = body.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('Claude 没有给出计划（回复里没有 JSON）');
  return JSON.parse(body.slice(a, b + 1));
}

const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

// Check a plan against the vault's paths without touching anything.
// exists: Set of current file and folder paths. Returns a list of problems per op.
function checkPlan(ops, exists) {
  const have = new Set(exists);
  const problems = ops.map(() => []);
  const isUnder = (p, dir) => p === dir || p.startsWith(dir + '/');
  ops.forEach((o, i) => {
    const bad = (msg) => problems[i].push(msg);
    if (!o || !o.op) return bad('缺少 op');
    const p = o.path && normalizePathLike(o.path);
    if ([o.path, o.from, o.to].some((x) => x && /(^|\/)\.obsidian(\/|$)|^\.\.|\/\.\.\//.test(x))) return bad('不能改 .obsidian 或库外的路径');
    switch (o.op) {
      case 'move': {
        const from = normalizePathLike(o.from || '');
        const to = normalizePathLike(o.to || '');
        if (!from || !to) return bad('缺少 from/to');
        if (!have.has(from)) return bad(`找不到 ${from}`);
        if (have.has(to)) return bad(`${to} 已经存在`);
        if (isUnder(to, from)) return bad('不能移到自己里面');
        const moved = [...have].filter((x) => isUnder(x, from));
        for (const x of moved) {
          have.delete(x);
          have.add(to + x.slice(from.length));
        }
        addParents(have, to);
        break;
      }
      case 'mkdir':
        if (!p) return bad('缺少 path');
        addParents(have, p + '/x');
        break;
      case 'create':
        if (!p) return bad('缺少 path');
        if (have.has(p)) return bad(`${p} 已经存在`);
        if (typeof o.content !== 'string') return bad('缺少 content');
        have.add(p);
        addParents(have, p);
        break;
      case 'write':
      case 'replace':
      case 'frontmatter':
        if (!p || !have.has(p)) return bad(`找不到 ${p || '(path)'}`);
        if (o.op === 'write' && typeof o.content !== 'string') bad('缺少 content');
        if (o.op === 'replace' && (typeof o.find !== 'string' || typeof o.with !== 'string')) bad('缺少 find/with');
        if (o.op === 'frontmatter' && !/\.md$/i.test(p)) bad('只能改 Markdown 的属性');
        break;
      case 'trash':
        if (!p || !have.has(p)) return bad(`找不到 ${p || '(path)'}`);
        for (const x of [...have]) if (isUnder(x, p)) have.delete(x);
        break;
      default:
        bad('不认识的操作 ' + o.op);
    }
  });
  return problems;
}

function normalizePathLike(p) {
  return String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.?\//, '').replace(/\/$/, '').trim();
}

function addParents(set, p) {
  let d = parentOf(p);
  while (d) {
    set.add(d);
    d = parentOf(d);
  }
}

function lineDelta(before, after) {
  const a = new Set(String(before).split('\n'));
  const b = new Set(String(after).split('\n'));
  let add = 0;
  let del = 0;
  for (const l of b) if (!a.has(l) && l.trim()) add++;
  for (const l of a) if (!b.has(l) && l.trim()) del++;
  return { add, del };
}

// ---------- plugin ----------

class ClaudeTaskPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULTS, saved.settings);
    if (GEMINI_RETIRED[this.settings.geminiModel]) this.settings.geminiModel = GEMINI_RETIRED[this.settings.geminiModel];
    this.history = saved.history || []; // executed tasks with undo info, newest first
    // Today's use per model, and the per-day limits Google has reported (from 429 errors).
    this.usage = Object.assign({ day: '', models: {}, limits: {} }, saved.usage);
    await this.loadConvs();
    this.registerEvent(this.app.vault.on('rename', (f, old) => {
      if (!this.convs[old]) return;
      this.convs[f.path] = Object.assign(this.convs[old], { path: f.path });
      delete this.convs[old];
      this.saveConvs();
    }));
    this.registerView(VIEW, (leaf) => new TaskView(leaf, this));
    this.addRibbonIcon('bot', 'Claude 任务（浮动窗口）', () => this.toggleFloat(true));
    this.addCommand({
      id: 'open', name: '给 Claude 下任务',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'I' }],
      callback: () => this.toggleFloat(),
    });
    this.addCommand({ id: 'open-sidebar', name: '在右侧栏打开 Claude 任务', callback: () => this.openView(true) });
    this.registerDomEvent(window, 'resize', () => this.placeFloat());
    this.register(() => this.closeFloat());
    this.addCommand({ id: 'undo', name: '撤销上一个 Claude 任务', callback: () => this.undo() });
    this.addCommand({
      id: 'dictate', name: '语音输入（Claude 任务，再按一次停止）',
      callback: async () => {
        if (!this.float || this.float.el.hidden) await this.toggleFloat(true);
        const v = this.float.leaf.view;
        if (v.toggleMic) v.toggleMic();
      },
    });
    this.register(() => this.sttStop());
    this.addSettingTab(new TaskSettingTab(this.app, this));
  }

  onunload() {
    if (this.child) this.child.kill();
  }

  // Speech to text: one Python worker (stt.py) that loads Whisper once — the first load reads
  // ~1.6 GB from the Kingston drive (up to ~40 s), so it starts when the mic is pressed and
  // loads while you talk. It quits after 15 idle minutes or when the plugin unloads.
  sttWorker() {
    if (this.stt) return this.stt;
    const fs = require('fs');
    const path = require('path');
    if (!fs.existsSync(STT_HF_HOME)) throw new Error('Kingston 盘没接上，语音识别的模型在那里');
    if (!fs.existsSync(STT_PYTHON)) throw new Error('找不到机器人项目的 Python：' + STT_PYTHON);
    const script = path.join(this.app.vault.adapter.basePath, this.manifest.dir, 'stt.py');
    const env = Object.assign({}, process.env, {
      HF_HOME: STT_HF_HOME, HF_HUB_OFFLINE: '1',
      PATH: '/opt/homebrew/bin:/usr/local/bin:' + (process.env.PATH || ''), // ffmpeg
    });
    const child = require('child_process').spawn(STT_PYTHON, [script], { env });
    const w = { child, queue: [], buf: '', err: '', isReady: false };
    w.ready = new Promise((res, rej) => { w.onReady = res; w.onFail = rej; });
    w.ready.catch(() => {});
    child.stdout.on('data', (d) => {
      w.buf += d;
      let i;
      while ((i = w.buf.indexOf('\n')) >= 0) {
        const line = w.buf.slice(0, i); w.buf = w.buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.ready) { w.isReady = true; w.onReady(); continue; }
        const q = w.queue.shift();
        if (q) m.error ? q.rej(new Error(m.error)) : q.res(m);
      }
    });
    child.stderr.on('data', (d) => { w.err = (w.err + d).slice(-3000); });
    const dead = (msg) => {
      if (this.stt === w) this.stt = null;
      const e = new Error(msg);
      w.onFail(e);
      w.queue.splice(0).forEach((q) => q.rej(e));
    };
    child.on('error', (e) => dead('启动不了语音识别：' + e.message));
    child.on('exit', (code) => dead(`语音识别进程退出了（${code}）` + ((w.err.trim().split('\n').pop() || '') && '：' + w.err.trim().split('\n').pop())));
    this.stt = w;
    this.sttTouch();
    return w;
  }

  sttTouch() {
    window.clearTimeout(this.sttTimer);
    this.sttTimer = window.setTimeout(() => this.sttStop(), STT_IDLE_MS);
  }

  sttStop() {
    window.clearTimeout(this.sttTimer);
    if (this.stt) { const c = this.stt.child; this.stt = null; c.stdin.end(); setTimeout(() => c.kill(), 3000); }
  }

  // Audio bytes (webm) → text.
  async transcribe(bytes) {
    const fs = require('fs');
    const path = require('path');
    const w = this.sttWorker();
    const file = path.join(require('os').tmpdir(), `ct-dictation-${Date.now()}.webm`);
    fs.writeFileSync(file, bytes);
    try {
      await w.ready;
      const r = await new Promise((res, rej) => { w.queue.push({ res, rej }); w.child.stdin.write(file + '\n'); });
      return r.text || '';
    } finally {
      fs.unlink(file, () => {});
      this.sttTouch();
    }
  }

  // Gemini quotas reset at midnight Pacific time; Claude's are counted per local day.
  usageDay() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  }

  // Count one model call: requests, input and output tokens.
  track(model, req, inTok, outTok, fromHub) {
    const hub = this.app.plugins.plugins['ai-hub'];
    if (hub && !fromHub) hub.api.record({ plugin: 'claude-task', model, req, in: inTok || 0, out: outTok || 0 });
    const day = this.usageDay();
    if (this.usage.day !== day) this.usage = { day, models: {}, limits: this.usage.limits || {} };
    const m = this.usage.models[model] || (this.usage.models[model] = { req: 0, in: 0, out: 0 });
    m.req += req; m.in += inTok || 0; m.out += outTok || 0;
    this.persist();
    for (const v of this.views()) v.renderUsage && v.renderUsage();
  }

  // A 429 names the quota that ran out, e.g. GenerateRequestsPerDayPerProjectPerModel-FreeTier = 250.
  noteLimit(model, data) {
    const details = (data && data.error && data.error.details) || [];
    for (const d of details) {
      for (const v of d.violations || []) {
        const id = String(v.quotaId || v.quotaMetric || '');
        const val = Number(v.quotaValue);
        if (!val) continue;
        const lim = this.usage.limits[model] || (this.usage.limits[model] = {});
        if (/PerDay/i.test(id)) lim.perDay = val;
        else if (/PerMinute/i.test(id) && /Request/i.test(id)) lim.perMin = val;
        if (/FreeTier/i.test(id)) lim.free = true;
      }
    }
  }

  async persist() {
    await this.saveData({ settings: this.settings, history: this.history.slice(0, 5), usage: this.usage });
  }

  // One conversation per note, kept across note switches and restarts, in
  // conversations.json beside data.json. A Claude conversation is its session id
  // (claude --resume); a Gemini one is its contents array. msgs = what the panel shows.
  convFile() { return normalizePath(this.manifest.dir + '/conversations.json'); }

  async loadConvs() {
    this.convs = {};
    try {
      const a = this.app.vault.adapter;
      if (await a.exists(this.convFile())) this.convs = JSON.parse(await a.read(this.convFile())) || {};
    } catch (e) { console.warn('claude-task: conversations not loaded', e); }
  }

  saveConvs() {
    window.clearTimeout(this.convTimer);
    this.convTimer = window.setTimeout(async () => {
      // keep the 100 most recent notes; a huge Gemini history is dropped (the panel text stays)
      const list = Object.values(this.convs).filter((c) => c.msgs && c.msgs.length).sort((a, b) => (b.updated || 0) - (a.updated || 0)).slice(0, 100);
      const out = {};
      for (const c of list) {
        const keep = Object.assign({}, c, { msgs: c.msgs.slice(-60) });
        if (Array.isArray(keep.session) && JSON.stringify(keep.session).length > 300000) keep.session = null;
        out[c.path] = keep;
      }
      try { await this.app.vault.adapter.write(this.convFile(), JSON.stringify(out)); } catch (e) { console.warn('claude-task: conversations not saved', e); }
    }, 500);
  }

  // Every open panel: the floating one and any in the sidebar.
  views() {
    const out = this.app.workspace.getLeavesOfType(VIEW).map((l) => l.view);
    if (this.float && this.float.leaf.view) out.push(this.float.leaf.view);
    return out.filter((v) => v instanceof TaskView);
  }

  // ⌘⇧I: the task panel as a floating window over whatever is open (note, PDF, canvas,
  // settings page…). It keeps its conversation while hidden. Drag the bar to move it,
  // the bottom-right corner to resize; place and size are remembered.
  async toggleFloat(forceShow) {
    if (!this.float) {
      const el = document.body.createDiv({ cls: 'ct-float' });
      const bar = el.createDiv({ cls: 'ct-float-bar' });
      setIcon(bar.createSpan({ cls: 'ct-float-icon' }), 'bot');
      bar.createSpan({ cls: 'ct-float-title', text: 'Claude 任务' });
      const close = bar.createDiv({ cls: 'clickable-icon', attr: { 'aria-label': '收起（⌘⇧I）' } });
      setIcon(close, 'x');
      close.addEventListener('click', () => this.hideFloat());
      const body = el.createDiv({ cls: 'ct-float-body' });
      const leaf = new obsidian.WorkspaceLeaf(this.app);
      this.float = { el, leaf };
      await leaf.setViewState({ type: VIEW, active: false });
      body.appendChild(leaf.containerEl);
      el.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); this.hideFloat(); } });
      bar.addEventListener('mousedown', (e) => {
        if (e.target.closest('.clickable-icon')) return;
        e.preventDefault();
        const r = el.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
        const move = (ev) => { this.settings.float = Object.assign({}, this.settings.float, { left: ev.clientX - dx, top: ev.clientY - dy }); this.placeFloat(); };
        const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); el.removeClass('is-dragging'); this.persist(); };
        el.addClass('is-dragging');
        document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
      });
      // resize from any edge or corner: the cursor shows the direction
      for (const dir of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
        const h = el.createDiv({ cls: 'ct-float-rz ct-rz-' + dir });
        h.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.preventDefault(); e.stopPropagation();
          const r = el.getBoundingClientRect(), x0 = e.clientX, y0 = e.clientY;
          const MINW = 320, MINH = 260;
          const move = (ev) => {
            const dx = ev.clientX - x0, dy = ev.clientY - y0;
            let { left, top, width, height } = r;
            if (dir.includes('e')) width = Math.max(MINW, r.width + dx);
            if (dir.includes('s')) height = Math.max(MINH, r.height + dy);
            if (dir.includes('w')) { width = Math.max(MINW, r.width - dx); left = r.right - width; }
            if (dir.includes('n')) { height = Math.max(MINH, r.height - dy); top = r.bottom - height; }
            this.settings.float = Object.assign({}, this.settings.float, { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) });
            this.placeFloat();
          };
          const up = () => {
            document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
            el.removeClass('is-dragging'); document.body.removeClass('ct-rz-' + dir + '-active');
            this.persist();
          };
          el.addClass('is-dragging'); document.body.addClass('ct-rz-' + dir + '-active');
          document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
        });
      }
      // remember the size after a resize by the corner
      let t = 0;
      new ResizeObserver(() => {
        if (el.hidden || el.hasClass('is-dragging')) return;
        window.clearTimeout(t);
        t = window.setTimeout(() => {
          const r = el.getBoundingClientRect();
          if (r.width < 50) return;
          const f = this.settings.float || {};
          if (Math.abs((f.width || 0) - r.width) > 2 || Math.abs((f.height || 0) - r.height) > 2) { this.settings.float = Object.assign({}, f, { width: Math.round(r.width), height: Math.round(r.height) }); this.persist(); }
        }, 400);
      }).observe(el);
      el.hidden = true;
    }
    const { el, leaf } = this.float;
    const view = leaf.view;
    if (!el.hidden && !forceShow) {
      // visible but not in use: bring the cursor to it; in use: hide
      if (view.input && document.activeElement !== view.input && !el.contains(document.activeElement)) return view.focusInput && view.focusInput();
      return this.hideFloat();
    }
    this.float.back = document.activeElement;
    el.hidden = false;
    this.placeFloat();
    if (view.updateCtx) view.updateCtx();
    if (view.focusInput) view.focusInput();
  }

  placeFloat() {
    if (!this.float || this.float.el.hidden) return;
    const W = window.innerWidth, H = window.innerHeight, f = this.settings.float || {};
    const w = Math.min(Math.max(320, f.width || 480), W - 16), h = Math.min(Math.max(260, f.height || Math.round(H * 0.72)), H - 16);
    const left = Math.min(Math.max(8, f.left == null ? W - w - 24 : f.left), W - w - 8);
    const top = Math.min(Math.max(8, f.top == null ? H - h - 40 : f.top), H - h - 8);
    Object.assign(this.float.el.style, { width: w + 'px', height: h + 'px', left: left + 'px', top: top + 'px' });
  }

  hideFloat() {
    if (!this.float) return;
    this.float.el.hidden = true;
    const back = this.float.back;
    if (back && back.isConnected && back.focus) back.focus();
    else { const mv = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView); if (mv && mv.editor) mv.editor.focus(); }
  }

  closeFloat() {
    if (!this.float) return;
    try { this.float.leaf.detach(); } catch (e) { /* already gone */ }
    this.float.el.remove();
    this.float = null;
  }

  async openView(focus) {
    let leaf = this.app.workspace.getLeavesOfType(VIEW)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    if (focus && leaf.view.focusInput) leaf.view.focusInput();
  }

  get base() {
    return this.app.vault.adapter.getBasePath();
  }

  claudeBin() {
    const fs = require('fs');
    const os = require('os');
    const cands = [this.settings.claudePath, '~/.local/bin/claude', '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
      .filter(Boolean).map((p) => p.replace(/^~/, os.homedir()));
    return cands.find((p) => fs.existsSync(p));
  }

  get engine() {
    return this.settings.provider === 'gemini' ? 'Gemini' : 'Claude';
  }

  ask(prompt, session, onEvent, signal) {
    if (this.settings.provider !== 'gemini') return this.askClaude(prompt, session, onEvent);
    return this.isAgy(this.geminiModel()) ? this.askAgy(prompt, session, onEvent, signal) : this.askGemini(prompt, session, onEvent, signal);
  }

  // Gemini models of the Antigravity CLI (agy), as the 插件管理 hub lists them: { id: label }.
  agyModels() {
    const hub = this.app.plugins.plugins['ai-hub'];
    if (!hub || !hub.agyBin || !hub.agyBin()) return {};
    return Object.assign({}, hub.settings.agyModels || {});
  }

  isAgy(model) {
    return Object.prototype.hasOwnProperty.call(this.agyModels(), model);
  }

  // Gemini through agy, run in the vault. Headless agy denies every write (it can't ask), so it only reads.
  // session = agy's conversation id; the instructions go in front of the first prompt (agy has no system flag).
  async askAgy(prompt, session, onEvent, signal) {
    const hub = this.app.plugins.plugins['ai-hub'];
    const bin = hub.agyBin();
    const model = this.geminiModel();
    const path = require('path');
    const system = (await promptWithRegulation(this.app, SYSTEM_PROMPT))
      .replace('You can only read (Read, Glob, Grep)', 'You can only read files (your read, list and search tools; writing is blocked)');
    const input = session ? prompt : `${system}\n\n---\n\n${prompt}`;
    const args = ['-p', input, '--model', model, '--output-format', 'stream-json', '--disable-slash-commands', '--sandbox'];
    if (session) args.push('--conversation', session);
    const env = Object.assign({}, process.env, { PATH: [path.dirname(bin), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].join(':') });
    return new Promise((resolve, reject) => {
      // agy's shell commands can write even in headless mode, so macOS's sandbox blocks every write in the vault.
      const fs = require('fs');
      const vault = fs.realpathSync(this.base);
      const profile = `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(vault)}))`;
      const child = require('child_process').spawn('/usr/bin/sandbox-exec', ['-p', profile, bin].concat(args), { cwd: this.base, env });
      this.child = child;
      let buf = '';
      let err = '';
      let result = null;
      let conv = session || null;
      const rel = (p) => String(p || '').replace(this.base + '/', '');
      child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let e;
          try { e = JSON.parse(line); } catch (x) { if (line.trim()) err += line + '\n'; continue; }
          if (e.event === 'init' && e.conversation_id) conv = e.conversation_id;
          const st = e.step_update;
          if (st && st.step_type === 'tool' && st.state === 'ACTIVE') {
            const prm = (st.tool_info && st.tool_info.parameters) || {};
            const where = rel(prm.Path || prm.path || prm.DirectoryPath || prm.SearchPath || '');
            const q = prm.Query || prm.query || prm.Pattern || prm.pattern || '';
            if (/read/.test(st.tool_name)) onEvent('📖 读 ' + where);
            else if (/list|find|glob/.test(st.tool_name)) onEvent('🗂 查找 ' + (q ? q + ' 于 ' : '') + (where || '/'));
            else if (/search|grep/.test(st.tool_name)) onEvent('🔎 搜索 “' + q + '”' + (where ? ' 于 ' + where : ''));
            else onEvent('⚙️ ' + st.tool_name);
          }
          if (e.event === 'result') result = e.result;
        }
      });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.stdin.end();
      child.on('close', () => {
        this.child = null;
        if (signal && signal.stopped) return reject(new Error('已停止'));
        if (!result) return reject(new Error(err.trim().slice(0, 200) || 'agy 中途停止了'));
        const text = String(result.response || '').trim();
        if (result.status !== 'SUCCESS' || !text) {
          const why = /permission/.test(err) ? 'agy 想改文件被拦下了（这里只能读），请重试或换个说法' : (result.error || result.status || '没有回复');
          return reject(new Error('agy ' + model + '：' + String(why).slice(0, 200)));
        }
        const u = result.usage || {};
        this.track(model, 1, (u.input_tokens || 0) + (u.cache_read_tokens || 0), (u.output_tokens || 0) + (u.thinking_tokens || 0));
        resolve({ text, session: result.conversation_id || conv, usage: { input_tokens: u.input_tokens || 0, output_tokens: (u.output_tokens || 0) + (u.thinking_tokens || 0) }, model });
      });
    });
  }

  openKeyModal(onDone) { new KeyModal(this.app, this, onDone || (() => {})).open(); }

  geminiKey() {
    const gs = this.app.plugins.plugins['gemini-scribe'];
    const name = this.settings.geminiSecret || (gs && gs.settings && gs.settings.apiKeySecretName) || '';
    try {
      return name && this.app.secretStorage ? this.app.secretStorage.getSecret(name) || '' : '';
    } catch (e) {
      return '';
    }
  }

  // Name of the Obsidian secret holding the Gemini key.
  geminiSecretName() {
    const gs = this.app.plugins.plugins['gemini-scribe'];
    return this.settings.geminiSecret || (gs && gs.settings && gs.settings.apiKeySecretName) || '';
  }

  // Ask Google whether a key works (lists models; costs no tokens). '' when ok, else the reason.
  async checkGeminiKey(key) {
    try {
      const res = await withTimeout(obsidian.requestUrl({ url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', headers: { 'x-goog-api-key': key }, throw: false }), 20000, '连不上 Google（20 秒没回应）');
      if (res.status === 200) return '';
      let msg = '';
      try { msg = res.json.error.message; } catch (e) { /* not JSON */ }
      return `Google 拒绝了这个 key（${res.status}${msg ? '：' + msg.slice(0, 120) : ''}）`;
    } catch (e) {
      return e.message;
    }
  }

  geminiModel() {
    const gs = this.app.plugins.plugins['gemini-scribe'];
    return this.settings.geminiModel || (gs && gs.settings && gs.settings.chatModelName) || 'gemini-flash-latest';
  }

  // Gemini with function calling: the read-only tools run here in the plugin.
  // session = the conversation so far (contents array).
  async askGemini(prompt, session, onEvent, signal) {
    const key = this.geminiKey();
    if (!key) throw new Error('找不到 Gemini API key：在设置里填 Obsidian 密钥的名字（Gemini Scribe 用的是同一个）');
    const model = this.geminiModel();
    this.geminiNow = null;
    const contents = (session || []).slice();
    contents.push({ role: 'user', parts: [{ text: prompt }] });
    const usage = { input_tokens: 0, output_tokens: 0 };
    for (let round = 0; round < 15; round++) {
      const res = await this.geminiPost(key, model, contents, onEvent, signal);
      let data = null;
      try { data = res.json; } catch (e) { /* not JSON */ }
      if (res.status >= 400 || !data) {
        const msg = data && data.error ? data.error.message : String(res.text || '').slice(0, 200);
        throw new Error(`Gemini ${res.status}：${msg}`);
      }
      const um = data.usageMetadata || {};
      // implicit caching: the repeated start of the conversation is billed at a discount
      usage.input_tokens += (um.promptTokenCount || 0) - (um.cachedContentTokenCount || 0);
      usage.cache_read_input_tokens = (usage.cache_read_input_tokens || 0) + (um.cachedContentTokenCount || 0);
      usage.output_tokens += (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0);
      const cand = (data.candidates || [])[0];
      if (!cand || !cand.content || !cand.content.parts) {
        throw new Error('Gemini 没有回复（' + ((cand && cand.finishReason) || (data.promptFeedback && data.promptFeedback.blockReason) || '原因不明') + '）');
      }
      contents.push(cand.content); // kept whole, thought signatures included
      const calls = cand.content.parts.filter((x) => x.functionCall);
      if (!calls.length) {
        const text = cand.content.parts.filter((x) => x.text && !x.thought).map((x) => x.text).join('');
        return { text, session: contents, usage, model: this.geminiNow };
      }
      const parts = [];
      for (const c of calls) {
        const { name, args = {} } = c.functionCall;
        onEvent(name === 'read_file' ? '📖 读 ' + args.path : name === 'list_folder' ? '🗂 列出 ' + (args.path || '/') : '🔎 搜索 “' + args.query + '”' + (args.folder ? ' 于 ' + args.folder : ''));
        let out;
        try {
          out = await this.geminiTool(name, args);
        } catch (e) {
          out = { error: e.message };
        }
        parts.push({ functionResponse: { name, response: out } });
      }
      contents.push({ role: 'user', parts });
    }
    throw new Error('Gemini 查了 15 轮还没给出结果');
  }

  // One generateContent call. A busy or rate-limited model (429, 500, 503) is
  // tried twice, then the fallback model takes over for the rest of the task.
  async geminiPost(key, model, contents, onEvent, signal) {
    const system = await promptWithRegulation(this.app, GEMINI_PROMPT);
    const FALLBACK = 'gemini-3.5-flash';
    const models = this.geminiNow ? [this.geminiNow] : [model, ...(model === FALLBACK ? [] : [FALLBACK])];
    let res;
    for (const m of models) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal && signal.stopped) throw new Error('已停止');
        res = await withTimeout(obsidian.requestUrl({
          url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`,
          method: 'POST',
          contentType: 'application/json',
          headers: { 'x-goog-api-key': key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents,
            tools: [{ functionDeclarations: GEMINI_TOOLS }],
            generationConfig: { temperature: 0.2 },
          }),
          throw: false,
        }), GEMINI_TIMEOUT, `Gemini ${m} 超过 ${GEMINI_TIMEOUT / 1000} 秒没有回应`);
        if (signal && signal.stopped) throw new Error('已停止');
        let data = null;
        try { data = res.json; } catch (e) { /* not JSON */ }
        if (res.status === 429) { this.noteLimit(m, data); this.persist(); }
        if (![429, 500, 503].includes(res.status)) {
          this.geminiNow = m;
          const um = (data && data.usageMetadata) || {};
          if (res.status < 400) this.track(m, 1, um.promptTokenCount, (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0));
          return res;
        }
        onEvent(`⏳ ${m} 忙（${res.status}）` + (attempt === 0 ? '，重试' : m !== FALLBACK && models.length > 1 ? `，换用 ${FALLBACK}` : ''));
        if (attempt === 0) await new Promise((r) => window.setTimeout(r, 1500));
      }
    }
    return res;
  }

  async geminiTool(name, args) {
    const vault = this.app.vault;
    const clean = (p) => normalizePathLike(p || '');
    const guard = (p) => {
      if (/(^|\/)\.obsidian(\/|$)|(^|\/)\.\.(\/|$)/.test(p)) throw new Error('不能读这个路径');
      return p;
    };
    if (name === 'read_file') {
      const p = guard(clean(args.path));
      const f = vault.getAbstractFileByPath(p);
      if (!f) return { error: 'not found: ' + p };
      if (f instanceof TFolder) return { error: 'that is a folder; use list_folder' };
      const MAX = 30000;
      if (f.extension.toLowerCase() === 'pdf') {
        const tv = vault.getAbstractFileByPath(p.replace(/\.pdf$/i, '') + ' 文字版.md');
        if (tv instanceof TFile) {
          const text = await vault.cachedRead(tv);
          return { path: tv.path, note: 'text version of ' + p + ' (one ## p.N section per page)', text: text.slice(0, MAX), truncated: text.length > MAX };
        }
        const pdfjs = await obsidian.loadPdfJs();
        const pdf = await pdfjs.getDocument({ data: new Uint8Array(await vault.readBinary(f)) }).promise;
        let text = '';
        for (let i = 1; i <= pdf.numPages && text.length < MAX; i++) {
          const c = await (await pdf.getPage(i)).getTextContent();
          text += `[page ${i}]\n` + c.items.map((it) => it.str + (it.hasEOL ? '\n' : ' ')).join('') + '\n';
        }
        const pages = pdf.numPages;
        pdf.destroy();
        return { path: p, pages, text: text.slice(0, MAX) };
      }
      if (!/^(md|txt|canvas|json|csv|tex|py|js|css|html|yaml|yml)$/i.test(f.extension)) return { error: 'binary file, cannot read: ' + p };
      const text = await vault.cachedRead(f);
      return { path: p, text: text.slice(0, MAX), truncated: text.length > MAX };
    }
    if (name === 'list_folder') {
      const p = guard(clean(args.path));
      const d = p ? vault.getAbstractFileByPath(p) : vault.getRoot();
      if (!(d instanceof TFolder)) return { error: 'not a folder: ' + p };
      const out = [];
      const walk = (folder, deep) => {
        for (const c of folder.children) {
          if (out.length >= 300 || c.name.startsWith('.')) continue;
          out.push(c instanceof TFolder ? c.path + '/' : c.path);
          if (deep && c instanceof TFolder) walk(c, true);
        }
      };
      walk(d, !!args.recursive);
      return { entries: out, truncated: out.length >= 300 };
    }
    if (name === 'search') {
      // "a OR b", "a | b": any of the terms.
      const terms = String(args.query || '').toLowerCase().split(/\s+or\s+|\s*\|\s*/).map((t) => t.replace(/^["']|["']$/g, '').trim()).filter(Boolean);
      if (!terms.length) return { error: 'empty query' };
      const hit = (line) => terms.some((t) => line.includes(t));
      const folder = guard(clean(args.folder));
      const files = vault.getMarkdownFiles().filter((f) => !folder || f.path.startsWith(folder + '/'));
      const hits = [];
      for (const f of files) {
        if (hits.length >= 40) break;
        if (hit(f.path.toLowerCase())) hits.push(f.path + ': (file name)');
        const lines = (await vault.cachedRead(f)).split('\n');
        for (let i = 0; i < lines.length && hits.length < 40; i++) {
          if (hit(lines[i].toLowerCase())) hits.push(`${f.path}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        }
      }
      return { matches: hits, truncated: hits.length >= 40 };
    }
    return { error: 'unknown tool ' + name };
  }

  // Run claude -p with read-only tools; onEvent gets progress lines. Resolves { text, session, usage }.
  async askClaude(prompt, session, onEvent) {
    const system = await promptWithRegulation(this.app, SYSTEM_PROMPT);
    const { spawn } = require('child_process');
    const path = require('path');
    const bin = this.claudeBin();
    if (!bin) return Promise.reject(new Error('找不到 claude 命令（设置里可以填路径）'));
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', this.settings.model,
      '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep',
      '--system-prompt', system, '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands'];
    if (session) args.push('--resume', session);
    const env = Object.assign({}, process.env, { PATH: [path.dirname(bin), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].join(':') });
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd: this.base, env });
      this.child = child;
      let buf = '';
      let err = '';
      let result = null;
      const rel = (p) => String(p || '').replace(this.base + '/', '');
      child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let e;
          try { e = JSON.parse(line); } catch (x) { continue; }
          if (e.type === 'assistant') {
            for (const c of (e.message && e.message.content) || []) {
              if (c.type !== 'tool_use') continue;
              const inp = c.input || {};
              if (c.name === 'Read') onEvent('📖 读 ' + rel(inp.file_path));
              else if (c.name === 'Glob') onEvent('🗂 查找 ' + (inp.pattern || '') + (inp.path ? ' 于 ' + rel(inp.path) : ''));
              else if (c.name === 'Grep') onEvent('🔎 搜索 “' + (inp.pattern || '') + '”' + (inp.path ? ' 于 ' + rel(inp.path) : ''));
              else onEvent('⚙️ ' + c.name);
            }
          } else if (e.type === 'result') result = e;
        }
      });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.stdin.end(prompt);
      child.on('close', () => {
        this.child = null;
        if (!result) return reject(new Error(err.trim().slice(0, 200) || 'Claude 中途停止了'));
        if (result.is_error) return reject(new Error(String(result.result || 'Claude 出错了').slice(0, 300)));
        const u = result.usage || {};
        this.track('claude-' + this.settings.model, 1, (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), u.output_tokens || 0);
        resolve({ text: String(result.result || ''), session: result.session_id, usage: result.usage || {} });
      });
    });
  }

  vaultPaths() {
    const out = new Set();
    for (const f of this.app.vault.getAllLoadedFiles()) if (f.path && f.path !== '/') out.add(f.path);
    return out;
  }

  async ensureFolder(path) {
    if (!path || this.app.vault.getAbstractFileByPath(path)) return;
    await this.ensureFolder(parentOf(path));
    await this.app.vault.createFolder(path);
  }

  // Carry out a checked plan. Returns the undo list (reverse order applied later).
  async execute(ops, onStep) {
    const vault = this.app.vault;
    const undo = [];
    const fileAt = (p) => vault.getAbstractFileByPath(normalizePath(p));
    for (const [i, o] of ops.entries()) {
      onStep(i, 'running');
      try {
        const p = o.path && normalizePath(normalizePathLike(o.path));
        if (o.op === 'move') {
          const from = normalizePath(normalizePathLike(o.from));
          const to = normalizePath(normalizePathLike(o.to));
          await this.ensureFolder(parentOf(to));
          await this.app.fileManager.renameFile(fileAt(from), to);
          undo.push({ op: 'move', from: to, to: from });
        } else if (o.op === 'mkdir') {
          const created = [];
          let d = p;
          while (d && !fileAt(d)) {
            created.unshift(d);
            d = parentOf(d);
          }
          await this.ensureFolder(p);
          for (const c of created.reverse()) undo.push({ op: 'rmdir', path: c });
        } else if (o.op === 'create') {
          await this.ensureFolder(parentOf(p));
          await vault.create(p, o.content);
          undo.push({ op: 'trash', path: p });
        } else if (o.op === 'write' || o.op === 'replace' || o.op === 'frontmatter') {
          const f = fileAt(p);
          const before = await vault.read(f);
          if (o.op === 'write') await vault.modify(f, o.content);
          else if (o.op === 'replace') {
            const n = before.split(o.find).length - 1;
            if (n !== 1) throw new Error(n ? `要替换的文字出现了 ${n} 次` : '找不到要替换的文字');
            await vault.modify(f, before.replace(o.find, () => o.with));
          } else {
            await this.app.fileManager.processFrontMatter(f, (fm) => {
              Object.assign(fm, o.set || {});
              for (const k of o.remove || []) delete fm[k];
            });
          }
          undo.push({ op: 'restore', path: p, content: before });
        } else if (o.op === 'trash') {
          const f = fileAt(p);
          if (f instanceof TFile) {
            const data = /\.(md|txt|canvas|json|csv)$/i.test(p) ? { text: await vault.read(f) } : null;
            await this.app.fileManager.trashFile(f);
            undo.push({ op: 'recreate', path: p, ...(data || { lost: true }) });
          } else {
            await this.app.fileManager.trashFile(f);
            undo.push({ op: 'recreate', path: p, lost: true, folder: true });
          }
        }
        onStep(i, 'done');
      } catch (e) {
        onStep(i, 'failed', e.message);
        return { undo, failedAt: i, error: e.message };
      }
    }
    return { undo };
  }

  async record(task) {
    this.history.unshift(task);
    await this.persist();
  }

  async undo() {
    const task = this.history[0];
    if (!task) return new Notice('没有可以撤销的 Claude 任务');
    const vault = this.app.vault;
    const fileAt = (p) => vault.getAbstractFileByPath(normalizePath(p));
    const skipped = [];
    for (const u of task.undo.slice().reverse()) {
      try {
        if (u.op === 'move') {
          await this.ensureFolder(parentOf(u.to));
          await this.app.fileManager.renameFile(fileAt(u.from), u.to);
        } else if (u.op === 'restore') await vault.modify(fileAt(u.path), u.content);
        else if (u.op === 'trash') {
          const f = fileAt(u.path);
          if (f) await this.app.fileManager.trashFile(f);
        } else if (u.op === 'rmdir') {
          const f = fileAt(u.path);
          if (f instanceof TFolder && !f.children.length) await vault.delete(f);
        } else if (u.op === 'recreate') {
          if (u.lost) skipped.push(u.path);
          else {
            await this.ensureFolder(parentOf(u.path));
            await vault.create(u.path, u.text);
          }
        }
      } catch (e) {
        skipped.push(u.path || u.from);
      }
    }
    this.history.shift();
    await this.persist();
    new Notice(skipped.length ? `已撤销；这些要到回收站里手动找回：${skipped.join('、')}` : `已撤销：${task.summary || task.instruction}`, 10000);
    for (const v of this.views()) v.renderHistory();
  }
}

// ---------- side panel ----------

class TaskView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.conv = null;
  }

  getViewType() { return VIEW; }
  getDisplayText() { return 'Claude 任务'; }
  getIcon() { return 'bot'; }

  applyScale() {
    const k = this.plugin.settings.textScale || 1;
    this.contentEl.style.setProperty('--ct-scale', String(k));
    if (this.scaleEl) this.scaleEl.setText(Math.round(k * 100) + '%');
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('ct-view');
    const head = root.createDiv('ct-head');
    const title = head.createDiv('ct-title-row');
    title.createSpan({ cls: 'ct-title', text: '任务 · 问答' });
    this.engineEl = title.createEl('button', { cls: 'ct-engine', attr: { 'aria-label': '选择 AI 和模型（换了会开新对话）' } });
    this.engineEl.onclick = (e) => this.modelMenu(e);
    this.renderEngine();
    // Text size of the conversation: A− / A+ (saved; click the middle label to reset).
    const tools = head.createDiv('ct-tools');
    const zoom = (d) => {
      const st = this.plugin.settings;
      st.textScale = d === 0 ? 1 : Math.min(2.2, Math.max(0.8, Math.round(((st.textScale || 1) + d) * 10) / 10));
      this.applyScale();
      this.plugin.persist();
    };
    const zb = (text, tip, d) => { const b = tools.createEl('button', { cls: 'clickable-icon ct-zoom', text, attr: { 'aria-label': tip } }); b.onclick = () => zoom(d); return b; };
    zb('A−', '文字缩小', -0.1);
    this.scaleEl = zb('100%', '恢复默认大小', 0);
    zb('A+', '文字放大', 0.1);
    this.applyScale();
    const fresh = tools.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': '清空这篇笔记的对话' } });
    setIcon(fresh, 'plus');
    fresh.onclick = () => this.reset();
    this.log = root.createDiv('ct-log');
    const box = root.createDiv('ct-input');
    this.input = box.createEl('textarea', { attr: { rows: 3, placeholder: '例如：把「ML Tutorials Index」合并进「知识笔记 Index」；把 Cache.md 移到 5 系统/… 回车发送，⇧回车换行' } });
    const row = box.createDiv('ct-row');
    this.ctx = row.createSpan({ cls: 'ct-ctx' });
    this.usageEl = box.createDiv({ cls: 'ct-usage' });
    this.renderUsage();
    this.micBtn = row.createEl('button', { cls: 'clickable-icon ct-mic' });
    this.micBtn.onclick = () => this.toggleMic();
    this.setMic('idle');
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.rec && !e.isComposing) { e.preventDefault(); e.stopPropagation(); this.cancelMic(); }
    }, true);
    this.sendBtn = row.createEl('button', { cls: 'mod-cta', text: '发送' });
    this.sendBtn.onclick = () => this.send();
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.send();
      }
    });
    this.registerEvent(this.app.workspace.on('file-open', () => this.updateCtx()));
    this.updateCtx();
    this.switchConv();
    this.historyEl = root.createDiv('ct-history');
    this.renderHistory();
  }

  // Switch provider and model; a change starts a new conversation.
  async pickModel(provider, model) {
    const s = this.plugin.settings;
    const changed = s.provider !== provider || (provider === 'gemini' ? this.plugin.geminiModel() : s.model) !== model;
    s.provider = provider;
    if (provider === 'gemini') s.geminiModel = model; else s.model = model;
    await this.plugin.persist();
    if (changed) this.reset(); else this.renderEngine();
  }

  modelMenu(e) {
    const s = this.plugin.settings;
    const g = s.provider === 'gemini';
    const cur = this.plugin.geminiModel();
    const menu = new Menu();
    menu.addItem((i) => i.setTitle('Claude（本机 claude 命令）').setIsLabel(true));
    for (const [k, v] of Object.entries(MODELS)) {
      menu.addItem((i) => i.setTitle(v).setChecked(!g && s.model === k).onClick(() => this.pickModel('claude', k)));
    }
    const agy = this.plugin.agyModels();
    if (Object.keys(agy).length) {
      menu.addSeparator();
      menu.addItem((i) => i.setTitle('Gemini（agy 命令，不用 key）').setIsLabel(true));
      for (const [k, v] of Object.entries(agy)) {
        menu.addItem((i) => i.setTitle(v).setChecked(g && cur === k).onClick(() => this.pickModel('gemini', k)));
      }
    }
    menu.addSeparator();
    menu.addItem((i) => i.setTitle('Gemini（API）').setIsLabel(true));
    const picks = Object.assign({}, GEMINI_PICKS);
    if (!picks[cur] && !agy[cur]) picks[cur] = cur;
    for (const [k, v] of Object.entries(picks)) {
      menu.addItem((i) => i.setTitle(v === k ? v : `${v} · ${k}`).setChecked(g && cur === k).onClick(() => this.pickModel('gemini', k)));
    }
    menu.addItem((i) => i.setTitle('更多 Gemini 模型…').setIcon('list').onClick(() => this.moreGemini()));
    menu.addItem((i) => i.setTitle('设置 Gemini API key…').setIcon('key-round').onClick(() => new KeyModal(this.app, this.plugin, () => this.renderUsage()).open()));
    menu.showAtMouseEvent(e);
  }

  // Every text model the API key can use (listing costs no tokens).
  async moreGemini() {
    const key = this.plugin.geminiKey();
    if (!key) { new Notice('没找到 Gemini API key（设置里填密钥名）'); return; }
    let names;
    try {
      const res = await obsidian.requestUrl({ url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', headers: { 'x-goog-api-key': key }, throw: false });
      if (res.status !== 200) throw new Error('HTTP ' + res.status);
      names = (res.json.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, ''))
        .filter((n) => !GEMINI_SKIP_RE.test(n));
    } catch (err) {
      new Notice('读取 Gemini 模型列表失败：' + err.message);
      return;
    }
    const view = this;
    const modal = new (class extends FuzzySuggestModal {
      getItems() { return names; }
      getItemText(n) { return GEMINI_PICKS[n] ? `${n} · ${GEMINI_PICKS[n]}` : n; }
      onChooseItem(n) { view.pickModel('gemini', n); }
    })(this.app);
    modal.setPlaceholder('选一个 Gemini 模型（只列出能做文字任务的）');
    modal.open();
  }

  // Today's use of the current model, and its daily limit when Google has told us.
  renderUsage() {
    const el = this.usageEl;
    if (!el) return;
    el.empty();
    const p = this.plugin;
    const g = p.settings.provider === 'gemini';
    const model = g ? p.geminiModel() : 'claude-' + p.settings.model;
    const today = p.usage.day === p.usageDay() ? p.usage.models : {};
    const m = today[model] || { req: 0, in: 0, out: 0 };
    const lim = (p.usage.limits || {})[model] || {};
    let text = `今天 · ${g ? model : 'Claude ' + p.settings.model}：${m.req} 次请求 · ${fmtK(m.in)} 输入 / ${fmtK(m.out)} 输出 tokens`;
    if (g && lim.perDay) text += ` · 上限 ${lim.perDay} 次/天${lim.free ? '（免费档）' : ''}，还剩约 ${Math.max(0, lim.perDay - m.req)} 次`;
    el.createSpan({ text });
    if (g) {
      const others = Object.entries(today).filter(([k]) => k !== model && !k.startsWith('claude-'));
      if (others.length) el.setAttr('title', '今天其它 Gemini 模型：' + others.map(([k, v]) => `${k} ${v.req} 次`).join('，'));
      const a = el.createEl('a', { text: '查看额度', href: 'https://aistudio.google.com/usage' });
      a.setAttr('title', '在 Google AI Studio 里看准确的用量和上限');
    } else {
      el.setAttr('title', 'Claude 用的是本机 claude 命令登录的账号，额度看 claude.ai 的设置');
    }
  }

  renderEngine() {
    this.renderUsage();
    if (!this.engineEl) return;
    this.engineEl.removeAttribute('title');
    const g = this.plugin.settings.provider === 'gemini';
    this.engineEl.setText(g ? '✦ Gemini · ' + this.plugin.geminiModel() : '✳ Claude · ' + this.plugin.settings.model);
    this.engineEl.toggleClass('is-gemini', g);
  }

  focusInput() {
    window.setTimeout(() => this.input && this.input.focus(), 50);
  }

  activeFile() {
    const f = this.app.workspace.getActiveFile();
    if (f) this.lastActive = f;
    return this.lastActive || null;
  }

  // The folder the open note belongs to: its topic folder, else the folder of
  // the nearest area index above it, else its own folder. null = whole vault.
  workspaceOf(f) {
    if (!f || !f.parent || f.parent.isRoot()) return null;
    const ci = this.app.plugins.plugins['course-index'];
    const hub = ci && ci.topicOf ? ci.topicOf(f) : null;
    if (hub && hub.parent && !hub.parent.isRoot()) return hub.parent;
    const isIndex = (x) => x instanceof TFile && x.extension === 'md' && ((this.app.metadataCache.getFileCache(x) || {}).frontmatter || {}).index === true;
    for (let d = f.parent; d && !d.isRoot(); d = d.parent) {
      if (d.children.some(isIndex)) return d;
    }
    return f.parent;
  }

  workspace() {
    return this.wholeVault ? null : this.workspaceOf(this.activeFile());
  }

  updateCtx() {
    this.switchConv();
    const f = this.activeFile();
    const ws = this.workspaceOf(f);
    this.ctx.empty();
    if (f) this.ctx.createSpan({ text: '当前笔记：' + f.basename + '　' });
    const chip = this.ctx.createSpan({ cls: 'ct-ws' + (this.wholeVault || !ws ? ' is-vault' : '') });
    chip.setText(this.wholeVault || !ws ? '范围：整个库' : '范围：' + ws.name + '/');
    chip.setAttr('aria-label', ws ? '点击切换：只在当前笔记的工作区 ↔ 整个库' : '当前笔记不在任何文件夹里');
    chip.onclick = () => {
      if (!ws) return;
      this.wholeVault = !this.wholeVault;
      this.updateCtx();
    };
  }

  // Relative paths under a folder, for the prompt (saves Claude a Glob).
  listing(folder, max = 150) {
    const out = [];
    const walk = (d) => {
      for (const c of d.children.slice().sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= max) return;
        if (c instanceof TFolder) {
          out.push(c.path + '/');
          walk(c);
        } else out.push(c.path);
      }
    };
    walk(folder);
    return out.join('\n') + (out.length >= max ? '\n…' : '');
  }

  reset() {
    if (this.plugin.child) this.plugin.child.kill();
    if (this.signal) this.signal.stopped = true; // a running Gemini request is dropped
    this.busy = false;
    if (this.sendBtn) this.sendBtn.disabled = false;
    this.renderUsage();
    this.renderEngine();
    if (this.conv) {
      delete this.plugin.convs[this.conv.path];
      this.plugin.saveConvs();
      this.conv = this.newConv(this.conv.path);
    }
    this.log.empty();
    this.focusInput();
  }

  newConv(path) { return { path, msgs: [], session: null, scope: undefined, sentNote: null, pendingNote: null }; }

  // Show the conversation of the open note (each note keeps its own).
  switchConv() {
    if (!this.log || this.busy) return; // a running answer finishes first; file-open switches later
    const f = this.activeFile();
    const path = f ? f.path : '';
    if (this.conv && this.conv.path === path) return;
    this.conv = this.plugin.convs[path] || this.newConv(path);
    this.renderConv();
  }

  renderConv() {
    this.log.empty();
    const c = this.conv;
    if (!c) return;
    for (const m of c.msgs) this.renderMsg(m);
    if (c.msgs.length) {
      const when = new Date(c.updated || Date.now()).toLocaleString().slice(0, 16);
      const sep = this.msg('ct-note ct-resumed', `— 这篇笔记之前的对话（${when}），可以接着问 —`);
      this.log.prepend(sep);
    }
    this.log.scrollTop = this.log.scrollHeight;
  }

  renderMsg(m) {
    if (m.kind === 'user') return this.msg('ct-user', m.text);
    if (m.kind === 'question') return this.msg('ct-claude', '❓ ' + m.text);
    if (m.kind === 'plan') return this.msg('ct-plan', '📋 ' + m.text);
    if (m.kind === 'status') return this.msg('ct-work', '').createDiv({ cls: 'ct-status', text: m.text });
    const el = this.msg('ct-claude ct-answer');
    MarkdownRenderer.render(this.app, m.text, el, this.conv ? this.conv.path : '', this);
    return el;
  }

  // Remember a message in a conversation (saved to disk).
  remember(conv, kind, text) {
    conv.msgs.push({ kind, text: String(text || '') });
    conv.updated = Date.now();
    this.plugin.convs[conv.path] = conv;
    this.plugin.saveConvs();
  }

  msg(cls, text) {
    const el = this.log.createDiv('ct-msg ' + cls);
    if (text) el.setText(text);
    this.log.scrollTop = this.log.scrollHeight;
    return el;
  }

  // The open note's text (and selection) for the prompt. On a follow-up only
  // when the student has switched to another note since.
  async currentNote(f, followUp, conv) {
    if (!f || f.extension !== 'md') return '';
    if (followUp && conv.sentNote === f.path) return '';
    conv.sentNote = f.path;
    const leaf = this.app.workspace.getLeavesOfType('markdown').find((l) => l.view.file === f);
    const editor = leaf && leaf.view.editor;
    let text = editor ? editor.getValue() : await this.app.vault.read(f);
    const sel = editor ? editor.getSelection().trim() : '';
    const MAX = 40000;
    if (text.length > MAX) text = text.slice(0, MAX) + '\n[… note cut here; Read the file for the rest]';
    return [
      `${followUp ? 'Now open in Obsidian' : 'The note open in Obsidian ("this note")'}: ${f.path}`,
      sel ? `Selected text in it:\n<<<\n${sel.slice(0, 8000)}\n>>>` : '',
      `Its content:\n<<<\n${text}\n>>>\n`,
    ].filter(Boolean).join('\n');
  }

  async send() {
    const text = this.input.value.trim();
    if (!text || this.busy) return;
    this.switchConv();
    const conv = this.conv || (this.conv = this.newConv((this.activeFile() || {}).path || ''));
    this.input.value = '';
    this.msg('ct-user', text);
    // A conversation belongs to one engine; with another model it starts over (the panel text stays).
    const ps = this.plugin.settings;
    const engine = ps.provider === 'gemini' ? 'gemini:' + this.plugin.geminiModel() : 'claude:' + ps.model;
    if (conv.session && conv.engine !== engine) {
      conv.session = null;
      conv.sentNote = null;
      this.msg('ct-note', '（换了模型，从这条开始是新对话，笔记会重新发送一次）');
    }
    conv.engine = engine;
    this.remember(conv, 'user', text);
    const f = this.activeFile();
    const note = conv.session && conv.pendingNote ? conv.pendingNote + '\n' : '';
    conv.pendingNote = null;
    if (!conv.session) conv.scope = this.wholeVault ? null : ((this.workspaceOf(f) || {}).path || null);
    const ws = conv.scope;
    const current = await this.currentNote(f, !!conv.session, conv);
    // No file listing up front: the open note usually answers; tools look further only when needed.
    const prompt = conv.session
      ? note + current + text
      : [
        `Task: ${text}`,
        current,
        ws ? `Workspace: "${ws}/" (the folder this note belongs to). Use the open note first; it is usually enough, so don't search when it already answers. Only if it doesn't, look in the workspace (Glob/Grep or list it), and only then the rest of the vault. Keep changes inside the workspace unless the task clearly needs otherwise (e.g. it names another place, or a parent index must list a moved note), and say so in "notes".`
          : 'Scope: the whole vault, but use the open note first and search only when it does not answer.',
        `Today: ${new Date().toISOString().slice(0, 10)}`,
      ].filter(Boolean).join('\n');
    this.busy = true;
    this.sendBtn.disabled = true;
    const signal = this.signal = { stopped: false };
    const work = this.msg('ct-work');
    const who = this.plugin.engine;
    const status = work.createDiv({ cls: 'ct-status', text: who + ' 在读这篇笔记…' });
    const steps = work.createDiv('ct-steps');
    let n = 0;
    try {
      const r = await this.plugin.ask(prompt, Array.isArray(conv.session) ? conv.session.slice() : conv.session, (line) => {
        n++;
        steps.createDiv({ text: line });
        status.setText(`${who} 在查笔记库…（${n} 步）`);
        this.log.scrollTop = this.log.scrollHeight;
      }, signal);
      if (signal.stopped) return; // the conversation was reset meanwhile
      conv.session = r.session;
      // The note is sent once per conversation; later turns reread it from the cache (cheap).
      const u = r.usage, k = (x) => ((x || 0) / 1000).toFixed(1) + 'k';
      const fresh = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached = u.cache_read_input_tokens || 0;
      const line = `${r.model || who} · ${n ? `查了 ${n} 步` : '只用了这篇笔记'} · 新输入 ${k(fresh)}` + (cached ? ` + 缓存 ${k(cached)}（折扣价）` : '') + ' tokens';
      status.setText(line);
      status.setAttr('title', '每篇笔记有自己的对话；笔记在对话里只发送一次，之后每轮的“缓存”是重读已发过的内容，按折扣价计费（Claude 约 1/10，Gemini 约 1/4）。清空对话或换模型才会重新发送笔记。');
      steps.addClass('is-collapsed');
      status.onclick = () => steps.toggleClass('is-collapsed', !steps.hasClass('is-collapsed'));
      this.remember(conv, 'status', line);
      let plan;
      try {
        plan = lastJSON(r.text);
      } catch (e) {
        this.remember(conv, 'answer', r.text || e.message);
        const el = this.msg('ct-claude ct-answer');
        await MarkdownRenderer.render(this.app, r.text || e.message, el, conv.path, this);
        return;
      }
      if (plan.question) {
        this.remember(conv, 'question', plan.question);
        this.msg('ct-claude', '❓ ' + plan.question);
      } else if (plan.answer && !(plan.ops || []).length) {
        this.remember(conv, 'answer', String(plan.answer));
        const el = this.msg('ct-claude ct-answer');
        await MarkdownRenderer.render(this.app, String(plan.answer), el, conv.path, this);
      } else {
        this.remember(conv, 'plan', `${plan.summary || '计划'}（${(plan.ops || []).length} 步）`);
        this.renderPlan(plan, text);
      }
    } catch (e) {
      if (signal.stopped) return;
      const hub = this.app.plugins.plugins['ai-hub'];
      if (hub) hub.api.record({ plugin: 'claude-task', model: ps.provider === 'gemini' ? this.plugin.geminiModel() : 'claude-' + ps.model, ok: false, error: e.message });
      status.setText('出错了：' + e.message);
      work.addClass('is-error');
    } finally {
      if (this.signal === signal) {
        this.busy = false;
        this.sendBtn.disabled = false;
        this.switchConv(); // the student may have opened another note meanwhile
      }
    }
  }

  async renderPlan(plan, instruction) {
    const ops = Array.isArray(plan.ops) ? plan.ops : [];
    const card = this.msg('ct-plan');
    card.createDiv({ cls: 'ct-summary', text: plan.summary || '计划' });
    if (!ops.length) {
      card.createDiv({ cls: 'ct-note', text: plan.notes || '没有需要改动的地方。' });
      return;
    }
    const problems = checkPlan(ops, this.plugin.vaultPaths());
    const list = card.createDiv('ct-ops');
    const rows = [];
    const icon = { move: 'folder-input', mkdir: 'folder-plus', create: 'file-plus', write: 'file-pen', replace: 'replace', frontmatter: 'list', trash: 'trash-2' };
    const label = { move: '移动', mkdir: '新建文件夹', create: '新建', write: '改写', replace: '修改', frontmatter: '属性', trash: '删到回收站' };
    for (const [i, o] of ops.entries()) {
      const row = list.createDiv('ct-op');
      rows.push(row);
      const top = row.createDiv('ct-op-top');
      setIcon(top.createSpan('ct-op-icon'), icon[o.op] || 'circle');
      top.createSpan({ cls: 'ct-op-kind', text: label[o.op] || o.op });
      top.createSpan({ cls: 'ct-op-path', text: o.op === 'move' ? `${o.from} → ${o.to}` : o.path || '' });
      if (o.why) row.createDiv({ cls: 'ct-op-why', text: o.why });
      if (o.op === 'frontmatter') row.createDiv({ cls: 'ct-op-why', text: [o.set ? JSON.stringify(o.set) : '', (o.remove || []).length ? '删掉 ' + o.remove.join(', ') : ''].filter(Boolean).join('；') });
      if (o.op === 'write' || o.op === 'create' || o.op === 'replace') {
        const det = row.createEl('details');
        const sum = det.createEl('summary', { text: '查看内容' });
        const f = o.op !== 'create' && this.app.vault.getAbstractFileByPath(normalizePath(o.path));
        if (o.op === 'write' && f instanceof TFile) {
          this.app.vault.read(f).then((before) => {
            const d = lineDelta(before, o.content);
            sum.setText(`查看内容（+${d.add} 行 / −${d.del} 行，${before.length} → ${o.content.length} 字）`);
            if (o.content.length < before.length * 0.7) row.createDiv({ cls: 'ct-warn', text: '⚠️ 新内容比原来短很多，确认没有丢掉你写的东西' });
          });
        }
        const pre = det.createEl('pre');
        pre.setText(o.op === 'replace' ? `− ${o.find}\n+ ${o.with}` : o.content);
      }
      for (const p of problems[i]) row.createDiv({ cls: 'ct-warn', text: '✗ ' + p });
      const ws = this.conv && this.conv.scope;
      const outside = ws && [o.path, o.from, o.to].filter(Boolean).some((x) => !normalizePathLike(x).startsWith(ws + '/') && normalizePathLike(x) !== ws);
      if (outside) row.createDiv({ cls: 'ct-out', text: '↗ 在工作区之外' });
    }
    if (plan.notes) card.createDiv({ cls: 'ct-note', text: plan.notes });
    const bad = problems.some((p) => p.length);
    const btns = card.createDiv('ct-btns');
    const go = btns.createEl('button', { cls: 'mod-cta', text: bad ? '计划有问题，不能执行' : `执行（${ops.length} 步）` });
    go.disabled = bad;
    const no = btns.createEl('button', { text: '不要' });
    no.onclick = () => {
      btns.empty();
      btns.createSpan({ cls: 'ct-note', text: '已放弃。可以在下面说怎么改，Claude 会重新给计划。' });
    };
    go.onclick = async () => {
      btns.empty();
      const status = btns.createSpan({ cls: 'ct-note', text: '执行中…' });
      const res = await this.plugin.execute(ops, (i, state, err) => {
        rows[i].removeClass('is-running', 'is-done', 'is-failed');
        rows[i].addClass('is-' + state);
        if (err) rows[i].createDiv({ cls: 'ct-warn', text: '✗ ' + err });
      });
      await this.plugin.record({ instruction, summary: plan.summary, time: Date.now(), undo: res.undo });
      // Draw the figures of plot blocks the plan wrote into notes.
      const cr = this.app.plugins.plugins['code-runner'];
      if (cr && cr.runPlots) {
        const done = ops.slice(0, res.error ? res.failedAt : ops.length).filter((o) => ['create', 'write', 'replace'].includes(o.op) && /\.md$/i.test(o.path || ''));
        for (const p of [...new Set(done.map((o) => normalizePath(normalizePathLike(o.path))))]) {
          const f = this.app.vault.getAbstractFileByPath(p);
          if (f instanceof TFile) await cr.runPlots(f).catch((e) => console.warn('plots', e));
        }
      }
      if (res.error) status.setText(`第 ${res.failedAt + 1} 步失败，后面的没有执行。已执行的部分可以撤销。`);
      else status.setText('完成 ✓');
      const u = btns.createEl('button', { text: '撤销这个任务' });
      u.onclick = async () => {
        u.remove();
        await this.plugin.undo();
      };
      // Tell the follow-up conversation what happened.
      const conv = this.conv;
      if (conv) conv.pendingNote = res.error ? `(Steps 1–${res.failedAt} of the plan were carried out; step ${res.failedAt + 1} failed: ${res.error}.)` : '(The plan was carried out.)';
      this.renderHistory();
    };
  }

  renderHistory() {
    if (!this.historyEl) return;
    this.historyEl.empty();
    const h = this.plugin.history;
    if (!h.length) return;
    // Folded by default to keep the window clean: one line with the count and the undo button.
    const open = !!this.plugin.settings.showHistory;
    const head = this.historyEl.createDiv({ cls: 'ct-h-title ct-h-toggle' + (open ? ' is-open' : '') });
    setIcon(head.createSpan({ cls: 'ct-h-arrow' }), 'chevron-right');
    head.createSpan({ cls: 'ct-h-label', text: `最近执行（${h.length}）` });
    const undo = head.createEl('button', { text: '撤销上一个', attr: { 'aria-label': h[0].summary || h[0].instruction || '' } });
    undo.onclick = (e) => { e.stopPropagation(); this.plugin.undo(); };
    head.onclick = () => { this.plugin.settings.showHistory = !open; this.plugin.persist(); for (const v of this.plugin.views()) v.renderHistory(); };
    if (!open) return;
    for (const t of h) {
      const row = this.historyEl.createDiv('ct-h-row');
      row.createSpan({ text: new Date(t.time).toLocaleString().slice(0, 16) + ' · ' + (t.summary || t.instruction) });
    }
  }

  // Mic button: press to record, press again to stop; the words go in at the cursor.
  // Esc while recording throws the recording away.
  setMic(state, tip) {
    const b = this.micBtn;
    if (!b) return;
    b.toggleClass('is-rec', state === 'rec');
    b.toggleClass('is-busy', state === 'busy');
    b.disabled = state === 'busy';
    setIcon(b, state === 'rec' ? 'square' : state === 'busy' ? 'loader' : 'mic');
    b.setAttr('aria-label', tip || (state === 'rec' ? '录音中… 再按一次停止并识别（Esc 放弃）' : state === 'busy' ? '识别中…' : '语音输入（本地 Whisper，中英都行）'));
  }

  async toggleMic() {
    if (this.rec) return this.rec.stop();
    if (this.micBtn.disabled) return;
    try { this.plugin.sttWorker(); } catch (e) { return new Notice('语音输入用不了：' + e.message, 8000); } // start loading now
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) {
      return new Notice('拿不到麦克风（' + e.message + '）。到 系统设置 → 隐私与安全性 → 麦克风 里允许 Obsidian。', 10000);
    }
    const chunks = [];
    const rec = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' });
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      this.rec = null;
      if (rec.cancelled || !chunks.length) return this.setMic('idle');
      const w = this.plugin.stt;
      this.setMic('busy', w && !w.isReady ? '第一次要加载模型（最多 40 秒）…' : '识别中…');
      try {
        const bytes = Buffer.from(await new Blob(chunks).arrayBuffer());
        const text = await this.plugin.transcribe(bytes);
        if (text) this.insertText(text); else new Notice('没听到说话');
      } catch (e) {
        new Notice('语音识别失败：' + e.message, 10000);
      }
      this.setMic('idle');
    };
    rec.start();
    this.rec = rec;
    this.setMic('rec');
  }

  cancelMic() {
    if (!this.rec) return;
    this.rec.cancelled = true;
    this.rec.stop();
  }

  insertText(text) {
    const t = this.input, a = t.selectionStart ?? t.value.length, b = t.selectionEnd ?? a;
    const before = t.value.slice(0, a);
    const gap = before && /[\w.,!?;:]$/.test(before) && /^[\w"'(]/.test(text) ? ' ' : '';
    t.setRangeText(gap + text, a, b, 'end');
    t.focus();
    t.dispatchEvent(new Event('input'));
  }

  async onClose() {
    this.cancelMic();
    this.contentEl.empty();
  }
}

// Paste a new Gemini API key: checked with Google, then saved in Obsidian's
// secret storage (never in data.json, never shown again).
class KeyModal extends Modal {
  constructor(app, plugin, onDone) {
    super(app);
    this.plugin = plugin;
    this.onDone = onDone;
  }

  onOpen() {
    const { contentEl } = this;
    const p = this.plugin;
    this.setTitle('Gemini API key');
    contentEl.addClass('ct-key');
    const store = this.app.secretStorage;
    if (!store) { contentEl.createEl('p', { text: '这个版本的 Obsidian 没有「密钥」存储，没法保存 key。' }); return; }
    const gs = this.app.plugins.plugins['gemini-scribe'];
    const scribeName = gs && gs.settings && gs.settings.apiKeySecretName;
    const OWN = 'claude-task-gemini';
    let name = p.geminiSecretName() || OWN;
    contentEl.createEl('p', { cls: 'ct-key-desc', text: p.geminiKey() ? '现在已经有一个 key。粘贴新的 key 会替换它。' : '还没有 key。粘贴从 Google AI Studio 拿到的 API key。' });
    const where = new Setting(contentEl).setName('存在哪里');
    const hint = contentEl.createDiv({ cls: 'ct-key-hint' });
    const showHint = () => hint.setText(name === scribeName ? `「${name}」也是 Gemini Scribe 用的，换了以后两个插件一起用新 key。` : `只给 Claude 任务用（Gemini Scribe 不受影响）。`);
    where.addDropdown((d) => {
      const names = new Set([name, ...(scribeName ? [scribeName] : []), OWN]);
      for (const n of names) d.addOption(n, n === scribeName ? `${n}（和 Gemini Scribe 共用）` : n === OWN ? `${n}（只给这个插件）` : n);
      d.setValue(name).onChange((v) => { name = v; showHint(); });
    });
    showHint();
    const row = contentEl.createDiv('ct-key-row');
    const input = row.createEl('input', { attr: { type: 'password', placeholder: '粘贴 API key（AIza…）', autocomplete: 'off', spellcheck: 'false' } });
    const eye = row.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': '显示 / 隐藏' } });
    setIcon(eye, 'eye');
    eye.onclick = () => { input.type = input.type === 'password' ? 'text' : 'password'; setIcon(eye, input.type === 'password' ? 'eye' : 'eye-off'); };
    const status = contentEl.createDiv({ cls: 'ct-key-status' });
    const buttons = contentEl.createDiv('ct-key-buttons');
    const link = buttons.createEl('a', { text: '去 AI Studio 拿 key', href: 'https://aistudio.google.com/apikey' });
    link.addClass('ct-key-link');
    const save = buttons.createEl('button', { text: '验证并保存', cls: 'mod-cta' });
    let force = false;
    const go = async () => {
      const key = input.value.trim();
      if (!key) { status.setText('先粘贴 key'); return; }
      save.disabled = true;
      status.setText('正在向 Google 验证…');
      const bad = force ? '' : await p.checkGeminiKey(key);
      save.disabled = false;
      if (bad) {
        status.setText('✗ ' + bad + '。确定没问题的话再点一次「仍然保存」。');
        save.setText('仍然保存');
        force = true;
        return;
      }
      try {
        store.setSecret(name, key);
      } catch (e) {
        status.setText('✗ 保存失败：' + e.message);
        return;
      }
      p.settings.geminiSecret = name;
      await p.persist();
      input.value = '';
      new Notice('✓ Gemini API key 已保存' + (force ? '（没通过验证）' : '，Google 验证通过'));
      this.close();
      if (this.onDone) this.onDone();
    };
    save.onclick = go;
    input.addEventListener('input', () => { force = false; save.setText('验证并保存'); status.setText(''); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(); } });
    window.setTimeout(() => input.focus(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class TaskSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    new Setting(containerEl).setName('用哪个 AI').setDesc('面板顶部的标签也能切换')
      .addDropdown((d) => d.addOption('claude', 'Claude（本机 claude 命令）').addOption('gemini', 'Gemini（API）').setValue(s.provider)
        .onChange(async (v) => { s.provider = v; await this.plugin.persist(); }));
    new Setting(containerEl).setName('Gemini 模型').setDesc('留空用 Gemini Scribe 的聊天模型（现在是 ' + this.plugin.geminiModel() + '）')
      .addText((t) => t.setPlaceholder('gemini-flash-latest').setValue(s.geminiModel).onChange(async (v) => { s.geminiModel = v.trim(); await this.plugin.persist(); }));
    new Setting(containerEl).setName('Gemini API key').setDesc((this.plugin.geminiKey() ? '✓ 已有 key' : '✗ 还没有 key') + '，存在 Obsidian「密钥」的「' + (this.plugin.geminiSecretName() || '—') + '」里。点按钮填入或更换。')
      .addButton((b) => b.setButtonText(this.plugin.geminiKey() ? '更换 key…' : '填入 key…').setCta().onClick(() => new KeyModal(this.app, this.plugin, () => this.display()).open()));
    new Setting(containerEl).setName('Gemini API key 的密钥名').setDesc('Obsidian「密钥」里保存的名字；留空用 Gemini Scribe 的。')
      .addText((t) => t.setValue(s.geminiSecret).onChange(async (v) => { s.geminiSecret = v.trim(); await this.plugin.persist(); }));
    new Setting(containerEl).setName('Claude 模型').setDesc('Claude 会先读相关的笔记再给计划；一般任务用 Sonnet 约 10–40k 输入 tokens。')
      .addDropdown((d) => {
        for (const [k, v] of Object.entries(MODELS)) d.addOption(k, v);
        d.setValue(s.model).onChange(async (v) => { s.model = v; await this.plugin.persist(); });
      });
    new Setting(containerEl).setName('claude 命令路径').setDesc('留空自动找 ~/.local/bin/claude')
      .addText((t) => t.setValue(s.claudePath).onChange(async (v) => { s.claudePath = v.trim(); await this.plugin.persist(); }));
  }
}

module.exports = ClaudeTaskPlugin;
Object.assign(module.exports, { lastJSON, checkPlan, lineDelta, normalizePathLike, SYSTEM_PROMPT, GEMINI_PROMPT, promptWithRegulation });
