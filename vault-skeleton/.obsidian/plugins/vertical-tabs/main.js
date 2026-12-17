'use strict';
// 竖排标签页: Chrome-style vertical tabs. A column at the left of the editing area (one per window)
// lists the tabs of every pane, with pinned tabs, coloured tab groups and tab search. Obsidian's own
// tab bars of the main area are hidden while it's on (stacked panes keep theirs).
// Plain CommonJS so it runs without a build step.

const obsidian = require('obsidian');
const { Plugin, Menu, Modal, Notice, SuggestModal, PluginSettingTab, Setting, TFile, setIcon } = obsidian;

const DEFAULTS = {
  collapsed: false,
  hoverExpand: true,
  width: 240,
  autoGroup: false,
  groups: [], // { id, name, color, folded, leaves: [leaf id] }
  closed: [], // recently closed: { title, icon, state, at }
};
const COLORS = [
  ['grey', '灰'], ['blue', '蓝'], ['red', '红'], ['yellow', '黄'], ['green', '绿'],
  ['pink', '粉'], ['purple', '紫'], ['cyan', '青'], ['orange', '橙'],
];
const COLLAPSED_W = 52;
const MAX_CLOSED = 25;
const DRAG = 'application/x-vertical-tab';

const uid = () => Math.random().toString(36).slice(2, 10);

// Tab groups (Obsidian's panes) under a split, in screen order.
function panesOf(node, out = []) {
  if (!node) return out;
  if (node.type === 'tabs') out.push(node);
  else if (node.children) for (const c of node.children) panesOf(c, out);
  return out;
}

// --- Tab search --------------------------------------------------------------

class TabSearch extends SuggestModal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
    this.setPlaceholder('搜索打开的和最近关闭的标签页');
    this.setInstructions([{ command: '↑↓', purpose: '选择' }, { command: '↵', purpose: '跳过去 / 重新打开' }, { command: 'esc', purpose: '关闭' }]);
  }

  getSuggestions(q) {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (s) => words.every((w) => s.toLowerCase().includes(w));
    const open = this.plugin.allLeaves().map((leaf) => ({ leaf, title: leaf.getDisplayText(), path: leaf.view && leaf.view.file ? leaf.view.file.path : '' }));
    const ids = new Set(open.map((o) => o.path).filter(Boolean));
    const closed = this.plugin.settings.closed
      .filter((c) => !(c.path && ids.has(c.path)))
      .map((c) => ({ closed: c, title: c.title, path: c.path || '' }));
    return [...open, ...closed].filter((x) => hit(`${x.title} ${x.path}`));
  }

  renderSuggestion(x, el) {
    el.addClass('vt-suggest');
    const icon = el.createSpan({ cls: 'vt-suggest-icon' });
    if (x.leaf) this.plugin.drawIcon(icon, x.leaf);
    else setIcon(icon, x.closed.icon || 'file');
    const body = el.createDiv({ cls: 'vt-suggest-body' });
    body.createDiv({ text: x.title });
    if (x.path && x.path.replace(/\.md$/, '') !== x.title) body.createDiv({ cls: 'vt-suggest-path', text: x.path });
    if (x.closed) el.createSpan({ cls: 'vt-suggest-tag', text: '已关闭' });
  }

  async onChooseSuggestion(x) {
    if (x.leaf) return this.plugin.activate(x.leaf);
    await this.plugin.reopen(x.closed);
  }
}

// Name and colour for a tab group.
class GroupModal extends Modal {
  constructor(plugin, group, onDone) {
    super(plugin.app);
    Object.assign(this, { plugin, group, onDone });
  }

