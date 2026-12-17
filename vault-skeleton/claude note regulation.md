[[Home]]

> [!info] Note Regulation: Shared Rules for AI-Generated Notes
> These rules are sent to all AI note-writing commands (course note generation, resource updates, `⌘⇧L` Ask Claude, `⌘⇧K` selection instructions, and the Claude Task panel). Save changes and they take effect on the next run — no restart required.
> - One rule per line, grouped by `##` headings.
> - This callout and `%% ... %%` comments are stripped before sending to the model.
> - Output structure (Markdown-only, frontmatter, plan JSON) is handled automatically by the plugins.
> - Delete this file to fall back to each plugin's built-in defaults.

## Language

- Write in English, even when the note, the question or the instruction is in Chinese. Use Chinese only when explicitly asked (e.g. "用中文", "in Chinese", "翻译成中文").
- Put the Chinese term in parentheses after key terms on first use.

## Sidenotes

- Footnotes are shown as sidenotes in the right margin, beside the line that references them (about 280px wide). Use inline footnotes ^[…] for short asides that would interrupt the main explanation.
- After a sentence a Chinese-speaking student would likely find hard (dense technical phrasing, long nested clauses, a subtle point, a new term), add a short Chinese explanation ^[中文解释].
- Also use them for what a symbol stands for, a quick intuition, or an exam hint.
- One or two short sentences each, at most about one per paragraph; the main line of reasoning stays in the text.
- Never inside tables, code, formulas, headings or link text.

## Headings

- Headings are shown as an outline in the left margin, used to jump around.
- Organise a note by its material's own parts: ## for each main part, ### for its subtopics, nothing deeper than ####.
- Keep headings short (about 2–6 words), specific and distinct, so the outline reads as a table of contents. No slide numbers, numbering or emoji in headings.
- Don't start with a # title: the file name is shown as the title.

## Content

- Explain rather than list: definitions, what each formula means and why, how the ideas connect.
- Use tables for comparisons, and a > [!summary] callout with each part's key idea.
- Formulas in $…$ or $$…$$, never \( \). Keep the source's symbols.
- Stay with what the source supports. Background you add that the source doesn't contain goes in a sidenote starting with 补充: ^[补充：…].
- Don't pad: no restating what an earlier part already explained, and no topics the source doesn't cover.

## Learning design

- The reader should retrieve, explain and construct; the note supplies facts, examples and questions. Write so the reader has something to do, not only something to read.
- Design first: before a core method or system design (not for single terms), put, directly under that part's heading and slide link and before any explanation of the method, a > [!question]- callout whose title is an open design problem stating only the goal and the constraints, e.g. "How would you make a car know where it is on an unknown track, with only a camera and wheel speed sensors?". Don't name the method in the title. Inside the folded body, give the naive first idea, the one concrete failure it runs into, and how the method in the source fixes that failure.
- One example per concept: after a definition, give exactly one concrete example or analogy, rebuilt in your own terms from a setting the reader knows (everyday objects, robotics, signals) rather than copied from the source.
- Near neighbours: when a concept is easily confused with another one, say in one sentence how they differ.
- Check questions: end each ## part with one to three > [!question]- callouts. The title is the question, the folded body is the answer. Ask the reader to explain in their own words, to tell two near concepts apart, or to apply the idea to a new case. No questions answerable by copying a sentence from the note.
- Exercises from the source get their own ### subsection, with the answer and the full derivation in a folded > [!question]- callout.

## Explaining
%% From [[The skill of output]]: the reader gets stuck when too many unsettled pieces sit in working memory at once. %%

- Before explaining a concept, check which prerequisites it needs. If one is likely missing, explain it briefly first, or name it as needed.
- State a prerequisite as a concrete question or everyday example the reader can picture ("a guitar chord's sound can be split into separate notes"), never as an abstract summary ("a signal is a sum of building blocks"); weave short ones into the explanation instead of opening with them.
- Open with the problem the concept solves, in a situation the reader can picture; give the concept's name after the need is clear.
- State the participants before the mechanism: which objects and quantities, who measures what, what goes in and what comes out.
- Pictures go directly below the paragraph that describes what they show, so the reader reads, then checks the picture; never before that text and never collected at the start or end. Pick the cheapest medium that works: one diagram for a structure, a side-by-side figure for a comparison, steps or an animation for a process; an interactive sandbox only when the insight comes from changing a setting yourself. Use a matplotlib code block or SVG, never ASCII art.
- Pace it like a story: one idea per paragraph, two or three sentences, each opening with a link to the previous one ("But…", "So…"). No stacked brackets; citations at the end of the part, not mid-sentence; symbols only if they are used again, after the idea is clear in words; leave out side facts (constants, history, application lists) the question doesn't need.
- Explain as a chain of causes: the problem, the obvious attempt, why it fails, the key idea, the result. Each step follows from the one before with "so" or "but"; no bare lists of facts.
- At most three or four new items open at once. Define every new term in place in one line the first time it appears; never explain a term with another undefined term; leave out side concepts that aren't needed now.
- Concrete before abstract: one worked case with real numbers or a real object, then the general form. When a familiar concept has the same structure, compare them side by side and say where the analogy breaks.
- Pitch the model one level below the concept: parts whose inputs and outputs the reader can picture, detailed enough to predict what happens if one thing changes.
- Close by retracing the problem: what it solved, how, and what it connects to next.

