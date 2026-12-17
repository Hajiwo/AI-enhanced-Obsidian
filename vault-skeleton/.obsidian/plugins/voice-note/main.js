'use strict';

// 语音批注 — select some text, record a voice note, and the text gets play and
// re-record buttons at its top right.
//
// A note is an aliased wikilink to the recording, so the text still reads
// normally and the link survives renames without the plugin:
//   [[语音批注 20261102-153012.webm|selected text]]
// A note on a whole block (paragraph, quote, callout, list item) is a marker at
// the end of the block's first line:
//   > some quote [[语音批注 20261102-153012.webm|🎙]]
//
// Plain CommonJS so it runs without a build step.

const obsidian = require('obsidian');
const {
  Plugin, PluginSettingTab, Setting, Notice, MarkdownView, TFile, TFolder,
  setIcon, normalizePath, moment, editorInfoField, editorLivePreviewField,
} = obsidian;
const { ViewPlugin, Decoration, WidgetType } = require('@codemirror/view');
const { Prec } = require('@codemirror/state');

const BLOCK_ALIAS = '🎙';
const AUDIO_EXTS = ['webm', 'm4a', 'mp3', 'ogg', 'oga', 'opus', 'wav', 'aac', 'flac', '3gp'];
// [[path.ext|alias]] or [[path.ext#sub|alias]], not an ![[embed]].
const NOTE_RE = new RegExp(
  String.raw`(?<!!)\[\[([^\[\]|#^\n]+\.(?:${AUDIO_EXTS.join('|')}))(?:#[^\[\]|\n]*)?\|([^\[\]\n]+?)\]\]`,
  'gi',
);
const AUDIO_PATH_RE = new RegExp(String.raw`\.(?:${AUDIO_EXTS.join('|')})(?:#.*)?$`, 'i');
// What MediaRecorder should produce, best first (Opus in WebM on desktop, AAC on iOS).
const MIME_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
const DEFAULT_SETTINGS = { folder: '', prefix: '语音批注' };

// ---------------------------------------------------------------------------
// Syntax (pure functions, no Obsidian APIs)

function isBlockAlias(alias) {
  return alias.replace(/️/g, '').trim() === BLOCK_ALIAS;
}

// Voice notes in one line; offsets are relative to the line.
function findNotes(line) {
  const notes = [];
  for (const m of line.matchAll(NOTE_RE)) {
    const text = m[2];
    const to = m.index + m[0].length;
    notes.push({ from: m.index, to, path: m[1], text, block: isBlockAlias(text), textFrom: to - 2 - text.length });
  }
  return notes;
}

const isListItem = (line) => /^\s*(?:[-*+]|\d+[.)])\s/.test(line);
const isQuote = (line) => /^\s*>/.test(line);
const isHeading = (line) => /^#{1,6}\s/.test(line);

// First line of the block containing line i, or -1 on a blank line. List items
// and headings are blocks of their own; quotes and callouts run while lines
// start with ">"; paragraphs run up to the previous blank line.
function blockStart(lines, i) {
  const line = lines[i];
  if (!line.trim()) return -1;
  if (isListItem(line) || isHeading(line)) return i;
  if (isQuote(line)) {
    while (i > 0 && isQuote(lines[i - 1])) i--;
    return i;
  }
  while (i > 0 && lines[i - 1].trim() && !isListItem(lines[i - 1]) && !isQuote(lines[i - 1]) && !isHeading(lines[i - 1])) i--;
  return i;
}

