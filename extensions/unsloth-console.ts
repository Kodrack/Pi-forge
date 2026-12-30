// unsloth-console.ts
// /unsloth — use Unsloth Studio (desktop app or `unsloth studio`) as Pi's model server.
//
// Studio speaks the OpenAI API on its own port (8888 by default, 8889… when that is
// taken). Its /v1/models lists every downloaded model; "loaded" marks the one running,
// with the context Studio loaded it at.
// Load / unload go through Studio's llama-server style routes (POST /models/load|unload),
// which use the launch settings saved in Studio (context, MTP, GPU layers…).
//
// The provider itself ("unsloth" in ~/.pi/agent/models.json) is written by llm-setup.ts
// (llm.unsloth in ~/.pi/piforge.json); this file only finds Studio and drives it.
//
// Commands:
//   /unsloth                 — find Studio (if needed), pick a model → use in pi / load / unload
//   /unsloth status          — Studio address and its models, no dialogs
//   /unsloth use [model]     — make pi use the model (loads it in Studio first); no model = the loaded one
//   /unsloth load <model>    — load a model in Studio (pi's model unchanged)
//   /unsloth unload [model]  — unload a model (default: the loaded one)
//   /unsloth connect [addr]  — point pi at a Studio (default: find it on this PC)
//   /unsloth key             — replace the saved API key
//
// Picking an unsloth model in /model (or Ctrl+P) makes it the only loaded one: whatever
// else is loaded in Studio, or in LM Studio on the same machine (lmstudio-console.ts), is
// unloaded first, then the model is loaded. Same for the model a session starts with.
// Studio wants a "Full access" API key to load and unload models. llm-setup tests it when
// connecting and before every load, and asks for it (with a short guide) when Studio refuses.
// It is saved as llm.unslothApiKey in ~/.pi/piforge.json; UNSLOTH_API_KEY wins over it.
// The user can also go without a key (Studio's "Keyless API access"): pi then only chats with
// the model Studio has loaded, and never loads or unloads one.
// A Studio on another machine also needs its LAN access on.
//
// Install: copy to ~/.pi/agent/extensions/unsloth-console.ts

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const PIFORGE_CONFIG = path.join(os.homedir(), ".pi", "piforge.json");
const MODELS_JSON = path.join(os.homedir(), ".pi", "agent", "models.json");
const STUDIO_DIR = path.join(os.homedir(), ".unsloth", "studio");
const PROVIDER = "unsloth";
const DEFAULT_PORTS = [8888, 8889, 8890, 8891];
const API_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 900_000; // a 35B from cold disk can take minutes

interface StudioModel {
  id: string; // what pi and the API use
  label: string; // shown: local paths shortened to their last two folders
  quant?: string;
  loaded: boolean;
  ctx?: number; // the context it is loaded at
  maxCtx?: number;
  task?: string; // set on speech / video models, which the load / unload routes refuse
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

function isDisabled(): boolean {
  const cfg = readJson(PIFORGE_CONFIG);
  return Array.isArray(cfg?.disabled) && cfg.disabled.includes("unsloth-console");
}

const strip = (u: string) => u.replace(/\/+$/, "").replace(/\/v1$/, "");

// The configured Studio: llm.unsloth, else the provider already in models.json.
function configuredUrl(): string | undefined {
  if (process.env.UNSLOTH_URL) return strip(process.env.UNSLOTH_URL);
  const llm = readJson(PIFORGE_CONFIG)?.llm?.unsloth;
  if (typeof llm === "string" && llm) return strip(llm);
  const p = readJson(MODELS_JSON)?.providers?.[PROVIDER]?.baseUrl;
  return typeof p === "string" && p ? strip(p) : undefined;
}

function headers(): Record<string, string> {
  const key = process.env.UNSLOTH_API_KEY ?? readJson(PIFORGE_CONFIG)?.llm?.unslothApiKey;
  return { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) };
}

