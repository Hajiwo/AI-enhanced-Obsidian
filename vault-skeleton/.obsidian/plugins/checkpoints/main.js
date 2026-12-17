'use strict';
// 断点日志: a page for the checkpoint note, and a quick way to add to it.
// Everything lives in one plain Markdown note (setting `file`):
//
//   ## Study                         a section
//   ### EEG: [[EEG Index]]           a topic, with an optional link to its note
//   - [2026-12-09]: read the paper   a checkpoint; older spellings like [ 2026 - 12 - 07 ] count too
//   	- Next: keep reading            what comes next
//   	- Notes: [[Paper A]], [[EEG Index]]   notes that go with it
//
// New checkpoints go to the end of their topic. Existing lines are never reformatted.
// Plain CommonJS so it runs without a build step.

const obsidian = require('obsidian');
const { Plugin, ItemView, MarkdownView, MarkdownRenderer, Component, Modal, SuggestModal, Setting, PluginSettingTab, Notice, TFile, setIcon, normalizePath } = obsidian;

const VIEW = 'checkpoints-view';
const DAYS = 14; // days with checkpoints shown at once
const DEFAULTS = { file: '3 生活/notes/checkpoints.md' };

// ---------------------------------------------------------------------------
// Reading and changing the note's text

const ENTRY = /^[-*+]\s+\[\s*(\d{4})\s*-\s*(\d{1,2})\s*-\s*(\d{1,2})\s*\](.*)$/;
const NEXT = /^\s+[-*+]\s+(?:next|下一步)\s*[:：]\s*(.*)$/i;
const NOTES = /^\s+[-*+]\s+(?:notes?|笔记|相关笔记|links?)\s*[:：]\s*(.*)$/i;
const LINKS = /\[\[[^\]]+\]\]/g;
const blank = (l) => !l.trim();
const indentOf = (l) => /^\s*/.exec(l)[0].replace(/\t/g, '    ').length;

// Lines without the indentation they share.
function dedent(lines) {
  const min = Math.min(...lines.filter((l) => !blank(l)).map(indentOf));
  return lines.map((l) => {
    let n = min;
    let i = 0;
    while (i < l.length && n > 0 && /\s/.test(l[i])) { n -= l[i] === '\t' ? 4 : 1; i++; }
    return l.slice(i);
  });
}

// One checkpoint's lines → { text, next, notes } as Markdown (notes: its [[links]]).
function readEntry(lines) {
  const first = ENTRY.exec(lines[0])[4].replace(/^\s*[:：]?\s*(?:进度\s*[:：])?\s*/, '').trim();
  const body = [];
  const next = [];
  const notes = [];
  for (let i = 1; i < lines.length; i++) {
    const n = NOTES.exec(lines[i]);
    if (n) { notes.push(...(n[1].match(LINKS) || [])); continue; }
    const m = NEXT.exec(lines[i]);
    if (!m) { body.push(lines[i]); continue; }
    if (m[1].trim()) next.push(m[1].trim());
    const depth = indentOf(lines[i]);
    const sub = [];
    while (i + 1 < lines.length && (blank(lines[i + 1]) || indentOf(lines[i + 1]) > depth)) sub.push(lines[++i]);
    if (sub.some((l) => !blank(l))) next.push(dedent(sub).join('\n').trim());
  }
  const rest = body.some((l) => !blank(l)) ? dedent(body).join('\n').trim() : '';
  return { text: [first, rest].filter(Boolean).join('\n\n'), next: next.join('\n\n'), notes: [...new Set(notes)] };
}

// "EEG: [[EEG Index]]" → { title: 'EEG', link: 'EEG Index' }
function readHeading(text) {
  const m = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/.exec(text);
  const title = text.replace(/\[\[[^\]]*\]\]/g, '').replace(/[\s:：·-]+$/, '').trim();
  return { title: title || (m ? (m[2] || m[1]).trim() : ''), link: m ? m[1].trim() : '' };
}

function parse(doc) {
  const lines = doc.split('\n');
  const sections = [];
  let section = null;
  let topic = null;
  let fence = '';
  const close = (at) => { if (topic) topic.end = at; topic = null; };
  lines.forEach((l, i) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(l);
    if (f && !fence) fence = f[1];
    else if (f && l.trim().startsWith(fence)) fence = '';
    const h = !fence && /^(#{1,3})\s+(.*?)\s*$/.exec(l);
    if (!h) return;
    close(i);
    if (h[1].length < 3) {
      section = { name: h[2], line: i, topics: [] };
      sections.push(section);
      return;
    }
    if (!section) sections.push((section = { name: '', line: -1, topics: [] }));
    topic = { ...readHeading(h[2]), heading: h[2], section: section.name, line: i, end: lines.length, entries: [] };
    section.topics.push(topic);
  });
  for (const s of sections) {
    for (const t of s.topics) {
      let e = null;
      for (let i = t.line + 1; i < t.end; i++) {
        const m = ENTRY.exec(lines[i]);
        if (m) t.entries.push((e = { date: `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`, from: i, to: i + 1 }));
        else if (e && (blank(lines[i]) || /^\s/.test(lines[i]))) { if (!blank(lines[i])) e.to = i + 1; } else e = null;
      }
      for (const x of t.entries) {
        x.raw = lines.slice(x.from, x.to).join('\n');
        Object.assign(x, readEntry(lines.slice(x.from, x.to)));
      }
      // Newest first; of two on the same day, the one further down is newer.
      t.entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.from - a.from));
    }
  }
  return { lines, sections, topics: sections.flatMap((s) => s.topics) };
}

