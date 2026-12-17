'use strict';

// 侧栏批注 — questions and notes about a passage live in the right sidebar
// instead of cluttering the note.
//
// The note only gets a small anchor: an aliased link to a block in the
// companion note "<name> 批注.md" next to it, so the text still reads normally
// and the link keeps working without the plugin:
//   selected text  →  [[论文 批注#^q3f2|selected text]]
//   empty line     →  [[论文 批注#^q3f2|💬]]
// The companion note holds one callout per annotation, in document order:
//   > [!question] 权重 λ 是怎么定的？
//   > notes, answers…
//   ^q3f2
// Status lives in the callout metadata: [!question] is open,
// [!question|已回答] has an answer waiting to be read, [!question|已解决] is done.
// That makes every open question one grep away: ^> \[!question\]
//
// On desktop, open questions can be sent to the Claude Code CLI (`claude -p`)
// with no tools and a short system prompt, so a call carries only the
// question and a few lines around its marker; the answer goes back into the card.
//
// Plain CommonJS so it runs without a build step.

const obsidian = require('obsidian');
const {
  Plugin, ItemView, PluginSettingTab, Setting, Notice, MarkdownView, MarkdownRenderer, Component, Menu,
  Modal, TFile, TFolder, setIcon, normalizePath, debounce, renderMath, finishRenderMath, Platform,
  editorInfoField, editorLivePreviewField,
} = obsidian;
const { ViewPlugin, Decoration, WidgetType } = require('@codemirror/view');
const { Prec } = require('@codemirror/state');

const VIEW_TYPE = 'margin-notes';
const ICON_ALIAS = '💬';
const ANSWERED = '已回答';
const RESOLVED = '已解决';
const TYPES = {
  question: { label: '问题', icon: 'circle-help', placeholder: '哪里不懂？' },
  idea: { label: '想法', icon: 'lightbulb', placeholder: '想到了什么？' },
  note: { label: '笔记', icon: 'pencil', placeholder: '记点什么…' },
};
const STATUS_LABEL = { '': '未解决', [ANSWERED]: ANSWERED, [RESOLVED]: RESOLVED };
const DEFAULT_SETTINGS = {
  suffix: ' 批注', folder: '', defaultType: 'question', filter: 'all',
  claudePath: '', model: 'sonnet', contextLines: 3, recentInstructions: [], outputMode: 'auto',
  generations: {}, // callout key -> { prompt, kind, file } of a Claude result, for ↻ 重新生成
};
const GEN_KEEP = 40;
// Quick picks in the ⌘⇧K instruction box; recent custom instructions are added after them.
const PRESET_INSTRUCTIONS = ['动画图解', '交互演示', '3D 演示', 'Manim 动画', '重新整理', '总结', '列出要点', '改写得更通顺', '翻译成英文'];
// Instructions that ask for a step-by-step ```anim``` illustration, or an interactive
// ```sandbox``` demo (both rendered by the 交互沙盒 plugin). Checked in that order.
const MANIM_RE = /manim|视频|影片|video/i;
const ANIM_RE = /动画|图解|anim|illustrat/i;
const SANDBOX_RE = /交互|演示|模拟|可视化|沙盒|3d|三维|立体|sandbox|simulat|interactive|demo/i;
const MODELS = { haiku: 'Haiku（最省）', sonnet: 'Sonnet（默认）', opus: 'Opus（最强）' };
// Model choices come from the 插件管理 plugin: Claude's, plus Gemini's when a key is saved.
function addModelOptions(app, d, current) {
  const hub = app.plugins.plugins['ai-hub'];
  const list = hub ? hub.api.models() : MODELS;
  for (const [k, v] of Object.entries(list)) d.addOption(k, v);
  if (current && !list[current]) d.addOption(current, current);
}

// [[target#^id|alias]], not an ![[embed]].
const ANCHOR_RE = /(?<!!)\[\[([^\[\]|#\n]+)#\^([A-Za-z0-9-]+)\|([^\[\]\n]+?)\]\]/g;
const CALLOUT_RE = /^>\s*\[!([\w-]+)(?:\|([^\]]*))?\][+-]?[ \t]*(.*)$/;
const ID_LINE_RE = /^\^([A-Za-z0-9-]+)\s*$/;

// ---------------------------------------------------------------------------
// Syntax (pure functions, no Obsidian APIs)

const apply = (doc, p) => doc.slice(0, p.from) + p.insert + doc.slice(p.to);
const isIconAlias = (alias) => alias.replace(/️/g, '').trim() === ICON_ALIAS;
const typeOf = (type) => (TYPES[type] ? type : 'note');

function isCompanionName(target, suffix) {
  const base = target.trim().split('/').pop().replace(/\.md$/i, '');
  return !!suffix && base.length > suffix.length && base.endsWith(suffix);
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;

// Ranges of a text that are code or front matter, where links are only text.
function codeRanges(text) {
  const ranges = [];
  let o = 0;
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 3);
    o = end < 0 ? text.length : text.indexOf('\n', end + 4) + 1 || text.length;
    ranges.push([0, o]);
  }
  let fence = null;
  let start = 0;
  for (const l of text.slice(o).split('\n')) {
    const m = FENCE_RE.exec(l);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) {
        ranges.push([start, o + l.length]);
        fence = null;
      }
    } else if (m) {
      fence = m[1];
      start = o;
    } else {
      for (const c of l.matchAll(/(`+)[^`\n]+?\1/g)) ranges.push([o + c.index, o + c.index + c[0].length]);
    }
    o += l.length + 1;
  }
  if (fence) ranges.push([start, text.length]);
  return ranges;
}

// Line numbers (1-based) inside fenced code or front matter of a CodeMirror doc.
function codeLines(doc) {
  const lines = new Set();
  let fence = null;
  let i = 1;
  if (doc.lines > 1 && doc.line(1).text === '---') {
    for (; i <= doc.lines; i++) {
      lines.add(i);
      if (i > 1 && doc.line(i).text === '---') break;
    }
    i++;
  }
  for (; i <= doc.lines; i++) {
    const m = FENCE_RE.exec(doc.line(i).text);
    if (fence) {
      lines.add(i);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
    } else if (m) {
      fence = m[1];
      lines.add(i);
    }
  }
  return lines;
}

const inRanges = (ranges, from, to) => ranges.some(([a, b]) => from < b && to > a);

// Anchors in a text, with absolute offsets; links in code don't count.
function findAnchors(text, suffix) {
  const anchors = [];
  const code = codeRanges(text);
  for (const m of text.matchAll(ANCHOR_RE)) {
    if (!isCompanionName(m[1], suffix)) continue;
    const to = m.index + m[0].length;
    if (inRanges(code, m.index, to)) continue;
    anchors.push({ from: m.index, to, target: m[1], id: m[2], text: m[3], icon: isIconAlias(m[3]), textFrom: to - 2 - m[3].length });
  }
  return anchors;
}

// Where adding an annotation for this selection goes:
//   { existing: anchor }             the cursor is on an annotation already
//   { from, to, text, icon: false }  wrap the selected text
//   { from, to, icon: true }         a 💬 at the cursor (or the end of a multi-line selection)
//   { error }
// Inline spans text can't be inserted into: math, inline code, links, footnotes.
const SPAN_RE = /\$\$[\s\S]*?\$\$|\$(?=\S)[^$\n]*?[^\s\\]\$|\$[^$\s]\$|`[^`\n]+`|\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)|\^\[[^\]\n]*\]/g;
function spanAt(doc, pos) {
  SPAN_RE.lastIndex = 0;
  for (let m; (m = SPAN_RE.exec(doc)); ) {
    if (m.index >= pos) return null;
    if (pos < m.index + m[0].length) return { from: m.index, to: m.index + m[0].length };
  }
  return null;
}
// Where a sidenote for text ending at `pos` can go: after the span `pos` falls in.
function safeInsertPos(doc, pos) {
  for (let i = 0; i < 5; i++) {
    const sp = spanAt(doc, pos);
    if (!sp || sp.to === pos) return pos;
    pos = sp.to;
  }
  return pos;
}

function planAnchor(doc, from, to, suffix) {
  const anchors = findAnchors(doc, suffix);
  const hit = anchors.find((a) => from >= a.from && to <= a.to);
  if (hit) return { existing: hit };
  if (codeRanges(doc).some(([s, e]) => from > s && from < e) || (from === 0 && doc.startsWith('---\n'))) return { error: '代码和属性区里不能加批注' };
  if (from !== to && doc.slice(from, to).includes('\n')) return { from: to, to, icon: true };
  // Inside a formula, code or link: a 💬 right after it instead of a link around the text.
  const inSpan = spanAt(doc, from + 1 > to ? from : from + 1) || spanAt(doc, to - 1 < from ? to : to - 1);
  if (inSpan && (inSpan.from < from || inSpan.to > to) && !(inSpan.from === from && inSpan.to === to)) {
    const at = safeInsertPos(doc, inSpan.to);
    return { from: at, to: at, icon: true };
  }
  if (from !== to) {
    // Leave surrounding spaces outside the link.
    while (from < to && /\s/.test(doc[from])) from++;
    while (to > from && /\s/.test(doc[to - 1])) to--;
    const text = doc.slice(from, to);
    if (!text) return { error: '选中的只有空白' };
    if (/\[\[|\]\]|\|/.test(text)) return { error: '选中的文字里有链接或 |；不选文字直接按快捷键，可以在光标处插一个 💬' };
    if ((text.match(/\$/g) || []).length % 2) return { error: '选区把行内公式切开了，选完整的 $…$' };
    if (anchors.some((a) => from < a.to && to > a.from)) return { error: '选中的文字和已有的批注重叠了' };
    return { from, to, text, icon: false };
  }
  return { from, to, icon: true };
}

function anchorInsert(doc, plan, linktext, id) {
  if (!plan.icon) return { from: plan.from, to: plan.to, insert: `[[${linktext}#^${id}|${plan.text}]]` };
  const space = plan.from > 0 && !/\s/.test(doc[plan.from - 1]) ? ' ' : '';
  return { from: plan.from, to: plan.from, insert: `${space}[[${linktext}#^${id}|${ICON_ALIAS}]]` };
}

// Removing an anchor keeps its text; a 💬 goes with the space before it, or
// with its whole line if it stood alone.
function planRemoveAnchor(doc, a) {
  if (!a.icon) return { from: a.from, to: a.to, insert: a.text };
  const ls = doc.lastIndexOf('\n', a.from - 1) + 1;
  let le = doc.indexOf('\n', a.to);
  if (le < 0) le = doc.length;
  if (!doc.slice(ls, a.from).trim() && !doc.slice(a.to, le).trim()) {
    if (le < doc.length) return { from: ls, to: le + 1, insert: '' };
    return { from: Math.max(0, ls - 1), to: le, insert: '' };
  }
  const from = a.from > 0 && doc[a.from - 1] === ' ' ? a.from - 1 : a.from;
  return { from, to: a.to, insert: '' };
}

// Annotations in a companion note. from/to cover the callout through its ^id line.
function parseCompanion(doc) {
  const lines = doc.split('\n');
  const starts = [];
  let o = 0;
  for (const l of lines) {
    starts.push(o);
    o += l.length + 1;
  }
  const entries = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const f = FENCE_RE.exec(lines[i]);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    const m = CALLOUT_RE.exec(lines[i]);
    if (!m) continue;
    let j = i + 1;
    while (j < lines.length && lines[j].startsWith('>')) j++;
    const idLine = j < lines.length ? ID_LINE_RE.exec(lines[j].trim()) : null;
    const first = i;
    i = j - 1;
    if (!idLine) continue;
    i = j;
    const body = lines.slice(first + 1, j).map((l) => l.replace(/^> ?/, ''));
    while (body.length && !body[0].trim()) body.shift();
    while (body.length && !body[body.length - 1].trim()) body.pop();
    const meta = (m[2] || '').split('|').map((s) => s.trim()).filter(Boolean);
    const status = meta.includes(RESOLVED) ? RESOLVED : meta.includes(ANSWERED) ? ANSWERED : '';
    entries.push({
      id: idLine[1],
      type: m[1].toLowerCase(),
      status,
      meta: meta.filter((s) => s !== RESOLVED && s !== ANSWERED),
      title: m[3].trim(),
      body: body.join('\n'),
      from: starts[first],
      to: starts[j] + lines[j].length,
    });
  }
  return entries;
}

function serializeEntry(e) {
  const meta = (e.meta || []).concat(e.status ? [e.status] : []);
  const title = (e.title || '').replace(/\s*\n\s*/g, ' ').trim();
  const head = `> [!${e.type}${meta.length ? '|' + meta.join('|') : ''}]${title ? ' ' + title : ''}`;
  const body = e.body ? e.body.split('\n').map((l) => (l.trim() ? '> ' + l : '>')) : [];
  return [head, ...body, '^' + e.id].join('\n');
}