  onOpen() {
    const g = this.group;
    this.titleEl.setText(g.name ? '标签组' : '新标签组');
    this.modalEl.addClass('vt-group-modal');
    const input = this.contentEl.createEl('input', { type: 'text', cls: 'vt-group-name', value: g.name || '', attr: { placeholder: '名字（可以不填）' } });
    const swatches = this.contentEl.createDiv({ cls: 'vt-swatches' });
    let color = g.color || 'blue';
    for (const [c, label] of COLORS) {
      const s = swatches.createEl('button', { cls: `vt-swatch vt-c-${c}`, attr: { 'aria-label': label } });
      s.toggleClass('is-on', c === color);
      s.addEventListener('click', () => {
        color = c;
        swatches.querySelectorAll('.vt-swatch').forEach((x) => x.removeClass('is-on'));
        s.addClass('is-on');
      });
    }
    const go = () => { this.close(); this.onDone({ name: input.value.trim(), color }); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(); } });
    const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
    row.createEl('button', { cls: 'mod-cta', text: '确定' }).addEventListener('click', go);
    window.setTimeout(() => input.focus(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

// --- One strip per window --------------------------------------------------------

class Strip {
  constructor(plugin, root) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.root = root; // rootSplit, or a popout's WorkspaceWindow
    this.rows = new Map(); // leaf id → row element (kept between draws)
    const host = root.containerEl;
    this.doc = host.ownerDocument;
    this.win = this.doc.defaultView;
    host.addClass('vt-host');
    this.el = createDiv({ cls: 'vt-strip' });
    host.parentElement.insertBefore(this.el, host);
    this.panel = this.el.createDiv({ cls: 'vt-panel' });
    this.build();
    this.observers = [];
  }

  get settings() { return this.plugin.settings; }

  button(parent, cls, icon, label, fn) {
    const b = parent.createEl('div', { cls: `vt-btn clickable-icon ${cls}`, attr: { 'aria-label': label, role: 'button', tabindex: '0' } });
    setIcon(b, icon);
    b.addEventListener('click', (e) => { e.preventDefault(); fn(e); });
    return b;
  }

  build() {
    const p = this.panel;
    const top = p.createDiv({ cls: 'vt-top' });
    this.collapseBtn = this.button(top, 'vt-collapse', 'panel-left-close', '收起标签栏', () => this.plugin.setCollapsed(!this.settings.collapsed));
    const sides = top.createDiv({ cls: 'vt-sides' });
    this.button(sides, 'vt-side-left', 'sidebar-left', '左侧栏', () => this.app.workspace.leftSplit.toggle());
    this.button(sides, 'vt-side-right', 'sidebar-right', '右侧栏', () => this.app.workspace.rightSplit.toggle());
    const fixed = p.createDiv({ cls: 'vt-fixed' });
    const row = (icon, text, fn) => {
      const r = fixed.createDiv({ cls: 'vt-row vt-action', attr: { role: 'button', tabindex: '0', 'aria-label': text } });
      setIcon(r.createSpan({ cls: 'vt-icon' }), icon);
      r.createSpan({ cls: 'vt-title', text });
      r.addEventListener('click', fn);
      return r;
    };
    row('layout-list', '标签组', (e) => this.plugin.groupsMenu(e));
    row('search', '搜索标签页', () => new TabSearch(this.plugin).open());
    p.createDiv({ cls: 'vt-divider' });
    this.list = p.createDiv({ cls: 'vt-list' });
    this.list.addEventListener('dragover', (e) => this.dragOver(e));
    this.list.addEventListener('dragleave', (e) => { if (!this.list.contains(e.relatedTarget)) this.clearDrop(); });
    this.list.addEventListener('drop', (e) => this.drop(e));
    const add = p.createDiv({ cls: 'vt-new', attr: { role: 'button', tabindex: '0', 'aria-label': '新标签页 (⌘T)' } });
    setIcon(add.createSpan({ cls: 'vt-icon' }), 'plus');
    add.createSpan({ cls: 'vt-title', text: '新标签页' });
    add.addEventListener('click', () => this.newTab());
    // Collapsed: pointing at it opens it over the page for a moment.
    let timer = 0;
    this.el.addEventListener('mouseenter', () => {
      if (!this.settings.collapsed || !this.settings.hoverExpand) return;
      timer = this.win.setTimeout(() => this.el.addClass('is-peek'), 250);
    });
    this.el.addEventListener('mouseleave', () => {
      this.win.clearTimeout(timer);
      if (!this.el.querySelector('.vt-row.is-drop, .vt-pane.is-drop')) this.el.removeClass('is-peek');
    });
  }

  newTab() {
    const pane = this.panes().find((g) => g.containerEl.hasClass('mod-active')) || this.panes()[0];
    const leaf = pane ? this.app.workspace.createLeafInParent(pane, pane.children.length) : this.app.workspace.getLeaf('tab');
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }

  panes() {
    return panesOf(this.root);
  }

  // Watch Obsidian's (hidden) tab headers: titles, icons, the active tab and pins change there first.
  observe() {
    for (const o of this.observers) o.disconnect();
    this.observers = [];
    for (const pane of this.panes()) {
      const inner = pane.containerEl.querySelector(':scope > .workspace-tab-header-container > .workspace-tab-header-container-inner');
      if (!inner) continue;
      const o = new this.win.MutationObserver(() => this.plugin.drawSoon());
      o.observe(inner, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'src'] });
      this.observers.push(o);
    }
  }

  destroy() {
    for (const o of this.observers) o.disconnect();
    this.el.remove();
    this.root.containerEl.removeClass('vt-host');
  }

  // --- Drawing ---

  draw() {
    const s = this.settings;
    this.el.toggleClass('is-collapsed', !!s.collapsed);
    this.el.style.setProperty('--vt-width', `${s.width}px`);
    this.el.style.setProperty('--vt-collapsed', `${COLLAPSED_W}px`);
    setIcon(this.collapseBtn, s.collapsed ? 'panel-left-open' : 'panel-left-close');
    this.collapseBtn.setAttr('aria-label', s.collapsed ? '展开标签栏' : '收起标签栏');
    const panes = this.panes();
    const active = this.app.workspace.activeLeaf;
    const seen = new Set();
    const frag = this.doc.createDocumentFragment();
    panes.forEach((pane, i) => {
      const sec = frag.createDiv({ cls: 'vt-pane' });
      sec.toggleClass('is-focused', panes.length > 1 && !!active && active.parent === pane);
      sec.toggleClass('is-stacked', !!pane.isStacked);
      sec.vtPane = pane;
      if (i) sec.addClass('has-divider');
      const leaves = pane.children;
      const current = leaves[pane.currentTab];
      const pinned = leaves.filter((l) => l.pinned);
      if (pinned.length) {
        const pins = sec.createDiv({ cls: 'vt-pins' });
        for (const l of pinned) pins.appendChild(this.row(l, current, active, seen, true));
      }
      // Grouped tabs follow their group's header, placed where the group's first tab is.
      const done = new Set();
      for (const l of leaves) {
        if (l.pinned || done.has(l)) continue;
        const g = this.plugin.groupOf(l);
        if (!g) { sec.appendChild(this.row(l, current, active, seen)); continue; }
        const members = leaves.filter((x) => !x.pinned && this.plugin.groupOf(x) === g);
        members.forEach((x) => done.add(x));
        sec.appendChild(this.groupBlock(g, members, current, active, seen, pane));
      }
    });
    this.list.empty();
    this.list.appendChild(frag);
    for (const id of [...this.rows.keys()]) if (!seen.has(id)) this.rows.delete(id);
  }

  groupBlock(g, members, current, active, seen, pane) {
    const box = createDiv({ cls: `vt-group vt-c-${g.color || 'grey'}` });
    box.toggleClass('is-folded', !!g.folded);
    const head = box.createDiv({ cls: 'vt-row vt-group-head', attr: { role: 'button', tabindex: '0', 'aria-expanded': String(!g.folded) } });
    head.vtGroup = g;
    head.vtPane = pane;
    const chip = head.createSpan({ cls: 'vt-group-chip' });
    chip.setText(g.name || (g.folded ? String(members.length) : ''));
    if (!g.name) chip.addClass('is-blank');
    head.createSpan({ cls: 'vt-title vt-group-meta', text: g.folded ? `${members.length} 个标签页` : '' });
    const caret = head.createSpan({ cls: 'vt-caret' });
    setIcon(caret, g.folded ? 'chevron-right' : 'chevron-down');
    head.addEventListener('click', () => this.plugin.updateGroup(g, { folded: !g.folded }));
    head.addEventListener('contextmenu', (e) => { e.preventDefault(); this.plugin.groupMenu(g, members).showAtMouseEvent(e); });
    const body = box.createDiv({ cls: 'vt-group-body' });
    for (const l of members) {
      // A folded group still shows the tab you're on.
      if (g.folded && l !== active && l !== current) { seen.add(l.id); continue; }
      body.appendChild(this.row(l, current, active, seen));
    }
    return box;
  }

  row(leaf, current, active, seen, pin = false) {
    seen.add(leaf.id);
    let r = this.rows.get(leaf.id);
    if (!r) {
      r = createDiv({ cls: 'vt-row vt-tab', attr: { role: 'tab', tabindex: '0', draggable: 'true' } });
      r.vtLeaf = leaf;
      r.createSpan({ cls: 'vt-icon' });
      r.createSpan({ cls: 'vt-title' });
      const x = r.createSpan({ cls: 'vt-close clickable-icon', attr: { 'aria-label': '关闭' } });
      setIcon(x, 'x');
      x.addEventListener('click', (e) => { e.stopPropagation(); this.plugin.close(r.vtLeaf); });
      r.addEventListener('click', () => this.plugin.activate(r.vtLeaf));
      r.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); this.plugin.close(r.vtLeaf); } });
      r.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
      r.addEventListener('contextmenu', (e) => { e.preventDefault(); this.plugin.tabMenu(r.vtLeaf).showAtMouseEvent(e); });
      r.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData(DRAG, r.vtLeaf.id);
        e.dataTransfer.effectAllowed = 'move';
        r.addClass('is-dragging');
        this.plugin.dragging = r.vtLeaf;
      });
      r.addEventListener('dragend', () => { r.removeClass('is-dragging'); this.plugin.dragging = null; this.clearDrop(); this.el.removeClass('is-peek'); });
      this.rows.set(leaf.id, r);
    }
    r.vtLeaf = leaf;
    const title = leaf.getDisplayText() || '新标签页';
    const t = r.querySelector('.vt-title');
    if (t.textContent !== title) t.textContent = title;
    r.setAttr('aria-label', title);
    const sig = this.plugin.iconSig(leaf);
    if (r.dataset.icon !== sig) {
      r.dataset.icon = sig;
      this.plugin.drawIcon(r.querySelector('.vt-icon'), leaf);
    }
    r.toggleClass('is-current', leaf === current);
    r.toggleClass('is-active', leaf === active);
    r.toggleClass('is-pinned', pin);
    r.toggleClass('is-unsaved', !!(leaf.tabHeaderEl && leaf.tabHeaderEl.hasClass('is-unsaved')));
    return r;
  }

  // --- Drag and drop: reorder, move to another pane, into or out of a group ---

  clearDrop() {
    this.el.querySelectorAll('.is-drop, .is-drop-before, .is-drop-after').forEach((x) => x.removeClass('is-drop', 'is-drop-before', 'is-drop-after'));
  }

  target(e) {
    const row = e.target.closest('.vt-row');
    const pane = e.target.closest('.vt-pane');
    if (!pane) return null;
    if (row && row.hasClass('vt-group-head')) return { pane: pane.vtPane, group: row.vtGroup, el: row, mode: 'group' };
    if (row && row.vtLeaf) {
      const r = row.getBoundingClientRect();
      const after = row.hasClass('is-pinned') ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
      return { pane: pane.vtPane, leaf: row.vtLeaf, el: row, mode: after ? 'after' : 'before' };
    }
    return { pane: pane.vtPane, el: pane, mode: 'end' };
  }

  dragOver(e) {
    if (!this.plugin.dragging) return;
    const t = this.target(e);
    if (!t) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    this.clearDrop();
    t.el.addClass(t.mode === 'before' ? 'is-drop-before' : t.mode === 'after' ? 'is-drop-after' : 'is-drop');
  }

  drop(e) {
    const leaf = this.plugin.dragging;
    const t = this.target(e);
    this.clearDrop();
    if (!leaf || !t) return;
    e.preventDefault();
    this.plugin.dropLeaf(leaf, t);
  }
}

