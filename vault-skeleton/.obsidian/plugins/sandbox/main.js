'use strict';

// 交互沙盒 — a ```sandbox``` code block runs as a live, interactive page in the note.
//
//   ```sandbox
//   height: 380
//   libs: p5, lil-gui
//   ---
//   <script>
//   function setup() { createCanvas(windowWidth, windowHeight); }
//   function draw() { background(220); circle(mouseX, mouseY, 40); }
//   </script>
//   ```
// Lines before `---` are settings; the rest is the page body (HTML, scripts).
// The page runs in a sandboxed iframe (scripts only, no access to the vault or
// Obsidian), with the Obsidian theme colours as CSS variables (--bg, --fg,
// --accent, --muted, --border) and the chosen libraries from jsDelivr:
// three (ES module, also three/addons/…), p5, matter, plotly, lil-gui, katex.
// Script errors show inside the frame. Frames far off screen are unloaded so
// they don't use CPU, and start again when scrolled back.
//
// ![[page.html]] (also |600 for the width, |800x500) shows a vault HTML file live, in both
// reading view and Live Preview, in a stricter iframe: scripts only, no plugin assets.
// Files next to the page (images, scripts by relative path) are not loaded.
//
// Plain CommonJS so it runs without a build step.

const { Plugin, Component, Modal, MarkdownRenderChild, setIcon, renderMath, finishRenderMath, Notice, Platform, PluginSettingTab, Setting, normalizePath } = require('obsidian');

const CDN = 'https://cdn.jsdelivr.net/npm/';
const THREE = `${CDN}three@0.160.0/`;
const LIBS = {
  p5: [`${CDN}p5@1.9.0/lib/p5.min.js`],
  matter: [`${CDN}matter-js@0.19.0/build/matter.min.js`],
  plotly: [`${CDN}plotly.js-dist-min@2.27.0/plotly.min.js`],
  'lil-gui': [`${CDN}lil-gui@0.19.1/dist/lil-gui.umd.min.js`],
  katex: [`${CDN}katex@0.16.9/dist/katex.min.js`, `${CDN}katex@0.16.9/dist/katex.min.css`],
};
// math3d (this plugin's math3d.js) is read at load time and served to the frame
// as an ES module through the import map; it pulls in three and KaTeX itself.
let MATH3D_URL = '';
const ALIASES = { '3d': 'math3d', 'math-3d': 'math3d', 'matter-js': 'matter', 'matterjs': 'matter', lilgui: 'lil-gui', gui: 'lil-gui', 'three.js': 'three', threejs: 'three' };

// "key: value" lines before a `---` line, and the rest.
function splitHeader(src) {
  const lines = src.split('\n');
  const sep = lines.findIndex((l) => l.trim() === '---');
  const head = sep >= 0 && lines.slice(0, sep).every((l) => !l.trim() || /^\s*[\w-]+\s*:/.test(l)) ? lines.slice(0, sep) : [];
  const body = head.length || sep === 0 ? lines.slice(sep + 1).join('\n') : src;
  const opts = {};
  for (const l of head) {
    const m = /^\s*([\w-]+)\s*:\s*(.*)$/.exec(l);
    if (m) opts[m[1].toLowerCase()] = m[2].trim();
  }
  return { opts, body, offset: head.length || sep === 0 ? sep + 1 : 0 };
}

// "height: 380\nlibs: p5, lil-gui\n---\n<body>" → { height, libs, title, body }
function parseSandbox(src) {
  const { opts, body } = splitHeader(src);
  const libs = (opts.libs || '').split(/[\s,]+/).map((s) => s.toLowerCase()).map((s) => ALIASES[s] || s).filter(Boolean);
  const height = Math.min(Math.max(Number(opts.height) || 380, 120), 1200);
  return { height, libs, title: opts.title || '', body };
}

// The iframe's page: theme variables, import map for three, library tags, error overlay, then the body.
function buildPage({ libs, body }, theme) {
  const tags = [];
  if (libs.includes('math3d') && !libs.includes('katex')) libs = [...libs, 'katex'];
  for (const lib of libs) {
    for (const url of LIBS[lib] || []) {
      tags.push(url.endsWith('.css') ? `<link rel="stylesheet" href="${url}">` : `<script src="${url}"></script>`);
    }
  }
  const vars = Object.entries(theme).map(([k, v]) => `--${k}:${v};`).join('');
  return `<!doctype html><html><head><meta charset="utf-8">
<style>
:root{${vars}color-scheme:${theme.scheme || 'light'}}
html,body{margin:0;height:100%;overflow:hidden;background:var(--bg);color:var(--fg);font:13px/1.4 var(--font,system-ui)}
canvas{display:block}
#sandbox-error{position:fixed;left:8px;right:8px;bottom:8px;padding:6px 8px;border-radius:6px;background:#c0392bee;color:#fff;font:12px/1.4 ui-monospace,monospace;white-space:pre-wrap;z-index:99999;display:none}
.lil-gui{--font-family:var(--font,system-ui)}
</style>
<script type="importmap">{"imports":{"three":"${THREE}build/three.module.js","three/addons/":"${THREE}examples/jsm/"${MATH3D_URL ? `,"math3d":"${MATH3D_URL}"` : ''}}}</script>
<script>
(function(){
  function show(msg){var e=document.getElementById('sandbox-error');if(!e){e=document.createElement('div');e.id='sandbox-error';(document.body||document.documentElement).appendChild(e);}e.style.display='block';e.textContent=String(msg).slice(0,600);try{parent.postMessage({sandboxError:String(msg).slice(0,600)},'*');}catch(_){}}
  window.addEventListener('error',function(ev){if(ev.message)show(ev.message+(ev.lineno?' (line '+ev.lineno+')':''));else if(ev.target&&ev.target.src)show('Could not load '+ev.target.src+' — offline?');},true);
  window.addEventListener('unhandledrejection',function(ev){show(ev.reason&&ev.reason.message||ev.reason);});
})();
// sandboxAsset('name.bin') → Promise<ArrayBuffer>: a file from the plugin's assets folder, handed over by Obsidian.
window.sandboxAsset=function(name){return new Promise(function(res,rej){var id=Math.random().toString(36).slice(2);function on(ev){var d=ev.data;if(!d||d.sandboxAssetData!==name||d.id!==id)return;window.removeEventListener('message',on);if(d.error)rej(new Error(d.error));else res(d.buffer);}window.addEventListener('message',on);parent.postMessage({sandboxAsset:name,id:id},'*');});};
</script>
${tags.join('\n')}
</head><body>
${body}
</body></html>`;
}

