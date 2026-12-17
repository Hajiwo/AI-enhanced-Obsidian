'use strict';
// 日记助手: a chat panel that writes the diary for you.
//  - Tell it things during the day; each day's chat is saved as a note (对话/YYYY-MM-DD.md).
//  - In the evening (or when asked) it drafts today's diary from that chat plus the vault's activity
//    (titles and one-line gists of notes you touched, today's checkpoints, the Information Hub issue),
//    writes it into writing/2026/M.D 星期X.md with an undo card, and asks one or two follow-ups to merge in.
//  - "我现在有哪些任务？" reads checkpoints, Current work, open items in index notes and recent diaries.
//  - profile.md is a plain note it reads every time; it adds what it learns, visibly, with undo.
// Every model call goes through 插件管理 (ai-hub) api.run, so usage shows there. Plain CommonJS.

const obsidian = require('obsidian');
const { Plugin, ItemView, Notice, TFile, Menu, MarkdownRenderer, PluginSettingTab, Setting, setIcon, normalizePath } = obsidian;

const VIEW = 'diary-assistant-view';
const ID = 'diary-assistant';
const DEFAULTS = {
  diaryFolder: '3 生活/记录与写作/writing/2026',
  folder: '3 生活/记录与写作/日记助手',
  chatModel: 'gemini-3.5-flash',
  draftModel: 'gemini-pro-latest',
  autoDraft: true,
  draftTime: '22:30',
  exclude: '',
  speak: false,
};
const WEEK = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const SECTIONS = ['我', '正在做的事', '人', '习惯', '写日记的偏好'];
const PROFILE_TEMPLATE = `[[Home]] · [[生活 Index]]

这份档案给日记助手看：写日记、回答问题时都会参考。随便改，你的改动优先；它只会在下面添加或删掉整行，每次都在对话里显示，可以撤销。

## 我

## 正在做的事

## 人

## 习惯

## 写日记的偏好
- 第一人称中文，短段落，不加标题，不用列表。
`;
const TASK_RE = /(哪些|什么|多少).{0,6}(任务|事情|事儿|要做|待办|作业|deadline|ddl)|任务清单|待办|\btasks?\b|\btodo\b|\bdeadlines?\b|\bddl\b|(这周|本周|今天|明天).{0,6}(要做|该做|任务)/i;
const DRAFT_RE = /(写|生成|整理|记|更新).{0,4}(今天的|一下)?日记|日记.{0,3}(写|整理)一下|write (my |today'?s )?diary/i;

const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d = new Date()) => d.toLocaleDateString('sv');
const hm = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
const isGemini = (m) => /^gemini/i.test(m || '');

// The JSON object in a model's reply (fences and chatter around it are ignored).
function parseJSON(text) {
  const t = String(text || '').replace(/^```(?:json)?\s*|\s*```$/g, '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { return null; }
}

// Body of a note without front matter.
const body = (text) => text.replace(/^---\n[\s\S]*?\n---\n?/, '');

// [[a|b]] → b, [[a]] → a, **x** → x: for reading aloud.
const plain = (md) => md.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, (m, a) => a.split('/').pop())
  .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`>#]+/g, '').replace(/^\s*[-+]\s+/gm, '').trim();

const CHAT_SYSTEM = `You are 日记助手, the user's diary assistant inside their Obsidian vault. They are a master's student (see the profile).
Talk like a calm, warm friend: short replies, in the language the user writes in (usually Chinese). Ask at most one question at a time.
During the day the user tells you what happened; everything they say is kept and later becomes their diary, so you don't need to write the diary now. Just respond naturally, and if something is unclear (who, where, how they felt) you may ask briefly.
Never invent facts about the user's life. Use the profile, recent diaries and earlier chats only as background.

Reply with one JSON object and nothing else:
{
  "reply": "your answer (Markdown allowed, link notes as [[note name]] only if they appear in the context)",
  "action": "none" | "draft" | "tasks",
  "weather": "",
  "mood": "",
  "profile_add": [{"section": "我|正在做的事|人|习惯|写日记的偏好", "line": "..."}],
  "profile_remove": ["exact line from the profile"]
}
- action "draft": the user wants today's diary written or updated now. "tasks": they ask what they have to do. Otherwise "none".
- weather / mood: only if the user said today's weather or mood in this message, in their words (short, e.g. "阴天", "有点累"). Else "".
- profile_add: at most 3 durable facts the user stated that the profile lacks (a new project, a person and how they call them, a habit, a writing preference). Not one-off events. Usually empty.
- profile_remove: only when the user says something in the profile is no longer true, or asks to remove it. Usually empty.`;

const DRAFT_SYSTEM = `You write the user's diary for them, in Chinese, in their own voice: plain first-person prose, short paragraphs about the day, feelings, people, study and ideas. No headings, no bullet lists, no title, no date line, no summary sentence about "today was meaningful".
Write ONLY what the sources show: what the user said in today's chat, and the notes they worked on today (by title and gist). Never invent events, places, people, feelings or reasons. If something is uncertain, leave it out. The user's words win; keep their phrasing where you can.
Notes they worked on can be mentioned naturally (e.g. "下午在看 Reinforcement Learning 的笔记"), but don't list them all and don't claim they finished something unless the source says so. An Information Hub issue is generated automatically; mention it only if the user said they read it.
If "already_in_diary" has text the user wrote today, don't repeat it; your text is added below theirs.
If "previous_draft" is given, rewrite it into one complete new version that includes the new information (it replaces your previous draft).
Match the user's style from "style_sample" (sentence length, tone, mixed Chinese/English terms).