const keyOf = (t) => JSON.stringify([t.section, t.heading]);

function findTopic(p, key) {
  const t = p.topics.find((x) => keyOf(x) === key);
  if (!t) throw new Error('笔记里找不到这个主题了');
  return t;
}

// Typed lines → list lines under a checkpoint. A typed bullet or indentation is kept as depth.
function subLines(text, depth) {
  return text.split('\n').filter((l) => !blank(l)).map((l) => {
    const n = indentOf(l);
    return `${'\t'.repeat(depth + (n < 2 ? 0 : Math.max(1, Math.floor(n / 4))))}- ${l.trim().replace(/^[-*+]\s+/, '')}`;
  });
}

const notesLine = (links) => `\t- Notes: ${links.join(', ')}`;

function formatEntry(date, text, next, notes = []) {
  const [first = '', ...more] = text.trim().split('\n');
  const out = [`- [${date}]: ${first.trim().replace(/^[-*+]\s+/, '')}`.trimEnd(), ...subLines(more.join('\n'), 1)];
  const n = next.trim();
  if (n && !n.includes('\n')) out.push(`\t- Next: ${n.replace(/^[-*+]\s+/, '')}`);
  else if (n) out.push('\t- Next:', ...subLines(n, 2));
  if (notes.length) out.push(notesLine(notes));
  return out.join('\n');
}

// A checkpoint's lines with more [[links]] in its Notes line (added at the end if it has none).
function addNotes(raw, links) {
  const lines = raw.split('\n');
  const i = lines.findIndex((l, k) => k > 0 && NOTES.test(l));
  const had = i < 0 ? [] : NOTES.exec(lines[i])[1].match(LINKS) || [];
  const all = [...new Set([...had, ...links])];
  if (i < 0) lines.push(notesLine(all));
  else lines[i] = notesLine(all);
  return lines.join('\n');
}

function addEntry(doc, key, entry) {
  const p = parse(doc);
  const t = findTopic(p, key);
  let at = t.end;
  // Back over blank lines, a closing rule, and a bullet that was started but never filled in.
  while (at > t.line + 1 && (blank(p.lines[at - 1]) || /^\s*(---+|[-*+])\s*$/.test(p.lines[at - 1]))) at--;
  const tail = p.lines.slice(at, t.end).filter((l) => !/^\s*[-*+]\s*$/.test(l));
  // A blank line before the next heading, and the note ends with one line break.
  if (!tail.length) tail.push('');
  p.lines.splice(at, t.end - at, ...entry.split('\n'), ...tail);
  return p.lines.join('\n');
}

function replaceEntry(doc, key, raw, next) {
  const p = parse(doc);
  const e = findTopic(p, key).entries.find((x) => x.raw === raw);
  if (!e) throw new Error('这条记录刚刚被改过');
  p.lines.splice(e.from, e.to - e.from, ...next.replace(/(\n[ \t]*)+$/, '').split('\n'));
  return p.lines.join('\n');
}

function addTopic(doc, section, name) {
  const p = parse(doc);
  const s = p.sections.find((x) => x.name === section);
  if (!s) throw new Error('笔记里找不到这个分类了');
  if (s.topics.some((t) => t.heading === name)) return doc;
  let at = p.lines.findIndex((l, i) => i > s.line && p.sections.some((x) => x.line === i));
  if (at < 0) at = p.lines.length;
  while (at > s.line + 1 && blank(p.lines[at - 1])) at--;
  const rest = p.lines.slice(at);
  p.lines.splice(at, rest.length, '', `### ${name}`, ...(rest.length ? rest : ['']));
  return p.lines.join('\n');
}

const today = () => new Date().toLocaleDateString('sv');

function ago(date, now = today()) {
  const d = Math.round((Date.parse(now) - Date.parse(date)) / 86400000);
  if (d < 0) return date;
  return d === 0 ? '今天' : d === 1 ? '昨天' : d < 30 ? `${d} 天前` : date;
}

const weekday = (date) => `周${'日一二三四五六'[new Date(`${date}T12:00`).getDay()]}`;