// Obsidian's theme colours resolved to plain values the iframe can use.
function themeColors() {
  const probe = document.body.createDiv();
  probe.style.display = 'none';
  const read = (prop, cssVar) => {
    probe.style[prop] = `var(${cssVar})`;
    return getComputedStyle(probe)[prop];
  };
  const theme = {
    bg: read('backgroundColor', '--background-primary'),
    'bg-alt': read('backgroundColor', '--background-secondary'),
    fg: read('color', '--text-normal'),
    muted: read('color', '--text-muted'),
    accent: read('color', '--interactive-accent'),
    border: read('color', '--background-modifier-border'),
    font: getComputedStyle(document.body).getPropertyValue('--font-interface').trim() || 'system-ui',
    scheme: document.body.hasClass('theme-dark') ? 'dark' : 'light',
  };
  probe.remove();
  return theme;
}

// ---------------------------------------------------------------------------
// ```anim``` — a step-by-step illustration from a short scene description.
//
//   title: Predict, then correct
//   size: 600x260
//   ---
//   box  model "Model" at 120,130
//   box  meas  "Sensor" at 480,130 color orange
//   dot  est at 300,130 color green
//   arrow a1 model -> est "prediction" hidden
//   step "Predict: the model moves the estimate"
//   show a1
//   move est to 220,130 in 1s
//   step "Correct: pull it toward the measurement by K"
//   move est to 330,130
//   color est red
//
// Objects come first (an object defined inside a step fades in with it); each
// step's actions run together. Pure SVG in the note, no scripts, so a scene is
// safe to render from any note. Going back a step recomputes the state, it
// doesn't replay.

const ANIM_COLORS = {
  accent: 'var(--interactive-accent)', fg: 'var(--text-normal)', text: 'var(--text-normal)',
  muted: 'var(--text-muted)', faint: 'var(--text-faint)', bg: 'var(--background-primary)',
};
for (const c of ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink']) ANIM_COLORS[c] = `var(--color-${c})`;
const animColor = (c) => ANIM_COLORS[String(c).toLowerCase()] || c;
const SHAPES = {
  box: { w: 120, h: 50, size: 14, color: 'accent' },
  circle: { r: 30, size: 14, color: 'accent' },
  dot: { r: 6, size: 13, color: 'accent' },
  text: { size: 16, color: 'fg' },
  tex: { size: 18, color: 'fg' },
  arrow: { size: 13, color: 'muted', width: 2 },
  line: { size: 13, color: 'muted', width: 2 },
  link: { length: 80, width: 8, size: 13, color: 'accent' },
  trail: { color: 'muted', width: 1.5 },
  points: { color: 'accent', width: 2 },
};
const NUMERIC = ['x', 'y', 'w', 'h', 'r', 'size', 'length', 'width', 'angle', 'scale', 'opacity'];
const DEFAULT_DUR = 0.8;

// Words and "quoted strings" (only \" is an escape, so LaTeX backslashes survive).
function tokenize(line) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? { q: m[1].replace(/\\"/g, '"') } : m[2]);
  return out;
}
const isQ = (t) => t && typeof t === 'object';
const point = (t) => {
  const m = typeof t === 'string' && /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(t);
  return m ? [Number(m[1]), Number(m[2])] : null;
};
const seconds = (t) => {
  const m = typeof t === 'string' && /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(t);
  return m ? Number(m[1]) / (m[2] === 'ms' ? 1000 : 1) : null;
};

function parseAnim(src) {
  const { opts, body, offset } = splitHeader(src);
  const size = /^(\d+)\s*[x×,]\s*(\d+)$/.exec(opts.size || '');
  const scene = {
    title: opts.title || '', width: size ? Number(size[1]) : 600, height: size ? Number(size[2]) : 300,
    autoplay: /^(true|yes|1)$/i.test(opts.autoplay || ''), loop: /^(true|yes|1)$/i.test(opts.loop || ''),
    pause: seconds(opts.pause || '') ?? 1.2, objects: [], byId: {}, steps: [], errors: [],
  };
  body.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || /^(#|%|\/\/)/.test(line)) return;
    const err = (msg) => scene.errors.push(`line ${i + 1 + offset}: ${msg}`);
    const t = tokenize(line);
    const head = isQ(t[0]) ? '' : t[0].toLowerCase();
    if (head === 'step') scene.steps.push({ caption: (t.find(isQ) || { q: '' }).q, actions: [] });
    else if (SHAPES[head]) parseObject(scene, t, err);
    else if (!scene.steps.length) err(`"${head}" is not an object type (box, circle, dot, text, tex, arrow, line, link, trail, points)`);
    else parseAction(scene, t, err);
  });
  return scene;
}

function parseObject(scene, t, err) {
  const type = t[0].toLowerCase();
  const id = t[1];
  if (typeof id !== 'string' || point(id)) return err(`${type} needs a name, e.g. "${type} a1 …"`);
  if (scene.byId[id]) return err(`"${id}" is defined twice`);
  const o = Object.assign({ type, id, x: 0, y: 0, angle: 0, scale: 1, opacity: 1, text: '', parent: null, from: null, to: null, of: null, head: type === 'arrow', points: [], dashed: type === 'trail', hidden: false }, SHAPES[type]);
  const ref = (tok) => (point(tok) ? { p: point(tok) } : { id: tok });
  const rest = t.slice(2);
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    const next = rest[i + 1];
    if (isQ(tok)) { o.text = tok.q; continue; }
    // An arrow's first end can be any object, even one named like an option ("w").
    if ((type === 'arrow' || type === 'line') && !o.from && (scene.byId[tok] || point(tok))) { o.from = ref(tok); continue; }
    const k = tok.toLowerCase();
    if (k === 'at' || (k === 'from' && !['arrow', 'line'].includes(type))) {
      const p = point(next);
      if (p) [o.x, o.y] = p;
      else err(`"${k}" needs x,y, e.g. ${k} 120,80`);
      i++;
    } else if (NUMERIC.includes(k)) {
      if (Number.isFinite(Number(next))) o[k] = Number(next);
      else err(`"${k}" needs a number`);
      i++;
    } else if (k === 'color' || k === 'fill') { o.color = next; i++; }
    else if (k === 'on') { o.parent = next; i++; }
    else if (k === 'offset') {
      const p = point(next);
      if (p) o.offset = p;
      else err('"offset" needs dx,dy, e.g. offset 0,-20');
      i++;
    }
    else if (k === 'of') { o.of = next; i++; }
    else if (k === 'hidden') o.hidden = true;
    else if (k === 'above') o.above = true;
    else if (k === 'dashed') o.dashed = true;
    else if (k === 'solid') o.dashed = false;
    else if (k === '->' || k === '--' || k === 'to') { o.head = k === '->' || (k === 'to' && type === 'arrow'); o.to = ref(next); i++; }
    else if (k === 'from') { o.from = ref(next); i++; }
    else if ((type === 'arrow' || type === 'line') && !o.from) o.from = ref(tok);
    else if (type === 'points' && point(tok)) o.points.push(point(tok));
    else err(`${type} ${id}: don't understand "${tok}"`);
  }
  // An object "on" another rides along at its anchor; "at"/"from" don't apply, only "offset".
  if (o.parent) [o.x, o.y] = o.offset || [0, 0];
  if ((type === 'arrow' || type === 'line') && !(o.from && o.to)) err(`${type} ${id} needs two ends, e.g. ${type} ${id} a -> b`);
  if (type === 'trail' && !o.of) err(`trail ${id} needs "of <object>"`);
  if (scene.steps.length) {
    o.hidden = true;
    scene.steps[scene.steps.length - 1].actions.push({ verb: 'show', id, props: { opacity: 1 }, after: 0, dur: 0.5 });
  }
  if (o.hidden) o.opacity = 0;
  scene.objects.push(o);
  scene.byId[id] = o;
}

