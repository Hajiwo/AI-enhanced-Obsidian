// Claude 对话镜像: a read-only side pane that follows a Claude Code session transcript
// (~/.claude/projects/<vault>/<session>.jsonl) and shows the conversation as it is written.
// No AI calls. Only the tail of a transcript is read on open; after that, only appended bytes.

const { Plugin, ItemView, WorkspaceLeaf, MarkdownRenderer, Component, Notice, setIcon, debounce } = require('obsidian');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

// Types a message into the conversation open in the Claude app: paste + Return, then back to Obsidian.
// Needs Accessibility permission for Obsidian (System Events keystrokes). No tokens beyond the message itself.
function sendToClaude(text) {
  const { clipboard } = require('electron');
  const old = clipboard.readText();
  clipboard.writeText(text);
  // Paste the moment Claude is in front (no fixed wait), then switch straight back.
  const script = [
    'tell application "Claude" to activate',
    'tell application "System Events"',
    '  repeat 40 times',
    '    if frontmost of process "Claude" then exit repeat',
    '    delay 0.025',
    '  end repeat',
    '  delay 0.08',
    '  keystroke "v" using command down',
    '  delay 0.12',
    '  key code 36',
    'end tell',
    'delay 0.05',
    'tell application id "md.obsidian" to activate',
  ].join('\n');
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', script], { timeout: 15000 }, (err, out, errOut) => {
      window.setTimeout(() => clipboard.writeText(old), 800);
      if (err) reject(new Error(String(errOut || err.message).trim())); else resolve();
    });
  });
}

const VIEW = 'claude-mirror';
const DIR = path.join(os.homedir(), '.claude', 'projects', '-Users-dong-Documents-obsidian-vault-main');
const TAIL = 1.5 * 1024 * 1024; // bytes read when a transcript is opened
const KEEP = 120;               // rendered items kept in the pane

const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const TAGS = /<\/?(command-name|command-message|command-args|local-command-stdout|local-command-caveat|bash-input|bash-stdout|bash-stderr)>/g;

function readRange(file, start, end) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, end - start));
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

// Only conversations from the Claude app: `claude -p` runs (Claude 任务 panel, scripts) are "sdk-cli".
const kindCache = new Map();
function isDesktop(file, size) {
  if (kindCache.has(file)) return kindCache.get(file);
  let ok = false;
  try {
    const m = /"entrypoint":"([^"]+)"/.exec(readRange(file, 0, Math.min(size, 64 * 1024)));
    if (!m && size < 64 * 1024) return false; // too new to tell: decide later
    ok = !!m && m[1] !== 'sdk-cli';
  } catch (e) { /* unreadable */ }
  kindCache.set(file, ok);
  return ok;
}

// Sessions newest first: { file, id, mtime, size }.
function sessions() {
  let names = [];
  try { names = fs.readdirSync(DIR).filter((n) => n.endsWith('.jsonl')); } catch (e) { return []; }
  return names.map((n) => {
    const file = path.join(DIR, n);
    try { const s = fs.statSync(file); return { file, id: n.slice(0, -6), mtime: s.mtimeMs, size: s.size }; } catch (e) { return null; }
  }).filter((x) => x && isDesktop(x.file, x.size)).sort((a, b) => b.mtime - a.mtime);
}

// A label for a session: its latest custom title, else its first user message.
const labelCache = new Map();
function labelOf(s) {
  const hit = labelCache.get(s.file);
  if (hit && hit.size === s.size) return hit.label;
  let label = '';
  try {
    const tail = readRange(s.file, Math.max(0, s.size - 256 * 1024), s.size);
    const m = [...tail.matchAll(/"customTitle":"((?:[^"\\]|\\.)*)"/g)].pop();
    if (m) label = JSON.parse(`"${m[1]}"`);
    if (!label) {
      for (const line of readRange(s.file, 0, Math.min(s.size, 256 * 1024)).split('\n')) {
        const t = line && userText(safeJson(line));
        if (t) { label = t; break; }
      }
    }
  } catch (e) { /* unreadable */ }
  label = (label || s.id.slice(0, 8)).replace(/\s+/g, ' ').trim().slice(0, 60);
  labelCache.set(s.file, { size: s.size, label });
  return label;
}

