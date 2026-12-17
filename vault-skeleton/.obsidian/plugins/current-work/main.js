'use strict';
// Current work: a ```current-work``` code block that shows tasks as cards. Each task links to
// a note and has a checklist of steps; progress = checked steps / all steps.
// Tasks live in a plain Markdown note (setting `file`, default "Current work.md"):
//
//   ## EEG: study the topics
//   link:: [[EEG Index]]
//   - [x] Cleaning
//   - [ ] Decoding
//
// Lines the plugin doesn't understand are kept as they are.
const {
  Plugin, MarkdownRenderChild, Modal, Setting, PluginSettingTab, AbstractInputSuggest, TFile, setIcon, Notice, normalizePath,
} = require('obsidian');

const DEFAULTS = { file: 'Current work.md' };
const PREAMBLE = '[[Home]]\n\nTasks for the **Current work** block on Home. Edit here or on the cards: `## name`, `link:: [[note]]`, then `- [ ]` steps.\n';
const STEP_RE = /^\s*[-*+] \[([ xX])\] ?(.*)$/;
const LINK_RE = /^link::\s*(.*)$/i;

class NoteSuggest extends AbstractInputSuggest {
  constructor(app, inputEl) { super(app, inputEl); this.inputEl = inputEl; }
  getSuggestions(q) {
    q = q.toLowerCase();
    return this.app.vault.getMarkdownFiles()
      .filter((f) => f.path.toLowerCase().includes(q))
      .sort((a, b) => b.stat.mtime - a.stat.mtime)
      .slice(0, 30);
  }
  renderSuggestion(f, el) {
    el.createDiv({ text: f.basename });
    el.createDiv({ text: f.parent?.path || '/', cls: 'cw-suggest-path' });
  }
  selectSuggestion(f) {
    this.setValue(f.path);
    this.inputEl.dispatchEvent(new Event('input'));
    this.close();
  }
}

class TaskModal extends Modal {
  constructor(plugin, task, onSave) {
    super(plugin.app);
    this.plugin = plugin;
    this.isNew = !task;
    this.task = task ? { ...task, steps: task.steps.map((s) => ({ ...s })) } : { name: '', link: '', steps: [], extra: [] };
    this.onSave = onSave;
  }
  onOpen() {
    const t = this.task;
    this.titleEl.setText(this.isNew ? 'New task' : 'Edit task');
    const { contentEl } = this;
    new Setting(contentEl).setName('Name').addText((c) => {
      this.nameInput = c.inputEl;
      c.setPlaceholder('e.g. EEG course').setValue(t.name).onChange((v) => (t.name = v));
      setTimeout(() => c.inputEl.focus(), 0);
    });
    new Setting(contentEl).setName('Linked note').setDesc('Clicking the task opens this note.').addSearch((c) => {
      const f0 = this.plugin.resolve(t.link);
      c.setPlaceholder('Search notes…').setValue(f0 ? f0.path : t.link).onChange((v) => {
        t.link = v.trim();
        const f = this.plugin.resolve(t.link);
        if (f && !t.name && this.nameInput) { t.name = f.basename.replace(/ Index$/, ''); this.nameInput.value = t.name; }
      });
      new NoteSuggest(this.app, c.inputEl);
    });
    const s = new Setting(contentEl).setName('Steps').setDesc('One per line. Start a line with [x] to mark it done.');
    s.settingEl.addClass('cw-steps-setting');
    s.addTextArea((c) => {
      this.stepsArea = c.inputEl;
      c.inputEl.rows = 10;
      c.setPlaceholder('Cleaning\nFiltering\nICA\n…');
      c.setValue(t.steps.map((x) => (x.done ? '[x] ' : '') + x.text).join('\n'));
    });
    new Setting(contentEl).addButton((b) => b.setButtonText(this.isNew ? 'Add' : 'Save').setCta().onClick(() => this.save()));
    contentEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); this.save(); }
      else if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !e.isComposing && !document.querySelector('.suggestion-container')) { e.preventDefault(); this.save(); }
    });
  }
  save() {
    const t = this.task;
    const f = this.plugin.resolve(t.link);
    if (!t.name.trim()) {
      if (!f) return new Notice('Give the task a name or a note.');
      t.name = f.basename.replace(/ Index$/, '');
    }
    t.name = t.name.trim().replace(/\n/g, ' ');
    if (f) t.link = f.path;
    t.steps = this.stepsArea.value.split('\n')
      .map((l) => l.replace(/^\s*[-*+]\s*/, '').trim())
      .filter(Boolean)
      .map((l) => {
        const m = l.match(/^\[([ xX]?)\]\s*(.*)$/);
        return m ? { text: m[2], done: m[1].toLowerCase() === 'x' } : { text: l, done: false };
      });
    this.close();
    this.onSave(t);
  }
  onClose() { this.contentEl.empty(); }
}