const ACTIONS = ['move', 'show', 'hide', 'fade', 'color', 'set', 'rotate', 'scale', 'resize', 'highlight', 'wait'];

function parseAction(scene, t, err) {
  const verb = isQ(t[0]) ? '' : t[0].toLowerCase();
  const step = scene.steps[scene.steps.length - 1];
  if (!ACTIONS.includes(verb)) return err(`"${verb}" is not an action (${ACTIONS.join(', ')})`);
  if (verb === 'wait') {
    step.actions.push({ verb, id: null, props: {}, after: 0, dur: seconds(t[1]) ?? 1 });
    return;
  }
  const id = t[1];
  if (!scene.byId[id]) return err(`no object called "${id}"`);
  const a = { verb, id, props: {}, rel: {}, after: 0, dur: DEFAULT_DUR };
  const rest = t.slice(2);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    const next = rest[i + 1];
    if (isQ(tok)) { a.props.text = tok.q; continue; }
    const k = tok.toLowerCase();
    if (k === 'in' || k === 'after') {
      const s = seconds(next);
      if (s === null) err(`"${k}" needs a time, e.g. ${k} 1s`);
      else a[k === 'in' ? 'dur' : 'after'] = s;
      i++;
    } else if ((k === 'to' || k === 'by') && point(next)) {
      const [x, y] = point(next);
      Object.assign(a.props, { x, y });
      if (k === 'by') Object.assign(a.rel, { x: true, y: true });
      i++;
    } else if ((k === 'to' || k === 'by') && num(next) !== null) {
      const key = { rotate: 'angle', scale: 'scale', fade: 'opacity' }[verb];
      if (!key) err(`${verb}: "${k} ${next}" needs x,y`);
      else {
        a.props[key] = num(next);
        if (k === 'by') a.rel[key] = true;
      }
      i++;
    } else if (point(tok) && verb === 'move') Object.assign(a.props, { x: point(tok)[0], y: point(tok)[1] });
    else if (num(tok) !== null && ['rotate', 'scale', 'fade'].includes(verb)) a.props[{ rotate: 'angle', scale: 'scale', fade: 'opacity' }[verb]] = num(tok);
    else if (NUMERIC.includes(k) && num(next) !== null) { a.props[k] = num(next); i++; }
    else if (verb === 'color' && !a.props.color) a.props.color = tok;
    else if (k === 'color') { a.props.color = next; i++; }
    else err(`${verb} ${id}: don't understand "${tok}"`);
  }
  if (verb === 'show') a.props.opacity = 1;
  if (verb === 'hide') a.props.opacity = 0;
  if (verb === 'highlight') a.dur = Math.max(a.dur, 1);
  step.actions.push(a);
}