// --- The plugin -------------------------------------------------------------------

class VerticalTabsPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.settings.groups = this.settings.groups || [];
    this.settings.closed = this.settings.closed || [];
    this.strips = new Map(); // root → Strip
    this.known = new Map(); // leaf id → { state, title, icon, path, seen }
    this.addSettingTab(new VTSettingTab(this));
    this.addCommand({ id: 'search', name: '搜索标签页', hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'B' }], callback: () => new TabSearch(this).open() });
    this.addCommand({ id: 'collapse', name: '收起 / 展开标签栏', callback: () => this.setCollapsed(!this.settings.collapsed) });
    this.addCommand({ id: 'group', name: '把当前标签页加入新标签组', callback: () => this.newGroup([this.app.workspace.activeLeaf].filter(Boolean)) });
    this.addCommand({ id: 'reopen', name: '重新打开最近关闭的标签页', callback: () => this.settings.closed[0] && this.reopen(this.settings.closed[0]) });
    this.app.workspace.onLayoutReady(() => {
      document.body.addClass('vt-on');
      this.sync();
      this.drawSoon();
      // Groups keep leaf ids; once every window is back, ids that no longer exist are dropped.
      window.setTimeout(() => { this.ready = true; this.track(); }, 3000);
      const soon = () => this.drawSoon();
      this.registerEvent(this.app.workspace.on('layout-change', () => { this.sync(); this.track(); soon(); }));
      this.registerEvent(this.app.workspace.on('active-leaf-change', soon));
      this.registerEvent(this.app.workspace.on('file-open', (f) => { this.autoGroup(f); soon(); }));
      // A popout's tabs arrive a moment after the window does.
      this.registerEvent(this.app.workspace.on('window-open', () => {
        this.sync(); soon();
        for (const ms of [300, 1200]) window.setTimeout(() => { this.sync(); this.drawSoon(); }, ms);
      }));
      this.registerEvent(this.app.workspace.on('window-close', () => { this.sync(); soon(); }));
      this.registerEvent(this.app.vault.on('rename', soon));
      this.registerEvent(this.app.metadataCache.on('changed', (f) => { if (this.allLeaves().some((l) => l.view && l.view.file === f)) soon(); }));
    });
  }

  onunload() {
    for (const s of this.strips.values()) s.destroy();
    this.strips.clear();
    document.body.removeClass('vt-on');
    for (const r of this.roots()) if (r.containerEl.doc) r.containerEl.doc.body.removeClass('vt-on');
  }

  async save() {
    await this.saveData(this.settings);
  }

  roots() {
    return [this.app.workspace.rootSplit, ...(this.app.workspace.floatingSplit ? this.app.workspace.floatingSplit.children : [])].filter(Boolean);
  }

  allLeaves() {
    return this.roots().flatMap((r) => panesOf(r).flatMap((p) => p.children));
  }

  // One strip per window, made and dropped as windows come and go.
  sync() {
    const roots = this.roots();
    for (const [root, s] of [...this.strips]) {
      if (!roots.includes(root) || !s.el.isConnected) { s.destroy(); this.strips.delete(root); }
    }
    for (const r of roots) {
      if (this.strips.has(r) || !r.containerEl || !r.containerEl.parentElement) continue;
      r.containerEl.ownerDocument.body.addClass('vt-on');
      this.strips.set(r, new Strip(this, r));
    }
    for (const s of this.strips.values()) s.observe();
  }

  drawSoon() {
    if (this.frame) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = 0;
      for (const s of this.strips.values()) s.draw();
    });
  }

  // --- Tabs ---

  activate(leaf) {
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    this.app.workspace.revealLeaf && this.app.workspace.revealLeaf(leaf);
  }

  close(leaf) {
    leaf.detach();
  }

  iconSig(leaf) {
    const f = leaf.view && leaf.view.file;
    const fm = f && (this.app.metadataCache.getFileCache(f) || {}).frontmatter;
    if (fm && typeof fm.icon === 'string' && fm.icon.trim()) return `fm:${fm.icon.trim()}`;
    const el = leaf.tabHeaderInnerIconEl;
    return `h:${el ? el.innerHTML.length + el.innerHTML.slice(0, 120) : leaf.view.getIcon()}`;
  }

  // The note's own `icon:` (a lucide name), else whatever Obsidian shows on the tab (file type, site favicon).
  drawIcon(el, leaf) {
    el.empty();
    const f = leaf.view && leaf.view.file;
    const fm = f && (this.app.metadataCache.getFileCache(f) || {}).frontmatter;
    const name = fm && typeof fm.icon === 'string' ? fm.icon.trim().replace(/^lucide-/, '') : '';
    if (name) {
      setIcon(el, name);
      if (el.querySelector('svg')) return;
    }
    const src = leaf.tabHeaderInnerIconEl;
    if (src && src.firstChild) for (const c of src.childNodes) el.appendChild(c.cloneNode(true));
    else setIcon(el, leaf.view.getIcon() || 'file');
  }

  // Remember every tab's state, so a closed one can come back; closed ones go to the front of the list.
  track() {
    const now = new Map();
    for (const l of this.allLeaves()) {
      const f = l.view && l.view.file;
      const prev = this.known.get(l.id);
      let state = null;
      try { state = l.getViewState(); } catch (e) { /* a view that can't say */ }
      now.set(l.id, { state, title: l.getDisplayText(), icon: l.view.getIcon(), path: f ? f.path : '', seen: prev ? prev.seen : Date.now() });
    }
    if (this.ready) {
      let changed = false;
      for (const [id, k] of this.known) {
        if (now.has(id)) continue;
        if (k.state && k.state.type && k.state.type !== 'empty') {
          this.settings.closed = [{ title: k.title, icon: k.icon, path: k.path, state: k.state, at: Date.now() }, ...this.settings.closed.filter((c) => !(c.path && c.path === k.path))].slice(0, MAX_CLOSED);
          changed = true;
        }
      }
      const ids = new Set(now.keys());
      for (const g of this.settings.groups) {
        const n = g.leaves.length;
        g.leaves = g.leaves.filter((id) => ids.has(id));
        if (g.leaves.length !== n) changed = true;
      }
      const left = this.settings.groups.filter((g) => g.leaves.length);
      if (left.length !== this.settings.groups.length) { this.settings.groups = left; changed = true; }
      if (changed) this.save();
    }
    this.known = now;
  }

  async reopen(c) {
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ ...c.state, active: true });
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    this.settings.closed = this.settings.closed.filter((x) => x !== c);
    await this.save();
  }

  async duplicate(leaf) {
    const pane = leaf.parent;
    const copy = this.app.workspace.createLeafInParent(pane, pane.children.indexOf(leaf) + 1);
    await copy.setViewState({ ...leaf.getViewState(), active: true });
    const g = this.groupOf(leaf);
    if (g) { g.leaves.push(copy.id); this.save(); }
    this.activate(copy);
  }

  async splitRight(leaf) {
    const copy = this.app.workspace.createLeafBySplit(leaf, 'vertical');
    await copy.setViewState({ ...leaf.getViewState(), active: true });
    this.activate(copy);
  }

  copyLink(leaf) {
    const v = leaf.view;
    let text = '';
    if (v.file) text = this.app.fileManager.generateMarkdownLink(v.file, '');
    else {
      const st = leaf.getViewState().state || {};
      text = st.url || '';
    }
    if (!text) return new Notice('这个标签页没有可以复制的链接');
    navigator.clipboard.writeText(text);
    new Notice(`已复制：${text}`);
  }

  reveal(leaf) {
    const f = leaf.view && leaf.view.file;
    if (!f) return;
    const fe = this.app.internalPlugins && this.app.internalPlugins.getEnabledPluginById && this.app.internalPlugins.getEnabledPluginById('file-explorer');
    if (fe && fe.revealInFolder) fe.revealInFolder(f);
  }

  // Move a tab to a place in a pane. Inside one pane this only changes the order.
  moveLeaf(leaf, pane, index) {
    const from = leaf.parent;
    if (from === pane) {
      const i = pane.children.indexOf(leaf);
      if (i < index) index--;
      if (i === index) return;
    }
    from.removeChild(leaf);
    pane.insertChild(Math.max(0, Math.min(index, pane.children.length)), leaf);
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    this.app.workspace.requestSaveLayout && this.app.workspace.requestSaveLayout();
    this.app.workspace.trigger('layout-change');
  }

  dropLeaf(leaf, t) {
    const pane = t.pane;
    if (t.mode === 'group') {
      // Into a group: next to its last tab in that pane.
      const members = pane.children.filter((l) => this.groupOf(l) === t.group);
      this.setGroup(leaf, t.group);
      const last = members.filter((l) => l !== leaf).pop();
      if (last) this.moveLeaf(leaf, pane, pane.children.indexOf(last) + 1);
      else if (leaf.parent !== pane) this.moveLeaf(leaf, pane, pane.children.length);
      this.drawSoon();
      return;
    }
    if (t.mode === 'end') {
      if (this.groupOf(leaf)) this.setGroup(leaf, null);
      return this.moveLeaf(leaf, pane, pane.children.length);
    }
    if (t.leaf === leaf) return;
    // Dropped among a group's tabs: it joins that group; elsewhere it leaves its group.
    const g = this.groupOf(t.leaf);
    if (g !== this.groupOf(leaf)) this.setGroup(leaf, g || null);
    if (t.leaf.pinned !== leaf.pinned) leaf.setPinned(t.leaf.pinned);
    const at = pane.children.indexOf(t.leaf) + (t.mode === 'after' ? 1 : 0);
    this.moveLeaf(leaf, pane, at);
    this.drawSoon();
  }

  tabMenu(leaf) {
    const m = new Menu();
    const pane = leaf.parent;
    const tabs = pane.children;
    const i = tabs.indexOf(leaf);
    const item = (title, icon, run) => m.addItem((x) => x.setTitle(title).setIcon(icon).onClick(run));
    item('关闭', 'x', () => this.close(leaf));
    item('关闭其他标签页', 'x-circle', () => tabs.filter((l) => l !== leaf && !l.pinned).forEach((l) => l.detach()));
    item('关闭下方的标签页', 'arrow-down-to-line', () => tabs.slice(i + 1).filter((l) => !l.pinned).forEach((l) => l.detach()));
    m.addSeparator();
    item(leaf.pinned ? '取消固定' : '固定', leaf.pinned ? 'pin-off' : 'pin', () => leaf.togglePinned());
    item('复制标签页', 'copy', () => this.duplicate(leaf));
    item('向右拆分', 'separator-vertical', () => this.splitRight(leaf));
    item('移到新窗口', 'picture-in-picture-2', () => this.app.workspace.moveLeafToPopout(leaf));
    m.addSeparator();
    const g = this.groupOf(leaf);
    // Flat items, not a submenu: this vault uses native menus.
    item('添加到新标签组…', 'layout-list', () => this.newGroup([leaf]));
    for (const og of this.settings.groups) {
      if (og === g) continue;
      item(`添加到「${this.groupName(og)}」`, 'circle', () => this.dropLeaf(leaf, { pane, group: og, mode: 'group' }));
    }
    if (g) item('移出标签组', 'log-out', () => { this.setGroup(leaf, null); this.drawSoon(); });
    m.addSeparator();
    item('复制链接', 'link', () => this.copyLink(leaf));
    if (leaf.view && leaf.view.file) {
      item('在文件列表中显示', 'folder-tree', () => this.reveal(leaf));
      item('在访达中显示', 'folder-open', () => this.app.showInFolder(leaf.view.file.path));
    }
    return m;
  }

  // --- Groups ---

  groupName(g) {
    return g.name || `${(COLORS.find((c) => c[0] === g.color) || COLORS[0])[1]}色组`;
  }

  groupOf(leaf) {
    return this.settings.groups.find((g) => g.leaves.includes(leaf.id)) || null;
  }

  setGroup(leaf, group) {
    for (const g of this.settings.groups) g.leaves = g.leaves.filter((id) => id !== leaf.id);
    if (group) group.leaves.push(leaf.id);
    this.settings.groups = this.settings.groups.filter((g) => g.leaves.length);
    this.save();
  }

  newGroup(leaves, preset = null) {
    if (!leaves.length) return;
    const make = ({ name, color }) => {
      const g = { id: uid(), name, color, folded: false, leaves: [] };
      this.settings.groups.push(g);
      const first = leaves[0];
      for (const l of leaves) this.setGroup(l, g);
      if (!this.settings.groups.includes(g)) this.settings.groups.push(g);
      // Gather them after the first one, like Chrome.
      const pane = first.parent;
      leaves.slice(1).filter((l) => l.parent === pane).forEach((l, k) => this.moveLeaf(l, pane, pane.children.indexOf(first) + 1 + k));
      this.save();
      this.drawSoon();
    };
    if (preset) return make(preset);
    const used = new Set(this.settings.groups.map((g) => g.color));
    new GroupModal(this, { color: (COLORS.find(([c]) => !used.has(c)) || COLORS[1])[0] }, make).open();
  }

  updateGroup(g, patch) {
    Object.assign(g, patch);
    this.save();
    this.drawSoon();
  }

  groupMenu(g, members) {
    const m = new Menu();
    m.addItem((x) => x.setTitle(g.folded ? '展开' : '折叠').setIcon(g.folded ? 'chevron-down' : 'chevron-right').onClick(() => this.updateGroup(g, { folded: !g.folded })));
    m.addItem((x) => x.setTitle('名字和颜色…').setIcon('pencil').onClick(() => new GroupModal(this, g, (v) => this.updateGroup(g, v)).open()));
    m.addItem((x) => x.setTitle('在组里新建标签页').setIcon('plus').onClick(async () => {
      const last = members[members.length - 1];
      const pane = last ? last.parent : this.app.workspace.rootSplit;
      const leaf = this.app.workspace.createLeafInParent(pane, last ? pane.children.indexOf(last) + 1 : 0);
      g.leaves.push(leaf.id);
      this.updateGroup(g, { folded: false });
      this.activate(leaf);
    }));
    m.addSeparator();
    m.addItem((x) => x.setTitle('取消分组').setIcon('ungroup').onClick(() => {
      this.settings.groups = this.settings.groups.filter((y) => y !== g);
      this.save();
      this.drawSoon();
    }));
    m.addItem((x) => x.setTitle('关闭这一组').setIcon('x').onClick(() => {
      const all = this.allLeaves().filter((l) => g.leaves.includes(l.id));
      for (const l of all) l.detach();
    }));
    return m;
  }

  groupsMenu(e) {
    const m = new Menu();
    if (!this.settings.groups.length) m.addItem((x) => x.setTitle('还没有标签组：在标签页上右键 → 添加到标签组').setDisabled(true));
    for (const g of this.settings.groups) {
      m.addItem((x) => x.setTitle(`${this.groupName(g)}（${g.leaves.length}）`).setIcon(g.folded ? 'folder-closed' : 'folder-open').onClick(() => {
        this.updateGroup(g, { folded: false });
        const first = this.allLeaves().find((l) => g.leaves.includes(l.id));
        if (first) this.activate(first);
      }));
    }
    m.addSeparator();
    m.addItem((x) => x.setTitle('把当前标签页加入新标签组').setIcon('plus').onClick(() => this.newGroup([this.app.workspace.activeLeaf].filter(Boolean))));
    m.showAtMouseEvent(e);
  }

  // Optional: a new tab that opens a note in an area folder (1 学习/, 3 生活/ …) joins that area's group.
  autoGroup(file) {
    if (!this.settings.autoGroup || !file) return;
    const leaf = this.app.workspace.activeLeaf;
    const k = leaf && this.known.get(leaf.id);
    if (!leaf || this.groupOf(leaf) || (k && Date.now() - k.seen > 4000)) return;
    const top = file.path.split('/')[0];
    if (!/^\d+\s+\S/.test(top) || !file.path.includes('/')) return;
    const name = top.replace(/^\d+\s+/, '');
    let g = this.settings.groups.find((x) => x.name === name && x.auto);
    if (!g) {
      let h = 0;
      for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      g = { id: uid(), name, color: COLORS[1 + (h % (COLORS.length - 1))][0], folded: false, leaves: [], auto: true };
      this.settings.groups.push(g);
    }
    this.setGroup(leaf, g);
    if (!this.settings.groups.includes(g)) this.settings.groups.push(g);
    this.drawSoon();
  }

  async setCollapsed(on) {
    this.settings.collapsed = on;
    await this.save();
    for (const s of this.strips.values()) s.el.removeClass('is-peek');
    this.drawSoon();
  }
}

