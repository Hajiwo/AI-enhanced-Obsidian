'use strict';
// 英语词汇本 — quick lookup, word-group notes, FSRS review.
//
// Lookups come from vocab.py (shared with the Raycast commands). It appends
// every result to data/inbox.jsonl; this plugin watches that file and files
// each entry as a `### term` section in one of the word-group notes under
// `1 学习/English/词群/`. Scheduling data (lookups, ⭐, FSRS state) lives in
// this plugin's data.json; the notes hold the content and stay editable.

const obsidian = require('obsidian');
const { Plugin, Modal, Notice, MarkdownRenderer, TFile, normalizePath, PluginSettingTab, Setting } = obsidian;

const ROOT = '1 学习/English';
const GROUP_DIR = ROOT + '/词群';
const INBOX_GROUP = 'Inbox';
const DAY = 86400000;

// ---------- pure helpers (exported for tests) ----------

const keyOf = (term) => String(term || '').toLowerCase().replace(/\s+/g, ' ').trim();
const today = (t) => new Date(t || Date.now()).toISOString().slice(0, 10);

function safeName(name) {
  return String(name || '').replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || INBOX_GROUP;
}

function clip(s, n) {
  s = String(s || '').trim();
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  const i = Math.max(cut.lastIndexOf('；'), cut.lastIndexOf(';'), cut.lastIndexOf('，'));
  return (i > n * 0.5 ? cut.slice(0, i) : cut) + '…';
}

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// Footnote text can't hold "]" unbalanced; keep it simple.
const fn = (s) => oneLine(s).replace(/[[\]]/g, '');

function statsLine(e) {
  const bits = [];
  bits.push((e.pos && e.pos.length ? e.pos.join(' ') : e.kind) || 'word');
  if (e.phon) bits.push('/' + e.phon + '/');
  bits.push((e.lookups || 1) + '×' + (e.star ? ' ⭐' : ''));
  bits.push(e.added ? today(e.added) : today());
  return '*' + bits.join(' · ') + '*';
}

// Markdown body (below the heading and stats line) for a vocab.py result.
function entryBody(type, d) {
  const out = [];
  if (type === 'lookup') {
    const en = d.en || [];
    if (en.length) {
      out.push('- **Meaning:** ' + oneLine(en[0].def));
      for (const s of en.slice(1, 4)) out.push('  - *' + s.pos + '* ' + oneLine(s.def));
    }
    if (d.zh && d.zh.length) {
      out.push('- **中文：** ' + d.zh.slice(0, 3).map((z) => (z.pos ? z.pos + ' ' : '') + clip(z.text, 90)).join('　'));
    }
    for (const x of (d.examples || []).slice(0, 2)) {
      out.push('- *' + oneLine(x.en) + '*' + (x.zh ? ' ^[' + fn(x.zh) + ']' : ''));
    }
  } else {
    if (d.meaning) out.push('- **Meaning:** ' + oneLine(d.meaning));
    if (d.zh) out.push('- **中文：** ' + oneLine(d.zh));
    if (d.input && keyOf(d.input) !== keyOf(d.term)) out.push('- **From:** ' + oneLine(d.input));
    if (d.pattern) out.push('- **Pattern:** `' + oneLine(d.pattern) + '`');
    if (d.key && d.key.length) {
      out.push('- **Key:** ' + d.key.slice(0, 4).map((k) => '*' + oneLine(k.en) + '* — ' + oneLine(k.note)).join('; '));
    }
    for (const x of (d.examples || []).slice(0, 2)) {
      out.push('- *' + oneLine(x.en) + '*' + (x.zh ? ' ^[' + fn(x.zh) + ']' : ''));
    }
    if (d.alt && d.alt.length) out.push('- **Also:** ' + d.alt.map(oneLine).join(' / '));
  }
  return out.join('\n');
}

function entryMarkdown(e, type, d) {
  return '### ' + oneLine(e.term) + '\n' + statsLine(e) + '\n\n' + entryBody(type, d) + '\n';
}

const HEAD = /^(#{1,6})\s+(.*?)\s*$/;

// Line range [start, end) of the `### term` section, or null.
function findSection(lines, term) {
  const k = keyOf(term);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(HEAD);
    if (m && m[1].length === 3 && keyOf(m[2]) === k) {
      let j = i + 1;
      while (j < lines.length) {
        const n = lines[j].match(HEAD);
        if (n && n[1].length <= 3) break;
        j++;
      }
      return { start: i, end: j };
    }
  }
  return null;
}

