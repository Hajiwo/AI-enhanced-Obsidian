// AI 补全: Copilot-style ghost text in the editor.
// After a typing pause the note around the cursor goes to a fast Gemini model (through the
// ai-hub runner, which records usage); the reply shows as grey text after the cursor.
// Tab accepts it, ⌥→ accepts one word, Esc or moving away dismisses it. Typing the same
// characters as the suggestion keeps the rest of it.

const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView } = require('obsidian');
const { EditorView, Decoration, WidgetType, ViewPlugin, keymap } = require('@codemirror/view');
const { StateField, StateEffect, Prec } = require('@codemirror/state');

const DEFAULTS = { enabled: true, model: 'gemini-flash-lite-latest', delay: 700, before: 1500, after: 300 };

const SYSTEM = [
  'You are inline autocomplete in a personal Markdown note in Obsidian. Guess what the writer types next.',
  'Your output is inserted verbatim at <CURSOR>: if the cursor is right after a complete word, start with a space; if it is in the middle of a word, start with the rest of that word; after CJK text, no space.',
  'Output only the inserted text: no quotes, no explanation, never repeat text before the cursor.',
  'At most one sentence (about 20 English words or 40 Chinese characters), and stop at the end of the current paragraph or list item.',
  'Match the note\'s language, tone and formatting (Markdown, LaTeX in $…$).',
  'If the text after the cursor already continues the thought, or you cannot guess well, output exactly <none>.',
].join(' ');

// --- ghost text state ---------------------------------------------------------

const setSug = StateEffect.define(); // { pos, text } | null
const TRACE = []; // debug ring buffer: the last steps, read with app.plugins.plugins['ai-complete'].trace
function trace(...a) { TRACE.push([Date.now() % 100000, ...a].join(' ')); if (TRACE.length > 60) TRACE.shift(); }

class Ghost extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(o) { return o.text === this.text; }
  toDOM() { const s = document.createElement('span'); s.className = 'aic-ghost'; s.textContent = this.text; return s; }
  ignoreEvent() { return true; }
}

const sugField = StateField.define({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setSug)) return e.value;
    if (!v) return v;
    if (tr.docChanged) {
      // Typing the suggestion's own next characters keeps the rest of it.
      if (!tr.isUserEvent('input.type')) { trace('clear: doc change', tr.annotation(require('@codemirror/state').Transaction.userEvent)); return null; }
      let ins = null;
      let ok = true;
      tr.changes.iterChanges((fA, tA, fB, tB, inserted) => {
        if (ins === null && fA === v.pos && tA === v.pos) ins = inserted.toString();
        else ok = false;
      });
      if (ok && ins && ins.length < v.text.length && v.text.startsWith(ins)) return { pos: v.pos + ins.length, text: v.text.slice(ins.length) };
      trace('clear: typed', JSON.stringify(ins));
      return null;
    }
    if (tr.selection) {
      const m = tr.state.selection.main;
      if (!m.empty || m.head !== v.pos) { trace('clear: cursor', v.pos, '->', m.head); return null; }
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => (v ? Decoration.set([Decoration.widget({ widget: new Ghost(v.text), side: 1 }).range(v.pos)]) : Decoration.none)),
});

function accept(view, words) {
  const v = view.state.field(sugField, false);
  if (!v) return false;
  let text = v.text;
  if (words) {
    const m = /^\s*[^\s]+/.exec(text) || [text];
    text = m[0];
  }
  const rest = v.text.slice(text.length);
  view.dispatch({
    changes: { from: v.pos, insert: text },
    selection: { anchor: v.pos + text.length },
    effects: setSug.of(rest ? { pos: v.pos + text.length, text: rest } : null),
    userEvent: 'input.complete',
  });
  return true;
}

const keyTrace = EditorView.domEventHandlers({
  keydown(e, view) { if (['Tab', 'Escape', 'Backspace', 'ArrowRight'].includes(e.key)) trace('key', e.key, e.altKey ? 'alt' : '', 'ghost', !!view.state.field(sugField, false), 'dom', !!view.dom.querySelector('.aic-ghost')); return false; },
});

const keys = Prec.highest(keymap.of([
  { key: 'Tab', run: (view) => accept(view, false) },
  { key: 'Alt-ArrowRight', run: (view) => accept(view, true) },
  {
    key: 'Escape',
    run: (view) => {
      if (!view.state.field(sugField, false)) return false;
      view.dispatch({ effects: setSug.of(null) });
      return true;
    },
  },
]));

