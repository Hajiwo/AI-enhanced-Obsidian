---
name: "two-layer-learning"
description: "Use when the user asks what a concept means or wants to learn a topic: explain it as an intuitive example, bridge it to the field's exact terms, symbols and modules, then let the user choose to explore or ask."
---

# Two-layer learning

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

---

**12. Back to the door.** One sentence on what was solved and how. Add one line on what it connects to next in the learner's own work, if a real connection exists.

---

## Part 3 — The learner decides

Stop after the bridge. Don't add a quiz or a follow-up the learner didn't ask for. End with one short line offering the two directions, then follow whichever the learner picks:

- **Explore more.** Go one level deeper, take a neighbouring concept, or try a variant ("what if …"). Explain it with the same two layers, kept short, because the map already exists.
- **Ask questions.** Answer exactly what was asked. If the learner wants to be tested, ask one question that makes them produce, not recognize, preferably a Part 2 one ("which term disappears if …?"). When an answer shows a gap, use the table below.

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
- **Sources:** standard textbooks, original papers, official documentation. Mark anything unverified.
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
