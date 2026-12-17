// math3d — a small 3D math-demo kit on three.js for ```sandbox``` blocks.
//
//   libs: math3d
//   ---
//   <script type="module">
//   import { scene } from 'math3d';
//   const s = scene({ range: 3 });
//   const surf = s.surface((x, y) => Math.sin(x) * Math.cos(y));
//   s.slider('a', 0.2, 2, 1, (a) => surf.update((x, y) => a * Math.sin(x) * Math.cos(y)));
//   </script>
//
// Math convention: z points up. Points are [x, y, z] arrays. Colours are any
// CSS colour or a name from s.colors. Labels may contain $TeX$ (KaTeX).

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const css = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
const dark = () => getComputedStyle(document.documentElement).colorScheme === 'dark';

const PALETTE = {
  blue: '#4c8bf5', red: '#e5534b', green: '#3fb950', orange: '#f0883e', purple: '#a371f7',
  teal: '#2bb5a8', yellow: '#e3b341', pink: '#db61a2', gray: '#8b949e',
};

const v3 = (p) => (p instanceof THREE.Vector3 ? p.clone() : new THREE.Vector3(p[0] || 0, p[1] || 0, p[2] || 0));
const lerp = (a, b, k) => a + (b - a) * k;
const ease = (k) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);

function texHTML(text) {
  const s = String(text);
  if (!window.katex || !s.includes('$')) return null;
  return s.split(/(\$[^$]+\$)/).map((part) => {
    if (/^\$[^$]+\$$/.test(part)) {
      try { return window.katex.renderToString(part.slice(1, -1), { throwOnError: false }); } catch (e) { return part; }
    }
    return part.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  }).join('');
}

function setLabel(div, text) {
  const html = texHTML(text);
  if (html !== null) div.innerHTML = html;
  else div.textContent = text;
}

// Colour for a height value t in [0, 1]: blue → teal → yellow → red.
function colormap(t) {
  const stops = [[0, [0.23, 0.36, 0.86]], [0.35, [0.17, 0.71, 0.66]], [0.7, [0.89, 0.7, 0.25]], [1, [0.9, 0.33, 0.29]]];
  t = Math.min(1, Math.max(0, t));
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [a, ca] = stops[i - 1];
      const [b, cb] = stops[i];
      const k = (t - a) / (b - a);
      return new THREE.Color(lerp(ca[0], cb[0], k), lerp(ca[1], cb[1], k), lerp(ca[2], cb[2], k));
    }
  }
  return new THREE.Color(...stops[stops.length - 1][1]);
}

