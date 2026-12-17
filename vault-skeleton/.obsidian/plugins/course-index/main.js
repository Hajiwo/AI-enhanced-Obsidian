'use strict';

// 课程索引 — keeps a course's index note in step with the files in its folder.
//
// The index note holds a ```course-index``` block (rendered as a button bar),
// a lecture table and one section per lecture with the slides embedded:
//   | # | Lecture | Slides | Notes |
//   | 03 | Control | [[03_control.pdf]] | [[Control]] |
//   ## 03 Control
//   ![[03_control.pdf#height=600]]
// 「更新资料」 adds every file in the folder (and its subfolders) that the index
// doesn't link yet; a leading number in the file name (03_control, L2_Waveye,
// Lecture 4 - x) picks the lecture. Files without one go under 「其他资料」.
// 「生成笔记」 sends the slide text of lectures that have no note (or an empty
// one) to the Claude Code CLI (`claude -p`, no tools) and writes the note next
// to the index, linked from the table.
//
// Plain CommonJS so it runs without a build step.

const obsidian = require('obsidian');
const { Plugin, PluginSettingTab, Setting, Notice, Modal, TFile, TFolder, setIcon, loadPdfJs, normalizePath } = obsidian;

const BLOCK = 'course-index';
const DEFAULT_SETTINGS = {
  claudePath: '', model: 'sonnet', extensions: 'pdf', embedHeight: 600, maxChars: 150000,
  autoArchive: true, identify: true, identifyModel: 'haiku', offerNotes: true,
  homeBg: true, noteBg: false, homeBgSpeed: 1, homeBgPicture: '', // '' = <config>/home-bg/moon.jpg
};
const MODELS = { haiku: 'Haiku（最省）', sonnet: 'Sonnet（默认）', opus: 'Opus（最强）' };
// Model choices come from the 插件管理 plugin: Claude's, plus Gemini's when a key is saved.
function addModelOptions(app, d, current) {
  const hub = app.plugins.plugins['ai-hub'];
  const list = hub ? hub.api.models() : MODELS;
  for (const [k, v] of Object.entries(list)) d.addOption(k, v);
  if (current && !list[current]) d.addOption(current, current);
}
const OTHER_HEADING = '## 其他资料';

// ---------------------------------------------------------------------------
// Index syntax (pure functions, no Obsidian APIs)

const pad = (n) => String(n).padStart(2, '0');
const numOf = (s) => (/^\d+$/.test(String(s).trim()) ? Number(s) : null);

// "03_control" → { num: '03', title: 'Control' }; "L2_Waveye" → 02; "2026 DRSN Slides" → null.
const LECTURE_RE = /^(?:(?:lecture|lec|vorlesung|vl|chapter|kapitel|ch|l|v)[ _.-]*)?(\d{1,3})(?:[ _.-]+(.*))?$/i;
function lectureOf(basename) {
  const m = LECTURE_RE.exec(basename.trim());
  if (!m) return null;
  const words = (m[2] || '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return { num: pad(Number(m[1])), title: words ? words[0].toUpperCase() + words.slice(1) : `Lecture ${Number(m[1])}` };
}

// Table cells, keeping \| inside aliased links.
function splitRow(line) {
  const cells = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && line[i + 1] === '|') {
      cur += '\\|';
      i++;
    } else if (line[i] === '|') {
      cells.push(cur);
      cur = '';
    } else cur += line[i];
  }
  cells.push(cur);
  if (cells.length && !cells[0].trim()) cells.shift();
  if (cells.length && !cells[cells.length - 1].trim()) cells.pop();
  const out = cells.map((c) => c.trim());
  while (out.length < 4) out.push('');
  return out;
}
const joinRow = (cells) => `| ${cells.join(' | ')} |`;