const ease = (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
const stepLength = (step) => Math.max(0.3, ...step.actions.map((a) => a.after + a.dur));

function initialState(scene) {
  const st = {};
  for (const o of scene.objects) {
    st[o.id] = { color: o.color, text: o.text, flash: 0 };
    for (const k of NUMERIC) st[o.id][k] = o[k];
  }
  return st;
}

// The state `t` seconds into `step`, starting from `from`.
function applyStep(from, step, t) {
  const st = {};
  for (const id in from) st[id] = Object.assign({}, from[id]);
  for (const a of step.actions) {
    if (!a.id) continue;
    const p = a.dur > 0 ? Math.min(Math.max((t - a.after) / a.dur, 0), 1) : (t >= a.after ? 1 : 0);
    if (p <= 0) continue;
    const s0 = from[a.id];
    const s = st[a.id];
    const e = ease(p);
    for (const [k, v] of Object.entries(a.props)) {
      if (k === 'text' || k === 'color') s[k] = v;
      else {
        const target = a.rel && a.rel[k] ? s0[k] + v : v;
        s[k] = s0[k] + (target - s0[k]) * e;
      }
    }
    if (a.verb === 'highlight') s.flash = p < 1 ? Math.sin(p * Math.PI) : 0;
  }
  return st;
}

function endStates(scene) {
  const out = [initialState(scene)];
  for (const step of scene.steps) out.push(applyStep(out[out.length - 1], step, Infinity));
  return out;
}

// Where an object is: links report their tip, objects "on" another follow it.
function anchorOf(scene, st, id, depth = 0) {
  const o = scene.byId[id];
  const s = st[id];
  if (!o || !s || depth > 20) return { x: 0, y: 0 };
  if (o.type === 'link') return linkEnds(scene, st, id, depth).tip;
  if (o.parent && scene.byId[o.parent]) {
    const p = anchorOf(scene, st, o.parent, depth + 1);
    return { x: p.x + s.x, y: p.y + s.y };
  }
  return { x: s.x, y: s.y };
}

function linkEnds(scene, st, id, depth = 0) {
  const o = scene.byId[id];
  const s = st[id];
  let base = { x: s.x, y: s.y };
  let angle = s.angle;
  const parent = o.parent && scene.byId[o.parent];
  if (parent && depth < 20) {
    const p = anchorOf(scene, st, o.parent, depth + 1);
    base = { x: p.x + s.x, y: p.y + s.y };
    if (parent.type === 'link') angle += linkEnds(scene, st, o.parent, depth + 1).angle;
  }
  const rad = (angle * Math.PI) / 180;
  return { base, angle, tip: { x: base.x + s.length * Math.cos(rad), y: base.y - s.length * Math.sin(rad) } };
}

// How far a line from the centre of `id` travels before leaving its shape.
function clipRadius(scene, st, id, dx, dy) {
  const o = scene.byId[id];
  const s = st[id];
  if (!o || !s) return 0;
  if (o.type === 'box') {
    const hw = (s.w * s.scale) / 2 + 3;
    const hh = (s.h * s.scale) / 2 + 3;
    return Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  }
  if (o.type === 'circle' || o.type === 'dot') return s.r * s.scale + 3;
  if (o.type === 'text' || o.type === 'tex') return s.size * 0.8;
  return 4;
}

function lineEnds(scene, st, o) {
  const end = (ref) => (ref.p ? { x: ref.p[0], y: ref.p[1] } : anchorOf(scene, st, ref.id));
  const a = end(o.from);
  const b = end(o.to);
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const dx = (b.x - a.x) / len;
  const dy = (b.y - a.y) / len;
  const ra = o.from.id ? Math.min(clipRadius(scene, st, o.from.id, dx, dy), len / 2) : 0;
  const rb = o.to.id ? Math.min(clipRadius(scene, st, o.to.id, dx, dy), len / 2) : 0;
  return { a: { x: a.x + dx * ra, y: a.y + dy * ra }, b: { x: b.x - dx * rb, y: b.y - dy * rb }, dx, dy };
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs, parent) => {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};
const setText = (el, text) => {
  el.textContent = '';
  const lines = String(text).split('\\n');
  lines.forEach((l, i) => {
    const span = svgEl('tspan', { x: 0, dy: i === 0 ? `${-(lines.length - 1) * 0.6}em` : '1.2em' }, el);
    span.textContent = l;
  });
};

// Renders a scene into `el` and steps through it.
class AnimPlayer {
  constructor(el, scene, renderMath) {
    this.scene = scene;
    this.renderMath = renderMath;
    this.states = endStates(scene);
    this.samples = {}; // step index → anchor samples of trailed objects
    this.index = 0;
    this.playing = false;
    this.frame = null;
    this.timer = null;

    const box = el.createDiv({ cls: 'anim-block' });
    box.addEventListener('mousedown', (e) => e.stopPropagation());
    this.svg = svgEl('svg', { viewBox: `0 0 ${scene.width} ${scene.height}`, class: 'anim-svg' }, box);
    this.svg.addEventListener('click', () => this.next());
    this.els = {};
    // Filled shapes go behind everything else, so a circle added later can't hide a dot.
    const behind = (o) => (o.type === 'box' || o.type === 'circle' ? 0 : 1);
    for (const o of [...scene.objects].sort((x, y) => behind(x) - behind(y))) this.els[o.id] = this.build(o);
    const foot = box.createDiv({ cls: 'anim-foot' });
    this.caption = foot.createDiv({ cls: 'anim-caption' });
    const bar = foot.createDiv({ cls: 'anim-controls' });
    const button = (icon, label, fn) => {
      const b = bar.createSpan({ cls: 'clickable-icon', attr: { 'aria-label': label } });
      setIcon(b, icon);
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        fn();
      });
      return b;
    };
    button('rotate-ccw', '从头开始', () => this.goto(0));
    button('chevron-left', '上一步', () => this.goto(this.index - 1));
    this.playBtn = button('play', '播放', () => (this.playing ? this.pause() : this.play()));
    button('chevron-right', '下一步', () => this.next());
    this.counter = bar.createSpan({ cls: 'anim-counter' });
    if (scene.errors.length) box.createDiv({ cls: 'anim-errors', text: scene.errors.slice(0, 6).join('\n') });
    this.goto(0);
  }

  build(o) {
    const g = svgEl('g', { class: `anim-obj anim-${o.type}` }, this.svg);
    const c = animColor(o.color);
    const parts = { g };
    if (o.type === 'box') {
      parts.shape = svgEl('rect', { rx: 8 }, g);
      parts.shape.style.fill = `color-mix(in srgb, ${c} 16%, var(--background-primary))`;
      parts.shape.style.stroke = c;
    } else if (o.type === 'circle' || o.type === 'dot') {
      parts.shape = svgEl('circle', {}, g);
      parts.shape.style.fill = o.type === 'dot' ? c : `color-mix(in srgb, ${c} 16%, var(--background-primary))`;
      parts.shape.style.stroke = c;
    } else if (o.type === 'arrow' || o.type === 'line' || o.type === 'link') {
      parts.shape = svgEl('line', { 'stroke-linecap': 'round' }, g);
      parts.shape.style.stroke = c;
      if (o.dashed) parts.shape.setAttribute('stroke-dasharray', '6 5');
      if (o.head) {
        parts.head = svgEl('polygon', {}, g);
        parts.head.style.fill = c;
      }
      if (o.type === 'link') {
        parts.joint = svgEl('circle', { r: o.width * 0.75 }, g);
        parts.joint.style.fill = 'var(--background-primary)';
        parts.joint.style.stroke = c;
      }
    } else if (o.type === 'trail' || o.type === 'points') {
      parts.shape = svgEl('polyline', { fill: 'none', 'stroke-linejoin': 'round' }, g);
      parts.shape.style.stroke = c;
      if (o.dashed) parts.shape.setAttribute('stroke-dasharray', '4 4');
    }
    if (o.type === 'tex') {
      parts.fo = svgEl('foreignObject', { width: 600, height: 120, x: -300, y: -60 }, g);
      parts.div = document.createElement('div');
      parts.div.className = 'anim-math';
      parts.fo.appendChild(parts.div);
    } else if (o.type !== 'trail' && o.type !== 'points') {
      parts.label = svgEl('text', { 'text-anchor': 'middle', 'dominant-baseline': 'central' }, g);
      parts.label.style.fill = ['text'].includes(o.type) ? c : 'var(--text-normal)';
    }
    parts.lastText = null;
    parts.lastColor = o.color;
    return parts;
  }

  draw(st, trails) {
    const scene = this.scene;
    for (const o of scene.objects) {
      const s = st[o.id];
      const p = this.els[o.id];
      p.g.setAttribute('opacity', Math.max(0, Math.min(1, s.opacity)));
      if (s.color !== p.lastColor) {
        const c = animColor(s.color);
        if (p.shape) {
          p.shape.style.stroke = c;
          if (o.type === 'box' || o.type === 'circle') p.shape.style.fill = `color-mix(in srgb, ${c} 16%, var(--background-primary))`;
          if (o.type === 'dot') p.shape.style.fill = c;
        }
        if (p.head) p.head.style.fill = c;
        if (p.joint) p.joint.style.stroke = c;
        if (p.label && o.type === 'text') p.label.style.fill = c;
        p.lastColor = s.color;
      }
      if (p.label && s.text !== p.lastText) {
        setText(p.label, s.text);
        p.lastText = s.text;
      }
      if (p.div && s.text !== p.lastText) {
        p.div.empty();
        p.div.appendChild(this.renderMath(s.text));
        p.lastText = s.text;
      }
      const glow = s.flash ? `drop-shadow(0 0 ${6 * s.flash}px ${animColor(s.color)})` : '';
      p.g.style.filter = glow;
      if (o.type === 'box' || o.type === 'circle' || o.type === 'dot' || o.type === 'text' || o.type === 'tex') {
        const at = anchorOf(scene, st, o.id);
        p.g.setAttribute('transform', `translate(${at.x} ${at.y}) rotate(${-s.angle}) scale(${s.scale})`);
        if (o.type === 'box') {
          Object.entries({ x: -s.w / 2, y: -s.h / 2, width: s.w, height: s.h }).forEach(([k, v]) => p.shape.setAttribute(k, v));
          p.shape.setAttribute('stroke-width', 1.5);
        } else if (p.shape) {
          p.shape.setAttribute('r', s.r);
          p.shape.setAttribute('stroke-width', 1.5);
          if (o.type === 'dot' && s.text) p.label.setAttribute('y', (o.above ? -1 : 1) * (s.r + s.size * 0.9));
        }
        if (p.label) p.label.style.fontSize = `${s.size}px`;
        if (p.div) p.div.style.fontSize = `${s.size}px`;
      } else if (o.type === 'arrow' || o.type === 'line') {
        const { a, b, dx, dy } = lineEnds(scene, st, o);
        const hl = o.head ? Math.max(8, s.width * 4) : 0;
        p.shape.setAttribute('x1', a.x);
        p.shape.setAttribute('y1', a.y);
        p.shape.setAttribute('x2', b.x - dx * hl * 0.8);
        p.shape.setAttribute('y2', b.y - dy * hl * 0.8);
        p.shape.setAttribute('stroke-width', s.width);
        if (p.head) {
          const bx = b.x - dx * hl;
          const by = b.y - dy * hl;
          const w = hl * 0.5;
          p.head.setAttribute('points', `${b.x},${b.y} ${bx - dy * w},${by + dx * w} ${bx + dy * w},${by - dx * w}`);
        }
        p.label.setAttribute('transform', `translate(${(a.x + b.x) / 2 - dy * 12} ${(a.y + b.y) / 2 + dx * 12 - 4})`);
        p.label.style.fontSize = `${s.size}px`;
      } else if (o.type === 'link') {
        const { base, tip } = linkEnds(scene, st, o.id);
        Object.entries({ x1: base.x, y1: base.y, x2: tip.x, y2: tip.y, 'stroke-width': s.width }).forEach(([k, v]) => p.shape.setAttribute(k, v));
        p.joint.setAttribute('cx', base.x);
        p.joint.setAttribute('cy', base.y);
        p.label.setAttribute('transform', `translate(${(base.x + tip.x) / 2} ${(base.y + tip.y) / 2 - s.width - 8})`);
        p.label.style.fontSize = `${s.size}px`;
      } else if (o.type === 'points') {
        p.shape.setAttribute('points', o.points.map((q) => q.join(',')).join(' '));
        p.shape.setAttribute('stroke-width', s.width);
      } else if (o.type === 'trail') {
        p.shape.setAttribute('points', (trails[o.id] || []).map((q) => `${q.x},${q.y}`).join(' '));
        p.shape.setAttribute('stroke-width', s.width);
      }
    }
  }

  // Anchor positions of trailed objects through step k (1-based), sampled.
  stepSamples(k) {
    if (this.samples[k]) return this.samples[k];
    const step = this.scene.steps[k - 1];
    const T = stepLength(step);
    const out = {};
    for (const o of this.scene.objects.filter((x) => x.type === 'trail')) out[o.id] = [];
    for (let i = 1; i <= 16; i++) {
      const st = applyStep(this.states[k - 1], step, (T * i) / 16);
      for (const id in out) out[id].push(anchorOf(this.scene, st, this.scene.byId[id].of));
    }
    return (this.samples[k] = out);
  }

  trails(k, partial) {
    const out = {};
    for (const o of this.scene.objects.filter((x) => x.type === 'trail')) {
      const pts = [anchorOf(this.scene, this.states[0], o.of)];
      for (let i = 1; i <= k; i++) pts.push(...this.stepSamples(i)[o.id]);
      if (partial) pts.push(...partial(o));
      out[o.id] = pts;
    }
    return out;
  }

  showCaption() {
    const n = this.scene.steps.length;
    const text = this.index === 0 ? (this.scene.title || (n ? '▶ / click to start' : '')) : this.scene.steps[this.index - 1].caption;
    this.caption.empty();
    // Inline $…$ in captions is rendered as math.
    text.split(/(\$[^$]+\$)/).forEach((part) => {
      if (/^\$[^$]+\$$/.test(part)) this.caption.appendChild(this.renderMath(part.slice(1, -1)));
      else if (part) this.caption.appendText(part);
    });
    this.counter.setText(`${this.index} / ${n}`);
  }

  stop() {
    if (this.frame) cancelAnimationFrame(this.frame);
    window.clearTimeout(this.timer);
    this.frame = null;
  }

  goto(i) {
    this.stop();
    this.index = Math.max(0, Math.min(i, this.scene.steps.length));
    this.draw(this.states[this.index], this.trails(this.index));
    this.showCaption();
    if (this.playing && i === 0) this.timer = window.setTimeout(() => this.next(), this.scene.pause * 1000);
  }

  next() {
    if (this.frame) return this.goto(this.index); // a click during a step jumps to its end
    if (this.index >= this.scene.steps.length) {
      if (this.playing && this.scene.loop) return this.goto(0);
      return this.pause();
    }
    const k = this.index + 1;
    const step = this.scene.steps[k - 1];
    const T = stepLength(step);
    const start = performance.now();
    this.index = k;
    this.showCaption();
    const tick = (now) => {
      const t = Math.min((now - start) / 1000, T);
      const st = applyStep(this.states[k - 1], step, t);
      this.draw(st, this.trails(k - 1, (o) => {
        const pts = [];
        for (let i = 1; i <= 16 && (T * i) / 16 <= t; i++) pts.push(anchorOf(this.scene, applyStep(this.states[k - 1], step, (T * i) / 16), o.of));
        pts.push(anchorOf(this.scene, st, o.of));
        return pts;
      }));
      if (t < T) this.frame = requestAnimationFrame(tick);
      else {
        this.frame = null;
        if (this.playing) this.timer = window.setTimeout(() => this.next(), this.scene.pause * 1000);
      }
    };
    this.frame = requestAnimationFrame(tick);
  }

  play() {
    this.playing = true;
    setIcon(this.playBtn, 'pause');
    if (this.index >= this.scene.steps.length) this.goto(0);
    else if (!this.frame) this.next();
  }

  pause() {
    this.playing = false;
    setIcon(this.playBtn, 'play');
    window.clearTimeout(this.timer);
  }
}

