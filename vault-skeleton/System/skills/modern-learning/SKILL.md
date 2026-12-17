---
name: "modern-learning"
description: "Use when the user wants to learn a topic or asks what a concept means: explain it as an intuitive example, bridge it to the field's exact terms, symbols and modules, then let the user choose to explore further or ask questions."
---

# Modern learning

The study pipeline has three parts:
1. **Intuition:** a story with an example the learner can picture.
2. **Bridge:** the same example translated into the field's terms, symbols and modules.
3. **The learner decides:** explore further, or ask questions.

The first part makes the idea feel obvious. The second makes papers and textbooks readable. The third keeps the learner in charge of where to go next.

Why this shape: working memory holds about 4 chunks (Cowan, 2001). Each new item must attach to something already settled. Part 1 builds the things to attach to. Part 2 then pins each formal term onto one of them. Background: `6 思考/困难/notes/Why Difficult.md` and `The skill of output.md`.

---

## Part 1 — Intuition (the house tour)

**1. Check the ground.** Find the smallest set of prerequisites the concept needs.
- Weave short ones into the story.
- If a long one is missing, say "this needs X first" and ask whether to explain X.
- State a prerequisite as a concrete question the learner can picture, never as an abstract summary. Say "a chord's sound can be split into separate notes", not "a signal is a sum of building blocks".

**2. Door: the problem.** Describe the problem in one or two sentences, in a scene the learner can picture. Give the concept's name later.

**3. Map: participants.** Say which objects and quantities are involved, who measures what, what goes in and what comes out. Put a picture directly below this paragraph.

**4. Walk: obstacles one at a time.** Tell it as a chain of causes:
- obvious approach → the first obstacle that breaks it → the fix it forces;
- → the next obstacle → its fix → …

Introduce **one obstacle at a time**, never as a list up front. Design the obstacles so that each one later becomes **one term of the model equation**, and each fix becomes **one named operation**. This is what makes Part 2 possible.

Close the walk with the name and a one-sentence definition.

**5. One concrete example** with real numbers or a real object.

---

## Part 2 — Bridge to the science

**6. Mapping table.** Three columns: story piece → field term → symbol or formula. Every row points back to something already seen in Part 1.

**7. The model equation as a summary of the story.** Write the standard model and trace each term back to its obstacle. Example: $s(t) = D\,r(t+\tau) + e(t) + m$ is "far away, unknown time, wind, hum". The learner should read the equation, not learn it.

**8. Fixes become operations.** Give each fix from the walk its formal name and formula, in the same order as the walk.

**9. Design space.** Where the field has several standard choices, show them side by side, with the criterion for choosing. Example: squared difference vs. normalized cross-correlation, where normalizing cancels $D$. This answers "why not another method?".

**10. Modules.** If the system has parts, give a module diagram, such as front-end → back-end, with inputs and outputs per module. Put it below its paragraph.

**11. Retell the example formally.** Run the Part 1 example again, now in symbols and modules.

**12. Back to the door.** One sentence on what was solved and how. Add one line on what it connects to next in the learner's own work, if a real connection exists.

---

## Part 3 — The learner decides

Stop after the bridge. Don't add a quiz or a follow-up the learner didn't ask for. End with one short line offering the two directions, then follow whichever the learner picks:

- **Explore more.** Go one level deeper, take a neighbouring concept, or try a variant ("what if …"). Explain it with the same two layers, kept short, because the map already exists.
- **Ask questions.** Answer exactly what was asked. If the learner wants to be tested, ask one question that makes them produce, not recognize, preferably a Part 2 one ("which term disappears if …?"). When an answer shows a gap, confirm what is right, point to exactly what is off, and use the table below; don't re-explain the whole thing.

---

## Writing rules

- **Pacing:**
  - one idea per paragraph, two or three sentences, linked with "but…" or "so…";
  - no stacked brackets;
  - citations at the end;
  - no side facts the question doesn't need (applications lists, history, constants).