// The lecture table: the first table (between lines from and to) whose header starts with "| # |".
function findTable(lines, from = 0, to = lines.length) {
  for (let i = from; i + 1 < to; i++) {
    if (!/^\|\s*#\s*\|/.test(lines[i]) || !/^\|?\s*:?-+/.test(lines[i + 1])) continue;
    let end = i + 2;
    while (end < to && lines[end].trim().startsWith('|')) end++;
    const rows = [];
    for (let j = i + 2; j < end; j++) rows.push({ line: j, cells: splitRow(lines[j]) });
    return { head: i, end, rows };
  }
  return null;
}

// Link targets in a piece of text: [[a]], ![[b#x]], [[c\|alias]] → a, b, c.
function linksIn(text) {
  const out = [];
  for (const m of String(text).matchAll(/\[\[([^\]|#\n]+)/g)) out.push(m[1].replace(/\\$/, '').trim());
  return out;
}

// "## 03 Control" sections.
function sections(lines) {
  const out = [];
  lines.forEach((l, i) => {
    const m = /^##\s+(\d{1,3})\b/.exec(l);
    if (m) out.push({ line: i, num: Number(m[1]) });
  });
  return out;
}

// Where to insert at the end of the section starting at `start` (before trailing blank lines).
function sectionEnd(lines, start) {
  let j = start + 1;
  while (j < lines.length && !/^#{1,2}\s/.test(lines[j])) j++;
  while (j > start + 1 && !lines[j - 1].trim()) j--;
  return j;
}

const hasBlock = (doc) => doc.split('\n').some((l) => l.trim() === '```' + BLOCK);

// The course name from the first "# X · Course Notes" heading.
function courseOf(doc) {
  const m = /^#\s+(.+?)\s*$/m.exec(doc);
  return m ? m[1].replace(/\s*·\s*Course Notes$/i, '').trim() : '';
}

// Adds new materials to the index: a table row (or a link in an existing row),
// an embed in the lecture's section for PDFs, and a list entry under 其他资料
// for files without a lecture number. Also adds the button block and, in an
// empty index, the table itself.
// items: [{ link, num: '03' | null, title, embed }]
function planUpdate(doc, items, opts = {}) {
  const height = opts.height || 600;
  const lines = doc.split('\n');
  const trimEnd = () => { while (lines.length && !lines[lines.length - 1].trim()) lines.pop(); };
  if (!findTable(lines)) {
    trimEnd();
    if (!/^#\s/m.test(doc) && opts.course) lines.push('', `# ${opts.course} · Course Notes`);
    lines.push('', '| # | Lecture | Slides | Notes |', '|---|---|---|---|', '', '---');
  }
  if (!hasBlock(lines.join('\n'))) lines.splice(findTable(lines).head, 0, '```' + BLOCK, '```', '');

  const sorted = items.slice().sort((a, b) => (a.num || '999').localeCompare(b.num || '999') || a.link.localeCompare(b.link));
  for (const it of sorted.filter((i) => i.num)) {
    const t = findTable(lines);
    const n = Number(it.num);
    const row = t.rows.find((r) => numOf(r.cells[0]) === n);
    const link = `[[${it.link}]]`;
    if (row) {
      row.cells[2] = row.cells[2] ? `${row.cells[2]} · ${link}` : link;
      lines[row.line] = joinRow(row.cells);
    } else {
      const before = t.rows.filter((r) => numOf(r.cells[0]) !== null && numOf(r.cells[0]) < n);
      const at = before.length ? before[before.length - 1].line + 1 : t.head + 2;
      lines.splice(at, 0, joinRow([it.num, it.title, link, '']));
    }
  }

  for (const it of sorted.filter((i) => i.num && i.embed)) {
    const n = Number(it.num);
    const secs = sections(lines);
    const embed = `![[${it.link}#height=${height}]]`;
    const own = secs.find((s) => s.num === n);
    if (own) {
      lines.splice(sectionEnd(lines, own.line), 0, '', embed);
      continue;
    }
    const block = [`## ${it.num} ${it.title}`, '', embed];
    const next = secs.find((s) => s.num > n);
    const other = lines.indexOf(OTHER_HEADING);
    if (next) lines.splice(next.line, 0, ...block, '');
    else if (secs.length) lines.splice(sectionEnd(lines, secs[secs.length - 1].line), 0, '', ...block);
    else if (other >= 0) lines.splice(other, 0, ...block, '');
    else {
      trimEnd();
      lines.push('', ...block);
    }
  }

  const others = sorted.filter((i) => !i.num);
  if (others.length) {
    if (!lines.includes(OTHER_HEADING)) {
      trimEnd();
      lines.push('', OTHER_HEADING);
    }
    const at = sectionEnd(lines, lines.indexOf(OTHER_HEADING));
    lines.splice(at, 0, ...(at === lines.indexOf(OTHER_HEADING) + 1 ? [''] : []), ...others.map((i) => `- [[${i.link}]]`));
  }

  let out = lines.join('\n');
  if (!out.endsWith('\n')) out += '\n';
  return out;
}

// Puts a link to the lecture's note into its row, unless the row already links one.
function planSetNote(doc, num, link) {
  const lines = doc.split('\n');
  const t = lectureTable(lines);
  const row = t && t.rows.find((r) => numOf(r.cells[0]) === Number(num));
  if (!row || linksIn(row.cells[3]).length) return doc;
  row.cells[3] = `[[${link}]]`;
  lines[row.line] = joinRow(row.cells);
  return lines.join('\n');
}

// A note counts as empty when only front matter, nav links and rules are left.
function isEmptyBody(text) {
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '')
    .split('\n').filter((l) => !/^\s*(?:(?:\[\[[^\]]*\]\]\s*[·,]?\s*)+|---+|\s*)$/.test(l)).join('\n');
  return body.trim().length < 40;
}

// Claude's note, unwrapped from a code fence, with the nav links after the front matter.
function finishNote(text, nav) {
  let t = text.trim();
  const fence = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/.exec(t);
  if (fence) t = fence[1].trim();
  const fm = /^---\n[\s\S]*?\n---\n/.exec(t);
  const head = fm ? fm[0] : '';
  return `${head}${nav}\n\n${t.slice(head.length).replace(/^\n+/, '')}\n`;
}

const NOTES_SYSTEM_PROMPT = [
  'You write lecture notes for a student\'s Obsidian vault from the text of lecture slides.',
  '- Output only the Markdown note, starting with YAML front matter (title, course, lecture, tags, aliases). No preamble, no closing remarks, no code fence around the note.',
  '- Follow the structure and style of the example note when one is given. Write in English whatever the example\'s language, unless the instruction explicitly asks for Chinese; put the Chinese term in parentheses after key terms on first use.',
  '- Footnotes are shown as sidenotes in the right margin, beside the line that references them (about 280px wide). Use inline footnotes ^[…] for short asides that would interrupt the main explanation: after a sentence a Chinese-speaking student would likely find hard (dense technical phrasing, long nested clauses, a subtle point), a short Chinese explanation ^[中文解释]; also what a symbol stands for, a quick intuition, or an exam hint. One or two short sentences each, at most about one per paragraph; the main line of reasoning stays in the text. Never inside tables, code, formulas, headings or link text.',
  '- The note\'s headings are shown as an outline in the left margin, used to jump around. Organise the note by the lecture\'s own parts: ## for each main part, ### for its subtopics, nothing deeper than ####. Keep headings short (about 2–6 words), specific and distinct, so the outline reads as a table of contents; no slide numbers, numbering or emoji in headings. Don\'t start with a # title: the file name is shown as the title.',
  '- Right under each ## or ### heading, link the first slide it covers: [[<slides file>#page=N|📄 slides 5–7]] (N = the [slide N] number; the page opens beside the note). Where a slide\'s figure, diagram, plot or table matters, link that slide at that point, e.g. "the loop diagram ([[<slides file>#page=12|slide 12]])".',
  '- Never embed images or screenshots, and don\'t redraw slide figures as Mermaid, ASCII or code: the slide link shows the original (plots of a formula that the slides don\'t show are fine, see the graphs rule). These link, heading and sidenote rules override the example note.',
  '- Explain rather than list: definitions, what each formula means and why, how the ideas connect. Use tables for comparisons and a > [!summary] callout with each part\'s key idea.',
  '- Formulas in $…$ or $$…$$, never \\( \\). Keep the slides\' symbols.',
  '- Graphs: never draw plots, curves, axes or diagrams as ASCII or character art. For a function graph or data plot that helps understanding, write a short self-contained ```python block using only numpy and matplotlib (import numpy as np; import matplotlib.pyplot as plt; label the axes, English titles and labels, end with plt.show(); no files, no savefig, no input()); the note runs it and shows the figure under the block. When the reader should explore by changing a parameter, write a ```sandbox block instead: first the lines `height: 360` and `libs: plotly`, then a line `---`, then HTML with a <div id=\"plot\"> and a <script> that draws with Plotly and an <input type=\"range\"> slider. Mermaid only for flowcharts and structure.',
  '- Stay with what the slides support. Background you add that the slides don\'t contain goes in a sidenote starting with 补充: ^[补充：…].',
  '- The slide text was extracted from a PDF: figures are missing and layout may be broken. Don\'t describe figures you cannot see.',
].join('\n');

// Used with the note regulation instead of the built-in style rules above.
const NOTES_CORE_PROMPT = [
  'You write lecture notes for a student\'s Obsidian vault from the text of lecture slides.',
  '- Output only the Markdown note, starting with YAML front matter (title, course, lecture, tags, aliases). No preamble, no closing remarks, no code fence around the note.',
  '- Follow the structure of the example note when one is given, but the note regulation below overrides it. Don\'t copy the example\'s content.',
  '- The slide text was extracted from a PDF: figures are missing and layout may be broken. Don\'t describe figures you cannot see. [slide N] marks page N.',
].join('\n');

function notesPrompt({ course, num, title, example, slides, files }) {
  return [
    `Course: ${course}`,
    `Lecture ${Number(num)}: ${title}`,
    `Slides file${files.length > 1 ? 's' : ''} to link: ${files.join(', ')}${files.length > 1 ? ' (each file\'s text starts with === <file> ===; [slide N] counts pages within that file)' : ''}`,
    example ? `\nExample note from the same course (style reference only, don't copy its content):\n<<<\n${example}\n>>>` : '',
    `\nSlide text:\n<<<\n${slides}\n>>>`,
  ].join('\n');
}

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

// ---------------------------------------------------------------------------
// PDF text versions (pure functions)
//
// "<pdf name> 文字版.md" beside a PDF holds its text, one "## p.N title" section
// per page with a link to that page, so Claude can read or grep it instead of the PDF.
// Page text from pdf.js text items, with raised/lowered smaller runs marked ^{…} / _{…}.
function pageText(items) {
  const out = [];
  let base = null; // { y, h } of the last normal-size run on this line
  let open = ''; // '^' or '_' while inside a script run
  const close = () => { if (open) { out.push('} '); open = ''; } };
  for (const it of items) {
    const str = it.str || '';
    const tr = it.transform || [1, 0, 0, 1, 0, 0];
    const y = tr[5];
    const h = Math.abs(it.height || Math.hypot(tr[2], tr[3])) || 1;
    if (!str.trim()) {
      if (!open && str) out.push(' ');
      if (it.hasEOL) { close(); out.push('\n'); }
      continue;
    }
    let kind = '';
    if (base && Math.abs(y - base.y) < 0.9 * base.h && h < 0.88 * base.h) {
      if (y > base.y + 0.18 * base.h) kind = '^';
      else if (y < base.y - 0.1 * base.h) kind = '_';
    }
    if (kind !== open) {
      close();
      if (kind) { while (out.length && out[out.length - 1] === ' ') out.pop(); out.push(kind + '{'); open = kind; }
    }
    if (!kind) base = { y, h };
    out.push(kind ? str.trim() : str);
    if (it.hasEOL) { close(); out.push('\n'); }
    else if (!kind) out.push(' ');
  }
  close();
  return out.join('').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/ ([}])/g, '$1').replace(/\n{3,}/g, '\n\n').trim();
}

const TEXT_SUFFIX = ' 文字版';
const textVersionPath = (pdfPath) => pdfPath.replace(/\.pdf$/i, '') + TEXT_SUFFIX + '.md';

// Page sections of a text version: Map page number → section text (without its heading line).
function textVersionPages(md) {
  const body = String(md || '').replace(/^---\n[\s\S]*?\n---\n?/, '');
  const re = /^## p\.(\d+)\b.*$/gm;
  const heads = [...body.matchAll(re)];
  const out = new Map();
  heads.forEach((m, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].index : body.length;
    out.set(Number(m[1]), body.slice(m.index + m[0].length, end).trim());
  });
  return out;
}

// One page as a local section: title from its first line, page link, figure link, text without the page counter.
function localPageSection(link, page) {
  const lines = page.text.split('\n').map((l) => l.trim()).filter((l) => l && !/^\d+\s*\/\s*\d+$/.test(l));
  const title = (lines[0] || '').replace(/[#\[\]|]/g, '').slice(0, 60);
  const fig = page.figure ? `\n🖼 [[${link}#page=${page.n}|🖼 figure on p.${page.n}]]` : '';
  return `## p.${page.n}${title ? ' ' + title : ''}\n[[${link}#page=${page.n}|📄 p.${page.n}]]${fig}\n\n${lines.slice(1).join('\n')}`.trim();
}

// Groups of consecutive pages of at most `max` characters each.
function pageChunks(sections, max) {
  const out = [];
  let cur = [];
  let len = 0;
  for (const sec of sections) {
    if (cur.length && len + sec.text.length > max) { out.push(cur); cur = []; len = 0; }
    cur.push(sec);
    len += sec.text.length;
  }
  if (cur.length) out.push(cur);
  return out;
}

const PDF_TEXT_SYSTEM_PROMPT = [
  'You turn text extracted from a PDF into a clean Markdown text version for a student\'s Obsidian vault. It is a faithful transcription, not notes: keep all the content and wording, in the original language. Don\'t summarise, explain, comment or add anything.',
  '- Keep every page section, in order: its heading "## p.N …" (you may correct the title after p.N to the page\'s real title) and the link line under it exactly as given. Output nothing outside the sections: no front matter, no preamble, no code fence.',
  '- Rebuild formulas as LaTeX in $…$ (inline) or $$…$$ (display). The extraction marks raised text ^{…} and lowered text _{…}, but fractions, sums, integrals, roots, matrices and accents come apart over several lines: e.g. "d\\ndt f" is \\frac{d}{dt} f, "n X\\nj =1" is \\sum_{j=1}^{n}, "˙ γ" is \\dot\\gamma, a matrix shows as rows of numbers. If a formula can\'t be read with confidence, write your best reading followed by " (?)".',
  '- Drop page counters like "3 / 23" and headers or footers repeated on every page.',
  '- A line starting with 🖼 marks a figure on that page: keep its link and move it to where the text refers to the figure (or leave it under the page link). Don\'t describe figures.',
  '- Use Markdown lists, bold and tables where the page\'s layout clearly is one; keep "Theorem", "Definition", "Example", "Proof" labels as bold.',
].join('\n');

// Rough token count: CJK characters count one each, other text about 3.5 characters a token.
const estimateTokens = (s) => {
  const cjk = (s.match(/[　-鿿가-힯]/g) || []).length;
  return Math.round(cjk + (s.length - cjk) / 3.5);
};
const kTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

// ---------------------------------------------------------------------------
// Note sources (pure functions)
//
// Any note can name the material it is based on in its front matter:
//   source: "[[03_control.pdf]]"
//   source:
//     - "[[2026 DRSN Slides.pdf#page=7|p.7–41]]"
//     - https://example.com/article
// 「更新笔记」 reads those sources and has Claude update the note in place.

function sourceList(value) {
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  return list.map((s) => String(s == null ? '' : s).trim()).filter(Boolean);
}

// "[[x.pdf#page=7|p.7–41]]" → { kind: 'file', link: 'x.pdf', span: [7, 41] }; a URL → { kind: 'url' }.
function parseSource(s) {
  s = String(s).trim();
  const md = /^\[[^\]]*\]\((https?:\/\/[^)\s]+)\)$/.exec(s);
  if (md) return { kind: 'url', url: md[1], raw: s };
  if (/^https?:\/\//.test(s)) return { kind: 'url', url: s.split(/\s/)[0], raw: s };
  const w = /^!?\[\[([^\]|#]+)(?:#([^\]|]*))?(?:\|([^\]]*))?\]\]$/.exec(s);
  const link = (w ? w[1] : s).trim();
  let span = null;
  const page = w && w[2] && /page=(\d+)/.exec(w[2]);
  if (page) {
    const r = /(\d+)\s*[–—-]\s*(\d+)/.exec(w[3] || '');
    span = [Number(page[1]), r ? Number(r[2]) : null];
  }
  return { kind: 'file', link, span, raw: s };
}

function sourceValue(link, span) {
  if (!span) return `[[${link}]]`;
  return `[[${link}#page=${span[0]}|p.${span[0]}${span[1] ? '–' + span[1] : ''}]]`;
}

// Front matter, the nav-link lines under it, and the rest of a note.
function splitNote(doc) {
  const fm = /^---\n[\s\S]*?\n---\n?/.exec(doc);
  const head = fm ? fm[0] : '';
  const lines = doc.slice(head.length).split('\n');
  let i = 0;
  while (i < lines.length && /^\s*(?:(?:\[\[[^\]]*\]\]\s*[·,|]?\s*)+)?$/.test(lines[i]) && i < 6) i++;
  while (i > 0 && !lines[i - 1].trim()) i--;
  return { head, nav: lines.slice(0, i).join('\n'), body: lines.slice(i).join('\n').trim() };
}

function htmlToText(html) {
  const doc = new DOMParser().parseFromString(String(html), 'text/html');
  doc.querySelectorAll('script, style, noscript, nav, footer, header, aside, form, svg, iframe').forEach((n) => n.remove());
  const root = doc.querySelector('article') || doc.querySelector('main') || doc.body;
  if (!root) return '';
  root.querySelectorAll('h1, h2, h3, h4, p, li, pre, tr, br, div').forEach((n) => n.append('\n'));
  const title = (doc.querySelector('title') || {}).textContent || '';
  const text = (root.textContent || '').replace(/[ \t ]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return (title ? `# ${title.trim()}\n\n` : '') + text;
}

function hashOf(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const UPDATE_SYSTEM_PROMPT = [
  'You update one note in a student\'s Obsidian vault from the material it is based on (slides, a document, a web page or another note).',
  '- You get the current note body and the source text. Output only the updated note body in Markdown: no front matter, no nav links, no preamble, no code fence.',
  '- If the current note is empty, write the note from the source.',
  '- Otherwise keep the student\'s own writing, structure, headings, wording and personal remarks; keep everything the source does not contradict. Add what the source covers that the note is missing, fold it in where it belongs, and fix slide links whose page moved. Do not shorten or rewrite parts that are fine.',
  '- Never rewrite the student\'s own sentences to correct them: where one is wrong or outdated according to the source, leave it and add a sidenote right after it, ^[更正：what the source says, briefly].',
  '- Write in English (the language of the existing note if it is clearly another), with the Chinese term in parentheses after key terms on first use.',
  '- Footnotes are shown as sidenotes in the right margin: use inline ^[…] for short asides; a short Chinese explanation ^[中文解释] after hard sentences; background the source does not contain goes in ^[补充：…]. Never inside tables, code, formulas, headings or link text.',
  '- Headings form the outline in the left margin: ## for main parts, ### for subtopics, short (2–6 words) and distinct, no numbering or emoji, no # title.',
  '- For a PDF source, under each ## or ### heading link the first page it covers: [[<file>#page=N|📄 slides 5–7]] (N = the [slide N] number); link a page where its figure matters. For a web source, cite it as [short text](url) where useful.',
  '- Never embed images; never redraw figures as Mermaid or ASCII. Formulas in $…$ or $$…$$.',
  '- Graphs: never draw plots, curves, axes or diagrams as ASCII or character art. For a function graph or data plot that helps understanding, write a short self-contained ```python block using only numpy and matplotlib (import numpy as np; import matplotlib.pyplot as plt; label the axes, English titles and labels, end with plt.show(); no files, no savefig, no input()); the note runs it and shows the figure under the block. When the reader should explore by changing a parameter, write a ```sandbox block instead: first the lines `height: 360` and `libs: plotly`, then a line `---`, then HTML with a <div id=\"plot\"> and a <script> that draws with Plotly and an <input type=\"range\"> slider. Mermaid only for flowcharts and structure.',
  '- Stay with what the source supports; the source text was extracted automatically and figures are missing, so don\'t describe what you cannot see.',
].join('\n');

const UPDATE_CORE_PROMPT = [
  'You update one note in a student\'s Obsidian vault from the material it is based on (slides, a document, a web page or another note).',
  '- You get the current note body and the source text. Output only the updated note body in Markdown: no front matter, no nav links, no preamble, no code fence.',
  '- If the current note is empty, write the note from the source.',
  '- Otherwise keep the student\'s own writing, structure, headings, wording and personal remarks; keep everything the source does not contradict. Add what the source covers that the note is missing, fold it in where it belongs, and fix slide links whose page moved. Do not shorten or rewrite parts that are fine.',
  '- Never rewrite the student\'s own sentences to correct them: where one is wrong or outdated according to the source, leave it and add a sidenote right after it, ^[更正：what the source says, briefly].',
  '- Keep the language of the existing note if it is clearly not English.',
  '- For a PDF source, [slide N] marks page N of that file. For a web source, cite it as [short text](url) where useful.',
  '- The source text was extracted automatically and figures are missing, so don\'t describe what you cannot see.',
].join('\n');

function updatePrompt({ title, course, body, sources }) {
  return [
    `Note: ${title}`,
    course ? `Course/topic: ${course}` : '',
    `\nCurrent note body:\n<<<\n${body || '(empty)'}\n>>>`,
    ...sources.map((s) => `\nSource ${s.label}${s.link ? ` (link pages as [[${s.link}#page=N]])` : ''}:\n<<<\n${s.text}\n>>>`),
  ].filter(Boolean).join('\n');
}

// Claude's body, unwrapped, with any front matter it added dropped.
function cleanBody(text) {
  let t = String(text || '').trim();
  const fence = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/.exec(t);
  if (fence) t = fence[1].trim();
  t = t.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  return splitNote(t).body;
}

// ---------------------------------------------------------------------------
// Topics (pure functions)
//
// A topic is a folder whose hub note has `topic: true` in its front matter:
//   RL/  RL Index.md · slides/ · exercises/ · notes/ · others/
// The front matter can point each kind at another folder (slides: "pdf slides").
// The hub always has the same sections; the plugin writes the first four and
// never touches "My notes":
//   ## Lectures   | # | Lecture | Slides | Notes |
//   ## Exercises  | # | Exercise | File | Notes |
//   ## Others     - [[paper.pdf]]: one line on what it is
//   ## Notes      - [[some note]]
//   ## My notes

const TOPIC_BLOCK = 'topic';
const TOPIC_DIRS = { slides: 'slides', exercises: 'exercises', notes: 'notes', others: 'others' };
const TOPIC_SECTIONS = ['## Lectures', '## Exercises', '## Others', '## Notes', '## My notes'];
const TABLE_HEAD = {
  '## Lectures': ['| # | Lecture | Slides | Notes |', '|---|---|---|---|'],
  '## Exercises': ['| # | Exercise | File | Notes |', '|---|---|---|---|'],
};

// Body lines of the "## X" section: { head, start, end } (end = next heading of level 1–2).
function sectionRange(lines, heading) {
  const head = lines.findIndex((l) => l.trim() === heading);
  if (head < 0) return null;
  let end = head + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
  return { head, start: head + 1, end };
}

// The lecture table of a topic hub, or of an old-style course index.
function lectureTable(lines) {
  const r = sectionRange(lines, '## Lectures');
  return r ? findTable(lines, r.start, r.end) : findTable(lines);
}

// The simple `key: value` lines of a note's front matter.
function frontMatter(doc) {
  const m = /^---\n([\s\S]*?)\n---/.exec(doc);
  const out = {};
  if (m) for (const l of m[1].split('\n')) {
    const kv = /^([\w-]+):\s*(.*?)\s*$/.exec(l);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const isTopicDoc = (doc) => /^---\n[\s\S]*?^topic:\s*true\s*$[\s\S]*?\n---/m.test(doc);
const hasTopicBlock = (doc) => doc.split('\n').some((l) => l.trim() === '```' + TOPIC_BLOCK);

function topicTemplate({ title, nav, dirs = TOPIC_DIRS, extra = '' }) {
  const fm = ['---', 'topic: true', `title: ${title}`, ...Object.keys(TOPIC_DIRS).map((k) => `${k}: ${dirs[k] || TOPIC_DIRS[k]}`)];
  if (extra.trim()) fm.push(extra.trim());
  fm.push('---');
  return [
    ...fm, nav, '', `# ${title}`, '', '```' + TOPIC_BLOCK, '```', '',
    '## Lectures', '', ...TABLE_HEAD['## Lectures'], '',
    '## Exercises', '', ...TABLE_HEAD['## Exercises'], '',
    '## Others', '',
    '## Notes', '',
    '## My notes', '',
  ].join('\n');
}

// A link cell entry; pipes are escaped inside tables.
const cellLink = (link, label) => (label ? `[[${link}\\|${label}]]` : `[[${link}]]`);

// Adds a row (or a link in the row with the same number) to the section's table.
function addRow(lines, heading, num, title, entry, col = 2) {
  let r = sectionRange(lines, heading);
  let t = findTable(lines, r.start, r.end);
  if (!t) {
    let at = r.end;
    while (at > r.start && !lines[at - 1].trim()) at--;
    lines.splice(at, 0, '', ...TABLE_HEAD[heading]);
    r = sectionRange(lines, heading);
    t = findTable(lines, r.start, r.end);
  }
  const n = Number(num);
  const row = num != null && t.rows.find((x) => numOf(x.cells[0]) === n);
  if (row) {
    if (!row.cells[col].includes(entry)) row.cells[col] = row.cells[col] ? `${row.cells[col]} · ${entry}` : entry;
    lines[row.line] = joinRow(row.cells);
    return;
  }
  const cells = [num != null ? pad(n) : '', title || '', '', ''];
  cells[col] = entry;
  const before = num != null ? t.rows.filter((x) => numOf(x.cells[0]) !== null && numOf(x.cells[0]) < n) : t.rows;
  const at = before.length ? before[before.length - 1].line + 1 : t.head + 2;
  lines.splice(at, 0, joinRow(cells));
}

// Appends a list entry at the end of a section.
function addListItem(lines, heading, text) {
  const r = sectionRange(lines, heading);
  let at = r.end;
  while (at > r.start && !lines[at - 1].trim()) at--;
  const add = [text];
  if (at === r.start) add.unshift('');
  if (at < lines.length && lines[at] !== undefined && /^#/.test(lines[at] || '')) add.push('');
  lines.splice(at, 0, ...add);
}

// Puts new items into a topic hub. items: [{ kind: lecture|exercise|solution|other|note, num, title, link, desc }]
function planTopic(doc, items) {
  const lines = doc.replace(/\n+$/, '').split('\n');
  // Missing sections go in, in order, before the ones that follow them.
  TOPIC_SECTIONS.forEach((h, i) => {
    if (lines.some((l) => l.trim() === h)) return;
    const next = TOPIC_SECTIONS.slice(i + 1).map((x) => lines.findIndex((l) => l.trim() === x)).find((x) => x >= 0);
    if (next !== undefined) lines.splice(next, 0, h, '');
    else lines.push('', h);
  });
  const order = { lecture: 0, exercise: 1, solution: 1, other: 2, note: 3 };
  const sorted = items.slice().sort((a, b) => order[a.kind] - order[b.kind] || (a.num ?? 999) - (b.num ?? 999) || a.link.localeCompare(b.link));
  for (const it of sorted) {
    const num = it.num == null || it.num === '' ? null : Number(it.num);
    if (it.kind === 'lecture') addRow(lines, '## Lectures', num, it.title, cellLink(it.link, it.label));
    else if (it.kind === 'exercise') addRow(lines, '## Exercises', num, it.title, cellLink(it.link, it.label));
    else if (it.kind === 'solution') addRow(lines, '## Exercises', num, it.title, cellLink(it.link, it.label || 'solution'), 3);
    else if (it.kind === 'other') addListItem(lines, '## Others', `- [[${it.link}]]${it.desc ? `: ${it.desc}` : ''}`);
    else addListItem(lines, '## Notes', `- [[${it.link}]]`);
  }
  return lines.join('\n') + '\n';
}

// "1st Exercise Sheet – Solutions" → 1; "03_control" → 3; years like 2026 don't count.
function numberIn(basename) {
  const lec = lectureOf(basename);
  if (lec) return Number(lec.num);
  const m = /(?:^|[^\d])(\d{1,3})(?:st|nd|rd|th|\.)?(?![\d])/i.exec(basename);
  return m ? Number(m[1]) : null;
}

const EXERCISE_RE = /exercise|sheet|übung|uebung|tutorial|homework|assignment|blatt|aufgabe|\bhw\s*\d|\bex\s*\d/i;
const SOLUTION_RE = /solution|lösung|loesung|musterlösung/i;
const SLIDES_RE = /slide|lecture|vorlesung|folien|chapter|kapitel|\blec\b/i;

// Kind of a file from its name alone (the no-token fallback).
function guessKind(name) {
  const ext = (/\.([^.]+)$/.exec(name) || [, ''])[1].toLowerCase();
  const base = name.replace(/\.[^.]+$/, '');
  if (ext === 'md') return 'note';
  if (SOLUTION_RE.test(base) && EXERCISE_RE.test(base + ' sheet')) return 'solution';
  if (EXERCISE_RE.test(base)) return 'exercise';
  if (['pdf', 'ppt', 'pptx', 'key'].includes(ext) && (lectureOf(base) || SLIDES_RE.test(base))) return 'lecture';
  return 'other';
}

// Which topic folder a kind of file goes to.
const KIND_DIR = { lecture: 'slides', exercise: 'exercises', solution: 'exercises', other: 'others', note: 'notes' };

// Page ranges in a slides cell: [[x.pdf#page=42\|p.42–85]] → { 'x.pdf': [42, 85] }.
function pageRanges(cell) {
  const out = {};
  for (const m of String(cell).matchAll(/\[\[([^\]|#\n]+)#page=(\d+)(?:\\?\|([^\]]*))?\]\]/g)) {
    const span = /(\d+)\s*[–—-]\s*(\d+)/.exec(m[3] || '');
    out[m[1].trim()] = [Number(m[2]), span ? Number(span[2]) : null];
  }
  return out;
}

// The moves that turn a folder into the standard layout.
// entries: top-level items of the folder, [{ name, folder, children: [names] }].
function planConvert(entries, hubName, dirs = TOPIC_DIRS) {
  const own = new Set(Object.values(dirs));
  const moves = [];
  for (const e of entries) {
    if (e.name === hubName || own.has(e.name) || e.name.startsWith('.')) continue;
    if (e.folder) {
      const kind = EXERCISE_RE.test(e.name) || SOLUTION_RE.test(e.name) ? 'exercise' : SLIDES_RE.test(e.name) ? 'lecture' : null;
      if (kind) for (const c of e.children) moves.push({ from: `${e.name}/${c}`, to: `${dirs[KIND_DIR[kind]]}/${c}` });
      else moves.push({ from: e.name, to: `${dirs.notes}/${e.name}` }); // attachments (source/, assets/) stay with the notes
      continue;
    }
    moves.push({ from: e.name, to: `${dirs[KIND_DIR[guessKind(e.name)]]}/${e.name}` });
  }
  return moves;
}

// What of an old index is the user's own writing: everything but front matter,
// leading nav links, the title, button blocks, the lecture table, lecture
// sections that only embed slides, and the 其他资料 list.
function ownContent(doc) {
  let lines = doc.replace(/^---\n[\s\S]*?\n---\n?/, '').split('\n');
  const t = findTable(lines);
  if (t) lines.splice(t.head, t.end - t.head);
  const keep = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '```' + BLOCK || l.trim() === '```' + TOPIC_BLOCK) { i++; continue; }
    if (/^##\s+\d{1,3}\b/.test(l) || l.trim() === OTHER_HEADING) {
      let j = i + 1;
      while (j < lines.length && !/^#{1,2}\s/.test(lines[j])) j++;
      const body = lines.slice(i + 1, j).filter((x) => x.trim() && !/^!?\[\[[^\]]+\]\]$/.test(x.trim().replace(/^- /, '')) && !/^---+$/.test(x.trim()));
      if (!body.length) { i = j - 1; continue; }
    }
    keep.push(l);
  }
  // Drop leading nav links, the first H1 and rules around them.
  while (keep.length && (/^\s*$|^---+$/.test(keep[0]) || /^(?:\[\[[^\]]+\]\]\s*[·,]?\s*)+$/.test(keep[0].trim()) || /^#\s/.test(keep[0]))) keep.shift();
  while (keep.length && /^\s*$|^---+$/.test(keep[keep.length - 1])) keep.pop();
  return keep.join('\n');
}

const IDENTIFY_SYSTEM_PROMPT = [
  'You sort a student\'s course files. For each file you get its name and the text of its first pages.',
  'Reply with only a JSON array, one object per file in the order given:',
  '{"file": "<name>", "kind": "lecture" | "exercise" | "solution" | "other", "num": <number or null>, "title": "<short English title>", "desc": "<one short line, for kind other>"}',
  '- lecture = lecture slides or script; exercise = an exercise or homework sheet; solution = solutions to a sheet; other = anything else (papers, forms, schedules, summaries).',
  '- A slide deck is a lecture even when its first pages are only a title page, agenda or the teaching team; use num null when it covers the whole course.',
  '- num = the lecture or sheet number the file states; match the course\'s existing lectures when the topic is the same. null when unsure.',
  '- title = the lecture topic ("Kalman Filter"), or "Sheet 3" for sheets.',
].join('\n');

function identifyPrompt({ course, lectures, files }) {
  return [
    `Course: ${course}`,
    lectures.length ? `Existing lectures: ${lectures.join('; ')}` : 'No lectures yet.',
    '',
    ...files.map((f) => `=== ${f.name} ===\n${f.text || '(no text)'}`),
  ].join('\n');
}

// Claude's JSON array, tolerating a code fence or stray words around it.
function parseIdentify(text) {
  const m = /\[[\s\S]*\]/.exec(text);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[0]);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Index tree (pure functions)
//
// Home → area indexes (`index: true`) → topics or more areas. Each index lists
// its children under "## Children", usually in a folded callout so only the
// ```index``` cards show:
//   > [!list]- Children
//   > **Group**
//   > - [[Some note]]: one line about it #ongoing
//   > - [ITCS job fair](https://it-cs.io/)

const INDEX_BLOCK = 'index';
const STATUS = { ongoing: 'on going', 'on-going': 'on going', done: 'done', stopped: 'stopped' };

// Status tag at the end of a line: "#stopped" → { text without it, status }.
function takeStatus(text) {
  const m = /\s*#(ongoing|on-going|done|stopped)\s*$/i.exec(text);
  return m ? { text: text.slice(0, m.index).trim(), status: STATUS[m[1].toLowerCase()] } : { text: text.trim(), status: '' };
}

// What a status is called on an index page.
const STATUS_TEXT = { 'on going': '进行中', done: '已完成', stopped: '已停' };

// Children entries → groups in list order. A group is quiet when its work is over:
// marked #done / #stopped, or simply called "Done".
function entryGroups(entries) {
  const groups = [];
  for (const e of entries) {
    let g = groups.find((x) => x.name === (e.group || ''));
    if (!g) groups.push((g = { name: e.group || '', status: e.groupStatus || '', items: [] }));
    g.items.push(e);
  }
  for (const g of groups) g.quiet = g.status === 'done' || g.status === 'stopped' || /^(done|archived?|已完成|归档)$/i.test(g.name);
  return groups;
}

function childEntries(doc) {
  const lines = doc.split('\n');
  const r = sectionRange(lines, '## Children');
  if (!r) return [];
  const out = [];
  let group = null;
  for (let i = r.start; i < r.end; i++) {
    const l = lines[i].replace(/^>\s?/, '').trim();
    const g = /^\*\*(.+?)\*\*(.*)$/.exec(l);
    if (g && !/^[-*+]\s/.test(l)) {
      const s = takeStatus(g[2]);
      group = { name: g[1].trim(), status: s.status };
      continue;
    }
    const m = /^[-*+]\s+\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\\?\|([^\]]*))?\]\](.*)$/.exec(l);
    const u = !m && /^[-*+]\s+\[([^\]]+)\]\(((?:https?|obsidian):[^)\s]+)\)(.*)$/.exec(l);
    if (!m && !u) continue;
    const rest = takeStatus((m ? m[3] : u[3]).replace(/^\s*[:：—–-]\s*/, ''));
    out.push({
      n: out.length, link: m ? m[1].trim() : null, url: u ? u[2] : null, alias: ((m ? m[2] : u[1]) || '').trim(),
      desc: rest.text, status: rest.status, group: group && group.name, groupStatus: group && group.status,
    });
  }
  return out;
}

// The Children section as movable pieces. Every line belongs to exactly one piece, so putting the
// pieces back together unchanged gives the same text. groups[0] holds what comes before the first
// "**Group**" line; an item is its line plus any lines under it that aren't entries themselves.
const GROUP_LINE = /^(>?\s*)\*\*(.+?)\*\*(.*)$/;
const ENTRY_LINE = /^>?\s*[-*+]\s+(?:\[\[[^\]|#]+(?:#[^\]|]*)?(?:\\?\|[^\]]*)?\]\]|\[[^\]]+\]\((?:https?|obsidian):[^)\s]+\))/;

// The lines an index page hides in Live Preview, as [first, last] pairs: everything down to the end of
// its ```index / ```topic block, and the Children heading with its callout.
function hiddenLines(lines) {
  const out = [];
  const open = lines.findIndex((l) => /^```(index|topic)\s*$/.test(l));
  if (open < 0) return out;
  let close = open + 1;
  while (close < lines.length && !/^```\s*$/.test(lines[close])) close++;
  if (close === lines.length) return out;
  out.push([0, close]);
  const r = sectionRange(lines, '## Children');
  if (r) {
    let last = r.end - 1;
    while (last > r.head && !lines[last].startsWith('>')) last--;
    if (last > r.head && lines.slice(r.start, last).some((l) => /^>\s*\[!list\]/.test(l))) out.push([r.head, last]);
  }
  return out;
}

function childrenText(doc) {
  const lines = doc.split('\n');
  const r = sectionRange(lines, '## Children');
  return r ? lines.slice(r.start, r.end).join('\n') : null;
}

function readChildren(text) {
  const lines = text.split('\n');
  let end = lines.length;
  while (end > 0 && !lines[end - 1].startsWith('>') && !ENTRY_LINE.test(lines[end - 1]) && !GROUP_LINE.test(lines[end - 1])) end--;
  const groups = [{ line: null, name: '', status: '', pre: [], items: [], after: [] }];
  for (const l of lines.slice(0, end)) {
    const g = groups[groups.length - 1];
    const m = GROUP_LINE.exec(l);
    if (m) groups.push({ line: l, name: m[2].trim(), status: takeStatus(m[3]).status, pre: [], items: [], after: [] });
    else if (ENTRY_LINE.test(l)) g.items.push([l]);
    else (g.items.length ? g.items[g.items.length - 1] : g.pre).push(l);
  }
  // Blank lines at the end of a group separate it from the next one; they don't move with its last entry.
  for (const g of groups) {
    const last = g.items[g.items.length - 1];
    while (last && last.length > 1 && /^>?\s*$/.test(last[last.length - 1])) g.after.unshift(last.pop());
  }
  return { groups, tail: lines.slice(end) };
}

function writeChildren({ groups, tail }) {
  return [...groups.flatMap((g) => [...(g.line === null ? [] : [g.line]), ...g.pre, ...g.items.flat(), ...g.after]), ...tail].join('\n');
}

const STATUS_TAG = { 'on going': ' #ongoing', done: ' #done', stopped: ' #stopped' };
const setStatusTag = (line, status) => line.replace(/\s*#(ongoing|on-going|done|stopped)\s*$/i, '').trimEnd() + (STATUS_TAG[status] || '');
// A name that can stand between ** and **.
const groupName = (v) => v.replace(/[*\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();

// The edits the page offers. Each changes the result of readChildren in place.
const childEdits = {
  rename(c, g, name) {
    const m = GROUP_LINE.exec(c.groups[g].line);
    c.groups[g].line = `${m[1]}**${name}**${m[3]}`;
  },
  groupStatus(c, g, status) { c.groups[g].line = setStatusTag(c.groups[g].line, status); },
  itemStatus(c, g, i, status) { c.groups[g].items[i][0] = setStatusTag(c.groups[g].items[i][0], status); },
  addGroup(c, name) {
    const all = c.groups.flatMap((g) => [g.line || '', ...g.pre, ...g.items.flat()]);
    const plain = !all.some((l) => l.startsWith('>')) && all.some((l) => ENTRY_LINE.test(l) || GROUP_LINE.test(l));
    if (!plain && !all.some((l) => l.startsWith('>'))) c.groups[0].pre = ['', '> [!list]- Children'];
    if (!c.tail.length) c.tail = [''];
    c.groups.push({ line: `${plain ? '' : '> '}**${name}**`, name, status: '', pre: [], items: [], after: [] });
    return c.groups.length - 1;
  },
  // Its entries join the group above.
  removeGroup(c, g) {
    const [old] = c.groups.splice(g, 1);
    const up = c.groups[g - 1];
    up.items.push(...(old.pre.length ? [old.pre] : []), ...old.items);
    if (!up.after.length) up.after = old.after;
  },
  moveItem(c, g, i, to, at = c.groups[to].items.length) {
    const [item] = c.groups[g].items.splice(i, 1);
    c.groups[to].items.splice(at, 0, item);
  },
  removeItem(c, g, i) { c.groups[g].items.splice(i, 1); },
  // order: [{ g, items: [[g, i], …] }, …], the page's groups and entries as they now stand.
  // A group the page didn't show keeps its place at the top.
  reorder(c, order) {
    const next = order.map((o) => ({ ...c.groups[o.g], items: o.items.map(([g, i]) => c.groups[g].items[i]) }));
    const rest = c.groups.filter((_, g) => !order.some((o) => o.g === g));
    if (next.flatMap((g) => g.items).length + rest.flatMap((g) => g.items).length !== c.groups.flatMap((g) => g.items).length) throw new Error('entries missing');
    c.groups = [...rest, ...next];
  },
};

// Adds "[[link]]" to the Children list (making the section and its callout if needed).
function addChild(doc, link, desc = '') {
  const lines = doc.replace(/\n+$/, '').split('\n');
  const item = `> - [[${link}]]${desc ? `: ${desc}` : ''}`;
  let r = sectionRange(lines, '## Children');
  if (!r) {
    const mine = lines.findIndex((l) => l.trim() === '## My notes');
    const block = ['## Children', '', '> [!list]- Children', item, ''];
    if (mine >= 0) lines.splice(mine, 0, ...block);
    else lines.push('', ...block);
    return lines.join('\n') + '\n';
  }
  if (childEntries(lines.join('\n')).some((e) => e.link === link)) return doc;
  let last = -1;
  for (let i = r.start; i < r.end; i++) if (lines[i].startsWith('>')) last = i;
  if (last >= 0) lines.splice(last + 1, 0, item);
  else lines.splice(r.start, 0, '', '> [!list]- Children', item);
  return lines.join('\n') + '\n';
}

function areaTemplate({ title, nav, icon = 'folder' }) {
  return ['---', 'index: true', `title: ${title}`, `icon: ${icon}`, '---', nav, '', '```' + INDEX_BLOCK, '```', '',
    '## Children', '', '> [!list]- Children', '', '## My notes', ''].join('\n');
}

// ISO week number.
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  return Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
}

function ago(ms, now = Date.now()) {
  const m = Math.round((now - ms) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} 天前`;
  const mo = Math.round(d / 30);
  return mo < 12 ? `${mo} 个月前` : `${Math.round(mo / 12)} 年前`;
}

// ---------------------------------------------------------------------------
// Information Hub front page (```index``` with "style: hub"): pure readers of the notes' text

const isHubBlock = (src) => /^\s*style:\s*hub\s*$/m.test(src);
const isHubDoc = (doc) => /^```index[ \t]*\n(?:(?!```).*\n)*?\s*style:\s*hub\s*$/m.test(doc);

// Markdown inline text → plain text.
function plainText(md) {
  return String(md || '')
    .replace(/%%[\s\S]*?%%/g, '')
    .replace(/\^\[[^\]]*\]/g, '')
    .replace(/!?\[\[([^\]|]+?)(?:\\?\|([^\]]*))?\]\]/g, (m, a, b) => b || a)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|==|~~|`)/g, '')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1$2')
    .replace(/\\([|*_`#[\]])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// Headings outside code fences: { level, text, line }.
function headingsOf(lines) {
  const out = [];
  let fence = '';
  lines.forEach((l, line) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(l);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = '';
      return;
    }
    const m = !fence && /^(#{1,6})\s+(.*?)\s*$/.exec(l);
    if (m) out.push({ level: m[1].length, text: m[2], line });
  });
  return out;
}

// "YYYY-MM-DD" from a date property, else from the file name, else ''.
function dayOf(value, basename = '') {
  const v = value instanceof Date && !isNaN(value) ? value.toISOString() : String(value == null ? '' : value);
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(v) || /(\d{4})-(\d{2})-(\d{2})/.exec(basename);
  return m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31 ? m[0] : '';
}

const grams = (t) => {
  const x = t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
  const out = new Set(x.match(/[a-z0-9]{2,}/g) || []);
  for (const run of x.match(/\p{Script=Han}{2,}/gu) || []) for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  for (const w of ['什么', '怎么', '为什', '一个', 'the', 'and', 'of', 'to']) out.delete(w);
  return out;
};

// Which story heading a contents row belongs to. The rows follow the order of the stories, so
// the one in the same place wins if its words agree; otherwise only a clear winner counts.
function matchStory(row, i, stories) {
  const words = grams(`${row.title} ${row.line}`);
  const score = stories.map((h) => [...grams(h.text)].filter((g) => words.has(g)).length);
  const best = Math.max(0, ...score);
  if (score[i] >= 2 && score[i] * 1.5 >= best) return stories[i].text;
  const at = score.indexOf(best);
  return best >= 4 && score.every((s, j) => j === at || s * 2 <= best) ? stories[at].text : null;
}

// A journal's headline, standfirst and contents (the table under "## 0. …").
function parseIssue(doc, basename = '') {
  const lines = doc.replace(/^---\n[\s\S]*?\n---(?=\n|$)/, (m) => m.replace(/[^\n]/g, '')).split('\n');
  const heads = headingsOf(lines);
  const h1 = heads.find((h) => h.level === 1);
  const headline = h1 ? plainText(h1.text).replace(/^\d{4}-\d{2}-\d{2}\s*/, '').replace(/^个人期刊\s*/, '').replace(/^[·:：|—–-]\s*/, '') : '';
  const out = { headline: headline || basename, standfirst: '', contents: [] };
  const zero = heads.findIndex((h) => h.level === 2 && /^0(?:\D|$)/.test(h.text));
  if (zero < 0) return out;
  const from = heads[zero].line + 1;
  const to = heads[zero + 1] ? heads[zero + 1].line : lines.length;
  const para = [];
  for (let i = from; i < to; i++) {
    const t = lines[i].trim();
    if (!t || /^(\||---+$|```|>|[-*+]\s)/.test(t)) {
      if (para.length) break;
      continue;
    }
    para.push(t);
  }
  out.standfirst = plainText(para.join(' '));

  // Stories: every numbered section from 1 on, or its numbered sub-sections when it has some.
  const stories = [];
  for (let i = zero + 1; i < heads.length; i++) {
    if (heads[i].level !== 2 || !/^\d+[.、]/.test(heads[i].text)) continue;
    const subs = [];
    for (let j = i + 1; j < heads.length && heads[j].level > 2; j++) if (heads[j].level === 3 && /^\d+\.\d+/.test(heads[j].text)) subs.push(heads[j]);
    stories.push(...(subs.length ? subs : [heads[i]]));
  }
  const table = findTable(lines, from, to);
  if (!table) return out;
  const head = splitRow(lines[table.head]);
  const col = (re, d) => { const i = head.findIndex((c) => re.test(c)); return i < 0 ? d : i; };
  const ct = col(/标题|title/i, 1);
  const cl = col(/一句话|summary|in one line/i, 3);
  out.contents = table.rows.map((r, i) => {
    const row = { num: plainText(r.cells[0]) || String(i + 1), title: plainText(r.cells[ct]), line: plainText(r.cells[cl]) };
    return { ...row, section: matchStory(row, i, stories) };
  }).filter((r) => r.title);
  return out;
}

// Chinese text that may only wrap between words (with word-break: keep-all in the styles).
function phrases(el, text) {
  const parts = [];
  // A short quotation ("开窍") stays in one piece.
  for (const t of text.split(/([“‘「『《][^”’」』》]{1,8}[”’」』》])/)) {
    if (/^[“‘「『《]/.test(t) || typeof Intl.Segmenter !== 'function') parts.push(t);
    else for (const p of new Intl.Segmenter('zh', { granularity: 'word' }).segment(t)) parts.push(p.segment);
  }
  parts.filter(Boolean).forEach((t, i, all) => {
    if (i && /^[\p{L}\p{N}“‘「『《（(]/u.test(t) && !/[“‘「『《（(]$/.test(all[i - 1])
      // One character alone after a comma ("，又") stays with the next word.
      && !(i > 1 && [...all[i - 1]].length === 1 && /[，。；：？！、]$/.test(all[i - 2]))) el.createEl('wbr');
    el.appendText(t);
  });
  return el;
}

// What fits on a spine: the headline without its subtitle.
function spineTitle(headline) {
  const main = headline.split(/[：:]\s*/)[0].trim();
  const t = [...main].length >= 4 ? main : headline;
  // Two columns hold about 21 Chinese characters; a Latin letter takes half the room.
  let room = 21;
  const chars = [...t];
  const cut = chars.findIndex((c) => (room -= c.charCodeAt(0) > 0x2000 ? 1 : 0.55) < 0);
  return cut < 0 ? t : chars.slice(0, cut - 1).join('').trim() + '…';
}

// The articles of a department index, in its class headings ("### AI"): the Children list gives
// the descriptions, and whatever no class lists comes last.
function departmentGroups(doc) {
  const kids = childEntries(doc);
  const lines = doc.split('\n');
  const heads = headingsOf(lines);
  const groups = [];
  const used = new Set();
  let inside = false;
  heads.forEach((h, i) => {
    if (h.level <= 2) inside = /^Children$/i.test(h.text);
    if (inside || h.level < 2) return;
    const items = [];
    for (const l of lines.slice(h.line + 1, heads[i + 1] ? heads[i + 1].line : lines.length)) {
      if (!/^\s*[-*+]\s/.test(l)) continue;
      const m = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\\?\|([^\]]*))?\]\]\s*[:：—–-]?\s*(.*)$/.exec(l);
      if (!m) continue;
      const link = m[1].trim();
      if (used.has(link)) continue;
      used.add(link);
      const kid = kids.find((k) => k.link === link) || {};
      items.push({ link, alias: m[2] || kid.alias || '', desc: plainText(kid.desc || m[3]) });
    }
    if (items.length) groups.push({ name: plainText(h.text).replace(/[:：]$/, ''), items });
  });
  for (const k of kids) {
    if (k.link && used.has(k.link)) continue;
    const name = k.group || '';
    let g = groups.find((x) => x.name === name);
    if (!g) groups.push((g = { name, items: [] }));
    g.items.push({ link: k.link, url: k.url, alias: k.alias, desc: plainText(k.desc) });
  }
  return groups;
}

// Inline text → pieces: { text } | { text, url } | { text, link }.
function inlinePieces(md) {
  const out = [];
  const re = /\[\[([^\]|]+)(?:\\?\|([^\]]*))?\]\]|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>）)]+)/g;
  let at = 0;
  const text = (t) => { const p = plainText(t); if (p) out.push({ text: p }); };
  for (const m of md.matchAll(re)) {
    text(md.slice(at, m.index));
    if (m[1]) out.push({ text: m[2] || m[1], link: m[1].trim() });
    else out.push({ text: plainText(m[3]) || m[5].replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''), url: m[4] || m[5] });
    at = m.index + m[0].length;
  }
  text(md.slice(at));
  return out;
}

// "## Sources": each ### group holds blocks separated by blank lines. "Name:" on a block's first
// line names the entry; inside a block, a bare "label:" line only introduces the links after it.
function sourceGroups(doc) {
  const lines = doc.split('\n');
  const r = sectionRange(lines, '## Sources') || sectionRange(lines, '## Information');
  if (!r) return [];
  const groups = [];
  let group = null;
  let entry = null;
  for (const raw of lines.slice(r.start, r.end)) {
    const h = /^#{3,6}\s+(.*?)\s*[:：]?\s*$/.exec(raw);
    if (h) {
      groups.push((group = { name: plainText(h[1]), entries: [] }));
      entry = null;
      continue;
    }
    const l = raw.replace(/^\s*[-*+]\s+/, '').trim();
    if (!l) { entry = null; continue; }
    if (!group) groups.push((group = { name: '', entries: [] }));
    const label = /^([^[\]]+?)\s*[:：]$/.exec(l);
    if (!entry) {
      group.entries.push((entry = { name: label ? plainText(label[1]) : '', lines: [] }));
      if (label) continue;
    }
    if (!label) entry.lines.push(inlinePieces(l));
  }
  return groups.map((g) => ({ ...g, entries: g.entries.filter((e) => e.name || e.lines.length) })).filter((g) => g.entries.length);
}

// "## About" as paragraphs.
function aboutText(doc) {
  const lines = doc.split('\n');
  const r = sectionRange(lines, '## About');
  return r ? lines.slice(r.start, r.end).join('\n').split(/\n\s*\n/).map((p) => inlinePieces(p.trim())).filter((p) => p.length) : [];
}

const HUB_SERIF = '"Iowan Old Style", Charter, "Songti SC", "Noto Serif SC", Georgia, serif'; // --hub-serif in styles.css
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function longDay(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || '');
  return m ? `${Number(m[3])} ${MONTHS[m[2] - 1]} ${m[1]}` : '';
}
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Consecutive days get different tints, and an issue keeps its own.
const SPINE_TINTS = 6;
function spineTint(issue) {
  if (issue.day) return Math.floor(Date.parse(issue.day) / 86400000) % SPINE_TINTS;
  return [...issue.path].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 9973, 7) % SPINE_TINTS;
}

// ---------------------------------------------------------------------------
// Plugin

const CLAUDE_TIMEOUT = 600000;

class CourseIndexPlugin extends Plugin {
  // Rendered blocks (this plugin's and the task board) that should not open as raw source.
  cursorOutOfBlock() {
    const view = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    if (!view || view.getMode() !== 'source') return;
    const ed = view.editor;
    if (ed.somethingSelected()) return;
    if (this.hidesText(view)) {
      const lines = ed.getValue().split('\n');
      const from = ed.getCursor().line;
      let to = from;
      for (const [a, b] of hiddenLines(lines)) if (to >= a && to <= b) to = b + 1;
      // An empty line between the page and the hidden list is no place to land either.
      for (const [a, b] of hiddenLines(lines)) if (to < a && to !== from && lines.slice(to, a).every((l) => !l.trim())) to = b + 1;
      if (to !== from && to < lines.length) ed.setCursor({ line: to, ch: 0 });
      if (to !== from) return;
    }
    const at = ed.getCursor().line;
    const langs = new Set([BLOCK, TOPIC_BLOCK, INDEX_BLOCK, 'current-work']);
    let open = -1, lang = '', fence = '';
    for (let i = 0, n = ed.lineCount(); i < n && i <= at + 400; i++) {
      const t = ed.getLine(i);
      const m = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(t);
      if (open < 0) {
        if (m) { open = i; fence = m[1]; lang = m[2]; }
        if (i > at) return;
        continue;
      }
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2]) {
        if (at >= open && at <= i) {
          if (!langs.has(lang)) return;
          if (i + 1 < n) ed.setCursor({ line: i + 1, ch: 0 });
          else ed.setCursor({ line: i, ch: t.length });
          return;
        }
        open = -1;
      }
    }
  }

  // An index page in Live Preview whose own text is behind the drawn page.
  hidesText(view) {
    const el = view && view.containerEl;
    return !!el && el.matches('.idx-page:not(.idx-hub-page, .idx-show-source)') && !!el.querySelector('.is-live-preview .idx-view');
  }

  // Keys (Vim's above all: x, dd, o…) must not change lines the reader can't see. Changes that don't
  // come from the keyboard, such as the file being reloaded, go through.
  guardHiddenText() {
    let key = false;
    this.registerDomEvent(window, 'keydown', () => {
      key = true;
      window.setTimeout(() => { key = false; }, 0);
    }, true);
    const { EditorState } = require('@codemirror/state');
    this.registerEditorExtension(EditorState.transactionFilter.of((tr) => {
      if (!tr.docChanged || !(key || tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('move'))) return tr;
      const view = tr.startState.field(obsidian.editorInfoField, false);
      if (!this.hidesText(view)) return tr;
      const doc = tr.startState.doc;
      const ranges = hiddenLines(doc.toString().split('\n')).map(([a, b]) => [doc.line(a + 1).from, doc.line(b + 1).to]);
      let hit = false;
      tr.changes.iterChangedRanges((from, to) => { if (ranges.some(([a, b]) => from <= b && to >= a)) hit = true; });
      return hit ? [] : tr;
    }));
  }

  // Live Preview formats only the lines CodeMirror counts as visible when Obsidian's syntax highlighter last
  // rebuilt, and that highlighter doesn't rebuild while an IME composition is open. A Chinese composition
  // can be left open when the window loses focus mid-word (no compositionend arrives), and from then on lines
  // that scroll into view stay raw Markdown (#### …, **…**) until the document changes. Seen on the
  // Research Project index, 2026-12-14. So: end a composition that is stale (editor not focused, or no IME
  // event for a few seconds) the way CodeMirror itself does, and rebuild the highlighting if visible lines
  // are missing it.
  keepHighlightCurrent() {
    const { ViewPlugin } = require('@codemirror/view');
    const { syntaxTree } = require('@codemirror/language');
    const STALE_MS = 4000;
    const repair = (view, lastIme) => {
      if (!view.dom.isConnected) return false;
      if (view.compositionStarted) {
        if (view.hasFocus && Date.now() - lastIme < STALE_MS) return false; // really typing
        view.contentDOM.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
        if (view.compositionStarted) return false;
        this.staleCompositions = (this.staleCompositions || 0) + 1;
      }
      const hl = view.plugins && view.plugins.map((p) => p.value).find((v) => v && typeof v.buildDeco === 'function' && v.tokenCache && v.lineCache && v.decorations);
      if (!hl) return false;
      const tree = syntaxTree(view.state);
      if (tree.length < view.viewport.to) return false; // still parsing: the highlighter rebuilds when it's done
      const count = (set) => {
        let n = 0;
        for (const { from, to } of view.visibleRanges) set.between(from, to, () => { n++; });
        return n;
      };
      const prev = hl.tree;
      hl.tree = tree;
      let next;
      try { next = hl.buildDeco(view); } catch (e) { hl.tree = prev; return false; }
      if (count(next) <= count(hl.decorations)) { hl.tree = prev; return false; }
      hl.decorations = next;
      view.dispatch({}); // redraw with the new decorations; the document doesn't change
      return true;
    };
    this.highlightRepairs = 0;
    const plugin = this;
    this.registerEditorExtension(ViewPlugin.fromClass(class {
      constructor(view) {
        this.view = view;
        this.timer = 0;
        this.lastIme = 0;
        this.onEnd = (e) => { if (e.isTrusted) this.soon(); };
        this.onIme = () => { this.lastIme = Date.now(); };
        view.contentDOM.addEventListener('compositionend', this.onEnd);
        view.contentDOM.addEventListener('compositionstart', this.onIme);
        view.contentDOM.addEventListener('compositionupdate', this.onIme);
        this.soon();
      }

      update(u) {
        if (u.viewportChanged || u.docChanged || u.geometryChanged || u.heightChanged) this.soon();
      }

      soon() {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => {
          if (repair(this.view, this.lastIme)) plugin.highlightRepairs++;
          // Still composing for real: look again once it has had time to end.
          else if (this.view.compositionStarted) this.timer = window.setTimeout(() => this.soon(), STALE_MS);
        }, 200);
      }

      destroy() {
        window.clearTimeout(this.timer);
        this.view.contentDOM.removeEventListener('compositionend', this.onEnd);
        this.view.contentDOM.removeEventListener('compositionstart', this.onIme);
        this.view.contentDOM.removeEventListener('compositionupdate', this.onIme);
      }
    }));
  }

  // Drawn blocks (index, topic bar, 资源 panel) render after CodeMirror measured them, and idx-page /
  // idx-show-source hide or show lines through CSS: tell the editor around them to measure again.
  remeasure(el) {
    const { EditorView } = require('@codemirror/view');
    for (const ed of el.matches('.cm-editor') ? [el] : el.closest('.cm-editor') ? [el.closest('.cm-editor')] : el.querySelectorAll('.cm-editor')) {
      const view = EditorView.findFromDOM(ed);
      if (view) view.requestMeasure();
    }
  }

  watchHeight(el) {
    if (!this.heights) {
      this.heightOf = new WeakMap();
      this.heights = new ResizeObserver((entries) => {
        for (const e of entries) {
          const h = Math.round(e.contentRect.height);
          if (this.heightOf.get(e.target) === h) continue;
          this.heightOf.set(e.target, h);
          if (e.target.isConnected) this.remeasure(e.target);
        }
      });
      this.register(() => this.heights.disconnect());
    }
    this.heights.observe(el);
  }

  async onload() {
    this.guardHiddenText();
    this.keepHighlightCurrent();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.bars = new Set(); // rendered button bars: { el, path }
    this.busy = new Map(); // index path → what is running

    this.registerMarkdownCodeBlockProcessor(BLOCK, (src, el, ctx) => {
      this.watchHeight(el);
      const bar = { el: el.createDiv({ cls: 'course-index-bar' }), path: ctx.sourcePath };
      this.bars.add(bar);
      this.renderBar(bar);
    });

    this.addCommand({
      id: 'insert-button',
      name: '插入课程索引按钮 (course index)',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'J' }],
      editorCallback: (editor) => this.insertBlock(editor),
    });
    this.addCommand({
      id: 'update',
      name: '更新资料（把文件夹里的新文件加进索引）',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!this.isIndex(file)) return false;
        if (!checking) this.update(file);
        return true;
      },
    });
    this.addCommand({
      id: 'generate',
      name: '用 Claude 生成缺少的课程笔记',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!this.isIndex(file)) return false;
        if (!checking) this.openGenerate(file);
        return true;
      },
    });

    this.cardViews = new Set();
    this.res = new Resources(this);
    this.addCommand({ id: 'resources', name: '资源管理（这个索引的文件）', callback: () => this.res.command() });
    this.sky = new HomeSky(this);
    this.addCommand({
      id: 'toggle-note-background',
      name: '显示/隐藏笔记背景（主页以外的笔记）',
      callback: async () => {
        this.settings.noteBg = !this.settings.noteBg;
        await this.saveSettings();
        this.sky.update();
        new Notice(this.settings.noteBg ? '笔记背景：显示' : '笔记背景：隐藏');
      },
    });
    this.arranging = new Map(); // index pages being arranged: path → { undo: [{ before, after }], focus, drag, queue }
    this.hubPages = new Set(); // notes whose index block says "style: hub"
    this.watchHubPages();
    this.registerMarkdownCodeBlockProcessor(INDEX_BLOCK, (src, el, ctx) => {
      this.watchHeight(el);
      const view = { el, path: ctx.sourcePath, src };
      this.cardViews.add(view);
      this.renderIndex(view);
    });
    this.app.workspace.onLayoutReady(async () => {
      await this.rebuildTree();
      this.refreshCards();
      this.refresh();
    });
    this.registerEvent(this.app.metadataCache.on('changed', (file) => {
      if (this.isArea(file) || this.isHub(file)) this.rebuildSoon();
    }));
    this.registerEvent(this.app.vault.on('rename', () => this.rebuildSoon()));
    this.registerMarkdownCodeBlockProcessor(TOPIC_BLOCK, (src, el, ctx) => {
      this.watchHeight(el);
      const bar = { el: el.createDiv({ cls: 'course-index-bar' }), path: ctx.sourcePath, topic: true };
      this.bars.add(bar);
      this.renderBar(bar);
    });
    this.addCommand({
      id: 'new-topic-note',
      name: '在主题里新建笔记 (new note in topic)',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'N' }],
      callback: () => this.openNewNote(),
    });
    this.addCommand({
      id: 'add-files',
      name: '把文件添加到这个主题',
      checkCallback: (checking) => {
        const hub = this.currentHub();
        if (!hub) return false;
        if (!checking) this.pickFiles(hub);
        return true;
      },
    });
    this.addCommand({
      id: 'convert-topic',
      name: '把这个索引转换成主题格式',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!(file instanceof TFile) || file.extension !== 'md' || this.isHub(file) || !file.parent || file.parent.isRoot()) return false;
        if (!checking) new ConvertModal(this, file).open();
        return true;
      },
    });

    this.adding = new Set(); // paths this plugin is writing, so the create handler leaves them alone
    this.syncTimers = new Map();
    this.app.workspace.onLayoutReady(() => { this.ready = true; });
    // Opening a note puts the cursor on the first line after the frontmatter. On Home that is the
    // ```index fence, and Live Preview shows a block holding the cursor as raw source. Move it below.
    const unhide = () => { for (const ms of [0, 150, 500]) window.setTimeout(() => this.cursorOutOfBlock(), ms); };
    this.registerEvent(this.app.workspace.on('file-open', unhide));
    this.registerEvent(this.app.workspace.on('active-leaf-change', unhide));
    this.registerEvent(this.app.workspace.on('file-open', (file) => {
      if (file && file !== this.activeNow) [this.activeBefore, this.activeNow] = [this.activeNow, file];
    }));
    this.registerEvent(this.app.vault.on('create', (file) => {
      this.refreshSoon();
      this.onCreate(file);
    }));
    this.registerEvent(this.app.vault.on('delete', () => this.refreshSoon()));
    this.registerEvent(this.app.vault.on('rename', () => this.refreshSoon()));
    // Note sources: 「更新笔记」 button, commands, file menu.
    this.updating = new Set();
    const syncActions = () => this.syncSourceActions();
    this.registerEvent(this.app.workspace.on('layout-change', syncActions));
    const mark = () => this.markIndexPages();
    this.registerEvent(this.app.workspace.on('layout-change', mark));
    this.registerEvent(this.app.workspace.on('file-open', () => window.setTimeout(mark, 0)));
    this.registerEvent(this.app.workspace.on('file-open', () => window.setTimeout(syncActions, 0)));
    this.registerEvent(this.app.metadataCache.on('changed', syncActions));
    this.app.workspace.onLayoutReady(syncActions);
    const active = () => {
      const f = this.app.workspace.getActiveFile();
      return f instanceof TFile && f.extension === 'md' ? f : null;
    };
    this.addCommand({
      id: 'attach-source',
      name: '关联资源（PDF / 笔记 / 网页）到这篇笔记',
      checkCallback: (checking) => {
        const f = active();
        if (!f) return false;
        if (!checking) this.attachSource(f);
        return true;
      },
    });
    this.addCommand({
      id: 'update-from-source',
      name: '更新笔记：按关联资源更新',
      checkCallback: (checking) => {
        const f = active();
        if (!f) return false;
        if (!checking) this.openUpdate(f);
        return true;
      },
    });
    this.addCommand({ id: 'undo-update', name: '撤销上一次「更新笔记」', callback: () => this.undoUpdate() });
    this.addCommand({
      id: 'pdf-text',
      name: 'PDF → 文字版（给打开的 PDF 生成 md 文字版）',
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension.toLowerCase() !== 'pdf') return false;
        if (!checking) this.openPdfText(f);
        return true;
      },
    });
    this.addCommand({ id: 'backfill-sources', name: '按索引表格给课程笔记补上关联资源', callback: () => this.backfillSources() });
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (file instanceof TFile && file.extension.toLowerCase() === 'pdf') {
        const tv = this.textVersionOf(file);
        if (tv) menu.addItem((i) => i.setTitle('打开文字版').setIcon('file-text').onClick(() => this.app.workspace.getLeaf('tab').openFile(tv)));
        menu.addItem((i) => i.setTitle(tv ? '重新生成文字版…' : '生成文字版（PDF → md）…').setIcon('file-type').onClick(() => this.openPdfText(file)));
        return;
      }
      if (!(file instanceof TFile) || file.extension !== 'md') return;
      menu.addItem((i) => i.setTitle('关联资源…').setIcon('link').onClick(() => this.attachSource(file)));
      if (this.sourcesOf(file).length) menu.addItem((i) => i.setTitle('按关联资源更新笔记').setIcon('book-up').onClick(() => this.openUpdate(file)));
    }));
    this.addSettingTab(new CourseIndexSettingTab(this.app, this));
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // An index note: "index" in its name, or its button block has been rendered.
  isIndex(file) {
    if (!(file instanceof TFile) || file.extension !== 'md') return false;
    return /index/i.test(file.basename) || this.isHub(file) || [...this.bars].some((b) => b.path === file.path);
  }

  // The button block below the cursor's line; 「更新资料」 then builds the table.
  insertBlock(editor) {
    if (hasBlock(editor.getValue())) return new Notice('这篇笔记里已经有课程索引按钮了');
    const { line } = editor.getCursor();
    const text = editor.getLine(line);
    const block = '```' + BLOCK + '\n```\n';
    if (text.trim()) {
      editor.replaceRange('\n\n' + block, { line, ch: text.length });
      editor.setCursor({ line: line + 4, ch: 0 });
    } else {
      editor.replaceRange(block, { line, ch: 0 });
      editor.setCursor({ line: line + 2, ch: 0 });
    }
  }

  // --- Materials -------------------------------------------------------------

  extensions() {
    return this.settings.extensions.split(/[\s,]+/).map((e) => e.replace(/^\./, '').toLowerCase()).filter(Boolean);
  }

  // Files in the index's folder (and below) that `doc` doesn't link yet.
  newMaterials(index, doc) {
    const folder = index.parent;
    const prefix = folder.isRoot() ? '' : folder.path + '/';
    const exts = this.extensions();
    const linked = new Set();
    for (const lp of linksIn(doc)) {
      const f = this.app.metadataCache.getFirstLinkpathDest(lp, index.path);
      if (f) linked.add(f.path);
    }
    return this.app.vault.getFiles()
      .filter((f) => exts.includes(f.extension.toLowerCase()) && f.path.startsWith(prefix)
        && (prefix || !f.path.includes('/')) && !linked.has(f.path))
      .map((f) => {
        const lec = lectureOf(f.basename);
        return {
          file: f,
          link: this.app.metadataCache.fileToLinktext(f, index.path, false),
          num: lec ? lec.num : null,
          title: lec ? lec.title : f.basename,
          embed: f.extension.toLowerCase() === 'pdf',
        };
      });
  }

  async update(index) {
    let added = [];
    await this.app.vault.process(index, (doc) => {
      added = this.newMaterials(index, doc);
      if (!added.length && hasBlock(doc) && findTable(doc.split('\n'))) return doc;
      return planUpdate(doc, added, { height: this.settings.embedHeight, course: index.parent.name });
    });
    new Notice(added.length ? `加进索引：${added.map((a) => a.file.name).join('、')}` : '没有新资料');
    const need = await this.lecturesNeedingNotes(index);
    if (need.length) new Notice(`${need.map((l) => `${l.num} ${l.title}`).join('、')} 还没有笔记，可以点「生成笔记」`);
    this.refresh(index.path);
  }

  // Lectures with a PDF in the table but no note, or an empty one.
  async lecturesNeedingNotes(index) {
    const doc = await this.app.vault.read(index);
    const t = lectureTable(doc.split('\n'));
    if (!t) return [];
    const dest = (lp) => this.app.metadataCache.getFirstLinkpathDest(lp, index.path);
    // A row can cover part of one big PDF: [[x.pdf#page=42\|p.42–85]]. A range
    // without an end runs up to the next row's start in the same file.
    const starts = {};
    for (const r of t.rows) for (const [lp, [a]] of Object.entries(pageRanges(r.cells[2]))) (starts[lp] = starts[lp] || []).push(a);
    const out = [];
    for (const r of t.rows) {
      const [num, title, slides, notes] = r.cells;
      if (numOf(num) === null) continue;
      const ranges = pageRanges(slides);
      const pdfs = [];
      const links = [];
      const spans = [];
      for (const lp of linksIn(slides)) {
        const f = dest(lp);
        if (!f || f.extension.toLowerCase() !== 'pdf' || pdfs.includes(f)) continue;
        pdfs.push(f);
        links.push(this.app.metadataCache.fileToLinktext(f, index.path, false));
        let span = ranges[lp] ? ranges[lp].slice() : null;
        if (span && span[1] == null) {
          const next = (starts[lp] || []).filter((s) => s > span[0]).sort((a, b) => a - b)[0];
          span[1] = next ? next - 1 : null;
        }
        spans.push(span);
      }
      if (!pdfs.length) continue;
      const noteLink = linksIn(notes)[0] || null;
      const noteFile = noteLink ? dest(noteLink) : null;
      if (noteFile && !isEmptyBody(await this.app.vault.read(noteFile))) continue;
      out.push({ num, title, pdfs, links, spans, noteLink, noteFile: noteFile && noteFile.extension === 'md' ? noteFile : null });
    }
    return out;
  }

  // --- Button bar --------------------------------------------------------------

  refresh(path) {
    for (const bar of [...this.bars]) {
      if (!bar.el.isConnected) this.bars.delete(bar);
      else if (!path || bar.path === path) this.renderBar(bar);
    }
  }

  refreshSoon() {
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => this.refresh(), 500);
  }

  setBusy(path, text) {
    if (text) this.busy.set(path, text);
    else this.busy.delete(path);
    this.refresh(path);
  }

  async renderBar(bar) {
    const index = this.app.vault.getAbstractFileByPath(bar.path);
    if (!(index instanceof TFile)) return;
    if (bar.topic) return this.renderTopicBar(bar, index);
    const doc = await this.app.vault.read(index);
    const fresh = this.newMaterials(index, doc);
    const need = await this.lecturesNeedingNotes(index);
    const t = findTable(doc.split('\n'));
    const lectures = t ? t.rows.filter((r) => numOf(r.cells[0]) !== null).length : 0;
    const busy = this.busy.get(index.path);

    const el = bar.el;
    el.empty();
    // Keep clicks from moving the cursor into the block in Live Preview.
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    const button = (icon, text, onClick, opts = {}) => {
      const b = el.createEl('button', { cls: 'course-index-button' + (opts.cta ? ' mod-cta' : '') });
      setIcon(b.createSpan({ cls: 'course-index-icon' }), icon);
      b.createSpan({ text });
      if (opts.disabled) b.disabled = true;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      });
      return b;
    };
    button('refresh-cw', fresh.length ? `更新资料（${fresh.length} 个新文件）` : '更新资料', () => this.update(index), { cta: fresh.length > 0, disabled: !!busy });
    button('sparkles', need.length ? `生成笔记（${need.length}）` : '生成笔记', () => this.openGenerate(index), { disabled: !!busy || !need.length });
    const parts = [`${lectures} 讲`];
    if (need.length) parts.push(`${need.length} 讲没有笔记`);
    el.createSpan({ cls: 'course-index-status', text: busy || parts.join(' · ') });
    if (busy) el.addClass('is-busy');
    else el.removeClass('is-busy');
  }

  // --- Notes ---------------------------------------------------------------

  async openGenerate(index) {
    if (this.busy.has(index.path)) return new Notice(this.busy.get(index.path));
    const need = await this.lecturesNeedingNotes(index);
    if (!need.length) return new Notice('每一讲都已经有笔记了');
    new GenerateModal(this, index, need).open();
  }

  // Slide text with [slide N] markers, cut at maxChars.
  async slideText(lecture) {
    if (lecture.text) return lecture.text;
    const pdfjs = await loadPdfJs();
    const parts = [];
    let pages = 0;
    for (const f of lecture.pdfs) {
      if (lecture.pdfs.length > 1) parts.push(`=== ${lecture.links[lecture.pdfs.indexOf(f)]} ===`);
      const span = (lecture.spans && lecture.spans[lecture.pdfs.indexOf(f)]) || [1, null];
      // A text version tidied by Claude has readable formulas: use it instead of the raw PDF text.
      const tv = this.app.vault.getAbstractFileByPath(textVersionPath(f.path));
      const tvPages = tv instanceof TFile && (this.fmOf(tv)['tidied-by'] || 'local') !== 'local' ? textVersionPages(await this.app.vault.read(tv)) : null;
      if (tvPages && tvPages.size) {
        const nums = [...tvPages.keys()];
        const first = Math.max(1, span[0] || 1);
        const last = Math.min(Math.max(...nums), span[1] || Infinity);
        for (let i = first; i <= last; i++) if (tvPages.has(i)) parts.push(`[slide ${i}]\n${tvPages.get(i)}`);
        pages += last - first + 1;
        continue;
      }
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(await this.app.vault.readBinary(f)) }).promise;
      const first = Math.max(1, span[0] || 1);
      const last = Math.min(pdf.numPages, span[1] || pdf.numPages);
      for (let i = first; i <= last; i++) {
        const content = await (await pdf.getPage(i)).getTextContent();
        parts.push(`[slide ${i}]\n${pageText(content.items)}`);
      }
      pages += last - first + 1;
      pdf.destroy();
    }
    let text = parts.join('\n\n');
    if (text.length > this.settings.maxChars) text = text.slice(0, this.settings.maxChars) + '\n[…后面的幻灯片超出长度上限，被截掉了]';
    lecture.text = text;
    lecture.pages = pages;
    return text;
  }

  // Up to ~80 lines of an existing lecture note in this index, as a style example.
  async styleExample(index) {
    const t = lectureTable((await this.app.vault.read(index)).split('\n'));
    for (const r of t ? t.rows : []) {
      const lp = linksIn(r.cells[3])[0];
      const f = lp && this.app.metadataCache.getFirstLinkpathDest(lp, index.path);
      if (!f || f.extension !== 'md') continue;
      const text = await this.app.vault.read(f);
      if (isEmptyBody(text)) continue;
      return text.split('\n').slice(0, 80).join('\n').slice(0, 5000);
    }
    return '';
  }

  async generate(index, lectures, model) {
    const doc = await this.app.vault.read(index);
    const course = frontMatter(doc).title || courseOf(doc) || index.parent.name;
    const example = await this.styleExample(index);
    const nav = `[[Home]]\n[[${this.app.metadataCache.fileToLinktext(index, '')}]]`;
    for (const [i, l] of lectures.entries()) {
      const name = `${l.num} ${l.title}`;
      this.setBusy(index.path, `Claude 正在写 ${name}（${i + 1}/${lectures.length}），通常要 1–3 分钟…`);
      try {
        const slides = await this.slideText(l);
        const { text, usage } = await this.runClaude(notesPrompt({ course, num: l.num, title: l.title, example, slides, files: l.links }), NOTES_SYSTEM_PROMPT, model);
        const file = await this.writeNote(index, l, finishNote(text, nav));
        { const cr = this.app.plugins.plugins['code-runner']; if (cr && cr.runPlots) cr.runPlots(file).catch((e) => console.warn('plots', e)); }
        await this.setSource(file, l.pdfs.map((f, k) => sourceValue(this.app.metadataCache.fileToLinktext(f, file.path, false), l.spans && l.spans[k])));
        const input = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
        new Notice(`写好了 ${file.basename}（输入 ${kTokens(input)}，输出 ${kTokens(usage.output_tokens || 0)} tokens）`, 8000);
      } catch (e) {
        new Notice(`${name} 没写成：${e.message}`, 12000);
      }
    }
    this.setBusy(index.path, null);
  }

  // Into the empty note the row links, the note an unresolved link names, or a new "<title>.md".
  async writeNote(index, lecture, text) {
    const vault = this.app.vault;
    if (lecture.noteFile) {
      await vault.modify(lecture.noteFile, text);
      return lecture.noteFile;
    }
    let dir = index.parent.isRoot() ? '' : index.parent.path + '/';
    if (this.isHub(index)) {
      const notes = this.dirsOf(index).notes;
      await this.ensureFolder(notes);
      dir = notes + '/';
    }
    const clean = (s) => s.replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    let path;
    if (lecture.noteLink && !lecture.noteLink.includes('/')) path = `${dir}${clean(lecture.noteLink)}.md`;
    else {
      const base = clean(lecture.title) || `Lecture ${Number(lecture.num)}`;
      for (const cand of [base, `${lecture.num} ${base}`, `${lecture.num} ${base} (2)`]) {
        path = `${dir}${cand}.md`;
        if (!vault.getAbstractFileByPath(path)) break;
      }
    }
    const file = await vault.create(path, text);
    const link = this.app.metadataCache.fileToLinktext(file, index.path);
    await vault.process(index, (doc) => planSetNote(doc, lecture.num, link));
    return file;
  }

  // --- Index tree -------------------------------------------------------------

  fmOf(file) {
    return (file && (this.app.metadataCache.getFileCache(file) || {}).frontmatter) || {};
  }

  isArea(file) {
    // _agent/ folders hold backups of index notes, not indexes.
    if (!(file instanceof TFile) || file.extension !== 'md' || file.path.includes('/_agent/')) return false;
    const v = this.fmOf(file).index;
    return v === true || v === 'true' || file.path === 'Home.md';
  }

  // child path → parent index file, from every index's Children list.
  async rebuildTree() {
    const tree = new Map();
    const areas = this.app.vault.getMarkdownFiles().filter((f) => this.isArea(f) || this.isHub(f));
    // Home first, then shallow before deep, so the most general parent wins a tie.
    areas.sort((a, b) => (a.path === 'Home.md' ? -1 : b.path === 'Home.md' ? 1 : a.path.split('/').length - b.path.split('/').length));
    for (const a of areas) {
      for (const e of childEntries(await this.app.vault.cachedRead(a))) {
        const f = e.link && this.app.metadataCache.getFirstLinkpathDest(e.link, a.path);
        if (f && f !== a && !tree.has(f.path)) tree.set(f.path, a);
      }
    }
    this.tree = tree;
  }

  rebuildSoon() {
    window.clearTimeout(this.treeTimer);
    this.treeTimer = window.setTimeout(async () => {
      const sig = (t) => (t ? [...t].map(([k, v]) => `${k}>${v.path}`).sort().join('\n') : '');
      const before = sig(this.tree);
      await this.rebuildTree();
      // A renamed attachment doesn't change the tree: leave the pages (and an open 资源 panel) as they are.
      if (sig(this.tree) !== before) this.refreshCards();
    }, 400);
  }

  // [Home, …, parent] for a file.
  crumbsOf(file) {
    const out = [];
    const seen = new Set([file.path]);
    let p = this.tree && this.tree.get(file.path);
    while (p && !seen.has(p.path)) {
      out.unshift(p);
      seen.add(p.path);
      p = this.tree.get(p.path);
    }
    return out;
  }

  titleOf(file, alias) {
    if (alias) return alias;
    const fm = this.fmOf(file);
    return String(fm.title || file.basename).replace(/\s+Index$/, '');
  }

  open(e, linktext, source) {
    e.preventDefault();
    this.app.workspace.openLinkText(linktext, source, e.metaKey || e.ctrlKey || e.button === 1);
  }

  renderCrumbs(el, file) {
    const crumbs = this.crumbsOf(file);
    if (!crumbs.length) return;
    const nav = el.createDiv({ cls: 'idx-crumbs' });
    for (const c of crumbs) {
      const a = nav.createEl('a', { cls: 'idx-crumb', text: c.path === 'Home.md' ? 'Home' : this.titleOf(c), href: '#' });
      a.addEventListener('click', (e) => this.open(e, c.path, file.path));
      nav.createSpan({ cls: 'idx-crumb-sep', text: '›' });
    }
    nav.createSpan({ cls: 'idx-crumb-here', text: this.titleOf(file) });
  }

  // Index pages get the class idx-page, so the styles can hide the nav line, the properties
  // and the Children source list: the rendered cards already show all of that.
  markIndexPages() {
    const open = new Set();
    this.app.workspace.iterateAllLeaves((leaf) => {
      const v = leaf.view;
      if (!v || v.getViewType() !== 'markdown') return;
      const el = v.containerEl;
      const path = v.file ? v.file.path : '';
      open.add(path);
      const was = el.className;
      if (el.dataset.idxPath !== path) el.removeClass('idx-show-source');
      el.dataset.idxPath = path;
      el.toggleClass('idx-page', !!v.file && (this.fmOf(v.file).index === true || this.isHub(v.file)));
      el.toggleClass('idx-hub-page', this.hubPages.has(path));
      if (el.className !== was) this.remeasure(el);
    });
    for (const path of this.arranging.keys()) if (!open.has(path)) this.arranging.delete(path);
  }

  refreshCards(path) {
    for (const v of [...this.cardViews]) {
      if (!v.el.isConnected) this.cardViews.delete(v);
      else if (!path || v.path === path) this.renderIndex(v);
    }
  }

  // Lectures, notes and exercises of a topic hub.
  async topicStats(hub) {
    const lines = (await this.app.vault.cachedRead(hub)).split('\n');
    const lt = lectureTable(lines);
    const rows = lt ? lt.rows.filter((r) => numOf(r.cells[0]) !== null) : [];
    const er = sectionRange(lines, '## Exercises');
    const et = er && findTable(lines, er.start, er.end);
    const marks = rows.map((r) => linksIn(r.cells[3]).length > 0);
    return { marks, lectures: rows.length, noted: marks.filter(Boolean).length, sheets: et ? et.rows.length : 0 };
  }

  // --- Table of contents: how index pages, topics and Home list their children ---

  // { title, kind, url | path, … } of a Children entry.
  entryTarget(entry, source) {
    const file = entry.link ? this.app.metadataCache.getFirstLinkpathDest(entry.link, source) : null;
    return {
      file,
      kind: entry.url ? 'url' : !file ? 'missing' : this.isHub(file) ? 'topic' : this.isArea(file) ? 'area' : 'note',
      title: entry.alias || (file ? this.titleOf(file) : (entry.link || entry.url).split('/').pop()),
      url: entry.url,
      path: file ? file.path : entry.link,
    };
  }

  statusText(el, status) {
    if (status) el.createSpan({ cls: `toc-status is-${String(status).replace(/\s+/g, '-')}`, text: STATUS_TEXT[status] || String(status) });
  }

  // One entry: its title, what it is, and (for an index) direct links to what is inside.
  async tocItem(list, entry, source, brief = false, text = null) {
    const t = this.entryTarget(entry, source);
    const fm = this.fmOf(t.file);
    const li = list.createDiv({ cls: `toc-item is-${t.kind}`, attr: { role: 'listitem' } });
    this.entryMenu(li, source, text, entry.n);
    const head = li.createDiv({ cls: 'toc-item-head' });
    this.hubLink(head, 'toc-title', t.title, t, source);
    this.statusText(head, entry.status || fm.status || '');
    const meta = (text) => head.createSpan({ cls: 'toc-meta', text });
    const desc = entry.desc || fm.description || '';
    if (desc) li.createDiv({ cls: 'toc-desc', text: String(desc) });
    if (t.kind === 'url') meta(/^obsidian:/.test(t.url) ? '打开' : t.url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, ''));
    else if (t.kind === 'missing') meta('还没有这篇笔记');
    else if (t.kind === 'note') meta(ago(t.file.stat.mtime));
    else if (t.kind === 'topic') {
      const s = await this.topicStats(t.file);
      if (!s.lectures) return;
      // One tick per lecture, filled once it has a note.
      const row = li.createDiv({ cls: 'toc-lectures' });
      const ticks = row.createDiv({ cls: 'toc-ticks', attr: { 'aria-hidden': 'true' } });
      for (const on of s.marks) ticks.createSpan({ cls: on ? 'is-on' : '' });
      row.createSpan({ text: s.noted === s.lectures ? `${s.lectures} 讲，都有笔记` : `${s.lectures} 讲，${s.noted} 讲有笔记` });
    } else {
      const kids = childEntries(await this.app.vault.cachedRead(t.file));
      // On Home a description is enough; without one, the first few children say what the area is.
      if (!kids.length || (brief && desc)) return;
      const row = li.createDiv({ cls: 'toc-kids' });
      const max = brief ? 3 : 6;
      const show = kids.length > max ? max - 1 : kids.length;
      for (const k of kids.slice(0, show)) {
        const kt = this.entryTarget(k, t.file.path);
        this.hubLink(row, 'toc-kid', kt.title, kt, t.file.path);
      }
      if (kids.length > show) this.hubLink(row, 'toc-kid is-more', `还有 ${kids.length - show} 篇`, t, source);
    }
  }

  // text: the Children section the entries were read from, so a right-click can change it.
  async toc(el, doc, source, brief = false) {
    const entries = childEntries(doc);
    const text = childrenText(doc);
    const groups = entryGroups(entries);
    const named = groups.some((g) => g.name);
    for (const g of groups) {
      const row = el.createEl('section', { cls: `toc-group${named ? '' : ' is-plain'}${g.quiet ? ' is-quiet' : ''}` });
      if (named) {
        const side = row.createDiv({ cls: 'toc-side' });
        if (g.name) this.hubHeading(side, 2, 'toc-group-name', g.name);
        this.statusText(side, g.status);
      }
      const list = row.createDiv({ cls: 'toc-list', attr: { role: 'list' } });
      if (g.quiet) {
        for (const e of g.items) {
          const t = this.entryTarget(e, source);
          const li = list.createDiv({ attr: { role: 'listitem' } });
          this.entryMenu(li, source, text, e.n);
          this.hubLink(li, 'toc-kid', t.title, t, source);
        }
        continue;
      }
      // Four or more short entries sit in two columns; indexes take the full width for their links.
      list.toggleClass('is-two', g.items.filter((e) => this.entryTarget(e, source).kind !== 'area').length > 3);
      for (const e of g.items) await this.tocItem(list, e, source, brief, text);
    }
  }

  // Breadcrumb, title, and the page's two controls.
  pageHead(box, index, items, hasChildren = true) {
    const head = box.createEl('header', { cls: 'toc-head' });
    const top = head.createDiv({ cls: 'toc-top' });
    this.renderCrumbs(top, index);
    this.pageTools(top, index, items, hasChildren);
    this.hubHeading(head, 1, 'toc-name', this.titleOf(index));
    const desc = this.fmOf(index).description;
    if (desc) head.createDiv({ cls: 'toc-lead', text: String(desc) });
    return head;
  }

  tool(el, text, fn, attr = {}) {
    const b = el.createEl('button', { cls: 'toc-tool', text, attr });
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fn(b);
    });
    return b;
  }

  // 新建 opens a menu of items ({ icon, title, run } or null for a line); 编辑 lets you arrange the page.
  pageTools(el, index, items, hasChildren = true) {
    const tools = el.createDiv({ cls: 'toc-tools' });
    this.tool(tools, '新建', (b) => {
      const menu = new obsidian.Menu();
      for (const i of items) {
        if (i) menu.addItem((m) => m.setTitle(i.title).setIcon(i.icon).setDisabled(!!i.disabled).onClick(i.run));
        else menu.addSeparator();
      }
      const r = b.getBoundingClientRect();
      menu.showAtPosition({ x: r.left, y: r.bottom + 4 }, b.ownerDocument);
    }, { 'aria-haspopup': 'menu' });
    const source = (b) => {
      const page = b.closest('.workspace-leaf-content');
      if (page) { page.classList.toggle('idx-show-source'); this.remeasure(page); }
    };
    const state = this.arranging.get(index.path);
    if (state) {
      // While arranging, the controls are about the arrangement.
      tools.empty();
      const undo = this.tool(tools, '撤销', () => this.undoChildren(index));
      undo.addClass('toc-undo');
      undo.disabled = !state.undo.length;
      this.tool(tools, '原文', source, { 'aria-label': '显示 / 隐藏这一页的原文' }).addClass('toc-source');
      this.tool(tools, '完成', (b) => {
        const page = b.closest('.workspace-leaf-content');
        if (page) { page.removeClass('idx-show-source'); this.remeasure(page); }
        this.arranging.delete(index.path);
        this.redraw(index.path);
      }).addClass('is-call');
      return tools;
    }
    // A topic without sub-topics has nothing to arrange: 编辑 shows its text.
    if (this.isHub(index) && !hasChildren) {
      const edit = this.tool(tools, '', source, { 'aria-label': '显示 / 隐藏这一页的原文' });
      edit.createSpan({ cls: 'toc-edit-off', text: '编辑' });
      edit.createSpan({ cls: 'toc-edit-on', text: '完成' });
    } else this.tool(tools, '编辑', () => this.startArranging(index), { 'aria-label': '调整分区和条目' });
    return tools;
  }

  newItems(index) {
    return [
      { icon: 'file-plus', title: '笔记', run: () => this.openNewNote(index, 'note') },
      { icon: 'folder-tree', title: '子主题', run: () => this.openNewNote(index, 'topic') },
    ];
  }

  async renderIndex(view) {
    const file = this.app.vault.getAbstractFileByPath(view.path);
    if (!(file instanceof TFile)) return;
    if (!this.tree) await this.rebuildTree();
    const doc = await this.app.vault.cachedRead(file);
    const el = view.el;
    // When a tab moves to another note, the old note's block can be drawn once more under the new
    // note's path. Trusting it would mark an article as a hub page and hide its text, so the note
    // itself decides. (An edit that isn't saved yet is drawn when the save arrives.)
    const hub = isHubDoc(doc);
    if (!hub && this.hubPages.delete(file.path)) view.sig = null;
    if (isHubBlock(view.src) !== hub) return this.markIndexPages();
    if (hub) {
      await this.renderHub(view, file, doc);
      return;
    }
    if (this.keepArranging(view, doc)) return;
    const box = createDiv({ cls: 'idx-view toc' });
    box.addEventListener('mousedown', (e) => e.stopPropagation());
    if (/^\s*style:\s*home\s*$/m.test(view.src)) await this.renderHome(box, file, doc);
    else {
      const head = this.pageHead(box, file, this.newItems(file));
      if (!this.arranging.has(file.path)) this.res.mount(file, head.querySelector('.toc-tools'), head);
      if (this.arranging.has(file.path)) this.arrangeView(box, file, doc);
      else {
        if (!childEntries(doc).length) box.createDiv({ cls: 'toc-empty', text: '这里还没有笔记。用右上角的「新建」加第一篇。' });
        await this.toc(box, doc, file.path);
      }
    }
    el.empty();
    el.appendChild(box);
    if (box.hasClass('is-home')) this.sky.attach(box);
    this.arrangeFocus(file.path, box);
    this.markIndexPages();
  }

  // --- Arranging a page: drag, rename and menus that rewrite its Children list ----

  redraw(path) {
    this.refreshCards(path);
    this.refresh(path);
  }

  startArranging(index) {
    this.arranging.set(index.path, { undo: [], focus: null, drag: false, queue: Promise.resolve() });
    this.redraw(index.path);
  }

  // The page is left alone while something is being dragged, and when only a name typed on it changed.
  keepArranging(view, doc) {
    const state = this.arranging.get(view.path);
    const text = state ? childrenText(doc) : undefined;
    if (state && view.el.firstChild && view.arranged === state && (state.drag || view.shown === text)) return true;
    view.arranged = state;
    view.shown = text;
    return false;
  }

  arrangeFocus(path, box) {
    const state = this.arranging.get(path);
    if (!state || !state.focus || !box.isConnected) return;
    const el = box.querySelector(state.focus);
    state.focus = null;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest' });
    if (el.matches('input')) el.select();
  }

  // Applies edit(children) if the list is still the one the page shows (text). Returns false if not.
  async changeChildren(index, text, edit, { typedIn = null, focus = null } = {}) {
    let next = null;
    await this.app.vault.process(index, (doc) => {
      if (childrenText(doc) === null) doc = this.withChildren(doc);
      const now = childrenText(doc);
      if (now !== (text === null ? now : text)) return doc;
      const c = readChildren(now);
      edit(c);
      next = writeChildren(c);
      return this.putChildren(doc, next);
    });
    const state = this.arranging.get(index.path);
    if (next === null) {
      new Notice('这一页刚刚被改过，已重新载入，请再试一次');
      this.eachView(index.path, (v) => { v.shown = undefined; });
      this.redraw(index.path);
      return false;
    }
    const step = { before: text, after: next };
    if (state) {
      if (next !== text) state.undo.push(step);
      state.focus = focus;
      // A typed name is already on that page; redrawing it would take the cursor out of the next field.
      if (typedIn) {
        this.eachView(index.path, (v) => {
          if (!v.el.contains(typedIn)) return;
          v.shown = next;
          v.el.querySelector('.toc-undo').disabled = false;
        });
      }
    }
    this.redraw(index.path);
    return step;
  }

  eachView(path, fn) {
    for (const v of [...this.cardViews, ...this.bars]) if (v.path === path && v.el.isConnected) fn(v);
  }

  withChildren(doc) {
    const lines = doc.replace(/\n+$/, '').split('\n');
    const mine = lines.findIndex((l) => l.trim() === '## My notes');
    if (mine >= 0) lines.splice(mine, 0, '## Children', '', '');
    else lines.push('', '## Children', '');
    return lines.join('\n') + '\n';
  }

  putChildren(doc, text) {
    const lines = doc.split('\n');
    const r = sectionRange(lines, '## Children');
    lines.splice(r.start, r.end - r.start, ...text.split('\n'));
    return lines.join('\n');
  }

  async restoreChildren(index, step) {
    let ok = false;
    await this.app.vault.process(index, (doc) => {
      if (childrenText(doc) !== step.after) return doc;
      ok = true;
      return this.putChildren(doc, step.before || '');
    });
    if (!ok) new Notice('这一页后来又改过了，没法撤销这一步');
    this.redraw(index.path);
    return ok;
  }

  undoChildren(index) {
    const state = this.arranging.get(index.path);
    if (!state) return;
    state.queue = state.queue.then(async () => {
      const step = state.undo.pop();
      if (step && !(await this.restoreChildren(index, step))) state.undo = [];
      this.eachView(index.path, (v) => { const b = v.el.querySelector('.toc-undo'); if (b) b.disabled = !state.undo.length; });
    }).catch((e) => new Notice(`没能撤销：${e.message}`));
  }

  // Outside the arranging view there is no 撤销 on the page, so the notice carries it.
  async changeWithNotice(index, text, message, edit) {
    const step = await this.changeChildren(index, text, edit);
    if (!step || this.arranging.has(index.path)) return;
    const frag = document.createDocumentFragment();
    frag.createSpan({ text: `${message}  ` });
    const undo = frag.createEl('button', { text: '撤销' });
    const notice = new Notice(frag, 8000);
    undo.addEventListener('click', () => { notice.hide(); this.restoreChildren(index, step); });
  }

  // Where an entry can go, its status, and taking it off the page.
  entryItems(menu, index, text, g, i) {
    const c = readChildren(text);
    const line = c.groups[g].items[i][0];
    const title = this.entryTarget(childEntries(`## Children\n${line}`)[0], index.path).title;
    const change = (message, edit) => this.changeWithNotice(index, text, message, edit);
    // The named groups in page order, then out of all of them.
    [...c.groups.keys()].slice(1).concat(0).forEach((k) => {
      const to = c.groups[k];
      if (k === g || (!k && c.groups.length < 2)) return;
      menu.addItem((m) => m.setTitle(k ? `移到「${to.name}」` : '移出分区').setIcon('corner-down-right')
        .onClick(() => change(k ? `「${title}」已移到「${to.name}」` : `「${title}」已移出分区`, (d) => childEdits.moveItem(d, g, i, k))));
    });
    menu.addItem((m) => m.setTitle('移到新分区…').setIcon('plus').onClick(() => new NameModal(this.app, '新分区', `把「${title}」移进去`, (v) => {
      const name = groupName(v);
      if (name) change(`「${title}」已移到「${name}」`, (d) => childEdits.moveItem(d, g, i, childEdits.addGroup(d, name)));
    }).open()));
    menu.addSeparator();
    this.statusItems(menu, takeStatus(line).status, (status) => change(status ? `「${title}」标为${STATUS_TEXT[status]}` : `已去掉「${title}」的标记`, (d) => childEdits.itemStatus(d, g, i, status)));
    menu.addSeparator();
    menu.addItem((m) => m.setTitle('从这一页移除（不删除笔记）').setIcon('x').onClick(() => change(`「${title}」已从这一页移除`, (d) => childEdits.removeItem(d, g, i))));
  }

  statusItems(menu, now, set) {
    for (const [status, label] of Object.entries(STATUS_TEXT)) {
      menu.addItem((m) => m.setTitle(`标为${label}`).setChecked(now === status).onClick(() => set(now === status ? '' : status)));
    }
  }

  // Right-click on an entry of the normal page.
  entryMenu(el, source, text, n) {
    el.addEventListener('contextmenu', (e) => {
      const index = this.app.vault.getAbstractFileByPath(source);
      if (text === null || !(index instanceof TFile)) return;
      // A link to a child page inside the entry is not the entry itself.
      if (e.target.closest('.toc-kids')) return;
      e.preventDefault();
      e.stopPropagation();
      let left = n;
      const groups = readChildren(text).groups;
      const g = groups.findIndex((x) => left < x.items.length || ((left -= x.items.length), false));
      if (g < 0) return;
      const menu = new obsidian.Menu();
      this.entryItems(menu, index, text, g, left);
      menu.addSeparator();
      menu.addItem((m) => m.setTitle('调整分区…').setIcon('grip-vertical').onClick(() => this.startArranging(index)));
      menu.showAtMouseEvent(e);
    });
  }

  arrangeView(box, index, doc) {
    const state = this.arranging.get(index.path);
    let text = childrenText(doc); // the list as this view shows it
    const c = readChildren(text || '');
    const root = box.createDiv({ cls: 'arr', attr: { 'data-path': index.path } });
    root.createDiv({ cls: 'arr-hint', text: '拖动条目或分区来排序，点分区名可以改名。改动会立即保存。' });
    const button = (el, cls, icon, label, fn) => {
      const b = el.createEl('button', { cls: `arr-button ${cls}`, attr: { 'aria-label': label } });
      setIcon(b, icon);
      if (fn) b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); fn(b); });
      return b;
    };
    const menuAt = (b, fill) => {
      const menu = new obsidian.Menu();
      fill(menu);
      const r = b.getBoundingClientRect();
      menu.showAtPosition({ x: r.left, y: r.bottom + 4 }, b.ownerDocument);
    };
    // One change at a time: a name being saved finishes before the drag that followed it.
    const change = (edit, opts) => {
      state.queue = state.queue.then(async () => {
        const step = await this.changeChildren(index, text, edit, opts);
        if (step) text = step.after;
      }).catch((e) => new Notice(`没能保存：${e.message}`));
      return state.queue;
    };
    const drop = () => {
      const order = this.arrangeOrder(root);
      change((d) => childEdits.reorder(d, order));
    };
    const named = c.groups.length > 1;
    c.groups.forEach((g, k) => {
      if (!k && named && !g.items.length) return;
      const sec = root.createEl('section', { cls: `toc-group arr-group${named ? '' : ' is-plain'}`, attr: { 'data-g': k } });
      if (named) {
        const side = sec.createDiv({ cls: 'arr-side' });
        if (!k) side.createDiv({ cls: 'arr-none', text: '未分区' });
        else {
          const grip = button(side, 'arr-grip', 'grip-vertical', `移动分区「${g.name}」：拖动，或用上下方向键`);
          this.arrangeDrag(grip, sec, root, state, drop);
          grip.addEventListener('keydown', (e) => {
            const to = { ArrowUp: k - 1, ArrowDown: k + 1 }[e.key];
            if (to === undefined) return;
            e.preventDefault();
            e.stopPropagation();
            if (to < 1 || to >= c.groups.length) return;
            change((d) => d.groups.splice(to, 0, ...d.groups.splice(k, 1)), { focus: `.arr-group[data-g="${to}"] .arr-side .arr-grip` });
          });
          const input = side.createEl('input', { cls: 'arr-name', type: 'text', value: g.name, attr: { 'aria-label': '分区名', spellcheck: 'false' } });
          let name = g.name;
          const save = () => {
            const v = groupName(input.value);
            input.value = v || name;
            if (!v || v === name) return;
            name = v;
            change((d) => childEdits.rename(d, k, v), { typedIn: root });
          };
          input.addEventListener('blur', save);
          input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.isComposing) return;
            if (e.key === 'Escape') input.value = name;
            if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); input.blur(); }
          });
          button(side, 'arr-more', 'more-horizontal', `分区「${g.name}」的更多操作`, (b) => menuAt(b, (menu) => {
            this.statusItems(menu, g.status, (status) => change((d) => childEdits.groupStatus(d, k, status)));
            menu.addSeparator();
            const up = k > 1 ? `「${readChildren(text).groups[k - 1].name}」` : '「未分区」';
            menu.addItem((m) => m.setTitle(g.items.length ? `删除分区（条目移到${up}）` : '删除分区').setIcon('trash-2').onClick(() => change((d) => childEdits.removeGroup(d, k))));
          }));
          this.statusText(side, g.status);
        }
      }
      const list = sec.createDiv({ cls: 'arr-list', attr: { role: 'list', 'data-empty': '把条目拖到这里' } });
      g.items.forEach((item, i) => {
        const entry = childEntries(`## Children\n${item[0]}`)[0];
        const t = this.entryTarget(entry, index.path);
        const row = list.createDiv({ cls: 'arr-row', attr: { role: 'listitem', 'data-item': `${k},${i}` } });
        const grip = button(row, 'arr-grip', 'grip-vertical', `移动「${t.title}」：拖动，或用上下方向键`);
        row.createSpan({ cls: 'arr-title', text: t.title });
        this.statusText(row, entry.status);
        button(row, 'arr-more', 'more-horizontal', `「${t.title}」的更多操作`, (b) => menuAt(b, (menu) => this.entryItems(menu, index, text, k, i)));
        row.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const menu = new obsidian.Menu();
          this.entryItems(menu, index, text, k, i);
          menu.showAtMouseEvent(e);
        });
        this.arrangeDrag(row, row, root, state, drop);
        grip.addEventListener('keydown', (e) => {
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
          e.preventDefault();
          e.stopPropagation();
          const d = e.key === 'ArrowUp' ? -1 : 1;
          let to = k;
          let at = i + d;
          if (at < 0 || at >= g.items.length) {
            to = k + d;
            if (!c.groups[to] || (!to && !c.groups[0].items.length)) return;
            at = d < 0 ? c.groups[to].items.length : 0;
          }
          change((x) => childEdits.moveItem(x, k, i, to, at), { focus: `.arr-row[data-item="${to},${at}"] .arr-grip` });
        });
      });
    });
    const add = root.createEl('button', { cls: 'arr-add' });
    setIcon(add.createSpan(), 'plus');
    add.createSpan({ text: '新分区' });
    add.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      change((d) => childEdits.addGroup(d, '新分区'), { focus: '.arr-group:last-of-type .arr-name' });
    });
  }

  arrangeOrder(root) {
    return [...root.querySelectorAll('.arr-group')].map((s) => ({
      g: Number(s.dataset.g),
      items: [...s.querySelectorAll('.arr-row')].map((r) => r.dataset.item.split(',').map(Number)),
    }));
  }

  // Press handle and move: el (an entry or a whole group) goes where the pointer is. Esc puts it back.
  arrangeDrag(handle, el, root, state, drop) {
    const group = el.hasClass('arr-group');
    handle.addEventListener('pointerdown', (down) => {
      if (down.button !== 0 || down.target.closest('.arr-more, input')) return;
      // With a finger, only the grip drags; the rest of the row scrolls the page.
      if (down.pointerType === 'touch' && !down.target.closest('.arr-grip')) return;
      const doc = el.ownerDocument;
      const win = doc.defaultView;
      const scroller = root.closest('.cm-scroller, .markdown-preview-view');
      const home = { parent: el.parentElement, next: el.nextSibling };
      const before = JSON.stringify(this.arrangeOrder(root));
      let y = down.clientY;
      let on = false;
      let frame = 0;
      const place = () => {
        const groups = [...root.querySelectorAll('.arr-group')];
        const past = (x) => { const r = x.getBoundingClientRect(); return y > r.top + r.height / 2; };
        if (group) {
          const others = groups.filter((s) => s !== el && s.dataset.g !== '0');
          const next = others.find((s) => !past(s));
          const ref = next || root.querySelector('.arr-add');
          if (el.nextSibling !== ref) root.insertBefore(el, ref);
          return;
        }
        const sec = groups.find((s) => y <= s.getBoundingClientRect().bottom) || groups[groups.length - 1];
        const list = sec.querySelector('.arr-list');
        const next = [...list.children].find((x) => x !== el && !past(x)) || null;
        if (el.parentElement !== list || (el.nextSibling !== next && next !== el)) list.insertBefore(el, next);
      };
      const scroll = () => {
        if (scroller) {
          const r = scroller.getBoundingClientRect();
          const by = y < r.top + 70 ? -10 : y > r.bottom - 70 ? 10 : 0;
          if (by) { scroller.scrollTop += by; place(); }
        }
        frame = win.requestAnimationFrame(scroll);
      };
      const move = (e) => {
        if (e.pointerId !== down.pointerId) return;
        y = e.clientY;
        if (!on) {
          if (Math.hypot(e.clientX - down.clientX, y - down.clientY) < 5) return;
          on = true;
          state.drag = true;
          root.addClass('is-dragging');
          el.addClass('is-dragged');
          frame = win.requestAnimationFrame(scroll);
        }
        e.preventDefault();
        place();
      };
      const end = (keep) => {
        doc.removeEventListener('pointermove', move);
        doc.removeEventListener('pointerup', up);
        doc.removeEventListener('pointercancel', cancel);
        doc.removeEventListener('keydown', key, true);
        win.cancelAnimationFrame(frame);
        if (!on) return;
        state.drag = false;
        root.removeClass('is-dragging');
        el.removeClass('is-dragged');
        if (!keep) home.parent.insertBefore(el, home.next);
        else if (JSON.stringify(this.arrangeOrder(root)) !== before) return drop();
        this.redraw(el.closest('.arr').dataset.path);
      };
      const up = (e) => { if (e.pointerId === down.pointerId) end(true); };
      const cancel = () => end(false);
      const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); end(false); } };
      doc.addEventListener('pointermove', move);
      doc.addEventListener('pointerup', up);
      doc.addEventListener('pointercancel', cancel);
      doc.addEventListener('keydown', key, true);
    });
  }

  // --- Information Hub (style: hub) ---------------------------------------------

  // New or changed notes in a hub page's folder show up by themselves.
  watchHubPages() {
    const soon = () => {
      window.clearTimeout(this.hubTimer);
      this.hubTimer = window.setTimeout(() => { for (const p of this.hubPages) this.refreshCards(p); }, 400);
    };
    const touched = (path) => [...this.hubPages].some((p) => path.startsWith(p.slice(0, p.lastIndexOf('/') + 1)));
    const on = (file, old) => { if (touched(file.path) || (typeof old === 'string' && touched(old))) soon(); };
    this.registerEvent(this.app.metadataCache.on('changed', (f) => on(f)));
    this.registerEvent(this.app.vault.on('delete', (f) => on(f)));
    this.registerEvent(this.app.vault.on('rename', on));
    this.registerInterval(window.setInterval(() => { if (this.hubPages.size) soon(); }, 600000)); // the date, after midnight
    // In Live Preview the note's text is hidden behind the page, so keys must not edit it unseen.
    const guard = (e) => {
      const t = e.target;
      if (!(t instanceof Element) || t.closest('.idx-view') || !t.closest('.idx-hub-page:not(.idx-show-source) .is-live-preview .cm-content')) return;
      if (e.type === 'keydown' && (e.metaKey || e.ctrlKey) && !/^[zyxv]$/i.test(e.key)) return;
      if (e.type === 'keydown' && /^(Escape|F\d+|Shift|Alt|Control|Meta|Tab|PageUp|PageDown)$/.test(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    for (const type of ['keydown', 'beforeinput', 'paste', 'cut', 'drop']) this.registerDomEvent(document, type, guard, true);
  }

  // Everything the page shows, read from the vault.
  async hubData(index, doc) {
    const { metadataCache, vault } = this.app;
    const parent = this.tree && this.tree.get(index.path);
    const sub = !!parent && isHubDoc(await vault.cachedRead(parent));
    const data = { title: this.titleOf(index), sub, today: new Date().toDateString(), issues: [], cover: null, departments: [], sources: [], about: [] };
    const article = (it, from) => {
      const f = it.link && metadataCache.getFirstLinkpathDest(it.link, from.path);
      const fm = this.fmOf(f);
      const people = [fm.channel || fm.author, ...[].concat(fm.speakers || [])].flat().filter(Boolean).map((x) => plainText(String(x)));
      return {
        title: it.alias || (f ? this.titleOf(f) : it.link || it.url), desc: it.desc || plainText(fm.description), path: f ? f.path : it.link, url: it.url,
        meta: [...new Set(people), longDay(dayOf(fm.date))].filter(Boolean).join(', ') || (it.link && !f ? 'Not written yet' : ''),
      };
    };
    const department = async (file, text) => ({
      title: this.titleOf(file), path: file.path, desc: plainText(this.fmOf(file).description),
      groups: departmentGroups(text).map((g) => ({ name: g.name, items: g.items.map((it) => article(it, file)) })),
    });
    if (sub) {
      data.departments.push(await department(index, doc));
      return data;
    }

    const loose = [];
    for (const k of childEntries(doc)) {
      const f = k.link && metadataCache.getFirstLinkpathDest(k.link, index.path);
      if (f && (this.isArea(f) || this.isHub(f))) {
        const d = await department(f, await vault.cachedRead(f));
        data.departments.push({ ...d, title: k.alias || d.title, desc: plainText(k.desc) || d.desc });
      } else loose.push(article({ ...k, desc: plainText(k.desc) }, index));
    }
    if (loose.length) data.departments.push({ title: 'Other articles', path: '', desc: '', groups: [{ name: '', items: loose }] });

    const root = `${index.parent.path}/`;
    const files = vault.getMarkdownFiles().filter((f) => f.path.startsWith(root) && !f.path.slice(root.length).split('/').includes('_agent') && this.fmOf(f).type === 'daily-journal');
    const issues = await Promise.all(files.map(async (f) => {
      const fm = this.fmOf(f);
      const p = parseIssue(await vault.cachedRead(f), f.basename);
      return { ...p, path: f.path, day: dayOf(fm.date, f.basename), minutes: Number(fm.reading_time_min) || 0, sources: Number(fm.sources_count) || 0 };
    }));
    issues.sort((a, b) => b.day.localeCompare(a.day) || b.path.localeCompare(a.path));
    data.cover = issues[0] || null;
    data.issues = issues.map(({ path, day, headline, minutes }) => ({ path, day, headline, minutes }));
    data.sources = sourceGroups(doc);
    data.about = aboutText(doc);
    return data;
  }

  async renderHub(view, index, doc) {
    this.hubPages.add(index.path);
    const run = (view.run = (view.run || 0) + 1);
    const data = await this.hubData(index, doc);
    if (run !== view.run) return; // a newer render has started
    const sig = JSON.stringify([data, this.crumbsOf(index).map((c) => c.path)]);
    if (view.sig !== sig || !view.el.firstChild) {
      const old = view.el.querySelector('.hub-shelf');
      const box = this.hubPage(index, data);
      view.el.empty();
      view.el.appendChild(box);
      const shelf = box.querySelector('.hub-shelf');
      if (old && shelf) shelf.scrollLeft = view.scroll || 0;
      if (shelf) shelf.addEventListener('scroll', () => { view.scroll = shelf.scrollLeft; }, { passive: true });
      view.sig = sig;
    }
    this.markIndexPages();
  }

  // Quiet Outline adds the note's last scroll position to every open, and that can win over the
  // section the link asks for. So scroll to the section once more, unless the reader moved first.
  async openSection(e, target, source) {
    e.preventDefault();
    await this.app.workspace.openLinkText(target.path, source, e.metaKey || e.ctrlKey || e.button === 1);
    const view = this.app.workspace.getActiveViewOfType(obsidian.MarkdownView);
    const file = view && view.file;
    if (!file || file.path !== target.path.split('#')[0]) return;
    const h = headingsOf((await this.app.vault.cachedRead(file)).split('\n')).find((x) => x.text === target.section);
    if (!h) return;
    let moved = false;
    const stop = () => { moved = true; };
    const events = ['wheel', 'keydown', 'mousedown', 'touchstart'];
    for (const t of events) view.containerEl.addEventListener(t, stop, { capture: true, passive: true });
    for (const ms of [0, 150, 500]) {
      window.setTimeout(() => { if (!moved && view.file === file) view.setEphemeralState({ scroll: h.line }); }, ms);
    }
    window.setTimeout(() => { for (const t of events) view.containerEl.removeEventListener(t, stop, { capture: true }); }, 600);
  }

  hubLink(el, cls, text, target, source) {
    const a = el.createEl('a', { cls, text, href: target.url || '#' });
    if (target.url) {
      if (/^https?:/.test(target.url)) a.setAttrs({ target: '_blank', rel: 'noopener' });
      // obsidian://action for this vault runs here instead of going out through the system and back.
      const act = /^obsidian:\/\/([\w-]+)\/?(?:\?(.*))?$/.exec(target.url);
      const params = act && { ...Object.fromEntries(new URLSearchParams(act[2] || '')), action: act[1] };
      if (params && (!params.vault || params.vault === this.app.vault.getName())) {
        a.addEventListener('click', (e) => {
          if (typeof window.OBS_ACT !== 'function') return;
          e.preventDefault();
          window.OBS_ACT(params);
        });
      }
      return a;
    }
    const go = (e) => (target.section ? this.openSection(e, target, source) : this.open(e, target.path, source));
    a.addEventListener('click', go);
    a.addEventListener('auxclick', (e) => { if (e.button === 1) go(e); });
    a.addEventListener('mouseover', (e) => this.app.workspace.trigger('hover-link', { event: e, source: 'preview', hoverParent: this, targetEl: a, linktext: target.path, sourcePath: source }));
    return a;
  }

  // Divs with heading roles: themes restyle h1–h3 and lists too strongly for a page layout.
  hubHeading(el, level, cls, text = '') {
    return el.createDiv({ cls: `hub-h ${cls}`, text, attr: { role: 'heading', 'aria-level': String(level) } });
  }

  hubPage(index, data) {
    const box = createDiv({ cls: `idx-view hub${data.sub ? ' is-department' : ''}` });
    box.addEventListener('mousedown', (e) => e.stopPropagation());
    this.hubNameplate(box, index, data);
    if (!data.sub) {
      this.hubCover(box, index, data.cover);
      if (data.issues.length) this.hubShelf(box, index, data.issues);
    }
    for (const d of data.departments) this.hubDepartment(box, index, d, data.sub);
    if (!data.sub && !data.departments.length) box.createDiv({ cls: 'hub-empty', text: 'No articles yet. 新建子主题 starts a department, and its articles are listed here.' });
    if (data.sources.length) this.hubSources(box, index, data.sources);
    if (data.about.length) {
      const about = box.createDiv({ cls: 'hub-about' });
      data.about.forEach((p, i) => {
        // A short opening question ("What is this?") is the paragraph's title.
        const title = i === 0 && data.about.length > 1 && p.length === 1 && /[?？]$/.test(p[0].text);
        this.hubInline(title ? this.hubHeading(about, 2, 'hub-about-title') : about.createDiv({ cls: 'hub-para' }), p, index);
      });
    }
    return box;
  }

  hubInline(el, pieces, index) {
    pieces.forEach((p, i) => {
      if (i && !/^[,.;:，。；：、)）]/.test(p.text)) el.appendText(' ');
      if (p.url || p.link) this.hubLink(el, 'hub-link', p.text, { url: p.url, path: p.link }, index.path);
      else el.appendText(p.text);
    });
  }

  hubNameplate(box, index, data) {
    const head = box.createEl('header', { cls: 'hub-nameplate' });
    const name = this.hubHeading(head, 1, 'hub-name', data.title);
    // The title's width in ems, so the styles can make any title fill the measure.
    const ctx = createEl('canvas').getContext('2d');
    ctx.font = `900 100px ${HUB_SERIF}`;
    name.style.setProperty('--hub-ems', Math.max(ctx.measureText(data.title).width / 100 - 0.025 * data.title.length, 3).toFixed(2));
    const line = head.createDiv({ cls: 'hub-line' });
    const articles = data.departments.reduce((n, d) => n + d.groups.reduce((k, g) => k + g.items.length, 0), 0);
    const now = new Date();
    const facts = [now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })];
    if (!data.sub) facts.push(plural(data.issues.length, 'issue'));
    facts.push(plural(articles, 'article'));
    this.renderCrumbs(line, index);
    const f = line.createDiv({ cls: 'hub-facts' });
    for (const t of facts) f.createSpan({ text: t });
    const tools = line.createDiv({ cls: 'hub-tools' });
    const act = (text, kind) => {
      const b = tools.createEl('button', { cls: 'hub-tool', text });
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); this.openNewNote(index, kind); });
    };
    act('新建笔记', 'note');
    act('新建子主题', 'area');
    this.res.mount(index, tools, head, { hub: true });
    const pencil = tools.createEl('button', { cls: 'hub-tool is-icon', attr: { 'aria-label': '显示 / 隐藏这一页的原文' } });
    setIcon(pencil, 'pencil');
    pencil.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const page = pencil.closest('.workspace-leaf-content');
      if (page) { page.classList.toggle('idx-show-source'); this.remeasure(page); }
    });
  }

  hubCover(box, index, cover) {
    if (!cover) {
      box.createDiv({ cls: 'hub-empty', text: 'No issues yet. The first daily journal saved in this folder becomes the cover story.' });
      return;
    }
    const el = box.createEl('section', { cls: 'hub-cover' });
    const lead = el.createDiv({ cls: 'hub-lead' });
    phrases(this.hubLink(this.hubHeading(lead, 2, 'hub-headline'), '', '', cover, index.path), cover.headline);
    if (cover.standfirst) lead.createDiv({ cls: 'hub-standfirst', text: cover.standfirst });
    const meta = [longDay(cover.day), cover.minutes && `${cover.minutes} min read`, cover.sources && plural(cover.sources, 'source')].filter(Boolean);
    if (meta.length) lead.createDiv({ cls: 'hub-meta', text: meta.join(', ') });
    if (!cover.contents.length) return;
    const list = el.createDiv({ cls: 'hub-contents', attr: { role: 'list' } });
    for (const c of cover.contents) {
      const li = list.createDiv({ cls: 'hub-item', attr: { role: 'listitem' } });
      const path = c.section ? `${cover.path}#${obsidian.stripHeadingForLink(c.section)}` : cover.path;
      const a = this.hubLink(li, 'hub-entry', '', { path, section: c.section }, index.path);
      a.createSpan({ cls: 'hub-num', text: c.num });
      const t = a.createDiv();
      phrases(t.createDiv({ cls: 'hub-entry-title' }), c.title);
      if (c.line) t.createDiv({ cls: 'hub-entry-line', text: c.line });
    }
  }

  hubShelf(box, index, issues) {
    const el = box.createEl('section', { cls: 'hub-back' });
    this.hubHeading(el, 2, 'hub-section', 'Back issues');
    const shelf = el.createDiv({ cls: 'hub-shelf' });
    const first = issues.filter((i) => i.day).pop();
    const rest = first ? `${plural(issues.length, 'issue')} since ${longDay(first.day)}` : plural(issues.length, 'issue');
    const caption = el.createDiv({ cls: 'hub-caption', text: rest, attr: { 'aria-hidden': 'true' } });
    const show = (i) => {
      caption.toggleClass('is-issue', !!i);
      caption.setText(i ? i.headline : rest);
    };
    const spines = [];
    let month = null;
    let row;
    for (const i of issues) {
      const m = i.day.slice(0, 7);
      if (m !== month) {
        month = m;
        const g = shelf.createDiv({ cls: 'hub-month' });
        row = g.createDiv({ cls: 'hub-books' });
        g.createDiv({ cls: 'hub-month-name', text: m ? `${MONTHS[m.slice(5) - 1]} ${m.slice(0, 4)}` : 'Undated' });
      }
      const tint = spineTint(i);
      const b = row.createEl('button', { cls: `hub-spine is-tint-${tint}`, attr: { 'aria-label': [i.headline, longDay(i.day)].filter(Boolean).join(', '), 'data-tooltip-delay': '100000' } });
      b.tabIndex = spines.length ? -1 : 0;
      // A longer read makes a thicker book.
      b.style.setProperty('--hub-pages', String(Math.min(Math.max(i.minutes || 10, 5), 30)));
      b.createSpan({ cls: 'hub-spine-title', text: spineTitle(i.headline) });
      b.createSpan({ cls: 'hub-spine-day', text: i.day ? `${Number(i.day.slice(8))} ${MONTHS[i.day.slice(5, 7) - 1].slice(0, 3)}` : '' });
      b.addEventListener('click', (e) => this.open(e, i.path, index.path));
      b.addEventListener('auxclick', (e) => { if (e.button === 1) this.open(e, i.path, index.path); });
      b.addEventListener('mouseenter', () => show(i));
      b.addEventListener('focus', () => {
        for (const s of spines) s.tabIndex = s === b ? 0 : -1;
        show(i);
      });
      b.addEventListener('blur', () => show(null));
      spines.push(b);
    }
    shelf.addEventListener('mouseleave', () => {
      const at = spines.indexOf(document.activeElement);
      show(at < 0 ? null : issues[at]);
    });
    // One tab stop; the arrow keys walk along the shelf.
    shelf.addEventListener('keydown', (e) => {
      const at = spines.indexOf(document.activeElement);
      const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: spines.length - 1 }[e.key];
      if (at < 0 || to === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      if (spines[to]) spines[to].focus();
    });
  }

  hubDepartment(box, index, d, sub) {
    const el = box.createEl('section', { cls: 'hub-department' });
    if (!sub) {
      const h = this.hubHeading(el, 2, 'hub-section');
      if (d.path) this.hubLink(h, '', d.title, d, index.path);
      else h.setText(d.title);
      if (d.desc) el.createDiv({ cls: 'hub-department-desc', text: d.desc });
    }
    if (!d.groups.length) {
      el.createDiv({ cls: 'hub-empty', text: 'No articles yet. New ones appear here once this index lists them.' });
      return;
    }
    const named = d.groups.some((g) => g.name);
    for (const g of d.groups) {
      const row = el.createDiv({ cls: `hub-class${named ? '' : ' is-plain'}` });
      if (named) this.hubHeading(row, 3, 'hub-class-name', g.name || 'Not filed yet');
      const list = row.createDiv({ cls: 'hub-articles', attr: { role: 'list' } });
      for (const a of g.items) {
        const li = list.createDiv({ cls: 'hub-item', attr: { role: 'listitem' } });
        this.hubLink(li, 'hub-article', a.title, a, index.path);
        if (a.desc) li.createDiv({ cls: 'hub-article-desc', text: a.desc });
        if (a.meta) li.createDiv({ cls: 'hub-meta', text: a.meta });
      }
    }
  }

  hubSources(box, index, groups) {
    const el = box.createEl('section', { cls: 'hub-sources' });
    this.hubHeading(el, 2, 'hub-section', 'Sources');
    const dir = el.createDiv({ cls: 'hub-directory' });
    for (const g of groups) {
      const col = dir.createDiv({ cls: 'hub-source-group' });
      if (g.name) this.hubHeading(col, 3, 'hub-source-title', g.name);
      for (const s of g.entries) {
        const item = col.createDiv({ cls: 'hub-source' });
        if (s.name) item.createDiv({ cls: 'hub-source-name', text: s.name });
        // Lines that are only links run together on one line.
        let links = null;
        for (const l of s.lines) {
          const only = l.every((p) => p.url || p.link);
          if (!only || !links) {
            const div = item.createDiv({ cls: only ? 'hub-source-links' : 'hub-source-text' });
            this.hubInline(div, l, index);
            links = only ? div : null;
          } else {
            links.appendText(' ');
            this.hubInline(links, l, index);
          }
        }
      }
    }
  }

  async renderHome(box, home, doc) {
    box.addClass('is-home');
    const now = new Date();
    const h = now.getHours();
    const head = box.createEl('header', { cls: 'toc-head' });
    const top = head.createDiv({ cls: 'toc-top' });
    top.createDiv({
      cls: 'toc-date',
      text: `${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, week ${isoWeek(now)}`,
    });
    const tools = this.pageTools(top, home, [
      { icon: 'file-plus', title: '笔记（⌘⇧N）', run: () => this.openNewNote() },
      { icon: 'folder-tree', title: '主题', run: () => this.openNewNote(home, 'topic') },
    ]);
    if (!this.arranging.has(home.path)) tools.prepend(this.tool(tools, '搜索', () => this.app.commands.executeCommandById('switcher:open')));
    this.hubHeading(head, 1, 'toc-name', h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening');
    // The line under the greeting is the year, filled up to today.
    const start = new Date(now.getFullYear(), 0, 1);
    const pct = Math.floor((100 * (now - start)) / (new Date(now.getFullYear() + 1, 0, 1) - start));
    const year = head.createDiv({ cls: 'toc-year', attr: { role: 'img', 'aria-label': `${pct}% of ${now.getFullYear()}` } });
    year.createDiv({ cls: 'toc-year-line' }).createDiv().style.width = `${pct}%`;
    year.createSpan({ text: `${pct}% of ${now.getFullYear()}` });

    const body = box.createDiv({ cls: 'toc-home' });
    const areas = body.createEl('section');
    this.hubHeading(areas, 2, 'toc-group-name', 'Areas');
    if (this.arranging.has(home.path)) this.arrangeView(areas, home, doc);
    else await this.toc(areas, doc, home.path, true);

    const side = body.createEl('section');
    this.hubHeading(side, 2, 'toc-group-name', 'Recent');
    const skip = (f) => f.path === home.path || !f.path.includes('/') || f.path.startsWith('5 系统/') || f.path.includes('/_agent/') || /\.excalidraw$| 批注$/.test(f.basename);
    const recent = this.app.vault.getMarkdownFiles().filter((f) => !skip(f)).sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, 6);
    const list = side.createDiv({ cls: 'toc-recent', attr: { role: 'list' } });
    for (const f of recent) {
      const li = list.createDiv({ attr: { role: 'listitem' } });
      this.hubLink(li, 'toc-recent-name', this.isArea(f) || this.isHub(f) ? this.titleOf(f) : f.basename, { path: f.path }, home.path);
      const crumbs = this.crumbsOf(f).filter((c) => c.path !== 'Home.md');
      li.createDiv({ cls: 'toc-meta', text: `${crumbs.length ? this.titleOf(crumbs[crumbs.length - 1]) : f.parent.name}，${ago(f.stat.mtime)}` });
    }
  }

  // --- Topics ----------------------------------------------------------------

  isHub(file) {
    if (!(file instanceof TFile) || file.extension !== 'md') return false;
    const fm = (this.app.metadataCache.getFileCache(file) || {}).frontmatter;
    return !!fm && (fm.topic === true || fm.topic === 'true');
  }

  hubs() {
    return this.app.vault.getMarkdownFiles().filter((f) => this.isHub(f) && f.parent && !f.parent.isRoot());
  }

  // The topic a file lives in: the hub of the nearest enclosing topic folder.
  topicOf(file) {
    if (!file) return null;
    let best = null;
    for (const h of this.hubs()) {
      const base = h.parent.path + '/';
      if ((file.path.startsWith(base) || file === h) && (!best || base.length > best.parent.path.length + 1)) best = h;
    }
    return best;
  }

  currentHub() {
    return this.topicOf(this.app.workspace.getActiveFile());
  }

  // Full folder paths of a topic's slides/exercises/notes/others; `doc` overrides a stale metadata cache.
  dirsOf(hub, doc) {
    const fm = doc ? frontMatter(doc) : (this.app.metadataCache.getFileCache(hub) || {}).frontmatter || {};
    const out = {};
    for (const k of Object.keys(TOPIC_DIRS)) out[k] = normalizePath(`${hub.parent.path}/${fm[k] || TOPIC_DIRS[k]}`);
    return out;
  }

  async ensureFolder(path) {
    if (!this.app.vault.getAbstractFileByPath(path)) await this.app.vault.createFolder(path);
  }

  uniquePath(dir, name) {
    const dot = name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    let path = normalizePath(`${dir}/${name}`);
    for (let i = 2; this.app.vault.getAbstractFileByPath(path); i++) path = normalizePath(`${dir}/${stem} (${i})${ext}`);
    return path;
  }

  link(file, from) {
    return this.app.metadataCache.fileToLinktext(file, from.path, true);
  }

  // A brand-new empty note in a topic's root (or the vault's new-note folder while a
  // topic note was open) moves to the topic's notes folder.
  onCreate(file) {
    if (!this.ready || !(file instanceof TFile)) return;
    if (this.adding.has(file.path)) return;
    if (file.extension !== 'md') return this.syncSoon(file);
    if (!this.settings.autoArchive) return;
    const opened = this.app.workspace.getActiveFile();
    const from = opened && opened !== file ? opened : this.activeBefore;
    window.setTimeout(async () => {
      if (this.app.vault.getAbstractFileByPath(file.path) !== file || file.stat.size > 0) return;
      let hub = this.topicOf(file);
      if (hub) {
        const d = this.dirsOf(hub);
        if (hub === file || ![hub.parent.path, d.slides, d.exercises, d.others].includes(file.parent.path)) return;
      } else {
        hub = this.topicOf(from && from !== file ? from : null);
        if (!hub || file.parent.path !== this.app.fileManager.getNewFileParent('').path) return;
      }
      const notes = this.dirsOf(hub).notes;
      await this.ensureFolder(notes);
      await this.app.fileManager.renameFile(file, this.uniquePath(notes, file.name));
      new Notice(`新笔记放进了 ${notes}`);
    }, 400);
  }

  // A material file appearing in a topic folder (from Finder, say) updates its index.
  syncSoon(file) {
    const hub = this.topicOf(file);
    if (!hub || !this.extensions().includes(file.extension.toLowerCase())) return;
    if (file.path.startsWith(this.dirsOf(hub).notes + '/')) return;
    window.clearTimeout(this.syncTimers.get(hub.path));
    this.syncTimers.set(hub.path, window.setTimeout(() => this.sync(hub), 2500));
  }

  // --- New note / folder

  // Every index a note or subtopic can go under: topics and area indexes, Home aside.
  indexes() {
    return this.app.vault.getMarkdownFiles().filter((f) => f.path !== 'Home.md' && (this.isHub(f) || this.isArea(f)) && f.parent && !f.parent.isRoot());
  }

  // The index the user is "in": the open index itself, the topic around the open note, or its parent in the tree.
  currentIndex() {
    for (const f of [this.app.workspace.getActiveFile(), this.activeBefore]) {
      if (!f) continue;
      if (f.path !== 'Home.md' && (this.isHub(f) || this.isArea(f))) return f;
      const t = this.topicOf(f);
      if (t) return t;
      const p = this.tree && this.tree.get(f.path);
      if (p && p.path !== 'Home.md') return p;
    }
    return null;
  }

  notesDirOf(index) {
    if (this.isHub(index)) return this.dirsOf(index).notes;
    return normalizePath(`${index.parent.path}/${this.fmOf(index).notes || 'notes'}`);
  }

  openNewNote(index, kind = 'note') {
    const all = this.indexes();
    if (!all.length) return new Notice('还没有索引');
    new NewNoteModal(this, all, index || this.currentIndex(), kind).open();
  }

  async openFresh(file) {
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.openFile(file);
    const editor = leaf.view && leaf.view.editor;
    if (editor) editor.setCursor({ line: editor.lineCount(), ch: 0 });
  }

  // A note in the index's notes/ folder, listed in the index (Notes section of a topic, Children of an area).
  async createTopicNote(hub, name) {
    const clean = name.replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const notes = this.notesDirOf(hub);
    await this.ensureFolder(notes);
    const path = this.uniquePath(notes, `${clean}.md`);
    this.adding.add(path);
    const file = await this.app.vault.create(path, `[[Home]]\n[[${this.app.metadataCache.fileToLinktext(hub, path, true)}]]\n\n# ${clean}\n\n`);
    this.adding.delete(path);
    const link = this.link(file, hub);
    await this.app.vault.process(hub, (doc) => (this.isHub(hub) ? planTopic(doc, [{ kind: 'note', link }]) : addChild(doc, link)));
    await this.openFresh(file);
  }

  // A child index in its own folder next to the parent's: a topic (slides/exercises/notes/others) or an area (children only).
  async createSubtopic(parent, name, kind = 'topic') {
    const clean = name.replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const vault = this.app.vault;
    // Under Home it's a new top-level area, numbered after the existing ones ("6 Name").
    let base = clean;
    if (parent.path === 'Home.md') {
      const nums = vault.getRoot().children.map((c) => /^(\d+)\s/.exec(c.name)).filter(Boolean).map((m) => Number(m[1]));
      base = `${nums.length ? Math.max(...nums) + 1 : 1} ${clean}`;
    }
    let folder = normalizePath(`${parent.parent.path}/${base}`);
    for (let i = 2; vault.getAbstractFileByPath(folder); i++) folder = normalizePath(`${parent.parent.path}/${base} (${i})`);
    await vault.createFolder(folder);
    const path = `${folder}/${clean} Index.md`;
    const nav = parent.path === 'Home.md' ? '[[Home]]' : `[[Home]]\n[[${this.app.metadataCache.fileToLinktext(parent, path, true)}]]`;
    this.adding.add(path);
    let text = kind === 'topic' ? topicTemplate({ title: clean, nav }) : areaTemplate({ title: clean, nav });
    // A department of the Information Hub gets the hub's layout.
    if (kind !== 'topic' && isHubDoc(await vault.cachedRead(parent))) text = text.replace('```' + INDEX_BLOCK + '\n', '```' + INDEX_BLOCK + '\nstyle: hub\n');
    const file = await vault.create(path, text);
    this.adding.delete(path);
    if (kind === 'topic') for (const d of Object.values(TOPIC_DIRS)) await this.ensureFolder(`${folder}/${d}`);
    await vault.process(parent, (doc) => addChild(doc, this.link(file, parent)));
    new Notice(`建好了 ${clean}，挂在 ${this.titleOf(parent)} 下面`);
    await this.openFresh(file);
  }

  async createTopicFolder(hub, name) {
    const clean = name.replace(/[\\:*?"<>|#^[\]]/g, ' ').trim().replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    const path = normalizePath(`${hub.parent.path}/${clean}`);
    if (this.app.vault.getAbstractFileByPath(path)) return new Notice(`${clean} 已经存在`);
    await this.app.vault.createFolder(path);
    new Notice(`建好了文件夹 ${path}`);
  }

  // --- Adding files

  pickFiles(hub) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.addEventListener('change', () => {
      const files = [...input.files];
      if (files.length) this.addFiles(hub, files.map((f) => ({ name: f.name, read: () => f.arrayBuffer() })));
    });
    input.click();
  }

  // Text of a PDF's first pages, for identification.
  async pdfStart(data, pages = 2, chars = 1500) {
    try {
      const pdfjs = await loadPdfJs();
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(data.slice(0)) }).promise;
      let text = '';
      for (let i = 1; i <= Math.min(pages, pdf.numPages); i++) {
        const c = await (await pdf.getPage(i)).getTextContent();
        text += c.items.map((it) => it.str + (it.hasEOL ? '\n' : ' ')).join('') + '\n';
      }
      pdf.destroy();
      return text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim().slice(0, chars);
    } catch (e) {
      return '';
    }
  }

  // Kind, number and title of each file: from its name, then (if allowed) from Claude reading its first pages.
  async identify(hub, items, useClaude) {
    const out = items.map((it) => {
      const base = it.name.replace(/\.[^.]+$/, '');
      const kind = it.kind || guessKind(it.name);
      const num = numberIn(base);
      const lec = lectureOf(base);
      const title = kind === 'lecture' ? (lec ? lec.title : base) : (kind === 'exercise' || kind === 'solution') && num != null ? `Sheet ${num}` : base;
      return { kind, num: kind === 'other' || kind === 'note' ? null : num, title, desc: '' };
    });
    const ask = items.map((it, i) => ({ it, i })).filter(({ it }) => !/\.md$/i.test(it.name));
    if (!useClaude || !ask.length || !this.app.plugins.plugins['ai-hub']) return { idents: out, usage: null };
    const doc = await this.app.vault.read(hub);
    const t = lectureTable(doc.split('\n'));
    const lectures = t ? t.rows.filter((r) => numOf(r.cells[0]) !== null).map((r) => `${r.cells[0]} ${r.cells[1]}`) : [];
    const course = frontMatter(doc).title || courseOf(doc) || hub.parent.name;
    try {
      const { text, usage } = await this.runClaude(identifyPrompt({ course, lectures, files: ask.map(({ it }) => ({ name: it.name, text: it.text })) }), IDENTIFY_SYSTEM_PROMPT, this.settings.identifyModel);
      const arr = parseIdentify(text);
      ask.forEach(({ it, i }, j) => {
        const a = arr.find((x) => x && x.file === it.name) || arr[j];
        if (!a || !['lecture', 'exercise', 'solution', 'other'].includes(a.kind)) return;
        // A file already filed in slides/ or exercises/ keeps its folder's kind.
        const kind = it.kind && it.kind !== 'other' ? (it.kind === 'lecture' ? 'lecture' : a.kind === 'solution' ? 'solution' : it.kind) : a.kind;
        const num = Number.isFinite(Number(a.num)) && a.num !== null ? Number(a.num) : out[i].num;
        out[i] = { kind, num: kind === 'other' ? null : num, title: String(a.title || out[i].title).trim(), desc: kind === 'other' ? String(a.desc || '').trim() : '' };
      });
      return { idents: out, usage };
    } catch (e) {
      new Notice(`Claude 没能识别，按文件名归类：${e.message}`, 8000);
      return { idents: out, usage: null };
    }
  }

  // Files from outside the vault ({ name, read }) or vault files ({ name, file }) into the topic.
  async addFiles(hub, sources) {
    if (this.busy.has(hub.path)) return new Notice(this.busy.get(hub.path));
    this.setBusy(hub.path, `正在识别 ${sources.length} 个文件…`);
    let entries = [];
    let usage = null;
    try {
      const items = [];
      for (const s of sources) {
        const data = s.file ? await this.app.vault.readBinary(s.file) : await s.read();
        items.push({ ...s, data, text: /\.pdf$/i.test(s.name) ? await this.pdfStart(data) : '' });
      }
      const res = await this.identify(hub, items, this.settings.identify);
      usage = res.usage;
      const dirs = this.dirsOf(hub);
      for (const [i, it] of items.entries()) {
        const id = res.idents[i];
        const dir = dirs[KIND_DIR[id.kind]];
        await this.ensureFolder(dir);
        let file;
        if (it.file) {
          if (it.file.parent.path === dir) file = it.file;
          else {
            await this.app.fileManager.renameFile(it.file, this.uniquePath(dir, it.name));
            file = it.file;
          }
        } else {
          const path = this.uniquePath(dir, it.name);
          this.adding.add(path);
          file = /\.md$/i.test(it.name) ? await this.app.vault.create(path, new TextDecoder().decode(it.data)) : await this.app.vault.createBinary(path, it.data);
          this.adding.delete(path);
        }
        entries.push({ ...id, file, link: this.link(file, hub) });
      }
      const doc = await this.app.vault.read(hub);
      entries = entries.filter((e) => !linksIn(doc).some((lp) => this.app.metadataCache.getFirstLinkpathDest(lp, hub.path) === e.file));
      await this.app.vault.process(hub, (d) => planTopic(d, entries));
    } catch (e) {
      new Notice(`添加文件出错：${e.message}`, 10000);
    }
    this.setBusy(hub.path, null);
    this.report(entries, usage);
    await this.offerNotes(hub, entries);
  }

  report(entries, usage) {
    if (!entries.length) return;
    const names = { lecture: '课件', exercise: '练习', solution: '答案', other: '其他', note: '笔记' };
    const parts = entries.map((e) => `${e.file.name} → ${names[e.kind]}${e.num != null ? ` ${pad(e.num)}` : ''}`);
    const cost = usage ? `（识别用了 ${kTokens((usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.output_tokens || 0))} tokens）` : '';
    new Notice(`加进索引${cost}：\n${parts.join('\n')}`, 10000);
  }

  // New lecture slides: ask before writing notes for them (the modal shows the token estimate).
  async offerNotes(hub, entries) {
    if (!this.settings.offerNotes) return;
    const nums = new Set(entries.filter((e) => e.kind === 'lecture' && e.num != null && e.file.extension.toLowerCase() === 'pdf').map((e) => Number(e.num)));
    if (!nums.size || this.busy.has(hub.path)) return;
    const need = (await this.lecturesNeedingNotes(hub)).filter((l) => nums.has(Number(l.num)));
    if (need.length) new GenerateModal(this, hub, need).open();
  }

  // Files in the topic that its hub doesn't link yet, with the kind their folder implies.
  unlisted(hub, doc) {
    const dirs = this.dirsOf(hub, doc);
    const base = hub.parent.path + '/';
    const exts = this.extensions();
    const linked = new Set();
    for (const lp of linksIn(doc)) {
      const f = this.app.metadataCache.getFirstLinkpathDest(lp, hub.path);
      if (f) linked.add(f.path);
    }
    const suffix = ((this.app.plugins.plugins['margin-notes'] || {}).settings || {}).suffix || ' 批注';
    const out = [];
    for (const f of this.app.vault.getFiles()) {
      if (f === hub || !f.path.startsWith(base) || linked.has(f.path) || this.topicOf(f) !== hub) continue;
      const ext = f.extension.toLowerCase();
      const dir = f.parent.path;
      const under = (d) => dir === d || dir.startsWith(d + '/');
      if (ext === 'md') {
        if (f.basename.endsWith(suffix) || f.basename.endsWith(TEXT_SUFFIX) || /\.excalidraw$/.test(f.basename) || this.topicOf(f) !== hub) continue;
        out.push({ name: f.name, file: f, kind: 'note' });
      } else if (exts.includes(ext) && !under(dirs.notes)) {
        // Files in the topic root get filed (kind null); in a folder of your own they stay put.
        const kind = under(dirs.slides) ? 'lecture' : under(dirs.exercises) ? (guessKind(f.name) === 'solution' ? 'solution' : 'exercise')
          : under(dirs.others) ? 'other' : dir === hub.parent.path ? null : guessKind(f.name);
        out.push({ name: f.name, file: f, kind });
      }
    }
    return out;
  }

  // 「更新索引」: links what's in the topic's folders but not in the hub yet.
  async sync(hub, opts = {}) {
    if (this.busy.has(hub.path)) return;
    const doc = await this.app.vault.read(hub);
    const found = this.unlisted(hub, doc);
    if (!found.length) {
      if (!opts.quiet) new Notice('索引已经是最新的');
      return this.refresh(hub.path);
    }
    // Files sitting in the topic root get filed like added ones; the rest stay where they are.
    const loose = found.filter((f) => !f.kind);
    const placed = found.filter((f) => f.kind);
    this.setBusy(hub.path, `正在整理 ${found.length} 个文件…`);
    let usage = null;
    let entries = [];
    try {
      const items = [];
      for (const f of placed) items.push({ ...f, text: f.kind !== 'note' && f.file.extension.toLowerCase() === 'pdf' && opts.identify !== false ? await this.pdfStart(await this.app.vault.readBinary(f.file)) : '' });
      const res = await this.identify(hub, items, opts.identify !== false && this.settings.identify);
      usage = res.usage;
      entries = items.map((it, i) => ({ ...res.idents[i], file: it.file, link: this.link(it.file, hub) }));
      if (entries.length) await this.app.vault.process(hub, (d) => planTopic(d, entries));
    } catch (e) {
      new Notice(`更新索引出错：${e.message}`, 10000);
    }
    this.setBusy(hub.path, null);
    this.report(entries, usage);
    if (loose.length) await this.addFiles(hub, loose.map((f) => ({ name: f.name, file: f.file })));
    else await this.offerNotes(hub, entries);
  }

  // --- Converting an old index

  // Top-level entries of a folder, for planConvert.
  folderEntries(folder) {
    return folder.children.map((c) => ({ name: c.name, folder: c instanceof TFolder, children: c instanceof TFolder ? c.children.map((x) => x.name) : [] }));
  }

  async convert(index, { title, name, moves }) {
    const vault = this.app.vault;
    const base = index.parent.path;
    const old = await vault.read(index);
    for (const k of Object.keys(TOPIC_DIRS)) await this.ensureFolder(`${base}/${TOPIC_DIRS[k]}`);
    const emptied = new Set();
    for (const mv of moves) {
      const f = vault.getAbstractFileByPath(`${base}/${mv.from}`);
      if (!f) continue;
      const to = normalizePath(`${base}/${mv.to}`);
      await this.ensureFolder(to.slice(0, to.lastIndexOf('/')));
      if (vault.getAbstractFileByPath(to)) {
        new Notice(`${to} 已经存在，没有移动 ${mv.from}`);
        continue;
      }
      if (mv.from.includes('/')) emptied.add(`${base}/${mv.from.split('/')[0]}`);
      await this.app.fileManager.renameFile(f, to);
    }
    for (const p of emptied) {
      const f = vault.getAbstractFileByPath(p);
      if (f instanceof TFolder && !f.children.length) await vault.delete(f);
    }

    // Front matter: the old keys stay, the topic keys go first.
    const oldFm = (/^---\n([\s\S]*?)\n---/.exec(old) || [, ''])[1]
      .split('\n').filter((l) => l.trim() && !/^(topic|title|slides|exercises|notes|others):/.test(l)).join('\n');
    const navLinks = [];
    for (const l of old.replace(/^---\n[\s\S]*?\n---\n?/, '').split('\n')) {
      if (!l.trim() || /^---+$/.test(l.trim())) continue;
      if (!/^(?:\[\[[^\]]+\]\]\s*[·,]?\s*)+$/.test(l.trim())) break;
      navLinks.push(...l.trim().split(/\s*[·,]\s*|\s+(?=\[\[)/).filter(Boolean));
    }
    if (!navLinks.includes('[[Home]]')) navLinks.unshift('[[Home]]');
    let doc = topicTemplate({ title, nav: navLinks.join(' · '), extra: oldFm });

    // The old lecture table's rows carry over as they are.
    const t = findTable(old.split('\n'));
    if (t && t.rows.length) {
      const lines = doc.split('\n');
      const nt = lectureTable(lines);
      lines.splice(nt.head + 2, 0, ...t.rows.map((r) => joinRow(r.cells)));
      doc = lines.join('\n');
    }
    // Your own headings move down a level so they stay inside "My notes".
    const own = ownContent(old).replace(/^(#{2,5})\s/gm, '#$1 ');
    if (own) doc = doc.replace(/\n## My notes\n/, `\n## My notes\n\n${own}\n`);
    this.adding.add(index.path);
    await vault.modify(index, doc);
    this.adding.delete(index.path);
    if (name && name !== index.basename) {
      const to = normalizePath(`${base}/${name}.md`);
      if (!vault.getAbstractFileByPath(to)) await this.app.fileManager.renameFile(index, to);
    }
    // Wait for the cache to see `topic: true`, then index what's in the folders (by name only: no tokens).
    for (let i = 0; i < 20 && !this.isHub(index); i++) await new Promise((res) => window.setTimeout(res, 100));
    await this.syncNoClaude(index);
    new Notice(`${index.basename} 已经是主题格式了`);
    return index;
  }

  async syncNoClaude(hub) {
    const doc = await this.app.vault.read(hub);
    const found = this.unlisted(hub, doc);
    const res = await this.identify(hub, found.map((f) => ({ ...f, kind: f.kind || guessKind(f.name) })), false);
    const entries = found.map((f, i) => ({ ...res.idents[i], file: f.file, link: this.link(f.file, hub) }));
    if (entries.length) await this.app.vault.process(hub, (d) => planTopic(d, entries));
    this.refresh(hub.path);
    return entries;
  }

  // --- Topic button bar

  async renderTopicBar(bar, hub) {
    const doc = await this.app.vault.read(hub);
    const lines = doc.split('\n');
    const lt = lectureTable(lines);
    const er = sectionRange(lines, '## Exercises');
    const et = er && findTable(lines, er.start, er.end);
    const lectures = lt ? lt.rows.filter((r) => numOf(r.cells[0]) !== null).length : 0;
    const sheets = et ? et.rows.length : 0;
    const fresh = this.unlisted(hub, doc);
    const need = await this.lecturesNeedingNotes(hub);
    const busy = this.busy.get(hub.path);

    const el = bar.el;
    if (this.keepArranging(bar, doc)) return;
    el.addClass('topic-bar');
    if (!bar.wired) {
      bar.wired = true;
      el.addEventListener('mousedown', (e) => e.stopPropagation());
      el.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.addClass('is-drop');
      });
      el.addEventListener('dragleave', () => el.removeClass('is-drop'));
      el.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        el.removeClass('is-drop');
        const files = [...(e.dataTransfer ? e.dataTransfer.files : [])];
        if (files.length) return this.addFiles(hub, files.map((f) => ({ name: f.name, read: () => f.arrayBuffer() })));
        // Dragged from Obsidian's file explorer: move those vault files into the topic.
        const d = this.app.dragManager && this.app.dragManager.draggable;
        const vaultFiles = d ? (d.type === 'file' ? [d.file] : d.type === 'files' ? d.files : []).filter((f) => f instanceof TFile) : [];
        if (vaultFiles.length) this.addFiles(hub, vaultFiles.map((f) => ({ name: f.name, file: f })));
      });
    }
    const box = createDiv({ cls: 'idx-view toc is-topic' });
    const head = this.pageHead(box, hub, [
      ...this.newItems(hub),
      { icon: 'folder-plus', title: '文件夹', run: () => new NameModal(this.app, '新建文件夹', `在 ${hub.parent.path} 里`, (v) => this.createTopicFolder(hub, v)).open() },
      null,
      { icon: 'upload', title: '添加文件…（也可以直接拖到标题上）', disabled: busy, run: () => this.pickFiles(hub) },
      { icon: 'refresh-cw', title: '更新索引', disabled: busy, run: () => this.sync(hub) },
    ], childEntries(doc).length > 0);
    // What there is, and an action only next to the fact that calls for it.
    const line = head.createDiv({ cls: 'toc-facts', attr: { 'aria-live': 'polite' } });
    if (!this.arranging.has(hub.path)) this.res.mount(hub, head.querySelector('.toc-tools'), head);
    if (busy) line.createSpan({ cls: 'toc-busy', text: busy });
    else {
      const parts = [lectures && `${lectures} 讲`, sheets && `${sheets} 份练习`].filter(Boolean);
      if (parts.length) line.createSpan({ text: parts.join('，') });
      const todo = (fact, action, run) => {
        const t = line.createSpan({ text: `${fact} ` });
        this.tool(t, action, run).addClass('is-call');
      };
      if (fresh.length) todo(`${fresh.length} 个新文件还没进索引`, '更新索引', () => this.sync(hub));
      if (need.length) todo(`${need.length} 讲没有笔记`, '生成笔记', () => this.openGenerate(hub));
    }
    el.toggleClass('is-busy', !!busy);
    if (this.arranging.has(hub.path)) this.arrangeView(box, hub, doc);
    else await this.toc(box, doc, hub.path);
    el.empty();
    el.appendChild(box);
    this.arrangeFocus(hub.path, box);
    this.markIndexPages();
  }

  // --- Claude --------------------------------------------------------------

  // --- Note sources ---------------------------------------------------------------

  // --- PDF text versions ----------------------------------------------------

  textVersionOf(pdf) {
    const f = pdf instanceof TFile ? this.app.vault.getAbstractFileByPath(textVersionPath(pdf.path)) : null;
    return f instanceof TFile ? f : null;
  }

  // Every page of a PDF: { n, text, figure } (figure: it paints an image or a lot of vector paths).
  async pdfPages(pdf) {
    const pdfjs = await loadPdfJs();
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await this.app.vault.readBinary(pdf)) }).promise;
    const OPS = pdfjs.OPS;
    const imageOps = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat].filter((x) => x !== undefined));
    const out = [];
    try {
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        const text = pageText((await page.getTextContent()).items);
        const ops = await page.getOperatorList();
        let images = 0, paths = 0;
        for (const fn of ops.fnArray) { if (imageOps.has(fn)) images++; else if (fn === OPS.constructPath) paths++; }
        out.push({ n, text, figure: images > 0 || paths > 80 });
      }
    } finally { doc.destroy(); }
    return out;
  }

  openPdfText(pdf) {
    if (!(pdf instanceof TFile) || pdf.extension.toLowerCase() !== 'pdf') return new Notice('先打开或选中一个 PDF');
    new PdfTextModal(this, pdf).open();
  }

  // Write "<pdf> 文字版.md": local text for every page, tidied by Claude in chunks when `model` is set.
  async makePdfText(pdf, pages, model) {
    const path = textVersionPath(pdf.path);
    if (this.pdfTextBusy && this.pdfTextBusy.has(path)) return new Notice('这个 PDF 的文字版正在生成…');
    (this.pdfTextBusy = this.pdfTextBusy || new Set()).add(path);
    const notice = new Notice(model ? 'Claude 正在整理文字版…' : '正在生成文字版…', 0);
    try {
      const link = this.app.metadataCache.fileToLinktext(pdf, path, false);
      const local = pages.map((p) => ({ n: p.n, text: localPageSection(link, p) }));
      let sections = local.map((x) => x.text);
      let usageIn = 0, usageOut = 0, failed = 0;
      if (model) {
        const chunks = pageChunks(local, 9000);
        sections = [];
        for (const [i, chunk] of chunks.entries()) {
          notice.setMessage(`Claude 正在整理文字版（${i + 1}/${chunks.length}）…`);
          try {
            const { text, usage } = await this.runClaude(`PDF: ${pdf.name}\n\n${chunk.map((x) => x.text).join('\n\n')}`, PDF_TEXT_SYSTEM_PROMPT, model);
            usageIn += (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
            usageOut += usage.output_tokens || 0;
            const got = textVersionPages(text.replace(/^```(?:markdown|md)?\n|\n```\s*$/g, ''));
            // A page Claude dropped keeps its local text.
            for (const x of chunk) {
              const t = got.get(x.n);
              if (!t) { failed++; sections.push(x.text); continue; }
              const head = new RegExp(`^## p\\.${x.n}\\b.*$`, 'm').exec(text)[0];
              sections.push(`${head}\n${t}`);
            }
          } catch (e) {
            console.error(e);
            failed += chunk.length;
            sections.push(...chunk.map((x) => x.text));
          }
        }
      }
      const hub = this.topicOf(pdf);
      const parent = hub || (this.tree && this.tree.get(pdf.path));
      const nav = ['[[Home]]', parent && parent.path !== 'Home.md' ? `[[${this.app.metadataCache.fileToLinktext(parent, path, true)}]]` : ''].filter(Boolean).join('\n');
      const fm = ['---', `pdf-text: "[[${link}]]"`, `tidied-by: ${model || 'local'}`, `pages: ${pages.length}`, '---'].join('\n');
      const content = `${fm}\n${nav}\n\n${sections.join('\n\n')}\n`;
      const old = this.app.vault.getAbstractFileByPath(path);
      if (old instanceof TFile) await this.app.fileManager.trashFile(old);
      const file = await this.app.vault.create(path, content);
      notice.hide();
      const cost = model ? `（输入 ${kTokens(usageIn)}、输出 ${kTokens(usageOut)} token）` : '（本地提取，没有用 token）';
      new Notice(`文字版写好了：${file.basename}${cost}${failed ? `；${failed} 页没整理成功，保留了原始文字` : ''}`, 8000);
      await this.app.workspace.getLeaf('tab').openFile(file);
    } catch (e) {
      console.error(e);
      notice.hide();
      new Notice('生成文字版失败：' + e.message, 10000);
    } finally {
      this.pdfTextBusy.delete(path);
    }
  }

  sourcesOf(file) {
    return file instanceof TFile && file.extension === 'md' ? sourceList(this.fmOf(file).source).map(parseSource) : [];
  }

  async setSource(file, values, { replace = false } = {}) {
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      const list = replace ? [] : sourceList(fm.source);
      for (const v of values) if (!list.includes(v)) list.push(v);
      if (!list.length) delete fm.source;
      else fm.source = list.length === 1 ? list[0] : list;
    });
  }

  // Text of each source: { label, link (PDFs), text, pages }.
  async readSources(file) {
    const out = [];
    for (const s of this.sourcesOf(file)) {
      if (s.kind === 'url') {
        const res = await obsidian.requestUrl({ url: s.url, throw: false });
        if (res.status >= 400) throw new Error(`${s.url} 打不开（${res.status}）`);
        const type = String((res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '');
        const text = /html/i.test(type) || /^\s*</.test(res.text) ? htmlToText(res.text) : res.text;
        out.push({ label: s.url, text: text.slice(0, this.settings.maxChars) });
        continue;
      }
      const f = this.app.metadataCache.getFirstLinkpathDest(s.link, file.path);
      if (!f) throw new Error(`找不到 ${s.link}`);
      const ext = f.extension.toLowerCase();
      if (ext === 'pdf') {
        const link = this.app.metadataCache.fileToLinktext(f, file.path, false);
        const l = { pdfs: [f], links: [link], spans: [s.span] };
        const text = await this.slideText(l);
        out.push({ label: f.name + (s.span ? `, pages ${s.span[0]}–${s.span[1] || 'end'}` : ''), link, text, pages: l.pages });
      } else if (['md', 'txt', 'tex', 'py', 'csv', 'json'].includes(ext)) {
        const t = await this.app.vault.read(f);
        out.push({ label: f.name, text: (ext === 'md' ? splitNote(t).body : t).slice(0, this.settings.maxChars) });
      } else {
        throw new Error(`${f.name}：关联资源只支持 PDF、Markdown/文本文件和网页链接`);
      }
    }
    return out;
  }

  openUpdate(file) {
    if (!(file instanceof TFile)) return;
    if (!this.sourcesOf(file).length) return this.attachSource(file, true);
    new UpdateModal(this, file).open();
  }

  attachSource(file, thenUpdate = false) {
    new SourceModal(this, file, async (value) => {
      await this.setSource(file, [value]);
      new Notice(`已关联：${value}`);
      if (thenUpdate) window.setTimeout(() => this.openUpdate(file), 300);
    }).open();
  }

  async runUpdate(file, sources, model) {
    if (this.updating.has(file.path)) return new Notice('这篇笔记正在更新…');
    this.updating.add(file.path);
    this.syncSourceActions();
    const notice = new Notice(`Claude 正在按关联资源更新「${file.basename}」，通常 1–3 分钟…`, 0);
    try {
      const doc = await this.app.vault.read(file);
      const parts = splitNote(doc);
      const fm = this.fmOf(file);
      const hub = this.topicOf(file);
      const course = fm.course || (hub ? this.titleOf(hub) : '');
      const { text, usage } = await this.runClaude(
        updatePrompt({ title: file.basename, course, body: isEmptyBody(doc) ? '' : parts.body, sources }),
        UPDATE_SYSTEM_PROMPT, model);
      const body = cleanBody(text);
      if (body.length < 40) throw new Error('Claude 返回的内容太短，没有写入');
      if ((await this.app.vault.read(file)) !== doc) throw new Error('更新期间笔记被改过，为了不覆盖你的修改，这次没有写入');
      const next = parts.head + (parts.nav ? parts.nav + '\n\n' : '') + body + '\n';
      await this.app.vault.modify(file, next);
      { const cr = this.app.plugins.plugins['code-runner']; if (cr && cr.runPlots) cr.runPlots(file).catch((e) => console.warn('plots', e)); }
      this.lastUpdate = { path: file.path, before: doc, after: next };
      this.settings.sourceHash = Object.assign({}, this.settings.sourceHash, { [file.path]: hashOf(sources.map((s) => s.text).join('\n')) });
      await this.saveSettings();
      const input = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
      const frag = document.createDocumentFragment();
      frag.createSpan({ text: `「${file.basename}」更新好了（输入 ${kTokens(input)}，输出 ${kTokens(usage.output_tokens || 0)} tokens） ` });
      const undo = frag.createEl('button', { text: '撤销' });
      undo.onclick = () => this.undoUpdate();
      new Notice(frag, 15000);
    } catch (e) {
      new Notice(`更新没成功：${e.message}`, 12000);
    } finally {
      notice.hide();
      this.updating.delete(file.path);
      this.syncSourceActions();
    }
  }

  async undoUpdate() {
    const u = this.lastUpdate;
    const file = u && this.app.vault.getAbstractFileByPath(u.path);
    if (!(file instanceof TFile)) return new Notice('没有可以撤销的更新');
    if ((await this.app.vault.read(file)) !== u.after) return new Notice('更新之后笔记又改过了；旧版本可以在「文件恢复」里找回');
    await this.app.vault.modify(file, u.before);
    this.lastUpdate = null;
    new Notice(`已恢复「${file.basename}」更新前的内容`);
  }

  // The 「更新笔记」 button in the header of every note that names a source.
  syncSourceActions() {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!view.file) continue;
      const has = this.sourcesOf(view.file).length > 0;
      // Index pages and Home don't need the 关联资源 button.
      const fm = this.fmOf(view.file);
      const want = fm['pdf-text'] ? 'skip' : has ? 'has' : (fm.index === true || fm.topic === true || view.file.path === 'Home.md') ? 'skip' : 'none';
      if (view.ciSourceAction && view.ciSourceKind !== want) {
        view.ciSourceAction.remove();
        view.ciSourceAction = null;
      }
      if (!view.ciSourceAction && want !== 'skip') {
        view.ciSourceKind = want;
        view.ciSourceAction = has
          ? view.addAction('book-up', '更新笔记：按关联资源更新', () => this.openUpdate(view.file))
          : view.addAction('book-plus', '关联资源（PDF / 笔记 / 网页），之后可以按它更新笔记', () => this.openUpdate(view.file));
        if (!has) view.ciSourceAction.addClass('ci-no-source');
      }
      if (view.ciSourceAction) view.ciSourceAction.toggleClass('ci-busy', !!(view.file && this.updating.has(view.file.path)));
    }
  }

  // Note → source values from the Lectures and Exercises tables of an index.
  async tableSources(index) {
    const lines = (await this.app.vault.read(index)).split('\n');
    const tables = [];
    const lec = lectureTable(lines);
    if (lec) tables.push(lec);
    const ex = sectionRange(lines, '## Exercises');
    const ext = ex && findTable(lines, ex.start, ex.end);
    if (ext) tables.push(ext);
    const dest = (lp) => this.app.metadataCache.getFirstLinkpathDest(lp, index.path);
    const out = [];
    for (const t of tables) {
      const starts = {};
      for (const r of t.rows) for (const [lp, [a]] of Object.entries(pageRanges(r.cells[2] || ''))) (starts[lp] = starts[lp] || []).push(a);
      for (const r of t.rows) {
        const notes = [...new Set(linksIn(r.cells[3] || '').map(dest).filter((f) => f && f.extension === 'md'))];
        const ranges = pageRanges(r.cells[2] || '');
        for (const note of notes) {
          // A row can list several notes for one chapter; a note's own
          // `slides: 53–72` (or `pages:`) narrows its part of the PDF.
          const fm = this.fmOf(note);
          const own = /(\d+)\s*[–—-]\s*(\d+)/.exec(String(fm.slides || fm.pages || ''));
          const values = [];
          for (const lp of linksIn(r.cells[2] || '')) {
            const f = dest(lp);
            if (!f) continue;
            let span = ranges[lp] ? ranges[lp].slice() : null;
            if (span && span[1] == null) {
              const next = (starts[lp] || []).filter((s) => s > span[0]).sort((a, b) => a - b)[0];
              span[1] = next ? next - 1 : null;
            }
            if (own && f.extension.toLowerCase() === 'pdf') span = [Number(own[1]), Number(own[2])];
            values.push(sourceValue(this.app.metadataCache.fileToLinktext(f, note.path, false), span));
          }
          if (values.length) out.push({ note, values });
        }
      }
    }
    return out;
  }

  async backfillSources() {
    let n = 0;
    const indexes = new Set([...this.hubs(), ...this.app.vault.getMarkdownFiles().filter((f) => this.isIndex(f))]);
    for (const index of indexes) {
      for (const { note, values } of await this.tableSources(index)) {
        if (this.sourcesOf(note).length) continue;
        await this.setSource(note, values);
        n++;
      }
    }
    new Notice(n ? `给 ${n} 篇笔记补上了关联资源` : '索引表格里的笔记都已经有关联资源了');
    return n;
  }

  // One call with no tools, through the 插件管理 plugin: it runs the chosen model
  // (Claude CLI or Gemini) and records the usage.
  async runClaude(input, systemPrompt, model) {
    const core = { [NOTES_SYSTEM_PROMPT]: NOTES_CORE_PROMPT, [UPDATE_SYSTEM_PROMPT]: UPDATE_CORE_PROMPT }[systemPrompt];
    if (core) { const reg = await loadRegulation(this.app); if (reg) systemPrompt = core + regulationBlock(reg); }
    const hub = this.app.plugins.plugins['ai-hub'];
    if (!hub) throw new Error('需要先启用「插件管理（AI 中枢）」插件');
    return hub.api.run({ plugin: 'course-index', model: model || this.settings.model, system: systemPrompt, input, timeout: CLAUDE_TIMEOUT });
  }
}