function safeJson(line) { try { return JSON.parse(line); } catch (e) { return null; } }

function clean(t) { return String(t || '').replace(REMINDER, '').replace(TAGS, '').trim(); }

// The user's own words in a transcript line, or ''.
function userText(d) {
  if (!d || d.type !== 'user' || d.isMeta || d.isSidechain || d.isCompactSummary || d.isVisibleInTranscriptOnly) return '';
  const c = d.message && d.message.content;
  if (typeof c === 'string') return clean(c);
  if (Array.isArray(c)) return clean(c.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
  return '';
}

// Items to show for one transcript line: { kind: 'user'|'text'|'tool', text }.
function itemsOf(d) {
  if (!d || d.isSidechain) return [];
  if (d.type === 'user') {
    const t = userText(d);
    if (t) return [{ kind: 'user', text: t, time: d.timestamp }];
    const c = d.message && d.message.content;
    if (Array.isArray(c) && c.some((b) => b.type === 'image')) return [{ kind: 'user', text: '🖼 (image)', time: d.timestamp }];
    return [];
  }
  if (d.type !== 'assistant') return [];
  const c = (d.message && d.message.content) || [];
  const out = [];
  for (const b of Array.isArray(c) ? c : []) {
    if (b.type === 'text' && clean(b.text)) out.push({ kind: 'text', text: clean(b.text), time: d.timestamp });
    else if (b.type === 'tool_use') out.push({ kind: 'tool', text: toolName(b), time: d.timestamp });
  }
  return out;
}

function toolName(b) {
  const n = String(b.name || 'tool').replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  const i = b.input || {};
  return i.description ? `${n}: ${String(i.description).slice(0, 60)}` : n;
}

class MirrorView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.file = null;
    this.offset = 0;
    this.rest = '';
    // Build without waiting for onOpen, which Obsidian does not always call for this tab.
    window.setTimeout(() => this.ensure(), 50);
  }
  getViewType() { return VIEW; }
  getDisplayText() { return 'Claude 对话'; }
  getIcon() { return 'messages-square'; }

  async onOpen() { this.ensure(); }

  // Obsidian sometimes shows the pane without calling onOpen (a restored or deferred sidebar tab):
  // build on first open, show or resize, once.
  onResize() { this.ensure(); }

  ensure() {
    if (this.list && this.list.isConnected) return;
    const root = this.contentEl;
    root.empty();
    root.addClass('cmir');
    const bar = root.createDiv({ cls: 'cmir-bar' });
    const title = bar.createDiv({ cls: 'cmir-title' });
    this.dot = title.createSpan({ cls: 'cmir-dot', attr: { 'aria-label': '实时同步' } });
    title.createSpan({ cls: 'cmir-name', text: 'Claude' });
    this.state = title.createSpan({ cls: 'cmir-state' });
    // Floating window only: the title row is the drag handle, × hides it.
    this.titleRow = title;
    const close = title.createDiv({ cls: 'clickable-icon cmir-close', attr: { 'aria-label': '收起（⌥⌘M）' } });
    setIcon(close, 'x');
    close.addEventListener('click', () => this.plugin.hideFloat());
    const pick = bar.createDiv({ cls: 'cmir-pickwrap' });
    // Conversation switcher: a pill that opens a grouped, searchable list.
    this.sessBtn = pick.createDiv({ cls: 'cmir-sess', attr: { 'aria-label': '切换对话' } });
    this.sessName = this.sessBtn.createSpan({ cls: 'cmir-sess-name' });
    setIcon(this.sessBtn.createSpan({ cls: 'cmir-sess-chev' }), 'chevron-down');
    this.sessBtn.addEventListener('click', (e) => { e.stopPropagation(); this.toggleMenu(); });
    this.menu = root.createDiv({ cls: 'cmir-menu' });
    this.menu.hidden = true;
    this.menu.addEventListener('mousedown', (e) => e.stopPropagation());
    this.registerDomEvent(document, 'mousedown', () => this.toggleMenu(false));
    // Text size: A− / A+, ⌘= ⌘− ⌘0 while the pane has focus, ⌘ + wheel / pinch over the messages.
    const zoom = bar.createDiv({ cls: 'cmir-zoom' });
    const minus = zoom.createDiv({ cls: 'clickable-icon', text: 'A−', attr: { 'aria-label': '缩小文字（⌘−）' } });
    this.zoomLabel = zoom.createDiv({ cls: 'cmir-zoom-val', attr: { 'aria-label': '恢复 100%（⌘0）' } });
    const plus = zoom.createDiv({ cls: 'clickable-icon', text: 'A+', attr: { 'aria-label': '放大文字（⌘=）' } });
    minus.addEventListener('click', () => this.zoomBy(-0.1));
    plus.addEventListener('click', () => this.zoomBy(0.1));
    this.zoomLabel.addEventListener('click', () => this.zoomBy(0));
    root.addEventListener('keydown', (e) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const d = e.key === '=' || e.key === '+' ? 0.1 : e.key === '-' ? -0.1 : e.key === '0' ? 0 : null;
      if (d === null) return;
      e.preventDefault();
      e.stopPropagation();
      this.zoomBy(d);
    });
    bar.appendChild(close); // × sits at the end of the one-row header
    const wrap = root.createDiv({ cls: 'cmir-wrap' });
    this.list = wrap.createDiv({ cls: 'cmir-list' });
    this.list.addEventListener('wheel', (e) => {
      if (!(e.metaKey || e.ctrlKey)) return; // pinch on a trackpad arrives as ctrl + wheel
      e.preventDefault();
      this.wheelAcc = (this.wheelAcc || 0) + e.deltaY;
      if (Math.abs(this.wheelAcc) < 40) return;
      this.zoomBy(this.wheelAcc < 0 ? 0.1 : -0.1);
      this.wheelAcc = 0;
    }, { passive: false });
    this.jump = wrap.createDiv({ cls: 'cmir-jump', attr: { 'aria-label': '到最新' } });
    setIcon(this.jump, 'arrow-down');
    this.jump.addEventListener('click', () => this.toBottom());
    this.list.addEventListener('scroll', () => this.jump.toggleClass('is-shown', !this.atBottom()), { passive: true });
    const box = root.createDiv({ cls: 'cmir-send' });
    const field = box.createDiv({ cls: 'cmir-field' });
    this.input = field.createEl('textarea', { attr: { rows: '1', placeholder: '回复 Claude…  Enter 发送 · ⇧Enter 换行', title: '发到 Claude 里正打开的对话' } });
    const go = field.createDiv({ cls: 'cmir-go', attr: { 'aria-label': '发送（Enter）' } });
    setIcon(go, 'arrow-up');
    go.addEventListener('click', () => this.send());
    const grow = () => { this.input.style.height = 'auto'; this.input.style.height = `${Math.min(this.input.scrollHeight, 160)}px`; go.toggleClass('is-ready', !!this.input.value.trim()); };
    this.input.addEventListener('input', grow);
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.send(); }
    });
    this.grow = grow;
    this.applyZoom();
    this.comp = new Component();
    this.comp.load();
    this.fillPicker();
    this.tick(true);
    this.registerInterval(window.setInterval(() => this.tick(false), 1000));
    try {
      const w = fs.watch(DIR, debounce(() => this.tick(false), 150, true));
      this.register(() => w.close());
    } catch (e) { /* polling only */ }
  }

  async onClose() { if (this.comp) this.comp.unload(); }

  // Label of the conversation shown now, on the switcher pill.
  fillPicker() {
    if (!this.sessName) return;
    const pinned = this.plugin.settings.pinned || '';
    const cur = this.file && sessions().find((x) => x.file === this.file);
    const name = cur ? labelOf(cur) : '…';
    this.sessName.setText(pinned ? name : `最新 · ${name}`);
    this.sessBtn.toggleClass('is-pinned', !!pinned);
  }

  toggleMenu(show) {
    if (!this.menu) return;
    show = show === undefined ? this.menu.hidden : show;
    if (!show) { this.menu.hidden = true; this.sessBtn.removeClass('is-open'); return; }
    this.menu.hidden = false;
    this.sessBtn.addClass('is-open');
    this.renderMenu('');
  }

  renderMenu(query) {
    const m = this.menu;
    m.empty();
    const search = m.createEl('input', { cls: 'cmir-menu-search', attr: { type: 'text', placeholder: '搜索对话…' } });
    search.value = query;
    search.addEventListener('input', () => this.renderMenu(search.value));
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); this.toggleMenu(false); }
      if (e.key === 'Enter') { const first = m.querySelector('.cmir-menu-item:not(.is-follow)') || m.querySelector('.cmir-menu-item'); if (first) first.click(); }
    });
    const body = m.createDiv({ cls: 'cmir-menu-body' });
    const pinned = this.plugin.settings.pinned || '';
    const pick = async (id) => {
      this.plugin.settings.pinned = id;
      await this.plugin.persist();
      this.toggleMenu(false);
      this.tick(true);
    };
    const q = query.trim().toLowerCase();
    if (!q) {
      const f = body.createDiv({ cls: 'cmir-menu-item is-follow' + (pinned ? '' : ' is-current') });
      setIcon(f.createSpan({ cls: 'cmir-menu-icon' }), 'radio');
      const t = f.createDiv({ cls: 'cmir-menu-text' });
      t.createDiv({ cls: 'cmir-menu-title', text: '跟随最新会话' });
      t.createDiv({ cls: 'cmir-menu-sub', text: '自动切到最近有新消息的对话' });
      if (!pinned) setIcon(f.createSpan({ cls: 'cmir-menu-check' }), 'check');
      f.addEventListener('click', () => pick(''));
    }
    const now = new Date();
    const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const groupOf = (t) => (t >= day0 ? '今天' : t >= day0 - 864e5 ? '昨天' : t >= day0 - 6 * 864e5 ? '本周' : '更早');
    let group = '';
    let shown = 0;
    for (const x of sessions().slice(0, 60)) {
      const label = labelOf(x);
      if (q && !label.toLowerCase().includes(q)) continue;
      const g = groupOf(x.mtime);
      if (g !== group) { group = g; body.createDiv({ cls: 'cmir-menu-group', text: g }); }
      const it = body.createDiv({ cls: 'cmir-menu-item' + (pinned === x.id ? ' is-current' : '') });
      const live = Date.now() - x.mtime < 120000;
      it.createSpan({ cls: 'cmir-menu-live' + (live ? ' is-live' : '') });
      const t = it.createDiv({ cls: 'cmir-menu-text' });
      t.createDiv({ cls: 'cmir-menu-title', text: label });
      const d = new Date(x.mtime);
      t.createDiv({ cls: 'cmir-menu-sub', text: (live ? '正在进行 · ' : '') + d.toLocaleString([], g === '今天' || g === '昨天' ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) });
      if (pinned === x.id) setIcon(it.createSpan({ cls: 'cmir-menu-check' }), 'check');
      it.addEventListener('click', () => pick(x.id));
      shown++;
    }
    if (!shown && q) body.createDiv({ cls: 'cmir-menu-empty', text: '没有匹配的对话' });
    window.setTimeout(() => search.focus(), 0);
  }

  target() {
    const pinned = this.plugin.settings.pinned;
    if (pinned) {
      const file = path.join(DIR, `${pinned}.jsonl`);
      try { return { file, size: fs.statSync(file).size }; } catch (e) { /* gone: follow latest */ }
    }
    const s = sessions()[0];
    return s ? { file: s.file, size: s.size } : null;
  }

  tick(force) {
    if (this.busy) return;
    this.busy = true;
    try {
      const t = this.target();
      if (!t) { this.list.setText('没有找到 Claude 会话记录：' + DIR); return; }
      if (force || t.file !== this.file || t.size < this.offset) return this.load(t);
      if (t.size > this.offset) { this.append(readRange(t.file, this.offset, t.size), t.size); this.lastGrow = Date.now(); }
      this.setLive();
    } catch (e) {
      console.error('claude-mirror', e);
    } finally { this.busy = false; }
  }

  // Opens a transcript: the last TAIL bytes only.
  load(t) {
    this.file = t.file;
    this.rest = '';
    this.list.empty();
    this.comp.unload();
    this.comp = new Component();
    this.comp.load();
    this.lastTool = null;
    this.lastDay = null;
    const start = Math.max(0, t.size - TAIL);
    let text = readRange(t.file, start, t.size);
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    this.offset = t.size;
    this.append(text, t.size, true);
    if (!this.list.childElementCount) this.list.createDiv({ cls: 'cmir-empty', text: '这个会话还没有对话内容。' });
    this.fillPicker();
    this.toBottom();
  }

  append(chunk, size, initial) {
    this.offset = size;
    const lines = (this.rest + chunk).split('\n');
    this.rest = lines.pop();
    const items = [];
    for (const line of lines) if (line) items.push(...itemsOf(safeJson(line)));
    if (!items.length) return;
    const atBottom = initial || this.atBottom();
    const empty = this.list.querySelector('.cmir-empty');
    if (empty) empty.remove();
    for (const it of initial ? items.slice(-KEEP) : items) this.render(it);
    while (this.list.childElementCount > KEEP) this.list.firstElementChild.remove();
    if (atBottom) this.toBottom();
  }

  render(it) {
    this.daySep(it.time);
    if (it.kind === 'tool') {
      // Consecutive tool calls share one chip; click it to list the steps.
      let chip = this.lastTool && this.lastTool === this.list.lastElementChild ? this.lastTool : null;
      if (!chip) {
        chip = this.list.createDiv({ cls: 'cmir-tool' });
        const head = chip.createDiv({ cls: 'cmir-tool-head' });
        setIcon(head.createSpan({ cls: 'cmir-tool-icon' }), 'wrench');
        chip.label = head.createSpan({ cls: 'cmir-tool-text' });
        setIcon(head.createSpan({ cls: 'cmir-tool-chev' }), 'chevron-right');
        chip.steps = [];
        head.addEventListener('click', () => {
          const open = !chip.hasClass('is-open');
          chip.toggleClass('is-open', open);
          if (open) this.fillSteps(chip);
        });
        this.lastTool = chip;
      }
      chip.steps.push(it.text);
      const n = chip.steps.length;
      chip.label.setText(n > 1 ? `${n} 个步骤 · ${it.text}` : it.text);
      if (chip.hasClass('is-open')) this.fillSteps(chip);
      return;
    }
    const el = this.list.createDiv({ cls: `cmir-msg cmir-${it.kind}` });
    // A reply right after another reply continues the same turn: no repeated label.
    const prev = el.previousElementSibling;
    const cont = it.kind === 'text' && prev && (prev.hasClass('cmir-text') || prev.hasClass('cmir-tool'));
    if (it.kind === 'text' && !cont) {
      const who = el.createDiv({ cls: 'cmir-who' });
      setIcon(who.createSpan({ cls: 'cmir-avatar' }), 'sparkles');
      who.createSpan({ text: 'Claude' });
      if (it.time) who.createSpan({ cls: 'cmir-time', text: this.timeText(it.time) });
    }
    const body = el.createDiv({ cls: 'cmir-body markdown-rendered' });
    MarkdownRenderer.render(this.app, it.text, body, '', this.comp);
    if (it.kind === 'text') {
      const copy = el.createDiv({ cls: 'clickable-icon cmir-copy', attr: { 'aria-label': '复制' } });
      setIcon(copy, 'copy');
      copy.addEventListener('click', async () => {
        await navigator.clipboard.writeText(it.text);
        setIcon(copy, 'check');
        window.setTimeout(() => setIcon(copy, 'copy'), 1200);
      });
    }
    if (it.kind === 'user') {
      // Long pasted messages fold to a preview.
      if (it.text.length > 600 || it.text.split('\n').length > 10) {
        el.addClass('is-long');
        const more = el.createDiv({ cls: 'cmir-more', text: '展开' });
        more.addEventListener('click', () => { const open = el.toggleClass('is-open', !el.hasClass('is-open')); more.setText(el.hasClass('is-open') ? '收起' : '展开'); });
      }
      if (it.time) el.createDiv({ cls: 'cmir-time', text: this.timeText(it.time) });
    }
  }

  fillSteps(chip) {
    let list = chip.querySelector('.cmir-steps');
    if (!list) list = chip.createDiv({ cls: 'cmir-steps' });
    list.empty();
    chip.steps.forEach((t, i) => list.createDiv({ cls: 'cmir-step', text: `${i + 1}. ${t}` }));
  }

  // A date line where the conversation crosses into another day.
  daySep(time) {
    if (!time) return;
    const d = new Date(time);
    const key = d.toDateString();
    if (key === this.lastDay) return;
    const first = !this.lastDay;
    this.lastDay = key;
    if (first && !this.list.childElementCount && key === new Date().toDateString()) return;
    const today = new Date();
    const y = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).toDateString();
    const text = key === today.toDateString() ? '今天' : key === y ? '昨天' : d.toLocaleDateString([], { month: 'long', day: 'numeric', weekday: 'short' });
    this.list.createDiv({ cls: 'cmir-day', text });
  }

  // d = 0 resets to 100%.
  zoomBy(d) {
    const st = this.plugin.settings;
    const z = d === 0 ? 1 : Math.round(Math.min(1.8, Math.max(0.7, (st.zoom || 1) + d)) * 10) / 10;
    if (z === (st.zoom || 1) && d !== 0) return;
    st.zoom = z;
    this.plugin.persist();
    for (const v of this.plugin.views()) v.applyZoom();
  }

  applyZoom() {
    const z = this.plugin.settings.zoom || 1;
    const keepBottom = this.list && this.atBottom();
    this.contentEl.style.setProperty('--cmir-zoom', String(z));
    if (this.zoomLabel) this.zoomLabel.setText(`${Math.round(z * 100)}%`);
    if (keepBottom) this.toBottom();
  }

  timeText(t) {
    const d = new Date(t);
    const today = new Date().toDateString() === d.toDateString();
    return d.toLocaleString([], today ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  atBottom() { return this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 60; }

  // Green dot and "正在回复…" while the transcript is still growing.
  setLive() {
    if (!this.dot) return;
    const busy = this.lastGrow && Date.now() - this.lastGrow < 4000;
    this.dot.toggleClass('is-busy', !!busy);
    this.state.setText(busy ? '正在回复…' : '');
  }

  toBottom() { this.list.scrollTop = this.list.scrollHeight; if (this.jump) this.jump.removeClass('is-shown'); }

  async send() {
    const text = this.input.value.trim();
    if (!text || this.sending) return;
    this.sending = true;
    this.input.disabled = true;
    try {
      await sendToClaude(text);
      this.input.value = '';
      if (this.grow) this.grow();
    } catch (e) {
      const denied = /not allowed|1002|-25211|assistive/i.test(e.message);
      new Notice(denied
        ? '发送失败：需要允许 Obsidian 控制键盘。打开「系统设置 → 隐私与安全性 → 辅助功能」，打开 Obsidian，然后再发送。'
        : `发送失败：${e.message.slice(0, 160)}`, 10000);
    } finally {
      this.sending = false;
      this.input.disabled = false;
      this.input.focus();
    }
  }
}

class ClaudeMirrorPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({ pinned: '', float: {} }, await this.loadData());
    this.registerView(VIEW, (leaf) => new MirrorView(leaf, this));
    this.addRibbonIcon('messages-square', 'Claude 对话（浮动窗口）', () => this.toggleFloat(true));
    this.addCommand({
      id: 'open',
      name: '显示 / 收起 Claude 对话浮动窗口',
      hotkeys: [{ modifiers: ['Mod', 'Alt'], key: 'm' }],
      callback: () => this.toggleFloat(),
    });
    this.addCommand({ id: 'open-sidebar', name: '在右侧栏打开 Claude 对话', callback: () => this.open() });
    this.registerDomEvent(window, 'resize', () => this.placeFloat());
    this.register(() => this.closeFloat());
  }

  persist() { return this.saveData(this.settings); }

  // Every open mirror view: the sidebar one and the floating one.
  views() {
    const out = this.app.workspace.getLeavesOfType(VIEW).map((l) => l.view);
    if (this.float && this.float.leaf.view && !out.includes(this.float.leaf.view)) out.push(this.float.leaf.view);
    return out.filter((v) => v && v.applyZoom);
  }

  async open() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW)[0];
    if (!leaf) {
      leaf = ws.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW, active: true });
    }
    await ws.revealLeaf(leaf);
    if (leaf.view && leaf.view.ensure) leaf.view.ensure();
  }

  // ⌥⌘M: the conversation as a floating card over whatever is open. Drag the title row to
  // move it, the bottom-right corner to resize; place and size are remembered.
  async toggleFloat(forceShow) {
    if (!this.float) {
      const el = document.body.createDiv({ cls: 'cmir-float' });
      const leaf = new WorkspaceLeaf(this.app);
      this.float = { el, leaf };
      await leaf.setViewState({ type: VIEW, active: false });
      el.appendChild(leaf.containerEl);
      const view = leaf.view;
      if (view.ensure) view.ensure();
      view.contentEl.addClass('is-float');
      el.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); this.hideFloat(); } });
      el.addEventListener('mousedown', (e) => {
        if (!e.target.closest('.cmir-title') || e.target.closest('.clickable-icon')) return;
        e.preventDefault();
        const r = el.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
        const move = (ev) => { this.settings.float = Object.assign({}, this.settings.float, { left: ev.clientX - dx, top: ev.clientY - dy }); this.placeFloat(); };
        const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); el.removeClass('is-dragging'); this.persist(); };
        el.addClass('is-dragging');
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      });
      // Resize from any edge or corner.
      for (const dir of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
        const h = el.createDiv({ cls: `cmir-rs cmir-rs-${dir}` });
        h.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const r = el.getBoundingClientRect();
          const x0 = e.clientX, y0 = e.clientY;
          const move = (ev) => {
            const dx = ev.clientX - x0, dy = ev.clientY - y0;
            let { left, top, width, height } = r;
            if (dir.includes('e')) width = r.width + dx;
            if (dir.includes('s')) height = r.height + dy;
            if (dir.includes('w')) { width = r.width - dx; left = r.left + dx; }
            if (dir.includes('n')) { height = r.height - dy; top = r.top + dy; }
            width = Math.max(320, width);
            height = Math.max(260, height);
            if (dir.includes('w')) left = r.right - width;
            if (dir.includes('n')) top = r.bottom - height;
            this.settings.float = { left, top, width: Math.round(width), height: Math.round(height) };
            this.placeFloat();
          };
          const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); el.removeClass('is-dragging'); this.persist(); };
          el.addClass('is-dragging');
          document.addEventListener('mousemove', move);
          document.addEventListener('mouseup', up);
        });
      }
      let t = 0;
      new ResizeObserver(() => {
        if (el.hidden || el.hasClass('is-dragging')) return;
        window.clearTimeout(t);
        t = window.setTimeout(() => {
          const r = el.getBoundingClientRect();
          if (r.width < 50) return;
          const f = this.settings.float || {};
          if (Math.abs((f.width || 0) - r.width) > 2 || Math.abs((f.height || 0) - r.height) > 2) {
            this.settings.float = Object.assign({}, f, { width: Math.round(r.width), height: Math.round(r.height) });
            this.persist();
          }
        }, 400);
      }).observe(el);
      el.hidden = true;
    }
    const { el, leaf } = this.float;
    const view = leaf.view;
    if (!el.hidden && !forceShow) {
      // Shown but not in use: put the cursor in the reply box; in use: hide.
      if (view.input && !el.contains(document.activeElement)) return view.input.focus();
      return this.hideFloat();
    }
    this.float.back = document.activeElement;
    el.hidden = false;
    this.placeFloat();
    if (view.toBottom) view.toBottom();
    if (view.input) view.input.focus();
  }

  placeFloat() {
    if (!this.float || this.float.el.hidden) return;
    const W = window.innerWidth, H = window.innerHeight, f = this.settings.float || {};
    const w = Math.min(Math.max(320, f.width || 420), W - 16), h = Math.min(Math.max(260, f.height || Math.round(H * 0.7)), H - 16);
    const left = Math.min(Math.max(8, f.left == null ? W - w - 24 : f.left), W - w - 8);
    const top = Math.min(Math.max(8, f.top == null ? H - h - 40 : f.top), H - h - 8);
    Object.assign(this.float.el.style, { width: `${w}px`, height: `${h}px`, left: `${left}px`, top: `${top}px` });
  }

  hideFloat() {
    if (!this.float) return;
    this.float.el.hidden = true;
    const back = this.float.back;
    if (back && back.isConnected && back.focus) back.focus();
  }

  closeFloat() {
    if (!this.float) return;
    try { this.float.leaf.detach(); } catch (e) { /* already gone */ }
    this.float.el.remove();
    this.float = null;
  }
}

module.exports = ClaudeMirrorPlugin;