class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const el = this.containerEl;
    el.empty();
    new Setting(el).setName('Task note').setDesc('Markdown note that stores the tasks.').addText((c) =>
      c.setValue(this.plugin.settings.file).onChange(async (v) => {
        this.plugin.settings.file = normalizePath(v.trim() || DEFAULTS.file);
        await this.plugin.saveData(this.plugin.settings);
        await this.plugin.reload();
      }));
  }
}

module.exports = class CurrentWork extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    delete this.settings.tasks; // old data.json format
    this.tasks = [];
    this.preamble = PREAMBLE;
    this.lastText = null;
    this.views = new Set();
    this.addSettingTab(new SettingsTab(this.app, this));

    this.registerMarkdownCodeBlockProcessor('current-work', (src, el, ctx) => {
      const view = { el, ctx };
      this.views.add(view);
      this.render(view);
      const child = new MarkdownRenderChild(el);
      child.onunload = () => this.views.delete(view);
      ctx.addChild(child);
    });
    this.addCommand({ id: 'add-task', name: 'Add task', callback: () => this.edit() });
    this.addCommand({ id: 'open-note', name: 'Open task note', callback: async () => this.app.workspace.getLeaf('tab').openFile(await this.ensureFile()) });

    // Pick up hand edits of the task note.
    this.registerEvent(this.app.vault.on('modify', (f) => { if (f.path === this.settings.file) this.reload(); }));
    this.registerEvent(this.app.vault.on('rename', (f, old) => {
      if (old === this.settings.file) { this.settings.file = f.path; this.saveData(this.settings); }
      else this.refresh();
    }));
    this.registerEvent(this.app.vault.on('delete', () => this.refresh()));
    this.app.workspace.onLayoutReady(() => this.reload());
  }

  file() { const f = this.app.vault.getAbstractFileByPath(this.settings.file); return f instanceof TFile ? f : null; }

  async ensureFile() {
    return this.file() || this.app.vault.create(this.settings.file, PREAMBLE);
  }

  // ---------- Markdown <-> tasks ----------
  parse(text) {
    const lines = text.split('\n');
    const pre = [];
    const tasks = [];
    let cur = null;
    for (const line of lines) {
      const h = line.match(/^##\s+(.*)$/);
      if (h) { cur = { name: h[1].trim(), link: '', steps: [], extra: [] }; tasks.push(cur); continue; }
      if (!cur) { pre.push(line); continue; }
      const l = line.match(LINK_RE);
      if (l && !cur.link) { cur.link = l[1].trim().replace(/^\[\[|\]\]$/g, '').split('|')[0]; continue; }
      const s = line.match(STEP_RE);
      if (s) { cur.steps.push({ text: s[2].trim(), done: s[1] !== ' ' }); continue; }
      if (line.trim()) cur.extra.push(line);
    }
    return { preamble: pre.join('\n').replace(/\n+$/, '') + '\n', tasks };
  }

  serialize() {
    const src = this.settings.file;
    const parts = [this.preamble.replace(/\n+$/, '')];
    for (const t of this.tasks) {
      const out = [`## ${t.name}`];
      if (t.link) {
        const f = this.resolve(t.link);
        out.push(`link:: [[${f ? this.app.metadataCache.fileToLinktext(f, src, true) : t.link}]]`);
      }
      for (const s of t.steps) out.push(`- [${s.done ? 'x' : ' '}] ${s.text}`);
      out.push(...t.extra);
      parts.push(out.join('\n'));
    }
    return parts.join('\n\n') + '\n';
  }

  async reload() {
    const f = this.file();
    const text = f ? await this.app.vault.read(f) : '';
    if (text === this.lastText) return;
    this.lastText = text;
    const { preamble, tasks } = f ? this.parse(text) : { preamble: PREAMBLE, tasks: [] };
    this.preamble = preamble;
    this.tasks = tasks;
    this.refresh();
  }

  async persist() {
    this.refresh();
    const text = this.serialize();
    this.lastText = text;
    const f = this.file();
    if (f) await this.app.vault.modify(f, text);
    else await this.app.vault.create(this.settings.file, text);
  }

  refresh() { for (const v of this.views) this.render(v); }

  resolve(link) {
    if (!link) return null;
    const f = this.app.vault.getAbstractFileByPath(link) || this.app.vault.getAbstractFileByPath(link + '.md')
      || this.app.metadataCache.getFirstLinkpathDest(link, this.settings.file);
    return f instanceof TFile ? f : null;
  }

  // ---------- actions ----------
  edit(task) {
    new TaskModal(this, task, (t) => {
      const i = task ? this.tasks.indexOf(task) : -1;
      if (i >= 0) this.tasks[i] = t; else this.tasks.push(t);
      this.persist();
    }).open();
  }

  remove(task) {
    const i = this.tasks.indexOf(task);
    if (i < 0) return;
    this.tasks.splice(i, 1);
    this.persist();
    const n = new Notice('', 6000);
    n.messageEl.empty();
    n.messageEl.createSpan({ text: `Deleted “${task.name}”  ` });
    const u = n.messageEl.createEl('a', { text: 'Undo', href: '#' });
    u.onclick = (e) => { e.preventDefault(); this.tasks.splice(Math.min(i, this.tasks.length), 0, task); this.persist(); n.hide(); };
  }

  move(task, d) {
    const i = this.tasks.indexOf(task), j = i + d;
    if (j < 0 || j >= this.tasks.length) return;
    [this.tasks[i], this.tasks[j]] = [this.tasks[j], this.tasks[i]];
    this.persist();
  }

  collapsed(t) { try { return JSON.parse(localStorage.getItem('cw-collapsed') || '[]').includes(t.name); } catch { return false; } }
  setCollapsed(t, on) {
    try {
      const s = new Set(JSON.parse(localStorage.getItem('cw-collapsed') || '[]'));
      on ? s.add(t.name) : s.delete(t.name);
      localStorage.setItem('cw-collapsed', JSON.stringify([...s]));
    } catch {}
  }

  // ---------- rendering ----------
  iconBtn(parent, icon, label, fn, cls = '') {
    const b = parent.createEl('button', { cls: 'cw-icon clickable-icon ' + cls, attr: { 'aria-label': label } });
    setIcon(b, icon);
    b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); fn(e); };
    return b;
  }

  // Swap a label for an input; Enter/blur saves, Esc cancels, empty text calls onEmpty.
  inlineEdit(span, value, onSave, onEmpty) {
    const input = createEl('input', { type: 'text', cls: 'cw-inline', value });
    span.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      if (!save || v === value) return this.refresh();
      if (!v && onEmpty) return onEmpty();
      if (v) onSave(v); else this.refresh();
    };
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  render({ el, ctx }) {
    el.empty();
    const root = el.createDiv({ cls: 'cw-root' });
    const head = root.createDiv({ cls: 'cw-head' });
    head.createEl('h2', { text: 'Current work', cls: 'cw-title' });
    const tasks = this.tasks;
    if (tasks.length) {
      const fin = tasks.filter((t) => t.steps.length && t.steps.every((s) => s.done)).length;
      head.createSpan({ cls: 'cw-summary', text: `${fin}/${tasks.length} done` });
    }
    const noteBtn = this.iconBtn(head, 'file-text', 'Open task note', async () => this.app.workspace.getLeaf('tab').openFile(await this.ensureFile()), 'cw-note');
    noteBtn.style.marginLeft = 'auto';
    const add = head.createEl('button', { cls: 'cw-add' });
    setIcon(add.createSpan({ cls: 'cw-add-icon' }), 'plus');
    add.createSpan({ text: 'New task' });
    add.onclick = () => this.edit();

    if (!tasks.length) {
      root.createDiv({ cls: 'cw-empty', text: 'No tasks yet. Add one, link it to a note (e.g. EEG Index) and list its steps.' });
      return;
    }
    const list = root.createDiv({ cls: 'cw-list' });
    tasks.forEach((t, idx) => this.renderCard(list, t, idx, ctx));
    if (this.focusAdd != null) {
      const inp = list.querySelector(`.cw-add-step[data-idx="${this.focusAdd}"]`);
      this.focusAdd = null;
      if (inp) inp.focus();
    }
  }

  renderCard(list, t, idx, ctx) {
    const total = t.steps.length;
    const done = t.steps.filter((s) => s.done).length;
    const pct = total ? Math.round((100 * done) / total) : 0;
    const card = list.createDiv({ cls: 'cw-card' + (total && done === total ? ' is-complete' : '') });
    const file = this.resolve(t.link);
    const collapsed = this.collapsed(t);

    const top = card.createDiv({ cls: 'cw-top' });
    this.iconBtn(top, collapsed ? 'chevron-right' : 'chevron-down', collapsed ? 'Show steps' : 'Hide steps', () => {
      this.setCollapsed(t, !collapsed); this.refresh();
    }, 'cw-fold');
    const name = top.createEl(file ? 'a' : 'span', { cls: 'cw-name' + (file ? ' internal-link' : ''), text: t.name });
    if (file) {
      name.setAttr('data-href', file.path);
      name.onclick = (e) => {
        e.preventDefault();
        this.app.workspace.openLinkText(file.path, ctx.sourcePath, e.metaKey || e.ctrlKey ? 'tab' : false);
      };
      name.addEventListener('mouseover', (e) => this.app.workspace.trigger('hover-link', {
        event: e, source: 'preview', hoverParent: card, targetEl: name, linktext: file.path, sourcePath: ctx.sourcePath,
      }));
    } else if (t.link) {
      top.createSpan({ cls: 'cw-missing', text: 'note not found' });
    }
    const tools = top.createDiv({ cls: 'cw-tools' });
    if (idx > 0) this.iconBtn(tools, 'arrow-up', 'Move up', () => this.move(t, -1));
    this.iconBtn(tools, 'pencil', 'Edit task', () => this.edit(t));
    this.iconBtn(tools, 'trash-2', 'Delete task', () => this.remove(t), 'cw-del');

    const row = card.createDiv({ cls: 'cw-row' });
    const bar = row.createDiv({ cls: 'cw-bar', attr: { role: 'progressbar', 'aria-valuenow': pct } });
    bar.createDiv({ cls: 'cw-fill' }).style.width = pct + '%';
    row.createSpan({ cls: 'cw-count', text: `${done}/${total}` });
    row.createSpan({ cls: 'cw-pct', text: pct + '%' });

    if (collapsed) return;
    const ul = card.createEl('ul', { cls: 'cw-steps' });
    t.steps.forEach((s, i) => {
      const li = ul.createEl('li', { cls: 'cw-step' + (s.done ? ' is-done' : '') });
      const cb = li.createEl('input', { type: 'checkbox', cls: 'task-list-item-checkbox' });
      cb.checked = s.done;
      cb.onchange = () => { s.done = cb.checked; this.persist(); };
      const label = li.createSpan({ cls: 'cw-step-text', text: s.text, attr: { 'aria-label': 'Click to edit' } });
      label.onclick = () => this.inlineEdit(label, s.text, (v) => { s.text = v; this.persist(); }, () => { t.steps.splice(i, 1); this.persist(); });
      this.iconBtn(li, 'x', 'Delete step', () => { t.steps.splice(i, 1); this.persist(); }, 'cw-step-del');
    });
    const addLi = ul.createEl('li', { cls: 'cw-step cw-step-new' });
    setIcon(addLi.createSpan({ cls: 'cw-plus' }), 'plus');
    const inp = addLi.createEl('input', { type: 'text', cls: 'cw-add-step', attr: { placeholder: 'Add a step', 'data-idx': idx } });
    inp.addEventListener('keydown', (e) => {
      if (e.isComposing || e.key !== 'Enter') return;
      e.preventDefault();
      const v = inp.value.trim();
      if (!v) return;
      t.steps.push({ text: v, done: false });
      this.focusAdd = idx;
      this.persist();
    });
  }
};