// ---------------------------------------------------------------------------
// ```manim``` — a ManimGL scene rendered to a video on this computer.
//
//   ```manim
//   quality: medium        (low 480p · medium 720p · hd 1080p)
//   scene: Gradient        (optional; the first Scene class otherwise)
//   ---
//   from manimlib import *
//   class Gradient(ThreeDScene): …
//   ```
// Videos are cached by a hash of the code in this plugin's manim-cache folder,
// so a block renders once; edit the code and it renders again.

const MANIM_DEFAULTS = {
  manimgl: '', extraPath: '/Library/TeX/texbin:/opt/homebrew/bin:/usr/local/bin', quality: 'medium', autoplay: true,
};
const MANIM_Q = { low: '-l', medium: '-m', hd: '--hd' };

function parseManim(src) {
  const { opts, body } = splitHeader(src);
  const code = body.replace(/^\s*\n/, '');
  const named = /^class\s+(\w+)\s*\([^)]*Scene[^)]*\)/m.exec(code);
  return {
    code,
    scene: opts.scene || (named ? named[1] : ''),
    quality: MANIM_Q[opts.quality] ? opts.quality : '',
    title: opts.title || '',
  };
}

// The useful end of a manimgl log: the Python error, or the last lines.
function manimError(log) {
  const lines = log.replace(/\x1b\[[0-9;]*m/g, '').split(/[\r\n]+/).map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim() && !/it\/s\]|^\s*\d+it \[/.test(l));
  const tb = lines.map((l) => l.trim()).lastIndexOf('Traceback (most recent call last):');
  const tail = tb >= 0 ? lines.slice(tb) : lines;
  const err = tail.filter((l) => /File ".*\.py", line \d+|Error|Exception|error:/.test(l));
  return (err.length ? err.slice(-6) : tail.slice(-6)).map((l) => l.trim()).join('\n').slice(0, 1200);
}

