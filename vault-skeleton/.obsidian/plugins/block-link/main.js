// 引用段落: ⌘⇧G searches the paragraphs and list items of every other note and inserts a link
// to the chosen block at the cursor. The block gets a ^id if it has none (an existing one is reused).
// Enter: [[Note#^id|Note › Heading]] · ⌘Enter: ![[Note#^id]] (live embed) · ⌥Enter: the text + link.
// No AI calls.

const { Plugin, SuggestModal, MarkdownView, Notice, prepareSimpleSearch } = require('obsidian');

const BLOCK_ID = /\s\^([A-Za-z0-9-]+)\s*$/;
const NAV_ONLY = /^\s*(?:\[\[[^\]\n]+\]\]\s*(?:[·›>|/]\s*)?)+$/;

function newId() {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += abc[Math.floor(Math.random() * abc.length)];
  return s;
}

// Readable one-line text of a block: no list marker, block id, or markup noise.
function plain(text) {
  return text
    .replace(BLOCK_ID, '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?/, '').replace(/^>\s?/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

class Index {
  constructor(app) {
    this.app = app;
    this.files = new Map(); // path → { mtime, blocks }
  }

  // Blocks of one note: { file, line (first), end (last line), text, heads }.
  async blocksOf(file) {
    const hit = this.files.get(file.path);
    if (hit && hit.mtime === file.stat.mtime) return hit.blocks;
    const cache = this.app.metadataCache.getFileCache(file) || {};
    const lines = (await this.app.vault.cachedRead(file)).split('\n');
    const heads = cache.headings || [];
    const headPath = (line) => {
      const stack = [];
      for (const h of heads) {
        if (h.position.start.line > line) break;
        while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
        stack.push(h);
      }
      return stack.map((h) => h.heading.replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2'));
    };
    const blocks = [];
    const add = (start, end) => {
      const raw = lines.slice(start, end + 1).join('\n');
      if (NAV_ONLY.test(raw)) return;
      const text = plain(raw);
      if (text.length < 12) return;
      blocks.push({ file, line: start, end, text, heads: headPath(start), firstRaw: lines[start] });
    };
    for (const s of cache.sections || []) {
      if (s.type === 'paragraph') add(s.position.start.line, s.position.end.line);
    }
    // List items one by one; an item ends where the next item starts.
    const items = (cache.listItems || []).map((li) => li.position);
    items.forEach((p, i) => {
      let end = p.end.line;
      const next = items[i + 1];
      if (next && next.start.line <= end) end = next.start.line - 1;
      add(p.start.line, Math.max(p.start.line, end));
    });
    blocks.sort((a, b) => a.line - b.line);
    this.files.set(file.path, { mtime: file.stat.mtime, blocks });
    return blocks;
  }

  async all(except) {
    const out = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (f === except || f.path.startsWith('.trash/')) continue;
      try { out.push(...(await this.blocksOf(f))); } catch (e) { /* unreadable */ }
    }
    return out;
  }
}

class BlockModal extends SuggestModal {
  constructor(plugin, editor, source, query) {
    super(plugin.app);
    this.plugin = plugin;
    this.editor = editor;
    this.source = source;
    this.blocks = null;
    this.limit = 40;
    this.modalEl.addClass('bl-modal');
    this.setPlaceholder('搜索其他笔记里的段落…');
    this.setInstructions([
      { command: '↵', purpose: '插入链接' },
      { command: '⌘ ↵', purpose: '插入嵌入（实时显示原文）' },
      { command: '⌥ ↵', purpose: '插入原文 + 链接' },
      { command: 'esc', purpose: '取消' },
    ]);
    this.scope.register(['Mod'], 'Enter', (e) => { this.mode = 'embed'; this.chooser.useSelectedItem(e); return false; });
    this.scope.register(['Alt'], 'Enter', (e) => { this.mode = 'quote'; this.chooser.useSelectedItem(e); return false; });
    this.initial = query;
  }

  async onOpen() {
    super.onOpen();
    this.inputEl.value = this.initial || '';
    this.inputEl.select();
    const t = Date.now();
    this.blocks = await this.plugin.index.all(this.source);
    this.plugin.lastIndexMs = Date.now() - t;
    this.inputEl.dispatchEvent(new Event('input'));
  }

  getSuggestions(query) {
    if (!this.blocks) return [];
    const q = query.trim();
    if (!q) return [];
    const search = prepareSimpleSearch(q);
    const out = [];
    for (const b of this.blocks) {
      const r = search(b.text);
      const rn = r ? null : search(`${b.file.basename} ${b.heads.join(' ')} ${b.text}`);
      const m = r || rn;
      if (!m) continue;
      // Text matches beat matches that need the note name or headings.
      out.push({ b, score: m.score + (r ? 0 : -5) });
    }
    out.sort((x, y) => y.score - x.score);
    return out.slice(0, this.limit).map((x) => x.b);
  }

  renderSuggestion(b, el) {
    el.addClass('bl-item');
    const top = el.createDiv({ cls: 'bl-where' });
    top.createSpan({ cls: 'bl-note', text: b.file.basename });
    if (b.heads.length) top.createSpan({ cls: 'bl-heads', text: ` › ${b.heads.join(' › ')}` });
    const q = this.inputEl.value.trim();
    const snip = el.createDiv({ cls: 'bl-snip' });
    const text = b.text.length > 220 ? b.text.slice(0, 220) + '…' : b.text;
    // Bold the first query word where it appears.
    const w = q.split(/\s+/)[0];
    const i = w ? text.toLowerCase().indexOf(w.toLowerCase()) : -1;
    if (i < 0) snip.setText(text);
    else {
      snip.appendText(text.slice(0, i));
      snip.createEl('mark', { text: text.slice(i, i + w.length) });
      snip.appendText(text.slice(i + w.length));
    }
  }

  async onChooseSuggestion(b) {
    const mode = this.mode || 'link';
    try {
      await this.plugin.insert(this.editor, this.source, b, mode);
    } catch (e) {
      new Notice(`没能插入：${e.message}`);
    }
  }
}

class BlockLinkPlugin extends Plugin {
  async onload() {
    this.index = new Index(this.app);
    this.registerEvent(this.app.vault.on('delete', (f) => this.index.files.delete(f.path)));
    this.registerEvent(this.app.vault.on('rename', (f, old) => this.index.files.delete(old)));
    this.addCommand({
      id: 'link-block',
      name: '引用其他笔记的段落（插入链接）',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'g' }],
      editorCallback: (editor, view) => {
        const sel = editor.getSelection();
        const line = editor.getLine(editor.getCursor().line);
        const q = (sel || line).replace(/\[\[[^\]]*\]\]/g, ' ').replace(/[#*_`>$=-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
        new BlockModal(this, editor, view.file, q).open();
      },
    });
  }

  // Ensures the block has a ^id (reusing one it has) and returns it.
  async anchor(b) {
    let id = null;
    await this.app.vault.process(b.file, (data) => {
      const lines = data.split('\n');
      // The note may have changed since it was indexed: find the block's first line again.
      const first = b.firstRaw;
      let start = b.line;
      if (lines[start] !== first) {
        let best = -1;
        lines.forEach((l, i) => { if (l === first && (best < 0 || Math.abs(i - b.line) < Math.abs(best - b.line))) best = i; });
        if (best < 0) throw new Error('这一段刚被改过，请重新搜索');
        start = best;
      }
      const end = start + (b.end - b.line);
      for (let i = start; i <= end; i++) {
        const m = BLOCK_ID.exec(lines[i] || '');
        if (m) { id = m[1]; return data; }
      }
      id = newId();
      lines[end] = `${(lines[end] || '').replace(/\s+$/, '')} ^${id}`;
      return lines.join('\n');
    });
    return id;
  }

  async insert(editor, source, b, mode) {
    const id = await this.anchor(b);
    const alias = [b.file.basename, ...b.heads.slice(-1)].join(' › ');
    const path = source ? source.path : '';
    const link = this.app.fileManager.generateMarkdownLink(b.file, path, `#^${id}`, alias);
    let text;
    if (mode === 'embed') text = `!${this.app.fileManager.generateMarkdownLink(b.file, path, `#^${id}`)}`;
    else if (mode === 'quote') text = `${b.text} (${link})`;
    else text = link;
    editor.replaceSelection(text);
    editor.focus();
  }
}

module.exports = BlockLinkPlugin;