async function call(base: string, method: "GET" | "POST", endpoint: string, body?: unknown, timeoutMs = API_TIMEOUT_MS): Promise<any> {
  const res = await fetch(`${base}${endpoint}`, {
    method,
    headers: headers(),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || json?.error) {
    const e = json?.detail ?? json?.error;
    const msg = typeof e === "string" ? e : e?.message ?? `HTTP ${res.status}`;
    throw new Error(res.status === 401 || res.status === 403 ? `${msg}: pi needs a "Full access" key for this — type /unsloth key, or do it in Unsloth` : msg);
  }
  return json;
}

async function isStudio(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/api/liveness`, { signal: AbortSignal.timeout(1500) });
    return /unsloth/i.test(String((await r.json())?.service ?? ""));
  } catch {
    return false;
  }
}

// Studio on this PC: the port in its pid file name (studio-<port>-<pid>.pid), then the usual ports.
async function detectLocal(): Promise<string | undefined> {
  const ports: number[] = [];
  try {
    for (const f of fs.readdirSync(STUDIO_DIR)) {
      const m = /^studio-(\d+)-\d+\.pid$/.exec(f);
      if (m) ports.push(parseInt(m[1], 10));
    }
  } catch {}
  for (const p of DEFAULT_PORTS) if (!ports.includes(p)) ports.push(p);
  for (const port of ports) {
    const base = `http://127.0.0.1:${port}`;
    if (await isStudio(base)) return base;
  }
  return undefined;
}

const isLocalPath = (id: string) => /^[a-z]:[\\/]/i.test(id) || id.startsWith("/");
const pathTail = (id: string) => id.split(/[\\/]+/).filter(Boolean).slice(-2).join("/");

// Studio lists the model it is running a second time: by its local path when it was loaded
// from another app's folder, or by its bare name ("Qwen4-GGUF" next to "org/Qwen4-GGUF").
// Returns the repo row that is the same model.
function repoTwin(m: any, rows: any[]): any {
  const isRepo = (r: any) => r !== m && r.id.includes("/") && !isLocalPath(r.id);
  if (isLocalPath(m.id)) return rows.find((r) => isRepo(r) && r.id.toLowerCase() === pathTail(m.id).toLowerCase());
  if (m.id.includes("/") || !m.loaded) return undefined;
  return rows.find((r) => isRepo(r) && r.loaded && r.quant === m.quant && r.id.toLowerCase().endsWith(`/${m.id.toLowerCase()}`));
}

// Same folding as llm-setup: keep the repo row, with the second row's loaded state and context.
async function fetchModels(base: string): Promise<StudioModel[]> {
  const rows: any[] = ((await call(base, "GET", "/v1/models")).data ?? []).filter((m: any) => m?.id && !/embed/i.test(m.id));
  const twins = new Map(rows.map((m) => [m, repoTwin(m, rows)]));
  const out: StudioModel[] = [];
  for (const m of rows) {
    const twin = twins.get(m);
    if (!twin) continue;
    twin.context_length ??= m.context_length;
    twin.max_context_length ??= m.max_context_length;
    twin.loaded = twin.loaded || m.loaded;
  }
  for (const m of rows) {
    if (twins.get(m)) continue;
    out.push({
      id: m.id,
      label: isLocalPath(m.id) ? pathTail(m.id) : m.id,
      quant: m.quant ?? undefined,
      loaded: !!m.loaded,
      ctx: m.loaded && typeof m.context_length === "number" ? m.context_length : undefined,
      maxCtx: typeof m.max_context_length === "number" ? m.max_context_length : undefined,
      task: m.task ?? undefined,
    });
  }
  // loaded first, then by name
  return out.sort((a, b) => Number(b.loaded) - Number(a.loaded) || a.label.localeCompare(b.label));
}

function fmtRow(m: StudioModel): string {
  const quant = m.quant ? ` ${m.quant}` : "";
  const ctx = m.loaded ? (m.ctx ? ` — loaded @ ${m.ctx} ctx` : " — loaded") : "";
  return `${m.loaded ? "●" : "○"} ${m.label}${quant}${ctx}`;
}

function findModel(models: StudioModel[], wanted: string): StudioModel | undefined {
  const w = wanted.toLowerCase();
  return (
    models.find((m) => m.id.toLowerCase() === w || m.label.toLowerCase() === w) ??
    models.find((m) => m.label.toLowerCase().includes(w))
  );
}

const loadModel = (base: string, id: string) => call(base, "POST", "/models/load", { model: id }, LOAD_TIMEOUT_MS);
const unloadModel = (base: string, id: string) => call(base, "POST", "/models/unload", { model: id }, API_TIMEOUT_MS * 4);

// "repo" and "repo:Q8_0" are two rows of one model: Studio flags only the first as loaded.
const repoOf = (id: string) => id.replace(/:[^:\/\\]+$/, "").toLowerCase();
const sameBuild = (a: StudioModel, b: StudioModel) =>
  a.id === b.id || (!!a.quant && a.quant.toLowerCase() === b.quant?.toLowerCase() && repoOf(a.id) === repoOf(b.id));