// Pick the lectures to write, with the slide size and token estimate of each.
class GenerateModal extends Modal {
  constructor(plugin, index, lectures) {
    super(plugin.app);
    this.plugin = plugin;
    this.index = index;
    this.lectures = lectures;
    this.chosen = new Set(lectures);
    this.model = plugin.settings.model;
  }

  onOpen() {
    const { contentEl } = this;
    this.titleEl.setText('用 Claude 生成课程笔记');
    contentEl.createEl('p', {
      cls: 'course-index-hint',
      text: '把幻灯片文字交给本机的 claude -p（不带工具），按这门课已有笔记的风格写笔记，存进笔记文件夹并填进表格。每讲一次调用。',
    });
    const total = contentEl.createEl('p', { cls: 'course-index-hint' });
    const update = () => {
      const ready = [...this.chosen].filter((l) => l.text);
      const sum = ready.reduce((s, l) => s + estimateTokens(l.text), 0);
      total.setText(this.chosen.size ? `选了 ${this.chosen.size} 讲，输入约 ${kTokens(sum + this.chosen.size * 2500)} tokens，输出每讲通常 4–10k。` : '没选');
      this.go.setDisabled(!this.chosen.size);
    };
    for (const l of this.lectures) {
      const s = new Setting(contentEl)
        .setName(`${l.num} ${l.title}`)
        .setDesc(`${l.pdfs.map((f) => f.name).join('、')} · 正在读取…`)
        .addToggle((t) => t.setValue(true).onChange((v) => {
          if (v) this.chosen.add(l);
          else this.chosen.delete(l);
          update();
        }));
      this.plugin.slideText(l).then((text) => {
        const target = l.noteFile ? `写进 ${l.noteFile.basename}` : `新建 ${l.noteLink || l.title}`;
        s.setDesc(`${l.pdfs.map((f) => f.name).join('、')} · ${l.pages} 页 · 约 ${kTokens(estimateTokens(text))} tokens · ${target}`);
        update();
      }, (e) => s.setDesc(`读不了 PDF：${e.message}`));
    }
    new Setting(contentEl).setName('模型').addDropdown((d) => {
      addModelOptions(this.app, d, this.model);
      d.setValue(this.model).onChange((v) => { this.model = v; });
    });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText('取消').onClick(() => this.close()))
      .addButton((b) => {
        this.go = b;
        b.setButtonText('生成').setCta().onClick(() => {
          this.close();
          this.plugin.generate(this.index, this.lectures.filter((l) => this.chosen.has(l)), this.model);
        });
      });
    update();
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ⌘⇧N: a new note, or a new child index, under one of the indexes.
class NewNoteModal extends Modal {
  constructor(plugin, indexes, current, kind) {
    super(plugin.app);
    this.plugin = plugin;
    // Listed by their place in the tree: "学习 › INFOTECH Courses › DRSN".
    this.label = (f) => [...plugin.crumbsOf(f).filter((c) => c.path !== 'Home.md'), f].map((c) => plugin.titleOf(c)).join(' › ');
    this.indexes = indexes.slice().sort((a, b) => this.label(a).localeCompare(this.label(b)));
    this.home = plugin.app.vault.getAbstractFileByPath('Home.md');
    this.index = current && indexes.includes(current) ? current : this.indexes[0];
    this.kind = kind;
  }

