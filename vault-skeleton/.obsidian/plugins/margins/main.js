'use strict';

// 页边大纲与旁注 — uses the empty space beside the readable line width.
//
// Left margin: the note's outline, following the scroll; the heading you're
// reading is highlighted, and a click jumps there.
// Right margin: sidenotes. Every footnote (inline ^[…] or [^id] with its
// definition) is shown beside the line that references it. In Live Preview an
// inline footnote collapses to its number while the cursor is elsewhere.
// When the pane is too narrow for a margin, that side is left alone and
// footnotes behave as usual.
//
// 「AI互动」 (button in the note's header): Claude reads the note as another
// person would and leaves margin comments — corrections, other perspectives,
// objections, questions — each anchored to a phrase it quotes. They're stored
// in this plugin's data (not in the note) and shown as purple sidenotes. Asking
// again sends the current text with the existing comments, and Claude keeps,
// rewrites, drops or adds comments.
//
// Plain CommonJS so it runs without a build step.

const { Plugin, MarkdownView, MarkdownRenderer, Component, Notice, PluginSettingTab, Setting, WorkspaceLeaf, Keymap, setIcon, editorInfoField, parseYaml } = require('obsidian');
const { ViewPlugin, Decoration, WidgetType } = require('@codemirror/view');

const OUTLINE_MIN = 170; // px of free space a margin needs before it's used
const NOTES_MIN = 200;

// Headings in the same shape as metadataCache's, skipping frontmatter and fenced code.
function parseHeadings(text) {
  const out = [];
  const lines = text.split('\n');
  let i = 0, fence = null;
  if (lines[0] === '---') { i = 1; while (i < lines.length && lines[i] !== '---') i++; i++; }
  for (; i < lines.length; i++) {
    const l = lines[i];
    const f = /^\s*(`{3,}|~{3,})/.exec(l);
    if (f) { if (!fence) fence = f[1][0]; else if (f[1][0] === fence) fence = null; continue; }
    if (fence) continue;
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (m && m[2]) out.push({ level: m[1].length, heading: m[2], position: { start: { line: i, col: 0, offset: 0 } } });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Footnotes in the source (pure)

// Code and math blanked out (same length), so footnote-looking text inside them is ignored.
function maskCode(text) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  return text
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, blank)
    .replace(/\$\$[\s\S]*?\$\$/g, blank)
    .replace(/`[^`\n]+`/g, blank)
    .replace(/\$[^$\n]+\$/g, blank);
}

// Footnote references in order, numbered the way Obsidian numbers them
// (one counter, first reference wins), with their text.
// → [{ from, to, num, text, inline }]
function findFootnotes(text) {
  const masked = maskCode(text);
  const defs = {};
  for (const m of masked.matchAll(/^\[\^([^\]\s]+)\]:[ \t]?(.*)$/gm)) defs[m[1]] = text.slice(m.index + m[0].length - m[2].length, m.index + m[0].length);
  const refs = [];
  const nums = {};
  let n = 0;
  const re = /\^\[|\[\^([^\]\s]+)\](?!:)/g;
  let m;
  while ((m = re.exec(masked))) {
    if (m.index > 0 && masked[m.index - 1] === '\\') continue;
    if (m[0] === '^[') {
      let depth = 1;
      let i = m.index + 2;
      for (; i < masked.length && depth; i++) {
        if (masked[i] === '[') depth++;
        else if (masked[i] === ']') depth--;
        else if (masked[i] === '\n' && masked[i + 1] === '\n') break;
      }
      if (depth) continue;
      refs.push({ from: m.index, to: i, num: ++n, text: text.slice(m.index + 2, i - 1).trim(), inline: true });
      re.lastIndex = i;
    } else {
      const id = m[1];
      if (!(id in defs)) continue;
      if (!(id in nums)) nums[id] = ++n;
      refs.push({ from: m.index, to: m.index + m[0].length, num: nums[id], text: defs[id].trim(), inline: false, id });
    }
  }
  // A labelled footnote referenced twice gets one sidenote, at its first reference.
  const seen = new Set();
  return refs.filter((r) => (seen.has(r.num) ? false : seen.add(r.num)));
}

// Screen rect of a quoted phrase in rendered HTML (Markdown marks stripped; falls back to its start).
function rectOfQuote(root, quote) {
  const clean = String(quote).replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2').replace(/[*_`~=#>[\]]/g, '').replace(/\s+/g, ' ').trim();
  for (const probe of [clean.slice(0, 24), clean.slice(0, 10), clean.slice(0, 5)]) {
    if (!probe) continue;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const i = n.textContent.indexOf(probe);
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, Math.min(n.length, i + probe.length));
      const rect = range.getBoundingClientRect();
      if (rect.height) return rect;
    }
  }
  return null;
}

// Tops for boxes wanted at `tops` with `heights`, pushed down so they don't overlap.
function stack(tops, heights, gap = 10) {
  const out = [];
  let floor = -Infinity;
  tops.forEach((t, i) => {
    const y = Math.max(t, floor);
    out.push(y);
    floor = y + heights[i] + gap;
  });
  return out;
}

// ---------------------------------------------------------------------------
// AI comments (pure)

const AI_KINDS = { correction: '纠错 Correction', perspective: '新视角 Perspective', objection: '反对 Objection', question: '追问 Question' };

// Where a quoted phrase sits in the text: exact first, then ignoring runs of whitespace.
function findQuote(text, quote) {
  const q = String(quote || '').trim();
  if (!q) return null;
  const i = text.indexOf(q);
  if (i >= 0) return { from: i, to: i + q.length };
  const esc = q.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*');
  const m = new RegExp(esc).exec(text);
  return m ? { from: m.index, to: m.index + m[0].length } : null;
}

// Claude's {"comments": [...]}, tolerating a code fence or stray words around it.
function parseComments(text) {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return null;
  try {
    const data = JSON.parse(m[0]);
    const list = Array.isArray(data) ? data : data.comments;
    if (!Array.isArray(list)) return null;
    return list.filter((c) => c && c.quote && c.text).map((c) => ({
      id: c.id ? String(c.id) : null,
      quote: String(c.quote).trim(),
      kind: AI_KINDS[c.kind] ? c.kind : 'perspective',
      text: String(c.text).trim(),
    }));
  } catch (e) {
    return null;
  }
}

