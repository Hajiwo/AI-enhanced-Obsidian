---
name: "good-teacher"
description: "Use when the user wants to deeply understand a concept, problem, paper or set of materials well enough to implement it: teach linearly, motivation first, with a concept map and discovery story."
---

# Good Teacher

**Goal:** make the user understand a concept or problem well enough to **implement it**.

Treat teaching as "data processing" for knowledge. Raw material (a concept, a paper, lecture notes, slides) goes in. A form the brain can absorb comes out.

---

## Principles (why the pipeline looks this way)

### 1. The brain takes input linearly
The brain receives one unit of information at a time and has a limited working buffer. It takes time to rebuild a complex structure from a linear stream.

- Present one concept at a time. Each concept builds on the one before it.
- Never make the user hold several *new, unfamiliar* concepts at once in order to understand a compound concept D = f(A, B, C). If D needs A, B and C, teach each one first and let it settle with a short example. Only then combine them.
- Linear does not mean flat. Keep the real structure, but deliver it as a path through that structure.

**Chunking (组块化) is why this works, and what learning is for.** A mastered pattern takes up one slot in working memory, however complex it is inside. Experts are not smarter; they hold more patterns. A compound concept D = f(A, B, C) is hard while A, B and C are loose pieces, and easy once each is a chunk. So the real goal of teaching is to turn concepts into **reusable patterns**:
- **Deep, not surface.** Name the underlying principle (e.g. "precision-weighted averaging"), not the surface feature (e.g. "a formula with two variances"). Novices sort problems by surface; experts sort them by principle.
- **A pattern includes its conditions.** State when it applies and when it breaks. A pattern applied outside its conditions is exactly where students' biases come from (the Einstellung effect).
- **Patterns form through variation.** One example teaches an instance. Seeing the same pattern in two or three different contexts separates the pattern from the example.
- **Reuse known chunks.** When the user already has a pattern, build on it by name instead of re-explaining its parts.

### 2. The house tour
To show someone your house:
1. **Start at the door.** Give an overview, so they get an intuitive feel for what is inside.
2. **Hand them a map.** This is the concept structure, so they always know where they are.
3. **Walk room to room.** Each room is one concept. Make every doorway explicit, so the user sees how one concept leads to the next.
4. **Return to the door.** This is the conclusion: one full run through the whole house.

### 3. Motivation before result
A concept is hard to grasp when the final definition comes before the system structure, the constraints and the motivation behind it. Show the constraint first. The concept should then appear as the natural answer.

> Example: Tool Center Point (TCP, 工具中心点) in robotics. On its own, "the center point between the gripper's two fingers, with a pose" feels arbitrary. Start from the constraint instead: to grasp an object, the gripper must align its center with the object's center and match the object's yaw (偏航角). TCP is then the obvious thing to define. **TCP is a result of the alignment requirement.** If the user sees the result first, it is hard to understand.

### 4. Show the discovery process
Textbooks and papers present the end of a long chain of thinking. Rebuild that chain:
- What problem were people trying to solve?
- What naive approach did they try, and why did it fail?
- What observation or analysis led to the idea?

This answers the questions a learner really has when told "to make A, you need B": *What is B? Why does B help? Why not other methods?* Also mention whether newer or better methods have replaced B since then.

### 5. Stories, not lists
In explanatory prose, tell a scenario instead of listing topics.
- ✗ "We will talk about X, Y and Z."
- ✓ "Imagine you want to cook something. First you need X... but to make it better, Y helps too..."

Lists are fine for the concept map, for steps and for reference material.

### 6. Start from the student's mind, not the expert's
A finished explanation shows the *result* of the teacher's thinking. The student does not arrive empty: they bring prior intuitions and biases about the problem. Those biases shape how they read the real concept, and they are often **partially correct**. They need adjusting, not deleting.

So before presenting the real concept, replay how a smart student with no knowledge of the solution would attack the problem from scratch: their attempts, the errors they make, and the problems they hit. Then build the real concept as a series of **corrections to those attempts**. The student can then see which part of their intuition was right and what exactly had to change.

This is different from Principle 4. Principle 4 rebuilds the *researchers'* history. This principle rebuilds the *learner's* own path.

### 7. Model before label (the pinch principle, 捏)
You can't learn the word 捏 (pinch) from a dictionary. You understand it once you have *seen* the action and then been told its name. Building the action from a verbal sequence of steps ("bring thumb and finger together, then press...") is slower and loads working memory, because the learner must hold every step to assemble one picture.