Reply with one JSON object and nothing else:
{"text": "the diary paragraphs, separated by blank lines", "weather": "", "mood": "", "questions": ["..."]}
- weather / mood: only if the user said them today; else "".
- questions: 0–2 short, specific follow-up questions in Chinese that would make the diary better, about things the sources mention but don't explain (e.g. "今天的分布式系统学得怎么样？"). Not about weather or mood.
- If there is nothing to write about, return "text": "" and one question asking how the day went.`;

const TASKS_SYSTEM = `You find the user's current tasks from their notes. Answer in the language of the question (usually Chinese), as a short Markdown list grouped by urgency when dates are known (overdue / this week / later / no date).
Every item must end with a link to the note it comes from, written exactly as the source's link, e.g. ([[checkpoints]]). Use only tasks that appear in the sources; don't invent tasks or dates. Skip finished items ([x], "done", or clearly past and closed). Keep it under 15 items; mention the next step when the source gives one. Today is given as "today".`;

const MERGE_NOTE = 'The user answered your follow-up questions (see "answers"). Rewrite previous_draft into one complete version that includes the answers.';

const SUMMARY_SYSTEM = 'Summarise this day\'s chat between the user and their diary assistant in 2–3 Chinese sentences: what happened, what they felt or planned. Facts only. Reply with the summary text only.';

class DiaryAssistant extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULTS, saved.settings);
    this.state = Object.assign({ drafts: {}, drafted: {}, asked: {}, weather: {} }, saved.state);
    this.registerView(VIEW, (leaf) => new ChatView(leaf, this));
    this.addRibbonIcon('notebook-pen', '日记助手', () => this.open());
    this.addCommand({ id: 'open', name: '打开日记助手', hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'Y' }], callback: () => this.open() });
    this.addCommand({ id: 'draft', name: '写今天的日记', callback: async () => (await this.open()).draft() });
    this.addCommand({ id: 'tasks', name: '我现在有哪些任务', callback: async () => (await this.open()).send('我现在有哪些任务？') });
    this.addCommand({ id: 'profile', name: '打开日记助手档案', callback: async () => this.app.workspace.getLeaf('tab').openFile(await this.profileFile()) });
    this.addSettingTab(new DiarySettingTab(this.app, this));
    // The evening draft: once a day after draftTime, if Obsidian is open and there's something to write.
    this.registerInterval(window.setInterval(() => this.evening(), 60000));
  }

  async onunload() {
    if (this.rec) try { this.rec.stop(); } catch (e) { /* gone */ }
  }

  async persist() {
    await this.saveData({ settings: this.settings, state: this.state });
  }

  // 插件管理 calls this after changing a model there.
  async save() { await this.persist(); this.views().forEach((v) => v.drawHeader()); }

  views() {
    return this.app.workspace.getLeavesOfType(VIEW).map((l) => l.view).filter((v) => v instanceof ChatView);
  }

  async open() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
    const v = leaf.view;
    if (v && v.focusInput) v.focusInput();
    return v;
  }

  hub() {
    const h = this.app.plugins.plugins['ai-hub'];
    if (!h || !h.api) throw new Error('要先打开「插件管理」插件：所有 AI 调用都经过它');
    return h.api;
  }

  models() {
    let all = {};
    try { all = this.hub().models(); } catch (e) { /* hub off */ }
    const ids = Object.keys(all);
    return ids.filter(isGemini).concat(ids.filter((m) => !isGemini(m))).map((id) => [id, all[id]]);
  }

  async ai(kind, system, input, json = true, model = null) {
    model = model || (kind === 'draft' ? this.settings.draftModel : this.settings.chatModel);
    let r;
    try {
      r = await this.call(kind, system, input, json, model);
    } catch (e) {
      // The diary model out of quota (Pro's free tier is small): write it with the chat model instead.
      if (kind !== 'draft' || model === this.settings.chatModel || !/429|额度/.test(e.message)) throw e;
      r = await this.call(kind, system, input, json, this.settings.chatModel);
      r.note = `${model} 额度用完了，这次用 ${this.settings.chatModel} 写的`;
    }
    return r;
  }

  async call(kind, system, input, json, model) {
    const r = await this.hub().run({
      plugin: ID, model, system, input, timeout: 120000,
      config: Object.assign({ temperature: kind === 'draft' ? 0.6 : 0.7 }, json && isGemini(model) ? { responseMimeType: 'application/json' } : {}),
    });
    return { text: r.text, usage: r.usage || {}, model };
  }

  // --- Folders and files ---

  excluded(path) {
    const list = this.settings.exclude.split('\n').map((s) => s.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
    return list.some((f) => path === f || path.startsWith(f + '/'));
  }

  file(path) {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(path));
    return f instanceof TFile ? f : null;
  }

  async ensureFolder(path) {
    const parts = normalizePath(path).split('/');
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/');
      if (!this.app.vault.getAbstractFileByPath(p)) await this.app.vault.createFolder(p).catch(() => {});
    }
  }

  async profileFile() {
    const path = `${this.settings.folder}/profile.md`;
    let f = this.file(path);
    if (!f) { await this.ensureFolder(this.settings.folder); f = await this.app.vault.create(path, PROFILE_TEMPLATE); }
    return f;
  }

  chatPath(day = dayKey()) {
    return `${this.settings.folder}/对话/${day}.md`;
  }

  // Messages of a day's chat note: "##### 21:05 我" / "##### 21:05 助手" headings, the text below.
  async loadChat(day = dayKey()) {
    const f = this.file(this.chatPath(day));
    if (!f) return [];
    const text = body(await this.app.vault.cachedRead(f));
    const out = [];
    const re = /^##### (\d\d:\d\d) (我|助手)\s*$/gm;
    let m;
    let last = null;
    while ((m = re.exec(text))) {
      if (last) last.text = text.slice(last.end, m.index).trim();
      last = { time: m[1], role: m[2] === '我' ? 'me' : 'ai', end: re.lastIndex };
      out.push(last);
    }
    if (last) last.text = text.slice(last.end).trim();
    return out.map(({ time, role, text: t }) => ({ time, role, text: t }));
  }

  async logChat(role, text, day = dayKey()) {
    const path = this.chatPath(day);
    const entry = `\n##### ${hm()} ${role === 'me' ? '我' : '助手'}\n${text.trim()}\n`;
    const f = this.file(path);
    if (f) return this.app.vault.append(f, entry);
    await this.ensureFolder(`${this.settings.folder}/对话`);
    await this.app.vault.create(path, `---\ndate: ${day}\nsummary: ""\n---\n[[Home]] · [[生活 Index]] · [[profile|日记助手档案]]\n${entry}`);
  }

  // Earlier days' chats as 2–3 sentence summaries, made once per day and kept in the note's front matter.
  async summaries(days = 7) {
    const out = [];
    for (let i = days; i >= 1; i--) {
      const day = dayKey(new Date(Date.now() - i * 864e5));
      const f = this.file(this.chatPath(day));
      if (!f) continue;
      let s = ((this.app.metadataCache.getFileCache(f) || {}).frontmatter || {}).summary;
      if (!s) {
        const msgs = await this.loadChat(day);
        if (!msgs.length) continue;
        try {
          const r = await this.ai('chat', SUMMARY_SYSTEM, msgs.map((m) => `${m.role === 'me' ? '我' : '助手'}: ${clip(m.text, 600)}`).join('\n'), false);
          s = r.text.trim();
          await this.app.fileManager.processFrontMatter(f, (fm) => { fm.summary = s; });
        } catch (e) { continue; }
      }
      out.push({ day, summary: s });
    }
    return out;
  }

  // The diary note of a day: one in the folder whose year/month/day match, else "M.D 星期X.md".
  diaryFor(d = new Date()) {
    const y = String(d.getFullYear()), mo = String(d.getMonth() + 1), da = String(d.getDate());
    const folder = normalizePath(this.settings.diaryFolder);
    const name = `${mo}.${da} ${WEEK[d.getDay()]}`;
    const hit = this.app.vault.getMarkdownFiles().find((f) => {
      if (!f.parent || f.parent.path !== folder) return false;
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
      return String(fm.year) === y && String(fm.month) === mo && String(fm.day) === da;
    });
    return { file: hit || this.file(`${folder}/${name}.md`), path: `${folder}/${name}.md`, y, mo, da, name };
  }

  recentDiaries(n = 3) {
    const folder = normalizePath(this.settings.diaryFolder);
    const parentYear = folder.replace(/\/\d{4}$/, '');
    const list = this.app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(parentYear + '/') && !this.excluded(f.path)).map((f) => {
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
      const tags = [].concat(fm.tags || []).map(String);
      if (!tags.some((t) => /diary/.test(t)) || !fm.year) return null;
      return { f, t: new Date(+fm.year, (+fm.month || 1) - 1, +fm.day || 1).getTime() };
    }).filter(Boolean).sort((a, b) => b.t - a.t);
    return list.slice(0, n).map((x) => x.f);
  }

  // --- What happened in the vault today: titles and one-line gists, never whole notes ---

  async gist(f) {
    const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
    if (typeof fm.description === 'string' && fm.description.trim()) return clip(fm.description.trim(), 80);
    const lines = body(await this.app.vault.cachedRead(f)).split('\n').map((l) => l.trim())
      .filter((l) => l && !/^(\[\[[^\]]+\]\]\s*[·|]?\s*)+$/.test(l) && !/^```|^%%|^!\[\[|^---$|^>\s*\[!/.test(l));
    return clip((lines[0] || '').replace(/^#+\s*/, ''), 80);
  }

  checkpointsFile() {
    const cp = this.app.plugins.plugins.checkpoints;
    return this.file((cp && cp.settings && cp.settings.file) || '3 生活/notes/checkpoints.md');
  }

  async activity(day = dayKey()) {
    const start = new Date(`${day}T00:00:00`).getTime();
    const end = start + 864e5;
    const skip = [this.settings.folder, normalizePath(this.settings.diaryFolder), '7 Information Hub/Journals'];
    const cpf = this.checkpointsFile();
    const touched = this.app.vault.getMarkdownFiles()
      .filter((f) => f.stat.mtime >= start && f.stat.mtime < end && !this.excluded(f.path) && !skip.some((s) => f.path.startsWith(s + '/')) && f !== cpf && !f.path.startsWith('.'))
      .sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, 25);
    const notes = [];
    for (const f of touched) notes.push({ title: f.basename, path: f.path, made: f.stat.ctime >= start, gist: await this.gist(f) });
    // Checkpoints written today, with their topic.
    const checkpoints = [];
    if (cpf && !this.excluded(cpf.path)) {
      const lines = (await this.app.vault.cachedRead(cpf)).split('\n');
      const [y, m, d] = day.split('-');
      const dre = new RegExp(`\\[\\s*${y}\\s*-\\s*${m}\\s*-\\s*${d}\\s*\\]`);
      let topic = '';
      for (let i = 0; i < lines.length; i++) {
        const h = /^#{2,4}\s+(.*)/.exec(lines[i]);
        if (h) { topic = h[1].replace(/\[\[|\]\]/g, '').trim(); continue; }
        if (!dre.test(lines[i])) continue;
        const block = [lines[i]];
        for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++) block.push(lines[j]);
        checkpoints.push({ topic, text: clip(block.join('\n').trim(), 500) });
      }
    }
    // Today's Information Hub issue: its title only.
    let hub = '';
    const jf = this.file(`7 Information Hub/Journals/${day}-Journal.md`);
    if (jf && !this.excluded(jf.path)) hub = ((/^#\s+(.+)$/m.exec(await this.app.vault.cachedRead(jf)) || [])[1] || jf.basename).trim();
    return { notes, checkpoints, hub };
  }

  // --- The diary draft ---

  async buildDraft({ answers } = {}) {
    const day = dayKey();
    const now = new Date();
    const d = this.diaryFor(now);
    const msgs = await this.loadChat(day);
    const act = await this.activity(day);
    const current = d.file ? await this.app.vault.read(d.file) : '';
    const prev = this.state.drafts[day];
    const mine = prev && current.includes(prev) ? prev : '';
    let theirs = body(current).replace(/^\[\[writing\]\]\s*\n\[\[\d{4}\]\]\s*\n?/, '');
    if (mine) theirs = theirs.replace(mine, '');
    theirs = theirs.trim();
    const sample = this.recentDiaries(2).filter((f) => !d.file || f.path !== d.file.path)[0];
    const style = sample ? clip(body(await this.app.vault.cachedRead(sample)).replace(/!\[\[[^\]]+\]\]|\[\[writing\]\]|\[\[\d{4}\]\]/g, '').trim(), 700) : '';
    const profile = await this.app.vault.cachedRead(await this.profileFile());
    const input = {
      today: `${day} ${WEEK[now.getDay()]}`,
      profile: clip(body(profile), 2000),
      todays_chat: msgs.filter((m) => m.role === 'me').map((m) => `${m.time} ${clip(m.text, 800)}`),
      notes_worked_on: act.notes.map((n) => `${n.made ? '新建' : '编辑'}《${n.title}》${n.gist ? '：' + n.gist : ''}`),
      checkpoints_today: act.checkpoints.map((c) => `${c.topic}: ${c.text}`),
      information_hub_issue: act.hub || undefined,
      already_in_diary: theirs ? clip(theirs, 1500) : undefined,
      previous_draft: mine || undefined,
      answers: answers || undefined,
      style_sample: style || undefined,
    };
    const sent = [
      `档案（${body(profile).length} 字）`,
      `今天的对话：你说的 ${input.todays_chat.length} 段`,
      `今天动过的笔记：${act.notes.length} 篇的标题和一句话${act.notes.length ? `（${act.notes.slice(0, 6).map((n) => n.title).join('、')}${act.notes.length > 6 ? ' …' : ''}）` : ''}`,
      `今天的断点：${act.checkpoints.length} 条`,
      act.hub ? `Information Hub 今天的标题` : '',
      theirs ? '你今天已经写的日记（不改，只是避免重复）' : '',
      mine ? '我上一版的草稿' : '',
      sample ? `文风样本：《${sample.basename}》开头 700 字` : '',
    ].filter(Boolean);
    return { day, d, input, sent, mine, current, act, msgs };
  }

  // Write (or rewrite our own part of) today's entry. Returns the card info for the chat.
  async writeDraft(b, out) {
    const { day, d } = b;
    const text = String(out.text || '').trim().replace(/^#+\s.*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    const weather = String(out.weather || this.state.weather[day + ':w'] || '').trim();
    const mood = String(out.mood || this.state.weather[day + ':m'] || '').trim();
    if (!text) return null;
    let file = d.file;
    let before = null;
    if (!file) {
      await this.ensureFolder(this.settings.diaryFolder);
      const yaml = `---\ncover: ""\nyear: "${d.y}"\nmonth: "${d.mo}"\nday: "${d.da}"\ntags:\n  - "#diary"\nweather: ${weather}\nmood: ${mood}\n---\n[[writing]]\n[[${d.y}]]\n`;
      file = await this.app.vault.create(d.path, yaml + text + '\n');
    } else {
      before = await this.app.vault.read(file);
      let next = b.mine && before.includes(b.mine) ? before.replace(b.mine, text) : before.replace(/\s*$/, '') + '\n\n' + text + '\n';
      // Weather and mood only fill empty fields; never overwrite the user's.
      const fill = (s, key, v) => (v ? s.replace(new RegExp(`^(---\\n[\\s\\S]*?^${key}:)[ \\t]*$`, 'm'), `$1 ${v}`) : s);
      next = fill(fill(next, 'weather', weather), 'mood', mood);
      await this.app.vault.modify(file, next);
    }
    this.state.drafts[day] = text;
    this.state.drafted[day] = true;
    await this.persist();
    return { file, before, after: await this.app.vault.read(file), created: !d.file, text };
  }

  async undoWrite(card) {
    const f = card.file;
    if (!f || !this.app.vault.getAbstractFileByPath(f.path)) return '文件已经不在了';
    const now = await this.app.vault.read(f);
    if (now !== card.after) return '这篇之后又改过了，没有撤销（免得丢掉你的改动）';
    if (card.created) await this.app.fileManager.trashFile(f);
    else await this.app.vault.modify(f, card.before);
    if (card.day && card.prevDraft !== undefined) { this.state.drafts[card.day] = card.prevDraft; await this.persist(); }
    return '';
  }

  // --- Tasks: read only ---

  async taskSources() {
    const src = [];
    const link = (f) => `[[${f.basename}]]`;
    const cpf = this.checkpointsFile();
    if (cpf && !this.excluded(cpf.path)) {
      // Per topic: its latest entry with sub-points.
      const lines = body(await this.app.vault.cachedRead(cpf)).split('\n');
      const topics = [];
      let cur = null;
      for (const l of lines) {
        const h = /^#{2,4}\s+(.*)/.exec(l);
        if (h) { cur = { topic: h[1].trim(), lines: [] }; topics.push(cur); continue; }
        if (cur) cur.lines.push(l);
      }
      const parts = [];
      for (const t of topics) {
        const text = t.lines.join('\n');
        const entries = text.split(/\n(?=[-*+]\s)/).filter((e) => e.trim());
        if (!entries.length) continue;
        parts.push(`### ${t.topic}\n${clip(entries[0].trim(), 700)}`);
      }
      if (parts.length) src.push({ name: '断点日志', link: link(cpf), text: clip(parts.join('\n'), 6000) });
    }
    const cw = this.app.plugins.plugins['current-work'];
    const cwf = this.file((cw && cw.settings && cw.settings.file) || 'Current work.md');
    if (cwf && !this.excluded(cwf.path)) src.push({ name: 'Current work', link: link(cwf), text: clip(body(await this.app.vault.cachedRead(cwf)), 3000) });
    // Open "- [ ]" items in index and topic notes.
    const open = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (this.excluded(f.path) || open.length >= 40) continue;
      const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
      if (!fm.index && !fm.topic) continue;
      const items = ((this.app.metadataCache.getFileCache(f) || {}).listItems || []).filter((li) => li.task === ' ');
      if (!items.length) continue;
      const lines = (await this.app.vault.cachedRead(f)).split('\n');
      for (const li of items.slice(0, 8)) open.push(`${lines[li.position.start.line].trim()} — ${link(f)}`);
    }
    if (open.length) src.push({ name: '索引里没勾的事项', link: '', text: open.join('\n') });
    for (const f of this.recentDiaries(3)) src.push({ name: `日记 ${f.basename}`, link: link(f), text: clip(body(await this.app.vault.cachedRead(f)).replace(/!\[\[[^\]]+\]\]/g, ''), 600) });
    return src;
  }
}