// [{ date, items: [{ t, e }] }], newest day first; within a day, in the note's order.
function byDay(topics) {
  const days = new Map();
  for (const t of topics) {
    for (const e of t.entries) {
      if (!days.has(e.date)) days.set(e.date, []);
      days.get(e.date).push({ t, e });
    }
  }
  return [...days].map(([date, items]) => ({ date, items })).sort((a, b) => (a.date < b.date ? 1 : -1));
}

// ---------------------------------------------------------------------------

// The two fields of a checkpoint. What is typed stays in plugin.drafts until it is saved.
function entryForm(plugin, el, key, { onDone, onCancel, notes = [] }) {
  const draft = plugin.drafts.get(key) || { text: '', next: '', notes: [...notes] };
  draft.notes = draft.notes || [];
  const form = el.createDiv({ cls: 'cp-form' });
  const fields = {};
  const field = (name, label, placeholder, rows) => {
    const l = form.createEl('label', { cls: 'cp-field' });
    l.createSpan({ cls: 'cp-label', text: label });
    const t = l.createEl('textarea', { attr: { rows, placeholder } });
    t.value = draft[name];
    const fit = () => { t.style.height = 'auto'; t.style.height = `${t.scrollHeight + 2}px`; };
    t.addEventListener('input', () => {
      fit();
      draft[name] = t.value;
      plugin.drafts.set(key, draft);
    });
    window.setTimeout(fit, 0);
    fields[name] = t;
  };
  field('text', '做到哪了', '换行会变成下面的小点', 2);
  field('next', '下一步', '可以不填', 1);
  // Notes that go with this checkpoint: the one you were in is already there.
  const row = form.createDiv({ cls: 'cp-field' });
  row.createSpan({ cls: 'cp-label', text: '相关笔记' });
  const chips = row.createDiv({ cls: 'cp-chips' });
  const drawNotes = () => {
    chips.empty();
    for (const link of draft.notes) {
      const c = chips.createSpan({ cls: 'cp-chip' });
      c.createSpan({ text: link.slice(2, -2).replace(/^.*\|/, '').split('/').pop() });
      const x = c.createEl('button', { cls: 'cp-chip-x', attr: { 'aria-label': `去掉 ${link}` } });
      setIcon(x, 'x');
      x.addEventListener('click', (e) => {
        e.preventDefault();
        draft.notes = draft.notes.filter((l) => l !== link);
        plugin.drafts.set(key, draft);
        drawNotes();
      });
    }
    const add = chips.createEl('button', { cls: 'cp-tool cp-chip-add', text: draft.notes.length ? '+ 再加一篇' : '+ 添加笔记' });
    add.addEventListener('click', (e) => {
      e.preventDefault();
      plugin.pickNote((link) => {
        if (!draft.notes.includes(link)) draft.notes.push(link);
        plugin.drafts.set(key, draft);
        drawNotes();
      });
    });
  };
  drawNotes();
  const bar = form.createDiv({ cls: 'cp-form-bar' });
  const save = bar.createEl('button', { cls: 'mod-cta', text: '保存' });
  const cancel = bar.createEl('button', { cls: 'cp-tool', text: '取消' });
  bar.createSpan({ cls: 'cp-meta', text: `日期自动填 ${today()}，⌘↵ 保存` });
  const go = async () => {
    if (save.disabled) return;
    if (!draft.text.trim() && !draft.next.trim()) { fields.text.focus(); return; }
    save.disabled = true;
    const ok = await plugin.record(key, draft.text, draft.next, draft.notes);
    save.disabled = false;
    if (!ok) return; // what was typed is still there
    plugin.drafts.delete(key);
    onDone();
  };
  save.addEventListener('click', go);
  cancel.addEventListener('click', onCancel);
  form.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); go(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
  });
  window.setTimeout(() => fields.text.focus(), 0);
  return form;
}

// Any note (or PDF / canvas) in the vault, most recently changed first.
class NoteModal extends obsidian.FuzzySuggestModal {
  constructor(plugin, onPick) {
    super(plugin.app);
    Object.assign(this, { plugin, onPick });
    this.setPlaceholder('关联哪篇笔记？');
  }

  getItems() {
    return this.app.vault.getFiles()
      .filter((f) => ['md', 'canvas', 'pdf'].includes(f.extension) && f.path !== this.plugin.settings.file)
      .sort((a, b) => b.stat.mtime - a.stat.mtime);
  }

  getItemText(f) {
    return f.path.replace(/\.md$/, '');
  }

  onChooseItem(f) {
    this.onPick(f);
  }
}

class TopicModal extends SuggestModal {
  constructor(plugin, p, onPick) {
    super(plugin.app);
    Object.assign(this, { plugin, p, onPick });
    this.setPlaceholder('记到哪个主题？输入新名字可以新建');
    this.setInstructions([{ command: '↑↓', purpose: '选择' }, { command: '↵', purpose: '确定' }]);
  }

