'use strict';

// 运行代码 — a ▶ button on python / shell code blocks.
//
// ▶ runs the block with the configured Python (your virtualenv) in the note's
// folder and writes the result into the note, right under the block:
//   > [!output]+ 运行结果 · 0.4 s
//   > ```text
//   > …stdout and stderr…
//   > ```
//   > ![[Perception run1-1.png]]
// Running again replaces that callout. matplotlib figures (plt.show(), or
// anything still open at the end) are saved next to the note's attachments and
// embedded. Blocks inside callouts work too; the output goes into the same
// callout. 「iTerm」 runs the block in a new iTerm2 window instead, for
// input(), long jobs and interactive plot windows.
//
// Plain CommonJS so it runs without a build step.

const obsidian = require('obsidian');
const { Plugin, PluginSettingTab, Setting, Notice, MarkdownView, TFile, setIcon, editorInfoField } = obsidian;
const { ViewPlugin, Decoration, WidgetType } = require('@codemirror/view');

const DEFAULT_SETTINGS = {
  python: '', shell: '/bin/zsh', terminal: 'iTerm', maxLines: 200, dpi: 110, autoPlots: true,
};
const PYTHON_CANDIDATES = ['~/Downloads/myenv/bin/python', '~/env3.10/bin/python', '/opt/homebrew/bin/python3', '/usr/bin/python3'];
const LANGS = { python: 'python', py: 'python', python3: 'python', bash: 'shell', sh: 'shell', zsh: 'shell', shell: 'shell' };

// ---------------------------------------------------------------------------
// Blocks in the note (pure functions, no Obsidian APIs)

const FENCE_RE = /^((?:[ \t]*>[ \t]?)*[ \t]*)(`{3,}|~{3,})[ \t]*([\w+-]*)/;

const strip = (line, prefix) => {
  if (line.startsWith(prefix)) return line.slice(prefix.length);
  if (line.trimEnd() === prefix.trimEnd()) return '';
  return line;
};

// Fenced code blocks: { start, end (closing fence line), prefix, lang, kind, code }.
// prefix is what each line starts with: indentation and callout "> " markers.
function findBlocks(doc) {
  const lines = doc.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_RE.exec(lines[i]);
    if (!m) continue;
    const [, prefix, fence, lang] = m;
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const s = strip(lines[j], prefix);
      if (s === lines[j] && prefix.trim() && !lines[j].startsWith(prefix.trimEnd())) break; // left the callout
      if (new RegExp(`^${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`).test(s)) {
        end = j;
        break;
      }
    }
    if (end < 0) continue;
    const code = lines.slice(i + 1, end).map((l) => strip(l, prefix)).join('\n');
    out.push({ start: i, end, prefix, lang: lang.toLowerCase(), kind: LANGS[lang.toLowerCase()] || null, code });
    i = end;
  }
  return out;
}

// The block with this code, nearest to `hint` (a line number) when it appears twice.
function locate(blocks, code, hint) {
  const same = blocks.filter((b) => b.code.trimEnd() === code.trimEnd());
  if (!same.length) return null;
  return same.reduce((a, b) => (Math.abs(b.start - hint) < Math.abs(a.start - hint) ? b : a));
}

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

// Callout lines for a run's result.
function outputLines({ out, code, seconds, figures, maxLines }) {
  let lines = out.replace(ANSI_RE, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  if (lines.length === 1 && !lines[0]) lines = [];
  if (lines.length > maxLines) lines = [...lines.slice(0, maxLines), `… 还有 ${lines.length - maxLines} 行没显示`];
  const time = seconds < 10 ? seconds.toFixed(1) : Math.round(seconds);
  const head = code === 0 ? `> [!output]+ 运行结果 · ${time} s`
    : `> [!output|error]+ ${typeof code === 'string' ? code : `运行出错（exit ${code}）`} · ${time} s`;
  const res = [head];
  if (lines.length) {
    const longest = Math.max(2, ...lines.map((l) => (l.match(/`+/g) || []).reduce((n, r) => Math.max(n, r.length), 0)));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    res.push(`> ${fence}text`, ...lines.map((l) => (l ? `> ${l}` : '>')), `> ${fence}`);
  } else if (!figures.length) res.push('> （没有输出）');
  for (const f of figures) res.push(`> ![[${f}]]`);
  return res;
}