class ManimJobs {
  constructor(plugin) {
    this.plugin = plugin;
    this.running = new Map(); // hash -> promise
    this.queue = Promise.resolve();
  }

  get adapter() { return this.plugin.app.vault.adapter; }
  get dir() { return normalizePath(this.plugin.manifest.dir + '/manim-cache'); }
  full(p) { return this.adapter.getBasePath() + '/' + p; }
  videoPath(hash) { return `${this.dir}/${hash}.mp4`; }
  url(hash) { return this.adapter.getResourcePath(this.videoPath(hash)); }
  has(hash) { return this.adapter.exists(this.videoPath(hash)); }

  hash(job) {
    return require('crypto').createHash('sha1').update(job.scene + '\n' + job.quality + '\n' + job.code).digest('hex').slice(0, 12);
  }

  // One render at a time; the same code asked twice shares one render.
  render(job, hash, onLog) {
    if (this.running.has(hash)) return this.running.get(hash);
    const run = this.queue.catch(() => {}).then(() => this.run(job, hash, onLog));
    this.queue = run;
    this.running.set(hash, run);
    const done = () => this.running.delete(hash);
    run.then(done, done);
    return run;
  }

  async run(job, hash, onLog) {
    if (await this.has(hash)) return;
    if (!(await this.adapter.exists(this.dir))) await this.adapter.mkdir(this.dir);
    const py = `${this.dir}/${hash}.py`;
    await this.adapter.write(py, job.code);
    try {
      await this.spawn(job, hash, py, onLog);
    } finally {
      await this.adapter.remove(py).catch(() => {});
      await this.adapter.remove(`${this.dir}/${hash}_temp.mp4`).catch(() => {});
    }
    if (!(await this.has(hash))) throw new Error('manimgl 没有生成视频（场景名对吗？）');
  }

  spawn(job, hash, py, onLog) {
    const { spawn } = require('child_process');
    const s = this.plugin.settings;
    const bin = s.manimgl || require('os').homedir() + '/manim/.venv/bin/manimgl';
    const args = [this.full(py), job.scene, '-w', MANIM_Q[job.quality || s.quality] || '-m', '--video_dir', this.full(this.dir), '--file_name', hash];
    const env = Object.assign({}, process.env, { PATH: [s.extraPath, process.env.PATH].filter(Boolean).join(':') });
    return new Promise((resolve, reject) => {
      let log = '';
      const keep = (d) => { log = (log + d).slice(-20000); if (onLog) onLog(log); };
      const child = spawn(bin, args, { cwd: this.full(this.dir), env });
      const timer = window.setTimeout(() => { child.kill(); reject(new Error('渲染超过 5 分钟，已停止')); }, 5 * 60 * 1000);
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      child.on('error', (e) => { window.clearTimeout(timer); reject(new Error(`无法启动 manimgl（${bin}）：${e.message}`)); });
      child.on('close', (code) => {
        window.clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(manimError(log) || `manimgl 退出码 ${code}`));
      });
    });
  }

  // Delete cached videos no note uses any more.
  async prune() {
    const used = new Set();
    for (const f of this.plugin.app.vault.getMarkdownFiles()) {
      const text = await this.plugin.app.vault.cachedRead(f);
      const re = /^([ \t]*(?:>[ \t]?)*)```manim[ \t]*\n([\s\S]*?)^\1```/gm;
      let m;
      while ((m = re.exec(text))) {
        const pre = m[1];
        const src = m[2].split('\n').map((l) => (l.startsWith(pre) ? l.slice(pre.length) : l)).join('\n');
        const job = parseManim(src);
        used.add(this.hash(job));
      }
    }
    if (!(await this.adapter.exists(this.dir))) return 0;
    const { files } = await this.adapter.list(this.dir);
    let n = 0;
    for (const f of files) {
      const h = f.split('/').pop().replace(/\.\w+$/, '');
      if (!used.has(h)) { await this.adapter.remove(f); n++; }
    }
    return n;
  }
}

// ![[page.html]]: the vault file as a live page. srcdoc + sandbox="allow-scripts" gives it an
// opaque origin: no Obsidian, Node or vault access, no navigation of the app, no popups.
const HTML_EXTS = ['html', 'htm'];
const HTML_HEIGHT = 680;