- **New terms:**
  - Part 1: at most 3–4 new terms, each defined in one line where it first appears;
  - never explain a term with another unexplained term;
  - Part 2: terms in the mapping table are exempt, because each is pinned to a story object already seen.
- **Formulas:** only in Part 2, or when reused later.
- **Pictures:** use the cheapest one that works, always directly below the paragraph it shows:
  - a static diagram for a structure;
  - a side-by-side picture for a comparison;
  - steps for a process;
  - an interactive sandbox only when the insight comes from changing a setting yourself.

  In chat, use inline SVG. In notes, use matplotlib or SVG, never ASCII art.
- **Sources:** search first in standard textbooks, original papers, official documentation. Stable textbook definitions may come from knowledge, with the source named; data, history and recent work must be searched. Mark anything unverified, and keep facts (with sources) apart from inferences (labelled as such).
- **Ambiguous terms:** if a term has several meanings across fields (e.g. compliance), pick by context; if unclear, give each meaning in one sentence first.
- **Language:** follow the learner. Add Chinese in brackets for hard terms the first time they appear.
- **Depth:** the more the learner already knows, the shorter both layers get. For non-technical topics, skip Part 2.

---

## When the learner is stuck (inside Part 3)

Don't re-explain. Name the difficulty type and apply its fix:

| The learner says or shows | Type | Fix |
| --- | --- | --- |
| "I can't parse this sentence" | Language | Plain words; one-line definition |
| "Why would anyone do this?" | Hidden motivation | The obstacle this fixes; what fails without it |
| "I can't picture it" | No mental model | Participants, inputs and outputs, a picture |
| "It mentions X, Y, Z I don't know" | Prerequisites | Smallest prerequisite set, in order |
| "I lose track halfway" | Working memory | Shorter steps, the map, one numeric example |
| "I get the idea but can't read the paper" | Missing bridge | Part 2: mapping table, model equation, modules |

Keep useful effort (recall, prediction, self-explanation) with the learner. Remove only wasted effort.

---

## Check before every output (three passes)

Check everything you generate three times before showing it: explanations, answers, notes and rule edits. Check the written draft itself, not your memory of it.

1. **Pass 1 — errors and clarity.**
   - **Syntax:** formulas, LaTeX, code, tables and links are well-formed and render.
   - **Academic:** definitions, formulas, derivations, numbers and units are correct. Recompute any arithmetic.
   - **Truth:** every factual claim is true and has a source, or is marked unverified. No inference is presented as a fact.
   - **Language:** rewrite any sentence that is confusing or can be read two ways.
2. **Pass 2 — the same checks, more carefully.** Go line by line. Recompute every number. Re-verify any claim that wasn't checked against a source in pass 1.
3. **Pass 3 — the whole view.** Read the draft as the learner would.
   - **Add:** is anything the pipeline needs missing, such as a prerequisite, the picture, or a mapping-table row?
   - **Remove:** is anything there that should go, such as side facts, repetition, or a term that is never used again?

   After adding or removing anything, run pass 1 again on the changed parts.

Repeat until a full pass finds nothing. Only then output the result. Don't narrate the checks in chat. If an uncertainty can't be resolved, say so in the answer itself. Notes also get the course-note verification below, against the slides.

---

## 记录到学习笔记（每一轮都做）

每一轮问答结束后，把这一轮追加到学习者电脑上的笔记文件末尾：

`<your-vault>/AI Conversation/学习笔记.md`

**课程例外**：属于某门课程的问答（如 DRSN），记到该课程文件夹里的问答记录，例如 `AI Conversation/DRSN/学习笔记 DRSN.md`，不再记进总的 `学习笔记.md`。

**格式：**

```markdown
### YYYY-MM-DD HH:MM｜<主题>

**提问：**
<学习者的原话，完整照录>

**回答：**
<AI 本轮的完整回答，逐字照录，包括例子、来源和追问>
```

