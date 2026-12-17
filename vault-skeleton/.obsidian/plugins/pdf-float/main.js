// Floating PDF: ⌘⇧P shows a PDF in a card floating over the top half of the
// window, above the note (nothing is resized). Drag its bar to move it, its
// bottom edge to resize. Press again to hide;
// each PDF stays rendered, so reopening keeps its page, zoom and scroll; they are
// also saved per file for after a restart.
//
// Which PDF: the open note's `source:` PDF, else the open PDF, else the PDF tab
// used most recently. The page: that PDF's open tab, else where you left it,
// else the first page of the source range.
//
// Plain CommonJS so it runs without a build step.

const obsidian = require('obsidian');
const { Plugin, MarkdownRenderer, Component, TFile, Notice, Platform, FuzzySuggestModal } = obsidian;

const DEFAULTS = { ratio: 0.5, top: 0.01, pages: {}, links: true };

// `source:` values → [{ link, page }] for PDF links: "[[x.pdf#page=3-9]]", "[[x.pdf]]".
function sourcePdfs(value) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const out = [];
  for (const v of list) {
    const m = /\[\[([^\]|#]+\.pdf)(?:#page=(\d+))?[^\]]*\]\]/i.exec(String(v)) || /^([^\[\]|#]+\.pdf)(?:#page=(\d+))?/i.exec(String(v).trim());
    if (m) out.push({ link: m[1].trim(), page: m[2] ? Number(m[2]) : null });
  }
  return out;
}

class PdfFloatPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.shown = null; // { file } while visible or hidden-but-rendered
    this.addCommand({
      id: 'toggle',
      name: '浮动 PDF：显示 / 收起（上半屏）',
      icon: 'panel-top',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'P' }],
      callback: () => this.toggle(),
    });
    this.addCommand({ id: 'pick', name: '浮动 PDF：换一个 PDF…', callback: () => this.pick() });
    this.registerDomEvent(window, 'resize', () => this.layout());
    this.catchLinks();
    this.register(() => this.teardown());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // The PDF and page to show now.
  target() {
    const ws = this.app.workspace;
    const active = ws.getActiveFile();
    const pdfLeaves = ws.getLeavesOfType('pdf').filter((l) => l.view && l.view.file);
    const pageOf = (file) => {
      const leaf = pdfLeaves.filter((l) => l.view.file === file).sort((a, b) => (b.activeTime || 0) - (a.activeTime || 0))[0];
      try { if (leaf) return leaf.view.viewer.child.pdfViewer.pdfViewer.currentPageNumber; } catch (e) { /* not loaded yet */ }
      return null;
    };
    if (active && active.extension === 'md') {
      const fm = (this.app.metadataCache.getFileCache(active) || {}).frontmatter || {};
      for (const s of sourcePdfs(fm.source)) {
        const f = this.app.metadataCache.getFirstLinkpathDest(s.link, active.path);
        if (f instanceof TFile) return { file: f, page: pageOf(f) || s.page || 1 };
      }
    }
    if (active && active.extension === 'pdf') return { file: active, page: pageOf(active) || 1 };
    const recent = pdfLeaves.sort((a, b) => (b.activeTime || 0) - (a.activeTime || 0))[0];
    if (recent) return { file: recent.view.file, page: pageOf(recent.view.file) || 1 };
    if (this.shown) return { file: this.shown.file, page: 1 };
    return null;
  }

  // A plain click on a PDF link ([[x.pdf#page=7]]) shows that page in the floating card
  // instead of opening a PDF tab. ⌘-click and "open in new tab" still open a tab.
  catchLinks() {
    const ws = this.app.workspace;
    const orig = ws.openLinkText;
    const plugin = this;
    ws.openLinkText = function (linktext, sourcePath, newLeaf) {
      try {
        const m = !newLeaf && plugin.settings.links !== false && /^([^#]+\.pdf)(?:#(.*))?$/i.exec(String(linktext || ''));
        const file = m && plugin.app.metadataCache.getFirstLinkpathDest(m[1], sourcePath || '');
        if (file instanceof TFile) {
          const pg = /(?:^|&)page=(\d+)/.exec(m[2] || '');
          plugin.show(file, pg ? Number(pg[1]) : 1, !!pg);
          return Promise.resolve();
        }
      } catch (e) { console.warn('pdf-float link', e); }
      return orig.apply(this, arguments);
    };
    this.register(() => { ws.openLinkText = orig; });
  }

  // The pdf.js viewer inside a rendered embed (null until it has loaded).
  viewerOf(v) {
    try {
      for (const c of v.comp._children || []) {
        const pv = c.viewer && c.viewer.child && c.viewer.child.pdfViewer && c.viewer.child.pdfViewer.pdfViewer;
        if (pv && pv.getPageView) return pv;
      }
    } catch (e) { /* not loaded yet */ }
    return null;
  }

  // In the card a page (usually the first) can end up marked as drawn while its canvas
  // never reached the page: it stays blank. Reset such pages so the viewer draws them again.
  heal(v) {
    const check = () => {
      if (!v.wrap.isConnected || v.wrap.hidden || this.el.hidden) return;
      const pv = this.viewerOf(v);
      if (!pv) return;
      let fixed = 0;
      for (const div of v.wrap.querySelectorAll('.page[data-loaded="true"]')) {
        const wrapper = div.querySelector('.canvasWrapper');
        if (wrapper && wrapper.querySelector('canvas')) continue;
        const view = pv.getPageView(Number(div.dataset.pageNumber) - 1);
        if (view && view.renderingState === 3 && view.reset) { view.reset(); fixed++; }
      }
      if (fixed && pv.update) pv.update();
    };
    for (const ms of [600, 1500, 3000, 6000]) window.setTimeout(check, ms);
  }

  // Jump an already rendered viewer to a page.
  goto(v, page) {
    let tries = 0;
    const tick = () => {
      const pv = this.viewerOf(v);
      if (pv && pv.pagesCount) { pv.currentPageNumber = Math.min(page, pv.pagesCount); return; }
      const input = this.el$(v, 'input.pdf-page-input');
      const target = this.el$(v, `.page[data-page-number="${page}"]`);
      if ((!input || !target) && tries++ < 40) return window.setTimeout(tick, 150);
      if (input) {
        input.value = String(page);
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      window.setTimeout(() => {
        const scroller = this.el$(v, '.pdf-viewer-container');
        const el = this.el$(v, `.page[data-page-number="${page}"]`);
        if (!scroller || !el) return;
        const off = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        if (Math.abs(off) > 40) scroller.scrollTop += off - 8;
      }, 250);
    };
    tick();
  }

  toggle() {
    if (this.el && !this.el.hidden) return this.hide();
    const t = this.target();
    if (!t) return this.pick();
    this.show(t.file, t.page);
  }

  pick() {
    const plugin = this;
    class Pick extends FuzzySuggestModal {
      getItems() { return plugin.app.vault.getFiles().filter((f) => f.extension.toLowerCase() === 'pdf'); }
      getItemText(f) { return f.path; }
      onChooseItem(f) { plugin.show(f, 1); }
    }
    const m = new Pick(this.app);
    m.setPlaceholder('选一个 PDF 显示在上半屏');
    m.open();
  }

  build() {
    const el = document.body.createDiv({ cls: 'pdf-float' });
    const bar = el.createDiv({ cls: 'pdf-float-bar' });
    if (Platform.isMacOS) bar.addClass('is-mac');
    this.titleEl = bar.createDiv({ cls: 'pdf-float-title' });
    bar.addEventListener('mousedown', (e) => { if (!e.target.closest('.pdf-float-btn')) this.drag(e, 'move'); });
    const btn = (icon, label, fn) => {
      const b = bar.createDiv({ cls: 'clickable-icon pdf-float-btn', attr: { 'aria-label': label } });
      obsidian.setIcon(b, icon);
      b.addEventListener('click', fn);
    };
    btn('replace', '换一个 PDF', () => this.pick());
    btn('external-link', '在标签页里打开这一页', () => this.openInTab());
    btn('x', '收起（⌘⇧P）', () => this.hide());
    this.body = el.createDiv({ cls: 'pdf-float-body' });
    const grip = el.createDiv({ cls: 'pdf-float-grip', attr: { 'aria-label': '拖动调整高度' } });
    grip.addEventListener('mousedown', (e) => this.drag(e, 'size'));
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); this.hide(); } });
    this.el = el;
  }

  // Each PDF shown stays rendered (hidden when not in front), so reopening it
  // keeps its page, zoom and scroll exactly. Up to KEEP PDFs are kept.
  // `force`: go to `page` even when another place was saved for this PDF (a clicked slide link).
  async show(file, page, force) {
    if (!this.el) this.build();
    this.views = this.views || new Map();
    if (this.shown && this.shown.file !== file) this.remember();
    // The card must be visible and sized before a viewer starts: one that starts in a
    // hidden card measures an empty box and can come up without its first page drawn.
    this.el.hidden = false;
    this.layout();
    let v = this.views.get(file.path);
    for (const x of this.views.values()) x.wrap.hidden = x !== v;
    this.titleEl.setText(file.basename);
    this.titleEl.setAttr('aria-label', file.path);
    if (!v) {
      v = { file, wrap: this.body.createDiv({ cls: 'pdf-float-view' }), comp: new Component() };
      v.comp.load();
      this.views.set(file.path, v);
      this.shown = v;
      const saved = this.state(file);
      const start = (force && page) || saved.page || page || 1;
      const link = this.app.metadataCache.fileToLinktext(file, '', false);
      await MarkdownRenderer.render(this.app, `![[${link}#page=${start}]]`, v.wrap, '', v.comp);
      this.restore(v, force && page ? { zoom: saved.zoom } : saved);
      if (force && page) this.goto(v, page);
      this.evict();
    } else if (force && page) this.goto(v, page);
    v.used = Date.now();
    this.shown = v;
    this.heal(v);
  }

  hide() {
    if (!this.el) return;
    this.remember();
    this.el.hidden = true;
    const mv = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    if (mv && mv.editor) mv.editor.focus();
  }

  evict() {
    const KEEP = 3;
    const list = [...this.views.values()].sort((a, b) => (b.used || 0) - (a.used || 0));
    for (const v of list.slice(KEEP)) {
      if (v === this.shown) continue;
      v.comp.unload();
      v.wrap.remove();
      this.views.delete(v.file.path);
    }
  }

  // Saved { page, zoom, scroll } of a file (settings.pages used to hold just the page).
  state(file) {
    const s = this.settings.pages[file.path];
    return typeof s === 'number' ? { page: s } : (s || {});
  }

  el$(v, sel) {
    return v && v.wrap.querySelector(sel);
  }

  // Page shown in the front viewer (from its toolbar's page box).
  currentPage(v = this.shown) {
    const input = this.el$(v, 'input.pdf-page-input');
    const n = input ? Number(input.value) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  remember(v = this.shown) {
    if (!v) return;
    const zoom = this.el$(v, 'input.pdf-zoom-level-input');
    const scroller = this.el$(v, '.pdf-viewer-container');
    const next = Object.assign({}, this.state(v.file));
    const page = this.currentPage(v);
    if (page) next.page = page;
    if (zoom && Number(zoom.value) > 0) next.zoom = Number(zoom.value);
    if (scroller && scroller.scrollHeight > 0) next.scroll = scroller.scrollTop / scroller.scrollHeight;
    if (JSON.stringify(next) !== JSON.stringify(this.settings.pages[v.file.path])) {
      this.settings.pages[v.file.path] = next;
      this.saveSettings();
    }
  }

  // After a fresh render (e.g. after restarting Obsidian): put back zoom, then the scroll position.
  restore(v, saved) {
    if (!saved.zoom && saved.scroll == null) return;
    let tries = 0;
    const tick = () => {
      const zoom = this.el$(v, 'input.pdf-zoom-level-input');
      const scroller = this.el$(v, '.pdf-viewer-container');
      if ((!zoom || !scroller || scroller.scrollHeight < 10) && tries++ < 40) return window.setTimeout(tick, 150);
      if (zoom && saved.zoom && Number(zoom.value) !== saved.zoom) {
        zoom.value = String(saved.zoom);
        zoom.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (scroller && saved.scroll != null) window.setTimeout(() => { scroller.scrollTop = saved.scroll * scroller.scrollHeight; }, 300);
    };
    tick();
  }

  openInTab() {
    if (!this.shown) return;
    const page = this.currentPage() || 1;
    const link = this.app.metadataCache.fileToLinktext(this.shown.file, '', false);
    this.hide();
    this.app.workspace.openLinkText(`${link}#page=${page}`, '', 'tab');
  }

  layout() {
    if (!this.el || this.el.hidden) return;
    const H = window.innerHeight;
    const h = Math.round(Math.min(0.9, Math.max(0.15, this.settings.ratio)) * H);
    const top = Math.round(Math.min(Math.max(0, this.settings.top) * H, H - h));
    this.el.style.height = h + 'px';
    this.el.style.top = Math.max(0, top) + 'px';
  }

  // Drag the bar to move the card, the bottom grip to resize it.
  drag(e, kind) {
    e.preventDefault();
    const H = window.innerHeight;
    const y0 = e.clientY;
    const top0 = this.settings.top;
    const r0 = this.settings.ratio;
    const move = (ev) => {
      const d = (ev.clientY - y0) / H;
      if (kind === 'move') this.settings.top = Math.min(1 - this.settings.ratio, Math.max(0, top0 + d));
      else this.settings.ratio = Math.min(0.9 - this.settings.top, Math.max(0.15, r0 + d));
      this.layout();
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      document.body.removeClass('pdf-float-dragging');
      this.saveSettings();
    };
    document.body.addClass('pdf-float-dragging');
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  teardown() {
    this.remember();
    for (const v of (this.views || new Map()).values()) v.comp.unload();
    if (this.el) this.el.remove();
  }
}

module.exports = PdfFloatPlugin;
Object.assign(module.exports, { sourcePdfs });
