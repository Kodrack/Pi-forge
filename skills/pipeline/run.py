#!/usr/bin/env python3
"""
PIPELINE ENGINE — RUNS THE STEPS OF A RECIPE (pipeline.json) IN ORDER. CODE DECIDES, THE AI NEVER GUESSES.

THE IDEA
  - A RECIPE = pipeline.json + prompts/. EVERY RUN GETS ITS OWN FOLDER WITH A FROZEN COPY OF THE RECIPE.
  - EVERY AGENT STEP (AND EVERY foreach ITEM) = ONE FRESH SESSION THAT WRITES ONE FILE. NOTHING LIVES IN MEMORY.
  - "DONE" IS DECIDED BY CODE: THE OUTPUT FILE MUST EXIST AND PASS THE CONTRACT (VERDICT LINE, REQUIRED LINES,
    SIZE CAP, FILES READ). AN AGENT SAYING "I FINISHED" COUNTS FOR NOTHING.
  - STEPS ARE BARRIERS: THE NEXT STEP STARTS ONLY WHEN EVERY ITEM OF THE CURRENT STEP IS DONE.
  - CODE NODES (list, coverage) RUN INSIDE THIS SCRIPT, NO AI.
  - IF BRANCHES: A STEP WITH "when" ONLY GETS THE ITEMS WHOSE PARENT VERDICT MATCHES.
  - THE TODO LIST IS THE FILES: RE-RUNNING ANY COMMAND RESUMES, FROM ANY TERMINAL OR ANY NEW CHAT.

LIVE VIEW: events.log (ONE LINE PER EVENT), STATUS.md (THE ASCII FLOW BOARD), TODO.md (EVERY ITEM), _side-notes.md.

EVERY ITEM RUNS AS ONE CLEAN `pi -p` SESSION (LOCAL MODEL): NO EXTENSIONS / SKILLS / PROMPT TEMPLATES / CONTEXT
FILES, ONLY THE STEP'S TOOLS. THE /pipeline COMMAND (extensions/pipeline.ts) STARTS THIS SCRIPT IN THE BACKGROUND.

USAGE (FROM THE REPO ROOT)
  python3 run.py claims-audit --new --param TARGET=src --param PURPOSE="claims issues"   # NEW RUN
  python3 run.py claims-audit --new --limit 3 --param ...      # DRY RUN: ONLY 3 ITEMS PER STEP (FOLDER *_dryrun)
  python3 run.py claims-audit                                  # FULL AUTO, RESUMES THE LATEST RUN
  python3 run.py --run-dir <run folder> --status               # SHOW THE BOARD
  python3 run.py claims-audit --draw                           # PREVIEW THE FLOW, NO RUN NEEDED
  python3 run.py claims-audit --check                          # VALIDATE THE RECIPE
  python3 run.py --recipes                                     # LIST RECIPES + THEIR RUNS

STEP-BY-STEP FLAGS (DRIVE A RUN BY HAND, ONE ITEM AT A TIME)
  --plan   --prompt STEP [--item X]   --start STEP [--item X]   --finish STEP [--item X]
  --recover   --event TEXT   --redo STEP   --retry STEP [--item X]   --todo
"""
import argparse
import concurrent.futures
import datetime
import fnmatch
import glob
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time

# WINDOWS: A PIPED / REDIRECTED STDOUT IS cp1252 THERE, AND THE ENGINE RUNS WITH python -I, WHICH IGNORES
# PYTHONIOENCODING / PYTHONUTF8 → THE FIRST ▶ OR 🚀 KILLED IT BEFORE ANY AGENT STARTED. FORCE UTF-8 HERE.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
KINDS = ("agent", "list", "coverage")
CODE_KINDS = ("list", "coverage")
VERDICT_RE = re.compile(r"^\**VERDICT:\**\s*([A-Za-z0-9_\-]+)\s*$", re.M)
SIDE_TAG_RE = re.compile(r"\[\s*(?:→|->)\s*([^\]]+?)\s*\]")
BUILTIN_VARS = ("REPO", "RUN_DIR", "RECIPE_DIR", "ENGINE_DIR", "DATE", "RUN_NAME", "ITEM", "ITEM_STEM")
DEFAULT_EXCLUDE = ["*/bin/*", "*/obj/*", "*/node_modules/*", "*/.git/*", "*/.vs/*", "*/.idea/*", "*/__pycache__/*",
                   "*/wwwroot/lib/*", "*.min.js", "*.min.css", "*.map", "*.Designer.cs", "*/package-lock.json"]
MAX_BOXES = 24
# THE pi TOOLS A STEP MAY GET. edit / bash CAN CHANGE THINGS OUTSIDE THE RUN FOLDER (pi CANNOT LIMIT bash TO SOME
# COMMANDS) → THE STEP NEEDS "writes_approved": true
PI_TOOLS = ("read", "grep", "find", "ls", "write", "edit", "bash")
WRITE_TOOLS = ("edit", "bash")
LOCK_STALE_S = 120
STOPPING = threading.Event()


# ── SMALL HELPERS ────────────────────────────────────────

def fmt(seconds):
    seconds = int(seconds)
    if seconds >= 3600:
        return f"{seconds // 3600}h{(seconds % 3600) // 60:02d}m"
    return f"{seconds // 60}m{seconds % 60:02d}s" if seconds >= 60 else f"{seconds}s"


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def render(text, variables):
    # ONLY KNOWN {{VARS}} ARE REPLACED, SO THINGS LIKE docker '{{.Names}}' STAY UNTOUCHED
    for key, value in variables.items():
        text = text.replace("{{" + key + "}}", str(value))
    return text


def default_repo():
    # SKILL INSIDE A PROJECT (<repo>/.pi/skills/pipeline) → THAT PROJECT. OTHERWISE THE CURRENT FOLDER.
    candidate = os.path.abspath(os.path.join(ENGINE_DIR, "..", "..", ".."))
    if os.path.basename(os.path.dirname(os.path.dirname(ENGINE_DIR))) == ".pi" and candidate != os.path.expanduser("~"):
        return candidate
    return os.getcwd()


# ── RECIPES ──────────────────────────────────────────────

def recipe_roots(repo):
    return [os.path.join(repo, ".pi", "pipelines"), os.path.join(ENGINE_DIR, "examples")]


def find_recipe(repo, name):
    if os.path.isfile(os.path.join(name, "pipeline.json")):
        return os.path.abspath(name)
    for root in recipe_roots(repo):
        candidate = os.path.join(root, name)
        if os.path.isfile(os.path.join(candidate, "pipeline.json")):
            return candidate
    known = [os.path.basename(d) for r in recipe_roots(repo) for d in glob.glob(os.path.join(r, "*")) if os.path.isfile(os.path.join(d, "pipeline.json"))]
    sys.exit(f"NO RECIPE '{name}'. KNOWN: {', '.join(sorted(known)) or '(none)'}")


def load_pipeline(recipe_dir):
    try:
        pipeline = json.load(open(os.path.join(recipe_dir, "pipeline.json"), encoding="utf-8"))
    except json.JSONDecodeError as e:
        sys.exit(f"pipeline.json IS NOT VALID JSON: {e}")
    pipeline.setdefault("name", os.path.basename(recipe_dir.rstrip("/")))
    for step in pipeline.get("steps", []):
        kind = step.setdefault("kind", "agent")
        if kind == "list":
            step.setdefault("dir", step["id"])
            step["outputs"] = [f"{step['dir']}/chunks.json"]
        elif kind == "coverage":
            step.setdefault("dir", step["id"])
            step["outputs"] = [f"{step['dir']}/COVERAGE.md"]
        step.setdefault("title", step["id"])
    return pipeline


# ── CONTEXT: ONE RUN ─────────────────────────────────────