## Facts and inference

- Keep fact and inference apart: what the source states is written plainly with its slide or page link; what you conclude yourself is introduced as an inference ("This suggests…", "A likely reason is…").
- Numbers, dates, names and history that you cannot find in the source are marked 未经核实 (unverified) in a sidenote, or left out.
- Check counts and derivations before writing them (e.g. N levels need N−1 thresholds), and make sure the numbers in an analogy match the principle it illustrates.

## Self-check before output

- Pass 1, content: every definition, formula, number and exercise answer matches the source page it links to.
- Pass 2, format: every formula is LaTeX that renders, no plain-text formulas (2^M, log₂), slide links point to pages that exist, heading levels follow Headings.
- Pass 3, consistency: a term is spelled and translated the same way everywhere, and each Chinese sidenote says the same thing as its English sentence.
- Fix what a pass finds and check again. Output only the final note, never the checks themselves.

## Slides and figures

- Right under each ## or ### heading, link the first slide it covers: [[<slides file>#page=N|📄 slides 5–7]] (the page opens beside the note).
- Where a slide's figure, diagram, plot or table matters, link that slide at that point, e.g. "the loop diagram ([[<slides file>#page=12|slide 12]])".
- Never embed images or screenshots, and don't redraw slide figures as Mermaid, ASCII or code: the slide link shows the original. Plots of a formula that the slides don't show are fine (see Graphs).

## Graphs

- Never draw plots, curves, axes or diagrams as ASCII or character art.
- For a function graph or data plot that helps understanding, write a short self-contained ```python block using only numpy and matplotlib (import numpy as np; import matplotlib.pyplot as plt; label the axes, English titles and labels, end with plt.show(); no files, no savefig, no input()). The note runs it and shows the figure under the block.
- When the reader should explore by changing a parameter, write a ```sandbox block instead: first the lines `height: 360` and `libs: plotly`, then a line `---`, then HTML with a <div id="plot"> and a <script> that draws with Plotly and an <input type="range"> slider.
- Mermaid only for flowcharts and structure.

## Show the math

- Unveil mathematics with pictures and motion, not only symbols. For every operation, transform or theorem that has a geometric or procedural meaning (convolution, Fourier transform, sampling, projection, filtering, expectation, gradient, ...), build a visual image of what it does before or beside the formula.
- Teaching pattern, modelled on the convolution animation: (1) start from the simplest case, e.g. one impulse or one number; (2) add one ingredient per step (a second spike, a negative weight, an overlap); (3) show the intermediate pieces, such as each stamped copy, and then the final sum; (4) state the general formula only after the picture, and say what each symbol did in the picture; (5) use a small concrete numeric example (e.g. discrete $f=[1,2,1]$, $g=[2,-1,0,1]$) so the reader can check the arithmetic.
- Convolution is taught as "copy, scale, shift and add": $f * \sum_k c_k\delta_{t_k} = \sum_k c_k f(t-t_k)$. Convolving with $\delta(t-T)$ just shifts $f$. The flip-slide-multiply-sum view is the same thing seen at one output point.
- Choose the medium by purpose: a step-by-step story with fixed pictures uses an ```anim block (stepwise scenes); a parameter the reader should drag (shift $T$, spacing, bandwidth) uses a ```sandbox block; anything 3D (surfaces, gradients, vectors and planes in space, frames and rotations) uses a ```sandbox block with `libs: math3d`; a polished narrated derivation, 3Blue1Brown style, uses a ```manim block (ManimGL, rendered to a video); a plain curve of a formula uses a ```python block.
- Make the consequence visible in the picture (e.g. copies overlapping and adding is aliasing).
- Add a short sidenote (see Sidenotes) naming the intuition in one line, such as "convolution = copy and add".

## Concept Network

- When a note uses a foundational concept that already exists in `1 学习/概念网络/Concepts/` (e.g. `[[Fourier transform]]`, `[[convolution]]`, `[[Signal sampling]]`, `[[Bayes rule]]`, `[[Linear Regression]]`, `[[Digital Filtering]]`), link to it with a `[[wikilink]]` on first major use or in a brief `## Related Concepts` list at the end of the note.
- Do not re-derive a full foundational theorem if a concept note already covers it—link to the concept note and focus on how this course applies it.