function appendSection(doc, md) {
  return doc.replace(/\s*$/, '') + '\n\n' + md.replace(/\s*$/, '') + '\n';
}

function setStats(doc, e) {
  const lines = doc.split('\n');
  const r = findSection(lines, e.term);
  if (!r) return null;
  const line = statsLine(e);
  if (r.start + 1 < r.end && /^\*.*\d+×.*\*$/.test(lines[r.start + 1].trim())) lines[r.start + 1] = line;
  else lines.splice(r.start + 1, 0, line);
  return lines.join('\n');
}

function cutSection(doc, term) {
  const lines = doc.split('\n');
  const r = findSection(lines, term);
  if (!r) return null;
  const text = lines.slice(r.start, r.end).join('\n').replace(/\s*$/, '');
  lines.splice(r.start, r.end - r.start);
  return { doc: lines.join('\n').replace(/\n{3,}/g, '\n\n'), text };
}

function sectionsOf(doc) {
  const lines = doc.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(HEAD);
    if (m && m[1].length === 3) {
      const r = findSection(lines.slice(i), m[2]);
      out.push({ term: m[2], text: lines.slice(i, i + r.end).join('\n') });
    }
  }
  return out;
}

function meaningOf(text) {
  const m = String(text || '').match(/\*\*Meaning:\*\*\s*(.*)/);
  return m ? clip(m[1], 80) : '';
}

function groupTemplate(name, blurb) {
  return '---\nenglish-group: true\n---\n[[Home]] · [[English Index]]\n\n' + (blurb ? '*' + blurb + '*\n' : '');
}

function parseJSON(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('AI 没有返回 JSON');
  return JSON.parse(s.slice(a, b + 1));
}

// ---------- FSRS-4.5 ----------

const W = [0.4872, 1.4003, 3.7145, 13.8206, 5.1618, 1.2298, 0.8975, 0.031, 1.6474, 0.1367, 1.0461, 2.1072, 0.0793, 0.3246, 1.587, 0.2272, 2.8755];
const DECAY = -0.5;
const FACTOR = 19 / 81;
const clampD = (d) => Math.min(10, Math.max(1, d));

function retrievability(card, now) {
  if (!card || !card.s) return 0;
  const t = Math.max(0, ((now || Date.now()) - card.last) / DAY);
  return Math.pow(1 + FACTOR * t / card.s, DECAY);
}

// g: 1 again, 2 hard, 3 good, 4 easy. Returns a new card.
function fsrsReview(card, g, now) {
  now = now || Date.now();
  let s;
  let d;
  if (!card || !card.s) {
    s = W[g - 1];
    d = clampD(W[4] - (g - 3) * W[5]);
  } else {
    const r = retrievability(card, now);
    const d0 = W[4];
    d = clampD(W[7] * d0 + (1 - W[7]) * (card.d - W[6] * (g - 3)));
    if (g === 1) {
      s = W[11] * Math.pow(card.d, -W[12]) * (Math.pow(card.s + 1, W[13]) - 1) * Math.exp(W[14] * (1 - r));
      s = Math.min(s, card.s);
    } else {
      s = card.s * (1 + Math.exp(W[8]) * (11 - card.d) * Math.pow(card.s, -W[9]) * (Math.exp(W[10] * (1 - r)) - 1)
        * (g === 2 ? W[15] : 1) * (g === 4 ? W[16] : 1));
    }
  }
  s = Math.max(0.1, s);
  // At 90 % desired retention the FSRS interval equals the stability.
  const due = g === 1 ? now + 10 * 60000 : now + Math.max(1, Math.round(s)) * DAY;
  const c = card || {};
  return {
    s, d, last: now, due, first: c.first || now,
    reps: (c.reps || 0) + 1,
    lapses: (c.lapses || 0) + (g === 1 && c.s ? 1 : 0),
    right: (c.right || 0) + (g >= 3 ? 1 : 0),
  };
}

