// piforge-manager.ts
// Manages this machine's PiForge settings in ~/.pi/piforge.json (machine-local,
// never in git): which extensions are disabled, and per-machine limit overrides.
// Extensions read that file on session_start, so changes apply on /reload.
//
// Commands:
//   /piforge                          — extension toggles + current status
//   /piforge update                   — pull the repo, install what is new, reload
//   /piforge enable <name>            — enable an extension
//   /piforge disable <name>           — disable an extension
//   /piforge limits                   — every tunable limit: active value, default
//   /piforge set <ext>.<key> <value>  — override a limit on this machine
//   /piforge reset <ext>.<key>|<ext>|all — drop override(s), back to defaults
//
// Install: copy to ~/.pi/agent/extensions/piforge-manager.ts

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execFile } from "child_process";

const CONFIG_PATH = path.join(os.homedir(), ".pi", "piforge.json");

const TOGGLEABLE = [
  { name: "first-prompt",       description: "Appends 'plan in steps, implement one at a time' to first prompt" },
  { name: "knowledge-injector", description: "Isolated LLM call selects knowledge files before turn 1" },
  { name: "plan-clarify",       description: "Asks ≤3 clarifying questions after _plan.md is written" },
  { name: "deep-plan",          description: "/plan <task> — researches in an isolated read-only sub-Pi (web search on), writes _plan.md, then enforces step order" },
  { name: "bash-output-guard",  description: "Replaces oversized bash/grep/find/ls results with a summary naming the heaviest files — caps what a tool RETURNS" },
  { name: "state-guard",        description: "Blocks source reads until _state.md read; forces updates every 3 turns" },
  { name: "purpose-anchor",     description: "Captures session purpose, re-injects after compaction (idle when task complete)" },
  { name: "completion-guard",   description: "Blocks source edits after _state.md Status: complete; caps changes/turn" },
  { name: "execution-guard",    description: "Blocks Status: complete while modified code was never executed (for unattended runs; off by default)" },
  { name: "acceptance-guard",   description: "Runs .think/_acceptance.sh at completion; blocks Status: complete unless it exits 0 (supersedes execution-guard)" },
  { name: "progress-checkpoint", description: "On a stalled session (no file changes), demands \"done\" or a concrete next action — hands off to you after 2 ignored" },
  { name: "done-nudge",         description: "Suggests declaring completion after repeated executions with no source changes" },
  { name: "deep-research",      description: "/research <topic> — multi-round web research (decompose → search → gap-check → sourced report)" },
  { name: "code-research",      description: "/ask <question> + code_research tool — deep codebase investigation with file:line-cited report" },
  { name: "distill",            description: "/distill command + distill_codebase tool" },
  { name: "distill-query",      description: "/l1 /l2 /l3 direct level queries" },
  { name: "explore",            description: "/explore + explore_codebase tool (superseded by distill-query)" },
  { name: "distill-awareness",  description: "Session-start distill context injection (superseded by distill-query)" },
  { name: "voice-input",        description: "Push-to-talk voice input (è key), local STT via parakeet or moonshine" },
  { name: "project-jail",       description: "Blocks file mutations outside the project root (cwd) — write/edit/bash confined to the project" },
  { name: "lmstudio-console",   description: "/lmstudio — list/load/unload models on the LM Studio server (interactive console)" },
  { name: "unsloth-console",    description: "/unsloth — use Unsloth Studio as pi's model server: pick, load and unload its models" },
  { name: "llm-setup",          description: "/llm — where Pi points: LM Studio / OpenAI server address in piforge.json, models auto-discovered, context asked once per model per machine" },
  { name: "web-look",           description: "look_at_page tool + /look <url> — headless Chromium screenshot the model can see, plus console errors, failed requests and visible text" },
  { name: "branch",             description: "/branch — prints (and copies) a pi --fork command that opens this chat as an independent branch in another terminal" },
  { name: "bookmarks",          description: "/bookmark — ⭐ bookmark (and name) this chat, toggle; /chats — picker with bookmarked chats first, then recent ones" },
  { name: "pipeline",           description: "/pipeline — runs step-by-step AI pipelines (skills/pipeline/run.py): one local pi -p session per item, code checks every output, live board" },
  { name: "hints",              description: "Fixed dim line under the prompt box (above the voice è status) with the main PiForge commands (/branch, /research, /ask) and a 3-word description; local only" },
];