  onOpen() {
    const { contentEl } = this;
    let name = '';
    const go = () => {
      if (!name.trim()) return;
      this.close();
      if (this.kind === 'note') this.plugin.createTopicNote(this.index, name);
      else this.plugin.createSubtopic(this.index, name, this.kind);
    };
    const hint = { note: '放进所选索引的 notes 文件夹，并加进它的列表', topic: '新文件夹 + 「名字 Index」（含 slides / exercises / notes / others），挂在所选索引下面', area: '新文件夹 + 只有子项列表的分区索引，挂在所选索引下面' };
    let desc;
    let where;
    const titles = { note: '新建笔记', topic: '新建子主题', area: '新建子主题' };
    // Notes need a real index; a sub-topic can also go straight under Home as a new area.
    const fill = () => {
      const options = this.kind !== 'note' && this.home ? [this.home, ...this.indexes] : this.indexes;
      if (!options.includes(this.index)) this.index = this.indexes[0];
      where.selectEl.empty();
      for (const f of options) where.addOption(f.path, f === this.home ? 'Home（新的分区，和学习、生活并列）' : this.label(f));
      where.setValue(this.index.path);
    };
    const update = () => {
      this.titleEl.setText(titles[this.kind]);
      desc.setText(this.kind !== 'note' && this.index === this.home ? '在仓库根目录新建一个编号文件夹（如「6 名字」）和它的索引，显示在 Home 的 Areas 里' : hint[this.kind]);
    };
    new Setting(contentEl).setName('类型').addDropdown((d) => {
      d.addOption('note', '笔记').addOption('topic', '子主题（课程：slides、exercises…）').addOption('area', '子主题（分区：只放子项）');
      d.setValue(this.kind).onChange((v) => {
        this.kind = v;
        fill();
        update();
      });
    });
    new Setting(contentEl).setName('名字').addText((t) => {
      t.setPlaceholder('例如 Bellman Equation').onChange((v) => { name = v; });
      t.inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          go();
        }
      });
      window.setTimeout(() => t.inputEl.focus(), 0);
    });
    new Setting(contentEl).setName('放在').addDropdown((d) => {
      where = d;
      d.onChange((v) => {
        this.index = v === 'Home.md' ? this.home : this.indexes.find((f) => f.path === v);
        update();
      });
    });
    fill();
    desc = contentEl.createEl('p', { cls: 'course-index-hint' });
    new Setting(contentEl).addButton((b) => b.setButtonText('新建').setCta().onClick(go));
    update();
  }

  onClose() {
    this.contentEl.empty();
  }
}