// Due entries, key words and weakest first, with related words kept together.
function reviewQueue(entries, clusters, now, opts) {
  now = now || Date.now();
  opts = Object.assign({ limit: 40, newLimit: 15 }, opts);
  const due = [];
  const day = new Date(now).toDateString();
  // New words already started today count against the daily limit.
  let fresh = Object.values(entries).filter((e) => e.srs && e.srs.first && new Date(e.srs.first).toDateString() === day).length;
  const list = Object.values(entries).sort((a, b) => (a.added || 0) - (b.added || 0));
  for (const e of list) {
    if (e.srs && e.srs.s) {
      if (e.srs.due <= now) due.push(e);
    } else if (e.star || fresh < opts.newLimit) {
      due.push(e);
      if (!e.star) fresh++;
    }
  }
  const score = (e) => (e.star ? -1 : 0) + (e.srs && e.srs.s ? retrievability(e.srs, now) : 0.5) - (e.lookups || 1) * 0.05;
  due.sort((a, b) => score(a) - score(b));
  const clusterOf = {};
  (clusters || []).forEach((c, i) => c.forEach((t) => { clusterOf[keyOf(t)] = 'c' + i; }));
  const tag = (e) => clusterOf[keyOf(e.term)] || 'g:' + e.group;
  const out = [];
  const used = new Set();
  for (const e of due) {
    if (used.has(e)) continue;
    const t = tag(e);
    for (const f of due) {
      if (!used.has(f) && tag(f) === t) {
        used.add(f);
        out.push(f);
      }
    }
  }
  return out.slice(0, opts.limit);
}

// ---------- prompts ----------

const CLASSIFY_SYSTEM = `You sort English vocabulary into word-group notes.
Given the group list and new entries ("term — meaning"), reply with ONE JSON object
{"term": "Group", ...} using the exact group names. Prefer a topical group
(by meaning) over a form group; use "Phrasal Verbs", "Idioms & Expressions",
"Sentence Patterns" or "Collocations" only when the form is the point.
If nothing fits, invent a short "X & Y" group name.`;

const ORGANIZE_SYSTEM = `You tidy an English learner's vocabulary notes.
You get the groups and every entry as "term | group | meaning".
Reply with ONE JSON object:
{"moves": [{"term": "...", "to": "Group"}],
 "clusters": [["term", "term", ...], ...]}
- moves: only entries clearly in the wrong group or still in "Inbox". Use existing group names;
  a new short "X & Y" name only when several entries need it. Keep moves few.
- clusters: sets of 2-6 strongly related entries (synonyms, antonyms, same root,
  confusable words, same situation) that should be reviewed together. Each term in at most one cluster.
Use the terms exactly as given.`;

// ---------- plugin ----------

const DEFAULTS = {
  python: '/usr/bin/python3',
  model: 'haiku',
  classify: true,
  organizeEvery: 10, // new entries since the last AI tidy-up
  organizeDays: 7,
  dailyNew: 15,
  sessionLimit: 40,
};

class EnglishPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.data = Object.assign({ entries: {}, clusters: [], lastOrganize: 0, sinceOrganize: 0, log: [] }, saved);
    this.settings = Object.assign({}, DEFAULTS, saved.settings);
    this.queue = Promise.resolve();
    this.dashboards = new Set();

    this.addCommand({
      id: 'quick-lookup', name: '快速查词 / AI 翻译',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'D' }],
      callback: () => this.openLookup(),
    });
    this.addCommand({ id: 'review', name: '复习英语词汇', callback: () => this.startReview() });
    this.addCommand({ id: 'organize', name: 'AI 整理词群', callback: () => this.organize(true) });
    this.addCommand({ id: 'ingest', name: '收入 Raycast 查过的词', callback: () => this.ingest() });
    this.addRibbonIcon('languages', '英语：快速查词', () => this.openLookup());

    this.registerMarkdownCodeBlockProcessor('english', (src, el) => this.renderDashboard(el));
    this.addSettingTab(new EnglishSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => {
      this.ingest();
      this.watchInbox();
    });
    this.registerEvent(this.app.vault.on('rename', (f, old) => this.onRename(f, old)));
  }

  onunload() {
    if (this.watcher) this.watcher.close();
  }

  // ----- paths -----
  get dir() {
    return require('path').join(this.app.vault.adapter.getBasePath(), this.manifest.dir);
  }
  get inboxPath() {
    return require('path').join(this.dir, 'data', 'inbox.jsonl');
  }
  groupPath(name) {
    return normalizePath(GROUP_DIR + '/' + safeName(name) + '.md');
  }
  groupNames() {
    const folder = this.app.vault.getAbstractFileByPath(GROUP_DIR);
    if (!folder || !folder.children) return [];
    return folder.children.filter((f) => f instanceof TFile && f.extension === 'md').map((f) => f.basename).sort();
  }

  async save() {
    this.data.settings = this.settings;
    await this.saveData(this.data);
    this.refreshDashboards();
  }

  // ----- vocab.py -----
  runVocab(cmd, text) {
    const { spawn } = require('child_process');
    const path = require('path');
    return new Promise((resolve, reject) => {
      const child = spawn(this.settings.python, [path.join(this.dir, 'vocab.py'), cmd, text, '--json', '--source', 'obsidian']);
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', () => {
        try {
          resolve(JSON.parse(out.trim().split('\n').pop()));
        } catch (e) {
          reject(new Error((err || out).trim().slice(0, 200) || 'vocab.py 没有输出'));
        }
      });
    });
  }

  // One AI call through the 插件管理 plugin (Claude CLI or Gemini, whichever model is set).
  async runClaude(prompt, system) {
    const hub = this.app.plugins.plugins['ai-hub'];
    if (!hub) throw new Error('需要先启用「插件管理（AI 中枢）」插件');
    return (await hub.api.run({ plugin: 'english', model: this.settings.model, system, input: prompt })).text;
  }

  // ----- inbox -----
  watchInbox() {
    const fs = require('fs');
    const path = require('path');
    const dir = path.dirname(this.inboxPath);
    fs.mkdirSync(dir, { recursive: true });
    let t = null;
    try {
      this.watcher = fs.watch(dir, (ev, name) => {
        if (name !== 'inbox.jsonl') return;
        window.clearTimeout(t);
        t = window.setTimeout(() => this.ingest(), 800);
      });
    } catch (e) {
      console.warn('english: cannot watch inbox', e);
    }
  }

  ingest() {
    this.queue = this.queue.then(() => this.ingestNow()).catch((e) => {
      console.error(e);
      new Notice('英语词汇本：' + e.message);
    });
    return this.queue;
  }

  async ingestNow() {
    const fs = require('fs');
    const path = require('path');
    const src = this.inboxPath;
    if (fs.existsSync(src)) fs.renameSync(src, src + '.' + Date.now());
    // Also pick up batches left over from an earlier crash.
    const dir = path.dirname(src);
    const works = fs.readdirSync(dir).filter((n) => /^inbox\.jsonl\.\d+$/.test(n)).sort().map((n) => path.join(dir, n));
    if (!works.length) return;
    const text = works.map((w) => fs.readFileSync(w, 'utf8')).join('\n');
    const recs = text.split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean);
    const fresh = [];
    for (const r of recs) {
      const d = r.data || {};
      const k = keyOf(d.term);
      if (!k) continue;
      const e = this.data.entries[k];
      const pending = fresh.find((f) => f.key === k);
      if (e) await this.relookup(e);
      else if (pending) pending.extra++;
      else fresh.push({ key: k, rec: r, extra: 0 });
    }
    if (fresh.length) await this.fileNew(fresh);
    this.data.log = recs.map((r) => ({ term: (r.data || {}).term, ts: r.ts, source: r.source })).concat(this.data.log).slice(0, 30);
    await this.save();
    for (const w of works) fs.unlinkSync(w);
    if (fresh.length) new Notice('已收入 ' + fresh.length + ' 个新词条');
  }

  async relookup(e) {
    e.lookups = (e.lookups || 1) + 1;
    e.star = true;
    e.lastLookup = Date.now();
    // Looking a word up again means it was forgotten: count a lapse, review soon.
    if (e.srs && e.srs.s) e.srs = Object.assign(fsrsReview(e.srs, 1), { due: Date.now() });
    await this.editEntry(e, (doc) => setStats(doc, e));
  }

  async fileNew(fresh) {
    const groups = this.groupNames().filter((g) => g !== INBOX_GROUP);
    const ask = fresh.filter((f) => !(f.rec.type === 'translate' && f.rec.data.group));
    let picked = {};
    if (ask.length && this.settings.classify && groups.length) {
      const lines = ask.map((f) => {
        const d = f.rec.data;
        const m = (d.en && d.en[0] && d.en[0].def) || (d.zh && d.zh[0] && d.zh[0].text) || '';
        return d.term + ' — ' + clip(m, 80);
      });
      try {
        const out = parseJSON(await this.runClaude('Groups: ' + groups.join('; ') + '\n\nEntries:\n' + lines.join('\n'), CLASSIFY_SYSTEM));
        for (const [t, g] of Object.entries(out)) picked[keyOf(t)] = g;
      } catch (e) {
        console.warn('english: classify failed', e);
      }
    }
    for (const f of fresh) {
      const d = f.rec.data;
      const group = safeName((f.rec.type === 'translate' && d.group) || picked[f.key] || INBOX_GROUP);
      const e = {
        term: d.term, kind: d.kind || 'word', group,
        pos: d.pos || (d.kind && d.kind !== 'word' ? [d.kind] : []), phon: d.phonetic || '',
        added: f.rec.ts || Date.now(), lookups: 1 + f.extra, star: f.extra > 0, srs: null,
      };
      this.data.entries[f.key] = e;
      this.data.sinceOrganize = (this.data.sinceOrganize || 0) + 1;
      await this.writeToGroup(group, entryMarkdown(e, f.rec.type, d));
    }
  }

  async groupFile(name) {
    const p = this.groupPath(name);
    let f = this.app.vault.getAbstractFileByPath(p);
    if (!f) {
      if (!this.app.vault.getAbstractFileByPath(GROUP_DIR)) await this.app.vault.createFolder(GROUP_DIR);
      f = await this.app.vault.create(p, groupTemplate(name));
    }
    return f;
  }

  async writeToGroup(name, md) {
    const f = await this.groupFile(name);
    await this.app.vault.process(f, (doc) => appendSection(doc, md));
  }

  // Find the note that holds the entry (it may have been moved by hand).
  async locate(e) {
    const tryFile = async (f) => (f && findSection((await this.app.vault.read(f)).split('\n'), e.term) ? f : null);
    let f = await tryFile(this.app.vault.getAbstractFileByPath(this.groupPath(e.group)));
    if (f) return f;
    for (const g of this.groupNames()) {
      f = await tryFile(this.app.vault.getAbstractFileByPath(this.groupPath(g)));
      if (f) {
        e.group = g;
        return f;
      }
    }
    return null;
  }

  async editEntry(e, fnc) {
    const f = await this.locate(e);
    if (!f) return false;
    await this.app.vault.process(f, (doc) => fnc(doc) || doc);
    return true;
  }

  async entryText(e) {
    const f = await this.locate(e);
    if (!f) return null;
    const lines = (await this.app.vault.read(f)).split('\n');
    const r = findSection(lines, e.term);
    return { file: f, text: lines.slice(r.start, r.end).join('\n') };
  }

  onRename(f, old) {
    if (!(f instanceof TFile) || !old.startsWith(GROUP_DIR + '/')) return;
    const was = old.slice(GROUP_DIR.length + 1).replace(/\.md$/, '');
    let n = 0;
    for (const e of Object.values(this.data.entries)) {
      if (e.group === was) {
        e.group = f.path.startsWith(GROUP_DIR + '/') ? f.basename : e.group;
        n++;
      }
    }
    if (n) this.save();
  }

  // ----- AI tidy-up -----
  needsOrganize() {
    const inInbox = Object.values(this.data.entries).some((e) => e.group === INBOX_GROUP);
    const n = this.data.sinceOrganize || 0;
    const old = this.data.lastOrganize && Date.now() - this.data.lastOrganize > this.settings.organizeDays * DAY;
    return inInbox || n >= this.settings.organizeEvery || (old && n > 0);
  }

  async organize(manual) {
    const entries = Object.values(this.data.entries);
    if (entries.length < 2) {
      if (manual) new Notice('词条太少，先多查几个词');
      return;
    }
    const notice = new Notice('AI 正在整理词群…', 0);
    try {
      const rows = [];
      for (const g of this.groupNames()) {
        const f = this.app.vault.getAbstractFileByPath(this.groupPath(g));
        for (const s of sectionsOf(await this.app.vault.read(f))) rows.push(s.term + ' | ' + g + ' | ' + meaningOf(s.text));
      }
      const out = parseJSON(await this.runClaude('Groups: ' + this.groupNames().join('; ') + '\n\nEntries:\n' + rows.join('\n'), ORGANIZE_SYSTEM));
      let moved = 0;
      for (const mv of out.moves || []) {
        const e = this.data.entries[keyOf(mv.term)];
        const to = safeName(mv.to);
        if (!e || !mv.to || to === e.group) continue;
        const from = await this.locate(e);
        if (!from) continue;
        let text = null;
        await this.app.vault.process(from, (doc) => {
          const c = cutSection(doc, e.term);
          if (!c) return doc;
          text = c.text;
          return c.doc;
        });
        if (text) {
          await this.writeToGroup(to, text);
          e.group = to;
          moved++;
        }
      }
      const known = (t) => this.data.entries[keyOf(t)];
      this.data.clusters = (out.clusters || []).map((c) => c.filter(known)).filter((c) => c.length > 1);
      this.data.lastOrganize = Date.now();
      this.data.sinceOrganize = 0;
      await this.save();
      notice.hide();
      new Notice('整理完成：移动 ' + moved + ' 条，' + this.data.clusters.length + ' 组关联词');
    } catch (e) {
      notice.hide();
      new Notice('AI 整理失败：' + e.message);
    }
  }

  relatedOf(e) {
    const k = keyOf(e.term);
    const c = (this.data.clusters || []).find((c) => c.some((t) => keyOf(t) === k));
    return c ? c.filter((t) => keyOf(t) !== k) : [];
  }

  async startReview() {
    await this.ingest();
    if (this.needsOrganize()) await this.organize(false);
    const q = reviewQueue(this.data.entries, this.data.clusters, Date.now(), { limit: this.settings.sessionLimit, newLimit: this.settings.dailyNew });
    if (!q.length) {
      new Notice('今天没有要复习的词 🎉');
      return;
    }
    new ReviewModal(this, q).open();
  }

  async grade(e, g) {
    e.srs = fsrsReview(e.srs, g);
    await this.save();
  }

  openLookup() {
    const sel = this.app.workspace.activeEditor && this.app.workspace.activeEditor.editor
      ? this.app.workspace.activeEditor.editor.getSelection() : '';
    new LookupModal(this, oneLine(sel)).open();
  }

  // ----- dashboard -----
  refreshDashboards() {
    for (const el of [...this.dashboards]) {
      if (!el.isConnected) this.dashboards.delete(el);
      else this.renderDashboard(el);
    }
  }

  renderDashboard(el) {
    this.dashboards.add(el);
    el.empty();
    el.addClass('en-dash');
    const now = Date.now();
    const all = Object.values(this.data.entries);
    const q = reviewQueue(this.data.entries, this.data.clusters, now, { limit: 9999, newLimit: this.settings.dailyNew });
    const stars = all.filter((e) => e.star);
    const learned = all.filter((e) => e.srs && e.srs.s >= 21);

    const bar = el.createDiv('en-actions');
    const btn = (label, icon, cb, cls) => {
      const b = bar.createEl('button', { cls: cls || '' });
      obsidian.setIcon(b.createSpan(), icon);
      b.createSpan({ text: label });
      b.onclick = cb;
    };
    btn('查词 ⌘⇧D', 'search', () => this.openLookup());
    btn('复习' + (q.length ? ' · ' + q.length : ''), 'graduation-cap', () => this.startReview(), 'mod-cta');
    btn('AI 整理', 'sparkles', () => this.organize(true));

    const stats = el.createDiv('en-stats');
    const stat = (n, label) => {
      const s = stats.createDiv('en-stat');
      s.createDiv({ cls: 'en-num', text: String(n) });
      s.createDiv({ cls: 'en-label', text: label });
    };
    stat(all.length, '词条');
    stat(q.length, '今日待复习');
    stat(stars.length, '⭐ 重点');
    stat(learned.length, '已掌握');

    const link = (parent, text, path) => {
      const a = parent.createEl('a', { cls: 'internal-link', text });
      a.onclick = (ev) => {
        ev.preventDefault();
        this.app.workspace.openLinkText(path, '', ev.metaKey || ev.ctrlKey);
      };
      return a;
    };

    if (stars.length) {
      el.createEl('h4', { text: '⭐ 重点词' });
      const box = el.createDiv('en-chips');
      for (const e of stars.sort((a, b) => b.lookups - a.lookups).slice(0, 30)) {
        link(box, e.term + ' ' + e.lookups + '×', this.groupPath(e.group) + '#' + e.term).addClass('en-chip');
      }
    }

    if (this.data.log.length) {
      el.createEl('h4', { text: '最近查过' });
      const box = el.createDiv('en-chips');
      const seen = new Set();
      for (const r of this.data.log) {
        const e = this.data.entries[keyOf(r.term)];
        if (!e || seen.has(e)) continue;
        seen.add(e);
        link(box, e.term, this.groupPath(e.group) + '#' + e.term).addClass('en-chip');
        if (seen.size >= 12) break;
      }
    }

    el.createEl('h4', { text: '词群' });
    const grid = el.createDiv('en-groups');
    const count = {};
    for (const e of all) count[e.group] = (count[e.group] || 0) + 1;
    const names = this.groupNames().sort((a, b) => (count[b] || 0) - (count[a] || 0) || a.localeCompare(b));
    for (const g of names) {
      const c = grid.createDiv('en-group' + (count[g] ? '' : ' is-empty'));
      link(c, g, this.groupPath(g));
      c.createSpan({ cls: 'en-count', text: String(count[g] || 0) });
    }
  }
}