// piforge.json is this machine's PiForge config: "disabled" plus other sections
// (e.g. "limits" read by incremental-guard). Always read-modify-write the WHOLE
// object so toggling an extension never drops the other sections.
type PiforgeConfig = { disabled: string[]; [section: string]: unknown };

function readConfig(): PiforgeConfig {
  let config: any;
  try {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
  } catch {
    config = {};
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) config = {};
  if (!Array.isArray(config.disabled)) config.disabled = [];
  return config;
}

// Write via a temp file + rename so an interrupted write can't leave a
// half-written piforge.json (which every extension would then read as "no config").
function writeConfig(config: PiforgeConfig) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmp = CONFIG_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 }); // it can hold an API key
  fs.renameSync(tmp, CONFIG_PATH);
}

// ---------- LIMITS ----------
// Every setting /piforge set|reset can change. Each lives in piforge.json under
// "limits" → <ext> → <key>, and the owning extension reads it on session_start.
// `def` MUST equal the default constant in the owning extension —
// bench/functional/test-piforge-config.mjs parses both and fails on drift.
export const SETTINGS: { ext: string; key: string; def: number; desc: string }[] = [
  { ext: "incremental-guard", key: "maxLinesPerWrite", def: 100,  desc: "max lines in one write call" },
  { ext: "incremental-guard", key: "maxCharsPerWrite", def: 6000, desc: "max chars in one write call" },
  { ext: "incremental-guard", key: "maxLinesPerEdit",  def: 60,   desc: "max lines in one edit new_string (old_string: 2x)" },
  { ext: "incremental-guard", key: "maxCharsPerEdit",  def: 3000, desc: "max chars in one edit new_string" },
  { ext: "incremental-guard", key: "maxLinesPerBash",  def: 100,  desc: "max lines in one bash command" },
  { ext: "incremental-guard", key: "maxCharsPerBash",  def: 6000, desc: "max chars in one bash command" },
];

function findSetting(id: string) {
  return SETTINGS.find((s) => `${s.ext}.${s.key}` === id);
}

function getOverride(config: PiforgeConfig, ext: string, key: string): unknown {
  const limits = config.limits as Record<string, Record<string, unknown>> | undefined;
  return limits?.[ext]?.[key];
}

// Remove a key; prune the now-empty ext object and "limits" so the file stays tidy.
function dropOverride(config: PiforgeConfig, ext: string, key: string): boolean {
  const limits = config.limits as Record<string, Record<string, unknown>> | undefined;
  if (!limits?.[ext] || !(key in limits[ext])) return false;
  delete limits[ext][key];
  if (Object.keys(limits[ext]).length === 0) delete limits[ext];
  if (Object.keys(limits).length === 0) delete config.limits;
  return true;
}

function limitsReport(config: PiforgeConfig): string {
  const rows = SETTINGS.map((s) => {
    const id = `${s.ext}.${s.key}`;
    const o = getOverride(config, s.ext, s.key);
    const valid = typeof o === "number" && Number.isInteger(o) && o > 0;
    const shown =
      o === undefined ? `${s.def}` : valid ? `${o}  (default ${s.def})` : `${s.def}  (invalid override ${JSON.stringify(o)} ignored)`;
    return `  ${id.padEnd(36)} ${shown.padEnd(18)} ${s.desc}`;
  });
  return (
    "piforge limits (this machine, ~/.pi/piforge.json):\n" +
    rows.join("\n") +
    "\nchange: /piforge set <ext>.<key> <value>  ·  undo: /piforge reset <ext>.<key>|<ext>|all  ·  then /reload"
  );
}

// ---------- UPDATE ----------
// /piforge update: fast-forward the repo to its GitHub version, then re-run the
// installer this machine was set up with (dev-link.sh = symlinks, install.sh =
// copies). `git pull` alone never installs NEW extensions; this does.

const EXTENSIONS_DIR = path.join(os.homedir(), ".pi", "agent", "extensions");
const PROMPTS_DIR = path.join(os.homedir(), ".pi", "agent", "prompts");
const REPO_POINTER = path.join(os.homedir(), ".pi", "piforge-repo"); // written by install.sh / dev-link.sh
const GIT_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 120_000;