// --- The chat panel ---------------------------------------------------------------

class ChatView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.msgs = [];
    this.busy = false;
  }

  getViewType() { return VIEW; }
  getDisplayText() { return '日记助手'; }
  getIcon() { return 'notebook-pen'; }

  get s() { return this.plugin.settings; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('da-view');
    this.head = root.createDiv({ cls: 'da-head' });
    this.list = root.createDiv({ cls: 'da-list' });
    this.foot = root.createDiv({ cls: 'da-foot' });
    this.follow = this.foot.createDiv({ cls: 'da-follow' });
    const chips = this.foot.createDiv({ cls: 'da-chips' });
    const chip = (text, fn) => chips.createEl('button', { cls: 'da-chip', text }).addEventListener('click', fn);
    chip('写今天的日记', () => this.draft());
    chip('现在有哪些任务', () => this.send('我现在有哪些任务？'));
    const row = this.foot.createDiv({ cls: 'da-input-row' });
    this.input = row.createEl('textarea', { cls: 'da-input', attr: { rows: '1', placeholder: '今天怎么样？说说发生了什么…' } });
    this.input.addEventListener('input', () => this.grow());
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.submit(); }
      if (e.key === 'Escape' && this.rec) { e.preventDefault(); this.cancelMic(); }
    });
    this.micBtn = row.createEl('button', { cls: 'clickable-icon da-mic' });
    this.micBtn.addEventListener('click', () => this.toggleMic());
    this.setMic('idle');
    const go = row.createEl('button', { cls: 'clickable-icon da-send', attr: { 'aria-label': '发送 (↵)' } });
    setIcon(go, 'arrow-up');
    go.addEventListener('click', () => this.submit());
    this.drawHeader();
    await this.loadToday();
  }

  async onClose() {
    this.cancelMic();
  }

  drawHeader() {
    const h = this.head;
    if (!h) return;
    h.empty();
    h.createSpan({ cls: 'da-title', text: '日记助手' });
    const sel = h.createEl('select', { cls: 'dropdown da-model', attr: { 'aria-label': '聊天用的模型（写日记的模型在设置里）' } });
    const list = this.plugin.models();
    if (!list.some(([id]) => id === this.s.chatModel)) list.unshift([this.s.chatModel, this.s.chatModel]);
    for (const [id, label] of list) sel.createEl('option', { value: id, text: label });
    sel.value = this.s.chatModel;
    sel.addEventListener('change', async () => { this.s.chatModel = sel.value; await this.plugin.persist(); });
    const spk = h.createEl('button', { cls: 'clickable-icon da-speak', attr: { 'aria-label': this.s.speak ? '朗读回复：开（点一下关掉）' : '朗读回复：关' } });
    spk.toggleClass('is-on', !!this.s.speak);
    setIcon(spk, this.s.speak ? 'volume-2' : 'volume-x');
    spk.addEventListener('click', async () => {
      this.s.speak = !this.s.speak;
      if (!this.s.speak) this.stopSpeaking();
      await this.plugin.persist();
      this.drawHeader();
    });
    const more = h.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': '更多' } });
    setIcon(more, 'more-horizontal');
    more.addEventListener('click', (e) => {
      const m = new Menu();
      m.addItem((i) => i.setTitle('写今天的日记').setIcon('notebook-pen').onClick(() => this.draft()));
      m.addItem((i) => i.setTitle('打开今天的日记').setIcon('book-open').onClick(() => { const d = this.plugin.diaryFor(); if (d.file) this.openFile(d.file); else new Notice('今天还没有日记'); }));
      m.addItem((i) => i.setTitle('打开档案').setIcon('user-round').onClick(async () => this.openFile(await this.plugin.profileFile())));
      m.addItem((i) => i.setTitle('打开今天的对话记录').setIcon('messages-square').onClick(() => { const f = this.plugin.file(this.plugin.chatPath()); if (f) this.openFile(f); else new Notice('今天还没聊过'); }));
      m.addSeparator();
      m.addItem((i) => i.setTitle('设置').setIcon('settings').onClick(() => { this.app.setting.open(); this.app.setting.openTabById(ID); }));
      m.showAtMouseEvent(e);
    });
  }

  focusInput() { window.setTimeout(() => this.input && this.input.focus(), 50); }

  grow() {
    const t = this.input;
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 160) + 'px';
  }

  openFile(f) {
    this.app.workspace.getLeaf('tab').openFile(f);
  }

  async loadToday() {
    this.day = dayKey();
    this.list.empty();
    this.msgs = [];
    const old = await this.plugin.loadChat(this.day);
    if (!old.length) this.hello();
    for (const m of old) this.addMsg(m.role, m.text, { time: m.time, log: false });
    this.drawFollow();
  }

  hello() {
    const el = this.list.createDiv({ cls: 'da-hello' });
    el.createDiv({ cls: 'da-hello-title', text: `${new Date().getMonth() + 1} 月 ${new Date().getDate()} 日，${WEEK[new Date().getDay()]}` });
    el.createDiv({ text: '随时告诉我今天发生了什么，一两句就行。晚上我把它和你今天在笔记里做的事一起写成日记，写进去之前你都能看到、能撤销。' });
  }

  // A message bubble. opts: { time, log, sent, card }.
  addMsg(role, text, opts = {}) {
    const hello = this.list.querySelector('.da-hello');
    if (hello) hello.remove();
    const wrap = this.list.createDiv({ cls: `da-msg da-${role}` });
    const bubble = wrap.createDiv({ cls: 'da-bubble' });
    if (role === 'ai') MarkdownRenderer.render(this.app, text, bubble, this.plugin.chatPath(this.day), this);
    else bubble.setText(text);
    const meta = wrap.createDiv({ cls: 'da-meta' });
    meta.createSpan({ text: opts.time || hm() });
    if (opts.sent && opts.sent.length) {
      const det = wrap.createEl('details', { cls: 'da-sent' });
      det.createEl('summary', { text: `发送给 ${opts.model || ''}：${opts.sent.length} 项` });
      const ul = det.createEl('ul');
      for (const s of opts.sent) ul.createEl('li', { text: s });
    }
    if (opts.card) this.card(wrap, opts.card);
    this.msgs.push({ role, text });
    this.scroll();
    if (opts.log !== false) this.lastLog = this.plugin.logChat(role, opts.logText || text, this.day).catch((e) => console.warn('[diary-assistant] log', e));
    return wrap;
  }

  // A small card for a change in a note: what changed, 打开, 撤销.
  card(parent, c) {
    const el = parent.createDiv({ cls: 'da-card' });
    const top = el.createDiv({ cls: 'da-card-top' });
    setIcon(top.createSpan({ cls: 'da-card-icon' }), c.icon || 'file-pen');
    top.createSpan({ cls: 'da-card-title', text: c.title });
    if (c.lines && c.lines.length) {
      const pre = el.createDiv({ cls: 'da-card-lines' });
      for (const l of c.lines) pre.createDiv({ cls: l.startsWith('−') ? 'is-del' : 'is-add', text: l });
    }
    if (c.preview) el.createDiv({ cls: 'da-card-preview', text: c.preview });
    const btns = el.createDiv({ cls: 'da-card-btns' });
    const open = btns.createEl('button', { text: '打开' });
    open.addEventListener('click', () => this.app.vault.getAbstractFileByPath(c.file.path) && this.openFile(c.file));
    if (c.undo) {
      const u = btns.createEl('button', { text: '撤销' });
      u.addEventListener('click', async () => {
        const why = await c.undo();
        if (why) return new Notice(why, 6000);
        el.addClass('is-undone');
        u.disabled = true;
        u.setText('已撤销');
      });
    }
  }

  scroll() { window.setTimeout(() => { this.list.scrollTop = this.list.scrollHeight; }, 30); }

  thinking(on, text = '想一想…') {
    if (this.wait) { this.wait.remove(); this.wait = null; }
    if (on) { this.wait = this.list.createDiv({ cls: 'da-msg da-ai da-wait' }); this.wait.createDiv({ cls: 'da-bubble', text }); this.scroll(); }
  }

  drawFollow() {
    const f = this.follow;
    f.empty();
    const p = this.pending;
    if (!p || p.day !== dayKey() || !p.questions.length) { f.hide(); return; }
    f.show();
    f.createSpan({ cls: 'da-follow-label', text: '想补一句吗：' });
    f.createSpan({ text: p.questions.join('  ') });
    const x = f.createSpan({ cls: 'da-follow-x clickable-icon', attr: { 'aria-label': '不补了' } });
    setIcon(x, 'x');
    x.addEventListener('click', () => { this.pending = null; this.drawFollow(); });
  }

  submit() {
    const t = this.input.value.trim();
    if (!t || this.busy) return;
    this.input.value = '';
    this.grow();
    this.send(t);
  }

  async run(fn) {
    if (this.busy) return new Notice('上一个还没回完');
    this.busy = true;
    this.containerEl.addClass('is-busy');
    try { await fn(); } catch (e) {
      this.thinking(false);
      this.addMsg('ai', `出错了：${e.message}`, { log: false });
    } finally {
      this.busy = false;
      this.containerEl.removeClass('is-busy');
      this.thinking(false);
    }
  }

  async send(text) {
    if (dayKey() !== this.day) await this.loadToday();
    return this.run(async () => {
      this.addMsg('me', text);
      if (this.pending && this.pending.day === dayKey() && !TASK_RE.test(text) && !DRAFT_RE.test(text)) return this.merge(text);
      if (TASK_RE.test(text)) return this.tasks(text);
      if (DRAFT_RE.test(text)) return this.doDraft();
      return this.chat(text);
    });
  }

  draft() {
    if (dayKey() !== this.day) this.loadToday();
    return this.run(() => this.doDraft());
  }

  speak(md) {
    if (!this.s.speak) return;
    const hv = this.app.plugins.plugins['hajiwo-voice'];
    if (!hv) return new Notice('要朗读，先打开 Hajiwo Voice 插件');
    const text = plain(md);
    if (!text) return;
    hv.stop();
    if (!hv.ws || hv.ws.readyState !== WebSocket.OPEN) {
      hv.queued = { text, view: null };
      if (!hv.child && hv.connect) hv.connect(true);
    } else hv.startReading(text, null);
  }

  stopSpeaking() {
    const hv = this.app.plugins.plugins['hajiwo-voice'];
    if (hv && hv.reading && !hv.reading.view) hv.stop();
  }

  async chat(text) {
    const p = this.plugin;
    this.thinking(true);
    await this.lastLog;
    const profile = body(await this.app.vault.cachedRead(await p.profileFile()));
    const today = await p.loadChat(this.day);
    const sums = await p.summaries(7);
    const diaries = p.recentDiaries(3);
    const dtext = [];
    for (const f of diaries) dtext.push(`《${f.basename}》${clip(body(await this.app.vault.cachedRead(f)).replace(/!\[\[[^\]]+\]\]|\[\[writing\]\]|\[\[\d{4}\]\]/g, '').trim(), 500)}`);
    const now = new Date();
    const history = today.slice(0, -1).slice(-20).map((m) => `${m.time} ${m.role === 'me' ? '我' : '助手'}: ${clip(m.text, 600)}`);
    const input = [
      `<profile>\n${clip(profile, 2500)}\n</profile>`,
      dtext.length ? `<recent_diaries>\n${dtext.join('\n\n')}\n</recent_diaries>` : '',
      sums.length ? `<earlier_chats>\n${sums.map((x) => `${x.day}: ${x.summary}`).join('\n')}\n</earlier_chats>` : '',
      history.length ? `<today_chat>\n${history.join('\n')}\n</today_chat>` : '',
      `<now>${dayKey(now)} ${WEEK[now.getDay()]} ${hm(now)}</now>`,
      `<message>\n${text}\n</message>`,
    ].filter(Boolean).join('\n\n');
    const sent = [`档案（${profile.length} 字）`, diaries.length ? `最近的日记：${diaries.map((f) => f.basename).join('、')}（各前 500 字）` : '', sums.length ? `之前 ${sums.length} 天对话的摘要` : '', history.length ? `今天前面的 ${history.length} 条对话` : '', '这条消息'].filter(Boolean);
    const r = await p.ai('chat', CHAT_SYSTEM, input);
    const out = parseJSON(r.text) || { reply: r.text };
    this.thinking(false);
    if (out.weather) p.state.weather[this.day + ':w'] = String(out.weather);
    if (out.mood) p.state.weather[this.day + ':m'] = String(out.mood);
    await p.persist();
    const reply = String(out.reply || '').trim() || '嗯，记下了。';
    this.addMsg('ai', reply, { sent, model: r.model });
    this.speak(reply);
    await this.profileChanges(out.profile_add, out.profile_remove);
    if (out.action === 'draft') return this.doDraft();
    if (out.action === 'tasks') return this.tasks(text);
  }

  // Lines the model wants added to or removed from the profile: applied at once, shown, undoable.
  async profileChanges(add, remove) {
    add = (Array.isArray(add) ? add : []).filter((a) => a && typeof a.line === 'string' && a.line.trim()).slice(0, 3);
    remove = (Array.isArray(remove) ? remove : []).filter((x) => typeof x === 'string' && x.trim()).slice(0, 3);
    if (!add.length && !remove.length) return;
    const f = await this.plugin.profileFile();
    const before = await this.app.vault.read(f);
    const norm = (s) => s.replace(/^\s*[-*+]\s+/, '').replace(/\s+/g, '').toLowerCase();
    let lines = before.split('\n');
    const shown = [];
    for (const r of remove) {
      const i = lines.findIndex((l) => /^\s*[-*+]\s+/.test(l) && norm(l) === norm(r));
      if (i >= 0) { shown.push('− ' + lines[i].replace(/^\s*[-*+]\s+/, '')); lines.splice(i, 1); }
    }
    for (const a of add) {
      const line = a.line.trim().replace(/^[-*+]\s+/, '');
      if (lines.some((l) => norm(l) === norm(line))) continue;
      const sec = SECTIONS.includes(a.section) ? a.section : '我';
      let h = lines.findIndex((l) => l.trim() === `## ${sec}`);
      if (h < 0) { lines.push('', `## ${sec}`); h = lines.length - 1; }
      let end = h + 1;
      while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
      let at = end;
      while (at > h + 1 && !lines[at - 1].trim()) at--;
      lines.splice(at, 0, `- ${line}`);
      shown.push('+ ' + line);
    }
    if (!shown.length) return;
    const after = lines.join('\n');
    await this.app.vault.modify(f, after);
    const wrap = this.list.lastElementChild;
    this.card(wrap, {
      icon: 'user-round', title: '档案更新了', file: f, lines: shown,
      undo: async () => {
        if ((await this.app.vault.read(f)) !== after) return '档案之后又改过了，没有撤销';
        await this.app.vault.modify(f, before);
        return '';
      },
    });
    this.scroll();
  }

  async doDraft(answers) {
    const p = this.plugin;
    this.thinking(true, answers ? '把你的回答补进日记…' : '在写今天的日记…');
    await this.lastLog;
    const b = await p.buildDraft({ answers });
    if (!b.input.todays_chat.length && !b.act.notes.length && !b.act.checkpoints.length && !answers) {
      this.thinking(false);
      const q = '今天还没有可写的内容：你还没跟我说什么，笔记库里今天也没动静。今天过得怎么样？';
      this.addMsg('ai', q);
      return;
    }
    const sys = answers ? DRAFT_SYSTEM + '\n' + MERGE_NOTE : DRAFT_SYSTEM;
    const r = await p.ai('draft', sys, JSON.stringify(b.input, null, 1));
    const out = parseJSON(r.text);
    this.thinking(false);
    if (!out) throw new Error('模型没有按格式回答，再试一次或换个模型');
    let questions = (Array.isArray(out.questions) ? out.questions : []).filter((q) => typeof q === 'string' && q.trim()).slice(0, 2);
    const prevDraft = p.state.drafts[b.day];
    const w = await p.writeDraft(b, out);
    // Weather and mood: asked once a day, only if nobody said them.
    const fm = w ? ((this.app.metadataCache.getFileCache(w.file) || {}).frontmatter || {}) : {};
    const hasW = (w && /^weather:[ \t]*\S/m.test(w.after)) || out.weather || fm.weather;
    const hasM = (w && /^mood:[ \t]*\S/m.test(w.after)) || out.mood || fm.mood;
    if ((!hasW || !hasM) && !p.state.asked[b.day]) {
      p.state.asked[b.day] = true;
      await p.persist();
      questions = [`今天天气${!hasM ? '和心情' : ''}怎么样？`].concat(questions).slice(0, 2);
      if (hasW && !hasM) questions[0] = '今天心情怎么样？';
    }
    if (!w) {
      this.addMsg('ai', questions[0] || '今天过得怎么样？', { sent: b.sent, model: r.model });
      this.pending = questions.length ? { day: b.day, questions } : null;
      this.drawFollow();
      return;
    }
    const name = w.file.basename;
    if (r.note) b.sent.unshift(r.note);
    const verb = answers ? '补进了' : w.created ? '写好了' : b.mine ? '更新了' : '续写在';
    const msg = `${verb}今天的日记 [[${name}]]${!w.created && !b.mine && !answers ? ' 的末尾，你写的部分没动' : ''}。`;
    this.addMsg('ai', msg, {
      sent: b.sent, model: r.model,
      card: {
        icon: 'notebook-pen', title: `${name}（${w.text.length} 字）`, file: w.file, preview: clip(w.text, 220),
        undo: () => p.undoWrite({ file: w.file, before: w.before, after: w.after, created: w.created, day: b.day, prevDraft }),
      },
    });
    this.speak(w.text);
    // Follow-ups come once, after the first draft; answers don't start another round.
    this.pending = questions.length && !answers ? { day: b.day, questions } : null;
    this.drawFollow();
  }

  async merge(answer) {
    const p = this.pending;
    this.pending = null;
    this.drawFollow();
    // Weather / mood straight from the answer, if it's one of those questions.
    const pl = this.plugin;
    if (p.questions.some((q) => /天气|心情/.test(q))) {
      const r = await pl.ai('chat', 'From the user\'s answer, extract today\'s weather and mood in their words (short Chinese, e.g. "晴", "有点累"). Reply with JSON {"weather":"","mood":""}; empty if not said.', answer);
      const o = parseJSON(r.text) || {};
      if (o.weather) pl.state.weather[p.day + ':w'] = String(o.weather);
      if (o.mood) pl.state.weather[p.day + ':m'] = String(o.mood);
      await pl.persist();
      const d = pl.diaryFor();
      if (d.file) {
        const s = await this.app.vault.read(d.file);
        const fill = (t, key, v) => (v ? t.replace(new RegExp(`^(---\\n[\\s\\S]*?^${key}:)[ \\t]*$`, 'm'), `$1 ${v}`) : t);
        const n = fill(fill(s, 'weather', o.weather), 'mood', o.mood);
        if (n !== s) await this.app.vault.modify(d.file, n);
      }
    }
    return this.doDraft(p.questions.map((q) => `问：${q}`).join('\n') + `\n答：${answer}`);
  }

  async tasks(question) {
    const p = this.plugin;
    this.thinking(true, '在翻你的断点和任务…');
    const src = await p.taskSources();
    const now = new Date();
    const input = `today: ${dayKey(now)} ${WEEK[now.getDay()]}\nquestion: ${question}\n\n` + src.map((s) => `<source name="${s.name}"${s.link ? ` link="${s.link}"` : ''}>\n${s.text}\n</source>`).join('\n\n');
    const r = await p.ai('chat', TASKS_SYSTEM, input, false);
    this.thinking(false);
    const reply = r.text.trim();
    this.addMsg('ai', reply, { sent: src.map((s) => `${s.name}（${s.text.length} 字）`), model: r.model });
    this.speak(reply);
  }

  // --- Voice in: the local Whisper worker of Claude 任务 ---

  setMic(state, tip) {
    const b = this.micBtn;
    b.toggleClass('is-rec', state === 'rec');
    b.disabled = state === 'busy';
    setIcon(b, state === 'rec' ? 'square' : state === 'busy' ? 'loader' : 'mic');
    b.setAttr('aria-label', tip || (state === 'rec' ? '录音中… 再按一次停止（Esc 放弃）' : state === 'busy' ? '识别中…' : '语音输入（本地 Whisper）'));
  }

  async toggleMic() {
    if (this.rec) return this.rec.stop();
    const ct = this.app.plugins.plugins['claude-task'];
    if (!ct || !ct.transcribe) return new Notice('语音输入要用「Claude 任务」插件里的本地 Whisper，先打开它', 8000);
    try { ct.sttWorker(); } catch (e) { return new Notice('语音输入用不了：' + e.message, 8000); }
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
      await this.transcribe(Buffer.from(await new Blob(chunks).arrayBuffer()));
    };
    rec.start();
    this.rec = rec;
    this.setMic('rec');
  }

  async transcribe(bytes) {
    const ct = this.app.plugins.plugins['claude-task'];
    this.setMic('busy', ct.stt && !ct.stt.isReady ? '第一次要加载模型（最多 40 秒）…' : '识别中…');
    try {
      const text = await ct.transcribe(bytes);
      if (text) {
        const t = this.input;
        t.value = (t.value ? t.value.replace(/\s*$/, ' ') : '') + text;
        this.grow();
        t.focus();
      } else new Notice('没听到说话');
    } catch (e) {
      new Notice('语音识别失败：' + e.message, 10000);
    }
    this.setMic('idle');
  }

  cancelMic() {
    if (!this.rec) return;
    this.rec.cancelled = true;
    this.rec.stop();
  }
}