class Ctx:
    def __init__(self, repo, recipe_dir, run_dir, params, limit, parallel, model=None):
        self.repo, self.recipe_dir, self.run_dir = repo, recipe_dir, run_dir
        self.pipeline = load_pipeline(recipe_dir)
        self.steps = self.pipeline["steps"]
        self.ids = [s["id"] for s in self.steps]
        self.limit = limit
        self.parallel_override = parallel
        self.model_override = model
        self.params = params
        self.vars = {
            "REPO": repo, "RUN_DIR": run_dir or "", "RECIPE_DIR": recipe_dir, "ENGINE_DIR": ENGINE_DIR,
            "DATE": datetime.date.today().isoformat(), "RUN_NAME": self.pipeline["name"],
        }
        self.vars.update(params)
        self.state = State(run_dir) if run_dir else None

    def step(self, sid):
        if sid not in self.ids:
            sys.exit(f"UNKNOWN STEP '{sid}'. STEPS: {', '.join(self.ids)}")
        return self.steps[self.ids.index(sid)]

    def number(self, step):
        return self.ids.index(step["id"]) + 1

    def parallel(self, step):
        # A LOCAL MODEL SERVER USUALLY ANSWERS ONE REQUEST AT A TIME → DEFAULT 1
        return max(1, self.parallel_override or step.get("max_parallel") or self.pipeline.get("max_parallel", 1))

    def max_attempts(self):
        return int(self.pipeline.get("max_attempts", 3))


# ── STATE (RUNNING / FAILED / ATTEMPTS) — EVERYTHING ELSE IS DERIVED FROM FILES ──

class State:
    def __init__(self, run_dir):
        self.path = os.path.join(run_dir, "state.json")
        self.lock = threading.Lock()
        data = json.load(open(self.path, encoding="utf-8")) if os.path.isfile(self.path) else {}
        self.running = data.get("running", {})
        self.failed = data.get("failed", {})
        self.attempts = data.get("attempts", {})
        self.coverage_rounds = data.get("coverage_rounds", {})
        self.run_started = data.get("run_started", time.time())

    def save(self):
        write(self.path, json.dumps({"running": self.running, "failed": self.failed, "attempts": self.attempts,
                                     "coverage_rounds": self.coverage_rounds, "run_started": self.run_started}, indent=1))


# ── ITEMS + OUTPUTS + VERDICTS ───────────────────────────

def label_of(step, iv):
    return step["id"] + (f" · {iv['ITEM_STEM']}" if iv and "ITEM_STEM" in iv else "")


def outputs_of(ctx, step, iv):
    return [os.path.join(ctx.run_dir, render(o, iv or ctx.vars)) for o in step.get("outputs", [])]


def verdict_in(text):
    found = VERDICT_RE.findall(text)
    return found[-1].upper() if found else None


def verdict_of(ctx, step, iv):
    outs = outputs_of(ctx, step, iv)
    return verdict_in(read(outs[0])) if outs else None


def when_ok(ctx, step, iv):
    rule = step.get("when")
    if not rule:
        return True
    parent = ctx.step(rule["step"])
    v = verdict_of(ctx, parent, iv if parent.get("foreach") else None)
    return v in [w.upper() for w in rule["verdict"]]


def items_of(ctx, step):
    # foreach: ONE ITEM PER MATCHING FILE (SORTED), FILTERED BY only_if / when, CUT BY --limit
    spec = step.get("foreach")
    if not spec:
        return [None] if when_ok(ctx, step, None) else []
    items = []
    for path in sorted(glob.glob(os.path.join(ctx.run_dir, render(spec["glob"], ctx.vars)))):
        stem = os.path.splitext(os.path.basename(path))[0]
        if stem.startswith("_"):
            continue
        iv = dict(ctx.vars, ITEM=path, ITEM_STEM=stem)
        only_if = spec.get("only_if")
        if only_if:
            content = read(os.path.join(ctx.run_dir, render(only_if["file"], iv)))
            if not any(word in content for word in only_if["contains_any"]):
                continue
        if not when_ok(ctx, step, iv):
            continue
        items.append(iv)
    return items[:ctx.limit] if ctx.limit else items


def requires_of(step):
    rules = list(step.get("requires", []))
    if step.get("verdicts"):
        rules.append(r"^\**VERDICT:\**\s*(" + "|".join(re.escape(v.upper()) for v in step["verdicts"]) + r")\s*$")
    return rules


def chunk_files(ctx, list_step_id, stem):
    lst = ctx.step(list_step_id)
    data = json.loads(read(os.path.join(ctx.run_dir, lst["dir"], "chunks.json")) or "{}")
    return [f["path"] for f in data.get("chunks", {}).get(stem, [])]


def files_read(ctx, text):
    # THE "FILES READ:" SECTION: ONE "- path" PER LINE, ENDS AT A HEADING OR NON-LIST TEXT
    found, inside, started = set(), False, False
    for line in text.splitlines():
        s = line.strip()
        if re.match(r"^\**FILES READ\**:?\**", s, re.I):
            inside, started = True, False
            continue
        if not inside:
            continue
        if s.startswith("#") or (started and s and not s[0] in "-*"):
            inside = False
            continue
        if s[:1] in "-*":
            started = True
            p = s[1:].strip().strip("`")
            p = re.split(r"\s+\(|\s+✓|\s+—|\s+-\s|`", p)[0].strip()
            if p.startswith(ctx.repo + "/"):
                p = p[len(ctx.repo) + 1:]
            found.add(p)
    return found


def check_output(ctx, step, iv):
    """THE CONTRACT. RETURNS A LIST OF PROBLEMS — EMPTY LIST = DONE."""
    outs = outputs_of(ctx, step, iv)
    missing = [os.path.relpath(o, ctx.run_dir) for o in outs if not (os.path.isfile(o) and os.path.getsize(o) > 0)]
    if missing:
        return [f"missing {', '.join(missing)}"]
    if step["kind"] in CODE_KINDS:
        return []
    problems = []
    text = read(outs[0])
    for rule in requires_of(step):
        if not re.search(rule, text, re.M):
            problems.append(f"no line matching {rule}")
    cap = step.get("max_chars")
    if cap:
        for o in outs:
            if os.path.getsize(o) > cap * 1.2:
                problems.append(f"{os.path.relpath(o, ctx.run_dir)} too big ({os.path.getsize(o)} > {cap} chars)")
    if step.get("scan_of") and iv:
        expected = chunk_files(ctx, step["scan_of"], iv["ITEM_STEM"])
        got = files_read(ctx, text)
        lost = [f for f in expected if f not in got]
        if lost:
            problems.append(f"FILES READ misses {len(lost)} of {len(expected)}: {', '.join(lost[:4])}{' …' if len(lost) > 4 else ''}")
    return problems


def is_done(ctx, step, iv):
    return not check_output(ctx, step, iv)


# ── CODE NODE: LIST (FILES → CHUNKS) ─────────────────────

def is_binary(path):
    try:
        with open(path, "rb") as f:
            return b"\0" in f.read(8192)
    except OSError:
        return True