// Studio answers "success" even when it unloaded nothing, so look again afterwards.
async function unloadRows(ctx: any, base: string, rows: StudioModel[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    for (const m of rows) {
      ctx.ui.setStatus("unsloth", `unloading ${m.label}…`);
      await unloadModel(base, m.id);
    }
  } finally {
    ctx.ui.setStatus("unsloth", undefined);
  }
  const ids = new Set(rows.map((m) => m.id));
  const left = (await fetchModels(base)).filter((m) => m.loaded && ids.has(m.id));
  if (left.length) throw new Error(`${left.map((m) => m.label).join(", ")} still loaded in Unsloth Studio`);
  ctx.ui.notify(`unsloth: unloaded ${rows.map((m) => m.label).join(", ")}`, "info");
}

// Empties Studio before another server loads a model (called by lmstudio-console).
async function unloadAll(ctx: any): Promise<void> {
  const base = configuredUrl();
  if (base) await unloadRows(ctx, base, (await fetchModels(base)).filter((m) => m.loaded && !m.task));
}

// ── one model in VRAM, across servers ──────────────────────────────────────
// Shared with lmstudio-console.ts through a global, because extensions are standalone
// files (keep the two copies of this block identical). Every swap, on any server, takes
// a number from the same counter (a newer pick cancels an older one) and runs in the
// same queue: a load already in progress finishes first, then the next swap unloads it.
interface SwapServer {
  base: () => string | undefined; // undefined = not configured / disabled
  unloadAll: (ctx: any) => Promise<void>; // throws if something is still loaded after it
}
const swapState: { seq: number; queue: Promise<unknown>; servers: Record<string, SwapServer> } =
  ((globalThis as any).__piforgeSwap ??= { seq: 0, queue: Promise.resolve(), servers: {} });

function queueSwap<T>(run: () => Promise<T>): Promise<T> {
  const p = swapState.queue.then(run);
  swapState.queue = p.catch(() => {});
  return p;
}

// Servers on different machines do not share VRAM: leave those alone.
function sameMachine(a: string, b: string): boolean {
  const local = new Set(["127.0.0.1", "localhost", "[::1]"]);
  for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) local.add(i.address);
  const name = (u: string) => {
    const h = new URL(u).hostname;
    return local.has(h) ? "local" : h;
  };
  return name(a) === name(b);
}

// Nothing listens there: the server is not running, so it holds no model.
const isDown = (e: any) => e?.cause?.code === "ECONNREFUSED";

async function freeOtherServers(ctx: any, self: string, selfBase: string) {
  for (const [provider, server] of Object.entries(swapState.servers)) {
    if (provider === self) continue;
    const base = server.base();
    if (!base || !sameMachine(base, selfBase)) continue;
    try {
      await server.unloadAll(ctx);
    } catch (e: any) {
      if (isDown(e)) continue;
      throw new Error(`could not free ${provider} first, nothing loaded: ${e?.message ?? e}`);
    }
  }
}

