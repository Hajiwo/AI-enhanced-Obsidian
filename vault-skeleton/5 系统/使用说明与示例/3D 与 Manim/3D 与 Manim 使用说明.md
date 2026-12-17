[[Home]]
[[系统 Index]]

## Two tools

- **3D 演示**: an interactive 3D scene in the note that you can rotate and drag, made with `math3d` inside a `sandbox` block. It runs right away. ^[可以自己转动、拖滑块的 3D 场景，马上就能看]
- **Manim 动画**: a 3Blue1Brown-style video, made with ManimGL on this computer from a `manim` block. You can't interact with it, but it looks polished and is good for telling a derivation step by step. ^[3Blue1Brown 风格的讲解视频，在本机渲染，适合讲一段推导]
- To get one from Claude: select a passage, press ⌘⇧K, and choose **3D 演示** or **Manim 动画** (or write an instruction containing "3D", "三维", "Manim" or "视频"). If the result is wrong, hover the result's title and click ↻ 重新生成; errors are filled in for you.

## 3D 演示 (math3d)

Drag to rotate, scroll to zoom, right-drag to pan. The slider is in the top-right corner; ◀ ▶ at the bottom steps through the story.

```sandbox
height: 420
libs: math3d
title: Gradient on a surface
---
<script type="module">
import { scene } from 'math3d';
const s = scene({ range: 3 });
let a = 1;
const f = (x, y) => a * Math.sin(x) * Math.cos(y);
const surf = s.surface(f, { opacity: 0.85, wireframe: true });
const P = s.point([1, 0.5, f(1, 0.5)], { label: '$P$' });
const g = s.vector([0, 0, 0], { color: 'red', label: '$\\nabla f$' });
const path = s.curve(t => [2*Math.cos(t), 2*Math.sin(t), f(2*Math.cos(t), 2*Math.sin(t)) + 0.02], { t: [0, 2*Math.PI], color: 'orange', draw: 0 });
const place = () => { const x = 1, y = 0.5, z = f(x, y); P.set([x, y, z]); g.set([x + a*Math.cos(x)*Math.cos(y), y - a*Math.sin(x)*Math.sin(y), z], [x, y, z]); };
s.slider('$a$', 0.2, 2, 1, (v) => { a = v; surf.update(f); place(); });
s.steps([
  { text: 'The surface $z = a\\sin x\\cos y$.' },
  { text: 'A point $P$ and the gradient $\\nabla f$ at it.', run: () => place() },
  { text: 'A closed path on the surface.', run: (s) => s.play(1.5, k => path.draw(k)) },
], { reset: () => path.draw(0) });
s.frame([-2, -2, 0], [[0,-1,0],[1,0,0],[0,0,1]], { size: 0.8, label: '$\\{B\\}$' });
</script>
```

- Write `libs: math3d` and `import { scene } from 'math3d'` in a `<script type="module">`. z points up and points are `[x, y, z]`.
- Building blocks: `surface`, `parametric`, `curve` (with `draw(k)` to draw it in), `vector`, `point`, `points`, `plane`, `frame` (a rotated coordinate frame), `field`, `label` (with `$TeX$`), `slider`, `button`, `animate`, `play`, `steps`. The full list is at the top of `.obsidian/plugins/sandbox/math3d.js`. ^[积木：曲面、参数曲面、曲线、向量、点、平面、坐标系、向量场、标签、滑块、分步讲解]

## Manim 动画

The first time it's shown, the block renders on this computer (a few seconds to a minute), and after that the video is cached. Edit the code and it renders again. 🔄 in the block's bar renders again by hand; ⤢ enlarges it.

```manim
quality: low
---
from manimlib import *
class T3D(ThreeDScene):
    def construct(self):
        self.frame.reorient(-30, 70)
        axes = ThreeDAxes()
        surf = ParametricSurface(lambda u, v: axes.c2p(u, v, np.sin(u) * np.cos(v)), u_range=(-3, 3), v_range=(-3, 3))
        surf.set_color(BLUE).set_opacity(0.8)
        eq = Tex(r"z = \sin x \cos y").fix_in_frame().to_corner(UL)
        self.play(ShowCreation(axes), Write(eq))
        self.play(ShowCreation(surf), run_time=1)
        self.play(self.frame.animate.increment_theta(40), run_time=1)
```

- Settings line `quality:` takes low (480p, fastest), medium (720p, default) or hd (1080p). `scene:` names the class if the file has several.
- It uses the ManimGL in `~/manim/.venv` (the same one MathAnim uses), with LaTeX for formulas. If a render fails, the Python error shows in the block.
- Videos are kept in `.obsidian/plugins/sandbox/manim-cache`. The command 清理不再使用的 Manim 视频, or Settings → 交互沙盒 → 清理, deletes the ones no note uses any more. ^[视频缓存在插件文件夹里，可以一键清理不再用的]