export function scene(opts = {}) {
  const o = Object.assign({ range: 3, axes: true, grid: true, camera: null, background: null, labels: ['x', 'y', 'z'], controls: true }, opts);
  const R = o.range;
  const fg = css('--fg', '#222');
  const muted = css('--muted', '#888');
  const accent = css('--accent', '#7a5af8');
  const colors = Object.assign({ fg, muted, accent }, PALETTE);
  const col = (c, d) => new THREE.Color(colors[c] || c || colors[d] || d);

  document.body.style.margin = '0';
  const root = document.createElement('div');
  root.style.cssText = 'position:fixed;inset:0;';
  document.body.appendChild(root);

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  root.appendChild(renderer.domElement);
  const labels = new CSS2DRenderer();
  labels.domElement.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
  root.appendChild(labels.domElement);

  const world = new THREE.Scene();
  if (o.background) world.background = col(o.background);
  const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  camera.up.set(0, 0, 1);
  camera.position.copy(o.camera ? v3(o.camera) : new THREE.Vector3(R * 2.2, -R * 2.6, R * 1.8));
  world.add(new THREE.HemisphereLight(0xffffff, 0x444466, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(R * 2, -R, R * 4);
  world.add(sun);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.target.set(0, 0, 0);
  controls.enabled = o.controls;

  const resize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w, h);
    labels.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  window.addEventListener('resize', resize);
  resize();

  // ---- UI: sliders (top right), caption + step buttons (bottom) ----
  const ui = document.createElement('div');
  ui.style.cssText = `position:absolute;top:8px;right:8px;display:flex;flex-direction:column;gap:4px;font:12px/1.3 var(--font,system-ui);color:${fg};`;
  root.appendChild(ui);
  const bottom = document.createElement('div');
  bottom.style.cssText = `position:absolute;left:8px;right:8px;bottom:8px;display:none;align-items:center;gap:8px;font:13px/1.4 var(--font,system-ui);color:${fg};`;
  root.appendChild(bottom);
  const panelBg = dark() ? 'rgba(30,30,36,.82)' : 'rgba(255,255,255,.85)';

  const updaters = [];
  let clock = 0;
  const s = {
    THREE, world, camera, controls, renderer, colors, range: R,

    // Any three.js object; returns it.
    add(obj) { world.add(obj); return obj; },
    remove(obj) { if (obj && obj.group) world.remove(obj.group); else world.remove(obj); },

    // A text or $TeX$ label at point p. → { set(p), text(t), el }
    label(p, text, { color, size = 14, offset = [0, 0] } = {}) {
      const div = document.createElement('div');
      div.style.cssText = `color:${colors[color] || color || fg};font:${size}px/1.2 var(--font,system-ui);transform:translate(${offset[0]}px,${offset[1]}px);white-space:nowrap;text-shadow:0 0 3px ${dark() ? '#000' : '#fff'};`;
      setLabel(div, text);
      const obj = new CSS2DObject(div);
      obj.position.copy(v3(p));
      world.add(obj);
      return { obj, el: div, group: obj, set(q) { obj.position.copy(v3(q)); return this; }, text(t) { setLabel(div, t); return this; }, visible(v) { obj.visible = v; return this; } };
    },

    // Arrow from `from` to `to`. → { set(to, from), group }
    vector(to, { from = [0, 0, 0], color = 'accent', label, radius = 0.025 * R / 3 } = {}) {
      const group = new THREE.Group();
      const mat = new THREE.MeshStandardMaterial({ color: col(color, 'accent'), roughness: 0.5 });
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, 1, 12), mat);
      const head = new THREE.Mesh(new THREE.ConeGeometry(radius * 3, 1, 16), mat);
      group.add(shaft, head);
      world.add(group);
      const lab = label ? s.label([0, 0, 0], label, { color }) : null;
      const api = {
        group,
        set(t, f = from) {
          const a = v3(f);
          const b = v3(t);
          const d = b.clone().sub(a);
          const len = d.length();
          group.visible = len > 1e-6;
          if (!group.visible) return api;
          const headLen = Math.min(len * 0.35, radius * 8);
          shaft.scale.set(1, len - headLen, 1);
          shaft.position.set(0, (len - headLen) / 2, 0);
          head.scale.set(1, headLen, 1);
          head.position.set(0, len - headLen / 2, 0);
          group.position.copy(a);
          group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
          if (lab) lab.set(b.clone().add(d.clone().multiplyScalar(0.12 * R / 3)));
          from = f;
          return api;
        },
        color(c) { mat.color = col(c); return api; },
        visible(v) { group.visible = v; if (lab) lab.visible(v); return api; },
      };
      return api.set(to, from);
    },

    // A dot. → { set(p) }
    point(p, { color = 'accent', size = 0.06 * R / 3, label } = {}) {
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(size, 20, 14), new THREE.MeshStandardMaterial({ color: col(color, 'accent'), roughness: 0.4 }));
      world.add(mesh);
      const lab = label ? s.label(p, label, { color, offset: [8, -8] }) : null;
      const api = {
        group: mesh,
        set(q) { mesh.position.copy(v3(q)); if (lab) lab.set(q); return api; },
        color(c) { mesh.material.color = col(c); return api; },
        visible(v) { mesh.visible = v; if (lab) lab.visible(v); return api; },
      };
      return api.set(p);
    },

    // Many dots (point cloud). pts: [[x,y,z], ...]. → { set(pts) }
    points(pts, { color = 'accent', size = 4 } = {}) {
      const geom = new THREE.BufferGeometry();
      const mat = new THREE.PointsMaterial({ color: col(color, 'accent'), size, sizeAttenuation: false });
      const obj = new THREE.Points(geom, mat);
      world.add(obj);
      const api = {
        group: obj,
        set(list) { geom.setAttribute('position', new THREE.Float32BufferAttribute(list.flatMap((q) => [q[0], q[1], q[2] || 0]), 3)); geom.computeBoundingSphere(); return api; },
      };
      return api.set(pts);
    },

    // Space curve t ↦ [x, y, z] as a tube. draw: 0..1 shows only the first part. → { update(fn), draw(k) }
    curve(fn, { t = [0, 1], color = 'accent', width = 0.03 * R / 3, samples = 300, draw = 1 } = {}) {
      const mat = new THREE.MeshStandardMaterial({ color: col(color, 'accent'), roughness: 0.45 });
      const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
      world.add(mesh);
      let f = fn;
      let k = draw;
      const build = () => {
        const n = Math.max(2, Math.round(samples * k));
        const pts = [];
        for (let i = 0; i <= n; i++) pts.push(v3(f(lerp(t[0], t[1], (i / n) * k))));
        mesh.geometry.dispose();
        mesh.geometry = pts.length > 1 && k > 0 ? new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), n, width, 8, false) : new THREE.BufferGeometry();
      };
      build();
      return {
        group: mesh,
        update(g) { f = g; build(); return this; },
        draw(kk) { k = Math.min(1, Math.max(0, kk)); build(); return this; },
        color(c) { mat.color = col(c); return this; },
        visible(v) { mesh.visible = v; return this; },
      };
    },

    // Graph z = f(x, y), coloured by height unless color is given. → { update(fn) }
    surface(fn, { x = [-R, R], y = [-R, R], color = null, opacity = 0.9, wireframe = false, n = 64, zRange = null } = {}) {
      const api = s.parametric((u, v) => [u, v, fn(u, v)], { u: x, v: y, color, opacity, wireframe, n, zRange });
      const update = api.update;
      api.update = (g) => update.call(api, (u, v) => [u, v, g(u, v)]);
      return api;
    },

    // Parametric surface (u, v) ↦ [x, y, z]. → { update(fn) }
    parametric(fn, { u = [0, 1], v = [0, 1], color = null, opacity = 0.9, wireframe = false, n = 64, zRange = null } = {}) {
      const geom = new THREE.PlaneGeometry(1, 1, n, n);
      const mat = new THREE.MeshStandardMaterial({
        color: color ? col(color) : 0xffffff, vertexColors: !color, side: THREE.DoubleSide,
        transparent: opacity < 1, opacity, roughness: 0.55, metalness: 0.05, flatShading: false,
      });
      const mesh = new THREE.Mesh(geom, mat);
      const wire = new THREE.LineSegments(new THREE.WireframeGeometry(geom), new THREE.LineBasicMaterial({ color: muted, transparent: true, opacity: 0.25 }));
      wire.visible = wireframe;
      const group = new THREE.Group();
      group.add(mesh, wire);
      world.add(group);
      let f = fn;
      const build = () => {
        const pos = geom.attributes.position;
        const zs = [];
        for (let i = 0; i <= n; i++) {
          for (let j = 0; j <= n; j++) {
            const p = f(lerp(u[0], u[1], j / n), lerp(v[0], v[1], i / n));
            const idx = i * (n + 1) + j;
            const ok = p && p.every((c) => Number.isFinite(c));
            pos.setXYZ(idx, ok ? p[0] : 0, ok ? p[1] : 0, ok ? p[2] : 0);
            zs.push(ok ? p[2] : 0);
          }
        }
        pos.needsUpdate = true;
        geom.computeVertexNormals();
        if (!color) {
          const lo = zRange ? zRange[0] : Math.min(...zs);
          const hi = zRange ? zRange[1] : Math.max(...zs);
          const cols = [];
          for (const z of zs) { const c = colormap(hi > lo ? (z - lo) / (hi - lo) : 0.5); cols.push(c.r, c.g, c.b); }
          geom.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
        }
        wire.geometry.dispose();
        wire.geometry = new THREE.WireframeGeometry(geom);
      };
      build();
      return {
        group,
        update(g) { f = g; build(); return this; },
        opacity(a) { mat.opacity = a; mat.transparent = a < 1; return this; },
        visible(vv) { group.visible = vv; return this; },
      };
    },

    // Plane through `point` with normal `normal`, drawn as a square of side `size`.
    plane(normal, { point = [0, 0, 0], size = 2 * R, color = 'blue', opacity = 0.25 } = {}) {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshStandardMaterial({ color: col(color), transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false }));
      const api = {
        group: mesh,
        set(nrm, pt = point) { mesh.position.copy(v3(pt)); mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), v3(nrm).normalize()); return api; },
        visible(v) { mesh.visible = v; return api; },
      };
      world.add(mesh);
      return api.set(normal, point);
    },

    // A coordinate frame (red x, green y, blue z) at `position`, rotated by a 3×3
    // matrix given as rows [[...],[...],[...]] (columns = the frame's axes). → { set(position, R) }
    frame(position = [0, 0, 0], rot = [[1, 0, 0], [0, 1, 0], [0, 0, 1]], { size = R / 3, label } = {}) {
      const axes = [s.vector([1, 0, 0], { color: 'red' }), s.vector([0, 1, 0], { color: 'green' }), s.vector([0, 0, 1], { color: 'blue' })];
      const lab = label ? s.label(position, label, { offset: [-14, 14] }) : null;
      const api = {
        set(p, m = rot) {
          const o = v3(p);
          for (let c = 0; c < 3; c++) axes[c].set(o.clone().add(new THREE.Vector3(m[0][c], m[1][c], m[2][c]).multiplyScalar(size)), o);
          if (lab) lab.set(o);
          position = p; rot = m;
          return api;
        },
        visible(v) { axes.forEach((a) => a.visible(v)); if (lab) lab.visible(v); return api; },
      };
      return api.set(position, rot);
    },

    // Arrows of a vector field F(x, y, z) on a grid; 2D fields: return z = 0.
    field(F, { x = [-R, R], y = [-R, R], z = [0, 0], step = R / 3, scale = 0.4, color = 'muted' } = {}) {
      const list = [];
      for (let a = x[0]; a <= x[1] + 1e-9; a += step) {
        for (let b = y[0]; b <= y[1] + 1e-9; b += step) {
          for (let c = z[0]; c <= z[1] + 1e-9; c += step) {
            const f = F(a, b, c);
            list.push(s.vector([a + f[0] * scale, b + f[1] * scale, c + (f[2] || 0) * scale], { from: [a, b, c], color, radius: 0.012 * R / 3 }));
          }
        }
      }
      return { arrows: list, visible(v) { list.forEach((l) => l.visible(v)); return this; } };
    },

    // Slider in the top-right panel; calls onChange(value) now and on every move.
    slider(name, min, max, value, onChange, { step = (max - min) / 200 } = {}) {
      const row = document.createElement('label');
      row.style.cssText = `display:flex;align-items:center;gap:6px;background:${panelBg};padding:3px 8px;border-radius:6px;`;
      const name_ = document.createElement('span');
      setLabel(name_, name);
      const input = document.createElement('input');
      Object.assign(input, { type: 'range', min, max, step, value });
      input.style.cssText = `width:120px;accent-color:${accent};`;
      const out = document.createElement('span');
      out.style.cssText = 'min-width:3.2em;text-align:right;font-variant-numeric:tabular-nums;';
      row.append(name_, input, out);
      ui.appendChild(row);
      const fire = () => { const v = Number(input.value); out.textContent = +v.toFixed(3); if (onChange) onChange(v); };
      input.addEventListener('input', fire);
      fire();
      return { get value() { return Number(input.value); }, set(v) { input.value = v; fire(); } };
    },

    // A button in the top-right panel.
    button(text, onClick) {
      const b = document.createElement('button');
      setLabel(b, text);
      b.style.cssText = `background:${panelBg};color:${fg};border:1px solid ${muted}55;border-radius:6px;padding:3px 8px;cursor:pointer;font:inherit;`;
      b.addEventListener('click', onClick);
      ui.appendChild(b);
      return b;
    },

    // Run fn(t, dt) every frame (t in seconds since start).
    animate(fn) { updaters.push(fn); return s; },

    // Tween over `seconds`: fn(k) with k eased from 0 to 1. Returns a promise.
    play(seconds, fn) {
      return new Promise((resolve) => {
        const start = clock;
        const tick = (t) => {
          const k = Math.min(1, (t - start) / seconds);
          fn(ease(k));
          if (k >= 1) { updaters.splice(updaters.indexOf(tick), 1); resolve(); }
        };
        updaters.push(tick);
      });
    },

    wait(seconds) { return s.play(seconds, () => {}); },

    // Step-by-step story: [{ text, run(s) }]. Each run may be async (use s.play).
    // Going back replays steps 0..i from a fresh state, so give a reset() when steps change things.
    steps(list, { reset, autoplay = false } = {}) {
      bottom.style.display = 'flex';
      const prev = document.createElement('button');
      const next = document.createElement('button');
      const cap = document.createElement('div');
      const count = document.createElement('span');
      for (const b of [prev, next]) b.style.cssText = `background:${panelBg};color:${fg};border:1px solid ${muted}55;border-radius:6px;padding:3px 10px;cursor:pointer;font:inherit;`;
      prev.textContent = '◀';
      next.textContent = '▶';
      cap.style.cssText = `flex:1;background:${panelBg};padding:4px 10px;border-radius:6px;`;
      count.style.cssText = `color:${muted};font-size:12px;`;
      bottom.append(prev, cap, count, next);
      let i = -1;
      let busy = false;
      const show = async (target) => {
        if (busy || target < 0 || target >= list.length) return;
        busy = true;
        if (target < i) {
          if (reset) reset(s);
          for (let j = 0; j <= target; j++) await runQuick(list[j]);
        } else {
          for (let j = i + 1; j <= target; j++) await (list[j].run ? list[j].run(s) : null);
        }
        i = target;
        setLabel(cap, list[i].text || '');
        count.textContent = `${i + 1}/${list.length}`;
        busy = false;
      };
      // Replays a step instantly (tweens jump to the end).
      const runQuick = async (step) => {
        const play = s.play;
        s.play = (sec, fn) => { fn(1); return Promise.resolve(); };
        s.wait = () => Promise.resolve();
        try { if (step.run) await step.run(s); } finally { s.play = play; s.wait = (sec) => play(sec, () => {}); }
      };
      prev.onclick = () => show(i - 1);
      next.onclick = () => show(i + 1);
      show(0).then(async () => { if (autoplay) for (let j = 1; j < list.length; j++) { await s.wait(1.2); await show(j); } });
      return { show, get index() { return i; } };
    },
  };

  // Axes with arrowheads, tick-free, and their labels; a light grid on z = 0.
  if (o.grid) {
    const grid = new THREE.GridHelper(2 * R, 2 * R, new THREE.Color(muted), new THREE.Color(muted));
    grid.rotation.x = Math.PI / 2;
    grid.material.transparent = true;
    grid.material.opacity = 0.22;
    world.add(grid);
  }
  if (o.axes) {
    const ends = [[R * 1.1, 0, 0], [0, R * 1.1, 0], [0, 0, R * 1.1]];
    ends.forEach((e, k) => {
      s.vector(e, { from: e.map((c) => -c * 0.9), color: 'muted', radius: 0.01 * R / 3 });
      if (o.labels && o.labels[k]) s.label(e.map((c) => c * 1.06), o.labels[k], { color: 'muted' });
    });
  }

  let last = performance.now();
  renderer.setAnimationLoop((now) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    clock += dt;
    for (const fn of updaters.slice()) {
      try { fn(clock, dt); } catch (e) { updaters.splice(updaters.indexOf(fn), 1); setTimeout(() => { throw e; }); }
    }
    controls.update();
    renderer.render(world, camera);
    labels.render(world, camera);
  });
  return s;
}

export { THREE };