def run_list(ctx, step, log):
    include = [render(p, ctx.vars) for p in step.get("include", [])]
    exclude = DEFAULT_EXCLUDE + [render(p, ctx.vars) for p in step.get("exclude", [])]
    files = {}
    for pattern in include:
        for path in glob.glob(os.path.join(ctx.repo, pattern), recursive=True):
            if not os.path.isfile(path):
                continue
            rel = os.path.relpath(path, ctx.repo)
            if any(fnmatch.fnmatch(rel, e) or fnmatch.fnmatch("/" + rel, e) for e in exclude):
                continue
            if is_binary(path):
                continue
            with open(path, "rb") as f:
                data = f.read()
            files[rel] = data.count(b"\n") + (0 if data.endswith(b"\n") or not data else 1)
    limit = int(step.get("chunk_lines", 1500))
    max_files = int(step.get("max_files", 8))
    by_dir = {}
    for rel in sorted(files):
        by_dir.setdefault(os.path.dirname(rel), []).append(rel)
    # CHUNKS BY SIZE: FILES OF THE SAME FOLDER STAY TOGETHER, A HUGE FILE GOES ALONE
    chunks, current, current_lines = [], [], 0

    def flush():
        nonlocal current, current_lines
        if current:
            chunks.append(current)
        current, current_lines = [], 0

    for folder in sorted(by_dir):
        for rel in by_dir[folder]:
            n = files[rel]
            if current and (current_lines + n > limit or len(current) >= max_files):
                flush()
            current.append(rel)
            current_lines += n
        if current_lines >= limit / 2:
            flush()
    flush()

    out_dir = os.path.join(ctx.run_dir, step["dir"])
    if not files:
        # NOTHING TO READ = A WRONG TARGET / GLOB → STOP HERE INSTEAD OF RUNNING THE AI STEPS ON NOTHING.
        # NO chunks.json IS WRITTEN, SO THE STEP STAYS "NOT DONE" AND THE RUN STOPS.
        log(f"✗ LIST {step['id']}: NO FILES MATCHED {include} — check TARGET / the include globs "
            f"(relative to {ctx.repo}), then start a new run")
        return False
    shutil.rmtree(os.path.join(out_dir, "chunks"), ignore_errors=True)
    data = {"files": len(files), "lines": sum(files.values()), "chunk_lines": limit, "chunks": {}}
    for i, chunk in enumerate(chunks, 1):
        stem = f"chunk-{i:03d}"
        data["chunks"][stem] = [{"path": p, "lines": files[p]} for p in chunk]
        body = [f"# {stem} · {len(chunk)} files · {sum(files[p] for p in chunk)} lines", "", "FILES:"]
        body += [f"- {p}  ({files[p]} lines)" for p in chunk]
        write(os.path.join(out_dir, "chunks", stem + ".md"), "\n".join(body) + "\n")
    write(os.path.join(out_dir, "files.txt"), "\n".join(sorted(files)) + "\n")
    write(os.path.join(out_dir, "chunks.json"), json.dumps(data, indent=1))
    log(f"■ LIST {step['id']}: {len(files)} files, {data['lines']} lines → {len(chunks)} chunks (~{limit} lines each)")
    return True


# ── CODE NODE: COVERAGE (EVERY LISTED FILE WAS READ?) ────

def run_coverage(ctx, step, log):
    scan = ctx.step(step["of"])
    items = items_of(ctx, scan)
    expected_total, missing = 0, {}
    for iv in items:
        expected = chunk_files(ctx, scan["scan_of"], iv["ITEM_STEM"])
        expected_total += len(expected)
        lost = [f for f in expected if f not in files_read(ctx, read(outputs_of(ctx, scan, iv)[0]))]
        if lost:
            missing[iv["ITEM_STEM"]] = lost
    lst = ctx.step(scan["scan_of"])
    listed = json.loads(read(os.path.join(ctx.run_dir, lst["dir"], "chunks.json")) or "{}").get("files", 0)
    if not missing:
        note = f" · LIMITED RUN (--limit {ctx.limit}): {len(items)} chunks checked, not all {listed} files" if ctx.limit else ""
        write(os.path.join(ctx.run_dir, step["dir"], "COVERAGE.md"),
              f"COVERAGE: COMPLETE · {expected_total} of {listed} files read in {len(items)} chunks{note}\n")
        log(f"■ COVERAGE {step['id']}: {expected_total}/{listed} files read ✓")
        return True
    rounds = ctx.state.coverage_rounds.get(step["id"], 0) + 1
    ctx.state.coverage_rounds[step["id"]] = rounds
    ctx.state.save()
    if rounds > int(step.get("max_rounds", 3)):
        log(f"✗ COVERAGE {step['id']}: still {sum(len(v) for v in missing.values())} unread files after {rounds - 1} rounds — ASK THE USER")
        return False
    # MOVE THE INCOMPLETE OUTPUTS AWAY → THOSE CHUNKS ARE "TODO" AGAIN
    stamp = datetime.datetime.now().strftime("%H%M%S")
    for stem in missing:
        for o in outputs_of(ctx, scan, dict(ctx.vars, ITEM_STEM=stem)):
            if os.path.isfile(o):
                dest = os.path.join(ctx.run_dir, "_rejected", stamp, os.path.relpath(o, ctx.run_dir))
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                shutil.move(o, dest)
    log(f"↺ COVERAGE {step['id']} round {rounds}: {len(missing)} chunks missed files → back to TODO: {', '.join(sorted(missing))}")
    return "requeue"


# ── SIDE NOTES (REBUILT FROM ALL OUTPUT FILES, NEVER A SHARED WRITE) ──

_PLACES = {}


PLACE_GROUPS = ("services", "libs", "lib", "packages", "apps", "web", "mobile", "modules", "projects", "workloads")
PLACE_SKIP = {"node_modules", "bin", "obj", "dist", "build", "pipeline-runs", "__pycache__"}


def place_names(repo):
    # SHORT NAMES OF THE REPO'S MAIN PARTS: TOP FOLDERS + THE FOLDERS INSIDE GROUP FOLDERS (services/, packages/ …).
    # A DOTTED NAME KEEPS ONLY ITS LAST PART (acme.services.billing → billing)
    if repo not in _PLACES:
        names = set()
        for d in glob.glob(os.path.join(repo, "*")):
            base = os.path.basename(d)
            if not os.path.isdir(d) or base.startswith(".") or base.lower() in PLACE_SKIP:
                continue
            names.add(base.lower())
            if base.lower() in PLACE_GROUPS:
                for sub in glob.glob(os.path.join(d, "*")):
                    if os.path.isdir(sub) and not os.path.basename(sub).startswith("."):
                        names.add(os.path.basename(sub).lower().rsplit(".", 1)[-1])
        _PLACES[repo] = sorted(names, key=len, reverse=True)
    return _PLACES[repo]


def tool_problems(step):
    """THE STEP'S TOOLS MUST BE pi TOOLS; edit / bash ONLY WITH writes_approved."""
    problems = []
    for t in step.get("tools", []):
        if t not in PI_TOOLS:
            problems.append(f"tool '{t}': not a pi tool (use {', '.join(PI_TOOLS)})")
        elif t in WRITE_TOOLS and not step.get("writes_approved"):
            problems.append(f"tool '{t}' can change things outside the run folder (pi cannot limit it) → "
                            f"use read/grep/find/ls, or add \"writes_approved\": true ONLY if the user approved it")
    return problems


def normalize_tag(repo, tag):
    # "billing service", "services/acme.services.billing" → "billing"; UNKNOWN TAGS STAY AS WRITTEN
    t = tag.strip().lower()
    for name in place_names(repo):
        if re.search(r"(?<![a-z0-9])" + re.escape(name) + r"(?![a-z0-9])", t):
            return name
    starts = [n for n in place_names(repo) if n.startswith(t)]
    return starts[0] if len(starts) == 1 else t

def collect_side_notes(ctx):
    notes, seen_texts = {}, set()
    skip_top = {"recipe", "logs", "_rejected"}
    paths = []
    for root, dirs, files in os.walk(ctx.run_dir):
        rel_root = os.path.relpath(root, ctx.run_dir)
        if rel_root.split(os.sep)[0] in skip_top:
            dirs[:] = []
            continue
        for name in sorted(files):
            if name.endswith(".md") and name not in ("STATUS.md", "TODO.md", "_side-notes.md"):
                paths.append(os.path.join(root, name))
    # FILES IN STEP FOLDERS FIRST, FINAL FILES IN THE RUN FOLDER ITSELF (REPORT.md …) LAST → A COPIED NOTE KEEPS ITS ORIGIN
    paths.sort(key=lambda p: (os.path.dirname(p) == ctx.run_dir, p))
    for path in paths:
        inside = False
        for line in read(path).splitlines():
            s = line.strip()
            if re.match(r"^#+\s*SIDE NOTES", s, re.I):
                inside = True
                continue
            if inside and (s.startswith("#") or VERDICT_RE.match(s)):
                inside = False
            if not inside or not s[:1] in "-*":
                continue
            text = s[1:].strip()
            if not text or text.strip("().").lower() in ("none", "nothing", "n/a", "no side notes"):
                continue
            # A REPORT / INDEX STEP OFTEN COPIES NOTES FROM EARLIER FILES (WITH THEIR "_(from …)_" SUFFIX):
            # THE SAME NOTE TEXT COUNTS ONCE, FROM THE FIRST FILE THAT HAS IT
            text = re.sub(r"\s*_\(from [^)]*\)_", "", text).strip()
            if text in seen_texts:
                continue
            seen_texts.add(text)
            m = SIDE_TAG_RE.search(text)
            tag = normalize_tag(ctx.repo, m.group(1)) if m else "general"
            notes.setdefault(tag, []).append((os.path.relpath(path, ctx.run_dir), text))
    out = ["# SIDE NOTES — things noticed OUTSIDE the purpose (collected by code from every output file)", ""]
    for tag in sorted(notes):
        out.append(f"## → {tag} ({len(notes[tag])})")
        out += [f"- {text}  _(from {src})_" for src, text in notes[tag]]
        out.append("")
    if not notes:
        out.append("(none yet)")
    write(os.path.join(ctx.run_dir, "_side-notes.md"), "\n".join(out) + "\n")
    return {tag: len(v) for tag, v in notes.items()}


