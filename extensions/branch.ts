// branch.ts
// /branch — prints a ready-to-paste command that opens a BRANCH of this chat
// in another terminal: a new, independent session with the same context so far.
//
// /branch first freezes a snapshot of the session file (~/.pi/agent/branch-snapshots/),
// then the command runs pi's own `pi --fork <snapshot>`, which copies it into a new
// session file. Pasting the same command again opens ANOTHER branch from the same
// frozen point, even if this chat moved on. The current session is never touched,
// so you can open as many branches as you like (and branch from a branch).
//
// The command is also copied to the clipboard (clip / pbcopy / wl-copy / xclip).
//
// Install: copy to ~/.pi/agent/extensions/branch.ts

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const PIFORGE_CONFIG = path.join(os.homedir(), ".pi", "piforge.json");
// FROZEN COPIES OF THE SESSION AT EACH /branch; BRANCHES FORK FROM THESE
const SNAPSHOT_DIR = path.join(os.homedir(), ".pi", "agent", "branch-snapshots");

function isDisabled(): boolean {
  try {
    return JSON.parse(fs.readFileSync(PIFORGE_CONFIG, "utf-8")).disabled.includes("branch");
  } catch {
    return false;
  }
}

// TRY EACH CLIPBOARD TOOL FOR THIS PLATFORM; RESOLVE TRUE ON THE FIRST THAT EXITS 0
function copyToClipboard(text: string): Promise<boolean> {
  const candidates: [string, string[]][] =
    process.platform === "win32" ? [["clip", []]]
    : process.platform === "darwin" ? [["pbcopy", []]]
    : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];

  const tryOne = (i: number): Promise<boolean> =>
    i >= candidates.length
      ? Promise.resolve(false)
      : new Promise((resolve) => {
          try {
            const child = spawn(candidates[i][0], candidates[i][1], { stdio: ["pipe", "ignore", "ignore"] });
            child.on("error", () => resolve(tryOne(i + 1)));
            child.on("close", (code) => (code === 0 ? resolve(true) : resolve(tryOne(i + 1))));
            child.stdin.end(text);
          } catch {
            resolve(tryOne(i + 1));
          }
        });

  return tryOne(0);
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("branch", {
    description: "Print a command that opens a branch of this chat (same context, new session) in another terminal",
    handler: async (_args, ctx) => {
      if (isDisabled()) {
        ctx.ui.notify("branch is disabled (/piforge enable branch)", "info");
        return;
      }

      const sessionFile = ctx.sessionManager.getSessionFile();
      // PI WRITES THE SESSION FILE LAZILY: NOTHING ON DISK UNTIL THE FIRST EXCHANGE
      if (!sessionFile || !fs.existsSync(sessionFile)) {
        ctx.ui.notify("branch: nothing to branch yet — send a message first (the session is not saved until then)", "warning");
        return;
      }

      // FREEZE THE SESSION AS IT IS NOW: THE COMMAND FORKS THIS SNAPSHOT, NOT THE LIVE FILE,
      // SO PASTING IT AGAIN LATER ALWAYS STARTS FROM THIS EXACT POINT
      const id = path.basename(sessionFile, ".jsonl");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
      const snapshot = path.join(SNAPSHOT_DIR, `${stamp}_${id}.jsonl`);
      fs.copyFileSync(sessionFile, snapshot);

      // "; " SEPARATOR WORKS IN BASH, ZSH, POWERSHELL 5 AND 7 (UNLIKE "&&")
      const command = `cd "${process.cwd()}"; pi --fork "${snapshot}"`;
      const copied = await copyToClipboard(command);

      ctx.ui.notify(
        `Branch point saved — run this in another terminal${copied ? " (copied to clipboard)" : ""}:\n\n` +
          `  ${command}\n\n` +
          `Every run opens a NEW isolated branch starting from this exact point; this chat stays as it is. ` +
          `Only what is already saved is included, so if a reply is still streaming, wait for it first.`,
        "info"
      );
    },
  });
}