type Install = { repo: string; linked: boolean };

function run(cmd: string, args: string[], cwd: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" }; // never wait for a password inside pi
    const child = execFile(cmd, args, { cwd, timeout, env, windowsHide: true }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || stdout || err.message).trim().slice(-600))) : resolve(stdout.trim()),
    );
    child.stdin?.end();
  });
}

// A linked manager points straight at the repo; a copied one needs the pointer file.
function findInstall(): Install | undefined {
  const isRepo = (dir: string) => fs.existsSync(path.join(dir, ".git")) && fs.existsSync(path.join(dir, "dev-link.sh"));
  const installed = path.join(EXTENSIONS_DIR, "piforge-manager.ts");
  try {
    if (fs.lstatSync(installed).isSymbolicLink()) {
      const repo = path.dirname(path.dirname(fs.realpathSync(installed)));
      if (isRepo(repo)) return { repo, linked: true };
    }
  } catch {}
  try {
    const repo = fs.readFileSync(REPO_POINTER, "utf-8").trim();
    if (isRepo(repo)) return { repo, linked: false };
  } catch {}
  return undefined;
}

// On Windows a bare "bash" can be WSL; use the one that ships with git.
async function findBash(repo: string): Promise<string> {
  if (process.platform !== "win32") return "bash";
  const gitBash = path.resolve(await run("git", ["--exec-path"], repo, GIT_TIMEOUT_MS), "../../../bin/bash.exe");
  return fs.existsSync(gitBash) ? gitBash : "bash";
}