// The new comment list, with ids for new ones and what changed.
function mergeComments(old, incoming, makeId) {
  const byId = new Map(old.map((c) => [c.id, c]));
  const kept = new Set();
  let added = 0;
  let updated = 0;
  const list = incoming.map((c) => {
    const prev = c.id && byId.get(c.id);
    if (prev) {
      kept.add(prev.id);
      if (prev.text !== c.text || prev.quote !== c.quote || prev.kind !== c.kind) updated++;
      return { ...c, id: prev.id };
    }
    added++;
    return { ...c, id: makeId() };
  });
  return { list, added, updated, removed: old.filter((c) => !kept.has(c.id)).length };
}

const AI_SYSTEM_PROMPT = [
  'You are a sharp, well-read conversation partner reading a student\'s note. Your job is to widen their thinking: read the whole note, then leave margin comments on specific passages from a perspective other than the author\'s.',
  '- Correct factual or logical errors; offer a different angle, framework or discipline; raise counter-arguments and counter-examples; ask the question the note avoids. Name a known idea, author, study or result when it helps.',
  '- Be specific and direct, like a good friend who disagrees. No praise, no summaries, no hedging filler. Skip passages that are fine.',
  'Output only JSON, no code fence: {"comments": [{"id": <id or null>, "quote": "...", "kind": "...", "text": "..."}]}',
  '- quote: copied exactly from the note text (4–60 characters, from one line, unique in the note). The comment is shown beside it. Never quote headings, links, front matter or footnotes.',
  '- kind: correction | perspective | objection | question.',
  '- text: 1–2 sentences, under about 45 words: the point first. Markdown allowed, formulas in $…$. No footnotes.',
  '- About 3–8 comments for a normal note, fewer for a short one; usually at most one per paragraph.',
  '- When existing comments are given, the author has edited the note since. Return the full new list: keep a comment (same id, same text) if it still applies; rewrite it (same id) if the author partly addressed it or the passage changed; leave it out if the author resolved it or it no longer fits; add new ones (id null) for new or changed content. A comment marked "passage gone" needs a new quote or should be dropped.',
].join('\n');

function aiPrompt({ title, body, comments, language }) {
  return [
    `Note: ${title}`,
    language === 'zh' ? 'Write the comments in Chinese.' : 'Write the comments in English, even though the note may be in Chinese (the student prefers English; add the Chinese term in parentheses only for a hard term).',
    '',
    '<<<',
    body,
    '>>>',
    comments.length ? `\nExisting comments:\n${JSON.stringify(comments, null, 1)}` : '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Live Preview: inline footnotes shrink to their number

class RefWidget extends WidgetType {
  constructor(num) {
    super();
    this.num = num;
  }

  eq(other) {
    return other.num === this.num;
  }

  toDOM() {
    const el = document.createElement('sup');
    el.className = 'mg-ref';
    el.textContent = String(this.num);
    return el;
  }

  ignoreEvent() {
    return false;
  }
}

function refCollapser(plugin) {
  return ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.decorations = this.build(view);
    }

    update(u) {
      if (u.docChanged || u.selectionSet || u.viewportChanged || u.transactions.length) this.decorations = this.build(u.view);
      plugin.editorChanged(u.view, u.docChanged || u.viewportChanged || u.geometryChanged || u.heightChanged);
    }

    build(view) {
      if (!view.dom.closest('.mg-notes-on') || !view.dom.closest('.is-live-preview')) return Decoration.none;
      const sel = view.state.selection.main;
      const ranges = [];
      const doc = view.state.doc.toString();
      for (const c of plugin.aiCommentsFor(view)) {
        const at = findQuote(doc, c.quote);
        if (at && at.to > at.from) ranges.push(Decoration.mark({ class: `mg-ai-quote kind-${c.kind}` }).range(at.from, at.to));
      }
      for (const r of findFootnotes(doc)) {
        if (!r.inline || (sel.from <= r.to && sel.to >= r.from)) continue;
        ranges.push(Decoration.replace({ widget: new RefWidget(r.num) }).range(r.from, r.to));
      }
      return Decoration.set(ranges, true);
    }
  }, { decorations: (v) => v.decorations });
}

// ---------------------------------------------------------------------------
// One markdown view's margins

class Margins {
  constructor(plugin, view) {
    this.plugin = plugin;
    this.view = view;
    this.comp = new Component();
    this.comp.load();
    this.rendered = new Map(); // "num|text" → sidenote element
    this.frame = 0;
    this.action = view.addAction('messages-square', 'AI互动：让 AI 读这篇笔记，在页边提出批评和新视角', () => plugin.discuss(view));
  }

  get mode() {
    return this.view.getMode();
  }

  // The element that scrolls and the column the text sits in.
  parts() {
    if (this.mode === 'preview') {
      const scroller = this.view.previewMode.containerEl.querySelector('.markdown-preview-view');
      return { scroller, column: scroller && scroller.querySelector('.markdown-preview-sizer') };
    }
    const cm = this.view.editor && this.view.editor.cm;
    return { scroller: cm && cm.scrollDOM, column: cm && cm.scrollDOM.querySelector('.cm-sizer'), cm };
  }

  mount() {
    const { scroller } = this.parts();
    if (!scroller) return;
    if (this.scroller === scroller && this.layer && this.layer.isConnected) return;
    this.unmountLayer();
    this.scroller = scroller;
    this.outline = this.outline && this.outline.isConnected ? this.outline : this.view.contentEl.createDiv({ cls: 'mg-outline' });
    if (!this.tab || !this.tab.isConnected) {
      // Small button at the top left: folds the outline away and moves the note to the left edge.
      this.tab = this.view.contentEl.createDiv({ cls: 'mg-outline-tab clickable-icon' });
      this.tab.addEventListener('click', () => this.plugin.toggle('outlineCollapsed'));
    }
    if (!this.crumb || !this.crumb.isConnected) this.crumb = this.view.contentEl.createDiv({ cls: 'mg-crumbbar' });
    this.layer = scroller.createDiv({ cls: 'mg-notes' });
    this.onScroll = () => { this.highlightSoon(); this.crumbShow(); };
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    if (this.mode === 'preview') {
      // Watch the text column only: the sidenote layer is outside it.
      const sizer = scroller.querySelector('.markdown-preview-sizer');
      this.observer = new MutationObserver(() => this.schedule());
      if (sizer) this.observer.observe(sizer, { childList: true, subtree: true });
    }
    this.headingsKey = null;
    this.schedule();
  }

  unmountLayer() {
    if (this.scroller && this.onScroll) this.scroller.removeEventListener('scroll', this.onScroll);
    if (this.observer) this.observer.disconnect();
    this.observer = null;
    if (this.layer) this.layer.remove();
    this.layer = null;
    this.rendered.clear();
  }