class NameModal extends Modal {
  constructor(app, title, desc, onSubmit) {
    super(app);
    Object.assign(this, { heading: title, desc, onSubmit });
  }

  onOpen() {
    this.titleEl.setText(this.heading);
    let value = '';
    const go = () => {
      this.close();
      if (value.trim()) this.onSubmit(value.trim());
    };
    new Setting(this.contentEl).setName('名字').setDesc(this.desc).addText((t) => {
      t.onChange((v) => { value = v; });
      t.inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          go();
        }
      });
      window.setTimeout(() => t.inputEl.focus(), 0);
    });
    new Setting(this.contentEl).addButton((b) => b.setButtonText('确定').setCta().onClick(go));
  }

  onClose() {
    this.contentEl.empty();
  }
}

// Shows the moves and the new name before turning an old index into a topic hub.
class ConvertModal extends Modal {
  constructor(plugin, index) {
    super(plugin.app);
    this.plugin = plugin;
    this.index = index;
  }

  async onOpen() {
    const { contentEl } = this;
    this.titleEl.setText('转换成主题格式');
    const doc = await this.app.vault.read(this.index);
    let title = frontMatter(doc).title || courseOf(doc).replace(/\s*·.*$/, '') || this.index.parent.name;
    let name = /index$/i.test(this.index.basename) && !/_/.test(this.index.basename) ? this.index.basename : `${title} Index`;
    const moves = planConvert(this.plugin.folderEntries(this.index.parent), this.index.name);
    let move = true;
    contentEl.createEl('p', { cls: 'course-index-hint', text: `文件夹：${this.index.parent.path}。索引改成固定格式，你写的内容放到「My notes」下面；移动文件时链接会自动更新。` });
    new Setting(contentEl).setName('主题名').addText((t) => t.setValue(title).onChange((v) => { title = v.trim(); }));
    new Setting(contentEl).setName('索引文件名').addText((t) => t.setValue(name).onChange((v) => { name = v.trim(); }));
    new Setting(contentEl).setName(`整理文件（${moves.length} 项）`).setDesc('放进 slides / exercises / notes / others').addToggle((t) => t.setValue(true).onChange((v) => { move = v; }));
    const list = contentEl.createEl('ul', { cls: 'course-index-hint' });
    for (const m of moves) list.createEl('li', { text: `${m.from} → ${m.to}` });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText('取消').onClick(() => this.close()))
      .addButton((b) => b.setButtonText('转换').setCta().onClick(() => {
        this.close();
        this.plugin.convert(this.index, { title: title || this.index.parent.name, name, moves: move ? moves : [] });
      }));
  }

  onClose() {
    this.contentEl.empty();
  }
}