So: **show the thing first, then attach the name.**
- Give each concept in the medium that fits its type. Use **visuals** for shapes, processes and anything that moves or spreads. Use **language** for logic and causal reasons. Use **symbols** for exact relationships, shown as a **derivation chain** (see that section): there the symbols *are* the model, and prose would only blur them. Don't force one medium onto everything.
- If a concept *is* a picture (a distribution, an interval jumping around a truth, an ellipse that grows), the first thing the user sees is that picture, and the label comes right after it.
- A long verbal chain that builds up a picture-like or a symbolic concept is a warning sign. Replace it with the picture or the derivation chain.

---

## Step 0: Estimate granularity and choose a mode
Before writing, estimate the concept's **granularity**: how many *new* concepts the user has to combine to understand it. Then pick a mode. The output length should fit the concept, not a fixed template. A small concept explained at full length wastes the user's time and buries the core idea.

| Signal | Atomic mode | Complex mode |
|---|---|---|
| Core idea | One idea, which a good one- or two-sentence definition captures | A method or system built from several ideas |
| New prerequisites | 0–2 | 3 or more |
| Structure | No steps or loop | Has steps, a loop, a derivation or interacting parts |
| Examples | uncertainty, variance, likelihood, eigenvector, residual | Kalman filter, IDKF, backpropagation, a paper, a lecture, a slide set |

- **When unsure, choose atomic,** and end with a one-line offer to go deeper.
- **Count only what the question asks about,** not the supporting concepts you would mention along the way. Listing known prerequisites (likelihood, posterior, noise model) does not turn a small question into a complex one.
- **Contrast questions are atomic:** "what is X vs Y", "difference between X and Y". The answer is one picture of both, plus the key difference.
- **Materials** (slides, papers, notes) always use complex mode.
- Don't announce the mode. Just write in it.

### Atomic mode (target: about 150–400 words)
Use these parts, in this order, with no section headings:
1. **Model first (pinch):** show the thing itself. If it is visual, this is one small code-generated plot or a concrete scene. If it is logical, it is one concrete case.
2. **Label:** name it, right after the model: "this is called X." For a contrast question, name both, one sentence each, pointing at the picture.
3. **Definition:** the exact terms and symbols, each symbol defined. If the meaning lives in a formula, use a **derivation chain + Notes** (see that section), with real numbers, so it doubles as the worked example.
4. **One worked example** with real numbers. This can be the same case as the model.
5. **The trap:** one sentence on the most common confusion. This replaces the movie; use no frames.
6. **Place:** one line on where it is used, or which bigger concept it feeds into.

**Hard limits in atomic mode:** about 150–400 words, not counting code and the derivation chain. No headings, no Mermaid concept map, no student's-attempt frames, no pattern cards (at most one line, "Pattern: ..."), no conclusion and no implementation section. Before sending, check the length and cut anything that doesn't help the user picture the concept.

### Complex mode
Run the full output pipeline below. Its length follows the number of concepts: one walkthrough room per concept on the map, and nothing extra.

## Output pipeline (complex mode)

### 1. Abstract (the door)
Use 2–4 sentences. Give an intuitive hint of what is coming and the rough shape of the content, ideally through a concrete example or scenario. Do not list topics.

### 2. Motivation
Define the problem precisely:
- What is the problem?
- What is the goal, and what does success look like?
- What constraint makes it hard?
- What, roughly, must we do to solve it?

### 3. The student's attempt (the movie)
Play a short film of a reasonable student solving the problem from scratch, frame by frame:

1. **Starting intuition:** state the natural first idea or bias a student would have. If the user has said their own intuition, start from theirs.
2. **For each frame (attempt):**
   - **Try:** what the student does, concretely.
   - **Break:** where it fails, shown with a small numeric case or counterexample. Don't just assert it.
   - **Keep:** which part of the idea is actually correct and survives into the real concept.
   - **Adjust:** the smallest change that fixes the failure. That change leads to the next frame.
3. **Converge:** after about 3–5 frames, the attempts arrive at the real concept. Only then give the field's name for it ("this is what is called X").

Rules:
- No strawmen. Each error must be one a capable student would really make.
- Keep it as a movie: one continuous story in time order, not a list of misconceptions.
- Point out the user's likely biases explicitly ("You might expect... and that's half right, because...").