// Write an entry: replace it in place, or insert a new one before the first
// entry whose anchor comes later in the source (`order` = anchor ids in source order).
function planUpsert(doc, entry, order) {
  const entries = parseCompanion(doc);
  const text = serializeEntry(entry);
  const old = entries.find((e) => e.id === entry.id);
  if (old) return { from: old.from, to: old.to, insert: text };
  const rank = new Map((order || []).map((id, i) => [id, i]));
  const mine = rank.has(entry.id) ? rank.get(entry.id) : Infinity;
  const next = entries.find((e) => rank.has(e.id) && rank.get(e.id) > mine);
  if (next) return { from: next.from, to: next.from, insert: text + '\n\n' };
  const end = doc.replace(/\s+$/, '').length;
  return { from: end, to: doc.length, insert: (end ? '\n\n' : '') + text + '\n' };
}

function planDeleteEntry(doc, id) {
  const e = parseCompanion(doc).find((x) => x.id === id);
  if (!e) return null;
  let from = e.from;
  let to = e.to;
  if (doc[to] === '\n') to++;
  if (doc[to] === '\n') to++;
  else if (to >= doc.length) while (from > 0 && doc[from - 1] === '\n') from--;
  return { from, to, insert: '' };
}

function newId(taken) {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  for (;;) {
    let id = '';
    for (let i = 0; i < 4; i++) id += chars[Math.floor(Math.random() * chars.length)];
    if (!taken.has(id)) return id;
  }
}

