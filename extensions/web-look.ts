// web-look.ts
// Web-page vision for pi: the look_at_page tool opens a URL in a HEADLESS Chromium
// (no window, ever), takes a screenshot the model can see, and reports what a QA
// person would check: title, final URL, HTTP status, console errors, failed
// requests and the visible text. Works on public sites and on local dev servers
// (http://localhost:1111 …).
//
// The screenshot only reaches models that accept images (input: ["text","image"]
// in models.json — /llm setup sets it from LM Studio's vision flag). Other models
// still get the text, the errors and the failed requests.
//
// OFF BY DEFAULT: /piforge enable web-look, then /reload. While enabled it also adds
// short usage rules to the system prompt (look when asked, verify your own front-end
// changes on the dev server), like an AGENTS.md section; disabled = no tool, no rules.
//
// Commands:
//   /look <url> [mobile]   — ask pi to look at a page (same as asking in words)
//
// Dependency: playwright-core, installed privately in ~/.pi/web-look on first use
// (pinned to the version whose headless Chromium is already in
// %LOCALAPPDATA%\ms-playwright; the browser is downloaded only if missing).
//
// Install: copy to ~/.pi/agent/extensions/web-look.ts

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { exec } from "child_process";
import { createRequire } from "module";

const PIFORGE_CONFIG = path.join(os.homedir(), ".pi", "piforge.json");
const WEB_LOOK_DIR = path.join(os.homedir(), ".pi", "web-look");
// Playwright 1.58 ↔ chromium-headless-shell revision 1208 (already installed on this PC).
const PLAYWRIGHT_VERSION = "1.58.0";
const INSTALL_TIMEOUT_MS = 600_000;

const VIEWPORTS = {
  desktop: { width: 1366, height: 900, isMobile: false },
  mobile: { width: 390, height: 844, isMobile: true },
} as const;
const MAX_FULL_PAGE_HEIGHT = 4000;
const NETWORK_IDLE_MS = 5_000;
const MAX_TEXT_CHARS = 3_000;
const MAX_LIST = 20;

function isDisabled(): boolean {
  try {
    return JSON.parse(fs.readFileSync(PIFORGE_CONFIG, "utf-8")).disabled.includes("web-look");
  } catch {
    return false;
  }
}

// "localhost:1111/x" → "http://localhost:1111/x"; "example.com" → "https://example.com"
export function normalizeUrl(input: string): string {
  const s = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  const local = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(s);
  return (local ? "http://" : "https://") + s;
}

// ── private playwright-core install ────────────────────────────────────────

function run(cmd: string, cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    exec(cmd, { cwd, timeout: timeoutMs, windowsHide: true }, (err, _out, stderr) =>
      err ? reject(new Error(`${cmd}: ${(stderr || err.message).trim().slice(-400)}`)) : resolve(),
    );
  });
}

const pwPackage = () => path.join(WEB_LOOK_DIR, "node_modules", "playwright-core", "package.json");

function installedVersion(): string | undefined {
  try {
    return JSON.parse(fs.readFileSync(pwPackage(), "utf-8")).version;
  } catch {
    return undefined;
  }
}

let setupPromise: Promise<any> | undefined;

// Returns the playwright-core module, installing it first when needed.
function ensurePlaywright(progress: (msg: string) => void): Promise<any> {
  if (!setupPromise) {
    setupPromise = (async () => {
      if (installedVersion() !== PLAYWRIGHT_VERSION) {
        progress(`setting up the headless browser driver (playwright-core ${PLAYWRIGHT_VERSION}, one time)…`);
        fs.mkdirSync(WEB_LOOK_DIR, { recursive: true });
        const pkg = path.join(WEB_LOOK_DIR, "package.json");
        if (!fs.existsSync(pkg)) fs.writeFileSync(pkg, JSON.stringify({ name: "pi-web-look", private: true }, null, 2));
        await run(`npm install --no-audit --no-fund --loglevel=error playwright-core@${PLAYWRIGHT_VERSION}`, WEB_LOOK_DIR, INSTALL_TIMEOUT_MS);
      }
      return createRequire(path.join(WEB_LOOK_DIR, "package.json"))("playwright-core");
    })();
    setupPromise.catch(() => (setupPromise = undefined)); // let the next call retry
  }
  return setupPromise;
}