# ── VIEWS: STATUS OF EVERY STEP (USED BY BOARD, TODO, PLAN) ──

def views_of(ctx):
    views, blocked = {}, False
    for step in ctx.steps:
        v = {"step": step, "waiting": blocked, "items": [], "done": 0, "total": 0, "complete": False,
             "running": [], "failed": [], "verdicts": {}, "rows": []}
        if ctx.run_dir and not blocked:
            items = items_of(ctx, step)
            v["items"] = items
            v["total"] = len(items)
            for iv in items:
                label = label_of(step, iv)
                if label in ctx.state.running:
                    v["running"].append(label)
                    status = "running"
                elif is_done(ctx, step, iv):
                    v["done"] += 1
                    status = "done"
                    if step.get("verdicts"):
                        verdict = verdict_of(ctx, step, iv)
                        v["verdicts"][verdict] = v["verdicts"].get(verdict, 0) + 1
                elif label in ctx.state.failed:
                    v["failed"].append(label)
                    status = "failed"
                else:
                    status = "todo"
                v["rows"].append((iv, label, status))
            v["complete"] = v["done"] == v["total"]
            if not v["complete"]:
                blocked = True
        views[step["id"]] = v
    return views


def current_step(ctx, views):
    for step in ctx.steps:
        if not views[step["id"]]["complete"]:
            return step
    return None


# ── THE ASCII FLOW BOARD ─────────────────────────────────

def progress_text(ctx, view, preview):
    step = view["step"]
    if preview:
        if step["kind"] in CODE_KINDS:
            return "code, no AI"
        return "1 agent per item" if step.get("foreach") else "1 agent"
    if view["waiting"]:
        return "waiting"
    if step["kind"] == "list" and view["complete"]:
        data = json.loads(read(outputs_of(ctx, step, None)[0]) or "{}")
        return f"{data.get('files', 0)} files · {data.get('lines', 0)} lines → {len(data.get('chunks', {}))} chunks"
    if step["kind"] == "coverage" and view["complete"]:
        return read(outputs_of(ctx, step, None)[0]).strip().replace("COVERAGE: ", "")
    total = view["total"]
    if total == 0:
        return "nothing to do (0 items)"
    rows = view.get("rows", [])
    marks = {"done": "■", "running": "▶", "failed": "✗", "todo": "□"}
    if total <= MAX_BOXES:
        bar = "".join(f"[{marks[s]}]" for _, _, s in rows)
    else:
        filled = int(20 * view["done"] / total)
        bar = "█" * filled + "░" * (20 - filled)
    pct = f" {int(100 * view['done'] / total)}%" if total > MAX_BOXES else ""
    counts = "  " + " · ".join(f"{k} {n}" for k, n in sorted(view["verdicts"].items(), key=lambda x: str(x[0]))) if view["verdicts"] else ""
    return f"{bar}  {view['done']}/{total}{pct}{counts}"


def board(ctx, preview=False):
    views = {s["id"]: {"step": s, "waiting": True, "complete": False, "verdicts": {}} for s in ctx.steps} if preview else views_of(ctx)
    current = None if preview else current_step(ctx, views)
    children = {}
    for s in ctx.steps:
        if s.get("when"):
            children.setdefault(s["when"]["step"], []).append(s)
    params = "  ".join(f'{k}="{v}"' if " " in str(v) else f"{k}={v}" for k, v in ctx.params.items())
    width = 78
    lines = [f"PIPELINE · {ctx.pipeline['name']}" + (" · PREVIEW (nothing has run)" if preview else "") +
             (f" · LIMIT {ctx.limit} per step (dry run)" if ctx.limit else "")]
    if params:
        lines.append(params)
    if not preview:
        lines.append(f"run: {os.path.relpath(ctx.run_dir, ctx.repo)} · elapsed {fmt(time.time() - ctx.state.run_started)}")
    lines.append("─" * width)

    def icon(view):
        if preview or view["waiting"]:
            return "⏸"
        if view["complete"]:
            return "✓"
        if view.get("failed"):
            return "✗"
        return "▶"

    def node(step, first, rest):
        view = views[step["id"]]
        name = f"{ctx.number(step)} {step['id']}"
        kind = f"[{step['kind']}]" if step["kind"] in CODE_KINDS else ""
        # NODE ROWS ARE TUPLES, PADDED TO ONE COMMON COLUMN AT THE END
        lines.append((f"{first}{icon(view)} {name}", kind, progress_text(ctx, view, preview)))
        if not preview and step is current:
            if view.get("running"):
                names = [l.split(" · ")[-1] for l in view["running"]]
                lines.append(f"{rest}      running: {', '.join(names[:8])}{' …' if len(names) > 8 else ''}")
            if view.get("failed"):
                info = [f"{l.split(' · ')[-1]} ({ctx.state.attempts.get(l, 0)}/{ctx.max_attempts()})" for l in view["failed"]]
                lines.append(f"{rest}      failed : {', '.join(info[:6])}{' …' if len(info) > 6 else ''}")
        # BRANCHES: ONE LINE PER VERDICT GROUP, CHILD STEP DRAWN UNDER IT, UNUSED VERDICTS "ENDS HERE"
        if step.get("verdicts") and children.get(step["id"]):
            groups, used = [], set()
            for child in children.get(step["id"], []):
                words = [w.upper() for w in child["when"]["verdict"]]
                used.update(words)
                groups.append(("|".join(words), child, sum(view["verdicts"].get(w, 0) for w in words)))
            rest_words = [v.upper() for v in step["verdicts"] if v.upper() not in used]
            if rest_words:
                groups.append(("|".join(rest_words), None, sum(view["verdicts"].get(w, 0) for w in rest_words)))
            show_counts = not preview and view["complete"]
            for i, (label, child, count) in enumerate(groups):
                last = i == len(groups) - 1
                conn, cont = ("└─", "   ") if last else ("├─", "│  ")
                tag = f"{label} ({count})" if show_counts else label
                head = f"{rest}   {conn} {tag} ─→ "
                if child:
                    node(child, head, rest + "   " + cont + " " * (len(tag) + 5))
                else:
                    lines.append(head + "(ends here)")

    for step in ctx.steps:
        if not step.get("when"):
            node(step, "", "")
    col = max([len(l[0]) for l in lines if isinstance(l, tuple)] + [20]) + 2
    lines = [f"{l[0]:<{col}}{l[1]:<11}{l[2]}".rstrip() if isinstance(l, tuple) else l for l in lines]
    lines.append("─" * width)
    if not preview:
        if current:
            v = views[current["id"]]
            lines.append(f"NOW: step {ctx.number(current)} {current['id']} — {current['title']}")
            if current["kind"] not in CODE_KINDS and v["total"]:
                lines.append(f"     {v['done']} done · {len(v['running'])} running · {len(v['failed'])} failed · "
                             f"{v['total'] - v['done'] - len(v['running']) - len(v['failed'])} todo · parallel {ctx.parallel(current)}")
        else:
            lines.append("FINISHED ✓ — every step is done")
        notes = collect_side_notes(ctx)
        if notes:
            lines.append(f"SIDE NOTES: {sum(notes.values())} (" + ", ".join(f"→ {t} {n}" for t, n in sorted(notes.items())) + ")")
    lines.append("■ done  ▶ running  ✗ failed  □ todo  ⏸ waiting  ─→ only items with that VERDICT go there")
    return "\n".join(lines)