export default function (pi: ExtensionAPI) {
  swapState.servers[PROVIDER] = { base: () => (isDisabled() ? undefined : configuredUrl()), unloadAll };

  // Rediscovers Studio's models into the "unsloth" provider (llm-setup owns models.json).
  const rediscover = async (): Promise<any> => (globalThis as any).__piforgeLlmRefresh?.();

  // Points pi at a Studio and gets its key working (llm-setup owns both). It tells the user
  // how it went; false = not connected.
  async function connect(ctx: any, address: string, need: "connect" | "new-key" = "connect"): Promise<boolean> {
    const connectUnsloth = (globalThis as any).__piforgeUnslothConnect;
    if (connectUnsloth) return connectUnsloth(ctx, address, need);
    ctx.ui.notify("unsloth: llm-setup is disabled, so pi cannot get an unsloth provider (/piforge enable llm-setup)", "error");
    return false;
  }

  // What pi may do on this Studio; llm-setup asks the user when that is not enough.
  // full = load and unload, chat-only = no key: use what is loaded, none = not set up.
  type Access = "full" | "chat-only" | "none";
  const getAccess = async (ctx: any, base: string, need: "connect" | "load"): Promise<Access> =>
    (await (globalThis as any).__piforgeUnslothAccess?.(ctx, base, need)) ?? "full";

  // To use one model: a key matters only when that model still has to be loaded.
  async function accessFor(ctx: any, base: string, id: string): Promise<Access> {
    const access = await getAccess(ctx, base, "connect");
    if (access !== "chat-only") return access;
    const models = await fetchModels(base);
    const m = findModel(models, id);
    const ready = !m || models.some((x) => x.loaded && sameBuild(x, m));
    return ready ? access : getAccess(ctx, base, "load");
  }

  // For an explicit load / unload. Tells the user when there is no key for it.
  async function mayLoad(ctx: any, base: string): Promise<boolean> {
    const access = await getAccess(ctx, base, "load");
    if (access === "chat-only") ctx.ui.notify("unsloth: without a key pi cannot load or unload models — do it in Unsloth, or type /unsloth key", "warning");
    return access === "full";
  }

  // The configured Studio when it answers, else one running on this PC.
  async function findServer(ctx: any): Promise<string | undefined> {
    const current = configuredUrl();
    if (current && (await isStudio(current))) return current;
    const local = await detectLocal();
    if (!local) {
      ctx.ui.notify(
        `unsloth: Unsloth Studio is not running on this PC${current ? ` (and ${current} does not answer)` : ""} — start the desktop app, or /unsloth connect <ip>`,
        "error",
      );
    }
    return local;
  }

  async function ensureServer(ctx: any): Promise<string | undefined> {
    const base = await findServer(ctx);
    if (!base || base === configuredUrl()) return base;
    return (await connect(ctx, base)) ? base : undefined;
  }

  // Makes a model the only loaded one. False = not done (superseded, not on Studio, or not
  // loaded there and pi has no key to load it).
  const swapTo = (ctx: any, base: string, id: string, seq: number, access: Access): Promise<boolean> =>
    queueSwap(async () => {
      const stale = () => seq !== swapState.seq;
      if (stale()) return false;
      const models = await fetchModels(base);
      const m = findModel(models, id);
      if (!m) {
        ctx.ui.notify(`unsloth: "${id}" is not in Unsloth Studio — nothing swapped (/llm refresh updates the list)`, "warning");
        return false;
      }
      const loaded = models.filter((x) => x.loaded && !x.task);
      if (access !== "full" && !loaded.some((x) => sameBuild(x, m))) {
        const instead = loaded.length ? `, or pick ${loaded[0].label} (loaded now)` : "";
        ctx.ui.notify(`unsloth: ${m.label} is not loaded, and without a key pi cannot load it. Load it in Unsloth${instead}. /unsloth key lets pi do it.`, "warning");
        return false;
      }
      await freeOtherServers(ctx, PROVIDER, base);
      if (stale()) return false;
      if (access === "full") await unloadRows(ctx, base, loaded.filter((x) => !sameBuild(x, m)));
      if (stale()) return false;
      if (!loaded.some((x) => sameBuild(x, m))) await doLoad(ctx, base, m);
      return true;
    });

  // Load in Studio when needed, then switch pi to it.
  async function useModel(ctx: any, base: string, m: StudioModel) {
    const access = await accessFor(ctx, base, m.id);
    if (access === "none" || !(await swapTo(ctx, base, m.id, ++swapState.seq, access))) return;
    await rediscover(); // picks up the context Studio loaded it at
    const model = ctx.modelRegistry?.find(PROVIDER, m.id);
    if (!model) {
      ctx.ui.notify(`unsloth: ${m.label} is loaded but pi has no "unsloth/${m.id}" model — try /llm refresh`, "warning");
      return;
    }
    skipNextSelect = m.id;
    const ok = await pi.setModel(model);
    skipNextSelect = undefined; // pi sends no event when it was already on this model
    ctx.ui.notify(ok ? `unsloth: pi now uses ${m.label}${model.contextWindow ? ` (${model.contextWindow} ctx)` : ""}` : `unsloth: pi refused ${m.label}`, ok ? "info" : "error");
  }

  async function doLoad(ctx: any, base: string, m: StudioModel) {
    ctx.ui.setStatus("unsloth", `loading ${m.label}…`);
    ctx.ui.notify(`unsloth: loading ${m.label} in Studio — a big model can take a few minutes…`, "info");
    const t0 = Date.now();
    try {
      await loadModel(base, m.id);
      ctx.ui.notify(`unsloth: ${m.label} loaded in ${Math.round((Date.now() - t0) / 1000)}s`, "info");
    } finally {
      ctx.ui.setStatus("unsloth", undefined);
    }
  }

  let skipNextSelect: string | undefined;

  // Fire-and-forget: don't block pi's UI while a big model loads.
  function autoSwap(ctx: any, id: string) {
    const seq = ++swapState.seq;
    (async () => {
      await new Promise((r) => setTimeout(r, 800)); // only the model you stop on when cycling
      const base = configuredUrl();
      if (!base || seq !== swapState.seq) return;
      const access = await accessFor(ctx, base, id); // before anything is unloaded to make room
      if (access !== "none" && (await swapTo(ctx, base, id, seq, access))) await rediscover();
    })()
      .catch((e: any) => {
        ctx.ui.setStatus("unsloth", undefined);
        const why = isDown(e) ? "Unsloth Studio is not running" : (e?.message ?? e);
        ctx.ui.notify(`unsloth: could not load ${id} — ${why}`, "error");
      })
      .catch(() => {}); // the session (and its ctx) can be gone by the time a load ends
  }

  // The model a session starts with (background runs excluded).
  pi.on("session_start", async (_event: any, ctx: any) => {
    if (isDisabled() || !ctx.hasUI || ctx.model?.provider !== PROVIDER) return;
    autoSwap(ctx, ctx.model.id);
  });

  // /model or Ctrl+P on an unsloth model.
  pi.on("model_select", async (event: any, ctx: any) => {
    if (isDisabled() || event.model?.provider !== PROVIDER) return;
    if (skipNextSelect === event.model.id) {
      skipNextSelect = undefined;
      return;
    }
    autoSwap(ctx, event.model.id);
  });

  pi.registerCommand("unsloth", {
    description: "Unsloth Studio: use it as pi's model server, pick / load / unload its models",
    handler: async (args, ctx: any) => {
      if (isDisabled()) {
        ctx.ui.notify("unsloth-console is disabled (/piforge enable unsloth-console)", "info");
        return;
      }
      const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = parts[0];
      const rest = parts.slice(1).join(" ");
      try {
        if (sub === "connect") {
          const address = rest || (await findServer(ctx));
          if (address) await connect(ctx, address);
          return;
        }
        if (sub === "key") {
          const address = configuredUrl();
          if (address) await connect(ctx, address, "new-key");
          else ctx.ui.notify("unsloth: no Unsloth Studio set up yet — /unsloth connect [address] asks for the key", "info");
          return;
        }

        const base = await ensureServer(ctx);
        if (!base) return;
        const models = await fetchModels(base);

        if (sub === "status") {
          ctx.ui.notify(`Unsloth Studio @ ${base}\n` + models.map((m) => "  " + fmtRow(m)).join("\n"), "info");
          return;
        }
        if (sub === "use" || sub === "load" || sub === "unload") {
          const m = rest ? findModel(models, rest) : models.find((x) => x.loaded);
          if (!m) {
            ctx.ui.notify(rest ? `unsloth: no model matching "${rest}" (/unsloth status)` : `usage: /unsloth ${sub} <model>`, "warning");
            return;
          }
          if (sub === "use") return await useModel(ctx, base, m);
          if (!(await mayLoad(ctx, base))) return;
          if (sub === "load") {
            if (m.loaded) return ctx.ui.notify(`unsloth: ${m.label} is already loaded`, "info");
            await doLoad(ctx, base, m);
            await rediscover();
            return;
          }
          await unloadModel(base, m.id);
          ctx.ui.notify(`unsloth: ${m.label} unloaded`, "info");
          await rediscover();
          return;
        }
        if (sub) {
          ctx.ui.notify("usage: /unsloth [status | use [model] | load <model> | unload [model] | connect [address] | key]", "info");
          return;
        }

        // interactive
        await rediscover();
        const rows = models.map(fmtRow);
        const pick = await ctx.ui.select(`Unsloth Studio @ ${base} — pick a model`, rows);
        if (!pick) return;
        const m = models[rows.indexOf(pick)];
        const actions = [
          `Use in pi${m.loaded ? "" : " (loads it in Studio)"}`,
          ...(m.loaded ? ["Unload from Studio"] : ["Load in Studio only (pi's model unchanged)"]),
          "Cancel",
        ];
        const action = await ctx.ui.select(m.label, actions);
        if (!action || action === "Cancel") return;
        if (action.startsWith("Use")) return await useModel(ctx, base, m);
        if (!(await mayLoad(ctx, base))) return;
        if (action.startsWith("Load")) {
          await doLoad(ctx, base, m);
          await rediscover();
          return;
        }
        await unloadModel(base, m.id);
        ctx.ui.notify(`unsloth: ${m.label} unloaded`, "info");
        await rediscover();
      } catch (e: any) {
        ctx.ui.setStatus("unsloth", undefined);
        const msg = e?.name === "TimeoutError" ? "request timed out" : (e?.message ?? String(e));
        ctx.ui.notify(`unsloth: ${msg}`, "error");
      }
    },
  });
}