// Headless only. If the headless shell is missing, download it once and retry.
async function launchHeadless(pw: any, progress: (msg: string) => void): Promise<any> {
  try {
    return await pw.chromium.launch({ headless: true });
  } catch (e: any) {
    if (!/Executable doesn't exist|browserType\.launch.*install/i.test(String(e?.message))) throw e;
    progress("downloading the headless Chromium (one time)…");
    const cli = path.join(WEB_LOOK_DIR, "node_modules", "playwright-core", "cli.js");
    await run(`node "${cli}" install chromium-headless-shell`, WEB_LOOK_DIR, INSTALL_TIMEOUT_MS);
    return await pw.chromium.launch({ headless: true });
  }
}

// ── the look ───────────────────────────────────────────────────────────────

export interface LookOptions {
  url: string;
  viewport?: "desktop" | "mobile";
  fullPage?: boolean;
  waitFor?: string;
  timeoutS?: number;
  withImage?: boolean;
}

export interface LookResult {
  report: string;
  image?: string; // base64 JPEG
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

export async function lookAtPage(opts: LookOptions, progress: (msg: string) => void, signal?: AbortSignal): Promise<LookResult> {
  const url = normalizeUrl(opts.url);
  const vp = VIEWPORTS[opts.viewport === "mobile" ? "mobile" : "desktop"];
  const timeout = Math.max(5, Math.min(opts.timeoutS ?? 30, 120)) * 1000;

  const pw = await ensurePlaywright(progress);
  progress(`opening ${url} (headless, ${opts.viewport === "mobile" ? "mobile" : "desktop"})…`);
  const browser = await launchHeadless(pw, progress);
  const onAbort = () => browser.close().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });

  const consoleErrors: string[] = [];
  const failed: string[] = [];
  try {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      isMobile: vp.isMobile,
      hasTouch: vp.isMobile,
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);

    // LISTENERS BEFORE NAVIGATION, SO NOTHING FROM THE FIRST LOAD IS MISSED
    page.on("console", (m: any) => {
      const type = m.type();
      if (type === "error" || type === "warning") consoleErrors.push(`[${type}] ${clip(m.text(), 300)}`);
    });
    page.on("pageerror", (e: any) => consoleErrors.push(`[uncaught] ${clip(String(e?.message ?? e), 300)}`));
    page.on("requestfailed", (r: any) => failed.push(`${r.method()} ${clip(r.url(), 200)} — ${r.failure()?.errorText ?? "failed"}`));
    page.on("response", (r: any) => {
      if (r.status() >= 400) failed.push(`${r.request().method()} ${clip(r.url(), 200)} — HTTP ${r.status()}`);
    });

    let status: number | undefined;
    try {
      const res = await page.goto(url, { waitUntil: "load", timeout });
      status = res?.status();
    } catch (e: any) {
      return { report: `Could not open ${url}: ${clip(String(e?.message ?? e).split("\n")[0], 300)}` };
    }
    await page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_MS }).catch(() => {});
    let waitNote = "";
    if (opts.waitFor) {
      await page.waitForSelector(opts.waitFor, { timeout }).catch(() => (waitNote = `\n(wait_for "${opts.waitFor}" never appeared)`));
    }

    const title = await page.title().catch(() => "");
    const text: string = await page.evaluate(() => (document.body ? document.body.innerText : "")).catch(() => "");
    const visible = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

    let image: string | undefined;
    let shotNote = "";
    if (opts.withImage !== false) {
      progress("taking the screenshot…");
      let shotOpts: any = { type: "jpeg", quality: 70 };
      if (opts.fullPage) {
        const h: number = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => vp.height);
        shotOpts = h > MAX_FULL_PAGE_HEIGHT
          ? { ...shotOpts, fullPage: true, clip: { x: 0, y: 0, width: vp.width, height: MAX_FULL_PAGE_HEIGHT } }
          : { ...shotOpts, fullPage: true };
        if (h > MAX_FULL_PAGE_HEIGHT) shotNote = ` (full page cut at ${MAX_FULL_PAGE_HEIGHT}px of ${h}px)`;
      }
      image = (await page.screenshot(shotOpts)).toString("base64");
    } else {
      shotNote = " (no screenshot: the current model does not accept images)";
    }

    const list = (items: string[]) =>
      items.length === 0 ? " none" : "\n" + items.slice(0, MAX_LIST).map((x) => `  - ${x}`).join("\n") + (items.length > MAX_LIST ? `\n  … +${items.length - MAX_LIST} more` : "");
    const report = [
      `Page: ${title || "(no title)"}`,
      `URL: ${page.url()}${page.url() !== url ? `  (asked: ${url})` : ""}`,
      `HTTP status: ${status ?? "?"} · viewport ${vp.width}×${vp.height}${vp.isMobile ? " mobile" : ""}${shotNote}${waitNote}`,
      `Console errors/warnings (${consoleErrors.length}):${list(consoleErrors)}`,
      `Failed requests (${failed.length}):${list([...new Set(failed)])}`,
      `Visible text:\n${visible ? clip(visible, MAX_TEXT_CHARS) : "(none)"}`,
    ].join("\n");
    return { report, image };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => {});
  }
}