def todo_md(ctx):
    views = views_of(ctx)
    out = [f"# TODO · {ctx.pipeline['name']} · {os.path.relpath(ctx.run_dir, ctx.repo)}", "",
           "Built by run.py from the files. [x] done · [>] running · [!] failed · [ ] todo", ""]
    for step in ctx.steps:
        v = views[step["id"]]
        head = f"## {ctx.number(step)}. {step['id']} — {step['title']}"
        if v["waiting"]:
            out += [head + " — WAITING (step above not finished)", ""]
            continue
        out.append(f"{head} ({v['done']}/{v['total']})")
        if step.get("when"):
            out.append(f"_only items where {step['when']['step']} said VERDICT: {' or '.join(step['when']['verdict'])}_")
        for iv, label, status in v.get("rows", []):
            mark = {"done": "[x]", "running": "[>]", "failed": "[!]", "todo": "[ ]"}[status]
            name = iv["ITEM_STEM"] if iv else "(single run)"
            extra = ""
            if status == "done" and step.get("verdicts"):
                extra = f" — VERDICT: {verdict_of(ctx, step, iv)}"
            if status == "failed":
                extra = f" — attempt {ctx.state.attempts.get(label, 0)}/{ctx.max_attempts()}: {ctx.state.failed.get(label, '')}"
            out.append(f"- {mark} {name}{extra}")
        if not v.get("rows"):
            out.append("- (no items)")
        out.append("")
    return "\n".join(out) + "\n"


# ── EVENTS ───────────────────────────────────────────────

class Events:
    def __init__(self, ctx):
        self.ctx = ctx
        self.path = os.path.join(ctx.run_dir, "events.log")
        self.lock = threading.Lock()
        self.quiet = False

    def __call__(self, text):
        line = f"[{datetime.datetime.now().strftime('%H:%M:%S')}] {text}"
        with self.lock:
            if not self.quiet:
                print(line, flush=True)
            with open(self.path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
            self.ctx.state.save()
            self.refresh()

    def refresh(self):
        write(os.path.join(self.ctx.run_dir, "STATUS.md"), "```\n" + board(self.ctx) + "\n```\n")
        write(os.path.join(self.ctx.run_dir, "TODO.md"), todo_md(self.ctx))

    def start(self, label):
        with self.lock:
            self.ctx.state.running[label] = time.time()
            self.ctx.state.failed.pop(label, None)
        self(f"▶ STARTED  {label}")

    def finish(self, label, problems, seconds=None):
        with self.lock:
            started = self.ctx.state.running.pop(label, None)
            if seconds is None:
                seconds = time.time() - started if started else 0
            if problems:
                self.ctx.state.attempts[label] = self.ctx.state.attempts.get(label, 0) + 1
                self.ctx.state.failed[label] = "; ".join(problems)[:300]
            else:
                self.ctx.state.failed.pop(label, None)
        if problems:
            n = self.ctx.state.attempts[label]
            self(f"✗ FAILED   {label}  ({fmt(seconds)})  attempt {n}/{self.ctx.max_attempts()} · {'; '.join(problems)}")
        else:
            self(f"✓ DONE     {label}  ({fmt(seconds)})")


# ── ADVANCE: RUN CODE NODES, RETURN THE CURRENT AGENT STEP ──

def advance(ctx, log):
    """RUNS list/coverage NODES ON ITS OWN. RETURNS (status, step, views). status: finished | agent | stuck | failed."""
    for _ in range(100):
        views = views_of(ctx)
        step = current_step(ctx, views)
        if step is None:
            return "finished", None, views
        if step["kind"] == "list":
            if not run_list(ctx, step, log):
                return "failed", step, views
            continue
        if step["kind"] == "coverage":
            result = run_coverage(ctx, step, log)
            if result is False:
                return "failed", step, views
            continue
        view = views[step["id"]]
        stuck = [l for l in view["failed"] if ctx.state.attempts.get(l, 0) >= ctx.max_attempts()]
        pending = [r for r in view["rows"] if r[2] in ("todo", "failed")]
        if stuck and len(stuck) == len(pending) and not view["running"]:
            return "stuck", step, views
        return "agent", step, views
    return "failed", None, views_of(ctx)


# ── PROMPT = COMMON + STEP PROMPT + OUTPUT CONTRACT (GENERATED, SO IT ALWAYS MATCHES THE CHECKS) ──

def prompt_for(ctx, step, iv):
    vars_here = iv or ctx.vars
    parts = []
    common = ctx.pipeline.get("common_prompt")
    if common:
        parts.append(read(os.path.join(ctx.recipe_dir, common)))
    parts.append(read(os.path.join(ctx.recipe_dir, step["prompt"])))
    outs = outputs_of(ctx, step, iv)
    c = ["## OUTPUT CONTRACT — CHECKED BY CODE. IF ANY POINT IS MISSING, YOUR WORK IS THROWN AWAY AND REDONE.",
         f"- RUN FOLDER: {ctx.run_dir}",
         f"- TOOLS YOU MAY USE: {', '.join(step.get('tools', []))}",
         "- WRITE EXACTLY THESE FILES (and nothing else outside the run folder): " + ", ".join(outs)]
    if step.get("also_writes"):
        c.append("- ALSO WRITE these files (as your instructions describe; code does not check them one by one): "
                 + ", ".join(os.path.join(ctx.run_dir, render(o, vars_here)) for o in step["also_writes"]))
    if step.get("verdicts"):
        c.append(f"- THE LAST LINE of {os.path.basename(outs[0])} MUST BE EXACTLY `VERDICT: <WORD>` with WORD one of: "
                 + " | ".join(v.upper() for v in step["verdicts"]))
    for rule in step.get("requires", []):
        c.append(f"- {os.path.basename(outs[0])} MUST CONTAIN a line matching this regex: `{rule}`")
    if step.get("max_chars"):
        c.append(f"- KEEP EACH FILE UNDER {step['max_chars']} CHARACTERS. Short and exact beats long.")
    if step.get("scan_of") and iv:
        files = chunk_files(ctx, step["scan_of"], iv["ITEM_STEM"])
        c.append("- READ EVERY ONE OF THESE FILES FULLY (paths are relative to the repo root " + ctx.repo + "):")
        c += [f"    - {f}" for f in files]
        c.append("- Your file MUST contain a `FILES READ:` section listing each of them as `- <same path>` "
                 "(exactly as written above, one per line). Only list a file you really read to the end.")
    if not step.get("writes_approved"):
        c.append("- READ-ONLY STEP: change NOTHING in the repo or in any external system. Only write the files above.")
    if not step.get("no_side_notes"):
        places = sorted(place_names(ctx.repo))
        c.append("- Optional `## SIDE NOTES` section (before the VERDICT line): things you noticed OUTSIDE the purpose, "
                 "one `- [→ <where it points>] <what + file:line>` per line. Do NOT investigate them."
                 + (" For <where it points> use ONE of these repo names when it fits: " + ", ".join(places) if places else ""))
    return render("\n\n---\n\n".join(p for p in parts if p) + "\n\n---\n\n" + "\n".join(c) + "\n", vars_here)


# ── FULL AUTO: ONE pi -p SESSION PER ITEM ────────────────

def session_cmd(ctx, step, prompt, log_dir, label):
    # shutil.which ALSO FINDS pi.cmd ON WINDOWS
    pi_bin = shutil.which("pi")
    if not pi_bin:
        sys.exit("'pi' NOT FOUND ON PATH — install it: npm install -g @mariozechner/pi-coding-agent")
    # THE PROMPT GOES IN A FILE (@file) — NO COMMAND-LINE LENGTH LIMIT, AND IT STAYS NEXT TO THE LOG
    prompt_path = os.path.join(log_dir, label.replace(" · ", "__") + ".prompt.md")
    write(prompt_path, prompt)
    # CLEAN SESSION: NO EXTENSIONS / SKILLS / TEMPLATES / AGENTS.md — THE PROMPT + CONTRACT ARE THE WHOLE JOB
    cmd = [pi_bin, "-p", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
           "--no-context-files", "--offline", "--tools", ",".join(step.get("tools", []))]
    model = ctx.model_override or step.get("model") or ctx.pipeline.get("model")
    if model:
        cmd += ["--model", model]
    cmd += list(step.get("pi_args", ctx.pipeline.get("pi_args", [])))
    return cmd + ["@" + prompt_path]


def run_session(ctx, step, iv, events):
    label = label_of(step, iv)
    prompt = prompt_for(ctx, step, iv)
    log_dir = os.path.join(ctx.run_dir, "logs")
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, label.replace(" · ", "__") + ".log")
    # THE OUTPUT FOLDERS EXIST BEFORE THE AGENT STARTS (NO mkdir NEEDED)
    for out in outputs_of(ctx, step, iv):
        os.makedirs(os.path.dirname(out), exist_ok=True)
    cmd = session_cmd(ctx, step, prompt, log_dir, label)
    events.start(label)
    started = time.time()
    try:
        with open(log_path, "w", encoding="utf-8") as log:
            log.write(f"# PROMPT\n\n{prompt}\n\n# OUTPUT\n\n")
            log.flush()
            code = subprocess.run(cmd, cwd=ctx.repo, stdout=log, stderr=subprocess.STDOUT,
                                  timeout=step.get("timeout_s", 3600)).returncode
    except subprocess.TimeoutExpired:
        code = "timeout"
    problems = check_output(ctx, step, iv)
    # KILLED FROM OUTSIDE (/pipeline stop, Ctrl+C) → BACK TO TODO, IT DOES NOT COST AN ATTEMPT
    if problems and (STOPPING.is_set() or code in (-signal.SIGTERM, -signal.SIGINT, 143, 130)):
        with events.lock:
            ctx.state.running.pop(label, None)
        events(f"↺ STOPPED  {label} → back to TODO (no attempt used)")
        return False
    if code != 0 and not problems:
        problems = [f"exit {code}"]
    if problems:
        problems.append(f"log: {os.path.relpath(log_path, ctx.run_dir)}")
    events.finish(label, problems, time.time() - started)
    return not problems