  getSuggestions(q) {
    const words = q.trim().toLowerCase();
    const last = (t) => (t.entries[0] ? t.entries[0].date : '');
    const hits = this.p.topics
      .filter((t) => words.split(/\s+/).every((w) => `${t.heading} ${t.section}`.toLowerCase().includes(w)))
      .sort((a, b) => last(b).localeCompare(last(a)));
    if (words && !hits.some((t) => t.title.toLowerCase() === words)) {
      for (const s of this.p.sections) if (s.name) hits.push({ fresh: q.trim(), section: s.name });
    }
    return hits;
  }

  renderSuggestion(t, el) {
    el.addClass('cp-suggest');
    if (t.fresh) {
      el.createDiv({ text: `新主题「${t.fresh}」` });
      el.createDiv({ cls: 'cp-meta', text: `放在 ${t.section}` });
      return;
    }
    el.createDiv({ text: t.title });
    el.createDiv({ cls: 'cp-meta', text: [t.section, t.entries[0] ? ago(t.entries[0].date) : '还没有记录'].filter(Boolean).join('，') });
  }

  async onChooseSuggestion(t) {
    if (!t.fresh) return this.onPick(keyOf(t));
    const name = t.fresh.replace(/\s+/g, ' ');
    if (await this.plugin.change((doc) => addTopic(doc, t.section, name))) this.onPick(JSON.stringify([t.section, name]));
  }
}

class EntryModal extends Modal {
  constructor(plugin, topic, from = null) {
    super(plugin.app);
    Object.assign(this, { plugin, topic, from });
  }

  onOpen() {
    const t = this.topic;
    this.modalEl.addClass('cp-modal');
    this.titleEl.setText(t.title);
    const top = this.contentEl.createDiv({ cls: 'cp-modal-top' });
    const last = t.entries[0];
    top.createSpan({ cls: 'cp-meta', text: last ? `上次：${ago(last.date)}` : '这个主题还没有记录' });
    const other = top.createEl('button', { cls: 'cp-tool', text: '换一个主题' });
    other.addEventListener('click', () => { this.close(); this.plugin.pick(null, this.from); });
    if (last) {
      this.md = new Component();
      this.md.load();
      this.plugin.renderEntry(this.contentEl.createDiv({ cls: 'cp-last' }), last, this.md);
    }
    const notes = this.from ? [this.plugin.linkTo(this.from)] : [];
    entryForm(this.plugin, this.contentEl, keyOf(t), { onDone: () => this.close(), onCancel: () => this.close(), notes });
  }

  onClose() {
    if (this.md) this.md.unload();
    this.contentEl.empty();
  }
}