// Replace the output callout under a block (or add one): { from, to, insert } on the doc.
function planOutput(doc, block, lines) {
  const all = doc.split('\n');
  const offset = (line) => all.slice(0, line).reduce((n, l) => n + l.length + 1, 0);
  const from = offset(block.end) + all[block.end].length;
  const blank = block.prefix.trimEnd();
  let last = block.end;
  let i = block.end + 1;
  if (i < all.length && !strip(all[i], block.prefix).trim() && all[i].trimEnd() === blank) i++;
  if (i < all.length && /^> \[!output[|\]]/.test(strip(all[i], block.prefix))) {
    last = i;
    while (last + 1 < all.length && all[last + 1].startsWith(block.prefix + '>')) last++;
  }
  const to = last === block.end ? from : offset(last) + all[last].length;
  const insert = '\n' + blank + '\n' + lines.map((l) => block.prefix + l).join('\n');
  return { from, to, insert };
}

// ---------------------------------------------------------------------------
// Plot blocks that may run without a click (pure functions)
//
// When an AI writes a matplotlib block into a note, the plugin runs it once so
// the figure appears. Only plain plotting code qualifies: imports from a short
// list of maths/plotting libraries, and nothing that touches files, the
// system or the network. Anything else waits for the 运行 button.

const PLOT_MODULES = /^(numpy|matplotlib|math|cmath|scipy|sympy|random|itertools|functools|statistics|fractions|decimal|collections)(\.|$)/;
const PLOT_FORBIDDEN = [
  /\b(open|exec|eval|compile|__import__|input|breakpoint|globals|locals|vars|getattr|setattr|delattr)\s*\(/,
  /\b(os|sys|subprocess|shutil|socket|pathlib|requests|urllib|http|ctypes|pickle|importlib|builtins)\b/,
  /\bsavefig\b|\.to_csv\b|\.write\b/,
  /\b(np|numpy)\.(load|save|savez\w*|savetxt|loadtxt|genfromtxt|fromfile|memmap|tofile)\b/,
  /__\w+__/,
];

function isPlotSafe(code) {
  const src = String(code);
  if (!/\bmatplotlib\b|\bplt\./.test(src)) return false;
  for (const line of src.split('\n')) {
    const l = line.replace(/#.*$/, '').trim();
    let m;
    if ((m = /^import\s+(.+)$/.exec(l))) {
      for (const part of m[1].split(',')) if (!PLOT_MODULES.test(part.trim().split(/\s+/)[0])) return false;
    } else if ((m = /^from\s+(\S+)\s+import\b/.exec(l))) {
      if (!PLOT_MODULES.test(m[1])) return false;
    } else if (/\bimport\b/.test(l)) return false;
  }
  const noStrings = src.replace(/#.*$/gm, '');
  return !PLOT_FORBIDDEN.some((re) => re.test(noStrings));
}

// Is there already an output callout under this block?
function hasOutput(doc, block) {
  const all = doc.split('\n');
  let i = block.end + 1;
  if (i < all.length && !strip(all[i], block.prefix).trim()) i++;
  return i < all.length && /^> \[!output[|\]]/.test(strip(all[i], block.prefix));
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const appleQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// Runs the user's file with figures redirected to PNGs; argv: code, figure prefix, dpi.
const RUNNER = `import os, sys, runpy, traceback
code_path, fig_prefix, dpi = sys.argv[1], sys.argv[2], int(sys.argv[3])
sys.argv = [code_path]
sys.path.insert(0, os.getcwd())
os.environ['MPLBACKEND'] = 'Agg'
saved = []

def save_figures(*args, **kwargs):
    plt = sys.modules.get('matplotlib.pyplot')
    if plt is None:
        return
    for n in plt.get_fignums():
        path = '%s-%d.png' % (fig_prefix, len(saved) + 1)
        plt.figure(n).savefig(path, dpi=dpi, bbox_inches='tight')
        saved.append(path)
    plt.close('all')

if 'matplotlib' in open(code_path, encoding='utf-8').read():
    try:
        import matplotlib.pyplot
        matplotlib.pyplot.show = save_figures
    except Exception:
        pass
try:
    runpy.run_path(code_path, run_name='__main__')
except SystemExit:
    raise
except BaseException:
    # Only the frames from the block itself, not this runner's.
    kind, value, tb = sys.exc_info()
    while tb is not None and tb.tb_frame.f_code.co_filename != code_path:
        tb = tb.tb_next
    traceback.print_exception(kind, value, tb)
    sys.exit(1)
finally:
    save_figures()
`;

// ---------------------------------------------------------------------------
// Plugin

class CodeRunnerPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.running = new Map(); // key → { child, started, buttons:Set }

    // Reading view, and code blocks inside rendered callouts in Live Preview.
    this.registerMarkdownPostProcessor((el, ctx) => {
      for (const code of el.querySelectorAll('pre > code')) {
        const lang = [...code.classList].map((c) => c.replace(/^language-/, '')).find((c) => LANGS[c]);
        if (!lang) continue;
        const pre = code.parentElement;
        if (pre.parentElement.querySelector(':scope > .code-runner-bar')) continue;
        const hint = (ctx.getSectionInfo(el) || {}).lineStart || 0;
        const bar = createDiv({ cls: 'code-runner-bar' });
        pre.insertAdjacentElement('afterend', bar);
        this.buildBar(bar, () => ({ path: ctx.sourcePath, code: code.textContent, hint }));
      }
    });

    // Live Preview: a bar on the opening fence line of top-level blocks.
    const plugin = this;
    class RunWidget extends WidgetType {
      constructor(line) {
        super();
        this.line = line;
      }
      eq(o) { return o.line === this.line; }
      toDOM(view) {
        const bar = createSpan({ cls: 'code-runner-bar is-inline' });
        plugin.buildBar(bar, () => {
          const info = view.state.field(editorInfoField, false);
          const doc = view.state.doc.toString();
          const at = view.state.doc.lineAt(view.posAtDOM(bar)).number - 1;
          const block = findBlocks(doc).find((b) => b.start === at);
          return block && info && info.file ? { path: info.file.path, code: block.code, hint: at } : null;
        });
        return bar;
      }
      ignoreEvent() { return true; }
    }
    const build = (view) => {
      const ranges = [];
      const doc = view.state.doc;
      for (const b of findBlocks(doc.toString())) {
        if (!b.kind) continue;
        const line = doc.line(b.start + 1);
        if (line.to < view.viewport.from || line.from > view.viewport.to) continue;
        ranges.push(Decoration.widget({ widget: new RunWidget(b.start), side: 1 }).range(line.to));
      }
      return Decoration.set(ranges);
    };
    this.registerEditorExtension(ViewPlugin.fromClass(class {
      constructor(view) { this.decorations = build(view); }
      update(u) { if (u.docChanged || u.viewportChanged) this.decorations = build(u.view); }
    }, { decorations: (v) => v.decorations }));

    this.addCommand({
      id: 'run-block',
      name: '运行光标所在的代码块',
      editorCheckCallback: (checking, editor, view) => {
        const at = editor.getCursor().line;
        const block = findBlocks(editor.getValue()).find((b) => b.kind && b.start <= at && at <= b.end);
        if (!block || !view.file) return false;
        if (!checking) this.run({ path: view.file.path, code: block.code, hint: block.start });
        return true;
      },
    });
    this.addCommand({
      id: 'run-plots',
      name: '运行这篇笔记里还没出图的画图代码',
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f || f.extension !== 'md') return false;
        if (!checking) this.runPlots(f, { manual: true });
        return true;
      },
    });
    this.addSettingTab(new CodeRunnerSettingTab(this.app, this));
  }

  // Run the python plot blocks of a note that have no output yet. Other plugins
  // call this after an AI wrote into the note. Only isPlotSafe blocks run on
  // their own; with manual: true (the command) every plot block without output runs.
  async runPlots(file, { manual = false } = {}) {
    if (!(file instanceof TFile) || (!manual && !this.settings.autoPlots)) return 0;
    const doc = await this.currentText(file);
    const todo = findBlocks(doc).filter((b) => b.kind === 'python' && /\bmatplotlib\b|\bplt\./.test(b.code) && !hasOutput(doc, b));
    const skipped = todo.filter((b) => !manual && !isPlotSafe(b.code)).length;
    let n = 0;
    for (const b of todo) {
      if (!manual && !isPlotSafe(b.code)) continue;
      await this.run({ path: file.path, code: b.code, hint: b.start });
      n++;
    }
    if (n || skipped) new Notice(`画好了 ${n} 张图` + (skipped ? `；${skipped} 个代码块不只是画图，没有自动运行，需要的话点「运行」` : ''), 6000);
    return n;
  }

  onunload() {
    for (const r of this.running.values()) r.child.kill();
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // ▶ and iTerm buttons; `target()` says which block they belong to at click time.
  buildBar(bar, target) {
    bar.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    const run = bar.createEl('button', { cls: 'code-runner-run' });
    const term = bar.createEl('button', { cls: 'code-runner-term', attr: { 'aria-label': `在 ${this.settings.terminal} 里运行` } });
    setIcon(term, 'square-terminal');
    term.createSpan({ text: this.settings.terminal });
    const show = () => {
      const t = target();
      const r = t && this.running.get(this.key(t));
      run.empty();
      setIcon(run, r ? 'square' : 'play');
      run.createSpan({ text: r ? `停止 · ${Math.round((Date.now() - r.started) / 1000)} s` : '运行' });
      run.toggleClass('is-running', !!r);
    };
    bar.refresh = show;
    show();
    run.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const t = target();
      if (!t) return new Notice('找不到这个代码块');
      const r = this.running.get(this.key(t));
      if (r) r.child.kill();
      else this.run(t, bar);
    });
    term.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const t = target();
      if (t) this.runInTerminal(t);
    });
  }

  key(t) {
    return t.path + '\n' + t.code.trimEnd();
  }

  pythonBin() {
    const fs = require('fs');
    const os = require('os');
    const own = this.settings.python.trim();
    for (const p of own ? [own] : PYTHON_CANDIDATES) {
      const full = p.replace(/^~(?=\/)/, os.homedir());
      if (fs.existsSync(full)) return full;
    }
    return null;
  }

  // The block's code in a temp file; returns the command to run it.
  prepare(t, kind) {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = path.join(os.tmpdir(), 'obsidian-code-runner');
    fs.mkdirSync(dir, { recursive: true });
    const name = 'block-' + require('crypto').createHash('md5').update(this.key(t)).digest('hex').slice(0, 8);
    const file = path.join(dir, name + (kind === 'python' ? '.py' : '.sh'));
    fs.writeFileSync(file, t.code + '\n');
    if (kind === 'python') fs.writeFileSync(path.join(dir, 'runner.py'), RUNNER);
    return { dir, file };
  }

  blockFor(t, doc) {
    const block = locate(findBlocks(doc), t.code, t.hint);
    return block && block.kind ? block : null;
  }

  async run(t, bar) {
    const fs = require('fs');
    const path = require('path');
    const { spawn } = require('child_process');
    const file = this.app.vault.getAbstractFileByPath(t.path);
    if (!(file instanceof TFile)) return;
    const block = this.blockFor(t, await this.currentText(file));
    if (!block) return new Notice('找不到这个代码块');
    const base = this.app.vault.adapter.getBasePath();
    const cwd = path.join(base, file.parent.path);
    const { dir, file: script } = this.prepare(t, block.kind);

    let cmd;
    let args;
    let figPrefix = null;
    if (block.kind === 'python') {
      cmd = this.pythonBin();
      if (!cmd) return new Notice('找不到 Python：请在「设置 → 运行代码」里填写虚拟环境里 python 的路径');
      // Figures go to the attachment folder as "<note> run<k>-<n>.png", k = which python block.
      const k = findBlocks(await this.currentText(file)).filter((b) => b.kind === 'python').findIndex((b) => b.start === block.start) + 1;
      const figDir = await this.figureFolder(file);
      fs.mkdirSync(path.join(base, figDir), { recursive: true });
      figPrefix = path.join(base, figDir, `${file.basename} run${k}`);
      for (const f of fs.readdirSync(path.join(base, figDir))) {
        if (new RegExp(`^${escapeRe(path.basename(figPrefix))}-\\d+\\.png$`).test(f)) fs.unlinkSync(path.join(base, figDir, f));
      }
      args = ['-u', path.join(dir, 'runner.py'), script, figPrefix, String(this.settings.dpi)];
    } else {
      cmd = block.lang === 'bash' ? '/bin/bash' : this.settings.shell;
      args = [script];
    }

    const binDir = block.kind === 'python' ? path.dirname(cmd) : '';
    const env = Object.assign({}, process.env, {
      PATH: [binDir, '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || ''].filter(Boolean).join(':'),
      PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', MPLBACKEND: 'Agg',
    });
    if (block.kind === 'python') env.VIRTUAL_ENV = path.dirname(binDir);
    const child = spawn(cmd, args, { cwd, env });
    child.stdin.end();
    const key = this.key(t);
    const r = { child, started: Date.now() };
    this.running.set(key, r);
    const tick = window.setInterval(() => bar && bar.refresh && bar.refresh(), 1000);
    if (bar && bar.refresh) bar.refresh();

    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const code = await new Promise((resolve) => {
      child.on('error', (e) => {
        out += String(e.message);
        resolve(-1);
      });
      child.on('close', (c, signal) => resolve(signal ? '已停止' : c));
    });
    window.clearInterval(tick);
    this.running.delete(key);
    if (bar && bar.refresh) bar.refresh();

    const seconds = (Date.now() - r.started) / 1000;
    out = out.split(script).join('代码块');
    let figures = [];
    if (figPrefix) {
      const folder = path.dirname(figPrefix);
      figures = fs.readdirSync(folder)
        .filter((f) => f.startsWith(path.basename(figPrefix) + '-') && f.endsWith('.png'))
        .sort((a, b) => Number(/-(\d+)\.png$/.exec(a)[1]) - Number(/-(\d+)\.png$/.exec(b)[1]));
    }
    const lines = outputLines({ out, code, seconds, figures, maxLines: this.settings.maxLines });
    await this.writeOutput(file, t, lines);
  }

  // The note's text as the editor has it (it may not be saved yet).
  async currentText(file) {
    const view = this.openView(file);
    return view ? view.editor.getValue() : this.app.vault.read(file);
  }

  openView(file) {
    let found = null;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (!found && leaf.view instanceof MarkdownView && leaf.view.file === file) found = leaf.view;
    });
    return found;
  }

  async writeOutput(file, t, lines) {
    const view = this.openView(file);
    if (view) {
      const editor = view.editor;
      const block = this.blockFor(t, editor.getValue());
      if (!block) return new Notice('代码块在运行时被改了，结果没有写进笔记');
      const p = planOutput(editor.getValue(), block, lines);
      // The scroll snapshot keeps this editor on the line it shows; other views
      // of the note (reading view, a second pane) are put back by keepScroll.
      const cm = editor.cm;
      const restore = this.keepScroll(file, cm && cm.scrollSnapshot ? view : null);
      if (cm && cm.scrollSnapshot) cm.dispatch({ changes: { from: p.from, to: p.to, insert: p.insert }, effects: cm.scrollSnapshot() });
      else editor.replaceRange(p.insert, editor.offsetToPos(p.from), editor.offsetToPos(p.to));
      restore();
      return;
    }
    let missing = false;
    await this.app.vault.process(file, (doc) => {
      const block = this.blockFor(t, doc);
      if (!block) {
        missing = true;
        return doc;
      }
      const p = planOutput(doc, block, lines);
      return doc.slice(0, p.from) + p.insert + doc.slice(p.to);
    });
    if (missing) new Notice('代码块在运行时被改了，结果没有写进笔记');
  }

  // Remembers where every view of the note is scrolled to; the returned
  // function puts them back. The rewritten callout re-renders (and changes
  // height) over the next frames, which otherwise throws the view to the top.
  keepScroll(file, except) {
    const saved = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      const v = leaf.view;
      if (!(v instanceof MarkdownView) || v.file !== file || v === except) return;
      if (v.getMode() === 'preview') saved.push({ v, mode: 'preview', top: v.previewMode.getScroll() });
      else saved.push({ v, mode: 'source', top: v.editor.getScrollInfo().top });
    });
    const apply = () => {
      for (const s of saved) {
        if (s.mode === 'preview') s.v.previewMode.applyScroll(s.top);
        else s.v.editor.scrollTo(null, s.top);
      }
    };
    return () => {
      apply();
      window.requestAnimationFrame(apply);
      for (const ms of [50, 150, 300, 600]) window.setTimeout(apply, ms);
    };
  }

  // The vault's attachment folder for this note ("./source" → next to it).
  async figureFolder(file) {
    const setting = this.app.vault.getConfig('attachmentFolderPath') || '/';
    if (setting === '/') return '';
    if (setting.startsWith('./')) {
      const sub = setting.slice(2);
      return file.parent.isRoot() ? sub : `${file.parent.path}/${sub}`.replace(/\/$/, '');
    }
    return setting;
  }

  async runInTerminal(t) {
    const path = require('path');
    const file = this.app.vault.getAbstractFileByPath(t.path);
    if (!(file instanceof TFile)) return;
    const block = this.blockFor(t, await this.currentText(file));
    if (!block) return new Notice('找不到这个代码块');
    const cwd = path.join(this.app.vault.adapter.getBasePath(), file.parent.path);
    const { file: script } = this.prepare(t, block.kind);
    let command;
    if (block.kind === 'python') {
      const py = this.pythonBin();
      if (!py) return new Notice('找不到 Python：请在「设置 → 运行代码」里填写虚拟环境里 python 的路径');
      const activate = path.join(path.dirname(py), 'activate');
      command = `cd ${shellQuote(cwd)} && source ${shellQuote(activate)} && python ${shellQuote(script)}`;
    } else command = `cd ${shellQuote(cwd)} && ${block.lang === 'bash' ? 'bash' : 'zsh'} ${shellQuote(script)}`;

    const iterm = /iterm/i.test(this.settings.terminal);
    const script2 = iterm
      ? `tell application "iTerm"\nactivate\nset w to (create window with default profile)\ntell current session of w to write text ${appleQuote(command)}\nend tell`
      : `tell application "Terminal"\nactivate\ndo script ${appleQuote(command)}\nend tell`;
    require('child_process').execFile('/usr/bin/osascript', ['-e', script2], (err, stdout, stderr) => {
      if (err) new Notice(`打不开 ${this.settings.terminal}：${(stderr || err.message).trim().slice(0, 160)}`, 10000);
    });
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class CodeRunnerSettingTab extends PluginSettingTab {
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
      text: 'python / bash / sh / zsh 代码块下面有「运行」和终端按钮。运行结果写进笔记里代码块下面的 [!output] callout，matplotlib 的图存进附件文件夹并嵌入。需要 input() 或长时间运行的代码用终端按钮。',
    });
    const found = this.plugin.pythonBin();
    new Setting(containerEl)
      .setName('Python 路径')
      .setDesc(found ? `当前使用：${found}` : '没找到 Python，请填写虚拟环境里 bin/python 的完整路径')
      .addText((t) => t.setPlaceholder('自动查找').setValue(s.python).onChange(async (v) => { s.python = v.trim(); await save(); }));
    new Setting(containerEl)
      .setName('AI 写的画图代码自动运行')
      .setDesc('Claude/Gemini 往笔记里写了 matplotlib 代码块时，自动运行一次把图画出来。只有单纯画图的代码（只用 numpy / matplotlib / math / scipy 等，不读写文件、不调用系统）才会自动运行。')
      .addToggle((t) => t.setValue(s.autoPlots).onChange(async (v) => { s.autoPlots = v; await save(); }));
    new Setting(containerEl)
      .setName('终端')
      .setDesc('终端按钮打开的程序：iTerm 或 Terminal')
      .addDropdown((d) => d.addOption('iTerm', 'iTerm2').addOption('Terminal', 'Terminal').setValue(s.terminal)
        .onChange(async (v) => { s.terminal = v; await save(); }));
    new Setting(containerEl)
      .setName('最多写进笔记的输出行数')
      .addText((t) => t.setValue(String(s.maxLines)).onChange(async (v) => { s.maxLines = Number(v) || 200; await save(); }));
    new Setting(containerEl)
      .setName('图片分辨率 (dpi)')
      .addText((t) => t.setValue(String(s.dpi)).onChange(async (v) => { s.dpi = Number(v) || 110; await save(); }));
  }
}

module.exports = CodeRunnerPlugin;
Object.assign(module.exports, { findBlocks, locate, outputLines, planOutput, strip, isPlotSafe, hasOutput });