def take_lock(ctx):
    # ONE ENGINE PER RUN. THE LOCK FILE IS TOUCHED EVERY 30s; OLDER THAN LOCK_STALE_S = ITS ENGINE DIED.
    path = os.path.join(ctx.run_dir, "run.lock")
    if os.path.isfile(path) and time.time() - os.path.getmtime(path) < LOCK_STALE_S:
        sys.exit(f"ALREADY RUNNING: another engine works on this run ({read(path).strip()}). "
                 f"Watch it with --status, or wait {LOCK_STALE_S}s after it stopped.")
    write(path, f"pid {os.getpid()} since {datetime.datetime.now().isoformat(timespec='seconds')}\n")
    stop = threading.Event()

    def beat():
        while not stop.wait(30):
            try:
                os.utime(path)
            except OSError:
                pass

    threading.Thread(target=beat, daemon=True).start()

    def release():
        stop.set()
        try:
            os.remove(path)
        except OSError:
            pass

    return release


def full_auto(ctx, events):
    release = take_lock(ctx)
    # A KILL (e.g. /pipeline stop) STILL RUNS THE finally BELOW, SO THE LOCK IS FREED AT ONCE
    def on_term(*_):
        STOPPING.set()
        sys.exit(143)

    signal.signal(signal.SIGTERM, on_term)
    try:
        return full_auto_locked(ctx, events)
    finally:
        release()


def full_auto_locked(ctx, events):
    if ctx.state.running:
        for label in list(ctx.state.running):
            ctx.state.running.pop(label, None)
        events("↺ RECOVER: items left running by an earlier session are back to TODO")
    events(f"🚀 RUN STARTED  {ctx.pipeline['name']} (full auto, pi -p)")
    while True:
        status, step, views = advance(ctx, events)
        if status == "finished":
            done = [os.path.relpath(p, ctx.run_dir) for p in final_outputs(ctx) if os.path.isfile(p)]
            events("🏁 RUN DONE" + (f" · result: {', '.join(done)}" if done else ""))
            return 0
        if status in ("stuck", "failed"):
            events(f"⛔ STOPPED AT STEP {ctx.number(step) if step else '?'} {step['id'] if step else ''} — see TODO.md / logs")
            return 1
        view = views[step["id"]]
        todo = [iv for iv, label, s in view["rows"] if s in ("todo", "failed") and ctx.state.attempts.get(label, 0) < ctx.max_attempts()]
        if not todo:
            events(f"⛔ STOPPED AT STEP {ctx.number(step)} {step['id']} — nothing runnable left (see TODO.md)")
            return 1
        events(f"⏩ STEP {ctx.number(step)} {step['id']} · {len(todo)} to run")
        workers = min(ctx.parallel(step), len(todo)) if step.get("foreach") else 1
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
            list(pool.map(lambda iv: run_session(ctx, step, iv, events), todo))
        if is_step_complete(ctx, step):
            events(f"■ STEP {ctx.number(step)} {step['id']} COMPLETE")


def is_step_complete(ctx, step):
    return views_of(ctx)[step["id"]]["complete"]


# ── RECIPE CHECK ─────────────────────────────────────────

def branch_parents(ctx, step):
    # EVERY STEP ABOVE THIS ONE IN ITS "when" CHAIN (fix → impact → verify)
    parents = []
    while step.get("when") and step["when"].get("step") in ctx.ids and len(parents) < len(ctx.steps):
        step = ctx.step(step["when"]["step"])
        parents.append(step["id"])
    return parents


def final_outputs(ctx):
    # THE FILES OF THE LAST SINGLE (NON-foreach) AGENT STEP = WHAT THE USER READS AT THE END (REPORT.md, RANKING.md …)
    for step in reversed(ctx.steps):
        if step["kind"] == "agent" and not step.get("foreach"):
            return [os.path.join(ctx.run_dir, render(o, ctx.vars)) for o in step.get("outputs", [])]
    return [os.path.join(ctx.run_dir, "TODO.md")]