  destroy() {
    this.unmountLayer();
    if (this.outline) this.outline.remove();
    if (this.tab) this.tab.remove();
    if (this.crumb) this.crumb.remove();
    if (this.action) this.action.remove();
    this.view.contentEl.removeClass('mg-notes-on', 'mg-outline-on', 'mg-shift-left');
    this.comp.unload();
  }

  schedule() {
    if (this.frame) return;
    // A timer, not requestAnimationFrame: rAF stops while the window is behind another app.
    this.frame = window.setTimeout(() => {
      this.frame = 0;
      this.layout();
    }, 30);
  }

  highlightSoon() {
    if (this.hlFrame) return;
    this.hlFrame = window.setTimeout(() => {
      this.hlFrame = 0;
      this.highlight();
    }, 50);
  }

  space() {
    const { scroller, column } = this.parts();
    if (!scroller || !column || !scroller.isConnected) return null;
    const s = scroller.getBoundingClientRect();
    const c = column.getBoundingClientRect();
    const scrollbar = scroller.offsetWidth - scroller.clientWidth;
    return { s, c, left: c.left - s.left, right: s.right - scrollbar - c.right };
  }

  layout() {
    const file = this.view.file;
    const sp = file && this.space();
    if (!sp || !sp.s.width) return;
    const el = this.view.contentEl;
    // No outline on Home and area index pages: they're cards, not text.
    const fm = (this.plugin.app.metadataCache.getFileCache(file) || {}).frontmatter || {};
    const page = fm.index === true || fm.outline === false || [].concat(fm.cssclasses || []).includes('home-page');
    // Folded outline: the text column moves to the left edge, which frees the right side of the pane.
    const collapsed = !!this.plugin.settings.outlineCollapsed && this.plugin.settings.outline && !page;
    if (el.hasClass('mg-shift-left') !== collapsed) {
      el.toggleClass('mg-shift-left', collapsed);
      return this.schedule();   // the column moved: measure again
    }
    const outlineOn = this.plugin.settings.outline && !collapsed && !page && sp.left >= OUTLINE_MIN;
    this.drawCrumbs(file, sp);
    if (this.tab) {
      const show = collapsed || outlineOn;
      this.tab.toggleClass('is-shown', show);
      if (show && this.tab.dataset.state !== String(collapsed)) {
        this.tab.dataset.state = String(collapsed);
        setIcon(this.tab, collapsed ? 'panel-left-open' : 'panel-left-close');
        this.tab.setAttr('aria-label', collapsed ? '展开页边大纲' : '收起页边大纲（笔记靠左）');
      }
      this.tab.style.top = `${sp.s.top - el.getBoundingClientRect().top + 8}px`;
    }
    const notesOn = this.plugin.settings.sidenotes && sp.right >= NOTES_MIN;
    const wasNotes = el.hasClass('mg-notes-on');
    el.toggleClass('mg-outline-on', outlineOn);
    el.toggleClass('mg-notes-on', notesOn);
    if (wasNotes !== notesOn && this.mode === 'source') this.parts().cm.dispatch({}); // re-run the collapser
    if (outlineOn) this.drawOutline(file, sp);
    if (this.layer) {
      if (notesOn) this.drawNotes(file, sp);
      else this.layer.empty();
    }
  }

  // --- Pinned breadcrumb: the note's nav links stay at the top left once they scroll away.

  async drawCrumbs(file, sp) {
    const bar = this.crumb;
    if (!bar) return;
    const el = this.view.contentEl;
    const cs = getComputedStyle(this.parts().column);
    const padL = parseFloat(cs.paddingLeft) || 0, padR = parseFloat(cs.paddingRight) || 0;
    bar.style.left = `${sp.c.left - el.getBoundingClientRect().left + padL}px`;
    bar.style.top = `${sp.s.top - el.getBoundingClientRect().top}px`;
    bar.style.width = `${Math.max(0, sp.c.width - padL - padR)}px`;
    const key = `${file.path}|${file.stat.mtime}`;
    if (key !== this.crumbKey) {
      this.crumbKey = key;
      const chain = await this.plugin.crumbChain(file);
      if (key !== this.crumbKey) return;
      this.crumbs = chain;
      this.crumbFit = '';
    }
    this.crumbShow();
  }

  // Renders the chain; middle crumbs fold into "…" until it fits the bar.
  renderCrumbs(fold) {
    const bar = this.crumb, file = this.view.file, list = this.crumbs || [];
    bar.empty();
    const hidden = fold ? list.slice(1, 1 + fold) : [];
    const shown = fold ? [list[0], null, ...list.slice(1 + fold)] : list;
    shown.forEach((c, k) => {
      if (k) bar.createSpan({ cls: 'nav-crumb-sep', text: '›' });
      if (!c) return bar.createSpan({ cls: 'mg-crumb-more', text: '…', attr: { 'aria-label': hidden.map((h) => h.label).join(' › ') } });
      if (!c.target) return bar.createSpan({ cls: 'mg-crumb-here', text: c.label });
      const a = bar.createEl('a', { cls: 'internal-link', text: c.label, attr: { 'data-href': c.target, href: c.target } });
      a.addEventListener('click', (e) => {
        e.preventDefault();
        this.plugin.app.workspace.openLinkText(c.target, file.path, Keymap.isModEvent(e));
      });
      a.addEventListener('mouseover', (e) => this.plugin.app.workspace.trigger('hover-link', { event: e, source: 'preview', hoverParent: this.view, targetEl: a, linktext: c.target, sourcePath: file.path }));
    });
  }

  crumbShow() {
    if (!this.crumb) return;
    const { scroller } = this.parts();
    const list = this.crumbs || [];
    const show = list.length > 1 && !!scroller && scroller.scrollTop > 48;
    this.crumb.toggleClass('is-shown', show);
    if (!show) return;
    const fitKey = `${this.crumbKey}|${this.crumb.style.width}`;
    if (fitKey === this.crumbFit) return;
    this.crumbFit = fitKey;
    // Fold from the middle (keep Home, the parent and this note) until nothing is cut off.
    this.crumb.addClass('is-measuring');
    for (let fold = 0; fold <= Math.max(0, list.length - 3); fold++) {
      this.renderCrumbs(fold);
      if (this.crumb.scrollWidth <= this.crumb.clientWidth + 1) break;
    }
    this.crumb.removeClass('is-measuring');
  }

  // --- Outline