function insideCodeOrFrontmatter(doc, offset) {
  const before = doc.slice(0, offset);
  if (/^---\n/.test(doc) && before.indexOf('\n---', 3) < 0 && offset > 0) return true;
  return ((before.match(/^\s*(```|~~~)/gm) || []).length % 2) === 1;
}

// What recording from this selection should do:
//   { type: 'inline', from, text }   wrap the selected text
//   { type: 'block', from, text }    marker after the block's first line (from/text = that line)
//   { type: 'existing', note }       the cursor is on a voice note: record it again
//   { error }
function makeTarget(doc, from, to) {
  const lineStart = (o) => doc.lastIndexOf('\n', o - 1) + 1;
  const lineEnd = (o) => {
    const e = doc.indexOf('\n', o);
    return e < 0 ? doc.length : e;
  };
  const notesOnLine = (o) => {
    const ls = lineStart(o);
    return findNotes(doc.slice(ls, lineEnd(o))).map((n) => Object.assign(n, { from: ls + n.from, to: ls + n.to, textFrom: ls + n.textFrom }));
  };

  if (from === to) {
    const note = notesOnLine(from).find((n) => from >= n.from && from <= n.to);
    if (note) return { type: 'existing', note };
  }
  if (insideCodeOrFrontmatter(doc, from)) return { error: '代码块和属性区里不能加语音批注' };

  if (from !== to && !doc.slice(from, to).includes('\n')) {
    // Leave surrounding spaces outside the link.
    while (from < to && /\s/.test(doc[from])) from++;
    while (to > from && /\s/.test(doc[to - 1])) to--;
    const text = doc.slice(from, to);
    if (!text) return { error: '选中的只有空白' };
    if (/\[\[|\]\]|\||\n/.test(text)) return { error: '选中的文字里有链接或 |，没法加行内批注；把光标放在这一段里可以加整段批注' };
    if (notesOnLine(from).some((n) => from < n.to && to > n.from)) return { error: '选中的文字和已有的语音批注重叠了' };
    return { type: 'inline', from, text };
  }

  const lines = doc.split('\n');
  const index = doc.slice(0, from).split('\n').length - 1;
  const start = blockStart(lines, index);
  if (start < 0) return { error: '光标在空行上：先选中文字，或把光标放进要批注的段落里' };
  const offset = lines.slice(0, start).reduce((n, l) => n + l.length + 1, 0);
  const text = lines[start];
  const existing = findNotes(text).find((n) => n.block);
  if (existing) {
    return { type: 'existing', note: Object.assign(existing, { from: offset + existing.from, to: offset + existing.to }) };
  }
  return { type: 'block', from: offset, text };
}

function nearestIndexOf(doc, text, pos) {
  let best = -1;
  for (let i = doc.indexOf(text); i >= 0; i = doc.indexOf(text, i + 1)) {
    if (best < 0 || Math.abs(i - pos) < Math.abs(best - pos)) best = i;
  }
  return best;
}

// The single replacement that writes the link once the recording is saved.
// The note may have changed while recording, so the target text is looked up
// again (nearest copy to where it was). `moved` means it wasn't found.
function planEdit(doc, target, linktext) {
  let from = target.from;
  if (doc.slice(from, from + target.text.length) !== target.text) from = nearestIndexOf(doc, target.text, target.from);
  if (target.type === 'inline' && from >= 0) {
    return { from, to: from + target.text.length, insert: `[[${linktext}|${target.text}]]` };
  }
  let end;
  if (target.type === 'block' && from >= 0) {
    end = from + target.text.length;
  } else {
    // Lost the target: put a block marker at the end of the line it was on.
    const o = Math.min(target.from, doc.length);
    end = doc.indexOf('\n', o);
    if (end < 0) end = doc.length;
  }
  const space = end > 0 && !/\s/.test(doc[end - 1]) ? ' ' : '';
  return { from: end, to: end, insert: `${space}[[${linktext}|${BLOCK_ALIAS}]]`, moved: from < 0 };
}

// Removing a note keeps its text (inline) or drops the marker and the space before it (block).
function planRemove(doc, note) {
  if (!note.block) return { from: note.from, to: note.to, insert: note.text };
  const from = note.from > 0 && doc[note.from - 1] === ' ' ? note.from - 1 : note.from;
  return { from, to: note.to, insert: '' };
}

// ---------------------------------------------------------------------------
// Playback: one shared <audio>; every rendered note with the same file shows
// its state, found by data-path so nothing needs unregistering.

// MediaRecorder's WebM files carry no duration. Seeking far past the end makes
// the browser work it out, which the progress fill needs.
function loadDuration(audio) {
  return new Promise((resolve) => {
    let timer = 0;
    const done = () => {
      window.clearTimeout(timer);
      audio.removeEventListener('seeked', onSeeked);
      audio.removeEventListener('error', done);
      resolve();
    };
    // Rewind only once the far seek has landed, or it overrides the rewind.
    const onSeeked = () => {
      audio.removeEventListener('seeked', onSeeked);
      audio.addEventListener('seeked', done, { once: true });
      audio.currentTime = 0;
    };
    const onMeta = () => {
      if (Number.isFinite(audio.duration)) return done();
      audio.addEventListener('seeked', onSeeked);
      audio.currentTime = 1e7;
    };
    timer = window.setTimeout(done, 2000);
    audio.addEventListener('error', done);
    if (audio.readyState >= 1) onMeta();
    else audio.addEventListener('loadedmetadata', onMeta, { once: true });
  });
}

class Player {
  constructor(app) {
    this.app = app;
    this.audio = new Audio();
    this.path = null;
    this.loading = null;
    for (const ev of ['play', 'pause', 'ended', 'timeupdate']) this.audio.addEventListener(ev, () => this.refresh());
    this.audio.addEventListener('ended', () => {
      this.path = null;
      this.refresh();
    });
  }

  async toggle(file) {
    const audio = this.audio;
    if (this.path === file.path) {
      if (audio.paused) audio.play();
      else audio.pause();
      return;
    }
    const token = (this.loading = {});
    audio.pause();
    this.path = null;
    audio.src = this.app.vault.getResourcePath(file);
    await loadDuration(audio);
    if (this.loading !== token) return;
    this.path = file.path;
    try {
      await audio.play();
    } catch (err) {
      new Notice('播放失败：' + err.message);
      this.path = null;
    }
    this.refresh();
  }

  stop(path) {
    if (path && path !== this.path) return;
    this.loading = null;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.path = null;
    this.refresh();
  }

  applyState(el) {
    const active = !!el.dataset.path && el.dataset.path === this.path;
    const playing = active && !this.audio.paused;
    const d = this.audio.duration;
    const progress = active && Number.isFinite(d) && d > 0 ? this.audio.currentTime / d : 0;
    el.toggleClass('is-active', active);
    el.toggleClass('is-playing', playing);
    el.style.setProperty('--voice-progress', (progress * 100).toFixed(1) + '%');
    const btn = el.querySelector('.voice-note-play');
    const icon = playing ? 'pause' : 'play';
    if (btn && btn.dataset.icon !== icon) {
      btn.dataset.icon = icon;
      setIcon(btn, icon);
      btn.setAttr('aria-label', playing ? '暂停' : '播放语音批注');
    }
  }

  refresh() {
    for (const el of document.querySelectorAll('.voice-note')) this.applyState(el);
  }
}

// ---------------------------------------------------------------------------
// Recording, with a floating bar (timer, level meter, done / cancel).

function formatTime(seconds) {
  const s = Math.floor(seconds);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

class Recording {
  constructor(label, onFinish, onCancel) {
    this.label = label;
    this.onFinish = onFinish;
    this.onCancel = onCancel;
    this.chunks = [];
    this.closed = false;
  }

  // `stream` is for tests; normally the microphone.
  async start(stream) {
    this.stream = stream || await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    const mime = MIME_TYPES.find((t) => window.MediaRecorder.isTypeSupported(t));
    this.recorder = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    this.recorder.addEventListener('dataavailable', (e) => {
      if (e.data.size) this.chunks.push(e.data);
    });
    this.recorder.start(250);
    this.startedAt = Date.now();
    this.buildBar();
    this.meter();
  }

  buildBar() {
    const bar = (this.bar = document.body.createDiv({ cls: 'voice-note-recorder' }));
    bar.createDiv({ cls: 'voice-note-rec-dot' });
    bar.createSpan({ cls: 'voice-note-rec-label', text: this.label });
    this.timeEl = bar.createSpan({ cls: 'voice-note-rec-time', text: '0:00' });
    this.levelEl = bar.createDiv({ cls: 'voice-note-rec-level' }).createDiv();
    const done = bar.createEl('button', { cls: 'mod-cta voice-note-rec-done', attr: { 'aria-label': '完成（再按一次快捷键）' } });
    setIcon(done, 'check');
    done.addEventListener('click', () => this.finish());
    const cancel = bar.createEl('button', { cls: 'voice-note-rec-cancel', attr: { 'aria-label': '取消录音' } });
    setIcon(cancel, 'x');
    cancel.addEventListener('click', () => this.cancel());
  }

  meter() {
    try {
      this.ctx = new AudioContext();
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      this.ctx.createMediaStreamSource(this.stream).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const tick = () => {
        if (this.closed) return;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += (v - 128) * (v - 128);
        const rms = Math.sqrt(sum / data.length) / 128;
        this.levelEl.style.width = Math.min(100, rms * 400) + '%';
        this.timeEl.setText(formatTime((Date.now() - this.startedAt) / 1000));
        this.frame = window.requestAnimationFrame(tick);
      };
      tick();
    } catch (err) {
      // No level meter; keep the timer going.
      this.timer = window.setInterval(() => this.timeEl.setText(formatTime((Date.now() - this.startedAt) / 1000)), 500);
    }
  }

  finish() {
    if (this.closed) return;
    const seconds = (Date.now() - this.startedAt) / 1000;
    const recorder = this.recorder;
    recorder.addEventListener('stop', async () => {
      const type = recorder.mimeType || 'audio/webm';
      const blob = new Blob(this.chunks, { type });
      const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
      this.onFinish({ data: await blob.arrayBuffer(), ext, seconds });
    }, { once: true });
    recorder.stop();
    this.close();
  }

  cancel() {
    if (this.closed) return;
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    this.close();
    this.onCancel();
  }

  close() {
    this.closed = true;
    window.cancelAnimationFrame(this.frame);
    window.clearInterval(this.timer);
    if (this.ctx) this.ctx.close();
    for (const track of this.stream.getTracks()) track.stop();
    if (this.bar) this.bar.remove();
  }
}

// ---------------------------------------------------------------------------
// Plugin

class VoiceNotePlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.player = new Player(this.app);
    this.recording = null;

    this.addCommand({
      id: 'record',
      name: '录制语音批注（选中文字后按一次开始，再按一次完成）',
      icon: 'mic',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'M' }],
      callback: () => {
        if (this.recording) {
          this.recording.finish();
          return;
        }
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view || !view.file) new Notice('先打开一篇笔记，选中要批注的文字');
        else this.recordFromEditor(view);
      },
    });
    this.addCommand({
      id: 'cancel',
      name: '取消录音',
      checkCallback: (checking) => {
        if (!this.recording) return false;
        if (!checking) this.recording.cancel();
        return true;
      },
    });
    this.addCommand({
      id: 'play',
      name: '播放/暂停光标处的语音批注',
      editorCheckCallback: (checking, editor, view) => this.noteCommand(checking, editor, view, (note) => this.player.toggle(note.file)),
    });
    this.addCommand({
      id: 'rerecord',
      name: '重新录制光标处的语音批注',
      editorCheckCallback: (checking, editor, view) => this.noteCommand(checking, editor, view, (note) => this.rerecord(note.file, note.text)),
    });
    this.addCommand({
      id: 'remove',
      name: '删除光标处的语音批注（保留文字）',
      editorCheckCallback: (checking, editor, view) => this.noteCommand(checking, editor, view, (note) => this.remove(editor, note)),
    });

    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, view) => {
      if (!(view instanceof MarkdownView) || !view.file) return;
      const note = this.noteAtCursor(editor, view);
      if (note && note.file) {
        menu.addItem((i) => i.setSection('selection').setTitle('播放语音批注').setIcon('play').onClick(() => this.player.toggle(note.file)));
        menu.addItem((i) => i.setSection('selection').setTitle('重新录制语音批注').setIcon('mic').onClick(() => this.rerecord(note.file, note.text)));
        menu.addItem((i) => i.setSection('selection').setTitle('删除语音批注（保留文字）').setIcon('trash').onClick(() => this.remove(editor, note)));
      } else if (!this.recording) {
        menu.addItem((i) => i.setSection('selection').setTitle('录制语音批注').setIcon('mic').onClick(() => this.recordFromEditor(view)));
      }
    }));

    this.registerMarkdownPostProcessor((el, ctx) => this.processReading(el, ctx.sourcePath));
    this.registerEditorExtension(Prec.highest(this.livePreviewExtension()));
    this.addSettingTab(new VoiceNoteSettingTab(this.app, this));
  }

  onunload() {
    if (this.recording) this.recording.cancel();
    this.player.stop();
  }

  saveSettings() {
    return this.saveData(this.settings);
  }

  // --- Editor commands -----------------------------------------------------

  noteAtCursor(editor, view) {
    const doc = editor.getValue();
    const offset = editor.posToOffset(editor.getCursor());
    const target = makeTarget(doc, offset, offset);
    if (target.type !== 'existing') return null;
    const file = this.app.metadataCache.getFirstLinkpathDest(target.note.path, view.file.path);
    return Object.assign({}, target.note, { file });
  }

  noteCommand(checking, editor, view, run) {
    if (!view.file) return false;
    const note = this.noteAtCursor(editor, view);
    if (!note || !note.file) return false;
    if (!checking) run(note);
    return true;
  }

  recordFromEditor(view) {
    const editor = view.editor;
    const sel = editor.listSelections()[0];
    const a = editor.posToOffset(sel.anchor);
    const b = editor.posToOffset(sel.head);
    const target = makeTarget(editor.getValue(), Math.min(a, b), Math.max(a, b));
    if (target.error) {
      new Notice(target.error);
      return;
    }
    const file = view.file;
    if (target.type === 'existing') {
      const audio = this.app.metadataCache.getFirstLinkpathDest(target.note.path, file.path);
      if (audio) this.rerecord(audio, target.note.text);
      else new Notice('找不到这条批注的录音文件：' + target.note.path);
      return;
    }
    const label = target.type === 'inline' ? `「${target.text}」` : '整段批注';
    this.startRecording(label, async ({ data, ext }) => {
      const audio = await this.saveRecording(data, ext, file.path);
      const linktext = this.app.metadataCache.fileToLinktext(audio, file.path, true);
      const plan = await this.applyEdit(view, file, (doc) => planEdit(doc, target, linktext));
      if (plan.moved) new Notice('原来选中的文字改动了，批注已加在那一行末尾');
    });
  }

  rerecord(audio, text) {
    const label = text && !isBlockAlias(text) ? `重新录制「${text}」` : '重新录制批注';
    this.startRecording(label, async ({ data }) => {
      this.player.stop(audio.path);
      await this.app.vault.modifyBinary(audio, data);
      new Notice('已重新录制');
    });
  }

  async remove(editor, note) {
    const plan = planRemove(editor.getValue(), note);
    editor.replaceRange(plan.insert, editor.offsetToPos(plan.from), editor.offsetToPos(plan.to));
    if (!note.file) return;
    this.player.stop(note.file.path);
    // Keep the recording if another note still links to it.
    const stillUsed = Object.values(this.app.metadataCache.resolvedLinks).some((links) => links[note.file.path]);
    if (!stillUsed) await this.app.fileManager.trashFile(note.file);
  }

  startRecording(label, save) {
    if (this.recording) {
      new Notice('正在录音，先完成或取消当前这条');
      return;
    }
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      new Notice('这个设备不支持录音');
      return;
    }
    this.player.stop();
    const rec = new Recording(label, async (result) => {
      this.recording = null;
      if (result.seconds < 0.5) {
        new Notice('录音太短，已丢弃');
        return;
      }
      try {
        await save(result);
      } catch (err) {
        console.error(err);
        new Notice('保存录音失败：' + err.message);
      }
    }, () => {
      this.recording = null;
    });
    this.recording = rec;
    rec.start().catch((err) => {
      this.recording = null;
      rec.close();
      const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      new Notice(denied
        ? '没有麦克风权限：在「系统设置 → 隐私与安全性 → 麦克风」里打开 Obsidian'
        : '无法开始录音：' + (err && err.message), 8000);
    });
  }

  async saveRecording(data, ext, sourcePath) {
    const name = `${this.settings.prefix || '语音批注'} ${moment().format('YYYYMMDD-HHmmss')}.${ext}`;
    const vault = this.app.vault;
    let path;
    const folder = normalizePath(this.settings.folder.trim() || '/');
    if (this.settings.folder.trim()) {
      const base = name.slice(0, -ext.length - 1);
      path = normalizePath(`${folder}/${name}`);
      for (let i = 1; vault.getAbstractFileByPath(path); i++) path = normalizePath(`${folder}/${base} ${i}.${ext}`);
    } else {
      path = await this.app.fileManager.getAvailablePathForAttachment(name, sourcePath);
    }
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (parent && !(vault.getAbstractFileByPath(parent) instanceof TFolder)) await vault.createFolder(parent);
    return vault.createBinary(path, data);
  }

  // Apply a planned replacement to the note, in its editor if it's still open
  // there (keeps the cursor and undo history), otherwise to the file.
  async applyEdit(view, file, plan) {
    if (view.file === file && view.editor) {
      const editor = view.editor;
      const p = plan(editor.getValue());
      editor.replaceRange(p.insert, editor.offsetToPos(p.from), editor.offsetToPos(p.to));
      return p;
    }
    let result;
    await this.app.vault.process(file, (doc) => {
      result = plan(doc);
      return doc.slice(0, result.from) + result.insert + doc.slice(result.to);
    });
    return result;
  }

  // --- Rendering -----------------------------------------------------------

  // The text with its buttons; used by both reading view and Live Preview.
  renderNote({ text, linkpath, sourcePath, block, onTextClick }) {
    const file = this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
    const el = createSpan({ cls: 'voice-note' + (block ? ' is-block' : '') });
    el.dataset.path = file ? file.path : '';
    if (!file) el.addClass('is-missing');
    const stop = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (!block) {
      const t = el.createSpan({ cls: 'voice-note-text', text });
      t.addEventListener('click', (e) => {
        stop(e);
        if (onTextClick) onTextClick(e);
        else if (file) this.player.toggle(file);
      });
    }
    const controls = el.createSpan({ cls: 'voice-note-controls' });
    controls.addEventListener('mousedown', stop);
    const button = (cls, icon, label, onClick) => {
      const b = controls.createSpan({ cls: 'voice-note-btn ' + cls, attr: { role: 'button', 'aria-label': label } });
      setIcon(b, icon);
      b.dataset.icon = icon;
      b.addEventListener('click', (e) => {
        stop(e);
        onClick();
      });
    };
    if (file) {
      button('voice-note-play', 'play', '播放语音批注', () => this.player.toggle(file));
      button('voice-note-redo', 'mic', '重新录制', () => this.rerecord(file, text));
    } else {
      button('voice-note-play', 'mic-off', '找不到录音文件：' + linkpath, () => new Notice('找不到录音文件：' + linkpath));
    }
    this.player.applyState(el);
    return el;
  }

  processReading(root, sourcePath) {
    for (const a of root.querySelectorAll('a.internal-link')) {
      const href = a.getAttr('data-href') || a.getAttr('href') || '';
      const text = a.textContent;
      // Only aliased links to audio files are voice notes.
      if (!AUDIO_PATH_RE.test(href) || !text || text === href) continue;
      const linkpath = href.replace(/#.*$/, '');
      const block = isBlockAlias(text);
      const el = this.renderNote({ text, linkpath, sourcePath, block });
      a.replaceWith(el);
      if (block) {
        const host = el.closest('.callout') || el.closest('blockquote') || el.closest('li, p, h1, h2, h3, h4, h5, h6, td, th');
        if (host) host.addClass('voice-note-host');
      }
    }
  }

  livePreviewExtension() {
    const plugin = this;

    class NoteWidget extends WidgetType {
      constructor(note, sourcePath) {
        super();
        this.note = note;
        this.sourcePath = sourcePath;
      }

      eq(other) {
        return other.note.path === this.note.path && other.note.text === this.note.text && other.sourcePath === this.sourcePath;
      }

      toDOM(view) {
        const note = this.note;
        const el = plugin.renderNote({
          text: note.text,
          linkpath: note.path,
          sourcePath: this.sourcePath,
          block: note.block,
          // Clicking the text puts the cursor in it, which shows the raw link for editing.
          onTextClick: (e) => {
            const start = view.posAtDOM(el);
            const t = e.target;
            const ratio = t.offsetWidth ? Math.max(0, Math.min(1, e.offsetX / t.offsetWidth)) : 0;
            view.dispatch({ selection: { anchor: start + (note.textFrom - note.from) + Math.round(ratio * note.text.length) } });
            view.focus();
          },
        });
        return el;
      }

      ignoreEvent() {
        return true;
      }
    }

    const build = (view) => {
      if (!view.state.field(editorLivePreviewField, false)) return Decoration.none;
      const info = view.state.field(editorInfoField, false);
      const sourcePath = info && info.file ? info.file.path : '';
      const selection = view.state.selection.ranges;
      const decorations = [];
      const seen = new Set();
      for (const { from, to } of view.visibleRanges) {
        for (let pos = from; pos <= to;) {
          const line = view.state.doc.lineAt(pos);
          pos = line.to + 1;
          if (seen.has(line.number)) continue;
          seen.add(line.number);
          for (const note of findNotes(line.text)) {
            const a = line.from + note.from;
            const b = line.from + note.to;
            // Show the raw syntax while the cursor is in it.
            if (selection.some((r) => r.from <= b && r.to >= a)) continue;
            decorations.push(Decoration.replace({ widget: new NoteWidget(note, sourcePath) }).range(a, b));
          }
        }
      }
      return Decoration.set(decorations, true);
    };

    return ViewPlugin.fromClass(class {
      constructor(view) {
        this.decorations = build(view);
      }

      update(u) {
        const modeChanged = u.startState.field(editorLivePreviewField, false) !== u.state.field(editorLivePreviewField, false);
        if (u.docChanged || u.viewportChanged || u.selectionSet || modeChanged) this.decorations = build(u.view);
      }
    }, { decorations: (v) => v.decorations });
  }
}

class VoiceNoteSettingTab extends PluginSettingTab {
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
      text: '选中文字后按 ⌘⇧M（或命令面板「录制语音批注」）开始录音，再按一次完成。快捷键可以在「设置 → 快捷键」里改。',
    });
    new Setting(containerEl)
      .setName('录音保存位置')
      .setDesc('留空则跟随「文件与链接 → 附件默认存放路径」；也可以填一个固定文件夹，例如 attachments/voice')
      .addText((t) => t.setPlaceholder('跟随附件设置').setValue(s.folder).onChange(async (v) => {
        s.folder = v;
        await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName('文件名前缀')
      .setDesc('录音文件名是「前缀 日期-时间」')
      .addText((t) => t.setValue(s.prefix).onChange(async (v) => {
        s.prefix = v.trim();
        await this.plugin.saveSettings();
      }));
  }
}

module.exports = VoiceNotePlugin;
// For tests.
Object.assign(module.exports, { findNotes, makeTarget, planEdit, planRemove, blockStart, Recording, Player });
