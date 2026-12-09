# pipeline.json — REFERENCE FOR WRITING A RECIPE

A RECIPE is a folder `.pi/pipelines/<name>/` in the project, with `pipeline.json` + `prompts/*.md`.
Worked example: `examples/claims-audit/` (LIST → SCAN → COVERAGE → DEDUPE → VERIFY → IF → … → REPORT).
Validate with `run.py <name> --check`, preview with `run.py <name> --draw`.

Every item runs as ONE clean `pi -p` session: no extensions, skills, prompt templates or AGENTS.md — the step prompt + the generated output contract are the whole job.

## TOP LEVEL
| field | meaning |
|---|---|
| `name` | slug, also the folder under `pipeline-runs/` |
| `description` | one line, shown by `--recipes` |
| `params` | `{"PURPOSE": {"required": true, "help": "..."}, "X": {"default": "..."}}` — UPPER_CASE, become `{{PURPOSE}}` in prompts/globs. Frozen per run. |
| `common_prompt` | prompt file prepended to EVERY agent step (use `templates/common.md`) |
| `max_parallel` | pi sessions at the same time INSIDE one step (default 1 — a local model server usually answers one request at a time). `--parallel N` wins. |
| `max_attempts` | failed tries per item before the run STOPS and asks the user (default 3) |
| `model` | model for the pi sessions (`provider/id` pattern); default = pi's own default model. `--model` wins. |
| `pi_args` | extra `pi` arguments, e.g. `["-e", "/abs/path/thinking-guard.ts", "--thinking", "low"]` |

Built-in variables: `{{REPO}} {{RUN_DIR}} {{RECIPE_DIR}} {{ENGINE_DIR}} {{DATE}} {{RUN_NAME}}`, and in foreach steps `{{ITEM}}` (full path of the item file) + `{{ITEM_STEM}}` (its name without `.md`).

## STEP FIELDS (all kinds)
`id` (unique, short) · `title` (plain words, shown on the board) · `kind`: `agent` (default) | `list` | `coverage`.

## KIND `agent`
| field | meaning |
|---|---|
| `prompt` | prompt file (one job, one file) |
| `outputs` | files it must write, relative to the run folder. foreach → MUST contain `{{ITEM_STEM}}`. Their folders are created before the session starts. |
| `tools` | pi tools the session gets: `read`, `grep`, `find`, `ls`, `write` (read-only steps need nothing else). `edit` / `bash` can change things outside the run folder (pi cannot limit bash to some commands) → need `writes_approved`. |
| `foreach` | `{"glob": "issues/*.md"}` → one session per file (files starting with `_` are skipped). Legacy `only_if` also works. |
| `verdicts` | e.g. `["REAL","FALSE"]` → the output's LAST line must be `VERDICT: <one of them>` (checked by code). Needed for branching. |
| `when` | `{"step": "verify", "verdict": ["REAL"]}` → IF BRANCH: only items whose parent output says that verdict. Parent must be EARLIER and have `verdicts`. Verdicts no child takes are drawn as `(ends here)`. |
| `also_writes` | extra files the step writes that later steps use (e.g. `issues/I-NNN.md`), listed in the contract, not checked one by one |
| `requires` | extra regex lines the first output must contain (e.g. `"^ISSUES: \\d+\\s*$"`) |
| `max_chars` | size cap per output file (keeps the report step able to read everything — and keeps a local model's context small) |
| `scan_of` | id of a `list` step → the session gets its chunk's file list and MUST list each under `FILES READ:` |
| `writes_approved` | REQUIRED (and only with the user's explicit OK) for `edit` / `bash` |
| `no_side_notes` | true = no SIDE NOTES section asked |
| `max_parallel`, `model`, `pi_args`, `timeout_s` (default 3600) | per-step overrides |

THE ENGINE APPENDS AN "OUTPUT CONTRACT" TO EVERY PROMPT (files, tools, verdict words, required lines, size cap, FILES READ list, read-only rule, side notes). So prompts describe the JOB; never repeat the contract by hand.

## KIND `list` (CODE, NO AI) — ONLY WHEN THE USER ASKS TO "READ EVERYTHING"
`include` (globs relative to the repo, e.g. `["{{TARGET}}/**/*.py"]`), `exclude` (fnmatch, e.g. `"*/migrations/*"`; bin/obj/node_modules/.git/min.js/source maps are always excluded, binary files are skipped), `chunk_lines` (default 1500 — use ~600 for a small local model), `max_files` (default 8). Writes `<id>/files.txt`, `<id>/chunks.json`, `<id>/chunks/chunk-NNN.md`. Same-folder files stay together; a huge file gets its own chunk.

## KIND `coverage` (CODE, NO AI)
`of`: the scan step id. Proves every chunk file appears in `FILES READ:`; misses → those chunk outputs move to `_rejected/` and run again (max `max_rounds`, default 3). Writes `<id>/COVERAGE.md`.

## PATTERNS (the creator's vocabulary)
- **COLLECT** (1 session, `templates/collect.md`) → one file per item in `items/` = THE FOR-EACH LIST for later steps.
- **SCAN EVERYTHING** = `list` → agent foreach chunk with `scan_of` + `verdicts: [FOUND, NOTHING]` → `coverage` → **DEDUPE** (1 session → `issues/I-NNN.md` + `requires: ISSUES: n`). ALWAYS dedupe after a scan.
- **FOREACH** (`templates/foreach.md`) — one question per session per item.
- **VERIFY / DISPROVE** (`templates/verify.md`) — a fresh session tries to prove the previous step wrong. Use before anything expensive.
- **IF** = `verdicts` on the parent + `when` on each child.
- **INDEX** (1 session, `templates/index.md`) — needed when per-item sessions must COMPARE items (they only see their own item).
- **FOLLOW-UP / GAP ROUND** = unrolled: a step writes gap files in `gaps-r1/`, a later step foreach `gaps-r1/*.md`; max 3 rounds as separate steps. No loops in the engine.
- **REPORT** (1 session, `templates/report.md`, `requires: ["^## NUMBERS"]`) — built ONLY from files. Check its numbers against the folders yourself.

## RULES
- Every agent step writes ONE file per item. Never a shared file (side notes are collected by code).
- Steps are barriers, run top to bottom. Children of a branch come right after their parent (`--check` refuses anything in between).
- A `list` that matches 0 files STOPS the run (wrong TARGET / glob) — no AI step runs on nothing.
- The last single (non-foreach) agent step is the RESULT: its file is named in the `🏁 RUN DONE` line.
- Read-only by default. "Nothing found" is always a valid answer.
- One engine per run: `run.lock` in the run folder (refreshed every 30s) stops a second engine on the same run.