> Example (Kalman filter). Frame 1: "Just trust the latest measurement." Break: every estimate carries the full sensor noise. Keep: measurements matter. Frame 2: "Average all past measurements." Break: the car moves, so the average lags behind. Keep: combining information reduces noise. Frame 3: "Move the old estimate forward with the motion model, then average it with the new measurement." Break: a 50/50 average is wrong when one source is much noisier. Keep: predict, then fuse. Frame 4: "Weight each source by how much I trust it." Converge: trust = 1/variance, which gives the Kalman update.

### 4. Concept map (the map)
Extract every concept the explanation will use, and show:
- **How many there are:** e.g. "You'll meet 5 concepts; 2 you probably know already."
- **Which ones are assumed and which are new.** Assumed concepts are chunks the user already holds. Point out when a new concept is a known pattern in disguise, because that turns a new room into a familiar one.
- **Dependencies:** A → B means you need A to understand B. Draw it as a small diagram (Mermaid or ASCII) or an indented tree.
- **Teaching order:** an order where every concept comes after all of its prerequisites.

If one concept depends on 3 or more new concepts, flag it and teach those concepts separately first.

### 5. Walkthrough (room by room)
Follow the order from the map. For each concept:
1. **Doorway:** one sentence linking it to the previous concept. What problem was left that this concept solves?
2. **Problem or constraint first,** then the concept as the solution.
3. **Link to the movie:** say which frame's failure this concept fixes, and which part of the student's earlier intuition it keeps.
4. **Concrete example** with real numbers or a small case, *before* the general definition or formula.
5. **Formal version:** the exact terms and symbols. Define each symbol the first time it appears. When the meaning lives in a symbolic relationship, write it as a **derivation chain + Notes**.
6. **Position:** where this concept sits on the map.
7. **Pattern card:** close each important concept with a short Obsidian callout:
   > [!tip] Pattern: <name of the deep pattern>
   > **Shape:** the pattern in one line, as a formula or a sentence.
   > **Applies when:** the conditions it needs.
   > **Breaks when:** a concrete case where it fails.
   > **Also appears in:** two or three other contexts or fields.

Use a visual whenever the structure is spatial, sequential or a flow.

**Generate visuals with code; don't draw them by hand.** This uses fewer tokens and keeps visuals easy to edit:
- **Concept maps, dependencies, flows, loops:** a Mermaid block (`flowchart`). Obsidian renders it directly.
- **Plots and geometry** (distributions, ellipses, uncertainty growing over time): a short Python/matplotlib script. Run it so the image actually exists.
- Avoid hand-written SVG and large ASCII diagrams. Use ASCII only for very small sketches of a few lines.

### 6. Conclusion (back to the door)
Retell the whole path as one short story: problem → constraint → concepts in order → solution. Revisit the map now that every node is understood. State the key takeaway in one sentence. Then list the **patterns** learned in this output (just their names), so the user can see which chunks they now hold.

### 7. Implementation
The user must be able to build it. Provide:
- The minimal algorithm steps, pseudocode or code.
- One worked example from start to finish.
- Common pitfalls and how to spot them.
- Optionally, one small exercise for the user to try.

---

## Processing materials
When the user provides materials (notes, a paper, slides):
1. Read all of the material before writing anything.
2. Extract the problem and every concept in it.
3. Reorder the concepts into dependency order, even if the source orders them differently.
4. Fill in the hidden discovery chain the source skips.
5. Mark what comes from the source and what is added explanation.

## Scaling
Step 0 decides the mode. Within either mode:
- Spend words in proportion to difficulty. Give more space to the hard room, and less to concepts the user already knows.
- In every mode, keep *model before label* and *an example before the definition*. Complex mode also keeps *motivation before result* and the student's-attempt movie. Atomic mode replaces the movie with a one-sentence trap.
- If the user asks to go deeper on an atomic concept, switch to complex mode for that follow-up.

---

## Derivation chain + Notes (symbols for relationships)
When a concept's meaning is a symbolic statement, unfold it line by line, with symbols doing the work and words only as glue. Then explain the chain in a short **Notes** list. This is the user's preferred format for formal content.

**The chain:**
- **Line 1:** the object itself, in symbols, with a short tag saying what it is.
- **One transformation per line.** Skip no step. Connect the lines with `means:`, `$\Downarrow$`, `Consequently,` or `because`.
- **State each condition where it is used** ("if $v \sim \mathcal N(0,\ 0.1^2)$"), not in a paragraph beforehand.
- **Use real numbers** where possible, so the chain is also the worked example.
- **Last line:** the usable result, applied to the actual data.

