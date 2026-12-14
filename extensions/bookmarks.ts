// bookmarks.ts
// ⭐ BOOKMARK CHATS AND OPEN THEM FROM A PICKER THAT LISTS THE BOOKMARKED ONES FIRST.
//
//   /bookmark            toggle: bookmark this chat (asks for a name if it has none) / remove the bookmark
//   /bookmark <name>     bookmark this chat AND name it <name>
//   /chats               picker: ⭐ bookmarked chats of this project first, then the recent ones → Enter opens it
//
// The NAME is pi's own session name (pi.setSessionName), so it also shows in the built-in /resume.
// The ⭐ LIST lives in ~/.pi/bookmarks.json: { "<session file path>": { "bookmarkedAt": "<iso date>" } }.
// Bookmarks whose session file was deleted are dropped the next time the list is read.
//
// Pi's built-in /resume picker cannot be re-ordered by an extension (no hook for it), hence /chats.
//
// Install: copy to ~/.pi/agent/extensions/bookmarks.ts

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const PIFORGE_CONFIG = path.join(os.homedir(), ".pi", "piforge.json");
const BOOKMARKS_FILE = path.join(os.homedir(), ".pi", "bookmarks.json");
// HOW MANY NON-BOOKMARKED CHATS /chats SHOWS UNDER THE BOOKMARKS
const RECENT_CHATS_SHOWN = 25;
const TITLE_MAX_CHARS = 60;

type Bookmarks = Record<string, { bookmarkedAt: string }>;

function isDisabled(): boolean {
  try {
    return JSON.parse(fs.readFileSync(PIFORGE_CONFIG, "utf-8")).disabled.includes("bookmarks");
  } catch {
    return false;
  }
}

// ---------- BOOKMARK STORE ----------

function readBookmarks(): Bookmarks {
  let bookmarks: Bookmarks = {};
  try {
    bookmarks = JSON.parse(fs.readFileSync(BOOKMARKS_FILE, "utf-8"));
  } catch {
    return {};
  }
  // DROP BOOKMARKS OF DELETED CHATS
  const alive = Object.fromEntries(Object.entries(bookmarks).filter(([file]) => fs.existsSync(file)));
  if (Object.keys(alive).length !== Object.keys(bookmarks).length) writeBookmarks(alive);
  return alive;
}

function writeBookmarks(bookmarks: Bookmarks): void {
  fs.mkdirSync(path.dirname(BOOKMARKS_FILE), { recursive: true });
  fs.writeFileSync(BOOKMARKS_FILE, JSON.stringify(bookmarks, null, 2));
}

// ---------- PICKER LABELS ----------

function timeAgo(date: Date): string {
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  return date.toISOString().slice(0, 10);
}

function chatTitle(session: { name?: string; firstMessage: string }): string {
  const title = (session.name || session.firstMessage || "(empty chat)").replace(/\s+/g, " ").trim();
  return title.length > TITLE_MAX_CHARS ? title.slice(0, TITLE_MAX_CHARS - 1) + "…" : title;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("bookmark", {
    description: "⭐ Bookmark this chat (toggle) — /bookmark <name> also names it; open bookmarks with /chats",
    handler: async (args, ctx) => {
      if (isDisabled()) {
        ctx.ui.notify("bookmarks is disabled (/piforge enable bookmarks)", "info");
        return;
      }
      const sessionFile = ctx.sessionManager.getSessionFile();
      // PI WRITES THE SESSION FILE LAZILY: NOTHING ON DISK UNTIL THE FIRST EXCHANGE
      if (!sessionFile || !fs.existsSync(sessionFile)) {
        ctx.ui.notify("bookmark: nothing to bookmark yet — send a message first (the chat is not saved until then)", "warning");
        return;
      }

      const bookmarks = readBookmarks();
      const newName = (args || "").trim();

      // ALREADY BOOKMARKED + NO NEW NAME = REMOVE THE BOOKMARK
      if (bookmarks[sessionFile] && !newName) {
        delete bookmarks[sessionFile];
        writeBookmarks(bookmarks);
        ctx.ui.notify(`☆ bookmark removed: ${pi.getSessionName() || "this chat"}`, "info");
        return;
      }

      // A BOOKMARK NEEDS A RECOGNISABLE NAME: USE THE ARGUMENT, ELSE THE CURRENT NAME, ELSE ASK
      let name = newName || pi.getSessionName() || "";
      if (!name) {
        name = ((await ctx.ui.input("Name for this bookmark:", "e.g. Tab QA reasoning")) || "").trim();
        if (!name) {
          ctx.ui.notify("bookmark: cancelled (no name given)", "info");
          return;
        }
      }
      if (name !== pi.getSessionName()) pi.setSessionName(name);

      bookmarks[sessionFile] = bookmarks[sessionFile] || { bookmarkedAt: new Date().toISOString() };
      writeBookmarks(bookmarks);
      ctx.ui.notify(`⭐ bookmarked: ${name} — open it later with /chats`, "info");
    },
  });

  pi.registerCommand("chats", {
    description: "Open a chat: ⭐ bookmarked chats of this project first, then the recent ones",
    handler: async (_args, ctx) => {
      if (isDisabled()) {
        ctx.ui.notify("bookmarks is disabled (/piforge enable bookmarks)", "info");
        return;
      }
      const sessions = await SessionManager.list(ctx.cwd);
      if (sessions.length === 0) {
        ctx.ui.notify("chats: no saved chats for this project yet", "info");
        return;
      }

      const bookmarks = readBookmarks();
      const currentFile = ctx.sessionManager.getSessionFile();
      const newestFirst = [...sessions].sort((a, b) => b.modified.getTime() - a.modified.getTime());
      const bookmarked = newestFirst.filter((s) => bookmarks[s.path]);
      const recent = newestFirst.filter((s) => !bookmarks[s.path]).slice(0, RECENT_CHATS_SHOWN);

      // EACH LABEL MAPS BACK TO ITS SESSION FILE; THE SHORT ID KEEPS TWO SAME-TITLED CHATS APART
      const fileByLabel = new Map<string, string>();
      const labelFor = (session: (typeof sessions)[number], star: string): string => {
        const current = session.path === currentFile ? " · (this chat)" : "";
        const label = `${star} ${chatTitle(session)}   ${timeAgo(session.modified)} · ${session.messageCount} msgs${current}  [${session.id.slice(-6)}]`;
        fileByLabel.set(label, session.path);
        return label;
      };
      const SEPARATOR = "──────── recent ────────";
      const options = [
        ...bookmarked.map((s) => labelFor(s, "⭐")),
        ...(bookmarked.length && recent.length ? [SEPARATOR] : []),
        ...recent.map((s) => labelFor(s, "  ")),
      ];

      const title = bookmarked.length
        ? `Chats — ${bookmarked.length} bookmarked first (/bookmark to add or remove)`
        : "Chats — no bookmarks yet (use /bookmark in a chat to pin it here)";
      const choice = await ctx.ui.select(title, options);
      const chosenFile = choice ? fileByLabel.get(choice) : undefined;
      if (!chosenFile) return;
      if (chosenFile === currentFile) {
        ctx.ui.notify("chats: that is this chat", "info");
        return;
      }

      const result = await ctx.switchSession(chosenFile, {
        withSession: async (newCtx) => {
          newCtx.ui.notify(`opened: ${chatTitle(sessions.find((s) => s.path === chosenFile)!)}`, "info");
        },
      });
      if (result.cancelled) ctx.ui.notify("chats: switch cancelled", "warning");
    },
  });
}