class PdfTextModal extends Modal {
  constructor(plugin, pdf) {
    super(plugin.app);
    this.plugin = plugin;
    this.pdf = pdf;
  }

  async onOpen() {
    const { contentEl } = this;
    this.titleEl.setText(`文字版：${this.pdf.basename}`);
    contentEl.createEl('p', {
      cls: 'course-index-hint',
      text: `在 PDF 旁边写一份「${this.pdf.basename}${TEXT_SUFFIX}.md」：每页一节，带跳到那一页的链接，有图的页加 🖼 链接。之后 Claude 任务面板和「生成笔记 / 更新笔记」直接读它，不用再读 PDF。`,
    });
    const status = contentEl.createEl('p', { cls: 'course-index-hint', text: '正在读取 PDF…' });
    const row = new Setting(contentEl);
    const buttons = [];
    const go = (model) => { this.close(); this.plugin.makePdfText(this.pdf, this.pages, model); };
    row.addButton((b) => { buttons.push(b); b.setButtonText('只本地提取（0 token）').onClick(() => go(null)); });
    row.addButton((b) => { buttons.push(b); b.setButtonText('Haiku 整理').onClick(() => go('haiku')); });
    row.addButton((b) => { buttons.push(b); b.setButtonText('Sonnet 整理').setCta().onClick(() => go('sonnet')); });
    buttons.forEach((b) => b.setDisabled(true));
    try {
      this.pages = await this.plugin.pdfPages(this.pdf);
      const chars = this.pages.reduce((n, p) => n + p.text.length, 0);
      const tok = estimateTokens(this.pages.map((p) => p.text).join('\n'));
      const figs = this.pages.filter((p) => p.figure).length;
      const empty = this.pages.filter((p) => p.text.length < 20).length;
      const old = this.plugin.textVersionOf(this.pdf);
      status.setText([
        `${this.pages.length} 页，约 ${chars} 字符，${figs} 页有图。`,
        `本地提取不花 token：普通文字和上下标没问题，分数、求和、矩阵会断开。`,
        `让 Claude 整理成 LaTeX：输入约 ${kTokens(tok * 1.1 + 600)}、输出约 ${kTokens(tok * 1.2)} token，只花这一次。`,
        empty > this.pages.length / 2 ? '⚠️ 大部分页没有文字（可能是扫描件），提取不出内容。' : '',
        old ? '已有文字版，会被替换（旧的进回收站）。' : '',
      ].filter(Boolean).join('\n'));
      status.style.whiteSpace = 'pre-line';
      buttons.forEach((b) => b.setDisabled(false));
    } catch (e) {
      status.setText('读不了 PDF：' + e.message);
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

class UpdateModal extends Modal {
  constructor(plugin, file) {
    super(plugin.app);
    this.plugin = plugin;
    this.file = file;
    this.model = plugin.settings.model;
  }

  async onOpen() {
    const { contentEl } = this;
    this.titleEl.setText(`更新笔记：${this.file.basename}`);
    contentEl.createEl('p', {
      cls: 'course-index-hint',
      text: 'Claude 读关联资源和这篇笔记的现有内容：保留你写的部分，补上资源里有而笔记缺的内容，改正和资源矛盾的地方。写入前会先检查你有没有在此期间改过笔记；写完可以撤销。',
    });
    const list = contentEl.createDiv();
    const status = contentEl.createEl('p', { cls: 'course-index-hint', text: '正在读取资源…' });
    new Setting(contentEl).setName('模型').addDropdown((d) => {
      addModelOptions(this.app, d, this.model);
      d.setValue(this.model).onChange((v) => { this.model = v; });
    });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText('关联更多资源').onClick(() => {
        this.close();
        this.plugin.attachSource(this.file, true);
      }))
      .addButton((b) => b.setButtonText('取消').onClick(() => this.close()))
      .addButton((b) => {
        this.go = b;
        b.setButtonText('更新').setCta().setDisabled(true).onClick(() => {
          this.close();
          this.plugin.runUpdate(this.file, this.sources, this.model);
        });
      });
    for (const s of this.plugin.sourcesOf(this.file)) list.createDiv({ cls: 'ci-source-row', text: '• ' + (s.kind === 'url' ? s.url : s.raw) });
    try {
      this.sources = await this.plugin.readSources(this.file);
      const doc = await this.app.vault.read(this.file);
      const srcTok = this.sources.reduce((n, s) => n + estimateTokens(s.text), 0);
      const noteTok = isEmptyBody(doc) ? 0 : estimateTokens(splitNote(doc).body);
      const same = (this.plugin.settings.sourceHash || {})[this.file.path] === hashOf(this.sources.map((s) => s.text).join('\n'));
      const pages = this.sources.reduce((n, s) => n + (s.pages || 0), 0);
      status.setText([
        same ? '⚠️ 资源和上次更新时一样，没有变化。' : '',
        `${pages ? pages + ' 页，' : ''}输入约 ${kTokens(srcTok + noteTok * 1.1 + 2000)} tokens，输出约 ${kTokens(Math.max(4000, noteTok * 1.2))} tokens（要把整篇笔记重写一遍）。`,
      ].join(''));
      this.go.setDisabled(false);
      if (same) this.go.setButtonText('仍然更新');
    } catch (e) {
      status.setText('读不了资源：' + e.message);
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

// Pick a vault file (PDF first) or type a web address.
class SourceModal extends obsidian.SuggestModal {
  constructor(plugin, file, onChoose) {
    super(plugin.app);
    this.plugin = plugin;
    this.file = file;
    this.onChoose = onChoose;
    this.setPlaceholder('选择 PDF / 笔记，或粘贴网页链接 https://…');
    const here = file.parent ? file.parent.path : '';
    const hub = plugin.topicOf(file);
    const near = hub ? hub.parent.path : here;
    const rank = (f) => (f.path.startsWith(near + '/') ? 0 : 1) * 10 + (f.extension === 'pdf' ? 0 : 1);
    this.files = this.app.vault.getFiles()
      .filter((f) => f !== file && ['pdf', 'md', 'txt', 'tex'].includes(f.extension.toLowerCase()))
      .sort((a, b) => rank(a) - rank(b) || b.stat.mtime - a.stat.mtime);
  }

  getSuggestions(q) {
    q = q.trim();
    if (/^https?:\/\/\S+$/.test(q)) return [{ url: q }];
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return this.files.filter((f) => words.every((w) => f.path.toLowerCase().includes(w))).slice(0, 50);
  }

  renderSuggestion(item, el) {
    if (item.url) {
      el.createDiv({ text: '🔗 关联网页：' + item.url });
      return;
    }
    el.createDiv({ text: (item.extension === 'pdf' ? '📄 ' : '📝 ') + item.name });
    el.createDiv({ cls: 'ci-source-path', text: item.parent ? item.parent.path : '' });
  }

  onChooseSuggestion(item) {
    this.onChoose(item.url || `[[${this.app.metadataCache.fileToLinktext(item, this.file.path, item.extension !== 'md')}]]`);
  }
}

// ---------------------------------------------------------------------------
// Home background: a painting that moves, drawn with plain WebGL (one triangle, one shader).
//
// The sky is advected along a velocity field (a flow map): vortices placed on the painting's
// swirls, plus the wind band. The field is bent to follow the brush strokes, which are measured
// from the picture when it loads, so a stroke slides along itself instead of smearing sideways.
// Two samples half a cycle apart are cross-faded, so it loops without stretching. Lights breathe,
// the ground stays still, the cypress sways a little. Where things are comes from a JSON file
// next to the picture (same name); without it the whole picture drifts gently along its strokes.

// --- Resources (资源): the files that belong to an index, in a panel on its page ---------------

// [kind, title, icon, extensions]; the first match wins, 'other' takes the rest.
const RES_KINDS = [
  ['pdf', 'PDF', 'file-text', ['pdf']],
  ['image', '图片', 'image', ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'heic', 'tif', 'tiff', 'ico']],
  ['audio', '音频', 'music', ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus', 'aiff']],
  ['video', '视频', 'film', ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'ogv']],
  ['web', '网页', 'globe', ['html', 'htm', 'mhtml']],
  ['doc', '文档', 'file-spreadsheet', ['doc', 'docx', 'ppt', 'pptx', 'key', 'xls', 'xlsx', 'csv', 'numbers', 'pages', 'txt', 'rtf', 'epub', 'tex', 'bib']],
  ['code', '代码与数据', 'file-code', ['py', 'ipynb', 'js', 'ts', 'json', 'yaml', 'yml', 'm', 'c', 'cpp', 'h', 'java', 'sh', 'zip', 'tar', 'gz', 'npz', 'npy', 'mat', 'pt', 'onnx']],
  ['note', '笔记', 'file-pen-line', ['md', 'canvas', 'base']],
  ['other', '其他', 'file', []],
];
const RES_KIND_OF = new Map(RES_KINDS.flatMap(([k, , , exts]) => exts.map((e) => [e, k])));
const RES_UNDO_BYTES = 50 * 1024 * 1024; // a deleted or replaced file up to this size can be put back from memory

function resKind(file) {
  return RES_KIND_OF.get(file.extension.toLowerCase()) || 'other';
}

function resSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function resDate(ms) {
  const d = new Date(ms), now = new Date();
  const pad = (x) => String(x).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.getFullYear() === now.getFullYear() ? `${d.getMonth() + 1}月${d.getDate()}日` : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// A question with a few buttons; resolves to the chosen value (or null when closed).
// `all` adds a 「后面的都这样」 checkbox and resolves to { value, all }.
function ask(app, { title, text, list = [], more = 0, choices, all = false }) {
  return new Promise((resolve) => {
    const m = new Modal(app);
    let done = false, every = false;
    const finish = (v) => { if (done) return; done = true; m.close(); resolve(all ? (v === null ? null : { value: v, all: every }) : v); };
    m.titleEl.setText(title);
    m.contentEl.addClass('res-ask');
    if (text) m.contentEl.createEl('p', { text });
    if (list.length) {
      const ul = m.contentEl.createEl('ul', { cls: 'res-ask-list' });
      for (const t of list) ul.createEl('li', { text: t });
      if (more) m.contentEl.createEl('p', { cls: 'res-ask-more', text: `还有 ${more} 个` });
    }
    if (all) {
      const l = m.contentEl.createEl('label', { cls: 'res-ask-all' });
      const c = l.createEl('input', { type: 'checkbox' });
      c.addEventListener('change', () => { every = c.checked; });
      l.appendText(' 后面的都这样');
    }
    const row = m.contentEl.createDiv({ cls: 'modal-button-container' });
    for (const ch of choices) {
      const b = row.createEl('button', { text: ch.text, cls: ch.cta ? 'mod-cta' : ch.warn ? 'mod-warning' : '' });
      b.addEventListener('click', () => finish(ch.value));
    }
    m.onClose = () => finish(null);
    m.open();
  });
}

// A file name, with the old one filled in (the extension is kept apart).
function askName(app, title, value, hint) {
  return new Promise((resolve) => {
    const m = new Modal(app);
    let done = false;
    const finish = (v) => { if (done) return; done = true; m.close(); resolve(v); };
    m.titleEl.setText(title);
    const input = m.contentEl.createEl('input', { type: 'text', cls: 'res-name-input', value });
    if (hint) m.contentEl.createEl('p', { cls: 'res-ask-more', text: hint });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(input.value.trim() || null); }
    });
    const row = m.contentEl.createDiv({ cls: 'modal-button-container' });
    row.createEl('button', { text: '确定', cls: 'mod-cta' }).addEventListener('click', () => finish(input.value.trim() || null));
    m.onClose = () => finish(null);
    m.open();
    window.setTimeout(() => { input.focus(); input.select(); }, 0);
  });
}

// Pick a folder inside the index's own folders, or type a new one.
class ResFolderModal extends obsidian.SuggestModal {
  constructor(app, root, folders, onPick) {
    super(app);
    Object.assign(this, { root, folders, onPick });
    this.setPlaceholder('移动到哪个文件夹？输入新名字就新建');
  }

  rel(path) {
    return path === this.root ? '（索引所在的文件夹）' : path.slice(this.root.length + 1);
  }

  getSuggestions(q) {
    const t = q.trim().toLowerCase();
    const out = this.folders.filter((f) => this.rel(f).toLowerCase().includes(t)).map((path) => ({ path }));
    const clean = q.trim().replace(/^\/+|\/+$/g, '');
    if (clean && !/(^|\/)\.\.?(\/|$)/.test(clean)) {
      const path = normalizePath(`${this.root}/${clean}`);
      if (!this.folders.includes(path)) out.push({ path, fresh: true });
    }
    return out;
  }

  renderSuggestion(s, el) {
    el.setText(s.fresh ? `新建文件夹：${this.rel(s.path)}` : this.rel(s.path));
  }

  onChooseSuggestion(s) {
    this.onPick(s.path);
  }
}

class Resources {
  constructor(plugin) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.panels = new Set();
    this.state = new Map(); // index path → { filter, group, sort, notes, sel, dest }
    const soon = () => this.refreshSoon();
    for (const ev of ['create', 'delete', 'rename']) plugin.registerEvent(this.app.vault.on(ev, soon));
    plugin.registerEvent(this.app.vault.on('modify', (f) => { if (f.extension !== 'md') soon(); }));
    plugin.registerEvent(this.app.metadataCache.on('resolved', soon)); // links changed: 引用 counts
  }

  get open() {
    return (this.plugin.settings.resOpen = this.plugin.settings.resOpen || {});
  }

  stateOf(path) {
    if (!this.state.has(path)) this.state.set(path, { filter: '', group: 'kind', sort: 'name', notes: false, sel: new Set(), dest: '' });
    return this.state.get(path);
  }

  isIndexFile(f) {
    const fm = this.plugin.fmOf(f);
    return f.extension === 'md' && !f.path.includes('/_agent/') && (fm.index === true || fm.index === 'true' || this.plugin.isHub(f));
  }

  // Folders below `root` that have an index of their own: their files are that index's.
  childRoots(index) {
    const root = index.parent.path;
    const out = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (f === index || !f.parent || f.parent.path === root || !f.parent.path.startsWith(root + '/')) continue;
      if (this.isIndexFile(f)) out.push(f.parent.path + '/');
    }
    return out;
  }