class VTSettingTab extends PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    const save = async () => { await this.plugin.save(); this.plugin.drawSoon(); };
    containerEl.empty();
    new Setting(containerEl).setName('收起时，鼠标指上去就展开').setDesc('收起成一列图标时，指针停一下，标签栏就盖在页面上展开，移开就收回。')
      .addToggle((t) => t.setValue(s.hoverExpand).onChange(async (v) => { s.hoverExpand = v; await save(); }));
    new Setting(containerEl).setName('宽度').setDesc('展开时的宽度（像素）。')
      .addSlider((sl) => sl.setLimits(180, 360, 10).setValue(s.width).setDynamicTooltip().onChange(async (v) => { s.width = v; await save(); }));
    new Setting(containerEl).setName('按区域自动分组').setDesc('新开的标签页如果打开 1 学习、3 生活 这类区域文件夹里的笔记，就放进同名的标签组。')
      .addToggle((t) => t.setValue(s.autoGroup).onChange(async (v) => { s.autoGroup = v; await save(); }));
    new Setting(containerEl).setName('最近关闭的标签页').setDesc(`记着 ${s.closed.length} 个，在「搜索标签页」(⌘⇧B) 里可以重新打开。`)
      .addButton((b) => b.setButtonText('清空').onClick(async () => { s.closed = []; await save(); this.display(); }));
  }
}

module.exports = VerticalTabsPlugin;
