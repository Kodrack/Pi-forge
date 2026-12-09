// pipeline.ts
// /pipeline — RUNS STEP-BY-STEP AI PIPELINES WITH ONE LOCAL `pi -p` SESSION PER ITEM.
//
// The ENGINE is skills/pipeline/run.py (python 3, stdlib only). It owns the TODO list, starts every
// session, checks every output file against the recipe's contract and draws an ASCII board. This
// extension only starts / stops the engine and shows its board (STATUS.md) above the prompt.
//
//   /pipeline list                                    recipes + their runs
//   /pipeline draw <recipe>                           preview the flow (nothing runs)
//   /pipeline new [--review] [--limit N] <idea>       the model writes a recipe, then starts the run itself
//                                                     (pipeline_run tool); --review = it asks your OK first
//   /pipeline run <recipe> KEY=VALUE … [--limit N] [--parallel N] [--model M]
//   /pipeline resume [run folder]                     continue the latest (or the given) run
//   /pipeline status [run folder]                     show the board
//   /pipeline stop                                    stop the engine (finished items stay done)
//   /pipeline hide                                    remove the board
//
// The engine runs DETACHED: closing pi does not stop it. /pipeline resume shows its board again.
// Install: copy to ~/.pi/agent/extensions/pipeline.ts (the skill folder → ~/.pi/agent/skills/pipeline/)

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const PIFORGE_CONFIG = path.join(os.homedir(), ".pi", "piforge.json");
const SKILL_DIR = path.join(os.homedir(), ".pi", "agent", "skills", "pipeline");
const ENGINE = path.join(SKILL_DIR, "run.py");
const WIDGET = "pipeline-board";
// THE ENGINE TOUCHES run.lock EVERY 30s; OLDER THAN THIS = NO ENGINE ON THAT RUN
const LOCK_STALE_MS = 120_000;
const REFRESH_MS = 3000;
const SUBCOMMANDS = [
  ["list", "recipes and their runs"],
  ["draw", "<recipe> — preview the flow"],
  ["new", "[--review] [--limit N] <idea> — the model writes the recipe and starts the run (--review: asks you first)"],
  ["run", "<recipe> KEY=VALUE … [--limit N] [--parallel N] [--model M]"],
  ["resume", "[run folder] — continue the latest run"],
  ["status", "[run folder] — show the board"],
  ["stop", "stop the running engine"],
  ["hide", "remove the board"],
];

function isDisabled(): boolean {
  try {
    return JSON.parse(fs.readFileSync(PIFORGE_CONFIG, "utf-8")).disabled.includes("pipeline");
  } catch {
    return false;
  }
}

let pythonCmd: string | null = null;

// FIRST PYTHON 3 ON PATH (WINDOWS USUALLY HAS "python" / "py", NOT "python3")
function python(): string | null {
  if (pythonCmd) return pythonCmd;
  const candidates = process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"];
  for (const c of candidates) {
    const r = spawnSync(c, ["--version"], { encoding: "utf-8", windowsHide: true });
    if (r.status === 0 && /Python 3/.test(`${r.stdout}${r.stderr}`)) return (pythonCmd = c);
  }
  return null;
}