const stripMarkup = (s) => s
  .replace(/(?<!!)\[\[[^\[\]|]*\|([^\[\]]*)\]\]/g, (m, t) => (isIconAlias(t) ? '' : t))
  .replace(/!?\[\[([^\[\]]*)\]\]/g, '$1')
  .replace(/^\s*(?:#{1,6}\s|>\s?(?:\[![^\]]*\][+-]?)?|[-*+]\s|\d+[.)]\s)+/, '')
  .replace(/\*\*|__|==/g, '')
  .trim();

// What an anchor refers to, for the card: its text, or for a 💬 the rest of
// its line (or the nearest non-empty line above).
function anchorLabel(doc, a) {
  if (!a.icon) return a.text;
  const ls = doc.lastIndexOf('\n', a.from - 1) + 1;
  let le = doc.indexOf('\n', a.to);
  if (le < 0) le = doc.length;
  let text = stripMarkup(doc.slice(ls, a.from) + doc.slice(a.to, le));
  for (let end = ls - 1; !text && end > 0;) {
    const start = doc.lastIndexOf('\n', end - 1) + 1;
    text = stripMarkup(doc.slice(start, end));
    end = start - 1;
  }
  return text.length > 80 ? text.slice(0, 78) + '…' : text;
}

// Text with $inline math$ rendered.
function renderInline(el, text) {
  let last = 0;
  let math = false;
  for (const m of text.matchAll(/\$([^$\n]+)\$/g)) {
    el.appendText(text.slice(last, m.index));
    el.appendChild(renderMath(m[1], false));
    last = m.index + m[0].length;
    math = true;
  }
  el.appendText(text.slice(last));
  if (math) finishRenderMath();
}

// ---------------------------------------------------------------------------
// Asking Claude (pure parts)

const CLAUDE_TIMEOUT = 180000;
// Shared by every prompt: English by default, Chinese footnotes where a sentence is hard.
const LANGUAGE_RULES = [
  '- Write in English, even when the note, the question or the instruction is in Chinese. Use Chinese only when the user explicitly asks for it (e.g. "用中文", "in Chinese", "翻译成中文").',
  '- After a sentence a Chinese-speaking student would likely find hard (dense technical phrasing, idioms, long nested clauses, a new term), add an Obsidian inline footnote with a short Chinese explanation: ^[中文解释]. Use them sparingly, only where they help, and never inside tables, code, formulas or link text.',
  '- Footnotes are shown as sidenotes beside the line in the right margin, so keep each one short (one or two sentences) and use them for asides (a Chinese explanation, what a symbol means, a quick intuition), not for the main point.',
];
// ---------------------------------------------------------------------------
// Note regulation: the student's own style rules in "claude note regulation.md"
// at the vault root replace the built-in style rules when the file exists.
const REGULATION_PATH = 'claude note regulation.md';
function regulationText(doc) {
  const lines = String(doc || '').replace(/^---\n[\s\S]*?\n---\n?/, '')
    .replace(/%%[\s\S]*?%%/g, '').replace(/<!--[\s\S]*?-->/g, '').split('\n');
  let i = 0; // skip nav links, blank lines and the intro callout before the rules
  while (i < lines.length && (/^\s*$/.test(lines[i]) || /^\s*>/.test(lines[i]) || /^\s*(?:\[\[[^\]]*\]\]\s*[·,|]?\s*)+$/.test(lines[i]))) i++;
  return lines.slice(i).join('\n').trim();
}
async function loadRegulation(app) {
  try {
    const f = app.vault.getAbstractFileByPath(REGULATION_PATH);
    return f ? regulationText(await app.vault.read(f)) : '';
  } catch (e) { return ''; }
}
const regulationBlock = (reg, scope) => `\n\nNote regulation — the student's own rules for how notes look. Follow them${scope ? ` (${scope})` : ''}; they override any example note:\n${reg}`;

const SYSTEM_PROMPT = [
  'You answer questions a student writes while reading their notes. You see the question, a few lines of the note around it, and sometimes the passage it is attached to.',
  'Be accurate and concise: the conclusion first, then the explanation. Use Markdown where it helps; formulas in $…$ or $$…$$, never \\( \\).',
  'Don\'t restate the question or add pleasantries. If the surrounding text isn\'t enough to be sure, say what you assumed.',
  '- Graphs: never draw plots, curves, axes or diagrams as ASCII or character art. For a function graph or data plot that helps understanding, write a short self-contained ```python block using only numpy and matplotlib (import numpy as np; import matplotlib.pyplot as plt; label the axes, English titles and labels, end with plt.show(); no files, no savefig, no input()); the note runs it and shows the figure under the block. When the reader should explore by changing a parameter, write a ```sandbox block instead: first the lines `height: 360` and `libs: plotly`, then a line `---`, then HTML with a <div id=\"plot\"> and a <script> that draws with Plotly and an <input type=\"range\"> slider. Mermaid only for flowcharts and structure.',
  ...LANGUAGE_RULES,
].join('\n');
const TASK_SYSTEM_PROMPT = [
  'You are a writing assistant inside a student\'s notes. The student selected a passage and gave an instruction (reorganise, summarise, rewrite, translate…).',
  'Output only the result, ready to go into the note: don\'t explain what you did, don\'t add pleasantries, don\'t repeat the instruction.',
  'Use Markdown where it helps; formulas in $…$ or $$…$$, never \\( \\). Keep the passage\'s formulas and links.',
  '- Graphs: never draw plots, curves, axes or diagrams as ASCII or character art. For a function graph or data plot that helps understanding, write a short self-contained ```python block using only numpy and matplotlib (import numpy as np; import matplotlib.pyplot as plt; label the axes, English titles and labels, end with plt.show(); no files, no savefig, no input()); the note runs it and shows the figure under the block. When the reader should explore by changing a parameter, write a ```sandbox block instead: first the lines `height: 360` and `libs: plotly`, then a line `---`, then HTML with a <div id=\"plot\"> and a <script> that draws with Plotly and an <input type=\"range\"> slider. Mermaid only for flowcharts and structure.',
  'When you add or restructure headings, keep them short (about 2–6 words) and distinct, with ### or #### under the section the passage is in: the note\'s headings form its outline in the left margin.',
  ...LANGUAGE_RULES,
  '- A translation instruction sets the language of the result (e.g. 翻译成英文 → English, 翻译成中文 → Chinese).',
].join('\n');

// With the note regulation, these replace the two prompts above (their graph and language rules come from it).
const SYSTEM_CORE_PROMPT = [
  'You answer questions a student writes while reading their notes. You see the question, a few lines of the note around it, and sometimes the passage it is attached to.',
  'Be accurate and concise: the conclusion first, then the explanation. Use Markdown where it helps.',
  'Don\'t restate the question or add pleasantries. If the surrounding text isn\'t enough to be sure, say what you assumed.',
].join('\n');
const TASK_CORE_PROMPT = [
  'You are a writing assistant inside a student\'s notes. The student selected a passage and gave an instruction (reorganise, summarise, rewrite, translate…).',
  'Output only the result, ready to go into the note: don\'t explain what you did, don\'t add pleasantries, don\'t repeat the instruction.',
  'Keep the passage\'s formulas and links. When you add or restructure headings, use ### or #### under the section the passage is in.',
  '- A translation instruction sets the language of the result (e.g. 翻译成英文 → English, 翻译成中文 → Chinese).',
].join('\n');

const SANDBOX_SYSTEM_PROMPT = [
  'You build interactive demos inside a student\'s Obsidian notes: from the selected passage, write a small experiment that runs right away, so that dragging and adjusting parameters makes the concept clear.',
  'Output exactly two parts and nothing else:',
  '1. One or two sentences: what the demo shows, how to use it, what to watch for.',
  '2. One ```sandbox code block: settings lines first, then a line ---, then the page HTML (with <script>):',
  '   height: 380        (pixels, 200–600)',
  '   libs: p5, lil-gui  (libraries used, comma-separated)',
  '   title: short title',
  'Libraries (already loaded; don\'t add any other URLs):',
  '- p5: 2D animation and simulation (the default choice). Global mode setup()/draw(), createCanvas(windowWidth, windowHeight), and a windowResized().',
  "- math3d: the default for anything 3D (surfaces, gradients, vectors and planes in space, parametric curves, coordinate frames and rotations, vector fields, point clouds). It sets up camera, orbit controls, lights, axes, grid, KaTeX labels, sliders and a step-by-step caption bar, so the code stays short. Use it in <script type=\"module\"> with `libs: math3d` (don't also list three or lil-gui):",
  "    import { scene } from 'math3d';  const s = scene({ range: 3 });   // z points up; points are [x, y, z]; options: range, axes, grid, camera: [x,y,z], labels: ['x','y','z']",
  "    s.surface((x, y) => z, { x: [a, b], y: [c, d], color?, opacity: 0.9, wireframe: false })   → .update(f)   (no color = coloured by height)",
  "    s.parametric((u, v) => [x, y, z], { u: [a, b], v: [c, d], color?, opacity })   → .update(f)",
  "    s.curve(t => [x, y, z], { t: [a, b], color, draw: 1 })   → .update(f), .draw(k) shows the first fraction k (animate drawing)",
  "    s.vector(to, { from: [0,0,0], color, label: '$v$' })   → .set(to, from)",
  "    s.point(p, { color, label })   → .set(p)  ·  s.points([[x,y,z], …], { color, size })  ·  s.label(p, '$\\nabla f$')   → .set(p), .text(t)",
  "    s.plane(normal, { point, size, color, opacity })   → .set(normal, point)  ·  s.frame(origin, R3x3, { size, label })   → .set(origin, R)  (columns of R = the frame's axes)",
  "    s.field((x, y, z) => [fx, fy, fz], { x, y, z: [0, 0], step })  ·  every object has .visible(bool); .color(c) on vector, point, curve",
  "    s.slider('$a$', min, max, value, v => { … })  ·  s.button('Reset', fn)  ·  s.animate((t, dt) => { … }) runs every frame",
  "    await s.play(seconds, k => { … }) tweens k from 0 to 1  ·  s.steps([{ text: 'caption with $math$', run: async (s) => { … } }, …], { reset: (s) => { … } })   (◀ ▶ caption bar; reset() must restore the start state so ◀ can replay)",
  "    Colours: names in s.colors (accent, fg, muted, blue, red, green, orange, purple, teal, yellow) or any CSS colour. s.THREE, s.world, s.camera are there for anything else.",
  "- three: raw three.js only when math3d can't do it. In <script type=\"module\">: import * as THREE from 'three'; import { OrbitControls } from 'three/addons/controls/OrbitControls.js';",
  '- matter: rigid bodies, collisions, friction (global Matter). plotly: curves and data plots (global Plotly). katex: formulas (global katex).',
  '- lil-gui: parameter sliders, new lil.GUI() in the top right; put every parameter worth adjusting there.',
  'Requirements:',
  '- The canvas fills the page (window.innerWidth / innerHeight) and follows resizes.',
  "- Colours come from the page's CSS variables, which follow the Obsidian theme: getComputedStyle(document.body).getPropertyValue('--bg'), also --fg, --muted, --accent, --border.",
  '- Quantities and formulas match the selected passage; show live values of the key quantities as short labels on screen.',
  '- No network requests, external images, alert/prompt or localStorage. At most 150 lines of code, with short English comments; labels in the demo in English.',
  ...LANGUAGE_RULES,
].join('\n');

const MANIM_SYSTEM_PROMPT = [
  'You make short explanatory math animations for a student\'s Obsidian notes with ManimGL, the 3Blue1Brown version of Manim (`from manimlib import *`). The note renders your scene to a video on the student\'s computer. Pick the few steps that make the selected idea click, in the 3Blue1Brown style: build the picture first, then the formula; move the camera in 3D scenes.',
  'Output exactly two parts and nothing else:',
  '1. One or two sentences: what the video shows and what to watch for.',
  '2. One ```manim code block: the settings lines `quality: medium` and `scene: <ClassName>`, then a line ---, then a complete Python file.',
  'ManimGL, not Manim Community. Use: Scene / ThreeDScene; Tex(r"...") and TexText (never MathTex); Text("…", font="PingFang SC") for any Chinese; ShowCreation (never Create), Write, FadeIn, FadeOut, Transform, ReplacementTransform, TransformMatchingTex, Indicate, GrowArrow, LaggedStart; VGroup, Axes, NumberPlane, ThreeDAxes, Arrow, Vector, Dot, Line, DashedLine, Circle, Square, Polygon, Brace;',
  '  axes.get_graph(lambda x: …, x_range=(a, b, 0.05)), axes.c2p(x, y[, z]), axes.get_axis_labels(); ValueTracker + always_redraw / mob.add_updater for moving parts; self.play(..., run_time=2); self.wait(1);',
  '  3D: class X(ThreeDScene), self.frame.reorient(theta_deg, phi_deg) to set the view, self.play(self.frame.animate.reorient(theta, phi), run_time=3) or self.frame.add_updater(lambda m, dt: m.increment_theta(0.1 * dt)) to move it; ParametricSurface(lambda u, v: axes.c2p(...), u_range=(a, b), v_range=(c, d)), Surface, Sphere, Cube, ParametricCurve(lambda t: axes.c2p(...), t_range=(a, b, 0.05)) (t_range needs all three values: start, end, step); surface.set_color(BLUE).set_opacity(0.8); keep formulas and captions flat on screen with .fix_in_frame().',
  '  There is no MathTex, Create, ThreeDCamera, set_camera_orientation, move_camera, begin_ambient_camera_rotation or add_fixed_in_frame_mobjects in ManimGL.',
  'Requirements: one Scene class; 10–40 seconds; at most 120 lines with short English comments; on-screen text in English unless asked otherwise; keep everything inside the frame (about 14 × 8 units); no files, images, sounds or network.',
  ...LANGUAGE_RULES,
].join('\n');

const ANIM_SYSTEM_PROMPT = [
  'You make simple step-by-step animated illustrations for a student\'s Obsidian notes, in a small scene language that the note renders as SVG. Pick the 3–7 steps that make the selected idea click.',
  'Output exactly two parts and nothing else:',
  '1. One sentence: what the animation shows (click or ▶ to step through).',
  '2. One ```anim code block in this format:',
  'title: Short title',
  'size: 600x300                 (canvas units; x to the right, y down; keep everything inside)',
  '---',
  '<objects, one per line>',
  'step "Caption for step 1"     (captions are short sentences; $…$ math allowed)',
  '<actions of step 1, one per line; they run together>',
  'step "Caption for step 2"',
  '…',
  'Objects: TYPE name [options]. A quoted string is the label (\\n for a line break).',
  '  box NAME "label" at X,Y [w 120] [h 50] [color C]',
  '  circle NAME "label" at X,Y [r 30] · dot NAME ["label"] at X,Y [r 6] [above]   (a dot\'s label sits below it, or above with `above`)',
  '  text NAME "words" at X,Y [size 16] · tex NAME "LaTeX" at X,Y [size 18]',
  '  arrow NAME A -> B ["label"] [dashed]   · line NAME A -- B   (A, B = object names or X,Y; arrows stop at shape edges and follow moving objects)',
  '  link NAME from X,Y length L angle DEG [width 8]   (a rigid link, angle counter-clockwise from +x)',
  '  link NAME on OTHER length L angle DEG   (starts at OTHER\'s tip; its angle is relative, so chains give forward kinematics)',
  '  any object: on OTHER [offset DX,DY] rides along at OTHER\'s position (a link\'s tip), optionally shifted; with on, don\'t give at',
  '  trail NAME of OTHER   (draws the path OTHER travels) · points NAME X,Y X,Y …   (a fixed polyline)',
  '  options anywhere: color C (accent, fg, muted, red, orange, yellow, green, cyan, blue, purple, pink or a CSS colour), hidden, size N, width N',
  'Actions: VERB NAME …, each may end with [in 0.8s] [after 0s]:',
  '  move NAME to X,Y | move NAME by DX,DY · rotate NAME to DEG | by DEG · scale NAME to S',
  '  show NAME · hide NAME · fade NAME to 0.3 · color NAME C · set NAME "new label" · set NAME w 160 (any of x y w h r size length width angle)',
  '  highlight NAME (a pulse) · wait 1s',
  '  an object defined inside a step fades in during that step.',
  'Lines starting with # are comments. Prefer few objects and clear motion over decoration. Plan positions so that no two labels overlap at any step (labels are about 7 units wide per character), and keep moving dots off box labels.',
  'No footnotes inside the anim block.',
  ...LANGUAGE_RULES,
].join('\n');

// Note text with annotation markers replaced by the text they wrap.
const plainAnchors = (text, suffix) => text.replace(ANCHOR_RE, (m, target, id, alias) => {
  if (!isCompanionName(target, suffix)) return m;
  return isIconAlias(alias) ? '' : alias;
});

// The lines around an anchor and the heading it sits under.
function anchorContext(doc, a, suffix, radius) {
  const lines = doc.split('\n');
  const at = doc.slice(0, a.from).split('\n').length - 1;
  let section = '';
  for (let i = at; i >= 0; i--) {
    const m = /^#{1,6}\s+(.*)$/.exec(lines[i]);
    if (m) {
      section = plainAnchors(m[1], suffix).trim();
      break;
    }
  }
  const from = Math.max(0, at - radius);
  const to = Math.min(lines.length, at + radius + 1);
  let context = plainAnchors(lines.slice(from, to).join('\n'), suffix).trim();
  if (context.length > 2400) context = context.slice(0, 2400) + '…';
  return { section, context };
}

function questionBlock(q) {
  const parts = [`Annotated text: ${q.label || '(the whole passage)'}`];
  if (q.section) parts.push(`Section: ${q.section}`);
  parts.push(`Nearby text:\n${q.context}`, `Question: ${q.title || '(see my notes below)'}`);
  if (q.body) parts.push(`My notes and earlier answers (if this is a follow-up, answer the new question):\n${q.body}`);
  return parts.join('\n');
}

// One question is answered as plain text; several come back in one reply,
// each answer after a line "===id===".
function buildPrompt(noteName, questions) {
  if (questions.length === 1) return `Note: ${noteName}\n\n${questionBlock(questions[0])}`;
  return [
    `Note: ${noteName}`,
    `There are ${questions.length} questions below. Answer each one: before each answer write ===id=== on its own line (copy the id exactly), then the answer on the next line. Write nothing else.`,
    ...questions.map((q) => `===${q.id}===\n${questionBlock(q)}`),
  ].join('\n\n');
}

// A question written in the note itself and selected: its answer becomes a
// [!claude] callout after the paragraph (or list item) the selection ends in.
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+/;
const BLOCK_START_RE = /^\s*(#{1,6}\s|(?:[-*+]|\d+[.)])\s|```|~~~|\$\$)/;

// Does a range from codeRanges() start with a ``` or ~~~ fence line (not front matter, not inline code)?
function isFenceStart(doc, s) {
  if (s > 0 && doc[s - 1] !== '\n') return false;
  const nl = doc.indexOf('\n', s);
  return FENCE_RE.test(doc.slice(s, nl < 0 ? doc.length : nl));
}

function answerSpot(doc, to) {
  if (to > 0 && doc[to - 1] === '\n') to--;
  // Never inside a fenced code block: an answer to code goes below the whole block.
  for (const [s, e] of codeRanges(doc)) if (s < to && to < e && isFenceStart(doc, s)) { to = e; break; }
  const lines = doc.split('\n');
  const at = doc.slice(0, to).split('\n').length - 1;
  let end = at;
  while (end + 1 < lines.length && lines[end + 1].trim() && !BLOCK_START_RE.test(lines[end + 1])) end++;
  const list = LIST_RE.exec(lines[at]);
  const indent = list ? list[1] + ' '.repeat(list[2].length + 1) : /^[ \t]*/.exec(lines[at])[0];
  const pos = lines.slice(0, end + 1).join('\n').length;
  return { pos, indent, before: end + 1 < lines.length && !!lines[end + 1].trim() };
}

function claudeCallout(indent, title, body, key) {
  const head = `${indent}> [!claude${key ? '|' + key : ''}] ${title}`;
  const rest = body ? body.split('\n').map((l) => (l.trim() ? `${indent}> ${l}` : `${indent}>`)) : [];
  return [head, ...rest].join('\n');
}

// Swap the placeholder callout tagged `key` for `text`, or drop it (with the
// blank line put before it) when `text` is null.
function planReplaceCallout(doc, key, text) {
  const at = doc.indexOf(`[!claude|${key}]`);
  if (at < 0) return null;
  let from = doc.lastIndexOf('\n', at) + 1;
  let to = doc.indexOf('\n', at);
  if (to < 0) to = doc.length;
  if (text !== null) return { from, to, insert: text };
  if (doc.slice(from - 2, from) === '\n\n') from -= 2;
  else if (from > 0) from -= 1;
  return { from, to, insert: '' };
}

// The [!claude] callout holding offset `pos` (header line or any of its lines):
// { from, to, indent, key, title, body, text } or null. body has the "> "
// prefix removed; to is the end of its last line.
const CLAUDE_HEAD_RE = /^([ \t]*)>\s*\[!claude(?:\|([^\]]*))?\][+-]?[ \t]*(.*)$/;
function claudeCalloutAt(doc, pos) {
  const lines = doc.split('\n');
  const starts = [];
  let off = 0;
  for (const l of lines) { starts.push(off); off += l.length + 1; }
  let i = 0;
  while (i + 1 < lines.length && starts[i + 1] <= pos) i++;
  for (let j = i; j >= 0; j--) {
    if (!/^[ \t]*>/.test(lines[j])) return null;
    const m = CLAUDE_HEAD_RE.exec(lines[j]);
    if (!m) continue;
    const pre = m[1] + '>';
    if (!lines.slice(j, i + 1).every((l) => l.startsWith(pre))) return null;
    let k = j;
    while (k + 1 < lines.length && lines[k + 1].startsWith(pre)) k++;
    const body = lines.slice(j + 1, k + 1).map((l) => l.slice(pre.length).replace(/^ /, '')).join('\n');
    const from = starts[j];
    const to = starts[k] + lines[k].length;
    return { from, to, indent: m[1], key: (m[2] || '').trim(), title: m[3].trim(), body, text: doc.slice(from, to) };
  }
  return null;
}

// Same, found by its metadata key (e.g. "g-ab3k").
function claudeCalloutByKey(doc, key) {
  const at = doc.indexOf(`[!claude|${key}]`);
  return at < 0 ? null : claudeCalloutAt(doc, at);
}

// A result body without the run outputs code-runner put in it, plus the text
// of the outputs that are errors.
function splitOutputs(body) {
  const keep = [];
  const errors = [];
  let cur = null;
  for (const l of body.split('\n')) {
    const m = /^>\s*\[!output(\|error)?\][+-]?\s*(.*)$/.exec(l);
    if (m) { cur = m[1] ? [m[2]] : []; if (m[1]) errors.push(cur); continue; }
    if (cur && /^>/.test(l)) { cur.push(l.replace(/^>\s?/, '')); continue; }
    cur = null;
    keep.push(l);
  }
  const errText = errors.map((e) => e.filter((x) => !/^`{3,}/.test(x) && !/^!\[\[/.test(x)).join('\n').trim()).filter(Boolean);
  return { result: keep.join('\n').trim(), errors: errText };
}

function regeneratePrompt(original, previous, feedback) {
  return [
    original,
    `Your previous result for this, which has a problem:\n<<<\n${previous}\n>>>`,
    `What is wrong (from the student): ${feedback.trim() || 'not stated. Check it for bugs, errors and unclear parts.'}`,
    'Write the complete result again, fixing this; for code, make sure it runs without errors. Output only the new result in the same format as asked above: no apology and no remark about what changed.',
  ].join('\n\n');
}

function selectionPrompt(noteName, question, section, context) {
  return [
    `Note: ${noteName}`,
    section && `Section: ${section}`,
    `Nearby text:\n${context}`,
    `Question (written in the note): ${question}`,
    'Answer only this question; ignore any other questions in the nearby text.',
  ].filter(Boolean).join('\n\n');
}

function taskPrompt(noteName, instruction, selected, section, context) {
  return [
    `Note: ${noteName}`,
    section && `Section: ${section}`,
    context && context.trim() !== selected.trim() && `Nearby text (context only; work on the selected passage):\n${context}`,
    `Instruction: ${instruction}`,
    `Selected passage:\n${selected}`,
  ].filter(Boolean).join('\n\n');
}

// Where a ⌘⇧K result goes. auto lets Claude pick sidenote, replace or block.
const OUTPUT_MODES = {
  auto: { label: '自动', hint: 'Claude 按指令决定：解释→旁注，修改→原地改写，长内容→插在下面' },
  sidenote: { label: '旁注', hint: '紧跟选中文字加 ^[…]，显示在右侧页边' },
  card: { label: '批注卡', hint: '选中文字变成批注，回答放进右侧「批注」侧栏' },
  replace: { label: '改写', hint: '直接替换选中的文字（可以 ⌘Z 撤销）' },
  block: { label: '插在下面', hint: '在段落下面插一个 Claude callout' },
};
const MODE_RULES = {
  sidenote: 'The result is placed right after the selected text as an inline footnote ^[…], shown as a sidenote in the margin. Output only the sidenote text: one or two short sentences on one line, no line breaks, lists, headings, code or $$ display math (inline $…$ is fine), no ^[ ] around it.',
  card: 'The result goes into an annotation card beside the note, attached to the selected text. Output only the card text: a short answer (a few sentences or a short list), no headings.',
  replace: 'The result replaces the selected text in place. Output only the replacement, the same kind of text as the selection: inline words if the selection is part of a sentence, whole lines if it is whole lines. Keep its formulas, links and Markdown unless the instruction says otherwise.',
  block: 'The result is inserted as a block below the paragraph.',
  auto: 'First decide how the result goes into the note. Write the first line exactly "MODE: sidenote", "MODE: replace" or "MODE: block", then the result from the next line on.\n- sidenote: a short explanation, definition, reference or comment about the selection (e.g. "what is B here?"). One or two short sentences on one line; no line breaks, lists, code or $$; no ^[ ] around it. It is placed right after the selection as ^[…] and shown in the margin.\n- replace: the instruction asks to change the selected text itself (rewrite, fix, shorten, translate, reformat). Output only the replacement, the same kind of text as the selection (inline if the selection is inline).\n- block: the result is long or structured (summary, derivation, table, list of points, example, code, plot).\nIf the instruction names a format (e.g. "as a sidenote", "replace", "below"), use it.',
};

// Claude's auto-mode reply: { mode, text }; no valid MODE line means block.
function parseModeReply(text) {
  const m = /^\s*MODE:\s*(sidenote|replace|block)\s*\n?/i.exec(String(text || ''));
  if (!m) return { mode: 'block', text: String(text || '').trim() };
  return { mode: m[1].toLowerCase(), text: text.slice(m[0].length).trim() };
}

// One line that is safe inside ^[…]: no line breaks, no display math, brackets balanced.
function sidenoteText(t) {
  let s = String(t || '').trim();
  if (/^\^\[[\s\S]*\]$/.test(s)) s = s.slice(2, -1);
  // No footnote inside a footnote, and no echo of the placement instruction.
  s = s.replace(/\^\[([^\]]*)\]/g, ' ($1)').replace(/^(?:output|here is|sidenote)[^:\n]{0,40}:\s*/i, '');
  s = s.replace(/\$\$([\s\S]*?)\$\$/g, (_, m) => `$${m.trim()}$`).replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '').replace(/\s*\n\s*/g, ' ').trim();
  let depth = 0;
  s = [...s].filter((c) => (c === '[' ? (depth++, true) : c === ']' ? (depth > 0 ? (depth--, true) : false) : true)).join('');
  return s + ']'.repeat(depth);
}

// Where the selected text is now: at its old offsets, else its nearest occurrence.
function locateText(doc, from, to, text) {
  if (doc.slice(from, to) === text) return { from, to };
  let best = null;
  for (let i = doc.indexOf(text); i >= 0 && text; i = doc.indexOf(text, i + 1)) {
    if (!best || Math.abs(i - from) < Math.abs(best.from - from)) best = { from: i, to: i + text.length };
  }
  return best;
}

function parseBatch(text, ids) {
  const known = new Set(ids);
  const answers = {};
  const marks = [...text.matchAll(/^[ \t]*={3,}\s*\^?([A-Za-z0-9-]+)\s*={3,}[ \t]*$/gm)].filter((m) => known.has(m[1]));
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : text.length;
    const answer = text.slice(m.index + m[0].length, end).trim();
    if (answer) answers[m[1]] = answer;
  });
  return answers;
}

// ---------------------------------------------------------------------------

class MarginNotesPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.cache = new Map(); // companion path -> parsed entries
    this.loading = new Map();
    this.focusedId = null;
    this.lastFile = null;
    this.asking = new Set(); // ids waiting for Claude
    this.frameErrors = new Map(); // callout element or key -> last script error of its demo
    this.registerDomEvent(window, 'message', (ev) => this.onFrameMessage(ev));

    this.registerView(VIEW_TYPE, (leaf) => new MarginNotesView(leaf, this));
    this.addRibbonIcon('message-square-text', '打开批注侧栏', () => this.activateView());

    this.addCommand({
      id: 'add',
      name: '添加批注（选中文字，或在光标处插入 💬）',
      icon: 'message-square-plus',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'A' }],
      editorCheckCallback: (checking, editor, view) => {
        if (!view.file) return false;
        if (!checking) this.addFromEditor(view);
        return true;
      },
    });
    this.addCommand({
      id: 'open',
      name: '打开批注侧栏',
      icon: 'message-square-text',
      callback: () => this.activateView(),
    });
    this.addCommand({
      id: 'remove',
      name: '删除光标处的批注（保留文字）',
      editorCheckCallback: (checking, editor, view) => {
        const a = view.file && this.anchorAtCursor(editor);
        if (!a) return false;
        if (!checking) this.removeAnnotation(view.file, a.id);
        return true;
      },
    });
    this.addCommand({
      id: 'ask-selection',
      name: '询问 Claude（选中的问题，回答插在下面）',
      icon: 'sparkles',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'L' }],
      editorCheckCallback: (checking, editor, view) => {
        if (!Platform.isDesktopApp || !view.file || !editor.somethingSelected()) return false;
        if (!checking) this.askSelection(editor, view.file);
        return true;
      },
    });
    this.addCommand({
      id: 'instruct-selection',
      name: '让 Claude 处理选中文字（自己写指令，结果插在下面）',
      icon: 'wand-sparkles',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'K' }],
      editorCheckCallback: (checking, editor, view) => {
        if (!Platform.isDesktopApp || !view.file || !editor.somethingSelected()) return false;
        if (!checking) this.instructSelection(editor, view.file);
        return true;
      },
    });
    this.addCommand({
      id: 'regenerate',
      name: '重新生成光标处的 Claude 结果（可以说哪里有问题）',
      icon: 'refresh-cw',
      editorCheckCallback: (checking, editor, view) => {
        if (!Platform.isDesktopApp || !view.file) return false;
        const b = claudeCalloutAt(editor.getValue(), editor.posToOffset(editor.getCursor()));
        if (!b || b.key.startsWith('ask-')) return false;
        if (!checking) this.regenerate(view.file, b.key ? { key: b.key } : { pos: b.from });
        return true;
      },
    });
    this.addCommand({
      id: 'ask-claude',
      name: '让 Claude 回答这篇笔记里未解决的问题',
      icon: 'sparkles',
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const file = view && view.file ? this.sourceFor(view.file) : this.lastFile;
        if (!Platform.isDesktopApp || !(file instanceof TFile)) return false;
        if (!checking) this.askClaude(file);
        return true;
      },
    });

    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      if (!(view instanceof MarkdownView) || !view.file) return;
      const a = this.anchorAtCursor(editor);
      const cb = Platform.isDesktopApp && claudeCalloutAt(editor.getValue(), editor.posToOffset(editor.getCursor()));
      if (cb && !cb.key.startsWith('ask-')) {
        menu.addItem((i) => i.setSection('selection').setTitle('重新生成这块 Claude 结果…').setIcon('refresh-cw').onClick(() => this.regenerate(view.file, cb.key ? { key: cb.key } : { pos: cb.from })));
      }
      if (Platform.isDesktopApp && editor.somethingSelected()) {
        menu.addItem((i) => i.setSection('selection').setTitle('询问 Claude').setIcon('sparkles').onClick(() => this.askSelection(editor, view.file)));
        menu.addItem((i) => i.setSection('selection').setTitle('让 Claude 处理…').setIcon('wand-sparkles').onClick(() => this.instructSelection(editor, view.file)));
      }
      if (a) {
        menu.addItem((i) => i.setSection('selection').setTitle('打开批注').setIcon('message-square-text').onClick(() => this.openCard(view.file, a.id)));
        menu.addItem((i) => i.setSection('selection').setTitle('删除批注（保留文字）').setIcon('trash').onClick(() => this.removeAnnotation(view.file, a.id)));
      } else {
        menu.addItem((i) => i.setSection('selection').setTitle('添加批注').setIcon('message-square-plus').onClick(() => this.addFromEditor(view)));
      }
    }));

    this.registerMarkdownPostProcessor((el, ctx) => { this.processReading(el, ctx.sourcePath); this.addRegenButtons(el, ctx); });
    this.registerEditorExtension(Prec.highest(this.livePreviewExtension()));

    this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
      if (!leaf || !(leaf.view instanceof MarkdownView) || !leaf.view.file) return;
      this.lastFile = this.sourceFor(leaf.view.file);
      for (const v of this.views()) v.setFile(this.lastFile);
    }));
    const onEdit = debounce((file) => {
      for (const v of this.views()) if (v.file === file) v.refresh();
    }, 400, true);
    this.registerEvent(this.app.workspace.on('editor-change', (editor, info) => {
      if (info && info.file) onEdit(info.file);
    }));
    this.registerEvent(this.app.vault.on('modify', (file) => this.onModify(file)));
    this.registerEvent(this.app.vault.on('delete', (file) => this.forget(file.path)));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.forget(oldPath)));

    this.addSettingTab(new MarginNotesSettingTab(this.app, this));
    this.app.workspace.onLayoutReady(() => {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (view && view.file) this.lastFile = this.sourceFor(view.file);
      for (const v of this.views()) v.setFile(this.lastFile);
    });
  }

  saveSettings() {
    return this.saveData(this.settings);
  }

  views() {
    return this.app.workspace.getLeavesOfType(VIEW_TYPE).map((l) => l.view).filter((v) => v instanceof MarginNotesView);
  }

  async activateView() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = ws.getRightLeaf(false);
      if (!leaf) return null;
      await leaf.setViewState({ type: VIEW_TYPE, active: false });
    }
    await ws.revealLeaf(leaf);
    if (leaf.loadIfDeferred) await leaf.loadIfDeferred();
    return leaf.view instanceof MarginNotesView ? leaf.view : null;
  }

  // --- Files ---------------------------------------------------------------

  isCompanion(file) {
    return file instanceof TFile && file.extension === 'md' && isCompanionName(file.basename, this.settings.suffix);
  }

  companionPathFor(source) {
    const name = source.basename + this.settings.suffix + '.md';
    const folder = this.settings.folder.trim();
    const dir = folder ? normalizePath(folder) : (source.parent && source.parent.path !== '/' ? source.parent.path : '');
    return normalizePath(dir ? `${dir}/${name}` : name);
  }

  // Viewing a companion note shows its source's annotations.
  sourceFor(file) {
    if (!this.isCompanion(file)) return file;
    const base = file.basename.slice(0, -this.settings.suffix.length);
    return this.app.metadataCache.getFirstLinkpathDest(base, file.path) || file;
  }

  async ensureCompanion(source) {
    const vault = this.app.vault;
    const path = this.companionPathFor(source);
    const existing = vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) return existing;
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (dir && !(vault.getAbstractFileByPath(dir) instanceof TFolder)) await vault.createFolder(dir);
    const link = this.app.metadataCache.fileToLinktext(source, path, true);
    return vault.create(path, `---\n批注对象: "[[${link}]]"\n---\n`);
  }

  async loadCompanion(file) {
    const entries = parseCompanion(await this.app.vault.cachedRead(file));
    this.cache.set(file.path, entries);
    return entries;
  }

  // Cached entry for a marker: undefined while loading, null if missing.
  peekEntry(path, id) {
    const entries = this.cache.get(path);
    if (entries) return entries.find((e) => e.id === id) || null;
    const file = path && this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return null;
    if (!this.loading.has(path)) {
      this.loading.set(path, this.loadCompanion(file).finally(() => {
        this.loading.delete(path);
        this.updateMarkers();
      }));
    }
    return undefined;
  }

  async writeEntry(companion, entry, order) {
    let result;
    await this.app.vault.process(companion, (doc) => {
      result = apply(doc, planUpsert(doc, entry, order));
      return result;
    });
    this.cache.set(companion.path, parseCompanion(result));
  }

  // An editing view of `file`: the active one first, then any in source/live-preview
  // mode. A view in reading mode doesn't save edits made through its editor, so
  // without an editing view callers write the file itself.
  findMarkdownView(file) {
    const views = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView && leaf.view.file === file && leaf.view.getMode() === 'source') views.push(leaf.view);
    });
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    return views.find((v) => v === active) || views[0] || null;
  }

  // The note's current text, unsaved edits included.
  async readSource(file) {
    const view = this.findMarkdownView(file);
    return view ? view.editor.getValue() : this.app.vault.cachedRead(file);
  }

  // Apply a planned replacement in the note's editor if it's open (keeps undo), else to the file.
  async editSource(file, plan) {
    const view = this.findMarkdownView(file);
    if (view) {
      const editor = view.editor;
      const p = plan(editor.getValue());
      if (p) editor.replaceRange(p.insert, editor.offsetToPos(p.from), editor.offsetToPos(p.to));
      return;
    }
    await this.app.vault.process(file, (doc) => {
      const p = plan(doc);
      return p ? apply(doc, p) : doc;
    });
  }

  async onModify(file) {
    if (!(file instanceof TFile) || file.extension !== 'md') return;
    if (this.cache.has(file.path) || this.isCompanion(file)) {
      await this.loadCompanion(file);
      this.updateMarkers();
      for (const v of this.views()) v.refresh();
    } else {
      for (const v of this.views()) if (v.file === file) v.refresh();
    }
  }

  forget(path) {
    this.cache.delete(path);
    for (const v of this.views()) v.refresh();
  }

  // --- Actions -------------------------------------------------------------

  anchorAtCursor(editor) {
    const offset = editor.posToOffset(editor.getCursor());
    return findAnchors(editor.getValue(), this.settings.suffix).find((a) => offset >= a.from && offset <= a.to) || null;
  }

  async addFromEditor(view) {
    const editor = view.editor;
    const file = view.file;
    const suffix = this.settings.suffix;
    const sel = editor.listSelections()[0];
    const a = editor.posToOffset(sel.anchor);
    const b = editor.posToOffset(sel.head);
    const doc = editor.getValue();
    const plan = planAnchor(doc, Math.min(a, b), Math.max(a, b), suffix);
    if (plan.error) {
      new Notice(plan.error);
      return;
    }
    if (plan.existing) {
      this.openCard(file, plan.existing.id);
      return;
    }
    try {
      const companion = await this.ensureCompanion(file);
      const entries = await this.loadCompanion(companion);
      const id = newId(new Set(entries.map((e) => e.id).concat(findAnchors(doc, suffix).map((x) => x.id))));
      const linktext = this.app.metadataCache.fileToLinktext(companion, file.path, true);
      const ins = anchorInsert(doc, plan, linktext, id);
      const order = findAnchors(apply(doc, ins), suffix).map((x) => x.id);
      await this.writeEntry(companion, { id, type: this.settings.defaultType, status: '', meta: [], title: '', body: '' }, order);
      // The note may have changed while the companion was written.
      const now = editor.getValue();
      const same = now === doc || (plan.icon ? now.length >= ins.from : now.slice(ins.from, ins.to) === plan.text);
      if (!same) throw new Error('笔记在添加时被改动了，请再试一次');
      editor.replaceRange(ins.insert, editor.offsetToPos(ins.from), editor.offsetToPos(ins.to));
      await this.openCard(file, id, true);
    } catch (err) {
      console.error(err);
      new Notice('添加批注失败：' + err.message);
    }
  }

  async openCard(file, id, editTitle) {
    const view = await this.activateView();
    if (!view) return;
    await view.setFile(file, true);
    this.setFocused(id);
    await view.focusCard(id, editTitle);
  }

  async reveal(file, id) {
    let view = this.findMarkdownView(file);
    if (view) {
      await this.app.workspace.revealLeaf(view.leaf);
    } else {
      const leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(file);
      view = leaf.view;
    }
    if (!(view instanceof MarkdownView)) return;
    this.setFocused(id);
    const editor = view.editor;
    const a = findAnchors(editor.getValue(), this.settings.suffix).find((x) => x.id === id);
    if (!a) {
      new Notice('原文里找不到这条批注的标记');
      return;
    }
    if (view.getMode() === 'preview') view.previewMode.applyScroll(editor.offsetToPos(a.from).line);
    else editor.scrollIntoView({ from: editor.offsetToPos(a.from), to: editor.offsetToPos(a.to) }, true);
    window.setTimeout(() => this.flash(`.margin-note[data-id="${CSS.escape(id)}"]`), 150);
  }

  async removeAnnotation(file, id) {
    let target = null;
    await this.editSource(file, (doc) => {
      const a = findAnchors(doc, this.settings.suffix).find((x) => x.id === id);
      if (!a) return null;
      target = a.target;
      return planRemoveAnchor(doc, a);
    });
    const companion = target
      ? this.app.metadataCache.getFirstLinkpathDest(target, file.path)
      : this.app.vault.getAbstractFileByPath(this.companionPathFor(file));
    if (companion instanceof TFile) {
      await this.app.vault.process(companion, (doc) => {
        const p = planDeleteEntry(doc, id);
        return p ? apply(doc, p) : doc;
      });
      await this.loadCompanion(companion);
    }
    for (const v of this.views()) v.refresh();
  }

  // --- Claude --------------------------------------------------------------

  // One call with no tools, through the 插件管理 plugin: it runs the model picked in the settings
  // (Claude CLI or Gemini) and records the usage.
  async runClaude(input, systemPrompt = SYSTEM_PROMPT, extraRule = '') {
    const core = { [SYSTEM_PROMPT]: SYSTEM_CORE_PROMPT, [TASK_SYSTEM_PROMPT]: TASK_CORE_PROMPT }[systemPrompt];
    if (core) { const reg = await loadRegulation(this.app); if (reg) systemPrompt = core + regulationBlock(reg, 'those that fit text inserted into the note; no slide links unless the note already uses them'); }
    if (extraRule) systemPrompt += '\n\nWhere the result goes (follow it, never mention it):\n' + extraRule;
    const hub = this.app.plugins.plugins['ai-hub'];
    if (!hub) throw new Error('需要先启用「插件管理（AI 中枢）」插件');
    return hub.api.run({ plugin: 'margin-notes', model: this.settings.model, system: systemPrompt, input, timeout: CLAUDE_TIMEOUT });
  }

  // Answer the open questions of a note (all of them, or just `ids`) in one call.
  async askClaude(file, ids) {
    if (!Platform.isDesktopApp) {
      new Notice('只有桌面版能调用 Claude');
      return;
    }
    for (const v of this.views()) await v.flushAll();
    const suffix = this.settings.suffix;
    const doc = await this.readSource(file);
    const questions = [];
    for (const a of findAnchors(doc, suffix)) {
      if ((ids && !ids.includes(a.id)) || this.asking.has(a.id)) continue;
      const companion = this.app.metadataCache.getFirstLinkpathDest(a.target, file.path);
      if (!(companion instanceof TFile)) continue;
      const entry = (await this.loadCompanion(companion)).find((e) => e.id === a.id);
      if (!entry || entry.type !== 'question' || entry.status || !(entry.title.trim() || entry.body.trim())) continue;
      const { section, context } = anchorContext(doc, a, suffix, this.settings.contextLines);
      questions.push({ id: a.id, companion, label: anchorLabel(doc, a), section, context, title: entry.title, body: entry.body });
    }
    if (!questions.length) {
      new Notice(ids ? '先在卡片上写下问题，再问 Claude' : '这篇笔记没有需要回答的问题');
      return;
    }

    for (const q of questions) this.asking.add(q.id);
    this.refreshViews();
    const notice = new Notice(`Claude 正在回答 ${questions.length} 个问题…`, 0);
    try {
      const { text, usage } = await this.runClaude(buildPrompt(file.basename, questions));
      const answers = questions.length === 1 ? { [questions[0].id]: text } : parseBatch(text, questions.map((q) => q.id));
      let done = 0;
      for (const q of questions) {
        const answer = answers[q.id];
        if (!answer) continue;
        // Re-read: the card may have been edited while Claude was thinking.
        const entry = (await this.loadCompanion(q.companion)).find((e) => e.id === q.id);
        if (!entry) continue;
        const body = (entry.body ? entry.body + '\n\n' : '') + '**Claude：** ' + answer;
        await this.writeEntry(q.companion, Object.assign({}, entry, { body, status: ANSWERED }), null);
        done++;
      }
      const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
      new Notice(`Claude 回答了 ${done} 个问题（输入 ${input} token，输出 ${usage.output_tokens || 0} token）`);
      if (done < questions.length) new Notice(`有 ${questions.length - done} 个问题没拿到回答，可以再问一次`);
    } catch (err) {
      console.error(err);
      new Notice('Claude 回答失败：' + err.message, 10000);
    } finally {
      notice.hide();
      for (const q of questions) this.asking.delete(q.id);
      this.updateMarkers();
      this.refreshViews();
    }
  }

  // A question typed into the note and selected: answer it in a callout below.
  // The selected range and its plain text, or null (with a notice) when
  // nothing usable is selected.
  selectionInfo(editor, emptyHint) {
    const sel = editor.listSelections()[0];
    const from = Math.min(editor.posToOffset(sel.anchor), editor.posToOffset(sel.head));
    const to = Math.max(editor.posToOffset(sel.anchor), editor.posToOffset(sel.head));
    const doc = editor.getValue();
    const text = plainAnchors(doc.slice(from, to), this.settings.suffix).trim();
    if (!text) {
      new Notice(emptyHint);
      return null;
    }
    const hit = codeRanges(doc).filter(([s, e]) => from < e && to > s);
    if (doc.startsWith('---\n') && hit.some(([s]) => s === 0)) {
      new Notice('属性区里不能用 Claude');
      return null;
    }
    // Code blocks are allowed: the result goes below the block (or replaces the selected code).
    const fences = hit.filter(([s]) => isFenceStart(doc, s));
    const code = fences.length
      ? { start: fences[0][0], end: fences[fences.length - 1][1], lang: (/^\s*[`~]+\s*([\w+#-]*)/.exec(doc.slice(fences[0][0], fences[0][0] + 80)) || [])[1] || '', inside: fences.length === 1 && from > fences[0][0] && to <= fences[0][1] }
      : null;
    return { from, to, doc, text, code };
  }

  async askSelection(editor, file) {
    const sel = this.selectionInfo(editor, '先选中你写在笔记里的问题');
    if (!sel) return;
    const { section, context } = anchorContext(sel.doc, { from: sel.from }, this.settings.suffix, this.settings.contextLines);
    await this.insertClaude(editor, file, sel.to, {
      pending: 'Claude 正在回答…', title: 'Claude', done: '已回答', kind: 'ask',
      prompt: selectionPrompt(file.basename, sel.text, section, context),
    });
  }

  instructSelection(editor, file) {
    const sel = this.selectionInfo(editor, '先选中要让 Claude 处理的文字');
    if (!sel) return;
    new InstructModal(this.app, this.instructionChoices(), this.settings.outputMode, (instruction, mode) => {
      this.rememberInstruction(instruction);
      if (this.settings.outputMode !== mode) { this.settings.outputMode = mode; this.saveSettings(); }
      // Selected code: a sidenote or card can't live inside a code block, so the result is a block
      // below it, unless it replaces the selected code.
      const code = sel.code;
      if (code && mode !== 'replace') mode = 'block';
      if (code && code.inside) sel.text = '```' + code.lang + '\n' + sel.doc.slice(sel.from, sel.to).replace(/^\n+|\s+$/g, '') + '\n```';
      const { section, context } = anchorContext(sel.doc, { from: sel.from }, this.settings.suffix, this.settings.contextLines);
      const title = instruction.replace(/\s+/g, ' ').slice(0, 40);
      const kind = MANIM_RE.test(instruction) ? 'manim' : ANIM_RE.test(instruction) ? 'anim' : SANDBOX_RE.test(instruction) ? 'sandbox' : 'task';
      const prompt = taskPrompt(file.basename, instruction, sel.text, section, kind === 'task' ? context : '');
      if (kind !== 'task' || mode === 'block') {
        const pending = { manim: 'Claude 正在写 Manim 动画，写好后在本机渲染成视频…', anim: 'Claude 正在画动画图解…', sandbox: 'Claude 正在写交互演示，通常要 1 分钟左右…', task: `Claude 正在${title}…` }[kind];
        const system = { manim: MANIM_SYSTEM_PROMPT, anim: ANIM_SYSTEM_PROMPT, sandbox: SANDBOX_SYSTEM_PROMPT, task: TASK_SYSTEM_PROMPT }[kind];
        this.insertClaude(editor, file, sel.to, { pending, title: `Claude · ${title}`, done: '已完成', prompt, system, kind });
        return;
      }
      const rule = code && mode === 'replace'
        ? 'The selection is code inside a fenced code block and your output replaces it in place. Output only the replacement code: no code fences, no explanation, same language and indentation style.'
        : '';
      this.placeClaude(editor, file, sel, { mode, title, prompt, rule });
    }).open();
  }

  // ⌘⇧K results that are not a block below: a sidenote after the selection,
  // an annotation card on it, or a replacement of it. auto lets Claude choose.
  async placeClaude(editor, file, sel, { mode, title, prompt, rule }) {
    const raw = sel.doc.slice(sel.from, sel.to);
    if (mode === 'card') {
      const plan = planAnchor(sel.doc, sel.from, sel.to, this.settings.suffix);
      if (plan.error) { new Notice(plan.error + '（可以改用「旁注」）'); return; }
    }
    const notice = new Notice(`Claude 正在${title}…`, 0);
    try {
      const { text, usage } = await this.runClaude(prompt, TASK_SYSTEM_PROMPT, rule || MODE_RULES[mode]);
      const reply = mode === 'auto' ? parseModeReply(text) : { mode, text: text.trim() };
      // replacing code: drop a code fence Claude may have wrapped around it
      if (rule) reply.text = reply.text.replace(/^\s*(```|~~~)[^\n]*\n/, '').replace(/\n(```|~~~)\s*$/, '');
      if (!reply.text) throw new Error('Claude 没有返回内容');
      if (reply.mode === 'block') {
        notice.hide();
        const doc = editor.getValue();
        const at = locateText(doc, sel.from, sel.to, raw);
        const spot = answerSpot(doc, at ? at.to : sel.to);
        const gkey = this.recordGeneration({ prompt, kind: 'task', file: file.path });
        editor.replaceRange('\n\n' + claudeCallout(spot.indent, `Claude · ${title}`, reply.text, gkey) + (spot.before ? '\n' : ''), editor.offsetToPos(spot.pos));
        const cr = this.app.plugins.plugins['code-runner'];
        if (cr && cr.runPlots) cr.runPlots(file).catch((e) => console.warn('plots', e));
      } else if (reply.mode === 'card') {
        await this.cardFromClaude(file, sel, raw, title, reply.text);
      } else {
        let ok = false;
        await this.editSource(file, (d) => {
          const at = locateText(d, sel.from, sel.to, raw);
          ok = !!at;
          if (!at) return null;
          return reply.mode === 'replace'
            ? { from: at.from, to: at.to, insert: /^\s*/.exec(raw)[0] + reply.text.trim() + /\s*$/.exec(raw)[0] }
            : (() => { const q = safeInsertPos(d, at.to); return { from: q, to: q, insert: `^[${sidenoteText(reply.text)}]` }; })();
        });
        if (!ok) throw new Error('找不到原来选中的文字（被改动了），结果没有写入');
      }
      notice.hide();
      const where = { block: '插在下面', sidenote: '加了旁注', replace: '改写了选中文字', card: '写进了批注卡' }[reply.mode];
      const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
      new Notice(`Claude ${where}（输入 ${input} token，输出 ${usage.output_tokens || 0} token）`);
    } catch (err) {
      console.error(err);
      notice.hide();
      new Notice('Claude 失败：' + err.message, 10000);
    }
  }

  // Turn the selection into an annotation whose card holds Claude's answer
  // (or add the answer to the card already on it).
  async cardFromClaude(file, sel, raw, title, answer) {
    const suffix = this.settings.suffix;
    const companion = await this.ensureCompanion(file);
    const entries = await this.loadCompanion(companion);
    const doc = (this.findMarkdownView(file) || {}).editor ? this.findMarkdownView(file).editor.getValue() : await this.app.vault.read(file);
    const at = locateText(doc, sel.from, sel.to, raw);
    if (!at) throw new Error('找不到原来选中的文字（被改动了），结果没有写入');
    const plan = planAnchor(doc, at.from, at.to, suffix);
    if (plan.error) throw new Error(plan.error);
    const add = (e) => Object.assign({}, e, { body: (e.body ? e.body + '\n\n' : '') + '**Claude：** ' + answer, status: ANSWERED });
    if (plan.existing) {
      const entry = entries.find((e) => e.id === plan.existing.id);
      if (entry) await this.writeEntry(companion, add(entry), null);
      this.refreshViews();
      return;
    }
    const id = newId(new Set(entries.map((e) => e.id).concat(findAnchors(doc, suffix).map((x) => x.id))));
    const linktext = this.app.metadataCache.fileToLinktext(companion, file.path, true);
    const ins = anchorInsert(doc, plan, linktext, id);
    const order = findAnchors(apply(doc, ins), suffix).map((x) => x.id);
    await this.writeEntry(companion, add({ id, type: this.settings.defaultType, status: '', meta: [], title, body: '' }), order);
    let ok = false;
    await this.editSource(file, (d) => {
      const now = locateText(d, at.from, at.to, raw);
      ok = !!now;
      if (!now) return null;
      const p = planAnchor(d, now.from, now.to, suffix);
      return p.error || p.existing ? (ok = false, null) : anchorInsert(d, p, linktext, id);
    });
    if (!ok) throw new Error('笔记在 Claude 回答时被改动了，批注卡已写好但没能挂到文字上');
    this.refreshViews();
  }

  instructionChoices() {
    const recent = this.settings.recentInstructions.filter((i) => !PRESET_INSTRUCTIONS.includes(i));
    return [...PRESET_INSTRUCTIONS, ...recent];
  }

  rememberInstruction(instruction) {
    if (PRESET_INSTRUCTIONS.includes(instruction)) return;
    const rest = this.settings.recentInstructions.filter((i) => i !== instruction);
    this.settings.recentInstructions = [instruction, ...rest].slice(0, 5);
    this.saveSettings();
  }

  // Put a placeholder callout after the paragraph ending at `to`, run Claude,
  // then swap the placeholder for the result.
  async insertClaude(editor, file, to, { pending, title, done, prompt, system, kind }) {
    const doc = editor.getValue();
    const spot = answerSpot(doc, to);
    const key = 'ask-' + newId(new Set());
    const placeholder = claudeCallout(spot.indent, pending, '', key);
    editor.replaceRange('\n\n' + placeholder + (spot.before ? '\n' : ''), editor.offsetToPos(spot.pos));
    try {
      const { text, usage } = await this.runClaude(prompt, system);
      let found = false;
      const gkey = this.recordGeneration({ prompt, kind: kind || 'task', file: file.path });
      await this.editSource(file, (d) => {
        const p = planReplaceCallout(d, key, claudeCallout(spot.indent, title, text, gkey));
        found = !!p;
        return p;
      });
      if (!found) {
        new Notice('Claude 写好了，但笔记里的占位 callout 已被删除，结果没有写入');
        return;
      }
      { const cr = this.app.plugins.plugins['code-runner']; if (cr && cr.runPlots) cr.runPlots(file).catch((e) => console.warn('plots', e)); }
      const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
      new Notice(`Claude ${done}（输入 ${input} token，输出 ${usage.output_tokens || 0} token）`);
    } catch (err) {
      console.error(err);
      await this.editSource(file, (d) => planReplaceCallout(d, key, null));
      new Notice('Claude 失败：' + err.message, 10000);
    }
  }

  // Remember how a result was made so ↻ can make it again; returns its key.
  recordGeneration(rec) {
    const gens = this.settings.generations || {};
    const key = 'g-' + newId(new Set(Object.keys(gens).map((k) => k.slice(2))));
    gens[key] = rec;
    const keys = Object.keys(gens);
    for (const k of keys.slice(0, Math.max(0, keys.length - GEN_KEEP))) delete gens[k];
    this.settings.generations = gens;
    this.saveSettings();
    return key;
  }

  systemFor(kind) {
    return { ask: SYSTEM_PROMPT, anim: ANIM_SYSTEM_PROMPT, sandbox: SANDBOX_SYSTEM_PROMPT, manim: MANIM_SYSTEM_PROMPT }[kind] || TASK_SYSTEM_PROMPT;
  }

  // For a result made before ↻ existed (no record): rebuild the request from
  // its title and the paragraph above it.
  guessGeneration(doc, block, file) {
    const before = doc.slice(0, block.from).replace(/\s+$/, '');
    const para = before.slice(before.lastIndexOf('\n\n') + 1).trim().slice(-1500);
    const instruction = block.title.replace(/^Claude\s*·?\s*/, '').trim();
    const kind = /^```manim/m.test(block.body) ? 'manim' : /^```anim/m.test(block.body) ? 'anim' : /^```sandbox/m.test(block.body) ? 'sandbox' : instruction ? 'task' : 'ask';
    const prompt = kind === 'ask'
      ? selectionPrompt(file.basename, para, '', para)
      : taskPrompt(file.basename, instruction || 'Explain this', para, '', '');
    return { prompt, kind, file: file.path };
  }

  async sourceText(file) {
    const view = this.findMarkdownView(file);
    return view ? view.editor.getValue() : this.app.vault.read(file);
  }

  // ↻ on a Claude result: ask what is wrong (errors filled in), then replace
  // the result with a new one. `where` is { key } or { pos } or { title }.
  async regenerate(file, where, el) {
    const doc = await this.sourceText(file);
    let block = where.key ? claudeCalloutByKey(doc, where.key) : null;
    if (!block && where.pos != null) block = claudeCalloutAt(doc, where.pos);
    if (!block && where.title) {
      const i = doc.split('\n').findIndex((l) => { const m = CLAUDE_HEAD_RE.exec(l); return m && m[3].trim() === where.title; });
      if (i >= 0) block = claudeCalloutAt(doc, doc.split('\n').slice(0, i).join('\n').length + (i ? 1 : 0));
    }
    if (!block) { new Notice('找不到这个 Claude 结果'); return; }
    if (block.key.startsWith('ask-')) { new Notice('Claude 还在写这一块'); return; }
    const { result, errors } = splitOutputs(block.body);
    const found = [...errors.map((e) => '运行出错：' + e)];
    const frameErr = (el && this.frameErrors.get(el)) || (block.key && this.frameErrors.get(block.key));
    if (frameErr) found.push('交互演示报错：' + frameErr);
    const animErr = el && el.querySelector('.anim-errors');
    if (animErr && animErr.textContent.trim()) found.push(animErr.classList.contains('manim-error') ? animErr.textContent.trim() : '动画图解报错：' + animErr.textContent.trim());
    const rec = (block.key && (this.settings.generations || {})[block.key]) || this.guessGeneration(doc, block, file);
    new RegenModal(this.app, block.title, found.join('\n'), (feedback) => this.runRegenerate(file, block, rec, result, feedback)).open();
  }

  async runRegenerate(file, block, rec, previous, feedback) {
    const doc = await this.sourceText(file);
    const now = block.key ? claudeCalloutByKey(doc, block.key) : (doc.slice(block.from, block.to) === block.text ? block : null);
    if (!now) { new Notice('这块结果已经被改动或删除了'); return; }
    const pend = 'ask-' + newId(new Set());
    const firstLine = now.text.split('\n')[0];
    const pendHead = `${now.indent}> [!claude|${pend}] Claude 正在重新生成…`;
    await this.editSource(file, (d) => {
      const at = d.indexOf(now.text);
      return at < 0 ? null : { from: at, to: at + firstLine.length, insert: pendHead };
    });
    const restore = () => this.editSource(file, (d) => {
      const b = claudeCalloutByKey(d, pend);
      return b ? { from: b.from, to: b.from + pendHead.length, insert: firstLine } : null;
    });
    const notice = new Notice('Claude 正在重新生成…', 0);
    try {
      const prompt = regeneratePrompt(rec.prompt, previous, feedback);
      const { text, usage } = await this.runClaude(prompt, this.systemFor(rec.kind), rec.kind === 'task' ? MODE_RULES.block : '');
      if (!text.trim()) throw new Error('Claude 没有返回内容');
      const gkey = this.recordGeneration(rec);
      let ok = false;
      await this.editSource(file, (d) => {
        const b = claudeCalloutByKey(d, pend);
        ok = !!b;
        return b ? { from: b.from, to: b.to, insert: claudeCallout(now.indent, now.title || 'Claude', text.trim(), gkey) } : null;
      });
      notice.hide();
      if (!ok) { new Notice('Claude 写好了，但这块结果已被删除，没有写入'); return; }
      const cr = this.app.plugins.plugins['code-runner'];
      if (cr && cr.runPlots) cr.runPlots(file).catch((e) => console.warn('plots', e));
      const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
      new Notice(`Claude 重新生成好了（输入 ${input} token，输出 ${usage.output_tokens || 0} token）`);
    } catch (err) {
      console.error(err);
      notice.hide();
      await restore();
      new Notice('重新生成失败：' + err.message, 10000);
    }
  }

  // ↻ in the title of each finished Claude result (reading view and live preview).
  addRegenButtons(root, ctx) {
    const callouts = root.matches && root.matches('.callout[data-callout="claude"]') ? [root] : [...root.querySelectorAll('.callout[data-callout="claude"]')];
    for (const c of callouts) {
      const key = (c.getAttribute('data-callout-metadata') || '').trim();
      const head = c.querySelector(':scope > .callout-title');
      if (!head || key.startsWith('ask-') || head.querySelector('.margin-notes-regen')) continue;
      const btn = head.createEl('button', { cls: 'margin-notes-regen clickable-icon', attr: { 'aria-label': '重新生成（可以说哪里有问题）' } });
      setIcon(btn, 'refresh-cw');
      btn.createSpan({ text: '重新生成' });
      btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
        if (!(file instanceof TFile)) return;
        const info = ctx.getSectionInfo && ctx.getSectionInfo(c);
        const title = (head.querySelector('.callout-title-inner') || head).textContent.replace('重新生成', '').trim();
        const where = key ? { key } : info ? { pos: info.text.split('\n').slice(0, info.lineStart).join('\n').length + 1 } : { title };
        this.regenerate(file, where, c);
      });
    }
  }

  // The interactive demo frames report script errors with postMessage.
  onFrameMessage(ev) {
    const msg = ev.data && ev.data.sandboxError;
    if (!msg) return;
    for (const f of document.querySelectorAll('iframe')) {
      if (f.contentWindow !== ev.source) continue;
      const c = f.closest('.callout[data-callout="claude"]');
      if (!c) return;
      this.frameErrors.set(c, msg);
      const key = (c.getAttribute('data-callout-metadata') || '').trim();
      if (key) this.frameErrors.set(key, msg);
      return;
    }
  }

  refreshViews() {
    for (const v of this.views()) v.refresh();
  }

  setFocused(id) {
    this.focusedId = id;
    for (const el of document.querySelectorAll('.margin-note[data-id], .mn-card[data-id]')) el.toggleClass('is-focused', el.dataset.id === id);
  }

  flash(selector) {
    for (const el of document.querySelectorAll(selector)) {
      el.removeClass('is-flash');
      void el.offsetWidth;
      el.addClass('is-flash');
      window.setTimeout(() => el.removeClass('is-flash'), 1300);
    }
  }

  // --- Markers in the note -------------------------------------------------

  renderMarker({ text, icon, id, companionPath, sourcePath }) {
    const el = createSpan({ cls: 'margin-note' + (icon ? ' is-icon' : '') });
    el.dataset.id = id;
    el.dataset.companion = companionPath || '';
    if (!icon) renderInline(el.createSpan({ cls: 'margin-note-text' }), text);
    el.createSpan({ cls: 'margin-note-badge' });
    // Keep the editor from putting the cursor in it (which would show the raw link).
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const file = this.app.vault.getAbstractFileByPath(sourcePath);
      if (file instanceof TFile) this.openCard(file, id);
    });
    this.applyMarkerState(el);
    return el;
  }

  applyMarkerState(el) {
    const entry = this.peekEntry(el.dataset.companion, el.dataset.id);
    const type = entry ? typeOf(entry.type) : 'missing';
    for (const t of [...Object.keys(TYPES), 'missing']) el.toggleClass('mn-type-' + t, t === type && entry !== undefined);
    el.toggleClass('is-answered', !!entry && entry.status === ANSWERED);
    el.toggleClass('is-resolved', !!entry && entry.status === RESOLVED);
    el.toggleClass('is-focused', el.dataset.id === this.focusedId);
    el.setAttr('aria-label', entry ? (entry.title || TYPES[type].label) : entry === null ? '批注笔记里找不到这一条' : '');
    const badge = el.querySelector('.margin-note-badge');
    const iconName = type === 'missing' ? 'circle-alert' : TYPES[type].icon;
    if (badge && badge.dataset.icon !== iconName) {
      badge.empty();
      setIcon(badge, iconName);
      badge.dataset.icon = iconName;
    }
  }

  updateMarkers() {
    for (const el of document.querySelectorAll('.margin-note[data-id]')) this.applyMarkerState(el);
  }

  processReading(root, sourcePath) {
    for (const a of root.querySelectorAll('a.internal-link')) {
      const href = a.getAttr('data-href') || '';
      const m = /^(.*)#\^([A-Za-z0-9-]+)$/.exec(href);
      const text = a.textContent;
      if (!m || !isCompanionName(m[1], this.settings.suffix) || !text || text === href) continue;
      const companion = this.app.metadataCache.getFirstLinkpathDest(m[1], sourcePath);
      a.replaceWith(this.renderMarker({ text, icon: isIconAlias(text), id: m[2], companionPath: companion ? companion.path : '', sourcePath }));
    }
  }

  livePreviewExtension() {
    const plugin = this;

    class AnchorWidget extends WidgetType {
      constructor(anchor, companionPath, sourcePath) {
        super();
        this.anchor = anchor;
        this.companionPath = companionPath;
        this.sourcePath = sourcePath;
      }

      eq(other) {
        return other.anchor.id === this.anchor.id && other.anchor.text === this.anchor.text
          && other.companionPath === this.companionPath && other.sourcePath === this.sourcePath;
      }

      toDOM() {
        const a = this.anchor;
        return plugin.renderMarker({ text: a.text, icon: a.icon, id: a.id, companionPath: this.companionPath, sourcePath: this.sourcePath });
      }

      ignoreEvent() {
        return true;
      }
    }

    const build = (view, code) => {
      if (!view.state.field(editorLivePreviewField, false)) return Decoration.none;
      const info = view.state.field(editorInfoField, false);
      const sourcePath = info && info.file ? info.file.path : '';
      // The raw link shows while the cursor is in it, but only while the
      // editor has focus, so working in the sidebar leaves the markers rendered.
      const selection = view.hasFocus ? view.state.selection.ranges : [];
      const decorations = [];
      const seen = new Set();
      for (const { from, to } of view.visibleRanges) {
        for (let pos = from; pos <= to;) {
          const line = view.state.doc.lineAt(pos);
          pos = line.to + 1;
          if (seen.has(line.number) || code.has(line.number)) continue;
          seen.add(line.number);
          for (const a of findAnchors(line.text, plugin.settings.suffix)) {
            const start = line.from + a.from;
            const end = line.from + a.to;
            if (selection.some((r) => r.from <= end && r.to >= start)) continue;
            const companion = plugin.app.metadataCache.getFirstLinkpathDest(a.target, sourcePath);
            decorations.push(Decoration.replace({ widget: new AnchorWidget(a, companion ? companion.path : '', sourcePath) }).range(start, end));
          }
        }
      }
      return Decoration.set(decorations, true);
    };

    return ViewPlugin.fromClass(class {
      constructor(view) {
        this.code = codeLines(view.state.doc);
        this.decorations = build(view, this.code);
      }

      update(u) {
        if (u.docChanged) this.code = codeLines(u.state.doc);
        const modeChanged = u.startState.field(editorLivePreviewField, false) !== u.state.field(editorLivePreviewField, false);
        if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || modeChanged) this.decorations = build(u.view, this.code);
      }
    }, { decorations: (v) => v.decorations });
  }
}

// ---------------------------------------------------------------------------
// The sidebar

class MarginNotesView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.file = null;
    this.signature = '';
    this.dirty = false;
    this.renderToken = 0;
    this.saveTimers = new Map();
    this.pending = new Map(); // id -> unsaved entry
    this.items = new Map(); // id -> card item the pending entry belongs to
    this.renderComp = null;
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return '批注';
  }

  getIcon() {
    return 'message-square-text';
  }

  async onOpen() {
    this.contentEl.addClass('margin-notes-view');
    // Re-rendering is held back while a card is being edited.
    // Checked a moment later, because moving from a card's title to its body
    // briefly leaves nothing focused.
    this.registerDomEvent(this.contentEl, 'focusout', () => {
      window.setTimeout(() => {
        if (this.dirty && !this.isEditing()) {
          this.dirty = false;
          this.render();
        }
      }, 50);
    });
    await this.setFile(this.plugin.lastFile, true);
  }

  async onClose() {
    await this.flushAll();
  }

  isEditing() {
    const a = document.activeElement;
    return !!a && this.contentEl.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA');
  }

  async setFile(file, force) {
    if (file === this.file && !force) return;
    this.file = file;
    await this.render(force);
  }

  refresh() {
    if (this.isEditing()) {
      this.dirty = true;
      return Promise.resolve();
    }
    return this.render();
  }

  async collect() {
    const plugin = this.plugin;
    const file = this.file;
    if (!(file instanceof TFile) || file.extension !== 'md') return null;
    const doc = await plugin.readSource(file);
    const entriesOf = async (companion) => (companion ? plugin.cache.get(companion.path) || plugin.loadCompanion(companion) : []);
    const items = [];
    for (const a of findAnchors(doc, plugin.settings.suffix)) {
      const companion = plugin.app.metadataCache.getFirstLinkpathDest(a.target, file.path);
      const entry = (await entriesOf(companion)).find((e) => e.id === a.id) || null;
      items.push({ id: a.id, label: anchorLabel(doc, a), icon: a.icon, entry, companion });
    }
    const own = plugin.app.vault.getAbstractFileByPath(plugin.companionPathFor(file));
    if (own instanceof TFile) {
      const used = new Set(items.map((i) => i.id));
      for (const entry of await entriesOf(own)) {
        if (!used.has(entry.id)) items.push({ id: entry.id, label: '', entry, companion: own, orphan: true });
      }
    }
    return { file, items };
  }

  async render(force) {
    const token = ++this.renderToken;
    const data = await this.collect();
    if (token !== this.renderToken) return;
    const filter = this.plugin.settings.filter;
    const asking = this.plugin.asking;
    const sig = JSON.stringify(data && [data.file.path, filter, data.items.map((i) => [i.id, i.label, i.orphan, i.entry && serializeEntry(i.entry), asking.has(i.id)])]);
    if (sig === this.signature && !force) return;
    this.signature = sig;

    if (this.renderComp) this.removeChild(this.renderComp);
    this.renderComp = this.addChild(new Component());
    const root = this.contentEl;
    root.empty();
    if (!data) {
      root.createDiv({ cls: 'mn-empty', text: '打开一篇笔记，就能在这里看到它的批注。' });
      return;
    }

    const isOpen = (i) => !i.entry || (i.entry.type === 'question' && i.entry.status !== RESOLVED);
    const header = root.createDiv({ cls: 'mn-header' });
    header.createDiv({ cls: 'mn-file', text: data.file.basename });
    const bar = header.createDiv({ cls: 'mn-bar' });
    const tab = (key, label, count) => {
      const b = bar.createEl('button', { cls: 'mn-tab' + (filter === key ? ' is-active' : ''), text: `${label} ${count}` });
      b.addEventListener('click', async () => {
        this.plugin.settings.filter = key;
        await this.plugin.saveSettings();
        this.render(true);
      });
    };
    tab('all', '全部', data.items.length);
    tab('open', '未解决', data.items.filter(isOpen).length);
    const askable = data.items.filter((i) => i.entry && i.entry.type === 'question' && !i.entry.status
      && (i.entry.title.trim() || i.entry.body.trim()) && !asking.has(i.id));
    if (Platform.isDesktopApp && askable.length > 1) {
      const all = bar.createSpan({ cls: 'clickable-icon mn-ask-all', attr: { 'aria-label': `让 Claude 一次回答 ${askable.length} 个未解决的问题` } });
      setIcon(all, 'sparkles');
      all.addEventListener('click', () => this.plugin.askClaude(data.file));
    }
    const add = bar.createSpan({ cls: 'clickable-icon mn-add', attr: { 'aria-label': '在笔记的光标处添加批注（⌘⇧A）' } });
    setIcon(add, 'plus');
    add.addEventListener('click', () => {
      const view = this.plugin.findMarkdownView(data.file);
      if (view) this.plugin.addFromEditor(view);
    });

    const list = root.createDiv({ cls: 'mn-list' });
    const shown = data.items.filter((i) => filter !== 'open' || isOpen(i));
    if (!shown.length) {
      list.createDiv({
        cls: 'mn-empty',
        text: data.items.length ? '没有未解决的问题了。' : '这篇笔记还没有批注。选中一段文字（或把光标放在空行）按 ⌘⇧A 添加。',
      });
    }
    for (const item of shown) this.buildCard(list, item, data.file);
  }

  buildCard(list, item, file) {
    const e = item.entry;
    const type = e ? typeOf(e.type) : 'missing';
    const card = list.createDiv({ cls: `mn-card mn-type-${type}` });
    card.dataset.id = item.id;
    card.toggleClass('is-focused', item.id === this.plugin.focusedId);
    card.toggleClass('is-orphan', !!item.orphan);
    if (e) {
      card.toggleClass('is-answered', e.status === ANSWERED);
      card.toggleClass('is-resolved', e.status === RESOLVED);
    }
    card.addEventListener('click', () => this.plugin.setFocused(item.id));

    const head = card.createDiv({ cls: 'mn-head' });
    const chip = head.createSpan({ cls: 'mn-chip', attr: { 'aria-label': e ? '改类型' : '' } });
    setIcon(chip, type === 'missing' ? 'circle-alert' : TYPES[type].icon);
    if (e) {
      chip.addEventListener('click', (ev) => {
        const menu = new Menu();
        for (const [key, t] of Object.entries(TYPES)) {
          menu.addItem((i) => i.setTitle(t.label).setIcon(t.icon).setChecked(key === e.type).onClick(() => this.update(item, { type: key })));
        }
        menu.showAtMouseEvent(ev);
      });
    }

    const quote = head.createDiv({ cls: 'mn-quote' });
    if (item.orphan) quote.setText('原文里的标记已删除');
    else renderInline(quote, item.label || '（空白处的批注）');
    if (!item.orphan) {
      quote.addClass('is-link');
      quote.setAttr('aria-label', '跳到原文');
      quote.addEventListener('click', () => this.plugin.reveal(file, item.id));
    }

    if (e && e.type === 'question') {
      const pill = head.createSpan({ cls: 'mn-status', text: STATUS_LABEL[e.status] || e.status });
      pill.setAttr('aria-label', e.status === RESOLVED ? '改回未解决' : '标记为已解决');
      pill.addEventListener('click', (ev) => {
        if (e.status !== ANSWERED) {
          this.update(item, { status: e.status === RESOLVED ? '' : RESOLVED });
          return;
        }
        const menu = new Menu();
        menu.addItem((i) => i.setTitle('标记为已解决').setIcon('circle-check').onClick(() => this.update(item, { status: RESOLVED })));
        menu.addItem((i) => i.setTitle('还有疑问（改回未解决）').setIcon('circle-help').onClick(() => this.update(item, { status: '' })));
        menu.showAtMouseEvent(ev);
      });
    }

    const asking = this.plugin.asking.has(item.id);
    const canAsk = Platform.isDesktopApp && !item.orphan && e && e.type === 'question' && !e.status;
    if (asking || canAsk) {
      const ask = head.createSpan({ cls: 'clickable-icon mn-ask' + (asking ? ' is-asking' : ''), attr: { 'aria-label': asking ? 'Claude 正在回答…' : '问 Claude' } });
      setIcon(ask, asking ? 'loader' : 'sparkles');
      if (!asking) ask.addEventListener('click', () => this.plugin.askClaude(file, [item.id]));
    }

    const more = head.createSpan({ cls: 'clickable-icon mn-more', attr: { 'aria-label': '更多' } });
    setIcon(more, 'more-horizontal');
    more.addEventListener('click', (ev) => {
      const menu = new Menu();
      if (canAsk && !asking) menu.addItem((i) => i.setTitle('问 Claude').setIcon('sparkles').onClick(() => this.plugin.askClaude(file, [item.id])));
      if (!item.orphan) menu.addItem((i) => i.setTitle('跳到原文').setIcon('locate').onClick(() => this.plugin.reveal(file, item.id)));
      if (item.companion) {
        menu.addItem((i) => i.setTitle('在批注笔记里打开').setIcon('file-text').onClick(() => {
          this.app.workspace.openLinkText(`${item.companion.path}#^${item.id}`, file.path, true);
        }));
        menu.addItem((i) => i.setTitle('复制链接').setIcon('link').onClick(() => {
          const link = this.app.metadataCache.fileToLinktext(item.companion, file.path, true);
          navigator.clipboard.writeText(`[[${link}#^${item.id}]]`);
          new Notice('已复制');
        }));
      }
      menu.addSeparator();
      menu.addItem((i) => i.setTitle(item.orphan ? '删除这条批注' : '删除批注（保留原文文字）').setIcon('trash').setWarning(true)
        .onClick(() => this.plugin.removeAnnotation(file, item.id)));
      menu.showAtMouseEvent(ev);
    });

    if (!e) {
      const missing = card.createDiv({ cls: 'mn-missing', text: '批注笔记里没有这一条。' });
      const fix = missing.createEl('button', { text: '重新创建' });
      fix.addEventListener('click', async () => {
        const companion = item.companion || await this.plugin.ensureCompanion(file);
        await this.plugin.writeEntry(companion, { id: item.id, type: this.plugin.settings.defaultType, status: '', meta: [], title: '', body: '' }, null);
        await this.render(true);
        this.focusCard(item.id, true);
      });
      return;
    }

    const draft = this.pending.get(item.id) || Object.assign({}, e);
    const title = card.createEl('input', { cls: 'mn-title', type: 'text', placeholder: TYPES[type].placeholder });
    title.value = draft.title;
    const body = card.createDiv({ cls: 'mn-body' });
    const save = () => this.schedule(item, draft);

    title.addEventListener('input', () => {
      draft.title = title.value;
      save();
    });
    title.addEventListener('blur', () => this.flush(item.id));
    title.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        editBody();
      }
    });

    const showBody = () => {
      body.empty();
      body.removeClass('is-editing');
      if (!draft.body) {
        body.createSpan({ cls: 'mn-placeholder', text: '写点笔记…' });
        return;
      }
      MarkdownRenderer.render(this.app, draft.body, body, item.companion.path, this.renderComp);
    };
    const editBody = () => {
      if (body.hasClass('is-editing')) return;
      body.empty();
      body.addClass('is-editing');
      const ta = body.createEl('textarea', { cls: 'mn-textarea', attr: { rows: 2, placeholder: '写点笔记…（支持 Markdown 和公式）' } });
      ta.value = draft.body;
      const grow = () => {
        ta.style.height = 'auto';
        ta.style.height = ta.scrollHeight + 'px';
      };
      ta.addEventListener('input', () => {
        draft.body = ta.value;
        grow();
        save();
      });
      ta.addEventListener('blur', () => {
        draft.body = ta.value.replace(/\s+$/, '');
        this.flush(item.id);
        showBody();
      });
      ta.focus();
      grow();
    };
    if (asking) {
      // Editing now would race with the answer being written.
      title.disabled = true;
      showBody();
      card.createDiv({ cls: 'mn-asking', text: 'Claude 正在回答…' });
      return;
    }
    body.addEventListener('click', (ev) => {
      if (ev.target.closest('a, .internal-link, .external-link')) return;
      editBody();
    });
    showBody();
  }

  schedule(item, draft) {
    this.pending.set(item.id, draft);
    window.clearTimeout(this.saveTimers.get(item.id));
    this.saveTimers.set(item.id, window.setTimeout(() => this.flush(item.id), 700));
    this.items.set(item.id, item);
  }

  flushAll() {
    return Promise.all([...this.saveTimers.keys()].map((id) => this.flush(id)));
  }

  async flush(id) {
    window.clearTimeout(this.saveTimers.get(id));
    this.saveTimers.delete(id);
    const draft = this.pending.get(id);
    const item = this.items.get(id);
    if (!draft || !item) return;
    this.pending.delete(id);
    try {
      await this.plugin.writeEntry(item.companion, draft, null);
    } catch (err) {
      console.error(err);
      new Notice('保存批注失败：' + err.message);
    }
  }

  async update(item, patch) {
    await this.flush(item.id);
    await this.plugin.writeEntry(item.companion, Object.assign({}, item.entry, patch), null);
    this.plugin.updateMarkers();
    await this.render(true);
  }

  async focusCard(id, editTitle) {
    const find = () => this.contentEl.querySelector(`.mn-card[data-id="${CSS.escape(id)}"]`);
    let card = find();
    if (!card && this.plugin.settings.filter !== 'all') {
      this.plugin.settings.filter = 'all';
      await this.render(true);
      card = find();
    }
    if (!card) return;
    card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    this.plugin.flash(`.mn-card[data-id="${CSS.escape(id)}"]`);
    if (editTitle) {
      const title = card.querySelector('.mn-title');
      if (title) title.focus();
    }
  }
}