class HtmlEmbed extends Component {
  constructor(ctx, file) {
    super();
    this.app = ctx.app;
    this.file = file;
    this.containerEl = ctx.containerEl;
    this.page = null;
    this.token = 0;
  }

  onload() {
    const el = this.containerEl;
    el.empty();
    el.addClass('html-embed');
    const box = this.box = el.createDiv({ cls: 'sandbox-block' });
    box.addEventListener('mousedown', (e) => e.stopPropagation());
    box.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); });
    const bar = box.createDiv({ cls: 'sandbox-bar' });
    bar.createSpan({ cls: 'sandbox-title', text: this.file.basename });
    const button = (icon, label, onClick) => {
      const b = bar.createSpan({ cls: 'clickable-icon', attr: { 'aria-label': label } });
      setIcon(b, icon);
      b.addEventListener('click', onClick);
    };
    button('rotate-ccw', '重新加载', () => this.loadFile());
    button('maximize-2', '放大', () => { if (this.page !== null) new HtmlModal(this.app, this.file.basename, this.page).open(); });
    this.frame = box.createEl('iframe', { cls: 'html-embed-frame', attr: { sandbox: 'allow-scripts' } });
    this.size();
    // |600 and |800x500 arrive as width / height attributes, also while the link is being edited.
    const mo = new MutationObserver(() => this.size());
    mo.observe(el, { attributes: true, attributeFilter: ['width', 'height'] });
    this.register(() => mo.disconnect());
    // Run only while near the screen (3D pages keep the GPU busy).
    this.near = false;
    const io = new IntersectionObserver((entries) => {
      this.near = entries[entries.length - 1].isIntersecting;
      this.show();
    }, { rootMargin: '1000px 0px' });
    io.observe(this.frame);
    this.register(() => io.disconnect());
    this.registerEvent(this.app.vault.on('modify', (f) => { if (f === this.file) this.loadFile(); }));
  }

  onunload() {
    this.token++;
    this.frame.remove();
    this.box.remove();
  }

  size() {
    const px = (name) => { const n = parseInt(this.containerEl.getAttribute(name), 10); return n > 0 ? n : 0; };
    const w = px('width');
    this.box.style.width = w ? `${w}px` : '';
    this.frame.style.height = `${px('height') || HTML_HEIGHT}px`;
  }

  async loadFile() {
    const token = ++this.token;
    let page;
    try { page = await this.app.vault.read(this.file); } catch (e) { page = null; }
    if (token !== this.token || page === null) return;
    this.page = page;
    this.shown = false;
    this.show();
  }

  show() {
    const want = this.near && this.page !== null;
    if (want === !!this.shown) return;
    this.shown = want;
    if (want) this.frame.srcdoc = this.page;
    else this.frame.removeAttribute('srcdoc');
  }
}

class HtmlModal extends Modal {
  constructor(app, title, page) {
    super(app);
    this.title = title;
    this.page = page;
  }

  onOpen() {
    this.modalEl.addClass('sandbox-modal');
    this.titleEl.setText(this.title);
    this.contentEl.createEl('iframe', { cls: 'html-embed-frame', attr: { sandbox: 'allow-scripts' } }).srcdoc = this.page;
  }

  onClose() {
    this.contentEl.empty();
  }
}

class SandboxPlugin extends Plugin {
  async onload() {
    // A frame may ask for a file from this plugin's assets folder (e.g. a 3D model too big for the note).
    this.registerDomEvent(window, 'message', async (e) => {
      const d = e.data;
      if (!d || typeof d.sandboxAsset !== 'string' || !e.source) return;
      if (![...document.querySelectorAll('iframe.sandbox-frame')].some((f) => f.contentWindow === e.source)) return;
      const reply = (x, transfer) => { try { e.source.postMessage(Object.assign({ sandboxAssetData: d.sandboxAsset, id: d.id }, x), '*', transfer || []); } catch (err) { /* frame gone */ } };
      if (!/^[\w-]+\.[\w]+$/.test(d.sandboxAsset)) return reply({ error: 'Bad asset name' });
      try {
        const buffer = await this.app.vault.adapter.readBinary(`${this.manifest.dir}/assets/${d.sandboxAsset}`);
        reply({ buffer }, [buffer]);
      } catch (err) { reply({ error: `Asset not found: ${d.sandboxAsset}` }); }
    });
    try {
      const code = await this.app.vault.adapter.read(this.manifest.dir + '/math3d.js');
      MATH3D_URL = 'data:text/javascript;base64,' + Buffer.from(code, 'utf8').toString('base64');
    } catch (e) {
      console.warn('sandbox: math3d.js not found', e);
    }
    const registry = this.app.embedRegistry;
    for (const ext of HTML_EXTS) {
      if (!registry || registry.isExtensionRegistered(ext)) continue;
      registry.registerExtension(ext, (ctx, file) => new HtmlEmbed(ctx, file));
      this.register(() => registry.unregisterExtension(ext));
    }
    this.settings = Object.assign({}, MANIM_DEFAULTS, await this.loadData());
    this.manim = new ManimJobs(this);
    this.registerMarkdownCodeBlockProcessor('manim', (src, el, ctx) => this.renderManim(src, el, ctx));
    this.addCommand({
      id: 'manim-prune',
      name: '清理不再使用的 Manim 视频',
      callback: async () => new Notice(`删掉了 ${await this.manim.prune()} 个不再使用的 Manim 视频`),
    });
    this.addSettingTab(new SandboxSettingTab(this.app, this));
    this.registerMarkdownCodeBlockProcessor('sandbox', (src, el, ctx) => this.render(src, el, ctx));
    this.registerMarkdownCodeBlockProcessor('anim', (src, el, ctx) => {
      const tex = (s) => {
        const m = renderMath(s, false);
        finishRenderMath();
        return m;
      };
      const player = new AnimPlayer(el, parseAnim(src), tex);
      const child = new MarkdownRenderChild(el);
      let io = null;
      if (player.scene.autoplay) {
        io = new IntersectionObserver((entries) => {
          for (const e of entries) if (e.isIntersecting && !player.playing) player.play();
        });
        io.observe(el);
      }
      child.onunload = () => {
        player.stop();
        player.pause();
        if (io) io.disconnect();
      };
      ctx.addChild(child);
    });
  }

  saveSettings() { return this.saveData(this.settings); }