  // { files, folders } of an index: everything under its folder, minus child indexes' folders,
  // _agent/ and dot-folders; notes only when asked.
  scan(index, notes) {
    const skip = this.childRoots(index);
    const files = [], folders = [index.parent.path];
    const walk = (folder) => {
      for (const c of folder.children) {
        if (c.name.startsWith('.') || c.name === '_agent') continue;
        if (c instanceof TFolder) {
          if (skip.some((s) => (c.path + '/').startsWith(s))) continue;
          folders.push(c.path);
          walk(c);
        } else if (c instanceof TFile && c !== index && (notes || resKind(c) !== 'note')) files.push(c);
      }
    };
    walk(index.parent);
    return { files, folders };
  }

  // file path → notes linking to it (embeds included).
  backlinks() {
    const out = new Map();
    const rl = this.app.metadataCache.resolvedLinks;
    for (const src in rl) for (const dest in rl[src]) {
      if (!out.has(dest)) out.set(dest, []);
      out.get(dest).push(src);
    }
    return out;
  }

  // Called from an index page's head: the 资源 control, and the panel placed after `head`.
  mount(index, tools, head, { hub = false } = {}) {
    if (!index.parent || index.parent.isRoot()) return;
    const btn = tools.createEl('button', { cls: hub ? 'hub-tool res-toggle' : 'toc-tool res-toggle', attr: { 'aria-label': '这个索引里的文件：查看、上传、改名、移动、删除' } });
    const el = createDiv({ cls: `res-panel${hub ? ' is-hub' : ''}` });
    head.after(el);
    const p = { index, btn, el, hub, born: Date.now() };
    this.panels.add(p);
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      await this.setOpen(index.path, !this.open[index.path]);
    });
    this.wire(p);
    this.render(p);
    return p;
  }

  async setOpen(path, on) {
    if (on) this.open[path] = true;
    else delete this.open[path];
    await this.plugin.saveSettings();
    for (const p of this.live()) if (p.index.path === path) this.render(p);
  }

  live() {
    // A page is built before it's put on screen: only drop panels that had their chance.
    for (const p of [...this.panels]) if (!p.el.isConnected && Date.now() - p.born > 5000) this.panels.delete(p);
    return [...this.panels];
  }

  refreshSoon() {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { for (const p of this.live()) this.render(p); }, 300);
  }

  // The panel: a quiet toolbar (filter, grouping, sorting, upload) and the list.
  render(p) {
    const index = this.app.vault.getAbstractFileByPath(p.index.path) instanceof TFile ? p.index : null;
    if (!index) return;
    const st = this.stateOf(index.path);
    const { files, folders } = this.scan(index, st.notes);
    p.files = files;
    p.folders = folders;
    const own = st.notes ? files.filter((f) => resKind(f) !== 'note').length : files.length;
    p.btn.setText(`资源 ${own}`);
    const isOpen = !!this.open[index.path];
    p.btn.toggleClass('is-on', isOpen);
    p.el.toggleClass('is-open', isOpen);
    if (!isOpen) { p.el.empty(); p.bar = null; return; }
    for (const s of [...st.sel]) if (!files.some((f) => f.path === s)) st.sel.delete(s);
    if (!p.bar || !p.el.contains(p.bar)) {
      p.el.empty();
      this.toolbar(p, st);
      p.selbar = p.el.createDiv({ cls: 'res-selbar' });
      p.list = p.el.createDiv({ cls: 'res-list' });
    }
    this.syncDest(p, st);
    this.list(p, st);
    this.selection(p, st);
  }

  defaultDest(index, folders) {
    const root = index.parent.path;
    for (const n of ['source', 'attachments', 'assets']) if (folders.includes(`${root}/${n}`)) return `${root}/${n}`;
    return root;
  }

  syncDest(p, st) {
    if (!st.dest || !p.folders.includes(st.dest)) st.dest = this.defaultDest(p.index, p.folders);
    const sel = p.destSel;
    if (!sel) return;
    const want = p.folders.join('\n');
    if (sel.dataset.folders !== want) {
      sel.empty();
      const root = p.index.parent.path;
      for (const f of p.folders) sel.createEl('option', { value: f, text: f === root ? `${p.index.parent.name}/` : `${f.slice(root.length + 1)}/` });
      sel.dataset.folders = want;
    }
    sel.value = st.dest;
  }

  toolbar(p, st) {
    const bar = (p.bar = p.el.createDiv({ cls: 'res-bar' }));
    const find = bar.createEl('input', { type: 'search', cls: 'res-find', attr: { placeholder: '筛选文件名', 'aria-label': '筛选文件名', spellcheck: 'false' } });
    find.value = st.filter;
    find.addEventListener('input', () => { st.filter = find.value; this.relist(p); });
    const choice = (label, key, options) => {
      const wrap = bar.createSpan({ cls: 'res-choice' });
      wrap.createSpan({ cls: 'res-choice-label', text: label });
      for (const [v, t] of options) {
        const b = wrap.createEl('button', { cls: 'res-opt', text: t });
        b.toggleClass('is-on', st[key] === v);
        b.addEventListener('click', (e) => {
          e.preventDefault();
          st[key] = v;
          wrap.querySelectorAll('.res-opt').forEach((x) => x.removeClass('is-on'));
          b.addClass('is-on');
          this.relist(p);
        });
      }
    };
    choice('分组', 'group', [['kind', '类型'], ['folder', '文件夹']]);
    choice('排序', 'sort', [['name', '名称'], ['date', '日期'], ['size', '大小']]);
    const notes = bar.createEl('label', { cls: 'res-notes' });
    const nb = notes.createEl('input', { type: 'checkbox' });
    nb.checked = st.notes;
    nb.addEventListener('change', () => { st.notes = nb.checked; this.render(p); });
    notes.appendText(' 也显示笔记');
    const up = bar.createSpan({ cls: 'res-up' });
    const ub = up.createEl('button', { cls: 'res-upload', text: '上传' });
    ub.addEventListener('click', (e) => { e.preventDefault(); this.pick(p, st.dest); });
    up.createSpan({ cls: 'res-choice-label', text: '到' });
    p.destSel = up.createEl('select', { cls: 'res-dest dropdown', attr: { 'aria-label': '上传到哪个文件夹' } });
    p.destSel.addEventListener('change', () => { st.dest = p.destSel.value; });
  }

  // A setting changed in one panel: show it in every panel of that index. The panel itself keeps
  // its toolbar (and the filter's focus); `keepList` spares its list too (a checkbox was ticked).
  relist(p, keepList = false) {
    const st = this.stateOf(p.index.path);
    for (const o of this.live()) {
      if (o.index.path !== p.index.path || !o.list) continue;
      if (o !== p) { o.bar = null; this.render(o); continue; }
      if (!keepList) this.list(o, st);
      this.selection(o, st);
    }
  }

  sorted(files, st) {
    const by = {
      name: (a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }),
      date: (a, b) => b.stat.mtime - a.stat.mtime,
      size: (a, b) => b.stat.size - a.stat.size,
    }[st.sort];
    return [...files].sort(by);
  }

  list(p, st) {
    const list = p.list;
    if (!list) return;
    const root = p.index.parent.path;
    const q = st.filter.trim().toLowerCase();
    const files = q ? p.files.filter((f) => f.path.slice(root.length + 1).toLowerCase().includes(q)) : p.files;
    const links = this.backlinks();
    list.empty();
    if (!p.files.length) {
      list.createDiv({ cls: 'res-empty', text: '这里还没有文件。点「上传」，或者把文件拖到这里。' });
      return;
    }
    if (!files.length) {
      list.createDiv({ cls: 'res-empty', text: '没有符合的文件。' });
      return;
    }
    const groups = new Map();
    if (st.group === 'kind') {
      for (const [k, title, icon] of RES_KINDS) groups.set(k, { title, icon, folder: null, files: [] });
      for (const f of files) groups.get(resKind(f)).files.push(f);
    } else {
      for (const f of files) {
        const key = f.parent.path;
        if (!groups.has(key)) groups.set(key, { title: key === root ? `${p.index.parent.name}/` : `${key.slice(root.length + 1)}/`, icon: 'folder', folder: key, files: [] });
        groups.get(key).files.push(f);
      }
    }
    const order = st.group === 'folder' ? [...groups.keys()].sort((a, b) => (a === root ? -1 : b === root ? 1 : a.localeCompare(b, 'zh-Hans-CN', { numeric: true }))) : [...groups.keys()];
    for (const key of order) {
      const g = groups.get(key);
      if (!g.files.length) continue;
      const sec = list.createDiv({ cls: 'res-group' });
      if (g.folder) sec.dataset.folder = g.folder;
      const h = sec.createDiv({ cls: 'res-group-head' });
      setIcon(h.createSpan({ cls: 'res-group-icon' }), g.icon);
      h.createSpan({ cls: 'res-group-title', text: g.title });
      h.createSpan({ cls: 'res-group-count', text: String(g.files.length) });
      for (const f of this.sorted(g.files, st)) this.row(p, st, sec, f, links.get(f.path) || [], st.group === 'kind');
    }
  }

  row(p, st, sec, f, from, showFolder) {
    const root = p.index.parent.path;
    const r = sec.createDiv({ cls: 'res-row' });
    r.toggleClass('is-selected', st.sel.has(f.path));
    r.draggable = true;
    r.addEventListener('dragstart', (e) => {
      // Lets the file be dropped into a note (as a link) or another app.
      const dm = this.app.dragManager;
      if (dm && dm.dragFile) dm.onDragStart(e, dm.dragFile(e, f, 'link'));
    });
    const cb = r.createEl('input', { type: 'checkbox', cls: 'res-check', attr: { 'aria-label': `选择 ${f.name}` } });
    cb.checked = st.sel.has(f.path);
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => {
      if (cb.checked) st.sel.add(f.path);
      else st.sel.delete(f.path);
      r.toggleClass('is-selected', cb.checked);
      this.relist(p, true);
    });
    setIcon(r.createSpan({ cls: 'res-icon' }), RES_KINDS.find((k) => k[0] === resKind(f))[2]);
    const main = r.createDiv({ cls: 'res-main' });
    const a = main.createEl('a', { cls: 'res-name', text: f.name, href: '#', attr: { title: f.path } });
    a.addEventListener('click', (e) => { e.preventDefault(); this.openFile(f, e); });
    const meta = main.createDiv({ cls: 'res-meta' });
    if (showFolder && f.parent.path !== root) meta.createSpan({ cls: 'res-folder', text: `${f.parent.path.slice(root.length + 1)}/` });
    meta.createSpan({ text: resSize(f.stat.size) });
    meta.createSpan({ text: resDate(f.stat.mtime) });
    const used = r.createDiv({ cls: 'res-used' });
    const real = from.filter((s) => s !== f.path);
    if (!real.length) used.createSpan({ cls: 'res-unused', text: '未引用' });
    else {
      const b = used.createEl('button', { cls: 'res-uses', text: real.length === 1 ? this.noteName(real[0]) : `${real.length} 篇笔记引用` });
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const menu = new obsidian.Menu();
        for (const s of real.slice(0, 30)) menu.addItem((m) => m.setTitle(this.noteName(s)).setIcon('file-text').onClick(() => this.app.workspace.openLinkText(s, p.index.path, obsidian.Keymap.isModEvent(e))));
        menu.showAtMouseEvent(e);
      });
    }
    const more = r.createEl('button', { cls: 'res-more clickable-icon', attr: { 'aria-label': '更多操作' } });
    setIcon(more, 'more-horizontal');
    const menu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.menu(p, f, real).showAtMouseEvent(e);
    };
    more.addEventListener('click', menu);
    r.addEventListener('contextmenu', menu);
  }

  noteName(path) {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f.basename : path;
  }

  openFile(f, e) {
    if (this.app.viewRegistry && !this.app.viewRegistry.isExtensionRegistered(f.extension)) return this.app.openWithDefaultApp(f.path);
    this.app.workspace.getLeaf(obsidian.Keymap.isModEvent(e)).openFile(f);
  }

  menu(p, f, from) {
    const m = new obsidian.Menu();
    const item = (title, icon, run, warn) => m.addItem((i) => { i.setTitle(title).setIcon(icon).onClick(run); if (warn) i.setWarning(true); });
    item('打开', 'file', () => this.openFile(f, {}));
    item('在新标签页打开', 'file-plus', () => this.app.workspace.getLeaf('tab').openFile(f));
    item('用默认应用打开', 'external-link', () => this.app.openWithDefaultApp(f.path));
    item('在访达中显示', 'folder-open', () => this.app.showInFolder(f.path));
    m.addSeparator();
    const link = this.app.fileManager.generateMarkdownLink(f, p.index.path);
    item('复制链接', 'link', () => this.copy(link));
    item('复制嵌入', 'image', () => this.copy(link.startsWith('!') ? link : `!${link}`));
    m.addSeparator();
    item('重命名…', 'pencil', () => this.rename(f));
    item('移动到…', 'folder-input', () => this.moveAsk(p, [f]));
    item('替换为新版本…', 'replace', () => this.replace(f));
    m.addSeparator();
    item('删除（移到废纸篓）', 'trash-2', () => this.remove([f]), true);
    return m;
  }

  async copy(text) {
    await navigator.clipboard.writeText(text);
    new Notice(`已复制：${text}`);
  }

  selection(p, st) {
    const bar = p.selbar;
    if (!bar) return;
    bar.empty();
    const sel = p.files.filter((f) => st.sel.has(f.path));
    bar.toggleClass('is-on', sel.length > 0);
    if (!sel.length) return;
    bar.createSpan({ text: `已选 ${sel.length} 个` });
    const act = (text, fn, cls = '') => {
      const b = bar.createEl('button', { cls: `res-opt ${cls}`, text });
      b.addEventListener('click', (e) => { e.preventDefault(); fn(); });
    };
    act('移动到…', () => this.moveAsk(p, sel));
    act('删除', () => this.remove(sel), 'is-warn');
    act('全选', () => { for (const f of p.files) st.sel.add(f.path); this.relist(p); });
    act('取消选择', () => { st.sel.clear(); this.relist(p); });
  }

  // --- Upload -------------------------------------------------------------

  wire(p) {
    const el = p.el;
    const target = (e) => {
      const g = e.target.closest && e.target.closest('.res-group[data-folder]');
      return g ? g.dataset.folder : this.stateOf(p.index.path).dest || p.index.parent.path;
    };
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('dragover', (e) => {
      const d = this.app.dragManager && this.app.dragManager.draggable;
      const inside = d && d.file && p.files && p.files.includes(d.file);
      if (inside || !this.open[p.index.path]) return; // a row dragged out of the panel, or a closed panel
      e.preventDefault();
      e.stopPropagation();
      el.addClass('is-drop');
      el.querySelectorAll('.res-group.is-drop').forEach((g) => g.removeClass('is-drop'));
      const g = e.target.closest && e.target.closest('.res-group[data-folder]');
      if (g) g.addClass('is-drop');
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget)) {
        el.removeClass('is-drop');
        el.querySelectorAll('.res-group.is-drop').forEach((g) => g.removeClass('is-drop'));
      }
    });
    el.addEventListener('drop', (e) => {
      if (!el.hasClass('is-drop')) return;
      e.preventDefault();
      e.stopPropagation();
      el.removeClass('is-drop');
      el.querySelectorAll('.res-group.is-drop').forEach((g) => g.removeClass('is-drop'));
      const dest = target(e);
      const files = [...(e.dataTransfer ? e.dataTransfer.files : [])];
      if (files.length) return this.upload(p, files.map((f) => ({ name: f.name, read: () => f.arrayBuffer() })), dest);
      const d = this.app.dragManager && this.app.dragManager.draggable;
      const vaultFiles = d ? (d.type === 'file' ? [d.file] : d.type === 'files' ? d.files : []).filter((f) => f instanceof TFile) : [];
      if (vaultFiles.length) this.upload(p, vaultFiles.map((f) => ({ name: f.name, file: f })), dest);
    });
  }

  pick(p, dest) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.addEventListener('change', () => {
      const files = [...input.files];
      if (files.length) this.upload(p, files.map((f) => ({ name: f.name, read: () => f.arrayBuffer() })), dest);
    });
    input.click();
  }

  // items: { name, read() } from outside the vault, or { name, file } to move a vault file in.
  async upload(p, items, dest) {
    await this.plugin.ensureFolder(dest);
    let always = null, n = 0;
    for (const it of items) {
      if (it.file && it.file.parent && it.file.parent.path === dest) continue;
      let path = normalizePath(`${dest}/${it.name}`);
      const old = this.app.vault.getAbstractFileByPath(path);
      let how = 'new';
      if (old) {
        how = always;
        if (!how) {
          const r = await ask(this.app, {
            title: '同名文件已经存在',
            text: `${dest}/ 里已经有「${it.name}」。`,
            choices: [{ text: '两个都保留', value: 'both', cta: true }, { text: '替换', value: 'replace', warn: true }, { text: '跳过', value: 'skip' }],
            all: items.length > 1,
          });
          if (!r) return;
          how = typeof r === 'object' ? r.value : r;
          if (r.all) always = how;
        }
        if (how === 'skip') continue;
        if (how === 'both') path = this.plugin.uniquePath(dest, it.name);
      }
      try {
        if (how === 'replace' && old instanceof TFile) {
          if (it.file) {
            // The dropped vault file takes the old one's place; the old one goes to the trash.
            await this.trash(old);
            await this.app.fileManager.renameFile(it.file, path);
          } else await this.app.vault.modifyBinary(old, await it.read());
        } else if (it.file) await this.app.fileManager.renameFile(it.file, path);
        else await this.app.vault.createBinary(path, await it.read());
        n++;
      } catch (e) {
        new Notice(`「${it.name}」没有放进去：${e.message}`, 8000);
      }
    }
    if (n) new Notice(`${n} 个文件放进了 ${dest}/`);
  }

  // --- Rename, move, replace, delete (each with undo) ---------------------

  undoNotice(text, undo) {
    const frag = createFragment((f) => {
      f.createSpan({ text: `${text}  ` });
      if (!undo) return;
      const b = f.createEl('button', { cls: 'res-undo', text: '撤销' });
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        notice.hide();
        try { await undo(); new Notice('已撤销'); } catch (err) { new Notice(`撤销失败：${err.message}`, 8000); }
      });
    });
    const notice = new Notice(frag, 10000);
  }

  async rename(f) {
    const ext = f.extension ? `.${f.extension}` : '';
    const name = await askName(this.app, '重命名', f.basename, `扩展名 ${ext || '（无）'} 保持不变。链接到它的笔记会一起更新。`);
    if (!name || name === f.basename) return;
    if (/[\\/:]/.test(name)) return new Notice('名字里不能有 / \\ :');
    const to = normalizePath(`${f.parent.path}/${name}${ext}`);
    if (this.app.vault.getAbstractFileByPath(to)) return new Notice(`已经有「${name}${ext}」了`);
    const from = f.path;
    await this.app.fileManager.renameFile(f, to);
    this.undoNotice(`已改名为「${name}${ext}」`, () => this.app.fileManager.renameFile(f, from));
  }

  moveAsk(p, files) {
    new ResFolderModal(this.app, p.index.parent.path, p.folders, (dest) => this.move(p, files, dest)).open();
  }

  async move(p, files, dest) {
    await this.plugin.ensureFolder(dest);
    const done = [];
    for (const f of files) {
      if (f.parent.path === dest) continue;
      const to = this.plugin.uniquePath(dest, f.name);
      const from = f.path;
      try {
        await this.app.fileManager.renameFile(f, to);
        done.push([f, from]);
      } catch (e) { new Notice(`「${f.name}」没有移动：${e.message}`, 8000); }
    }
    this.stateOf(p.index.path).sel.clear();
    if (done.length) this.undoNotice(`${done.length} 个文件移到了 ${dest}/`, async () => {
      for (const [f, from] of done) {
        await this.plugin.ensureFolder(from.slice(0, from.lastIndexOf('/')));
        await this.app.fileManager.renameFile(f, from);
      }
    });
  }

  replace(f) {
    const input = document.createElement('input');
    input.type = 'file';
    if (f.extension) input.accept = `.${f.extension}`;
    input.addEventListener('change', async () => {
      const pick = input.files[0];
      if (pick) await this.replaceWith(f, await pick.arrayBuffer());
    });
    input.click();
  }

  async replaceWith(f, data) {
    const old = f.stat.size <= RES_UNDO_BYTES ? await this.app.vault.readBinary(f) : null;
    await this.app.vault.modifyBinary(f, data);
    this.undoNotice(`「${f.name}」换成了新版本（名字和链接不变）`, old && (() => this.app.vault.modifyBinary(f, old)));
  }

  // Never permanent: the system trash, or the vault's .trash if that's what the vault uses.
  async trash(f) {
    const opt = this.app.vault.getConfig('trashOption');
    await this.app.vault.trash(f, opt !== 'local');
  }

  async remove(files) {
    const links = this.backlinks();
    const notes = [...new Set(files.flatMap((f) => (links.get(f.path) || []).filter((s) => s !== f.path)))];
    const one = files.length === 1;
    const ok = await ask(this.app, {
      title: one ? `删除「${files[0].name}」？` : `删除 ${files.length} 个文件？`,
      text: (notes.length ? `${notes.length} 篇笔记链接到${one ? '它' : '这些文件'}，删除后这些链接会失效：` : '没有笔记链接到' + (one ? '它。' : '这些文件。'))
        + (this.app.vault.getConfig('trashOption') === 'local' ? ' 文件会移到库里的 .trash 文件夹。' : ' 文件会移到系统废纸篓。'),
      list: notes.slice(0, 12).map((s) => this.noteName(s)),
      more: Math.max(0, notes.length - 12),
      choices: [{ text: '删除', value: true, warn: true }, { text: '取消', value: false }],
    });
    if (!ok) return;
    const kept = [];
    let all = true;
    for (const f of files) {
      const path = f.path;
      const data = f.stat.size <= RES_UNDO_BYTES ? await this.app.vault.readBinary(f) : null;
      if (!data) all = false;
      try {
        await this.trash(f);
        if (data) kept.push([path, data]);
      } catch (e) { new Notice(`「${f.name}」没有删除：${e.message}`, 8000); }
    }
    for (const p of this.live()) this.stateOf(p.index.path).sel.clear();
    this.undoNotice(`${files.length} 个文件移到了废纸篓${all ? '' : '（太大的文件要到废纸篓里放回）'}`, kept.length && (async () => {
      for (const [path, data] of kept) {
        if (this.app.vault.getAbstractFileByPath(path)) continue;
        await this.plugin.ensureFolder(path.slice(0, path.lastIndexOf('/')));
        await this.app.vault.createBinary(path, data);
      }
    }));
  }

  // 资源管理 command: open the panel of the index you're in.
  async command() {
    const active = this.app.workspace.getActiveFile();
    let index = active && this.isIndexFile(active) && active.path !== 'Home.md' ? active : this.plugin.currentIndex();
    if (!index) return new Notice('先打开一个索引页');
    if (index !== active) await this.app.workspace.getLeaf(false).openFile(index);
    await this.setOpen(index.path, true);
    window.setTimeout(() => {
      const p = this.live().find((x) => x.index.path === index.path && x.el.offsetParent);
      if (p) {
        p.el.scrollIntoView({ block: 'start', behavior: 'smooth' });
        const find = p.el.querySelector('.res-find');
        if (find) find.focus();
      }
    }, 400);
  }
}