// All checkpoints by day, newest first. The sidebar lists the topics; picking one shows only its days.
class CheckpointsView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = true;
    this.topicKey = ''; // the topic picked in the sidebar, '' for all
    this.days = new Map(); // date → folded or not, where it differs from the default
    this.limit = DAYS;
    this.unfolded = new Set(); // long checkpoints shown in full
    this.form = null; // { key, raw } of the open form; raw: the checkpoint being edited
  }

  getViewType() { return VIEW; }
  getDisplayText() { return '断点日志'; }
  getIcon() { return 'milestone'; }

  // The picked topic is part of the tab's state, so back and forward work, and so does a restart.
  getState() { return { ...super.getState(), topic: this.topicKey }; }

  async setState(state, result) {
    const key = (state && state.topic) || '';
    if (key !== this.topicKey) {
      this.topicKey = key;
      this.form = null;
      this.limit = DAYS;
      if (result) result.history = true;
      await this.render();
      this.contentEl.scrollTop = 0;
    }
    await super.setState(state, result);
  }

  async onOpen() {
    this.contentEl.addClass('cp-view');
    await this.render();
  }

  // Called when the note changes. An open form is left alone; closing it draws the page again.
  async refresh() {
    if (!this.form) await this.render();
  }

  async setForm(form) {
    this.form = form;
    await this.render();
  }

  show(key, e) {
    const leaf = e && (e.metaKey || e.ctrlKey) ? this.app.workspace.getLeaf('tab') : this.leaf;
    return leaf.setViewState({ type: VIEW, active: true, state: { topic: key } });
  }

  async render() {
    const run = (this.run = (this.run || 0) + 1);
    const doc = await this.plugin.read();
    if (run !== this.run) return;
    if (this.md) this.removeChild(this.md);
    this.md = this.addChild(new Component());
    const scroll = this.contentEl.scrollTop;
    const oldNav = this.contentEl.querySelector('.cp-nav');
    const navScroll = oldNav ? oldNav.scrollTop : 0;
    const box = createDiv({ cls: 'cp' });
    this.day = today();
    const p = parse(doc || '');
    const topic = p.topics.find((t) => keyOf(t) === this.topicKey) || null;
    const nav = this.nav(box, p, topic);
    const main = box.createEl('main', { cls: 'cp-main' });
    this.head(main, topic);
    if (doc === null) main.createDiv({ cls: 'cp-empty', text: `找不到 ${this.plugin.settings.file}。可以在设置里改成别的笔记。` });
    else if (!p.topics.length) main.createDiv({ cls: 'cp-empty', text: '笔记里还没有主题。用 ## 写分类，用 ### 写主题，它们会出现在这里。' });
    else this.timeline(main, p, topic);
    this.contentEl.empty();
    this.contentEl.appendChild(box);
    this.contentEl.scrollTop = scroll;
    nav.scrollTop = navScroll;
  }

  // --- Sidebar

  nav(box, p, topic) {
    const nav = box.createEl('nav', { cls: 'cp-nav', attr: { 'aria-label': '主题' } });
    const home = nav.createEl('a', { cls: 'cp-home', text: 'Home', href: '#' });
    home.addEventListener('click', (e) => { e.preventDefault(); this.app.workspace.openLinkText('Home', '', e.metaKey || e.ctrlKey ? 'tab' : false); });
    // In a narrow pane the list is folded behind this button.
    const toggle = nav.createEl('button', { cls: 'cp-tool cp-nav-toggle', text: '选主题', attr: { 'aria-expanded': 'false' } });
    toggle.addEventListener('click', () => {
      const open = !nav.hasClass('is-open');
      nav.toggleClass('is-open', open);
      toggle.setAttr('aria-expanded', String(open));
    });
    const list = nav.createDiv({ cls: 'cp-nav-list' });
    const link = (el, text, key, date) => {
      const a = el.createEl('a', { cls: 'cp-nav-link', href: '#' });
      a.createSpan({ text });
      if (date) a.createSpan({ cls: `cp-nav-date${date === today() ? ' is-today' : ''}`, text: date.slice(0, 4) === today().slice(0, 4) ? date.slice(5) : date, attr: { title: `最近一次：${date}` } });
      if (key === (topic ? keyOf(topic) : '')) a.setAttr('aria-current', 'page');
      a.addEventListener('click', (e) => { e.preventDefault(); this.show(key, e); });
    };
    link(list, '全部', '', '');
    for (const s of p.sections) {
      if (!s.topics.length && !(s.name && p.topics.length)) continue;
      const sec = list.createDiv({ cls: 'cp-nav-section' });
      if (s.name) this.sectionHead(sec, s);
      for (const t of s.topics) link(sec, t.title, keyOf(t), t.entries[0] && t.entries[0].date);
    }
    return nav;
  }

  sectionHead(sec, s) {
    const head = sec.createDiv({ cls: 'cp-nav-head' });
    head.createSpan({ text: s.name });
    const add = head.createEl('button', { cls: 'cp-icon', attr: { 'aria-label': `在 ${s.name} 里加主题` } });
    setIcon(add, 'plus');
    add.addEventListener('click', () => {
      if (sec.querySelector('.cp-new')) return;
      const input = sec.createEl('input', { cls: 'cp-new', type: 'text', attr: { placeholder: '主题名，回车确定', 'aria-label': `在 ${s.name} 里加主题` } });
      input.focus();
      let over = false;
      const end = async (save) => {
        if (over) return;
        over = true;
        const name = input.value.replace(/\s+/g, ' ').trim();
        input.remove();
        if (save && name) await this.plugin.change((doc) => addTopic(doc, s.name, name));
      };
      input.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end(e.key === 'Enter'); }
      });
      input.addEventListener('blur', () => end(true));
    });
  }

  // --- Timeline

  head(main, topic) {
    const head = main.createEl('header', { cls: 'cp-head' });
    head.createDiv({ cls: 'cp-name', text: topic ? topic.title : '断点日志', attr: { role: 'heading', 'aria-level': '1' } });
    const tools = head.createDiv({ cls: 'cp-tools' });
    const tool = (text, label, fn) => tools.createEl('button', { cls: 'cp-tool', text, attr: { 'aria-label': label } }).addEventListener('click', fn);
    if (topic) {
      const key = keyOf(topic);
      tool('记一笔', `给 ${topic.title} 记一个断点`, () => this.setForm({ key }));
      if (topic.link) tool('打开笔记', `打开 ${topic.link}`, (e) => this.app.workspace.openLinkText(topic.link, this.plugin.settings.file, e.metaKey || e.ctrlKey ? 'tab' : false));
      if (this.form && this.form.key === key && !this.form.raw) entryForm(this.plugin, main, key, { onDone: () => this.setForm(null), onCancel: () => this.setForm(null) });
    } else {
      tool('记一笔', '选一个主题，记下断点（⌘⇧S）', () => this.plugin.pick());
      tool('原文', '打开保存这些记录的笔记', () => this.plugin.openNote());
    }
  }

  timeline(main, p, topic) {
    const days = byDay(topic ? [topic] : p.topics);
    if (!days.length) return void main.createDiv({ cls: 'cp-empty', text: '还没有记录' });
    if (!topic && days[0].date < today()) main.createDiv({ cls: 'cp-empty cp-none', text: '今天还没有记录' });
    days.slice(0, this.limit).forEach((d, i) => this.daySection(main, d, topic, i));
    if (days.length <= this.limit) return;
    const more = main.createEl('button', { cls: 'cp-tool cp-earlier', text: `更早的 ${days.length - this.limit} 天` });
    more.addEventListener('click', () => { this.limit += DAYS; this.render(); });
  }

  daySection(main, d, topic, i) {
    // With all topics together only the latest two days are open; a topic's own history always is.
    const editing = this.form && this.form.raw && d.items.some((x) => x.e.raw === this.form.raw && keyOf(x.t) === this.form.key);
    const open = !!topic || editing || (this.days.has(d.date) ? this.days.get(d.date) : i < 2);
    const sec = main.createEl('section', { cls: `cp-day${d.date === today() ? ' is-today' : ''}` });
    const head = sec.createDiv({ cls: 'cp-date', attr: { role: 'heading', 'aria-level': '2' } });
    const label = topic ? head : head.createEl('button', { cls: 'cp-date-toggle', attr: { 'aria-expanded': String(open) } });
    label.createSpan({ cls: 'cp-date-day', text: d.date });
    const when = ago(d.date);
    label.createSpan({ cls: 'cp-meta', text: [weekday(d.date), when === d.date ? '' : when].filter(Boolean).join('，') });
    const toggle = () => { this.days.set(d.date, !open); this.form = null; this.render(); };
    if (!topic) label.addEventListener('click', toggle);
    const list = sec.createDiv({ cls: 'cp-day-list' });
    if (open) {
      for (const x of d.items) this.entry(list, x.t, x.e, !topic);
      return;
    }
    const line = list.createEl('button', { cls: 'cp-folded', attr: { 'aria-label': `展开 ${d.date} 的 ${d.items.length} 条记录` } });
    line.createSpan({ text: [...new Set(d.items.map((x) => x.t.title))].join('、') });
    line.createSpan({ cls: 'cp-meta', text: `${d.items.length} 条` });
    line.addEventListener('click', toggle);
  }

  entry(list, t, e, named) {
    const key = keyOf(t);
    const id = `${key}\n${e.raw}`;
    const full = this.unfolded.has(id);
    // Only a topic's latest "next" is still to do; earlier ones are history.
    const box = list.createDiv({ cls: `cp-entry${full ? '' : ' is-short'}${e === t.entries[0] ? ' is-latest' : ''}` });
    if (named) {
      const a = box.createDiv({ cls: 'cp-topic-name', attr: { role: 'heading', 'aria-level': '3' } }).createEl('a', { text: t.title, href: '#', attr: { 'aria-label': `只看 ${t.title}` } });
      a.addEventListener('click', (ev) => { ev.preventDefault(); this.show(key, ev); });
    }
    if (this.form && this.form.raw === e.raw && this.form.key === key) return void this.editor(box, key, e);
    this.plugin.renderEntry(box, e, this.md);
    const edit = box.createEl('button', { cls: 'cp-icon cp-edit', attr: { 'aria-label': '修改这条记录' } });
    setIcon(edit, 'pencil');
    edit.addEventListener('click', () => this.setForm({ key, raw: e.raw }));
    const link = box.createEl('button', { cls: 'cp-icon cp-link', attr: { 'aria-label': '给这条记录加一篇相关笔记' } });
    setIcon(link, 'link');
    link.addEventListener('click', () => this.plugin.pickNote((l) => this.plugin.change((doc) => replaceEntry(doc, key, e.raw, addNotes(e.raw, [l])), '已关联笔记')));

    // A long checkpoint is cut off and fades out.
    const text = box.querySelector(':scope > .cp-text');
    if (!text) return;
    const more = createEl('button', { cls: 'cp-tool cp-more', text: full ? '收起' : '展开', attr: { 'aria-expanded': String(full) } });
    text.after(more);
    more.addEventListener('click', () => {
      if (full) this.unfolded.delete(id);
      else this.unfolded.add(id);
      this.form = null;
      this.render();
    });
    if (full) return;
    more.hide();
    const check = () => {
      const cut = text.scrollHeight > text.clientHeight + 4;
      text.toggleClass('is-cut', cut);
      more.toggle(cut);
    };
    const size = new ResizeObserver(check);
    size.observe(text);
    const change = new MutationObserver(check); // the Markdown arrives a little later
    change.observe(text, { childList: true, subtree: true });
    this.md.register(() => { size.disconnect(); change.disconnect(); });
  }

  // The checkpoint's own Markdown, for corrections.
  editor(box, key, e) {
    const id = `edit\n${key}\n${e.raw}`;
    const form = box.createDiv({ cls: 'cp-form' });
    const area = form.createEl('textarea', { attr: { 'aria-label': '这条记录的原文' } });
    area.value = this.plugin.drafts.get(id) || e.raw;
    const fit = () => { area.style.height = 'auto'; area.style.height = `${area.scrollHeight + 2}px`; };
    area.addEventListener('input', () => { fit(); this.plugin.drafts.set(id, area.value); });
    window.setTimeout(() => { fit(); area.focus(); }, 0);
    const bar = form.createDiv({ cls: 'cp-form-bar' });
    const save = bar.createEl('button', { cls: 'mod-cta', text: '保存' });
    const cancel = bar.createEl('button', { cls: 'cp-tool', text: '取消' });
    const close = () => { this.plugin.drafts.delete(id); this.setForm(null); };
    const go = async () => {
      if (!ENTRY.test(area.value.split('\n')[0])) return void new Notice('第一行要保留「- [日期]:」');
      if (area.value === e.raw || (await this.plugin.change((doc) => replaceEntry(doc, key, e.raw, area.value), '已修改'))) close();
    };
    save.addEventListener('click', go);
    cancel.addEventListener('click', close);
    form.addEventListener('keydown', (k) => {
      if (k.isComposing) return;
      if (k.key === 'Enter' && (k.metaKey || k.ctrlKey)) { k.preventDefault(); k.stopPropagation(); go(); }
      if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); close(); }
    });
  }
}