function exists(file: string): boolean {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function newExtensions(repo: string): string[] {
  return fs
    .readdirSync(path.join(repo, "extensions"))
    .filter((f) => f.endsWith(".ts") && !exists(path.join(EXTENSIONS_DIR, f)))
    .map((f) => f.slice(0, -3));
}

// New extensions that the repo ships as off start off here too. Extensions already
// installed are never touched, so the user's own on/off choices stay as they are.
function switchOffByDefault(repo: string, added: string[]): string[] {
  const template = JSON.parse(fs.readFileSync(path.join(repo, "config", "piforge.json"), "utf-8"));
  const off = added.filter((name) => (template.disabled ?? []).includes(name));
  if (off.length === 0) return off;
  if (fs.existsSync(CONFIG_PATH)) JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")); // broken file: throw, don't overwrite
  const config = readConfig();
  config.disabled = [...new Set([...config.disabled, ...off])];
  writeConfig(config);
  return off;
}

// Remove links whose repo file is gone. Links to anywhere else are the user's own.
function removeDeadLinks(repo: string): string[] {
  const removed: string[] = [];
  for (const [dir, source] of [[EXTENSIONS_DIR, "extensions"], [PROMPTS_DIR, "prompts"]]) {
    const repoDir = path.join(repo, source);
    if (!fs.existsSync(dir) || !fs.existsSync(repoDir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const link = path.join(dir, name);
      if (!fs.lstatSync(link).isSymbolicLink() || fs.existsSync(link)) continue;
      const targetDir = path.dirname(path.resolve(dir, fs.readlinkSync(link)));
      if (!fs.existsSync(targetDir)) continue;
      if (fs.realpathSync.native(targetDir) !== fs.realpathSync.native(repoDir)) continue;
      fs.unlinkSync(link);
      removed.push(name);
    }
  }
  return removed;
}

// Same for copies: drop files the update deleted from the repo, unless edited here.
async function removeDeletedCopies(repo: string, before: string, after: string): Promise<string[]> {
  if (before === after) return [];
  const range = ["diff", "--name-only", "--no-renames", "--diff-filter=D", before, after, "--", "extensions", "prompts"];
  const deleted = (await run("git", range, repo, GIT_TIMEOUT_MS)).split("\n").filter(Boolean);
  const removed: string[] = [];
  for (const file of deleted) {
    const copy = path.join(os.homedir(), ".pi", "agent", file);
    if (!exists(copy) || !fs.lstatSync(copy).isFile()) continue;
    const shipped = await run("git", ["show", `${before}:${file}`], repo, GIT_TIMEOUT_MS);
    if (fs.readFileSync(copy, "utf-8").trim() !== shipped) continue;
    fs.unlinkSync(copy);
    removed.push(path.basename(file));
  }
  return removed;
}

// Returns the report to show. Throws with a user-readable message when it must stop.
async function updatePiforge(progress: (msg: string) => void): Promise<string> {
  const install = findInstall();
  if (!install) {
    throw new Error("can't find the Pi-forge repo. Run `bash install.sh` (or dev-link.sh) from it once, then /piforge update works");
  }
  const { repo, linked } = install;
  const git = (...args: string[]) => run("git", args, repo, GIT_TIMEOUT_MS);

  progress("checking GitHub…");
  const upstream = await git("rev-parse", "--abbrev-ref", "@{u}").catch(() => {
    throw new Error(`the current branch in ${repo} does not follow a GitHub branch — switch to main first`);
  });
  await git("fetch", "--quiet");
  const before = await git("rev-parse", "HEAD");
  // Fast-forward only: git refuses, and changes nothing, if local edits or commits are in the way.
  await git("-c", "merge.autoStash=false", "merge", "--ff-only", "--quiet", "@{u}").catch((e: Error) => {
    throw new Error(`git could not update ${repo}; nothing was changed:\n${e.message}`);
  });
  const after = await git("rev-parse", "HEAD");
  const commits = (await git("log", "--no-merges", "--format=%s", `${before}..${after}`)).split("\n").filter(Boolean);

  progress("installing…");
  const added = newExtensions(repo);
  const off = switchOffByDefault(repo, added);
  const script = linked ? ["dev-link.sh"] : ["install.sh", "--update"];
  await run(await findBash(repo), script, repo, INSTALL_TIMEOUT_MS).catch((e: Error) => {
    throw new Error(`the repo is up to date, but ${script[0]} failed — fix this, then run /piforge update again:\n${e.message}`);
  });
  const removed = linked ? removeDeadLinks(repo) : await removeDeletedCopies(repo, before, after);

  const on = added.filter((name) => !off.includes(name));
  const lines = [
    before === after ? `piforge: already up to date with ${upstream}` : `piforge: updated from ${upstream} (${before.slice(0, 7)} → ${after.slice(0, 7)})`,
    ...commits.slice(0, 8).map((subject) => `  • ${subject}`),
  ];
  if (commits.length > 8) lines.push(`  … +${commits.length - 8} more`);
  if (on.length) lines.push(`  new: ${on.join(", ")}`);
  if (off.length) lines.push(`  new, off by default: ${off.join(", ")} (/piforge enable <name>, then /reload)`);
  if (removed.length) lines.push(`  removed: ${removed.join(", ")}`);
  return lines.join("\n");
}

// Reloading redraws the chat and drops notices, so the report waits here and the
// freshly loaded manager shows it on session_start.
const pending = globalThis as { __piforgeUpdateReport?: string };

const USAGE =
  "usage: /piforge | /piforge update | /piforge enable|disable <name> | /piforge limits | " +
  "/piforge set <ext>.<key> <value> | /piforge reset <ext>.<key>|<ext>|all";

function isDisabled(name: string): boolean {
  return readConfig().disabled.includes(name);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    if (pending.__piforgeUpdateReport) {
      ctx.ui.notify(pending.__piforgeUpdateReport, "info");
      pending.__piforgeUpdateReport = undefined;
    }
    const config = readConfig();
    if (config.disabled.length > 0) {
      ctx.ui.notify(`piforge: disabled → ${config.disabled.join(", ")} (use /piforge to manage)`, "info");
    }
  });

  pi.registerCommand("piforge", {
    description: "PiForge settings for this machine: extension toggles and limits (/piforge limits|set|reset), /piforge update",
    handler: async (args, ctx) => {
      const parts = (args ?? "").trim().split(/\s+/);
      const action = parts[0];
      const name = parts[1];

      // show status
      if (!action) {
        const config = readConfig();
        const lines = TOGGLEABLE.map(e => {
          const status = config.disabled.includes(e.name) ? "disabled" : "enabled ";
          return `  [${status}]  ${e.name.padEnd(22)} ${e.description}`;
        });
        const overridden = SETTINGS.filter((s) => getOverride(config, s.ext, s.key) !== undefined).length;
        ctx.ui.notify(
          "piforge extension status:\n" + lines.join("\n") +
            `\nlimits: ${overridden ? `${overridden} overridden on this machine` : "all defaults"} — /piforge limits`,
          "info"
        );
        return;
      }

      if (action === "update") {
        if (!ctx.isIdle()) {
          ctx.ui.notify("piforge: pi is still working — run /piforge update when it has finished", "warning");
          return;
        }
        try {
          pending.__piforgeUpdateReport = await updatePiforge((msg) => ctx.ui.setStatus("piforge-update", `piforge: ${msg}`));
        } catch (e: any) {
          ctx.ui.notify(`piforge update stopped: ${e?.message ?? e}`, "warning");
          return;
        } finally {
          ctx.ui.setStatus("piforge-update", undefined);
        }
        await ctx.reload();
        return;
      }

      if (action === "limits") {
        ctx.ui.notify(limitsReport(readConfig()), "info");
        return;
      }

      if (action === "set") {
        const id = parts[1];
        const raw = parts[2];
        const setting = id ? findSetting(id) : undefined;
        if (!setting) {
          ctx.ui.notify(
            `${id ? `unknown setting "${id}". ` : ""}settable: ${SETTINGS.map((s) => `${s.ext}.${s.key}`).join(", ")}\n${USAGE}`,
            "info"
          );
          return;
        }
        const value = Number(raw);
        if (raw === undefined || !/^[0-9]+$/.test(raw) || !Number.isInteger(value) || value <= 0) {
          ctx.ui.notify(`piforge: ${id} needs a positive whole number (got ${JSON.stringify(raw ?? "")}) — nothing saved`, "warning");
          return;
        }
        const config = readConfig();
        if (value === setting.def) {
          dropOverride(config, setting.ext, setting.key);
          writeConfig(config);
          ctx.ui.notify(`piforge: ${id} = ${value} is the default — override removed from ~/.pi/piforge.json (/reload to apply)`, "info");
          return;
        }
        const limits = ((config.limits ??= {}) as Record<string, Record<string, unknown>>);
        const section = (limits[setting.ext] ??= {});
        const before = section[setting.key];
        section[setting.key] = value;
        writeConfig(config);
        ctx.ui.notify(
          `piforge: ${id} = ${value} (was ${before ?? `default ${setting.def}`}) — saved to ~/.pi/piforge.json, /reload to apply`,
          "info"
        );
        return;
      }

      if (action === "reset") {
        const target = parts[1];
        if (!target) {
          ctx.ui.notify(USAGE, "info");
          return;
        }
        const matches =
          target === "all" ? SETTINGS : SETTINGS.filter((s) => `${s.ext}.${s.key}` === target || s.ext === target);
        if (matches.length === 0) {
          ctx.ui.notify(`piforge: nothing called "${target}" — see /piforge limits`, "info");
          return;
        }
        const config = readConfig();
        const dropped = matches.filter((s) => dropOverride(config, s.ext, s.key)).map((s) => `${s.ext}.${s.key}`);
        if (dropped.length === 0) {
          ctx.ui.notify(`piforge: ${target} already at defaults — nothing to reset`, "info");
          return;
        }
        writeConfig(config);
        ctx.ui.notify(`piforge: reset to default → ${dropped.join(", ")} (/reload to apply)`, "info");
        return;
      }

      if (action !== "enable" && action !== "disable") {
        ctx.ui.notify(USAGE, "info");
        return;
      }

      if (!name) {
        const names = TOGGLEABLE.map(e => e.name).join(", ");
        ctx.ui.notify(`specify an extension name: ${names}`, "info");
        return;
      }

      if (!TOGGLEABLE.find(e => e.name === name)) {
        const names = TOGGLEABLE.map(e => e.name).join(", ");
        ctx.ui.notify(`unknown extension "${name}". toggleable extensions: ${names}`, "info");
        return;
      }

      const config = readConfig();

      if (action === "disable") {
        if (!config.disabled.includes(name)) config.disabled.push(name);
        writeConfig(config);
        ctx.ui.notify(`piforge: ${name} disabled (takes effect next session — /reload to apply now)`, "info");
      } else {
        config.disabled = config.disabled.filter(n => n !== name);
        writeConfig(config);
        ctx.ui.notify(`piforge: ${name} enabled (takes effect next session — /reload to apply now)`, "info");
      }
    },
  });
}