const SKY_VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() { vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5); gl_Position = vec4(aPos, 0.0, 1.0); }`;

const SKY_FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uImg;
uniform sampler2D uDir;
uniform sampler2D uMean;  // the picture blurred: the local mean colour
uniform vec4 uView;      // shown part of the picture: origin.xy, size.xy (picture uv, y down)
uniform vec4 uCrop;      // usable part of the picture: x0, y0, x1, y1
uniform float uAsp;      // picture width / height
uniform float uT;        // seconds, already multiplied by the speed
uniform float uCyc;      // seconds per flow cycle
uniform vec4 uVort[8];   uniform int uNV;   // x, y, radius, spin (rad/s, + = clockwise)
uniform vec3 uLight[24]; uniform int uNL;   // x, y, radius
uniform vec2 uWind[10];  uniform int uNW;   uniform vec2 uWindWS; // width, speed
uniform vec2 uHor[14];   uniform int uNH;
uniform vec3 uCyp[12];   uniform int uNC;   uniform float uCypBase;
uniform float uAmbient;  // a picture without a scene: a gentle drift everywhere
uniform vec4 uSph;       // a planet that turns: centre x, y, radius (height units), spin (rad/s); radius 0 = none
uniform vec4 uSphL;      // its light: direction xyz (x right, y up, z to the viewer), sharpness
uniform vec4 uSphB;      // the lit band its surface is read from: first longitude, width, fade (rad), ambient light
uniform vec2 uTwinkle;   // stars twinkle, diffuse glow shimmers
uniform float uPx;       // picture height in pixels
uniform sampler2D uShade; // the planet's light and colour, blurred inside its disc only

vec2 toP(vec2 uv) { return vec2(uv.x * uAsp, uv.y); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}

float ground(vec2 uv) {
  if (uNH < 2) return 0.0;
  float yh = uHor[0].y;
  for (int i = 0; i < 13; i++) {
    if (i + 1 >= uNH) break;
    vec2 a = uHor[i], b = uHor[i + 1];
    if (uv.x >= a.x) yh = mix(a.y, b.y, clamp((uv.x - a.x) / max(b.x - a.x, 1e-4), 0.0, 1.0));
  }
  return smoothstep(yh - 0.01, yh + 0.012, uv.y);
}

// 1 inside the cypress, widened by grow.
float cypress(vec2 uv, float grow) {
  if (uNC < 2 || uv.y < uCyp[0].x) return 0.0;
  vec2 c = vec2(uCyp[0].y, uCyp[0].z);
  for (int i = 0; i < 11; i++) {
    if (i + 1 >= uNC) break;
    vec3 a = uCyp[i], b = uCyp[i + 1];
    if (uv.y >= a.x) c = mix(a.yz, b.yz, clamp((uv.y - a.x) / max(b.x - a.x, 1e-4), 0.0, 1.0));
  }
  float hw = c.y + grow;
  return 1.0 - smoothstep(hw - 0.006, hw + 0.012, abs(uv.x - c.x));
}

// Where the paint goes, in picture-height units per second.
vec2 guide(vec2 uv) {
  vec2 P = toP(uv);
  vec2 v = vec2(0.0);
  for (int i = 0; i < 8; i++) {
    if (i >= uNV) break;
    vec4 V = uVort[i];
    vec2 d = P - toP(V.xy);
    float r = length(d);
    float R = V.z;
    float w = exp(-r * r / (R * R));
    v += vec2(-d.y, d.x) * V.w * w * (0.55 + 0.45 * R / (r + 0.3 * R));
  }
  if (uNW > 1) {
    float best = 1e3;
    vec2 tng = vec2(1.0, 0.0);
    for (int i = 0; i < 9; i++) {
      if (i + 1 >= uNW) break;
      vec2 a = toP(uWind[i]), b = toP(uWind[i + 1]);
      vec2 ab = b - a;
      float t = clamp(dot(P - a, ab) / dot(ab, ab), 0.0, 1.0);
      float dist = length(P - a - t * ab);
      if (dist < best) { best = dist; tng = normalize(ab); }
    }
    v += tng * uWindWS.y * smoothstep(uWindWS.x * 1.8, 0.0, best);
  }
  if (uAmbient > 0.0) {
    // Curl of a slow noise: swirling, never piling up.
    float e = 0.01;
    float nx = noise(P * 2.5 + vec2(e, 0.0)) - noise(P * 2.5 - vec2(e, 0.0));
    float ny = noise(P * 2.5 + vec2(0.0, e)) - noise(P * 2.5 - vec2(0.0, e));
    v += vec2(ny, -nx) / (2.0 * e) * uAmbient;
  }
  return v;
}

float shade(vec3 n) { return uSphB.w + (1.0 - uSphB.w) * pow(max(dot(n, uSphL.xyz), 0.0), uSphL.w); }

// The planet's surface at a longitude and latitude, relit as if it sat where the light is sdst.
vec3 surface(float lon, float lat, vec3 sdst, out vec3 mean) {
  vec3 n = vec3(cos(lat) * sin(lon), sin(lat), cos(lat) * cos(lon));
  vec2 p = toP(uSph.xy) + vec2(n.x, -n.y) * uSph.z;
  vec2 at = vec2(p.x / uAsp, p.y);
  vec3 k = min(sdst / max(texture2D(uShade, at).rgb, vec3(0.03)), vec3(4.0));
  mean = sdst;
  return texture2D(uImg, at).rgb * k;
}

void main() {
  vec2 uv = uView.xy + vUv * uView.zw;
  vec2 P = toP(uv);

  // Follow the strokes: project the guide onto the local stroke direction.
  vec2 g = guide(uv);
  vec4 dir = texture2D(uDir, uv);
  float ang = 0.5 * atan(dir.y * 2.0 - 1.0, dir.x * 2.0 - 1.0);
  vec2 o = vec2(cos(ang), sin(ang));
  vec2 v = mix(g, o * dot(o, g), 0.8 * dir.z);
  float sky = (1.0 - ground(uv)) * (1.0 - cypress(uv, 0.02));
  v *= sky;

  // Two phases half a cycle apart; a slow noise offsets the phase so no global pulse shows.
  float n = noise(P * 3.0) * 0.7;
  float c = uT / uCyc + n;
  float p1 = fract(c), p2 = fract(c + 0.5);
  vec2 d1 = v * (p1 - 0.5) * uCyc, d2 = v * (p2 - 0.5) * uCyc;
  vec2 s1 = uv - vec2(d1.x / uAsp, d1.y);
  vec2 s2 = uv - vec2(d2.x / uAsp, d2.y);

  // The cypress sways like a flame, more towards its tip.
  if (uNC > 1) {
    float tip = uCyp[0].x;
    float h = clamp((uCypBase - uv.y) / max(uCypBase - tip, 1e-3), 0.0, 1.0);
    float sway = sin(uT * 0.8 + uv.y * 7.0) * 0.0045 * h * h * cypress(uv, 0.03);
    s1.x -= sway; s2.x -= sway;
  }

  // Lights breathe: the halo grows and shrinks a little and brightens, each on its own beat.
  float glow = 0.0;
  for (int i = 0; i < 24; i++) {
    if (i >= uNL) break;
    vec3 L = uLight[i];
    float fi = float(i);
    float d = length(P - toP(L.xy));
    float halo = exp(-d * d / (L.z * L.z * 2.2));
    float beat = sin(uT * (0.45 + 0.13 * mod(fi * 7.0, 5.0)) + fi * 2.39);
    s1 = L.xy + (s1 - L.xy) * (1.0 - 0.035 * beat * halo);
    s2 = L.xy + (s2 - L.xy) * (1.0 - 0.035 * beat * halo);
    glow += halo * beat;
  }

  s1 = clamp(s1, uCrop.xy, uCrop.zw);
  s2 = clamp(s2, uCrop.xy, uCrop.zw);
  float w = 1.0 - abs(2.0 * p1 - 1.0);
  vec3 c1 = texture2D(uImg, s1).rgb, c2 = texture2D(uImg, s2).rgb;
  // Averaging two different samples washes out the strokes. Keep their contrast around the local
  // mean, but only as far as the two samples really differ (the still ground isn't sharpened).
  vec3 m = texture2D(uMean, uv).rgb;
  float apart = clamp(length(d1 - d2) / 0.012, 0.0, 1.0);
  float keep = mix(1.0, inversesqrt(w * w + (1.0 - w) * (1.0 - w)), apart);
  vec3 col = clamp(m + ((c1 - m) * w + (c2 - m) * (1.0 - w)) * keep, 0.0, 1.0);
  col *= 1.0 + 0.1 * glow;
  col += vec3(1.0, 0.85, 0.45) * 0.04 * max(glow, 0.0);

  float rho = uSph.z > 0.0 ? length(P - toP(uSph.xy)) / uSph.z : 9.0;
  if (uTwinkle.x + uTwinkle.y > 0.0) {
    // Stars are what stands above the local mean; each one twinkles on its own beat.
    float open = smoothstep(1.0, 1.02, rho);
    vec3 m0 = texture2D(uMean, uv).rgb;
    float star = max(dot(col - m0, vec3(0.3, 0.59, 0.11)), 0.0);
    vec2 q = P * uPx / 9.0;
    float tw = sin(uT * (0.9 + 2.4 * noise(q + 17.3)) + 18.85 * noise(q));
    col += star * uTwinkle.x * tw * open;
    col += m0 * uTwinkle.y * 2.0 * (noise(P * 3.0 + vec2(uT * 0.013, uT * 0.005)) - 0.5) * open;
  }
  if (rho < 1.0) {
    // The planet turns, the light stays: read the surface from the well-lit band, relit for here.
    vec2 d = (P - toP(uSph.xy)) / uSph.z;
    vec3 n = vec3(d.x, -d.y, sqrt(1.0 - rho * rho));
    float lat = asin(clamp(n.y, -1.0, 1.0)), lon = atan(n.x, n.z);
    float u = mod(lon + uSph.w * uT - uSphB.x, uSphB.y);
    float f = clamp(u / uSphB.z, 0.0, 1.0);
    vec3 sd = texture2D(uShade, uv).rgb;
    vec3 m1, m2;
    vec3 a1 = surface(uSphB.x + u, lat, sd, m1), a2 = surface(uSphB.x + u + uSphB.y, lat, sd, m2);
    vec3 mm = m1 * f + m2 * (1.0 - f);
    vec3 mc = mm + ((a1 - m1) * f + (a2 - m2) * (1.0 - f)) * inversesqrt(f * f + (1.0 - f) * (1.0 - f));
    col = mix(col, clamp(mc, 0.0, 1.0), smoothstep(1.0, 0.975, rho));
  }
  gl_FragColor = vec4(col, 1.0);
}`;

// A planet's light and colour: the picture blurred inside the disc only (the dark sky around it
// would darken the limb), as a small canvas.
function sphereShade(img, sph) {
  const W = Math.max(16, Math.round(img.naturalWidth / 8)), H = Math.max(16, Math.round(img.naturalHeight / 8));
  const layer = (fill) => {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.beginPath();
    x.arc(sph.at[0] * W, sph.at[1] * H, sph.r * H * 0.97, 0, Math.PI * 2);
    x.clip();
    fill(x);
    const b = document.createElement('canvas');
    b.width = W; b.height = H;
    const bx = b.getContext('2d');
    bx.filter = 'blur(3px)';
    bx.drawImage(c, 0, 0);
    return bx.getImageData(0, 0, W, H).data;
  };
  const a = layer((x) => x.drawImage(img, 0, 0, W, H));
  const m = layer((x) => { x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); });
  const out = document.createElement('canvas');
  out.width = W; out.height = H;
  const ox = out.getContext('2d');
  const d = ox.createImageData(W, H);
  for (let i = 0; i < d.data.length; i += 4) {
    const k = m[i] > 8 ? 255 / m[i] : 0;
    for (let c = 0; c < 3; c++) d.data[i + c] = Math.min(255, a[i + c] * k);
    d.data[i + 3] = 255;
  }
  ox.putImageData(d, 0, 0);
  return out;
}

// Stroke directions of a picture, as a texture: rg = doubled angle, b = how clear it is.
function strokeField(img) {
  const w = Math.max(16, Math.round(img.naturalWidth / 2));
  const h = Math.max(16, Math.round(img.naturalHeight / 2));
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(img, 0, 0, w, h);
  const px = cx.getImageData(0, 0, w, h).data;
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) lum[i] = 0.3 * px[i * 4] + 0.59 * px[i * 4 + 1] + 0.11 * px[i * 4 + 2];
  const at = (x, y) => lum[Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))];
  const xx = new Float32Array(w * h), xy = new Float32Array(w * h), yy = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx = at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x - 1, y) - at(x - 1, y + 1);
      const gy = at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1) - at(x - 1, y - 1) - 2 * at(x, y - 1) - at(x + 1, y - 1);
      const i = y * w + x;
      xx[i] = gx * gx; xy[i] = gx * gy; yy[i] = gy * gy;
    }
  }
  const blur = (a, r) => {
    const t = new Float32Array(w * h);
    for (let pass = 0; pass < 2; pass++) {
      const [src, dst, horiz] = pass ? [t, a, false] : [a, t, true];
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let s = 0, n = 0;
          for (let k = -r; k <= r; k++) {
            const X = horiz ? x + k : x, Y = horiz ? y : y + k;
            if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
            s += src[Y * w + X]; n++;
          }
          dst[y * w + x] = s / n;
        }
      }
    }
  };
  for (const a of [xx, xy, yy]) { blur(a, 4); blur(a, 4); }
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    // Gradient direction is 0.5·atan2(2xy, xx−yy); strokes run across it (+π/2), so the doubled angle turns by π.
    const a2 = Math.atan2(2 * xy[i], xx[i] - yy[i]) + Math.PI;
    const coh = Math.sqrt((xx[i] - yy[i]) ** 2 + 4 * xy[i] ** 2) / (xx[i] + yy[i] + 1e-3);
    out[i * 4] = Math.round((Math.cos(a2) * 0.5 + 0.5) * 255);
    out[i * 4 + 1] = Math.round((Math.sin(a2) * 0.5 + 0.5) * 255);
    out[i * 4 + 2] = Math.round(Math.min(1, coh) * 255);
    out[i * 4 + 3] = 255;
  }
  return { w, h, data: out };
}

class HomeSky {
  constructor(plugin) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.skies = new Map(); // leaf content element → sky
    this.t = 0; // one clock for all tabs, so the picture doesn't jump back when you switch
    this.pic = null; // the picture, decoded once: { path, promise }
    this.ignoreFocus = false; // tests only: keep running while Obsidian isn't the focused app
    this.motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const wake = () => this.update();
    this.wake = wake;
    const reset = () => this.reset();
    window.addEventListener('focus', wake);
    window.addEventListener('blur', wake);
    document.addEventListener('visibilitychange', wake);
    this.motion.addEventListener('change', reset);
    plugin.register(() => {
      window.removeEventListener('focus', wake);
      window.removeEventListener('blur', wake);
      document.removeEventListener('visibilitychange', wake);
      this.motion.removeEventListener('change', reset);
      this.clear();
    });
    for (const ev of ['layout-change', 'active-leaf-change', 'file-open', 'resize']) plugin.registerEvent(this.app.workspace.on(ev, wake));
    plugin.registerEvent(this.app.metadataCache.on('changed', wake)); // background: false in a note's properties
  }

  get settings() { return this.plugin.settings; }

  picturePath() {
    return normalizePath(this.settings.homeBgPicture || `${this.app.vault.configDir}/home-bg/moon.jpg`);
  }

  // Called after Home's block is drawn into a tab.
  attach() {
    this.update();
  }

  // 'home', 'note', or '' (no background) for a markdown tab.
  kind(leaf) {
    const el = leaf.view.containerEl;
    if (!this.settings.homeBg || !el.isConnected) return '';
    if (el.querySelector('.toc.is-home')) return 'home';
    if (!this.settings.noteBg || !leaf.view.file) return '';
    const fm = (this.app.metadataCache.getFileCache(leaf.view.file) || {}).frontmatter || {};
    return fm.background === false || fm.background === 'none' ? '' : 'note';
  }

  create(leafEl, kind) {
    const host = leafEl.querySelector(':scope > .view-content');
    const layer = createDiv({ cls: ['home-sky', `is-${kind}`], attr: { 'aria-hidden': 'true' } });
    host.prepend(layer);
    leafEl.addClass('has-home-sky');
    const sky = { leafEl, layer, kind, raf: 0, last: 0, frames: 0 };
    sky.ready = this.load(sky).catch((e) => console.warn('course-index: Home background', e));
    sky.size = new ResizeObserver(() => { sky.sized = false; if (!sky.raf) this.draw(sky); });
    sky.size.observe(layer);
    return sky;
  }

  // The picture, its scene and the textures made from it, shared by all tabs.
  picture() {
    const path = this.picturePath();
    if (this.pic && this.pic.path === path) return this.pic.promise;
    const promise = (async () => {
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(path))) throw new Error(`no picture at ${path}`);
      let scene = {};
      const json = path.replace(/\.[^./]+$/, '.json');
      if (await adapter.exists(json)) {
        try { scene = JSON.parse(await adapter.read(json)); } catch (e) { console.warn('course-index: Home background scene', e); }
      }
      const url = adapter.getResourcePath(path);
      const img = new Image();
      img.src = url;
      await img.decode();
      const small = document.createElement('canvas');
      small.width = Math.max(8, Math.round(img.naturalWidth / 24));
      small.height = Math.max(8, Math.round(img.naturalHeight / 24));
      const sc = small.getContext('2d');
      sc.filter = 'blur(1px)';
      sc.drawImage(img, 0, 0, small.width, small.height);
      const flows = (scene.vortices || []).length || ((scene.wind || {}).path || []).length || !(scene.sphere || scene.twinkle);
      const field = flows ? strokeField(img) : { w: 1, h: 1, data: new Uint8Array([128, 128, 0, 255]) };
      const shade = scene.sphere ? sphereShade(img, scene.sphere) : small;
      return { url, img, scene, small, field, shade };
    })();
    promise.catch(() => { if (this.pic && this.pic.promise === promise) this.pic = null; });
    this.pic = { path, promise };
    return promise;
  }

  async load(sky) {
    const { url, img, scene } = await this.picture();
    if (!sky.layer.isConnected) return;
    sky.scene = scene;
    sky.img = img;
    sky.crop = scene.crop || [0, 0, 1, 1];
    sky.focus = scene.focus || [0.5, 0.5];
    // How much the veil hides, in the middle and at the edges: a dark photo needs less than a bright
    // painting, and a page of text more than Home. A note's veil defaults to the stylesheet's.
    const veil = (sky.kind === 'home' ? scene.veil : scene.noteVeil) || {};
    for (const theme of ['dark', 'light']) {
      const v = veil[theme];
      if (!Array.isArray(v)) continue;
      sky.layer.style.setProperty(`--sky-veil-${theme}`, `${v[0]}%`);
      sky.layer.style.setProperty(`--sky-edge-${theme}`, `${v[1]}%`);
    }
    // Still picture: reduced motion, or no WebGL.
    const still = () => {
      const [x, y] = sky.focus;
      sky.layer.style.backgroundImage = `url("${url}")`;
      sky.layer.style.backgroundPosition = `${x * 100}% ${y * 100}%`;
      sky.layer.addClass('is-still');
    };
    if (this.motion.matches) return still();
    const canvas = sky.layer.createEl('canvas');
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'low-power' });
    if (!gl) { canvas.remove(); return still(); }
    try { this.setup(sky, gl, await this.picture()); } catch (e) { canvas.remove(); console.warn('course-index: Home background', e); return still(); }
    sky.canvas = canvas;
    sky.layer.prepend(canvas);
    this.draw(sky);
    this.update();
  }

  setup(sky, gl, { img, scene, small, field, shade }) {
    const shader = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, shader(gl.VERTEX_SHADER, SKY_VERT));
    gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, SKY_FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    const texture = (unit, fill) => {
      const t = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, t);
      fill();
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    };
    texture(0, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img));
    texture(1, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, field.w, field.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, field.data));
    texture(2, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, small));
    const u = (n) => gl.getUniformLocation(prog, n);
    gl.uniform1i(u('uImg'), 0);
    gl.uniform1i(u('uDir'), 1);
    gl.uniform1i(u('uMean'), 2);
    gl.uniform1f(u('uAsp'), img.naturalWidth / img.naturalHeight);
    gl.uniform1f(u('uCyc'), 5);
    gl.uniform4fv(u('uCrop'), sky.crop);
    const list = (name, count, rows, size, max) => {
      const r = (rows || []).slice(0, max);
      gl.uniform1i(u(count), r.length);
      if (r.length) gl[`uniform${size}fv`](u(name), new Float32Array(r.flat()));
    };
    list('uVort', 'uNV', (scene.vortices || []).map((v) => [...v.at, v.r, v.spin]), 4, 8);
    list('uLight', 'uNL', (scene.lights || []).map((l) => [...l.at, l.r]), 3, 24);
    const wind = scene.wind || {};
    list('uWind', 'uNW', wind.path, 2, 10);
    gl.uniform2f(u('uWindWS'), wind.width || 0.05, wind.speed || 0);
    list('uHor', 'uNH', scene.horizon, 2, 14);
    const cyp = scene.cypress || {};
    list('uCyp', 'uNC', cyp.rows, 3, 12);
    gl.uniform1f(u('uCypBase'), cyp.base || 1);
    const sph = scene.sphere;
    gl.uniform1f(u('uAmbient'), (scene.vortices || []).length || (wind.path || []).length || sph || scene.twinkle ? 0 : 0.004);
    if (sph) {
      const L = sph.light || [-1, 0, 0];
      const len = Math.hypot(...L) || 1;
      const R = Math.PI / 180;
      const band = sph.band || [-70, -35];
      gl.uniform4f(u('uSph'), sph.at[0], sph.at[1], sph.r, sph.spin ?? 0.005);
      gl.uniform4f(u('uSphL'), L[0] / len, L[1] / len, L[2] / len, sph.sharpness || 1);
      gl.uniform4f(u('uSphB'), band[0] * R, (band[1] - band[0]) * R, (sph.fade || 7) * R, sph.ambient ?? 0.04);
    }
    gl.uniform1i(u('uShade'), 3);
    texture(3, () => gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, shade));
    gl.uniform2f(u('uTwinkle'), scene.twinkle || 0, scene.glow || 0);
    gl.uniform1f(u('uPx'), img.naturalHeight);
    sky.gl = gl;
    sky.u = { view: u('uView'), t: u('uT') };
  }

  // Cover-crop around the focus point, never stretched.
  view(sky, w, h) {
    const [x0, y0, x1, y1] = sky.crop;
    const pa = (sky.img.naturalWidth * (x1 - x0)) / (sky.img.naturalHeight * (y1 - y0));
    const va = w / h;
    let sw = x1 - x0, sh = y1 - y0;
    if (va > pa) sh = (sw * sky.img.naturalWidth) / va / sky.img.naturalHeight;
    else sw = (sh * sky.img.naturalHeight * va) / sky.img.naturalWidth;
    const ox = Math.min(Math.max(sky.focus[0] - sw / 2, x0), x1 - sw);
    const oy = Math.min(Math.max(sky.focus[1] - sh / 2, y0), y1 - sh);
    return [ox, oy, sw, sh];
  }

  draw(sky) {
    const gl = sky.gl;
    if (!gl || !sky.canvas || gl.isContextLost()) return;
    const w = sky.layer.clientWidth, h = sky.layer.clientHeight;
    if (!w || !h) return;
    if (!sky.sized) {
      sky.box = this.view(sky, w, h);
      // No finer than the picture itself, and at most about 1.5 million pixels.
      const scale = Math.min(window.devicePixelRatio || 1, Math.sqrt(1.5e6 / (w * h)), Math.max(0.35, (sky.box[2] * sky.img.naturalWidth * 1.15) / w));
      sky.canvas.width = Math.round(w * scale);
      sky.canvas.height = Math.round(h * scale);
      gl.viewport(0, 0, sky.canvas.width, sky.canvas.height);
      gl.uniform4fv(sky.u.view, sky.box);
      sky.sized = true;
    }
    gl.uniform1f(sky.u.t, this.t);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    sky.frames++;
  }

  // Only the tab you're working in moves; other visible ones keep their last frame.
  running(sky, active) {
    return !!sky.gl && !this.motion.matches && (this.skies.size === 1 || sky.leafEl === active)
      && document.visibilityState === 'visible' && (this.ignoreFocus || document.hasFocus());
  }

  // Every visible markdown tab in the main area that should have a background gets one; tabs
  // that are hidden or shouldn't have one lose theirs (and free their WebGL context).
  update() {
    const want = new Map();
    const root = this.app.workspace.rootSplit;
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const el = leaf.view.containerEl;
      if (el.offsetParent === null || leaf.getRoot() !== root) continue;
      const k = this.kind(leaf);
      if (k) want.set(el, k);
    }
    for (const sky of [...this.skies.values()]) if (want.get(sky.leafEl) !== sky.kind) this.destroy(sky);
    for (const [el, k] of want) if (!this.skies.has(el)) this.skies.set(el, this.create(el, k));
    const recent = this.app.workspace.getMostRecentLeaf();
    const active = recent && recent.view && recent.view.containerEl;
    for (const sky of this.skies.values()) {
      if (this.running(sky, active)) this.start(sky);
      else { this.stop(sky); if (!sky.sized) this.draw(sky); }
    }
  }

  // About 30 frames a second. A timer between frames, so the page isn't woken on every
  // screen refresh (up to 120 a second) only to skip it.
  start(sky) {
    if (sky.raf) return;
    sky.last = performance.now();
    let n = 0;
    const tick = (now) => {
      this.t += (Math.min(now - sky.last, 100) / 1000) * (Number(this.settings.homeBgSpeed) || 1);
      sky.last = now;
      this.draw(sky);
      if (++n % 30 === 0) { this.update(); if (!sky.raf) return; } // once a second: still Home, still on screen?
      sky.timer = window.setTimeout(() => { sky.timer = 0; sky.raf = requestAnimationFrame(tick); }, 1000 / 30 - 8);
    };
    sky.raf = requestAnimationFrame(tick);
  }

  stop(sky) {
    if (sky.raf) cancelAnimationFrame(sky.raf);
    if (sky.timer) window.clearTimeout(sky.timer);
    sky.raf = 0;
    sky.timer = 0;
  }

  destroy(sky) {
    this.stop(sky);
    if (sky.size) sky.size.disconnect();
    const lose = sky.gl && sky.gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
    sky.gl = null;
    sky.layer.remove();
    sky.leafEl.removeClass('has-home-sky');
    this.skies.delete(sky.leafEl);
  }

  clear() {
    for (const sky of [...this.skies.values()]) this.destroy(sky);
  }

  // Settings changed: draw again from scratch.
  reset() {
    this.clear();
    this.pic = null;
    this.plugin.refreshCards();
    this.update();
  }
}

class CourseIndexSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();
    containerEl.empty();
    containerEl.createEl('p', {
      text: '在课程索引笔记里放一个 ```course-index``` 代码块，会显示「更新资料」和「生成笔记」两个按钮。命令面板里也有这两个命令（只对名字里有 index 或含这个代码块的笔记可用）。',
    });
    containerEl.createEl('h3', { text: '主题' });
    new Setting(containerEl)
      .setName('自动归档新笔记')
      .setDesc('在主题文件夹（或打开主题笔记时在默认位置）新建的空笔记，自动移到这个主题的 notes 文件夹。')
      .addToggle((t) => t.setValue(s.autoArchive).onChange(async (v) => { s.autoArchive = v; await save(); }));
    new Setting(containerEl)
      .setName('用 Claude 识别添加的文件')
      .setDesc('读前两页，判断是课件、练习、答案还是其他，以及第几讲。每次几百 tokens。关掉就只看文件名。')
      .addToggle((t) => t.setValue(s.identify).onChange(async (v) => { s.identify = v; await save(); }));
    new Setting(containerEl)
      .setName('识别用的模型')
      .addDropdown((d) => {
        addModelOptions(this.app, d, s.identifyModel);
        d.setValue(s.identifyModel).onChange(async (v) => { s.identifyModel = v; await save(); });
      });
    new Setting(containerEl)
      .setName('添加课件后询问是否生成笔记')
      .setDesc('弹出生成窗口（带 token 估算），点「生成」才会调用 Claude。')
      .addToggle((t) => t.setValue(s.offerNotes).onChange(async (v) => { s.offerNotes = v; await save(); }));
    containerEl.createEl('h3', { text: '课程索引' });
    new Setting(containerEl)
      .setName('资料的扩展名')
      .setDesc('用逗号分隔。PDF 会嵌进索引，其他只放链接。')
      .addText((t) => t.setValue(s.extensions).onChange(async (v) => { s.extensions = v; await save(); }));
    new Setting(containerEl)
      .setName('嵌入 PDF 的高度')
      .addText((t) => t.setValue(String(s.embedHeight)).onChange(async (v) => { s.embedHeight = Number(v) || 600; await save(); }));
    new Setting(containerEl)
      .setName('默认模型')
      .addDropdown((d) => {
        addModelOptions(this.app, d, s.model);
        d.setValue(s.model).onChange(async (v) => { s.model = v; await save(); });
      });
    new Setting(containerEl)
      .setName('每讲最多发给 Claude 的字符数')
      .setDesc('超过的幻灯片会被截掉，防止一次用掉太多 token。')
      .addText((t) => t.setValue(String(s.maxChars)).onChange(async (v) => { s.maxChars = Number(v) || 150000; await save(); }));
    containerEl.createEl('h3', { text: '主页背景' });
    const reset = () => this.plugin.sky.reset();
    new Setting(containerEl)
      .setName('动画背景')
      .setDesc('主页后面放一幅会动的画。只在能看见的时候才动；系统设置了「减弱动态效果」时只显示静止的画。')
      .addToggle((t) => t.setValue(s.homeBg).onChange(async (v) => { s.homeBg = v; await save(); reset(); }));
    new Setting(containerEl)
      .setName('其他笔记也显示')
      .setDesc('所有笔记后面都放这幅画，文字下面的遮罩更深一些。命令「显示/隐藏笔记背景」可以随时切换；某篇笔记不想要，就在属性里写 background: false。只有正在用的那个标签页会动。')
      .addToggle((t) => t.setValue(!!s.noteBg).onChange(async (v) => { s.noteBg = v; await save(); this.plugin.sky.update(); }));
    new Setting(containerEl)
      .setName('速度')
      .addSlider((sl) => sl.setLimits(0.25, 2, 0.25).setValue(Number(s.homeBgSpeed) || 1).setDynamicTooltip()
        .onChange(async (v) => { s.homeBgSpeed = v; await save(); }));
    new Setting(containerEl)
      .setName('画')
      .setDesc(`库里的图片路径，空着就用 ${this.app.vault.configDir}/home-bg/moon.jpg。同名的 .json 文件写着画里东西的位置（月亮、漩涡、星星……）；没有它，整幅画只轻轻流动。`)
      .addText((t) => t.setPlaceholder(`${this.app.vault.configDir}/home-bg/moon.jpg`).setValue(s.homeBgPicture)
        .onChange(async (v) => { s.homeBgPicture = v.trim(); await save(); window.clearTimeout(this.skyTimer); this.skyTimer = window.setTimeout(reset, 800); }));
  }
}

module.exports = CourseIndexPlugin;
Object.assign(module.exports, {
  HomeSky, strokeField, SKY_FRAG,
  isHubBlock, isHubDoc, plainText, dayOf, parseIssue, spineTitle, spineTint, departmentGroups, sourceGroups, aboutText,
  sectionRange, lectureTable, topicTemplate, planTopic, numberIn, guessKind, pageRanges, planConvert, ownContent, identifyPrompt, parseIdentify, isTopicDoc, frontMatter, childEntries, hiddenLines, childrenText, readChildren, writeChildren, childEdits, addChild, takeStatus, isoWeek, areaTemplate,
  lectureOf, splitRow, findTable, linksIn, planUpdate, planSetNote, isEmptyBody, finishNote, courseOf, notesPrompt, estimateTokens,
  sourceList, parseSource, sourceValue, splitNote, hashOf, updatePrompt, cleanBody,
  NOTES_SYSTEM_PROMPT, UPDATE_SYSTEM_PROMPT, regulationText, pageText, textVersionPath, textVersionPages, localPageSection, pageChunks,
});