// The evening draft, once a day after the set time.
DiaryAssistant.prototype.evening = async function evening() {
  const s = this.settings;
  if (!s.autoDraft || this.eveningBusy) return;
  const day = dayKey();
  if (this.state.drafted[day]) return;
  const [h, m] = (s.draftTime || '22:30').split(':').map(Number);
  const now = new Date();
  if (now.getHours() * 60 + now.getMinutes() < h * 60 + (m || 0)) return;
  this.eveningBusy = true;
  try {
    const said = (await this.loadChat(day)).some((x) => x.role === 'me');
    const act = said ? null : await this.activity(day);
    if (!said && !act.notes.length && !act.checkpoints.length) return;
    this.state.drafted[day] = 'tried';
    await this.persist();
    const v = await this.open();
    await v.draft();
    new Notice('日记助手：今天的日记写好了，在右边看看');
  } catch (e) {
    console.warn('[diary-assistant] evening', e);
  } finally {
    this.eveningBusy = false;
  }
};

class DiarySettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl: el } = this;
    const p = this.plugin;
    const s = p.settings;
    const save = async () => { await p.persist(); p.views().forEach((v) => v.drawHeader()); };
    el.empty();
    const models = p.models();
    const pick = (name, desc, key) => new Setting(el).setName(name).setDesc(desc).addDropdown((d) => {
      if (!models.some(([id]) => id === s[key])) d.addOption(s[key], s[key]);
      for (const [id, label] of models) d.addOption(id, label);
      d.setValue(s[key]).onChange(async (v) => { s[key] = v; await save(); });
    });
    pick('聊天的模型', '平时聊天、找任务用。Flash 快又省。面板顶上也能换。', 'chatModel');
    pick('写日记的模型', '晚上写日记用，可以选强一点的。', 'draftModel');
    new Setting(el).setName('晚上自动写日记').setDesc('到了这个时间，如果 Obsidian 开着、今天有聊过或笔记有动静，就写今天的日记（一天一次）。')
      .addToggle((t) => t.setValue(s.autoDraft).onChange(async (v) => { s.autoDraft = v; await save(); }))
      .addText((t) => t.setPlaceholder('22:30').setValue(s.draftTime).onChange(async (v) => { if (/^\d{1,2}:\d{2}$/.test(v.trim())) { s.draftTime = v.trim(); await save(); } }));
    new Setting(el).setName('日记文件夹').setDesc('今天的日记写在这里，名字像「12.12 星期六.md」。')
      .addText((t) => t.setValue(s.diaryFolder).onChange(async (v) => { s.diaryFolder = normalizePath(v.trim() || DEFAULTS.diaryFolder); await save(); }));
    new Setting(el).setName('助手的文件夹').setDesc('档案 profile.md 和每天的对话记录（对话/）放在这里。')
      .addText((t) => t.setValue(s.folder).onChange(async (v) => { s.folder = normalizePath(v.trim() || DEFAULTS.folder); await save(); }));
    new Setting(el).setName('不许读的文件夹').setDesc('发给模型的内容都会到 Google（或你选的服务）。这里列出的文件夹（一行一个，比如 3 生活/随手记）它永远不读，也不会出现在笔记标题里。')
      .addTextArea((t) => { t.setValue(s.exclude).onChange(async (v) => { s.exclude = v; await save(); }); t.inputEl.rows = 4; t.inputEl.addClass('da-exclude'); });
    new Setting(el).setName('朗读回复').setDesc('用 Hajiwo Voice 读出回复。面板顶上的喇叭也能开关。')
      .addToggle((t) => t.setValue(s.speak).onChange(async (v) => { s.speak = v; await save(); }));
  }
}

module.exports = DiaryAssistant;
module.exports.parseJSON = parseJSON;
module.exports.plain = plain;
