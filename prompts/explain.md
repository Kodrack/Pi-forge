---
description: Turn a piece of code into a simple-speak animated HTML explainer page (honest, verified against the code)
argument-hint: <file/folder> — <the ONE thing to explain>
---

Build an animated single-file HTML explainer page from real code, following the steps below
(they are the full recipe).
If `~/.pi/explain.local.md` exists, read it first: it is this machine's own addition (a longer
recipe file, a reference example of a good result) and wins over these steps where they differ.

TARGET: $ARGUMENTS
(expected: a file/folder + the ONE thing to explain — e.g. `checkpoint.py — how it counts repetitions`.
If the scope is missing or covers a whole system, ASK the user to narrow it to one thing before building.)

## Step 1 — read the ACTUAL code

- Read the real implementation, not just comments/docstrings.
- Scope strictly to the one thing requested; ignore the rest.
- Collect the REAL constants (names + values), the pipeline order, and what inputs the code
  actually receives — and, just as important, what it NEVER sees.

## Step 2 — simple speak, words only (show this to the user in chat)

- Explain it in plain, down-to-earth steps a colleague could retell.
- One physical analogy per step (compass, hinge, pen on paper — invent fitting ones).
- Use the code's exact numbers, not rounded prose.
- No page yet. This text becomes the page's copy — if a step can't be said simply here,
  it can't be animated honestly later.

## Step 3 — build the page

One self-contained `.html` file, saved NEXT TO the source code, then `open` it.

**BUILD IT IN SMALL CHUNKS — never send more than ~200 lines in a single tool call** (large
single-shot writes get truncated by the harness): first `write` the bare HTML skeleton with
anchor comments (`<!-- SECTIONS-END -->`, `// JS-END`), then add CSS, each STEP section, and
each JS function with separate small `edit` calls inserting before the anchors.

Requirements:
- **Live hero demo running the algorithm's REAL rules miniaturized in JS** (same thresholds,
  same logic) — never a canned animation pretending to be the algorithm.
- Numbered STEP sections matching the simple-speak explanation 1:1, each with a small
  animated or static canvas diagram.
- Real constant names/values in a monospace font throughout + a "recipe card" table of all
  of them at the end.
- Two consistent colors for the two concepts being told apart, used in every visual.
- An **HONESTY BOX** section: what the method cannot know / does not yet do.
- Vanilla JS + canvas, no frameworks, no build step; works by double-clicking the file.
  Google Fonts allowed (must degrade gracefully offline).
- `prefers-reduced-motion` respected (freeze to a meaningful static frame).
- Anything drawn that the algorithm does NOT receive as input must be labeled
  "not tracked — drawn for context only".

## Step 4 — honesty pass (MANDATORY, do not skip)

- Re-check the page claim by claim against the actual code.
- Fix every invention (the classic traps: drawing inputs the code never sees; calling a
  relative/integrated quantity an absolute one; explaining what comments SAY instead of
  what code DOES; showing only the happy path — the reject cases teach the most).
- Deliver a **claim → code-line mapping table** in the chat reply so the user can verify.

## Report back

Path of the page, what the hero demo runs, the claim → code-line table, and anything that
remains illustrative (labeled as such on the page).