// --- trigger ------------------------------------------------------------------

// End of the frontmatter block (0 when there is none).
function bodyStart(doc) {
  if (doc.lines < 2 || doc.line(1).text.trim() !== '---') return 0;
  for (let i = 2; i <= Math.min(doc.lines, 200); i++) if (doc.line(i).text.trim() === '---') return doc.line(i).to;
  return doc.length; // unclosed: treat all as frontmatter
}

function headingPath(doc, pos) {
  const stack = [];
  let inCode = false;
  const last = doc.lineAt(pos).number;
  for (let i = 1; i <= last; i++) {
    const t = doc.line(i).text;
    if (/^\s*(```|~~~)/.test(t)) inCode = !inCode;
    const m = !inCode && /^(#{1,6})\s+(.*)$/.exec(t);
    if (!m) continue;
    while (stack.length && stack[stack.length - 1].level >= m[1].length) stack.pop();
    stack.push({ level: m[1].length, text: m[2].trim() });
  }
  return stack.map((h) => h.text).join(' › ');
}

function trigger(plugin) {
  return ViewPlugin.fromClass(class {
    constructor(view) { this.view = view; this.timer = 0; this.seq = 0; }
    update(u) {
      if (u.docChanged || u.selectionSet) {
        if (this.timer || plugin.busy) trace('cancel by', u.transactions.map((tr) => tr.annotation(require('@codemirror/state').Transaction.userEvent) || (tr.docChanged ? 'doc' : 'sel')).join(','));
        this.cancel();
      }
      if (!plugin.settings.enabled || !u.docChanged) return;
      if (!u.transactions.some((tr) => tr.isUserEvent('input.type') || tr.isUserEvent('delete'))) return;
      if (u.state.field(sugField, false)) return; // still following a suggestion
      this.timer = window.setTimeout(() => this.fire(), plugin.settings.delay);
      trace('timer set');
    }
    cancel() {
      if (this.timer) window.clearTimeout(this.timer);
      this.timer = 0;
      this.seq++; // a reply for an older request is dropped
      if (plugin.busy) plugin.setStatus();
    }
    destroy() { this.cancel(); }
    async fire() {
      this.timer = 0;
      const view = this.view;
      const s = view.state;
      const sel = s.selection.main;
      if (!plugin.settings.enabled || view.composing || !view.hasFocus || !sel.empty) return trace('skip: state', view.composing, view.hasFocus, sel.empty);
      const pos = sel.head;
      const doc = s.doc;
      const start = bodyStart(doc);
      if (pos <= start) return trace('skip: frontmatter');
      const line = doc.lineAt(pos);
      const next = doc.sliceString(pos, Math.min(line.to, pos + 1));
      if (next && /[\w㐀-鿿]/.test(next)) return; // only at a line end or before a space / punctuation
      const before = doc.sliceString(Math.max(start, pos - plugin.settings.before), pos);
      if (before.replace(/\s/g, '').length < 12) return trace('skip: short');
      const after = doc.sliceString(pos, Math.min(doc.length, pos + plugin.settings.after));
      const file = plugin.fileOf(view);
      const head = headingPath(doc, pos);
      const input = `Note: ${file ? file.basename : ''}${head ? `\nSection: ${head}` : ''}\n\n${before}<CURSOR>${after}`;
      const seq = ++this.seq;
      plugin.setStatus('thinking');
      let text = '';
      try {
        const api = plugin.api();
        if (!api) throw new Error('需要「插件管理」插件（ai-hub）');
        const r = await api.run({
          plugin: 'ai-complete', model: plugin.settings.model, system: SYSTEM, input,
          timeout: 15000, retry: false, keepSpace: true, allowEmpty: true,
          config: { maxOutputTokens: 80, temperature: 0.2 },
        });
        text = r.text || '';
      } catch (e) {
        if (seq === this.seq) plugin.setStatus('error', e.message);
        return;
      }
      trace('reply', JSON.stringify(text), 'seq', seq, this.seq);
      if (seq !== this.seq) return; // the writer moved on
      plugin.setStatus();
      // One line at most; a reply may start on the next line (the paragraph ended at the cursor).
      text = text.replace(/^<CURSOR>/, '');
      const nl = /^\n+/.exec(text);
      text = (nl ? '\n' : '') + text.slice(nl ? nl[0].length : 0).split('\n')[0];
      if (!text.trim() || /<none>/i.test(text)) return;
      // Drop an echo of the text just before the cursor.
      const tail = before.slice(-40).trim();
      if (tail && text.trim().startsWith(tail)) text = text.slice(text.indexOf(tail) + tail.length);
      if (!text.trim()) return;
      const now = view.state.selection.main;
      if (!now.empty || now.head !== pos || view.composing) return trace('drop: cursor moved', pos, now.head, view.composing);
      trace('show', JSON.stringify(text));
      view.dispatch({ effects: setSug.of({ pos, text }) });
    }
  });
}

// --- plugin -------------------------------------------------------------------

class AiCompletePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.busy = false;
    this.trace = TRACE;
    this.registerEditorExtension([sugField, Prec.highest(keyTrace), keys, trigger(this)]);
    this.status = this.addStatusBarItem();
    this.status.addClass('aic-status', 'mod-clickable');
    this.status.addEventListener('click', () => this.toggle());
    this.setStatus();
    this.addCommand({
      id: 'toggle',
      name: '开关 AI 补全',
      hotkeys: [{ modifiers: ['Mod', 'Alt'], key: 'a' }],
      callback: () => this.toggle(),
    });
    this.addSettingTab(new AiCompleteSettings(this.app, this));
  }

  api() {
    const hub = this.app.plugins.plugins['ai-hub'];
    return hub && hub.api;
  }

  fileOf(cm) {
    let file = null;
    this.app.workspace.iterateAllLeaves((l) => {
      if (!file && l.view instanceof MarkdownView && l.view.editor && l.view.editor.cm === cm) file = l.view.file;
    });
    return file;
  }

  async toggle() {
    this.settings.enabled = !this.settings.enabled;
    await this.saveData(this.settings);
    this.setStatus();
    new Notice(this.settings.enabled ? 'AI 补全：开' : 'AI 补全：关');
  }

  // state: undefined (idle), 'thinking', 'error'
  setStatus(state, msg) {
    this.busy = state === 'thinking';
    const el = this.status;
    if (!el) return;
    const on = this.settings.enabled;
    el.setText(!on ? '✦ 补全关' : state === 'thinking' ? '✦ …' : state === 'error' ? '✦ 补全出错' : '✦ 补全');
    el.toggleClass('is-off', !on);
    el.toggleClass('is-busy', state === 'thinking');
    el.toggleClass('is-error', state === 'error');
    el.setAttr('aria-label', state === 'error' ? `AI 补全出错：${msg}\n点击开关` : `AI 补全（${this.settings.model}）：${on ? '开' : '关'}\n点击或 ⌥⌘A 开关 · Tab 接受 · ⌥→ 接受一个词 · Esc 忽略`);
  }
}

class AiCompleteSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl: el } = this;
    const s = this.plugin.settings;
    const save = () => this.plugin.saveData(s).then(() => this.plugin.setStatus());
    el.empty();
    new Setting(el).setName('开启').setDesc('停顿后在光标后显示灰色的续写建议。Tab 接受，⌥→ 接受一个词，Esc 忽略。快捷键 ⌥⌘A。')
      .addToggle((t) => t.setValue(s.enabled).onChange(async (v) => { s.enabled = v; await save(); }));
    const api = this.plugin.api();
    const models = (api && api.models && api.models()) || {};
    new Setting(el).setName('模型').setDesc('越快越好：推荐 Gemini Flash-Lite。Claude 模型要走命令行，太慢，不适合补全。')
      .addDropdown((d) => {
        for (const [k, v] of Object.entries(models)) if (/^gemini/.test(k)) d.addOption(k, v);
        if (!models[s.model]) d.addOption(s.model, s.model);
        d.setValue(s.model).onChange(async (v) => { s.model = v; await save(); });
      });
    new Setting(el).setName('停顿多久后补全（毫秒）').setDesc('短一点更快出现，长一点更省额度。默认 700。')
      .addText((t) => t.setValue(String(s.delay)).onChange(async (v) => { const n = parseInt(v, 10); if (n >= 200 && n <= 5000) { s.delay = n; await save(); } }));
    new Setting(el).setName('发送光标前多少字').setDesc('越多越懂上下文，也越费 token。默认 1500。')
      .addText((t) => t.setValue(String(s.before)).onChange(async (v) => { const n = parseInt(v, 10); if (n >= 200 && n <= 8000) { s.before = n; await save(); } }));
  }
}

module.exports = AiCompletePlugin;
