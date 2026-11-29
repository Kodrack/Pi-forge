// session-manager.ts
// Gives every pi session its OWN .think/ folder, so two pi windows (or branches)
// in the same project never overwrite each other's _state.md / _plan.md.
//
//   .think-sessions/<pi-session-id>/.think/   ← per session: _state, _plan, _purpose,
//                                                step-NNN, _knowledge, _acceptance.sh…
//   .think/distill, research, code-research,  ← shared per project (knowledge about
//   web-search                                   the codebase, not about one chat)
//
// The model keeps writing ".think/…" exactly as AGENTS.md says. A tool_call hook
// redirects those paths (read/write/edit/ls/find/grep paths and bash commands)
// to the session folder. No symlinks or junctions are involved, so it works the
// same on Windows (no Developer Mode needed) and on mac, with any number of
// pi windows open at once.
//
// The folder path ENDS in ".think/" on purpose: guards that match ".think/_state.md"
// keep matching whether they see the path before or after the redirect, so the
// extension load order (directory listing order, not guaranteed) does not matter.
//
// Other extensions find the folder through globalThis.__piforgeThinkDir(cwd, ctx),
// installed below at load time (before any session_start); without this extension
// they fall back to the shared <cwd>/.think.
//
// A sub-pi spawned from this process inherits the folder through PI_THINK_DIR.
// Switching pi sessions (/resume, /new, -c) switches the folder automatically.
//
// Commands:
//   /sessions   — show this session's think folder and list the others
//
// Install: copy to ~/.pi/agent/extensions/session-manager.ts

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import * as fs from "fs";
import * as path from "path";

const SESSIONS_DIR = ".think-sessions";
const THINK = ".think";
// SUBFOLDERS OF THE PROJECT'S .think/ THAT STAY SHARED BY EVERY SESSION
const SHARED = ["distill", "research", "code-research", "web-search"];

const IS_WIN = process.platform === "win32";
const OWN_PID = String(process.pid);

// SET BY A PARENT PI (DIFFERENT PID) → THIS PROCESS IS A SUB-PI AND USES THE PARENT'S FOLDER
const INHERITED_DIR =
  process.env.PI_THINK_DIR && process.env.PI_THINK_DIR_PID && process.env.PI_THINK_DIR_PID !== OWN_PID
    ? process.env.PI_THINK_DIR
    : null;

let currentId: string | null = null;

function sessionThinkDir(cwd: string, ctx?: any): string {
  if (INHERITED_DIR) return INHERITED_DIR;
  let id: string | null = null;
  try {
    id = ctx?.sessionManager?.getSessionId?.() ?? null;
  } catch {}
  id = id ?? currentId;
  if (!id) return path.join(cwd, THINK);
  return path.join(cwd, SESSIONS_DIR, id, THINK);
}

// AVAILABLE TO EVERY OTHER EXTENSION FROM LOAD TIME
(globalThis as any).__piforgeThinkDir = sessionThinkDir;

function norm(p: string): string {
  const r = path.resolve(p);
  return IS_WIN ? r.toLowerCase() : r;
}

function posix(p: string): string {
  return p.split(path.sep).join("/");
}