def check_recipe(ctx):
    errors, warnings = [], []
    p = ctx.pipeline
    seen = []
    declared = set(p.get("params", {}).keys()) | set(BUILTIN_VARS)
    for step in ctx.steps:
        sid = step.get("id")
        if not sid or sid in seen:
            errors.append(f"step id missing or duplicated: {sid}")
        kind = step["kind"]
        if kind not in KINDS:
            errors.append(f"{sid}: unknown kind '{kind}' (use {', '.join(KINDS)})")
        if kind == "agent":
            if not step.get("prompt") or not os.path.isfile(os.path.join(ctx.recipe_dir, step["prompt"])):
                errors.append(f"{sid}: prompt file missing ({step.get('prompt')})")
            if not step.get("outputs"):
                errors.append(f"{sid}: no outputs")
            if not step.get("tools"):
                errors.append(f"{sid}: no tools")
            errors += [f"{sid}: {problem}" for problem in tool_problems(step)]
            if step.get("foreach") and not any("{{ITEM_STEM}}" in o for o in step.get("outputs", [])):
                errors.append(f"{sid}: foreach step outputs must contain {{{{ITEM_STEM}}}} (one file per item)")
            if step.get("scan_of"):
                if step["scan_of"] not in seen or ctx.step(step["scan_of"])["kind"] != "list":
                    errors.append(f"{sid}: scan_of must name an EARLIER list step")
            text = read(os.path.join(ctx.recipe_dir, step.get("prompt", ""))) if step.get("prompt") else ""
            text += read(os.path.join(ctx.recipe_dir, p["common_prompt"])) if p.get("common_prompt") else ""
            for var in set(re.findall(r"\{\{([A-Z_]+)\}\}", text + json.dumps(step))):
                if var not in declared:
                    errors.append(f"{sid}: uses {{{{{var}}}}} but it is not a param or built-in variable")
        if kind == "list" and not step.get("include"):
            errors.append(f"{sid}: list step needs include globs")
        if kind == "coverage":
            of = step.get("of")
            if of not in seen or not ctx.step(of).get("scan_of"):
                errors.append(f"{sid}: coverage 'of' must name an EARLIER scan step (one with scan_of)")
        rule = step.get("when")
        if rule:
            parent = rule.get("step")
            if parent not in seen:
                errors.append(f"{sid}: when.step '{parent}' must be an EARLIER step")
            else:
                pv = [v.upper() for v in ctx.step(parent).get("verdicts", [])]
                if not pv:
                    errors.append(f"{sid}: parent '{parent}' has no verdicts list")
                for v in rule.get("verdict", []):
                    if v.upper() not in pv:
                        errors.append(f"{sid}: when verdict '{v}' is not one of {parent}'s verdicts {pv}")
                # A BRANCH COMES RIGHT AFTER ITS PARENT (OR ITS PARENT'S OTHER BRANCHES), ELSE THE BOARD
                # NUMBERS JUMP (2 → 4 → 3). EVERY STEP IN BETWEEN MUST ALSO DESCEND FROM THE PARENT.
                between = ctx.steps[ctx.ids.index(parent) + 1:ctx.ids.index(sid)]
                strays = [s["id"] for s in between if parent not in branch_parents(ctx, s)]
                if strays:
                    errors.append(f"{sid}: branch of '{parent}' must come right after it — move "
                                  f"{', '.join(repr(x) for x in strays)} before '{parent}' or after its branches")
        seen.append(sid)
    for name, spec in p.get("params", {}).items():
        if not re.match(r"^[A-Z][A-Z0-9_]*$", name):
            errors.append(f"param '{name}' must be UPPER_CASE")
    if p.get("max_parallel", 3) > 10:
        warnings.append("max_parallel > 10: keep few agents at a time")
    if p.get("common_prompt") and not os.path.isfile(os.path.join(ctx.recipe_dir, p["common_prompt"])):
        errors.append(f"common_prompt missing: {p['common_prompt']}")
    return errors, warnings


# ── MAIN ─────────────────────────────────────────────────