// ---------- modals ----------

class LookupModal extends Modal {
  constructor(plugin, text) {
    super(plugin.app);
    this.plugin = plugin;
    this.text = text;
  }

  onOpen() {
    this.modalEl.addClass('en-lookup');
    const { contentEl } = this;
    const input = contentEl.createEl('input', { type: 'text', cls: 'en-input', placeholder: '单词 / 短语 / 句子 / 中文' });
    input.value = this.text || '';
    contentEl.createDiv({ cls: 'en-hint', text: '回车 = 词典　⌘回车 = AI 翻译（句子、短语、中文）' });
    this.out = contentEl.createDiv('en-result');
    input.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' || ev.isComposing) return;
      ev.preventDefault();
      const t = input.value.trim();
      if (t) this.run(ev.metaKey || ev.ctrlKey ? 'translate' : 'lookup', t);
    });
    window.setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  }

  async run(cmd, text) {
    const out = this.out;
    out.empty();
    out.createDiv({ cls: 'en-wait', text: cmd === 'translate' ? 'AI 翻译中…' : '查词中…' });
    let r;
    try {
      r = await this.plugin.runVocab(cmd, text);
    } catch (e) {
      r = { ok: false, error: e.message };
    }
    out.empty();
    if (!r.ok) {
      out.createDiv({ cls: 'en-error', text: r.error + (cmd === 'lookup' ? '（试试 ⌘回车）' : '') });
      return;
    }
    const d = r.data;
    const seen = r.seen;
    const e = { term: d.term, kind: d.kind, pos: d.pos || [d.kind], phon: d.phonetic, lookups: seen ? seen.lookups + 1 : 1, star: !!seen, added: Date.now() };
    if (seen) out.createDiv({ cls: 'en-seen', text: '⭐ 第 ' + e.lookups + ' 次查这个词 — 已标为重点，会更早复习' });
    const md = entryMarkdown(e, r.type, d) + (r.type === 'translate' && d.group && !seen ? '\n→ ' + d.group : '');
    await MarkdownRenderer.render(this.app, md, out.createDiv('markdown-rendered'), '', this.plugin);
    await this.plugin.ingest();
    if (!seen) {
      const k = this.plugin.data.entries[keyOf(d.term)];
      if (k) out.createDiv({ cls: 'en-saved', text: '✓ 已存入 ' + k.group });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

class ReviewModal extends Modal {
  constructor(plugin, queue) {
    super(plugin.app);
    this.plugin = plugin;
    this.queue = queue.slice();
    this.total = queue.length;
    this.done = 0;
    this.again = new Set();
    this.counts = [0, 0, 0, 0];
  }

  onOpen() {
    this.modalEl.addClass('en-review');
    this.scope.register([], ' ', () => (this.reveal ? this.reveal() : undefined, false));
    ['1', '2', '3', '4'].forEach((k) => this.scope.register([], k, () => (this.answer ? this.answer(+k) : undefined, false)));
    this.next();
  }

  async next() {
    const { contentEl } = this;
    contentEl.empty();
    this.reveal = null;
    this.answer = null;
    const e = this.queue.shift();
    if (!e) return this.finish();
    contentEl.createDiv({ cls: 'en-progress', text: this.done + ' / ' + this.total + (this.queue.length ? '' : '') });
    const card = contentEl.createDiv('en-card');
    card.createDiv({ cls: 'en-term', text: e.term + (e.star ? ' ⭐' : '') });
    card.createDiv({ cls: 'en-meta', text: [e.group, e.srs && e.srs.s ? '记忆强度 ' + Math.round(e.srs.s) + ' 天' : '新词'].join(' · ') });
    const rel = this.plugin.relatedOf(e);
    const body = card.createDiv('en-back');
    const btns = contentEl.createDiv('en-buttons');
    const show = btns.createEl('button', { cls: 'mod-cta', text: '显示答案（空格）' });
    this.reveal = async () => {
      this.reveal = null;
      btns.empty();
      const t = await this.plugin.entryText(e);
      const text = t ? t.text.split('\n').slice(1).join('\n') : '*（笔记里找不到这一条）*';
      await MarkdownRenderer.render(this.app, text, body.createDiv('markdown-rendered'), t ? t.file.path : '', this.plugin);
      if (rel.length) body.createDiv({ cls: 'en-related', text: '相关：' + rel.join(' · ') });
      const labels = ['忘了', '模糊', '记得', '很熟'];
      labels.forEach((l, i) => {
        const b = btns.createEl('button', { cls: 'en-g' + (i + 1), text: (i + 1) + ' ' + l });
        b.onclick = () => this.answer(i + 1);
      });
      this.answer = async (g) => {
        this.answer = null;
        this.counts[g - 1]++;
        await this.plugin.grade(e, g);
        if (g === 1 && !this.again.has(e)) {
          this.again.add(e);
          this.queue.push(e); // once more at the end of this session
        } else this.done++;
        this.next();
      };
    };
    show.onclick = () => this.reveal();
  }

  finish() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createDiv({ cls: 'en-term', text: '复习完成 🎉' });
    const [a, h, g, e] = this.counts;
    contentEl.createDiv({ cls: 'en-meta', text: '忘了 ' + a + ' · 模糊 ' + h + ' · 记得 ' + g + ' · 很熟 ' + e });
    const b = contentEl.createDiv('en-buttons').createEl('button', { cls: 'mod-cta', text: '关闭' });
    b.onclick = () => this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class EnglishSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    const save = () => this.plugin.save();
    new Setting(containerEl).setName('AI 模型').setDesc('分类、整理、翻译都用它（翻译在 vocab.py 里固定为 haiku）')
      .addDropdown((d) => {
        const hub = this.app.plugins.plugins['ai-hub'];
        const list = hub ? hub.api.models() : { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus' };
        for (const [k, v] of Object.entries(list)) d.addOption(k, v);
        if (!list[s.model]) d.addOption(s.model, s.model);
        d.setValue(s.model).onChange((v) => { s.model = v; save(); });
      });
    new Setting(containerEl).setName('新词自动分到词群').setDesc('词典查到的新词用一次 AI 调用分类（多个词合成一次）；关掉就先放进 Inbox')
      .addToggle((t) => t.setValue(s.classify).onChange((v) => { s.classify = v; save(); }));
    new Setting(containerEl).setName('攒多少新词后复习前先 AI 整理')
      .addText((t) => t.setValue(String(s.organizeEvery)).onChange((v) => { s.organizeEvery = +v || 10; save(); }));
    new Setting(containerEl).setName('每天最多新词')
      .addText((t) => t.setValue(String(s.dailyNew)).onChange((v) => { s.dailyNew = +v || 15; save(); }));
    new Setting(containerEl).setName('每次复习最多')
      .addText((t) => t.setValue(String(s.sessionLimit)).onChange((v) => { s.sessionLimit = +v || 40; save(); }));
    new Setting(containerEl).setName('python3 路径')
      .addText((t) => t.setValue(s.python).onChange((v) => { s.python = v.trim() || '/usr/bin/python3'; save(); }));
  }
}

module.exports = EnglishPlugin;
Object.assign(module.exports, {
  keyOf, statsLine, entryBody, entryMarkdown, findSection, appendSection, setStats, cutSection, sectionsOf,
  meaningOf, groupTemplate, parseJSON, retrievability, fsrsReview, reviewQueue, safeName, clip,
});