  renderManim(src, el, ctx) {
    const job = parseManim(src);
    const box = el.createDiv({ cls: 'sandbox-block manim-block' });
    box.addEventListener('mousedown', (e) => { if (e.target.closest('.sandbox-bar, video, button')) e.stopPropagation(); });
    const bar = box.createDiv({ cls: 'sandbox-bar' });
    bar.createSpan({ cls: 'sandbox-title', text: job.title || (job.scene ? `Manim · ${job.scene}` : 'Manim 动画') });
    const body = box.createDiv({ cls: 'manim-body' });
    const btn = (icon, label, fn) => {
      const b = bar.createSpan({ cls: 'clickable-icon', attr: { 'aria-label': label } });
      setIcon(b, icon);
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); fn(); });
      return b;
    };
    if (!Platform.isDesktopApp) { body.createDiv({ cls: 'manim-status', text: 'Manim 只能在电脑上渲染' }); return; }
    if (!job.scene) { body.createDiv({ cls: 'anim-errors', text: '找不到 Scene 类（写 scene: 名字，或定义 class X(Scene)）' }); return; }
    const hash = this.manim.hash(job);
    let alive = true;
    const child = new MarkdownRenderChild(el);
    child.onunload = () => { alive = false; };
    ctx.addChild(child);

    const showVideo = () => {
      body.empty();
      const v = body.createEl('video', { cls: 'manim-video', attr: { controls: '', playsinline: '', preload: 'metadata', src: this.manim.url(hash) + '?' + hash } });
      v.muted = true;
      if (this.settings.autoplay) {
        const io = new IntersectionObserver((es) => { for (const e of es) { if (e.isIntersecting && v.paused && !v.ended && v.currentTime === 0) v.play().catch(() => {}); } }, { threshold: 0.6 });
        io.observe(v);
        child.register(() => io.disconnect());
      }
    };
    const start = (force) => {
      body.empty();
      const status = body.createDiv({ cls: 'manim-status', text: '正在用 Manim 渲染…' });
      const t0 = Date.now();
      const tick = window.setInterval(() => status.setText(`正在用 Manim 渲染…（${Math.round((Date.now() - t0) / 1000)} 秒）`), 1000);
      const go = force ? this.manim.adapter.remove(this.manim.videoPath(hash)).catch(() => {}) : Promise.resolve();
      go.then(() => this.manim.render(job, hash)).then(() => {
        window.clearInterval(tick);
        if (alive) showVideo();
      }, (err) => {
        window.clearInterval(tick);
        if (!alive) return;
        body.empty();
        body.createDiv({ cls: 'anim-errors manim-error', text: 'Manim 渲染出错：' + err.message });
        const again = body.createEl('button', { text: '重新渲染' });
        again.addEventListener('click', (e) => { e.stopPropagation(); start(true); });
      });
    };
    btn('rotate-ccw', '重新渲染', () => start(true));
    btn('maximize-2', '放大', () => {
      const m = new Modal(this.app);
      m.modalEl.addClass('sandbox-modal');
      m.titleEl.setText(job.title || job.scene);
      m.contentEl.createEl('video', { cls: 'manim-video', attr: { controls: '', autoplay: '', src: this.manim.url(hash) + '?' + hash } });
      m.open();
    });
    this.manim.has(hash).then((ok) => { if (alive) (ok ? showVideo() : start(false)); });
  }

  render(src, el, ctx) {
    const conf = parseSandbox(src);
    const box = el.createDiv({ cls: 'sandbox-block' });
    // Keep clicks on the frame and toolbar from opening the block's source in Live Preview.
    box.addEventListener('mousedown', (e) => e.stopPropagation());
    const bar = box.createDiv({ cls: 'sandbox-bar' });
    bar.createSpan({ cls: 'sandbox-title', text: conf.title || '交互演示' });
    const button = (icon, label, onClick) => {
      const b = bar.createSpan({ cls: 'clickable-icon', attr: { 'aria-label': label } });
      setIcon(b, icon);
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      });
    };
    const frame = box.createEl('iframe', { cls: 'sandbox-frame', attr: { sandbox: 'allow-scripts allow-pointer-lock', loading: 'lazy' } });
    frame.style.height = conf.height + 'px';
    let loaded = false;
    const load = () => {
      frame.srcdoc = buildPage(conf, themeColors());
      loaded = true;
    };
    const unload = () => {
      frame.srcdoc = '<!doctype html><html><body></body></html>';
      loaded = false;
    };
    button('rotate-ccw', '重新运行', load);
    button('maximize-2', '放大', () => new SandboxModal(this.app, conf).open());

    // Run only while near the screen.
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && !loaded) load();
        else if (!entry.isIntersecting && loaded) unload();
      }
    }, { rootMargin: '400px 0px' });
    io.observe(frame);
    const child = new MarkdownRenderChild(el);
    child.onunload = () => io.disconnect();
    ctx.addChild(child);
  }
}

class SandboxModal extends Modal {
  constructor(app, conf) {
    super(app);
    this.conf = conf;
  }

  onOpen() {
    this.modalEl.addClass('sandbox-modal');
    this.titleEl.setText(this.conf.title || '交互演示');
    const frame = this.contentEl.createEl('iframe', { cls: 'sandbox-frame', attr: { sandbox: 'allow-scripts allow-pointer-lock' } });
    frame.srcdoc = buildPage(this.conf, themeColors());
  }

  onClose() {
    this.contentEl.empty();
  }
}

class SandboxSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    containerEl.createEl('h3', { text: 'Manim 动画' });
    new Setting(containerEl).setName('manimgl 路径').setDesc('留空用 ~/manim/.venv/bin/manimgl')
      .addText((t) => t.setPlaceholder('~/manim/.venv/bin/manimgl').setValue(s.manimgl).onChange(async (v) => { s.manimgl = v.trim(); await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName('额外的 PATH').setDesc('LaTeX 和 ffmpeg 所在的文件夹')
      .addText((t) => t.setValue(s.extraPath).onChange(async (v) => { s.extraPath = v.trim(); await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName('默认画质').setDesc('代码块里写 quality: 可以单独指定')
      .addDropdown((d) => d.addOption('low', '480p（最快）').addOption('medium', '720p').addOption('hd', '1080p（最慢）').setValue(s.quality).onChange(async (v) => { s.quality = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName('滚动到视频时自动播放（静音）')
      .addToggle((t) => t.setValue(s.autoplay).onChange(async (v) => { s.autoplay = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName('清理视频缓存').setDesc('删掉笔记里已经不用的 Manim 视频')
      .addButton((b) => b.setButtonText('清理').onClick(async () => new Notice(`删掉了 ${await this.plugin.manim.prune()} 个视频`)));
  }
}

module.exports = SandboxPlugin;
Object.assign(module.exports, { parseManim, manimError, AnimPlayer, parseSandbox, buildPage, parseAnim, applyStep, endStates, anchorOf, linkEnds, lineEnds, tokenize });