  drawOutline(file, sp) {
    const cache = this.plugin.app.metadataCache.getFileCache(file);
    // No cache entry (Obsidian's cache can fail, e.g. on a full disk): read the headings from the text.
    const heads = cache ? (cache.headings || []) : parseHeadings(this.view.data || '');
    const width = Math.min(250, sp.left - 36);
    this.outline.style.width = `${width}px`;
    this.outline.style.top = `${sp.s.top - this.view.contentEl.getBoundingClientRect().top + 42}px`;
    const key = file.path + '|' + heads.map((h) => `${h.level}${h.heading}@${h.position.start.line}`).join('|');
    if (key === this.headingsKey) return this.highlight();
    this.headingsKey = key;
    this.heads = heads;
    this.outline.empty();
    if (heads.length < 2) {
      this.outline.addClass('is-empty');
      return;
    }
    this.outline.removeClass('is-empty');
    const top = Math.min(...heads.map((h) => h.level));
    this.items = heads.map((h) => {
      const a = this.outline.createDiv({ cls: `mg-outline-item level-${h.level - top}`, text: h.heading.replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2').replace(/[*_`$]/g, '') });
      a.style.paddingLeft = `${(h.level - top) * 12 + 8}px`;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        this.jump(h.position.start.line);
      });
      return a;
    });
    this.highlight();
  }

  jump(line) {
    if (this.mode === 'source') {
      const editor = this.view.editor;
      editor.setCursor({ line, ch: 0 });
      editor.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, false);
      const cm = editor.cm;
      const pos = cm.state.doc.line(line + 1).from;
      cm.dispatch({ effects: require('@codemirror/view').EditorView.scrollIntoView(pos, { y: 'start', yMargin: 16 }) });
      editor.focus();
    } else this.view.currentMode.applyScroll(line);
  }

  highlight() {
    if (!this.items || !this.items.length || !this.heads) return;
    let line;
    try {
      line = this.view.currentMode.getScroll();
    } catch (e) {
      return;
    }
    let idx = 0;
    this.heads.forEach((h, i) => { if (h.position.start.line <= line + 1) idx = i; });
    this.items.forEach((it, i) => it.toggleClass('is-active', i === idx));
    const active = this.items[idx];
    const o = this.outline;
    if (active.offsetTop < o.scrollTop || active.offsetTop > o.scrollTop + o.clientHeight - 30) o.scrollTop = active.offsetTop - o.clientHeight / 3;
  }

  // --- Sidenotes

  // Footnote refs that are on screen now, with their top inside the scroller.
  anchors(file, sp) {
    const { scroller, cm } = this.parts();
    const refs = this.plugin.footnotesOf(this.mode === 'source' ? cm.state.doc.toString() : null, file);
    const offset = (rect) => rect.top - sp.s.top + scroller.scrollTop;
    const out = [];
    if (this.mode === 'source') {
      for (const r of refs) {
        const c = cm.coordsAtPos(r.from); // null outside the rendered part of the document
        if (c) out.push({ ...r, top: offset(c) });
      }
    } else {
      const byNum = new Map(refs.map((r) => [r.num, r]));
      for (const sup of scroller.querySelectorAll('sup.footnote-ref, sup[data-footnote-id]')) {
        const num = Number((sup.textContent.match(/\d+/) || [])[0]);
        const r = byNum.get(num);
        if (r && !out.some((x) => x.num === num)) out.push({ ...r, top: offset(sup.getBoundingClientRect()) });
      }
    }
    // AI comments beside the phrase they quote; ones whose phrase is gone go to the top.
    const comments = this.plugin.aiComments(file);
    if (comments.length) {
      const doc = this.mode === 'source' ? cm.state.doc.toString() : null;
      const sizer = scroller.querySelector('.markdown-preview-sizer');
      const firstTop = sp.c.top - sp.s.top + scroller.scrollTop + 40;
      for (const c of comments) {
        let top = null;
        if (doc != null) {
          const at = findQuote(doc, c.quote);
          const coords = at && cm.coordsAtPos(at.from);
          if (coords) top = offset(coords);
          else if (at) continue; // its line isn't rendered right now
        } else {
          const rect = sizer && rectOfQuote(sizer, c.quote);
          if (rect) top = offset(rect);
          else if (sizer && sizer.textContent.includes(c.quote.slice(0, 6))) continue;
        }
        out.push({ ai: c, num: c.id, text: c.text, top: top == null ? firstTop : top, stale: top == null });
      }
    }
    return out.sort((a, b) => a.top - b.top);
  }

  aiNoteEl(r, file) {
    const c = r.ai;
    const key = `ai|${c.id}|${c.kind}|${c.text}|${r.stale}`;
    let el = this.rendered.get(key);
    if (el) return el;
    el = createDiv({ cls: `mg-note is-ai kind-${c.kind}` });
    const card = el.createDiv({ cls: 'mg-ai-card' });
    const head = card.createDiv({ cls: 'mg-ai-head' });
    head.createSpan({ cls: 'mg-ai-kind', text: AI_KINDS[c.kind] });
    if (r.stale) head.createSpan({ cls: 'mg-ai-stale', text: '原文已改，再点一次 AI互动 会更新' });
    const close = head.createSpan({ cls: 'mg-ai-close', text: '×', attr: { 'aria-label': '删掉这条' } });
    close.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.plugin.dropComment(file, c.id);
    });
    const body = card.createDiv({ cls: 'mg-note-body' });
    MarkdownRenderer.render(this.plugin.app, c.text, body, file.path, this.comp).then(() => this.schedule());
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      if (e.target.closest('a') || this.mode !== 'source') return;
      const at = findQuote(this.view.editor.getValue(), c.quote);
      if (!at) return;
      const editor = this.view.editor;
      editor.setSelection(editor.offsetToPos(at.from), editor.offsetToPos(at.to));
      editor.focus();
    });
    this.rendered.set(key, el);
    return el;
  }

  noteEl(r, file) {
    if (r.ai) return this.aiNoteEl(r, file);
    const key = `${r.num}|${r.text}`;
    let el = this.rendered.get(key);
    if (el) return el;
    el = createDiv({ cls: 'mg-note' });
    el.createSpan({ cls: 'mg-note-num', text: String(r.num) });
    const body = el.createDiv({ cls: 'mg-note-body' });
    MarkdownRenderer.render(this.plugin.app, r.text, body, file.path, this.comp).then(() => this.schedule());
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      if (this.mode === 'source') {
        const editor = this.view.editor;
        editor.setCursor(editor.offsetToPos(r.inline ? r.from + 2 : r.from));
        editor.focus();
      }
    });
    this.rendered.set(key, el);
    return el;
  }

  drawNotes(file, sp) {
    const { scroller } = this.parts();
    const anchors = this.anchors(file, sp);
    const left = sp.c.right - sp.s.left + scroller.scrollLeft + 28;
    const width = Math.min(280, sp.right - 52);
    const keep = new Set();
    const els = anchors.map((r) => {
      const el = this.noteEl(r, file);
      keep.add(el);
      if (el.parentElement !== this.layer) this.layer.appendChild(el);
      el.style.left = `${left}px`;
      el.style.width = `${width}px`;
      return el;
    });
    for (const child of [...this.layer.children]) if (!keep.has(child)) child.remove();
    const tops = stack(anchors.map((a) => a.top - 2), els.map((e) => e.offsetHeight));
    els.forEach((el, i) => { el.style.top = `${tops[i]}px`; });
  }
}