// SHORT ENGINE CALLS (list, draw, --new, --status): WAIT FOR THE ANSWER
function engine(args: string[], cwd: string): { ok: boolean; out: string } {
  const py = python();
  if (!py) return { ok: false, out: "Python 3 not found on PATH — the pipeline engine needs it." };
  if (!fs.existsSync(ENGINE)) return { ok: false, out: `Engine missing: ${ENGINE} — run PiForge's install.sh.` };
  const r = spawnSync(py, ["-I", ENGINE, ...args], { cwd, encoding: "utf-8", windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

// SPLIT ARGUMENTS, KEEPING QUOTED VALUES TOGETHER: PURPOSE="role checks" → PURPOSE=role checks
function tokens(text: string): string[] {
  return (text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((t) => t.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
}

// NEWEST RUN FOLDER OF ANY RECIPE IN THIS PROJECT (BY ITS LAST EVENT)
function latestRun(cwd: string): string | null {
  const root = path.join(cwd, "pipeline-runs");
  let best: string | null = null;
  let bestTime = 0;
  try {
    for (const recipe of fs.readdirSync(root)) {
      const recipeDir = path.join(root, recipe);
      if (!fs.statSync(recipeDir).isDirectory()) continue;
      for (const run of fs.readdirSync(recipeDir)) {
        const dir = path.join(recipeDir, run);
        if (!fs.existsSync(path.join(dir, "params.json"))) continue;
        const events = path.join(dir, "events.log");
        const time = fs.statSync(fs.existsSync(events) ? events : dir).mtimeMs;
        if (time > bestTime) [best, bestTime] = [dir, time];
      }
    }
  } catch {
    return best;
  }
  return best;
}

function lockAlive(runDir: string): boolean {
  try {
    return Date.now() - fs.statSync(path.join(runDir, "run.lock")).mtimeMs < LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function lockPid(runDir: string): number | null {
  try {
    const m = fs.readFileSync(path.join(runDir, "run.lock"), "utf-8").match(/pid (\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function lastEvent(runDir: string): string {
  try {
    const lines = fs.readFileSync(path.join(runDir, "events.log"), "utf-8").trim().split("\n");
    return lines[lines.length - 1] ?? "";
  } catch {
    return "";
  }
}

// THE BOARD = STATUS.md WITHOUT ITS ``` FENCES
function boardLines(runDir: string): string[] {
  try {
    return fs.readFileSync(path.join(runDir, "STATUS.md"), "utf-8").split("\n").filter((l) => !l.startsWith("```") && l !== "");
  } catch {
    return [];
  }
}

// KILL THE ENGINE AND ITS pi SESSIONS (DETACHED → IT LEADS ITS OWN PROCESS GROUP)
function killTree(pid: number) {
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    else process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ALREADY GONE
    }
  }
}

// ── /pipeline new: THE RECIPE BEING WRITTEN ─────────────

type Draft = {
  idea: string;
  cwd: string;
  started: number;
  dir: string | null; // .pi/pipelines/<name>/ THE MODEL IS WRITING (NEWEST pipeline.json SINCE /pipeline new)
  sig: string; // FILE SIZES + TIMES → RE-CHECK ONLY WHEN THE RECIPE CHANGED
  ok: boolean;
  errors: string[];
  flow: string[];
  isIdle: () => boolean;
  review: boolean; // --review: STOP FOR THE USER'S OK BEFORE RUNNING. DEFAULT = AUTO (RUN AS SOON AS RECIPE OK)
  limit: string | null; // --limit N FROM THE COMMAND, PASSED TO THE RUN
};

function recipeFiles(dir: string): string[] {
  const files = [path.join(dir, "pipeline.json")];
  try {
    for (const f of fs.readdirSync(path.join(dir, "prompts"))) files.push(path.join(dir, "prompts", f));
  } catch {
    // NO PROMPTS YET
  }
  return files;
}

function newestRecipe(cwd: string, since: number): string | null {
  const root = path.join(cwd, ".pi", "pipelines");
  let best: string | null = null;
  let bestTime = since - 1000;
  try {
    for (const name of fs.readdirSync(root)) {
      const json = path.join(root, name, "pipeline.json");
      if (!fs.existsSync(json)) continue;
      const time = fs.statSync(json).mtimeMs;
      if (time > bestTime) [best, bestTime] = [path.join(root, name), time];
    }
  } catch {
    return null;
  }
  return best;
}

function refreshDraft(d: Draft) {
  d.dir = newestRecipe(d.cwd, d.started) ?? d.dir;
  if (!d.dir) return;
  const sig = recipeFiles(d.dir)
    .map((f) => {
      try {
        const s = fs.statSync(f);
        return `${f}:${s.size}:${s.mtimeMs}`;
      } catch {
        return f;
      }
    })
    .join("|");
  if (sig === d.sig) return;
  d.sig = sig;
  const check = engine([d.dir, "--check"], d.cwd);
  d.ok = check.ok && /RECIPE OK/.test(check.out);
  d.errors = check.out.split("\n").filter((l) => l.startsWith("ERROR:")).map((l) => l.slice(7));
  if (!check.ok && !d.errors.length) d.errors = [check.out.split("\n")[0] ?? "recipe not readable yet"];
  // THE FLOW = THE NODE LINES OF --draw (BETWEEN ITS TWO ─── RULES)
  const draw = engine([d.dir, "--draw"], d.cwd);
  const lines = draw.out.split("\n");
  const rules = lines.map((l, i) => (l.startsWith("─") ? i : -1)).filter((i) => i >= 0);
  d.flow = draw.ok && rules.length >= 2 ? lines.slice(rules[0] + 1, rules[1]) : [];
}

function draftLines(d: Draft): string[] {
  let idle = false;
  try {
    idle = d.isIdle();
  } catch {
    idle = false;
  }
  const name = d.dir ? path.basename(d.dir) : "<name>";
  const prompts = d.dir ? recipeFiles(d.dir).length - 1 : 0;
  const out = [`PIPELINE NEW · "${d.idea.length > 70 ? d.idea.slice(0, 69) + "…" : d.idea}"`, "─".repeat(78)];
  out.push(
    d.dir
      ? "✓ 1 questions        answered"
      : idle
        ? "? 1 questions        waiting for YOUR answer in the chat"
        : "▶ 1 questions        the model is reading the skill / preparing its questions"
  );
  out.push(
    d.dir
      ? `✓ 2 recipe written   ${path.relative(d.cwd, d.dir)}/ · ${prompts} prompt file(s)`
      : "□ 2 recipe written   .pi/pipelines/<name>/pipeline.json"
  );
  if (!d.dir) out.push("□ 3 check            run.py --check");
  else if (d.ok) out.push("✓ 3 check            RECIPE OK");
  else out.push(`✗ 3 check            ${d.errors.length} error(s): ${d.errors[0] ?? ""}`);
  if (d.flow.length) {
    out.push("✓ 4 flow");
    for (const l of d.flow) out.push("     " + l);
  } else {
    out.push("□ 4 flow             appears here as soon as the recipe can be drawn");
  }
  const limit = d.limit ? ` · --limit ${d.limit}` : "";
  out.push(
    d.review
      ? `□ 5 run              after YOUR OK in the chat (--review)${limit}`
      : `□ 5 run              starts by itself once the check says RECIPE OK${limit}`
  );
  out.push("─".repeat(78));
  out.push("✓ done  ▶ working  ? your turn  ✗ fix needed  □ todo · live from the files · /pipeline hide");
  return out;
}

export default function (pi: ExtensionAPI) {
  let ui: any = null;
  let isIdle: () => boolean = () => true;
  let child: ChildProcess | null = null;
  let watched: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  let draft: Draft | null = null;
  let draftTimer: ReturnType<typeof setInterval> | null = null;

  const setLines = (lines: string[]) => {
    if (!ui) return;
    if (!lines.length) return ui.setWidget(WIDGET, undefined);
    // A COMPONENT, NOT A STRING ARRAY: PI CUTS STRING-ARRAY WIDGETS AT 10 LINES ("... (widget truncated)")
    ui.setWidget(WIDGET, () => ({
      render: (width: number) => lines.map((l) => (l.length > width ? l.slice(0, Math.max(0, width - 1)) + "…" : l)),
      invalidate: () => {},
    }));
  };

  const showBoard = (runDir: string) => setLines(boardLines(runDir));

  const stopDraft = () => {
    if (draftTimer) clearInterval(draftTimer);
    draftTimer = null;
    draft = null;
  };

  const stopWatch = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  // /pipeline new: A LIVE BOARD OF THE RECIPE BEING WRITTEN, BUILT BY CODE FROM THE FILES EVERY 3s
  const startDraft = (idea: string, cwd: string, isIdle: () => boolean, review: boolean, limit: string | null) => {
    stopDraft();
    stopWatch();
    draft = { idea, cwd, started: Date.now(), dir: null, sig: "", ok: false, errors: [], flow: [], isIdle, review, limit };
    const tick = () => {
      if (!draft) return;
      refreshDraft(draft);
      setLines(draftLines(draft));
    };
    tick();
    draftTimer = setInterval(tick, REFRESH_MS);
  };

  // RUN OVER (🏁 OR ⛔): THE FINAL BOARD MOVES INTO THE CHAT AS A MESSAGE, THE FIXED WIDGET GOES AWAY
  const finalNotice = (runDir: string) => {
    const board = boardLines(runDir);
    const last = lastEvent(runDir);
    const done = /RUN DONE/.test(last);
    // THE ENGINE NAMES THE FINAL FILE(S) IN ITS LAST EVENT: "🏁 RUN DONE · result: RANKING.md"
    const result = last.match(/result: (.+)$/)?.[1]?.split(", ").map((f) => path.join(runDir, f)).join(", ");
    const summary = done
      ? `🏁 PIPELINE DONE — read ${result ?? runDir}`
      : `⛔ PIPELINE STOPPED — ${last || "see engine.log"}\nFix the cause, then /pipeline resume (TODO.md and logs/ are in ${runDir})`;
    try {
      // display: true = SHOWN IN THE CHAT; NO triggerTurn = THE MODEL IS NOT WOKEN UP BY IT
      pi.sendMessage(
        { customType: "pipeline-result", content: "```\n" + board.join("\n") + "\n```\n" + summary, display: true },
        isIdle() ? { triggerTurn: false } : { deliverAs: "nextTurn" }
      );
      ui?.setWidget(WIDGET, undefined);
    } catch {
      // NO CHAT TO WRITE TO → KEEP THE BOARD ON SCREEN INSTEAD
      showBoard(runDir);
    }
    ui?.notify(`pipeline: ${summary.split("\n")[0]}`, done ? "info" : "warning");
  };

  // REFRESH THE BOARD; ALSO NOTICE WHEN AN ENGINE STARTED ELSEWHERE (OTHER WINDOW, EARLIER SESSION) ENDS
  const watch = (runDir: string) => {
    // THE RUN BOARD TAKES OVER FROM THE "RECIPE BEING WRITTEN" BOARD
    stopDraft();
    stopWatch();
    watched = runDir;
    showBoard(runDir);
    timer = setInterval(() => {
      showBoard(runDir);
      if (!child && !lockAlive(runDir)) {
        stopWatch();
        finalNotice(runDir);
      }
    }, REFRESH_MS);
  };

  const startEngine = (runDir: string, extra: string[], cwd: string) => {
    const py = python();
    if (!py) {
      ui?.notify("pipeline: Python 3 not found on PATH — the engine needs it", "error");
      return;
    }
    const log = fs.openSync(path.join(runDir, "engine.log"), "a");
    const proc = spawn(py, ["-I", ENGINE, "--run-dir", runDir, ...extra], {
      cwd,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
    });
    fs.closeSync(log);
    proc.unref();
    child = proc;
    proc.on("error", (e) => ui?.notify(`pipeline: engine failed to start — ${e.message}`, "error"));
    proc.on("exit", () => {
      if (child === proc) child = null;
      if (watched === runDir) {
        stopWatch();
        finalNotice(runDir);
      }
    });
    watch(runDir);
    ui?.notify(`pipeline: ▶ running in the background — ${runDir}\n/pipeline stop to stop it, /pipeline status for the board`, "info");
  };

  pi.on("session_start", async (_event: any, ctx: any) => {
    if (ctx.hasUI) ui = ctx.ui;
    if (typeof ctx.isIdle === "function") isIdle = () => ctx.isIdle();
  });

  // THE ENGINE KEEPS RUNNING (DETACHED); ONLY THE BOARD REFRESH STOPS
  pi.on("session_shutdown", async () => {
    stopWatch();
    stopDraft();
  });

  // THE MODEL'S ONLY WAY TO START A RUN: ONLY WHILE A /pipeline new IS ACTIVE (AUTO MODE, OR AFTER THE USER'S OK
  // WITH --review). STARTS THE ENGINE IN THE BACKGROUND WITH THE LIVE BOARD, EXACTLY LIKE /pipeline run.
  (pi as any).registerTool({
    name: "pipeline_run",
    description:
      "Start the run of the pipeline recipe you just wrote with /pipeline new. Call it ONCE, right after " +
      "`run.py <name> --check` says RECIPE OK (in REVIEW mode only after the user approved). The run happens in " +
      "the background; the user watches the live board. After calling it, STOP: do not poll, do not read the run files.",
    parameters: {
      type: "object",
      properties: {
        recipe: { type: "string", description: "Recipe name = the folder name under .pi/pipelines/" },
        params: {
          type: "object",
          description: "Values for the recipe's required params, e.g. {\"TARGET\": \"extensions\"}. Params with a default can be left out.",
          additionalProperties: { type: "string" },
        },
      },
      required: ["recipe"],
    },
    execute: async (_toolCallId: string, input: any, _signal: AbortSignal, _onUpdate: any, ctx: any): Promise<any> => {
      const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });
      if (isDisabled()) return reply("REFUSED: the pipeline extension is disabled.");
      if (!draft) return reply("REFUSED: pipeline_run only works during /pipeline new. Tell the user to type /pipeline run <recipe> …");
      if (child) return reply(`REFUSED: a run is already active (${watched}).`);
      if (ctx?.hasUI && ctx.ui) ui = ctx.ui;
      const cwd = draft.cwd;
      const args = [String(input?.recipe ?? ""), "--new"];
      for (const [k, v] of Object.entries(input?.params ?? {})) args.push("--param", `${k}=${v}`);
      if (draft.limit) args.push("--limit", draft.limit);
      const r = engine(args, cwd);
      const runDir = r.out.match(/^RUN DIR: (.+)$/m)?.[1]?.trim();
      // MISSING PARAMS / RECIPE ERRORS GO BACK TO THE MODEL SO IT CAN FIX THEM AND CALL AGAIN
      if (!r.ok || !runDir) return reply(`NOT STARTED — fix this and call pipeline_run again:\n${r.out}`);
      startEngine(runDir, [], cwd);
      return reply(`STARTED in the background: ${runDir}\nThe user sees the live board. Your job is done — STOP NOW.`);
    },
  });

  pi.registerCommand("pipeline", {
    description: "Step-by-step AI pipelines on the local model: list | draw | new | run | resume | status | stop | hide",
    getArgumentCompletions: (prefix: string) => {
      if (prefix.includes(" ")) return null;
      const items = SUBCOMMANDS.filter(([name]) => name.startsWith(prefix)).map(([name, description]) => ({ value: name, label: name, description }));
      return items.length ? items : null;
    },
    handler: async (args: string, ctx: any) => {
      if (ctx.hasUI) ui = ctx.ui;
      if (isDisabled()) {
        ctx.ui.notify("pipeline is disabled (/piforge enable pipeline)", "info");
        return;
      }
      const cwd = process.cwd();
      const [sub = "", ...rest] = tokens(args ?? "");

      switch (sub) {
        case "list": {
          const r = engine(["--recipes"], cwd);
          ctx.ui.notify(r.out || "No recipes yet — /pipeline new <idea>", r.ok ? "info" : "warning");
          return;
        }

        case "draw": {
          if (!rest[0]) return ctx.ui.notify("usage: /pipeline draw <recipe>", "info");
          const r = engine([rest[0], "--draw"], cwd);
          ctx.ui.notify(r.out, r.ok ? "info" : "warning");
          return;
        }

        case "new": {
          // FLAGS FIRST: /pipeline new [--review] [--limit N] <idea>
          let review = false;
          let limit: string | null = null;
          while (rest[0]?.startsWith("--")) {
            const flag = rest.shift()!;
            if (flag === "--review") review = true;
            else if (flag === "--limit" && /^\d+$/.test(rest[0] ?? "")) limit = rest.shift()!;
            else return ctx.ui.notify(`pipeline: unknown flag "${flag}" — use --review and/or --limit N`, "warning");
          }
          const idea = rest.join(" ").trim();
          if (!idea) return ctx.ui.notify("usage: /pipeline new [--review] [--limit N] <what the pipeline should do>", "info");
          if (child) return ctx.ui.notify(`pipeline: a run is still active (${watched}) — /pipeline stop first`, "warning");
          const mode = review
            ? `MODE: REVIEW — after --check says RECIPE OK, show the --draw output and ask the user to approve. ` +
              `ONLY after a clear yes, call the pipeline_run tool.`
            : `MODE: AUTO — the user approved in advance: do NOT ask for approval. Ask a question ONLY if the run is ` +
              `impossible without the answer; otherwise pick sensible defaults. As soon as --check says RECIPE OK, ` +
              `call the pipeline_run tool.`;
          const message =
            `Create a new pipeline recipe with the pipeline skill: read ${path.join(SKILL_DIR, "SKILL.md")} and ` +
            `${path.join(SKILL_DIR, "SCHEMA.md")} first, then follow "CREATE A RECIPE". ${mode} The idea: ${idea}`;
          startDraft(idea, cwd, () => ctx.isIdle(), review, limit);
          pi.sendUserMessage(message, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
          return;
        }

        case "run": {
          const recipe = rest[0];
          if (!recipe) return ctx.ui.notify("usage: /pipeline run <recipe> KEY=VALUE … [--limit N] [--parallel N] [--model M]", "info");
          if (child) return ctx.ui.notify(`pipeline: an engine is already running (${watched}) — /pipeline stop first`, "warning");
          const newArgs = [recipe, "--new"];
          const runArgs: string[] = [];
          for (let i = 1; i < rest.length; i++) {
            const t = rest[i];
            if (t === "--limit" && rest[i + 1]) newArgs.push("--limit", rest[++i]);
            else if ((t === "--parallel" || t === "--model") && rest[i + 1]) runArgs.push(t, rest[++i]);
            else if (t.includes("=")) newArgs.push("--param", t);
            else return ctx.ui.notify(`pipeline: "${t}" is not KEY=VALUE or a known flag`, "warning");
          }
          const r = engine(newArgs, cwd);
          const runDir = r.out.match(/^RUN DIR: (.+)$/m)?.[1]?.trim();
          // MISSING PARAMS / RECIPE ERRORS ARE THE USER'S TO FIX → WARNING, NOT ERROR
          if (!r.ok || !runDir) return ctx.ui.notify(r.out || "pipeline: could not create the run", "warning");
          startEngine(runDir, runArgs, cwd);
          return;
        }

        case "resume": {
          const runDir = rest[0] ? path.resolve(cwd, rest[0]) : latestRun(cwd);
          if (!runDir || !fs.existsSync(path.join(runDir, "params.json"))) {
            return ctx.ui.notify("pipeline: no run found here — /pipeline run <recipe> …", "warning");
          }
          if (child && watched === runDir) return ctx.ui.notify("pipeline: this run is already running", "info");
          if (child) return ctx.ui.notify(`pipeline: another run is active (${watched}) — /pipeline stop first`, "warning");
          if (lockAlive(runDir)) {
            watch(runDir);
            return ctx.ui.notify(`pipeline: already running (started earlier) — showing its board\n${runDir}`, "info");
          }
          startEngine(runDir, rest.slice(1), cwd);
          return;
        }

        case "status": {
          const runDir = rest[0] ? path.resolve(cwd, rest[0]) : watched ?? latestRun(cwd);
          if (!runDir) return ctx.ui.notify("pipeline: no run found here", "info");
          const r = engine(["--run-dir", runDir, "--status"], cwd);
          if (!r.ok) return ctx.ui.notify(r.out, "warning");
          if (lockAlive(runDir) && !timer) watch(runDir);
          else showBoard(runDir);
          ctx.ui.notify(`pipeline: ${runDir}\n${lastEvent(runDir)}`, "info");
          return;
        }

        case "stop": {
          const runDir = watched ?? latestRun(cwd);
          const pid = child?.pid ?? (runDir && lockAlive(runDir) ? lockPid(runDir) : null);
          if (!pid) return ctx.ui.notify("pipeline: nothing is running", "info");
          killTree(pid);
          // WINDOWS taskkill /F SKIPS THE ENGINE'S CLEANUP → FREE THE LOCK HERE
          if (runDir) fs.rmSync(path.join(runDir, "run.lock"), { force: true });
          ctx.ui.notify("pipeline: stopped — finished items stay done; /pipeline resume continues", "info");
          return;
        }

        case "hide": {
          stopWatch();
          stopDraft();
          watched = child ? watched : null;
          ctx.ui.setWidget(WIDGET, undefined);
          return;
        }

        default:
          ctx.ui.notify("/pipeline " + SUBCOMMANDS.map(([n, d]) => `\n  ${n.padEnd(7)} ${d}`).join(""), "info");
      }
    },
  });
}
