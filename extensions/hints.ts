// hints.ts
// One fixed, dim line right under the prompt box (above pi's footer and the
// voice-input "è" status) listing the PiForge commands you can use:
//
//   /branch fork this chat · /research deep web search · /ask deep code search · /llm local model setup · /look see a web page · shift+tab toggle thinking · ctrl+c clear input
//   (command normal-dim, description dimmer)
//
// Set once per session (start, /reload, session switch), never animated or redrawn
// on a timer. Commands of extensions disabled in ~/.pi/piforge.json are left out.
// Purely local: no LLM calls, nothing added to the model's context.
//
// Install: copy to ~/.pi/agent/extensions/hints.ts

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const PIFORGE_CONFIG = path.join(os.homedir(), ".pi", "piforge.json");
const EXTENSIONS_DIR = path.join(os.homedir(), ".pi", "agent", "extensions");

// [EXTENSION THAT PROVIDES IT (NULL = PI BUILT-IN, ALWAYS SHOWN), COMMAND OR KEY, SHORT DESCRIPTION (SHOWN DIMMER)]
const HINTS: [string | null, string, string][] = [
  ["branch", "/branch", "fork this chat"],
  ["bookmarks", "/chats", "bookmarked chats"],
  ["deep-research", "/research", "deep web search"],
  ["code-research", "/ask", "deep code search"],
  ["llm-setup", "/llm", "local model setup"],
  ["web-look", "/look", "see a web page"],
  [null, "shift+tab", "toggle thinking"],
  [null, "ctrl+c", "clear input"],
];

function disabledList(): string[] {
  try {
    const d = JSON.parse(fs.readFileSync(PIFORGE_CONFIG, "utf-8")).disabled;
    return Array.isArray(d) ? d : [];
  } catch {
    return [];
  }
}

// SHOWN ONLY WHEN THE EXTENSION IS INSTALLED AND NOT DISABLED
function available(ext: string, disabled: string[]): boolean {
  if (disabled.includes(ext)) return false;
  try {
    return fs.existsSync(path.join(EXTENSIONS_DIR, `${ext}.ts`)) || fs.existsSync(path.join(EXTENSIONS_DIR, `${ext}.js`));
  } catch {
    return true;
  }
}

function visibleHints(): [string, string][] {
  const disabled = disabledList();
  return HINTS.filter(([ext]) => ext === null || available(ext, disabled)).map(([, cmd, desc]) => [cmd, desc]);
}

// " /branch fork this chat · /research deep web search · …", COMMAND IN muted, DESCRIPTION IN dim.
// CUT TO THE TERMINAL WIDTH ON THE PLAIN TEXT (HINTS ARE PLAIN, SO LENGTH = VISIBLE WIDTH)
function renderLine(hints: [string, string][], width: number, theme: any): string {
  const parts: [string, string][] = [[" ", "dim"]];
  hints.forEach(([cmd, desc], i) => {
    if (i > 0) parts.push([" · ", "dim"]);
    parts.push([cmd, "muted"], [" " + desc, "dim"]);
  });
  let room = Math.max(0, width - 1);
  let out = "";
  for (const [text, color] of parts) {
    if (room <= 0) break;
    const piece = text.length > room ? text.slice(0, Math.max(0, room - 1)) + "…" : text;
    out += theme.fg(color, piece);
    room -= piece.length;
  }
  return out;
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event: any, ctx: any) => {
    if (!ctx.hasUI) return;
    if (disabledList().includes("hints")) {
      ctx.ui.setWidget("piforge-hints", undefined);
      return;
    }
    // OWN LINE RIGHT UNDER THE PROMPT BOX; PI'S FOOTER (WITH THE voice-input "è" STATUS) STAYS BELOW IT
    const hints = visibleHints();
    if (hints.length === 0) return;
    ctx.ui.setWidget(
      "piforge-hints",
      (_tui: any, theme: any) => ({
        render: (width: number) => [renderLine(hints, width, theme)],
        invalidate: () => {},
      }),
      { placement: "belowEditor" }
    );
  });
}