// ── extension ──────────────────────────────────────────────────────────────

const PROMPT_MARKER = "## Seeing web pages (look_at_page)";
export const USAGE_PROMPT = `${PROMPT_MARKER}
You can SEE web pages with the look_at_page tool (headless browser: screenshot, console errors, failed requests, visible text).
- When the user asks you to look at / check / review a page, call it instead of guessing from the code.
- After you change a page, component or style of a web front end, verify it once the change is done: if the dev server is
  running, call look_at_page on the affected page (also viewport "mobile" for layout changes). Find the URL in the project's
  docs or launch settings (README, AGENTS.md, Properties/launchSettings.json, package.json); if you can't, ask the user once.
- Read the console errors and failed requests before judging the screenshot.
- A page behind a login shows the login screen: say so instead of guessing what is behind it.
- Once per finished change is enough: don't call it after every small edit.`;

export default function (pi: ExtensionAPI) {
  if (isDisabled()) return;

  (pi as any).registerTool({
    name: "look_at_page",
    label: "Look at page",
    description: `Open a web page in a headless browser and SEE it: returns a screenshot (for vision models), the title,
final URL, HTTP status, console errors, failed requests and the visible text. Use it when the user asks to look at /
check / review a page or a UI bug, or to verify your own front-end change. Works on local dev servers
(e.g. "localhost:1111/module-workshop-v3"). Use viewport "mobile" for responsive checks, full_page for long pages,
wait_for (CSS selector) for content that loads late. One call = one fresh page load (no clicks, no login).`,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Page URL; bare hosts get https:// (http:// for localhost and LAN IPs)" },
        viewport: { type: "string", enum: ["desktop", "mobile"], description: "desktop 1366×900 (default) or mobile 390×844" },
        full_page: { type: "boolean", description: "Screenshot the whole page (cut at 4000px), default false" },
        wait_for: { type: "string", description: "Optional CSS selector to wait for before the screenshot" },
        timeout_s: { type: "number", description: "Navigation timeout in seconds (default 30, max 120)" },
      },
      required: ["url"],
    },
    execute: async (_id: string, params: any, signal: AbortSignal, onUpdate: (c: any) => void, ctx: any): Promise<any> => {
      const progress = (msg: string) => {
        try {
          onUpdate({ content: [{ type: "text", text: msg }] });
        } catch {}
      };
      if (!params?.url) return { content: [{ type: "text", text: "look_at_page error: missing 'url'." }] };
      const input: string[] | undefined = ctx?.model?.input;
      try {
        const r = await lookAtPage(
          {
            url: params.url,
            viewport: params.viewport,
            fullPage: !!params.full_page,
            waitFor: params.wait_for,
            timeoutS: params.timeout_s,
            withImage: !input || input.includes("image"),
          },
          progress,
          signal,
        );
        const content: any[] = [{ type: "text", text: r.report }];
        if (r.image) content.push({ type: "image", data: r.image, mimeType: "image/jpeg" });
        return { content };
      } catch (e: any) {
        return { content: [{ type: "text", text: `look_at_page failed: ${clip(String(e?.message ?? e), 500)}` }] };
      }
    },
  });

  pi.registerCommand("look", {
    description: "Look at a web page (headless screenshot + errors): /look <url> [mobile]",
    handler: async (args, ctx: any) => {
      const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (!parts[0]) {
        ctx.ui.notify("usage: /look <url> [mobile]", "info");
        return;
      }
      const mobile = parts.slice(1).some((p) => /^mobile$/i.test(p));
      await (pi as any).sendUserMessage(
        `Look at ${normalizeUrl(parts[0])} with look_at_page${mobile ? " (viewport mobile)" : ""}: describe what the page shows and point out anything that looks broken (layout, errors, failed requests).`,
      );
    },
  });

  // The usage rules go into the system prompt ONLY while this extension is enabled
  // (it is off by default: /piforge enable web-look). Same effect as an AGENTS.md
  // section, without touching any project file.
  pi.on("before_agent_start", async (event: any) => {
    if (!event?.systemPrompt || event.systemPrompt.includes(PROMPT_MARKER)) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${USAGE_PROMPT}` };
  });

  // Warm the driver install in the background so the first look is not slow.
  pi.on("session_start", async (_e, ctx: any) => {
    if (!ctx.hasUI || installedVersion() === PLAYWRIGHT_VERSION) return;
    ensurePlaywright((m) => ctx.ui.setStatus("web-look", `👁 ${m}`))
      .then(() => ctx.ui.setStatus("web-look", undefined))
      .catch((e: any) => {
        ctx.ui.setStatus("web-look", undefined);
        ctx.ui.notify(`web-look: setup failed — ${clip(String(e?.message ?? e), 300)} (retried on first use)`, "warning");
      });
  });
}