def main():
    ap = argparse.ArgumentParser(description="RUN A STEP-BY-STEP AI PIPELINE (pipeline.json)")
    ap.add_argument("recipe", nargs="?", help="RECIPE NAME (.pi/pipelines/<name> or examples/<name>) OR FOLDER")
    ap.add_argument("--repo", default=default_repo())
    ap.add_argument("--run-dir", help="RUN FOLDER TO USE (DEFAULT: LATEST RUN OF THE RECIPE)")
    ap.add_argument("--new", action="store_true", help="START A FRESH RUN (FROZEN COPY OF THE RECIPE)")
    ap.add_argument("--param", action="append", default=[], metavar="KEY=VALUE")
    ap.add_argument("--limit", type=int, help="WITH --new: ONLY THE FIRST N ITEMS PER STEP (DRY RUN)")
    ap.add_argument("--parallel", type=int)
    ap.add_argument("--model", help="MODEL FOR EVERY pi SESSION OF THIS INVOCATION (provider/id pattern)")
    ap.add_argument("--status", "--list", dest="status", action="store_true", help="SHOW THE BOARD")
    ap.add_argument("--todo", action="store_true", help="PRINT TODO.md")
    ap.add_argument("--draw", action="store_true", help="PREVIEW THE FLOW OF A RECIPE")
    ap.add_argument("--check", action="store_true", help="VALIDATE A RECIPE")
    ap.add_argument("--recipes", action="store_true", help="LIST RECIPES AND THEIR RUNS")
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--prompt", metavar="STEP")
    ap.add_argument("--item", metavar="STEM")
    ap.add_argument("--start", metavar="STEP")
    ap.add_argument("--finish", metavar="STEP")
    ap.add_argument("--recover", action="store_true")
    ap.add_argument("--event", metavar="TEXT")
    ap.add_argument("--redo", metavar="STEP")
    ap.add_argument("--retry", metavar="STEP", help="CLEAR THE FAILED ATTEMPTS OF A STEP (+ --item) SO IT CAN RUN AGAIN (USER DECIDED)")
    args = ap.parse_args()
    repo = os.path.abspath(args.repo)

    if args.recipes:
        for root in recipe_roots(repo):
            for d in sorted(glob.glob(os.path.join(root, "*"))):
                if os.path.isfile(os.path.join(d, "pipeline.json")):
                    p = load_pipeline(d)
                    runs = sorted(glob.glob(os.path.join(repo, "pipeline-runs", p["name"], "*")))
                    print(f"{p['name']:<24} {os.path.relpath(d, repo)}  ·  {len(runs)} run(s)" + (f", latest {os.path.basename(runs[-1])}" if runs else ""))
                    print(f"    {p.get('description', '')}")
        return

    # ── WHICH RECIPE / WHICH RUN ──
    run_dir, params, limit = None, {}, None
    if args.run_dir:
        run_dir = os.path.abspath(args.run_dir)
        recipe_dir = os.path.join(run_dir, "recipe")
        if not os.path.isfile(os.path.join(recipe_dir, "pipeline.json")):
            sys.exit(f"NOT A RUN FOLDER (no recipe/pipeline.json): {run_dir}")
    elif args.recipe:
        recipe_dir = find_recipe(repo, args.recipe)
    else:
        sys.exit("GIVE A RECIPE NAME OR --run-dir. SEE --recipes.")

    if args.check or args.draw:
        ctx = Ctx(repo, recipe_dir, None, {k: f"<{k}>" for k in load_pipeline(recipe_dir).get("params", {})}, None, args.parallel, args.model)
        if args.check:
            errors, warnings = check_recipe(ctx)
            for w in warnings:
                print("WARNING:", w)
            for e in errors:
                print("ERROR:", e)
            for k, spec in ctx.pipeline.get("params", {}).items():
                need = "required" if spec.get("required", True) and "default" not in spec else f"default {spec.get('default')!r}"
                print(f"PARAM {k} ({need}): {spec.get('help', '')}")
            print("RECIPE OK" if not errors else f"{len(errors)} ERROR(S)")
            if errors:
                sys.exit(1)
        if args.draw:
            print(board(ctx, preview=True))
        return

    pipeline = load_pipeline(recipe_dir)
    given = {}
    for kv in args.param:
        if "=" not in kv:
            sys.exit(f"--param must be KEY=VALUE, got '{kv}'")
        k, v = kv.split("=", 1)
        given[k.strip()] = v
    declared = pipeline.get("params", {})
    unknown = [k for k in given if k not in declared]
    if unknown:
        sys.exit(f"UNKNOWN PARAM(S) {unknown}. THIS RECIPE TAKES: {', '.join(declared) or '(none)'}")

    if not run_dir:
        runs_root = os.path.join(repo, "pipeline-runs", pipeline["name"])
        if args.new:
            stamp = datetime.datetime.now().strftime("%Y-%m-%d_%H%M%S")
            run_dir = os.path.join(runs_root, stamp + ("_dryrun" if args.limit else ""))
            missing = []
            for k, spec in declared.items():
                if k in given:
                    params[k] = given[k]
                elif "default" in spec:
                    params[k] = spec["default"]
                elif spec.get("required", True):
                    missing.append(f"{k}: {spec.get('help', '')}")
            if missing:
                sys.exit("MISSING PARAM(S):\n  " + "\n  ".join(missing))
            ctx_probe = Ctx(repo, recipe_dir, None, params, None, None)
            errors, _ = check_recipe(ctx_probe)
            if errors:
                sys.exit("RECIPE HAS ERRORS, FIX THEM FIRST (run --check):\n  " + "\n  ".join(errors))
            shutil.copytree(recipe_dir, os.path.join(run_dir, "recipe"), ignore=shutil.ignore_patterns("__pycache__"))
            write(os.path.join(run_dir, "params.json"), json.dumps(
                {"params": params, "limit": args.limit, "recipe_source": recipe_dir,
                 "created": datetime.datetime.now().isoformat(timespec="seconds")}, indent=1))
            recipe_dir = os.path.join(run_dir, "recipe")
        else:
            existing = [d for d in glob.glob(os.path.join(runs_root, "*")) if os.path.isfile(os.path.join(d, "params.json"))]
            if not existing:
                sys.exit(f"NO RUN OF '{pipeline['name']}' YET. START ONE WITH --new --param ...")
            run_dir = max(existing, key=os.path.getmtime)
            recipe_dir = os.path.join(run_dir, "recipe")
    elif args.new:
        sys.exit("--new AND --run-dir CANNOT BE USED TOGETHER")

    saved = json.loads(read(os.path.join(run_dir, "params.json")) or "{}")
    params = saved.get("params", params)
    limit = saved.get("limit")
    for k, v in given.items():
        if not args.new and params.get(k) != v:
            sys.exit(f"THIS RUN WAS STARTED WITH {k}={params.get(k)!r}. A RUN NEVER CHANGES ITS PARAMS — start a --new run.")
    ctx = Ctx(repo, recipe_dir, run_dir, params, limit, args.parallel, args.model)
    events = Events(ctx)

    def header():
        print(f"RUN DIR: {run_dir}\nEVENTS : {events.path}\nBOARD  : {os.path.join(run_dir, 'STATUS.md')}\nTODO   : {os.path.join(run_dir, 'TODO.md')}\n")

    def find_item(step, stem):
        if not step.get("foreach"):
            return None
        if not stem:
            sys.exit(f"STEP '{step['id']}' IS foreach: GIVE --item")
        for iv in items_of(ctx, step):
            if iv["ITEM_STEM"] == stem:
                return iv
        sys.exit(f"ITEM '{stem}' IS NOT AN ITEM OF STEP '{step['id']}' (filtered out by 'when', or not created yet)")

    if args.new:
        events(f"🆕 RUN CREATED  {pipeline['name']} · " + " ".join(f"{k}={v}" for k, v in params.items()) + (f" · LIMIT {limit}" if limit else ""))
        header()
        print(board(ctx))
        return

    if args.status:
        header()
        events.refresh()
        print(board(ctx))
        return

    if args.todo:
        events.refresh()
        print(read(os.path.join(run_dir, "TODO.md")))
        return

    if args.event:
        events(args.event)
        return

    if args.recover:
        # ITEMS LEFT "RUNNING" BY A CRASHED / CLOSED CHAT: VALID OUTPUT → DONE, ELSE BACK TO TODO
        fixed = 0
        for label in list(ctx.state.running):
            sid, _, stem = label.partition(" · ")
            step = ctx.step(sid)
            iv = dict(ctx.vars, ITEM_STEM=stem, ITEM="") if stem else None
            problems = check_output(ctx, step, iv)
            ctx.state.running.pop(label, None)
            fixed += 1
            events(f"↺ RECOVERED {label} → {'DONE' if not problems else 'back to TODO'}")
        if not fixed:
            events("↺ RECOVER: nothing was left running")
        print(board(ctx))
        return

    if args.redo:
        step = ctx.step(args.redo)
        for iv in items_of(ctx, step):
            for out in outputs_of(ctx, step, iv):
                if os.path.isfile(out):
                    os.remove(out)
            ctx.state.attempts.pop(label_of(step, iv), None)
            ctx.state.failed.pop(label_of(step, iv), None)
        ctx.state.coverage_rounds.pop(step["id"], None)
        events(f"↺ REDO {step['id']}: outputs removed, the step will run again")
        return

    if args.retry:
        step = ctx.step(args.retry)
        labels = [label_of(step, iv) for iv in items_of(ctx, step) if not args.item or iv["ITEM_STEM"] == args.item]
        for label in labels:
            ctx.state.attempts.pop(label, None)
            ctx.state.failed.pop(label, None)
        events(f"↺ RETRY {step['id']}{(' · ' + args.item) if args.item else ''}: attempts cleared for {len(labels)} item(s)")
        return

    if args.plan:
        events.quiet = True
        status, step, views = advance(ctx, events)
        if status == "finished":
            print(json.dumps({"finished": True, "report": final_outputs(ctx)[0],
                              "side_notes": os.path.join(run_dir, "_side-notes.md")}, indent=1))
            return
        if status in ("failed", "stuck"):
            v = views[step["id"]] if step else {}
            print(json.dumps({"finished": False, "stopped": True, "step": step["id"] if step else None,
                              "why": "every remaining item failed max_attempts times" if status == "stuck" else "a code node failed (see events.log)",
                              "failed": {l: ctx.state.failed.get(l) for l in v.get("failed", [])},
                              "action": "STOP. Show the board, explain the failures in plain words, ASK THE USER."}, indent=1))
            return
        view = views[step["id"]]
        pending = [{"item": iv["ITEM_STEM"] if iv else None, "label": label,
                    "attempts": ctx.state.attempts.get(label, 0), "last_problem": ctx.state.failed.get(label)}
                   for iv, label, s in view["rows"] if s in ("todo", "failed") and ctx.state.attempts.get(label, 0) < ctx.max_attempts()]
        print(json.dumps({
            "finished": False, "step": step["id"], "number": ctx.number(step), "title": step["title"],
            "parallel": ctx.parallel(step), "total": view["total"], "done": view["done"],
            "running": [l for l in view["running"]], "pending": pending,
            "action": f"Launch the pending items, at most {ctx.parallel(step)} running at the same time (count the running ones)."
        }, indent=1))
        return

    if args.prompt:
        step = ctx.step(args.prompt)
        iv = find_item(step, args.item)
        print(prompt_for(ctx, step, iv))
        return

    if args.start:
        step = ctx.step(args.start)
        events.quiet = True
        status, current, views = advance(ctx, events)
        events.quiet = False
        if current is None or current["id"] != step["id"]:
            sys.exit(f"REFUSED: the current step is '{current['id'] if current else 'none (finished)'}', not '{step['id']}'. Steps are barriers — ask --plan.")
        iv = find_item(step, args.item)
        label = label_of(step, iv)
        if is_done(ctx, step, iv):
            sys.exit(f"REFUSED: {label} is already DONE.")
        if label in ctx.state.running:
            sys.exit(f"REFUSED: {label} is already RUNNING.")
        if ctx.state.attempts.get(label, 0) >= ctx.max_attempts():
            sys.exit(f"REFUSED: {label} failed {ctx.max_attempts()} times. Ask the user.")
        if len(views[step["id"]]["running"]) >= ctx.parallel(step):
            sys.exit(f"REFUSED: already {ctx.parallel(step)} running (the max). Wait for one to finish.")
        events.start(label)
        return

    if args.finish:
        step = ctx.step(args.finish)
        iv = find_item(step, args.item)
        label = label_of(step, iv)
        problems = check_output(ctx, step, iv)
        events.finish(label, problems)
        if problems:
            print(f"FAILED (attempt {ctx.state.attempts.get(label)}/{ctx.max_attempts()}): " + "; ".join(problems))
        else:
            print("OK")
        v = views_of(ctx)[step["id"]]
        if v["complete"]:
            events(f"■ STEP {ctx.number(step)} {step['id']} COMPLETE ({v['done']}/{v['total']})")
            print("STEP COMPLETE")
        return

    # ── NO HELPER FLAG: FULL AUTO FROM A NORMAL TERMINAL ──
    header()
    sys.exit(full_auto(ctx, events))


if __name__ == "__main__":
    main()