class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    this.containerEl.empty();
    new Setting(this.containerEl).setName('保存记录的笔记').setDesc('## 是分类，### 是主题。').addText((c) =>
      c.setValue(this.plugin.settings.file).onChange(async (v) => {
        this.plugin.settings.file = normalizePath(v.trim() || DEFAULTS.file);
        await this.plugin.saveData(this.plugin.settings);
        this.plugin.refresh();
      }));
  }
}

class CheckpointsPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.drafts = new Map();
    this.registerView(VIEW, (leaf) => new CheckpointsView(leaf, this));
    this.addRibbonIcon('milestone', '断点日志', () => this.openPage());
    this.addCommand({ id: 'open', name: '打开断点日志', callback: () => this.openPage() });
    this.addCommand({ id: 'record', name: '记一个断点（自动填日期）', hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'S' }], callback: () => this.quick() });
    this.registerObsidianProtocolHandler('checkpoints', () => this.openPage());
    this.addSettingTab(new SettingsTab(this.app, this));

    this.registerEvent(this.app.vault.on('modify', (f) => { if (f.path === this.settings.file) this.refresh(); }));
    this.registerEvent(this.app.vault.on('create', (f) => { if (f.path === this.settings.file) this.refresh(); }));
    this.registerEvent(this.app.vault.on('rename', async (f, old) => {
      if (old !== this.settings.file) return;
      this.settings.file = f.path;
      await this.saveData(this.settings);
      this.refresh();
    }));
    // 今天 / 昨天 after midnight.
    this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
      if (leaf && leaf.view instanceof CheckpointsView && leaf.view.day && leaf.view.day !== today()) leaf.view.refresh();
    }));
    const actions = () => this.noteActions();
    this.registerEvent(this.app.workspace.on('layout-change', actions));
    this.registerEvent(this.app.workspace.on('file-open', () => window.setTimeout(actions, 0)));
    this.app.workspace.onLayoutReady(actions);
    this.register(() => { for (const el of document.querySelectorAll('.cp-note-action')) el.remove(); });
  }

  file() {
    const f = this.app.vault.getAbstractFileByPath(this.settings.file);
    return f instanceof TFile ? f : null;
  }

  async read() {
    const f = this.file();
    return f ? this.app.vault.cachedRead(f) : null;
  }

  refresh() {
    for (const l of this.app.workspace.getLeavesOfType(VIEW)) if (l.view instanceof CheckpointsView) l.view.refresh();
  }

  // The note itself gets a button that leads to the page.
  noteActions() {
    for (const l of this.app.workspace.getLeavesOfType('markdown')) {
      const v = l.view;
      if (!(v instanceof MarkdownView)) continue;
      const is = !!v.file && v.file.path === this.settings.file;
      const el = v.containerEl.querySelector('.cp-note-action');
      if (is && !el) v.addAction('milestone', '打开断点日志页面', () => this.openPage()).addClass('cp-note-action');
      else if (!is && el) el.remove();
    }
  }

  async openPage() {
    const [old] = this.app.workspace.getLeavesOfType(VIEW);
    const leaf = old || this.app.workspace.getLeaf('tab');
    if (!old) await leaf.setViewState({ type: VIEW, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  openNote() {
    const f = this.file();
    if (f) this.app.workspace.getLeaf('tab').openFile(f);
  }

  renderEntry(el, e, component) {
    if (e.text) MarkdownRenderer.render(this.app, e.text, el.createDiv({ cls: 'cp-text' }), this.settings.file, component);
    if (e.next) {
      const n = el.createDiv({ cls: 'cp-next' });
      n.createSpan({ cls: 'cp-next-label', text: '下一步' });
      MarkdownRenderer.render(this.app, e.next, n.createDiv({ cls: 'cp-text' }), this.settings.file, component);
    }
    if (e.notes && e.notes.length) {
      const n = el.createDiv({ cls: 'cp-next cp-notes' });
      n.createSpan({ cls: 'cp-next-label', text: '笔记' });
      MarkdownRenderer.render(this.app, e.notes.join(' · '), n.createDiv({ cls: 'cp-text' }), this.settings.file, component);
    }
    el.addEventListener('click', (ev) => {
      const a = ev.target.closest('a.internal-link');
      if (!a) return;
      ev.preventDefault();
      this.app.workspace.openLinkText(a.dataset.href || a.getAttribute('href'), this.settings.file, ev.metaKey || ev.ctrlKey ? 'tab' : false);
    });
  }

  // The topic the open note belongs to: the one under the cursor in the checkpoint note itself,
  // or the one whose linked note is this note or sits in a folder above it.
  guess(p) {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const f = view && view.file;
    if (!f) return null;
    if (f.path === this.settings.file) {
      if (view.getMode() !== 'source') return null;
      const at = view.editor.getCursor().line;
      return p.topics.find((t) => at >= t.line && at < t.end) || null;
    }
    let best = null;
    for (const t of p.topics) {
      const to = t.link && this.app.metadataCache.getFirstLinkpathDest(t.link, this.settings.file);
      if (!to) continue;
      if (to === f) return t;
      const dir = to.parent && !to.parent.isRoot() ? `${to.parent.path}/` : '';
      if (dir && / index$/i.test(to.basename) && f.path.startsWith(dir) && (!best || dir.length > best.dir.length)) best = { t, dir };
    }
    return best && best.t;
  }

  async parsed() {
    const doc = await this.read();
    if (doc === null) new Notice(`找不到 ${this.settings.file}`);
    return doc === null ? null : parse(doc);
  }

  async quick() {
    await this.saveOpen();
    const p = await this.parsed();
    if (!p) return;
    const t = this.guess(p);
    const open = this.app.workspace.getActiveFile();
    const from = open && open.path !== this.settings.file && ['md', 'canvas', 'pdf'].includes(open.extension) ? open : null;
    if (t) new EntryModal(this, t, from).open();
    else this.pick(p, from);
  }

  async pick(p = null, from = null) {
    p = p || (await this.parsed());
    if (!p) return;
    new TopicModal(this, p, async (key) => {
      const now = await this.parsed();
      const t = now && now.topics.find((x) => keyOf(x) === key);
      if (t) new EntryModal(this, t, from).open();
    }).open();
  }

  // [[link]] to a file, as short as it can be from the checkpoint note.
  linkTo(file) {
    return `[[${this.app.metadataCache.fileToLinktext(file, this.settings.file, true)}]]`;
  }

  pickNote(onLink) {
    new NoteModal(this, (f) => onLink(this.linkTo(f))).open();
  }

  record(key, text, next, notes = []) {
    return this.change((doc) => addEntry(doc, key, formatEntry(today(), text, next, notes)), '已记下');
  }

  // Typing in the note that Obsidian hasn't written yet goes to disk first, so nothing is lost.
  async saveOpen() {
    for (const l of this.app.workspace.getLeavesOfType('markdown')) {
      if (l.view instanceof MarkdownView && l.view.file && l.view.file.path === this.settings.file) await l.view.save();
    }
  }

  async change(edit, message = '') {
    const f = this.file();
    if (!f) { new Notice(`找不到 ${this.settings.file}`); return false; }
    let before;
    let after;
    try {
      await this.saveOpen();
      await this.app.vault.process(f, (doc) => {
        before = doc;
        return (after = edit(doc));
      });
    } catch (e) {
      new Notice(`没有保存：${e.message}`);
      return false;
    }
    if (message && after !== before) {
      const frag = document.createDocumentFragment();
      frag.createSpan({ text: `${message}  ` });
      const undo = frag.createEl('button', { text: '撤销' });
      const notice = new Notice(frag, 8000);
      undo.addEventListener('click', async () => {
        notice.hide();
        let ok = false;
        await this.saveOpen();
        await this.app.vault.process(f, (doc) => ((ok = doc === after) ? before : doc));
        if (!ok) new Notice('笔记后来又改过了，没法撤销');
      });
    }
    return true;
  }
}

module.exports = CheckpointsPlugin;
Object.assign(module.exports, { parse, readEntry, readHeading, formatEntry, addEntry, addNotes, replaceEntry, addTopic, keyOf, ago, byDay, EntryModal });