// ---------------------------------------------------------------------------
// Plugin

const DEFAULT_SETTINGS = { startAtTop: true, magazineReading: true, outline: true, outlineCollapsed: false, sidenotes: true, aiModel: 'sonnet', aiLanguage: 'en', ai: {} };
const MODELS = { haiku: 'Haiku（最省）', sonnet: 'Sonnet（默认）', opus: 'Opus（最强）' };

// --- Nav lines ---------------------------------------------------------------
// A note starts with link-only lines ([[Home]], then the parent index). They are
// shown as one small breadcrumb instead of large link lines.
const NAV_LINE = /^\s*(?:\[\[[^\]\n]+\]\]\s*(?:[·›>|/]\s*)?)+$/;
// Line numbers (0-based) of the nav lines at the top of a note; `line(i)` returns line i's text.
function navLines(count, line) {
  let i = 0;
  if (count && line(0).trim() === '---') {
    i = 1;
    while (i < count && line(i).trim() !== '---') i++;
    i++;
  }
  while (i < count && !line(i).trim()) i++;
  const out = [];
  while (i < count && out.length < 4 && NAV_LINE.test(line(i))) out.push(i++);
  return out;
}

// The gap between two links on one nav line, with or without a typed separator.
const NAV_SEP = /\]\]\s*[·›>|/]?\s*(?=\[\[)/g;
class NavSepWidget extends WidgetType {
  toDOM() { const s = document.createElement('span'); s.className = 'nav-crumb-sep'; s.textContent = '›'; return s; }
  eq() { return true; }
}

const navCrumbs = ViewPlugin.fromClass(
  class {
    constructor(view) { this.decorations = this.build(view); }
    update(u) { if (u.docChanged || u.viewportChanged) this.decorations = this.build(u.view); }
    build(view) {
      const doc = view.state.doc;
      const lines = navLines(Math.min(doc.lines, 60), (i) => doc.line(i + 1).text);
      const ranges = [];
      lines.forEach((n, k) => {
        const ln = doc.line(n + 1);
        ranges.push(Decoration.line({ class: 'nav-crumb-line' + (k === lines.length - 1 ? ' is-last' : '') }).range(ln.from));
        // Typed separators between links on one line ("[[A]] · [[B]]") become the same › as between lines.
        for (const m of ln.text.matchAll(NAV_SEP)) {
          const from = ln.from + m.index + 2;
          ranges.push(Decoration.replace({ widget: new NavSepWidget() }).range(from, from + m[0].length - 2));
        }
      });
      return Decoration.set(ranges, true);
    }
  },
  { decorations: (v) => v.decorations },
);

// The nav lines sit side by side (inline-block), but CodeMirror maps a click to a line by its
// height, so a click on the second link landed on the first ([[Home]]). Open the link
// under the pointer ourselves, found from the DOM rather than from coordinates.
const NAV_LINK = /\[\[([^\]|#\n]+)(#[^\]|\n]*)?(?:\|[^\]\n]+)?\]\]/g;
function navClicks(plugin) {
  return ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.down = (e) => {
        if (e.button > 1) return;
        const link = e.target.closest && e.target.closest('.cm-line.nav-crumb-line .cm-hmd-internal-link, .cm-line.nav-crumb-line .cm-link, .cm-line.nav-crumb-line a');
        if (!link) return;
        let pos;
        try { pos = view.posAtDOM(link); } catch (err) { return; }
        const line = view.state.doc.lineAt(pos);
        const at = pos - line.from;
        let hit = null;
        for (const m of line.text.matchAll(NAV_LINK)) if (at >= m.index && at <= m.index + m[0].length) hit = m;
        if (!hit) return;
        e.preventDefault();
        e.stopPropagation();
        this.pending = { target: hit[1].trim() + (hit[2] || ''), newTab: e.button === 1 || Keymap.isModEvent(e) };
      };
      this.click = (e) => {
        if (!this.pending) return;
        const { target, newTab } = this.pending;
        this.pending = null;
        e.preventDefault();
        e.stopPropagation();
        let file = null;
        try { file = this.view.state.field(editorInfoField).file; } catch (err) { /* no info field */ }
        file = file || plugin.app.workspace.getActiveFile();
        plugin.app.workspace.openLinkText(target, file ? file.path : '', newTab);
      };
      for (const t of ['mousedown', 'pointerdown']) view.contentDOM.addEventListener(t, this.down, true);
      for (const t of ['click', 'auxclick']) view.contentDOM.addEventListener(t, this.click, true);
    }
    destroy() {
      for (const t of ['mousedown', 'pointerdown']) this.view.contentDOM.removeEventListener(t, this.down, true);
      for (const t of ['click', 'auxclick']) this.view.contentDOM.removeEventListener(t, this.click, true);
    }
  });
}

// Magazine notes (cssclasses: magazine) open in reading view.
const NEW_NOTE_MS = 10000; // a note opened this soon after it was created is being written

function isMagazine(fm) {
  const c = fm && (fm.cssclasses != null ? fm.cssclasses : fm.cssclass);
  const list = Array.isArray(c) ? c : typeof c === 'string' ? c.split(/[\s,]+/) : [];
  return list.some((x) => String(x).trim() === 'magazine');
}

// The mode for a file being loaded into a tab, or null to leave the request as it is.
// current: the tab's mode now; fresh: the tab showed no file before; forced: this
// plugin put the tab in reading view; asked: a mode given by back/forward or a command.
function openMode({ magazine, isNew, current, fresh, forced, asked, fallback }) {
  if (magazine && !isNew) return { mode: 'preview', forced: forced || fresh || current !== 'preview' };
  if (forced && current === 'preview' && !asked) return { mode: fallback, forced: false };
  return { mode: null, forced: false };
}

class MarginsPlugin extends Plugin {
  // Nav links ([[Home]], parent index …) at the top of a file, cached by mtime.
  async navLinksOf(file) {
    this.navCache = this.navCache || new Map();
    const hit = this.navCache.get(file.path);
    if (hit && hit.mtime === file.stat.mtime) return hit.links;
    const text = (await this.app.vault.cachedRead(file)).split('\n');
    const links = [];
    for (const i of navLines(Math.min(text.length, 60), (n) => text[n])) {
      for (const m of text[i].matchAll(/\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/g)) {
        links.push({ target: m[1].trim(), label: (m[2] || m[1].split('/').pop()).trim(), named: !!m[2] });
      }
    }
    this.navCache.set(file.path, { mtime: file.stat.mtime, links });
    return links;
  }

  isIndex(file) {
    const fm = (this.app.metadataCache.getFileCache(file) || {}).frontmatter || {};
    return fm.index === true || fm.topic === true;
  }

  // The parent among a note's nav links: the last one, leaving out links with their own text
  // ("← 上期：…", "查看原始列表") that don't lead to an index. Those sit beside the path, not on it.
  navParent(links, file) {
    const own = links.filter((l) => !/^home$/i.test(l.target)).reverse();
    const onPath = (l) => {
      if (!l.named) return true;
      const dest = this.app.metadataCache.getFirstLinkpathDest(l.target, file.path);
      return !!dest && this.isIndex(dest);
    };
    return own.find(onPath) || own[0] || null;
  }

  folderIndexAbove(file) {
    const isIndex = (f) => this.isIndex(f);
    // First an index / topic note that links here (e.g. a course listed in INFOTECH Courses Index).
    const rl = this.app.metadataCache.resolvedLinks;
    for (const src in rl) {
      if (src === file.path || src === 'Home.md' || !rl[src][file.path]) continue;
      const f = this.app.vault.getAbstractFileByPath(src);
      if (f && f.extension === 'md' && isIndex(f)) return f;
    }
    let folder = file.parent;
    if (folder && isIndex(file)) folder = folder.parent; // an index's parent lives one folder up
    for (; folder && !folder.isRoot(); folder = folder.parent) {
      const f = folder.children.find((c) => c !== file && c.extension === 'md' && isIndex(c));
      if (f) return f;
    }
    return null;
  }

  // Full breadcrumb: Home › … › parent › this note, walking each index's own parent nav link.
  async crumbChain(file) {
    const mc = this.app.metadataCache;
    const up = [];
    const seen = new Set([file.path]);
    let home = null, cur = file;
    for (let depth = 0; cur && depth < 8; depth++) {
      const links = await this.navLinksOf(cur);
      if (!links.length) break;
      let parent = this.navParent(links, cur);
      if (!home) home = links.find((l) => /^home$/i.test(l.target)) || null;
      if (!parent) {
        // Area indexes linked from Home are the top level.
        if ((mc.resolvedLinks['Home.md'] || {})[cur.path]) break;
        // No parent link: an index that lists this note, or the nearest index in the folders above.
        const f = this.folderIndexAbove(cur);
        if (!f) break;
        parent = { target: f.path.replace(/\.md$/, ''), label: f.basename };
      }
      const dest = mc.getFirstLinkpathDest(parent.target, cur.path);
      if (dest && seen.has(dest.path)) break;
      up.unshift(dest ? { target: dest.path.replace(/\.md$/, ''), label: parent.label } : parent);
      if (!dest) break;
      seen.add(dest.path);
      cur = dest;
    }
    if (!up.length && !home) return [];
    return [...(home ? [home] : []), ...up, { label: file.basename }];
  }

  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.margins = new Map(); // MarkdownView → Margins
    this.cache = new Map(); // file path → { mtime, refs } for reading view

    this.registerEditorExtension(refCollapser(this));
    this.registerEditorExtension(navCrumbs);
    this.registerEditorExtension(navClicks(this));
    this.registerMarkdownPostProcessor((el, ctx) => {
      const p = el.matches('p') ? el : el.querySelector(':scope > p');
      const info = p && ctx.getSectionInfo(el);
      if (!info) return;
      const text = info.text.split('\n');
      if (!navLines(Math.min(text.length, 60), (i) => text[i]).includes(info.lineStart)) return;
      p.addClass('nav-crumbs');
      // Drop typed separators ("[[A]] · [[B]]"); the CSS puts › between every pair of links.
      for (const n of [...p.childNodes]) if (n.nodeType === 3 && /^[\s·›>|/]*$/.test(n.textContent)) n.remove();
    });
    const sync = () => this.syncViews();
    this.registerEvent(this.app.workspace.on('layout-change', sync));
    this.registerEvent(this.app.workspace.on('active-leaf-change', sync));
    this.registerEvent(this.app.workspace.on('file-open', sync));
    this.registerEvent(this.app.workspace.on('resize', () => this.layoutAll()));
    this.registerEvent(this.app.workspace.on('css-change', () => this.layoutAll()));
    this.registerEvent(this.app.metadataCache.on('changed', (file) => {
      this.cache.delete(file.path);
      for (const m of this.margins.values()) if (m.view.file === file) m.schedule();
    }));
    // Without a cache entry no 'changed' event comes, so typing re-reads the headings itself.
    this.registerEvent(this.app.workspace.on('editor-change', (editor, info) => {
      const file = info && info.file;
      if (!file || this.app.metadataCache.getFileCache(file)) return;
      for (const m of this.margins.values()) if (m.view.file === file) m.schedule();
    }));
    this.app.workspace.onLayoutReady(sync);

    this.addCommand({ id: 'toggle-outline', name: '开关页边大纲', callback: () => this.toggle('outline') });
    this.addCommand({ id: 'collapse-outline', name: '收起 / 展开页边大纲（笔记靠左）', callback: () => this.toggle('outlineCollapsed') });
    this.addCommand({ id: 'toggle-sidenotes', name: '开关旁注', callback: () => this.toggle('sidenotes') });
    this.addCommand({
      id: 'ai-discuss',
      name: 'AI互动：让 AI 读这篇笔记并在页边批注',
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view || !view.file) return false;
        if (!checking) this.discuss(view);
        return true;
      },
    });
    this.addCommand({
      id: 'ai-clear',
      name: 'AI互动：清空这篇笔记的 AI 批注',
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view || !view.file || !this.aiComments(view.file).length) return false;
        if (!checking) this.setComments(view.file, []);
        return true;
      },
    });
    // AI comments follow their note when it's renamed or deleted.
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (!this.settings.ai[oldPath]) return;
      this.settings.ai[file.path] = this.settings.ai[oldPath];
      delete this.settings.ai[oldPath];
      this.saveData(this.settings);
    }));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      if (!this.settings.ai[file.path]) return;
      delete this.settings.ai[file.path];
      this.saveData(this.settings);
    }));
    this.busy = new Set();
    this.addSettingTab(new MarginsSettingTab(this.app, this));
    this.patchOpenFile();
    this.patchSetState();
  }

  // --- 杂志排版的笔记自动用阅读视图
  // Runs only when a tab loads a different file. ⌘E, saves and tab switches keep the
  // same file, so they are never overridden. The mode is set before the file loads,
  // so heading/block targets and focus work as in any other open.
  patchSetState() {
    const plugin = this;
    const proto = MarkdownView.prototype;
    const orig = proto.setState;
    this.forcedReading = new WeakSet(); // views this plugin switched to reading view
    const seen = new WeakSet();
    let active = true;
    const patched = async function (state, result) {
      seen.add(this);
      const path = state && state.file;
      const before = this.file;
      if (active && path && !(before && before.path === path)) {
        try { state = await plugin.stateForOpen(this, state); } catch (e) { console.error('[margins] magazine reading view', e); }
      }
      return orig.call(this, state, result);
    };
    proto.setState = patched;
    this.register(() => { active = false; if (proto.setState === patched) proto.setState = orig; });
    // At startup, tabs restored before this plugin loaded did not pass through the patch.
    if (!this.app.workspace.layoutReady) this.app.workspace.onLayoutReady(async () => {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view;
        if (!(view instanceof MarkdownView) || !view.file || seen.has(view) || !this.settings.magazineReading) continue;
        if (!isMagazine(await this.frontmatterOf(view.file))) continue;
        this.forcedReading.add(view);
        const vs = leaf.getViewState();
        if (vs.state.mode !== 'preview') await leaf.setViewState({ ...vs, state: { ...vs.state, mode: 'preview' } });
      }
    });
  }

  // From the cache, or from the file itself while the cache is still loading.
  async frontmatterOf(file) {
    const cache = this.app.metadataCache.getFileCache(file);
    if (cache) return cache.frontmatter;
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(await this.app.vault.cachedRead(file));
    try { return m ? parseYaml(m[1]) : null; } catch { return null; }
  }

  async stateForOpen(view, state) {
    const file = this.app.vault.getAbstractFileByPath(state.file);
    const forced = this.forcedReading.has(view);
    if (!file || file.extension !== 'md' || (!this.settings.magazineReading && !forced)) return state;
    const r = openMode({
      magazine: this.settings.magazineReading && isMagazine(await this.frontmatterOf(file)),
      isNew: Date.now() - file.stat.ctime < NEW_NOTE_MS,
      current: view.getMode(),
      fresh: !view.file,
      forced,
      asked: state.mode,
      fallback: this.app.vault.getConfig('defaultViewMode') || 'source',
    });
    if (r.forced) this.forcedReading.add(view); else this.forcedReading.delete(view);
    return r.mode ? { ...state, mode: r.mode } : state;
  }

  // --- 打开笔记时从顶部开始
  // A note opened from a link, the file list or search, with no heading or
  // block target, starts at the top, and stays there until the user scrolls
  // or types. Something later in the open (measuring, plugin layers, a
  // restored cursor) sometimes pushes it to the bottom.
  patchOpenFile() {
    const plugin = this;
    const proto = WorkspaceLeaf.prototype;
    const orig = proto.openFile;
    proto.openFile = async function (file, state) {
      const e = (state && state.eState) || {};
      const targeted = e.subpath || e.line != null || e.cursor || (e.scroll != null && e.scroll > 0) || e.match;
      const res = await orig.apply(this, arguments);
      if (plugin.settings.startAtTop && !targeted && file && file.extension === 'md') plugin.holdTop(this);
      return res;
    };
    this.register(() => { proto.openFile = orig; });
  }

  holdTop(leaf) {
    const view = leaf.view;
    if (!(view instanceof MarkdownView)) return;
    const scroller = () => view.getMode() === 'preview'
      ? view.containerEl.querySelector('.markdown-preview-view')
      : view.containerEl.querySelector('.cm-scroller');
    const toTop = () => {
      const s = scroller();
      if (s && s.scrollTop > 0) s.scrollTop = 0;
    };
    const until = Date.now() + 2500;
    let done = false;
    const stop = () => {
      done = true;
      for (const [t, f] of events) view.containerEl.removeEventListener(t, f, true);
    };
    const events = [['wheel', stop], ['keydown', stop], ['mousedown', stop], ['touchstart', stop]];
    for (const [t, f] of events) view.containerEl.addEventListener(t, f, true);
    const s0 = scroller();
    if (view.editor && view.getMode() !== 'preview' && view.file) {
      const fm = (this.app.metadataCache.getFileCache(view.file) || {}).frontmatterPosition;
      const line = Math.min(fm ? fm.end.line + 1 : 0, view.editor.lastLine());
      view.editor.setCursor({ line, ch: 0 });
    }
    toTop();
    const onScroll = () => {
      if (done || Date.now() > until) return;
      toTop();
    };
    if (s0) {
      s0.addEventListener('scroll', onScroll);
      window.setTimeout(() => { s0.removeEventListener('scroll', onScroll); if (!done) stop(); }, 2600);
    }
    for (const ms of [50, 200, 600, 1200]) window.setTimeout(() => { if (!done) toTop(); }, ms);
  }

  // --- AI互动

  aiComments(file) {
    const e = file && this.settings.ai[file.path];
    return e ? e.comments : [];
  }

  aiCommentsFor(cm) {
    for (const m of this.margins.values()) if (m.view.editor && m.view.editor.cm === cm) return this.aiComments(m.view.file);
    return [];
  }

  async setComments(file, list) {
    if (list.length) this.settings.ai[file.path] = { updated: Date.now(), comments: list };
    else delete this.settings.ai[file.path];
    await this.saveData(this.settings);
    for (const m of this.margins.values()) {
      if (m.view.file !== file) continue;
      m.rendered.clear();
      if (m.layer) m.layer.empty();
      if (m.mode === 'source' && m.parts().cm) m.parts().cm.dispatch({});
      m.schedule();
    }
  }

  dropComment(file, id) {
    return this.setComments(file, this.aiComments(file).filter((c) => c.id !== id));
  }

  async discuss(view) {
    const file = view.file;
    if (!file) return;
    if (this.busy.has(file.path)) return new Notice('AI 还在读这篇笔记…');
    const hub = this.app.plugins.plugins['ai-hub'];
    if (!hub) return new Notice('需要先启用「插件管理（AI 中枢）」插件（AI互动 通过它调用模型）');
    const text = view.editor ? view.editor.getValue() : await this.app.vault.read(file);
    const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
    if (body.length < 40) return new Notice('这篇笔记还太短，写多一点再让 AI 来讨论');
    const old = this.aiComments(file);
    const sent = old.map((c) => ({ id: c.id, quote: c.quote, kind: c.kind, text: c.text, ...(findQuote(text, c.quote) ? {} : { note: 'passage gone' }) }));
    const button = view.containerEl.querySelector('.view-action[aria-label^="AI互动"]');
    this.busy.add(file.path);
    if (button) button.addClass('mg-ai-busy');
    const notice = new Notice(old.length ? `AI 在读你改过的内容，更新 ${old.length} 条批注…` : 'AI 在读这篇笔记…', 0);
    try {
      const { text: out, usage } = await hub.api.run({ plugin: 'margins', model: this.settings.aiModel, system: AI_SYSTEM_PROMPT, input: aiPrompt({ title: file.basename, body, comments: sent, language: this.settings.aiLanguage }), timeout: 300000 });
      const incoming = parseComments(out);
      if (!incoming) throw new Error('AI 的回复格式不对，再试一次');
      const anchored = incoming.filter((c) => findQuote(text, c.quote));
      const res = mergeComments(old, anchored, () => Math.random().toString(36).slice(2, 8));
      await this.setComments(file, res.list);
      const tokens = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.output_tokens || 0);
      const parts = old.length ? [`新增 ${res.added}`, `改写 ${res.updated}`, `删掉 ${res.removed}`] : [`${res.list.length} 条批注`];
      const off = view.contentEl.hasClass('mg-notes-on') ? '' : '（窗口太窄，旁注没显示：把窗口拉宽一点）';
      new Notice(`AI互动：${parts.join('，')}，约 ${tokens >= 1000 ? (tokens / 1000).toFixed(1) + 'k' : tokens} tokens${off}`, 8000);
    } catch (e) {
      new Notice(`AI互动没成功：${e.message}`, 10000);
    } finally {
      notice.hide();
      this.busy.delete(file.path);
      if (button) button.removeClass('mg-ai-busy');
    }
  }

  onunload() {
    for (const m of this.margins.values()) m.destroy();
    this.margins.clear();
  }

  async toggle(key) {
    this.settings[key] = !this.settings[key];
    await this.saveData(this.settings);
    this.layoutAll();
    for (const m of this.margins.values()) if (m.mode === 'source' && m.parts().cm) m.parts().cm.dispatch({});
  }

  syncViews() {
    const live = new Set();
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.contentEl) continue;
      live.add(view);
      let m = this.margins.get(view);
      if (!m) this.margins.set(view, (m = new Margins(this, view)));
      m.mount();
      m.schedule();
    }
    for (const [view, m] of this.margins) if (!live.has(view)) {
      m.destroy();
      this.margins.delete(view);
    }
  }

  layoutAll() {
    for (const m of this.margins.values()) {
      m.mount();
      m.schedule();
    }
  }

  // Called by the editor extension on every update of a Live Preview editor.
  editorChanged(cm, moved) {
    if (!moved) return;
    for (const m of this.margins.values()) if (m.view.editor && m.view.editor.cm === cm) m.schedule();
  }

  // Footnotes of the editor's text, or (reading view) of the file as last read.
  footnotesOf(text, file) {
    if (text != null) return findFootnotes(text);
    const hit = this.cache.get(file.path);
    if (hit && hit.mtime === file.stat.mtime) return hit.refs;
    const entry = { mtime: file.stat.mtime, refs: [] };
    this.cache.set(file.path, entry);
    this.app.vault.cachedRead(file).then((t) => {
      entry.refs = findFootnotes(t);
      for (const m of this.margins.values()) if (m.view.file === file) m.schedule();
    });
    return entry.refs;
  }
}

class MarginsSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    const save = async () => {
      await this.plugin.saveData(s);
      this.plugin.layoutAll();
    };
    containerEl.empty();
    new Setting(containerEl).setName('打开笔记时从顶部开始').setDesc('从链接、文件列表或搜索打开笔记时停在最上面；带标题/块链接的照常跳到目标位置。').addToggle((t) => t.setValue(s.startAtTop).onChange(async (v) => { s.startAtTop = v; await save(); }));
    new Setting(containerEl).setName('杂志排版的笔记自动用阅读视图').setDesc('打开带 cssclasses: magazine 的笔记时直接进阅读视图；⌘E 照常切换到编辑，重新打开才会再变回来。刚新建的笔记不受影响。').addToggle((t) => t.setValue(s.magazineReading).onChange(async (v) => { s.magazineReading = v; await save(); }));
    new Setting(containerEl).setName('页边大纲').addToggle((t) => t.setValue(s.outline).onChange(async (v) => { s.outline = v; await save(); }));
    new Setting(containerEl).setName('旁注').addToggle((t) => t.setValue(s.sidenotes).onChange(async (v) => { s.sidenotes = v; await save(); }));
    new Setting(containerEl).setName('AI互动用的模型').setDesc('每次读整篇笔记：一篇中等长度的笔记大约 3–6k tokens。').addDropdown((d) => {
      const hub = this.app.plugins.plugins['ai-hub'];
      const list = hub ? hub.api.models() : MODELS;
      for (const [k, v] of Object.entries(list)) d.addOption(k, v);
      if (!list[s.aiModel]) d.addOption(s.aiModel, s.aiModel);
      d.setValue(s.aiModel).onChange(async (v) => { s.aiModel = v; await save(); });
    });
    new Setting(containerEl).setName('AI 批注的语言').addDropdown((d) => d.addOption('en', 'English（默认）').addOption('zh', '中文').setValue(s.aiLanguage).onChange(async (v) => { s.aiLanguage = v; await save(); }));
  }
}

module.exports = MarginsPlugin;
Object.assign(module.exports, { isMagazine, openMode, findFootnotes, maskCode, stack, findQuote, parseComments, mergeComments, aiPrompt, AI_SYSTEM_PROMPT });