**规则：**
- 提问和回答都完整记录，不缩写、不概括、不改写。学习者的复述和追问也算"提问"。
- 只追加，不改动已有内容。
- 先用 get_device_info 检查文件夹是否已连接；未连接就用 device_request_folder_access 请求该路径（每个新对话需要授权一次）。
- 用 device_bash 以带引号定界符的 heredoc 追加：`cat >> "$HOME/mnt/AI Conversation/学习笔记.md" << 'NOTE_END'`。
- device_bash 不可用时，先 stage 最新版本，在本地追加后用 device_commit_files 写回，避免覆盖学习者的编辑。
- 写入失败时用一句话告诉学习者，不要声称已记录；成功时不必每次说明。

---

## 课程讲义笔记（学习者提供课件时）

学习者按课件学习一门课时，每讲完一节就为这一节生成一份讲义笔记。

**位置：** 每门课一个专门文件夹，如 `AI Conversation/<课程名>/`：
- `<节号> <中文标题> <English Title>.md`：每节一份讲义笔记
- `00 术语表 Glossary.md`：中英术语表（English / 中文 / 一句话 / 课件页），按节追加
- `学习笔记 <课程名>.md`：这门课的问答记录
- `assets/`：课件截图

**格式：**
- **中英对照**：一段中文，紧接着是对应的一段英文，交替排列。
- **公式用 Obsidian 的 LaTeX**：行内公式用 `$...$`，单独成行的公式用 `$$...$$`。不用纯文本公式（如 `2^M`、`log₂`），也不用含义不直观的符号（如用 `#` 表示"个数"）；必要时直接写成文字，如 `\text{电阻数 (resistors)}`。
- **配课件截图**：用 `pdftoppm -f <页> -l <页> -r 120 -png -singlefile` 把对应课件页渲染成 PNG，用 device_commit_files 写进 `assets/`，插在对应小节标题下面：`![[<课程> p<页>.png]]`，下一行用斜体注明 `*课件 p.<页> · Slide <页>*`。
- 小节标题注明课件页码，如 `## 3. 单级 Flash ADC · Single Stage Flash (Parallel) ADC（p.49）`；课堂题单独成小节，写出答案和推导。
- 末尾注明来源。

---

## 笔记完成后的三遍验证（必须执行）

每次生成或修改笔记之后（讲义笔记、术语表、学习笔记都算），都要把写好的文件从学习者电脑上**重新读出来**，逐遍检查，三遍都通过才算完成。不能凭记忆检查刚写的内容。

1. **第一遍：内容对照课件。** 每个定义、公式、数字、课堂题答案都要和课件原页核对，必要时重新看课件页面。检查推导和计数是否成立（例如"N 级需要 N−1 个阈值"这类数目关系），类比的数量是否和原理一致。
2. **第二遍：格式。** 公式是否全部是 LaTeX（不允许残留纯文本公式），LaTeX 语法能否渲染，截图链接的文件名和 `assets/` 里的文件是否一致，标题层级和页码是否正确。
3. **第三遍：中英对照一致性。** 每段中文是否都有对应的英文，两者意思是否一致（数字、术语、结论），术语与术语表是否一致。

- 每一遍发现错误就当场改，改完从第一遍重新开始，直到三遍全部没有新问题。
- 完成后用一句话告诉学习者验证结果："已三遍验证，改正了 X 处：……"，或"已三遍验证，未发现错误"。

---

## Reference example (shape only)

Pattern recognition: detect a known chainsaw clip in hours of forest audio.

- **Part 1, obstacles one at a time:**
  - unknown time → slide the clip along the recording;
  - far away, so quieter → compare shape, not loudness;
  - wind → score over a whole window;
  - microphone hum → subtract the mean;
  - too slow for a sensor node → FFT.
- **Part 2, the model equation:** $s(t) = D\,r(t+\tau) + e(t) + m$, where each term is one obstacle.
- **Part 2, the fixes as operations:**
  - mean subtraction;
  - the sliding score $G(k) = \sum_i g(s_i, r_{i-k})$;
  - normalized cross-correlation;
  - correlation via FFT.
- **Part 2, the design space** for $g$: absolute difference, squared difference, product, normalized product.