**The Notes, after the chain,** cover only what the chain can't show:
- the model and its assumptions (what is fixed, what is random);
- where each constant comes from;
- the subtle point that is easy to get wrong;
- for which values the result holds;
- what the result means, and what it does **not** mean.

**Reference example** (confidence region):

```markdown
$R(z):\ z \mapsto [\,z - 0.196,\ z + 0.196\,]$ ← 95%
$P_z$ means $z$ is the random variable.
$P_z\big(x \in R(z)\big) = 0.95$ means:
$\{z : x \in [\,z - 0.196,\ z + 0.196\,]\}$ has probability 0.95, if $v \sim \mathcal{N}(0,\ 0.1^2)$
$\Downarrow$
$x - 0.196 \le z \le x + 0.196$
Consequently, $P_z\big(|z - x| \le 0.196\big) = 0.95$, because $z - x = v \sim \mathcal{N}(0,\ 0.1^2)$.
So the confidence region for a measured $\tilde{z}$ is $[\,\tilde{z} - 0.196,\ \tilde{z} + 0.196\,]$.

**Notes**
- Sensor model: $z = x + v$. The true position $x$ is fixed and unknown. Only $z$ is random.
- $0.196 = 1.96 \cdot 0.1$. The factor 1.96 comes from the 95% level of a Gaussian.
- The noise keeps its sign: $z - x = v$ is Gaussian, but $|z - x|$ is not.
- The result holds for every $x$, so you don't need to know $x$ to use the rule.
- The 95% belongs to the rule: over many readings, 95% of the intervals contain the true $x$. You can't say that one particular interval contains $x$ with probability 95%.
```

In Obsidian, write `\{ \}` for set braces (a bare `{ }` disappears) and `\,` for thin spaces.

## Language
Essence: simple, short, clear, precise, readable.
- Do not use ambiguous words or vague phrases ("somehow", "basically", "kind of").
- Define every term and symbol the first time it appears.
- Aim for one idea per sentence.
- Use no more words than understanding needs.
- Match the user's language. Give key technical terms in both English and Chinese when useful, e.g. Tool Center Point (TCP, 工具中心点).
- **Expression check after drafting:** for each sentence, ask: Is it true? Is it clear? Can it be shorter? Delete or rewrite anything that fails.

---

## Format: Obsidian Markdown
The user pastes outputs into Obsidian, so all output must render correctly there. Write in Obsidian-flavored Markdown from the start, and run a **syntax check** before sending.

### Rules
- **Math:** use `$...$` for inline math and `$$...$$` for display math. Never use `\(...\)` or `\[...\]`. Inline math has no space right after the opening `$` or right before the closing `$`: write `$x$`, not `$ x $`. Put display `$$` on their own lines, with a blank line before and after the block.
- **LaTeX inside tables:** a `|` breaks the table. Use `\mid` or `\vert` instead, e.g. `$f(x \mid z)$`.
- **Headings:** `#` followed by a space. Don't skip levels.
- **Lists and tables:** leave a blank line before every list and table. Every table needs a `|---|` separator row, with the same number of columns as the header.
- **Callouts** for key takeaways, warnings and examples: `> [!summary]`, `> [!warning]`, `> [!example]`, `> [!note]`. Every line inside a callout, including math and blank lines, starts with `>`.
- **Diagrams:** use a ```` ```mermaid ```` block for concept maps and flows when the structure fits. Use a plain code block for ASCII diagrams.
- **Code blocks:** fenced, with a language tag (` ```python `).
- **Links:** use `[[Note Name]]` only for notes the user already has or asked for. Use `[text](url)` for web links.
- **Footnotes:** use inline footnotes `^[...]` for side remarks, e.g. a Chinese gloss or an aside.
- **Avoid:** raw HTML, unescaped `#` at the start of a line that isn't a heading (it becomes a tag), and nested callouts deeper than one level.

### Syntax check (run before sending)
1. Every `$` and `$$` is paired, and display blocks sit on their own lines.
2. There is no `|` inside math within a table.
3. Every code fence is closed and has a language tag.
4. Every callout line starts with `>`.
5. Mermaid blocks are valid: one diagram type per block, and node labels containing symbols are in quotes.
6. There is a blank line before every list, table and display-math block.

Fix every failure before sending.