// ".think/x" (RELATIVE OR ABSOLUTE) → THE SESSION FOLDER; NULL WHEN NOT A PER-SESSION .think PATH
function redirectPath(p: string, cwd: string, dir: string): string | null {
  if (!p || typeof p !== "string") return null;
  const raw = p.startsWith("@") ? p.slice(1) : p;
  const abs = path.resolve(cwd, raw);
  const root = path.join(cwd, THINK);
  if (norm(abs) !== norm(root) && !norm(abs).startsWith(norm(root) + path.sep)) return null;
  const rest = path.relative(root, abs);
  if (SHARED.includes(rest.split(/[\\/]/)[0])) return null;
  const target = path.join(dir, rest);
  return path.isAbsolute(raw) ? target : posix(path.relative(cwd, target)) || ".";
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// REWRITE ".think" MENTIONS INSIDE A BASH COMMAND; "\.think" NOT FOLLOWED BY A NAME CHAR,
// SO ".think-sessions/…" (ALREADY REDIRECTED) AND THE SHARED SUBFOLDERS ARE LEFT ALONE
function redirectBash(cmd: string, cwd: string, dir: string): string {
  const relDir = posix(path.relative(cwd, dir));
  const tail = `\\.think(?![\\w.-])(?![\\\\/](?:${SHARED.join("|")})(?![\\w.-]))`;

  // ABSOLUTE FORMS OF THE PROJECT ROOT: C:\x, C:/x, /c/x (GIT BASH)
  const variants = new Set<string>([cwd, cwd.replace(/\\/g, "/")]);
  const drive = cwd.match(/^([A-Za-z]):[\\/](.*)$/);
  if (drive) variants.add(`/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`);
  let out = cmd;
  for (const v of variants) {
    out = out.replace(new RegExp(escapeRe(v) + "[\\\\/]" + tail, IS_WIN ? "gi" : "g"), `${v}/${relDir}`);
  }

  // RELATIVE: ".think" OR "./.think" AT A WORD START
  return out.replace(new RegExp(`(^|[\\s"'=(<>|;&])(\\./)?${tail}`, "g"), `$1$2${relDir}`);
}

function ensureGitignore(cwd: string): void {
  const gitignorePath = path.join(cwd, ".gitignore");
  const entries = [SESSIONS_DIR + "/", THINK + "/"];
  let content = "";
  try {
    if (fs.existsSync(gitignorePath)) content = fs.readFileSync(gitignorePath, "utf-8");
    const missing = entries.filter((e) => !content.includes(e));
    if (missing.length > 0) {
      const sep = content.endsWith("\n") || content === "" ? "" : "\n";
      fs.appendFileSync(gitignorePath, sep + missing.join("\n") + "\n");
    }
  } catch {}
}

// OLDER VERSIONS MADE .think A SYMLINK/JUNCTION TO .think-sessions/session-NNN. TURN IT
// BACK INTO A REAL FOLDER AND MOVE THE SHARED SUBFOLDERS INTO IT. THE OLD session-NNN
// FOLDERS ARE LEFT WHERE THEY ARE (NOTHING IS DELETED).
function migrateLegacyLink(cwd: string): string | null {
  const link = path.join(cwd, THINK);
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const target = path.resolve(cwd, fs.readlinkSync(link));
  fs.unlinkSync(link);
  fs.mkdirSync(link, { recursive: true });
  for (const sub of SHARED) {
    const src = path.join(target, sub);
    const dest = path.join(link, sub);
    try {
      if (fs.existsSync(src) && !fs.existsSync(dest)) fs.renameSync(src, dest);
    } catch {}
  }
  return target;
}

function taskFromState(dir: string): string {
  try {
    const m = fs.readFileSync(path.join(dir, "_state.md"), "utf-8").match(/##\s*Task:\s*(.+)/);
    return m ? m[1].trim() : "(no task defined)";
  } catch {
    return "(no state yet)";
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event: any, ctx: any) => {
    const cwd = ctx.cwd || process.cwd();
    try {
      currentId = ctx.sessionManager.getSessionId();
    } catch {}

    try {
      const old = migrateLegacyLink(cwd);
      if (old) ctx.ui.notify(`session-manager: .think is a real folder again (old link pointed to ${path.relative(cwd, old)})`, "info");
    } catch (err: any) {
      ctx.ui.notify(`session-manager: could not convert the old .think link — ${String(err)}`, "warning");
    }

    const dir = sessionThinkDir(cwd, ctx);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(cwd, THINK), { recursive: true });
    } catch {}
    ensureGitignore(cwd);

    // CHILD PROCESSES (SUB-PI, BASH) SEE THIS SESSION'S FOLDER
    if (!INHERITED_DIR) {
      process.env.PI_THINK_DIR = dir;
      process.env.PI_THINK_DIR_PID = OWN_PID;
    }

    ctx.ui.notify(
      `session-manager: .think/ → ${posix(path.relative(cwd, dir))}${INHERITED_DIR ? " (inherited from parent pi)" : ""}`,
      "info"
    );
  });

  pi.on("tool_call", async (event: any, ctx: any) => {
    const cwd = ctx.cwd || process.cwd();
    const dir = sessionThinkDir(cwd, ctx);
    if (norm(dir) === norm(path.join(cwd, THINK))) return;

    const toolName = event.toolName ?? "";
    const input = (event.input ?? {}) as Record<string, any>;

    if (toolName === "bash") {
      if (typeof input.command === "string") input.command = redirectBash(input.command, cwd, dir);
      return;
    }
    if (!["read", "write", "edit", "ls", "find", "grep"].includes(toolName)) return;
    for (const key of ["path", "file_path"]) {
      const to = redirectPath(input[key], cwd, dir);
      if (to !== null) input[key] = to;
    }
  });

  pi.registerCommand("sessions", {
    description: "Show this session's .think folder and list the other sessions' folders",
    handler: async (_args: string, ctx: any) => {
      const cwd = ctx.cwd || process.cwd();
      const mine = sessionThinkDir(cwd, ctx);
      const root = path.join(cwd, SESSIONS_DIR);
      let rows: { id: string; mtime: number; task: string }[] = [];
      try {
        rows = fs
          .readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, THINK)))
          .map((e) => {
            const d = path.join(root, e.name, THINK);
            return { id: e.name, mtime: fs.statSync(d).mtimeMs, task: taskFromState(d) };
          })
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, 20);
      } catch {}
      const list = rows
        .map((r) => {
          const mark = norm(path.join(root, r.id, THINK)) === norm(mine) ? "  ← this session" : "";
          return `  ${r.id.slice(0, 8)}  ${new Date(r.mtime).toISOString().slice(0, 16).replace("T", " ")}  ${r.task}${mark}`;
        })
        .join("\n");
      ctx.ui.notify(
        `This session's .think/ → ${posix(path.relative(cwd, mine))}\n` +
          `Shared: .think/{${SHARED.join(",")}}\n\n` +
          `Recent sessions (open one with pi's /resume — its .think follows):\n${list || "  (none)"}`,
        "info"
      );
    },
  });
}
