---
name: pipeline
description: Create step-by-step AI pipeline RECIPES (pipeline.json + one prompt per step) that the /pipeline command runs with one fresh local pi session per item — code owns the TODO list, every agent writes ONE file, code checks it, IF branches route items by VERDICT. Use when the user asks to build a repeatable multi-step AI process ("for each X do Y, then if Z…", "scan every file for…", "verify each finding"), or runs /pipeline new.
---

# pipeline — recipes for step-by-step AI runs

The ENGINE is `run.py` in this skill folder (`~/.pi/agent/skills/pipeline/` when installed). The USER runs recipes with the `/pipeline` command; the engine starts one `pi -p` session per item, checks each output file, and draws a live board above the prompt.

## YOUR JOB: WRITE RECIPES. NEVER RUN THE STEPS YOURSELF.
- Never do a step's work in this chat, never write a run's output files, never edit `pipeline-runs/`.
- "Done" is decided by the engine, never by you. The ONLY way you start a run is the `pipeline_run` tool.

## CREATE A RECIPE (`/pipeline new <idea>`)
The message says the MODE:
- **AUTO** (default): the user approved in advance. Do NOT ask for approval; ask a question only if the run is impossible without the answer. Write → check → draw → call `pipeline_run`.
- **REVIEW** (`--review`): after the drawing, ask "approve or change?"; call `pipeline_run` only after a clear yes.

1. QUESTIONS — REVIEW mode only (in AUTO, pick sensible defaults instead). Max 3 short questions per turn, skip what the idea already answers:
   - GOAL + the ONE-SENTENCE PURPOSE the agents hunt for.
   - INPUT: where do the items come from? (every file of a folder → `list` + scan; files the run makes → `foreach` glob)
   - PER ITEM: which jobs, in which order. BRANCHES: which step answers with which VERDICT words, what happens on each.
   - REPORT shape. Any step that must WRITE outside the run folder? (default NONE)
2. READ `SCHEMA.md` (this folder) and the example `examples/claims-audit/`.
3. WRITE `.pi/pipelines/<name>/pipeline.json` + `prompts/*.md` in the project, starting from `templates/`. ONE prompt = ONE job. Do not repeat the output contract — the engine appends it. Tools: `read`, `grep`, `find`, `ls`, `write`. Keep prompts short and `max_chars` small: the agents are local models.
4. CHECK + DRAW (from the project root):
   `python3 ~/.pi/agent/skills/pipeline/run.py <name> --check` → fix every ERROR.
   `python3 ~/.pi/agent/skills/pipeline/run.py <name> --draw` → paste its output in a code block EXACTLY AS PRINTED (from the `PIPELINE ·` line down). NEVER redraw or reword the board by hand — the user must see the same board the engine shows during the run. Under it, explain each node in one plain line. REVIEW mode: ask the user to approve or change, loop until approved.
5. START THE RUN: call the `pipeline_run` tool ONCE with the recipe name and the values of its required params (`{"recipe": "<name>", "params": {"TARGET": "…"}}`). If it answers NOT STARTED, fix what it says and call again. When it answers STARTED, STOP — the user watches the live board; do not poll or read the run files until asked.

## AFTER A RUN
The user may ask about results. Read the run folder (`pipeline-runs/<name>/<date>/`): `STATUS.md` (board), `TODO.md`, `REPORT.md`, `_side-notes.md`, `logs/` (prompt + output of every session). Answer from the files; recount numbers with `ls` / `grep` before quoting them.

## WITHOUT THE /pipeline COMMAND (plain terminal)
```
python3 ~/.pi/agent/skills/pipeline/run.py <name> --new --param KEY=VALUE …   # prints RUN DIR
python3 ~/.pi/agent/skills/pipeline/run.py --run-dir "<RUN DIR>"                              # full auto, resumes on re-run
python3 ~/.pi/agent/skills/pipeline/run.py --run-dir "<RUN DIR>" --status                     # the board
```