// ⌘⇧K: pick or type what Claude should do with the selection.
class InstructModal extends Modal {
  constructor(app, choices, mode, onSubmit) {
    super(app);
    this.choices = choices;
    this.mode = OUTPUT_MODES[mode] ? mode : 'auto';
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle('让 Claude 处理选中文字');
    contentEl.addClass('margin-notes-instruct');
    const modes = contentEl.createDiv('margin-notes-instruct-modes');
    const modeHint = contentEl.createDiv('margin-notes-instruct-modehint');
    const keys = Object.keys(OUTPUT_MODES);
    const buttons = {};
    const pick = (m) => {
      this.mode = m;
      for (const [k, b] of Object.entries(buttons)) b.toggleClass('is-active', k === m);
      modeHint.setText(OUTPUT_MODES[m].hint);
    };
    keys.forEach((k, i) => {
      buttons[k] = modes.createEl('button', { text: OUTPUT_MODES[k].label, attr: { title: `⌘${i + 1}` } });
      buttons[k].addEventListener('click', () => { pick(k); input.focus(); });
    });
    const input = contentEl.createEl('textarea', {
      attr: { rows: 2, placeholder: '想让 Claude 做什么？比如：整理成三段，每段一个小标题' },
    });
    const submit = (text) => {
      const instruction = text.trim();
      if (!instruction) return;
      this.close();
      this.onSubmit(instruction, this.mode);
    };
    pick(this.mode);
    input.addEventListener('keydown', (e) => {
      const n = Number(e.key);
      if ((e.metaKey || e.ctrlKey) && n >= 1 && n <= keys.length) {
        e.preventDefault();
        pick(keys[n - 1]);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submit(input.value);
      }
    });
    const chips = contentEl.createDiv('margin-notes-instruct-chips');
    for (const c of this.choices) {
      chips.createEl('button', { text: c }).addEventListener('click', () => submit(c));
    }
    contentEl.createDiv({ cls: 'margin-notes-instruct-hint', text: '结果放哪里：上面选（⌘1–5）· Enter 发送，Shift+Enter 换行；点下面的按钮直接发送' });
    window.setTimeout(() => input.focus(), 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ↻ 重新生成: what is wrong with the result (errors found are filled in).
class RegenModal extends Modal {
  constructor(app, title, found, onSubmit) {
    super(app);
    this.title = title;
    this.found = found;
    this.onSubmit = onSubmit;
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle('重新生成：' + (this.title || 'Claude'));
    contentEl.addClass('margin-notes-instruct');
    const input = contentEl.createEl('textarea', {
      attr: { rows: 5, placeholder: '哪里有问题？比如：滑块拖动后图不更新；公式写错了；太长，压缩成三点。留空就让 Claude 自己检查后重写' },
    });
    input.value = this.found ? this.found + '\n' : '';
    const submit = () => { this.close(); this.onSubmit(input.value); };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    });
    const row = contentEl.createDiv('margin-notes-instruct-chips');
    row.createEl('button', { text: '重新生成', cls: 'mod-cta' }).addEventListener('click', submit);
    contentEl.createDiv({ cls: 'margin-notes-instruct-hint', text: (this.found ? '已自动填入检测到的报错，可以再补充。' : '') + 'Enter 发送，Shift+Enter 换行。新结果会替换这一块（⌘Z 可撤销）。' });
    window.setTimeout(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }, 0);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class MarginNotesSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: '选中文字（或把光标放在空行）按 ⌘⇧A 添加批注；内容写在右侧「批注」侧栏里，存到旁边的「笔记名 批注.md」。快捷键可以在「设置 → 快捷键」里改。',
    });
    new Setting(containerEl)
      .setName('批注笔记的后缀')
      .setDesc('「论文」的批注存在「论文' + s.suffix + '.md」。改了以后，已有批注的链接不会自动跟着改。')
      .addText((t) => t.setValue(s.suffix).onChange(async (v) => {
        if (!v.trim()) return;
        s.suffix = v;
        await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName('批注笔记存放位置')
      .setDesc('留空则和原笔记放在同一个文件夹；也可以填一个固定文件夹，例如「批注」')
      .addText((t) => t.setPlaceholder('和原笔记同一文件夹').setValue(s.folder).onChange(async (v) => {
        s.folder = v;
        await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName('新批注的默认类型')
      .addDropdown((d) => {
        for (const [key, t] of Object.entries(TYPES)) d.addOption(key, t.label);
        d.setValue(s.defaultType).onChange(async (v) => {
          s.defaultType = v;
          await this.plugin.saveSettings();
        });
      });

    if (!Platform.isDesktopApp) return;
    new Setting(containerEl).setName('问 Claude').setHeading();
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: '问题卡片上的 ✨ 会把问题和标记附近的几行原文交给本机的 Claude Code 命令行（claude -p，不带工具），回答写回卡片。需要先在终端运行 claude 并 /login。',
    });
    new Setting(containerEl)
      .setName('模型')
      .setDesc('解释概念用 Haiku 或 Sonnet 就够了；更难的推导再换 Opus。存了 Gemini key 的话也能选 Gemini。claude 命令的路径在「设置 → 插件管理」里。')
      .addDropdown((d) => {
        addModelOptions(this.app, d, s.model);
        d.setValue(s.model).onChange(async (v) => {
          s.model = v;
          await this.plugin.saveSettings();
        });
      });
    new Setting(containerEl)
      .setName('附带的上下文行数')
      .setDesc('标记所在行的上下各取几行原文一起发给 Claude。行数越多回答越准，token 也越多。')
      .addSlider((sl) => sl.setLimits(0, 10, 1).setValue(s.contextLines).setDynamicTooltip().onChange(async (v) => {
        s.contextLines = v;
        await this.plugin.saveSettings();
      }));
  }
}

module.exports = MarginNotesPlugin;
// For tests.
Object.assign(module.exports, {
  findAnchors, codeRanges, planAnchor, anchorInsert, planRemoveAnchor, parseCompanion, serializeEntry, planUpsert, planDeleteEntry, anchorLabel, newId,
  plainAnchors, anchorContext, buildPrompt, parseBatch, answerSpot, claudeCallout, planReplaceCallout, selectionPrompt,
  taskPrompt, ANIM_SYSTEM_PROMPT, ANIM_RE, SANDBOX_RE, parseModeReply, sidenoteText, locateText, MODE_RULES, safeInsertPos, spanAt,
  SYSTEM_PROMPT, TASK_SYSTEM_PROMPT, regulationText, claudeCalloutAt, claudeCalloutByKey, splitOutputs, regeneratePrompt,
});
