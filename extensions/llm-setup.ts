// llm-setup.ts
// One place to say WHERE Pi's local models live; the models themselves are discovered.
//
// Config: the "llm" section of ~/.pi/piforge.json (created on first run from the
// current ~/.pi/agent/models.json, so nothing changes until you change it):
//
//   "llm": {
//     "lmstudio": "http://127.0.0.1:1234",        LM Studio server (this PC or another machine)
//     "openai":   "http://192.168.1.60:8000",     any other OpenAI-compatible server (optional:
//                                                 llama-server, vLLM, Ollama…) → provider "lan-openai"
//     "unsloth":  "http://127.0.0.1:8888",        Unsloth Studio (desktop or `unsloth studio`) → provider "unsloth"
//     "unslothApiKey": "sk-unsloth-…",            asked by pi when Studio wants one (/unsloth key to replace it)
//     "unslothKeyless": true,                     the user chose to go without a key: do not ask again
//     "contexts": {                               filled by the first-use question, per machine
//       "127.0.0.1:1234": { "qwen/qwen4-35b-a3b": 131072 }
//     }
//   }
//
// What it does:
//   - session start: asks the servers which models they have and rewrites their providers
//     in models.json (baseUrl + one entry per LLM). Server unreachable -> last known models kept.
//   - first time a model is used on a machine (picked in /model, Ctrl+P, or the startup
//     model) pi asks its context length once and remembers it. lmstudio-console then loads
//     it at that context, as it already does with models.json's contextWindow. A generic
//     OpenAI server that reports its context (vLLM, llama-server) is not asked.
//   - background pi runs (no UI) never get asked: they use the saved value or 32k.
//
// /lmstudio and /model are unchanged: they keep reading models.json.
//
// Commands:
//   /llm                       — menu: setup, reset, addresses, contexts
//   /llm setup                 — wizard: this PC / scan the LAN / type an address → pick servers
//   /llm reset                 — run the wizard again, optionally forgetting the saved contexts
//   /llm scan                  — list the model servers found on this PC and the LAN
//   /llm status                — addresses, reachability, models and their contexts
//   /llm lmstudio <address>    — point at another LM Studio (e.g. 192.168.1.50 -> :1234)
//   /llm openai <address>      — point at an OpenAI-compatible server (default port 8080)
//   /llm unsloth <address>     — connect to an Unsloth Studio (default port 8888), same as /unsloth connect
//   /llm refresh               — rediscover the models now
//   /llm ctx <model> <tokens>  — change the saved context of a model on the current machine
//
// pi's own /model picker (once patch-pi-model-selector.sh has run) shows next to every
// model the server it comes from, its context and when it was last seen/used ("was on X"
// if it moved), and gets a last row "⟳ Scan models on the configured LLM endpoint" that
// adds the server's new models with the contexts saved here. Where each model was last
// seen/used is kept in llm.sources of piforge.json.
//
// Install: copy to ~/.pi/agent/extensions/llm-setup.ts

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as net from "net";

const PIFORGE_CONFIG = path.join(os.homedir(), ".pi", "piforge.json");
const MODELS_JSON = path.join(os.homedir(), ".pi", "agent", "models.json");
const MODELS_BACKUP = MODELS_JSON + ".bak-llm-setup";
const DISCOVERY_TIMEOUT_MS = 3_000;
const UNSLOTH_TIMEOUT_MS = 10_000; // Studio's first model list after it starts takes about 5 s
const API_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 600_000;
const VERIFY_POLL_MS = 3_000;

// What a model gets until its context is chosen (and what background runs use).
const FALLBACK_CTX = 32_768;
const DEFAULT_MAX_TOKENS = 16_384;
const CTX_CHOICES = [32_768, 65_536, 131_072, 262_144];

// Scan: TCP connect first (cheap), HTTP identify only the open ports.
const SCAN_PORTS = [1234, 8080, 8000, 11434, 8888, 8889]; // LM Studio, llama-server, vLLM, Ollama, Unsloth Studio
const SCAN_CONNECT_MS = 400;
const SCAN_PARALLEL = 200;
const SCAN_MAX_SUBNETS = 4;
const SKIP_INTERFACES = /mullvad|wireguard|tailscale|zerotier|vethernet|virtualbox|vmware|hyper-v|wsl|loopback|bluetooth|docker/i;

type Kind = "lmstudio" | "openai" | "unsloth";
const KINDS: Kind[] = ["lmstudio", "openai", "unsloth"];
const PROVIDER: Record<Kind, string> = { lmstudio: "lmstudio", openai: "lan-openai", unsloth: "unsloth" };
const DEFAULT_PORT: Record<Kind, string> = { lmstudio: "1234", openai: "8080", unsloth: "8888" };
const KIND_LABEL: Record<Kind, string> = { lmstudio: "LM Studio", openai: "OpenAI API", unsloth: "Unsloth" };

interface LlmConfig {
  lmstudio?: string;
  openai?: string;
  unsloth?: string;
  unslothApiKey?: string;
  unslothKeyless?: boolean;
  contexts?: Record<string, Record<string, number>>;
  // "provider/model" → the server it was last found on or used from (for /models)
  sources?: Record<string, ModelSource>;
}

interface ModelSource {
  url: string;
  seen?: string; // YYYY-MM-DD the server last listed it
  used?: string; // YYYY-MM-DD it was last selected
}

interface ServerModel {
  id: string;
  name: string;
  vision: boolean;
  reasoning: boolean;
  maxCtx?: number; // LM Studio: the most it can load
  servedCtx?: number; // generic server: the context it is actually running with
  loaded?: boolean; // LM Studio / Unsloth: in memory right now (generic servers: unknown)
  loadedCtx?: number; // the context it is loaded at
}

interface FoundServer {
  kind: Kind;
  address: string;
  detail: string;
}

// ── config files ───────────────────────────────────────────────────────────

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

const OWNER_ONLY = { mode: 0o600 }; // both files can hold the Unsloth API key

// Atomic write; returns false when the content is already identical (no write).
function writeJson(file: string, data: unknown, backup?: string): boolean {
  const text = JSON.stringify(data, null, 2) + "\n";
  let old: string | undefined;
  try {
    old = fs.readFileSync(file, "utf-8");
  } catch {}
  if (old !== undefined && old.replace(/\r\n/g, "\n") === text) return false;
  if (backup && old !== undefined) fs.writeFileSync(backup, old, OWNER_ONLY);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, text, OWNER_ONLY);
  fs.renameSync(tmp, file);
  return true;
}

function isDisabled(name = "llm-setup"): boolean {
  const cfg = readJson(PIFORGE_CONFIG);
  return Array.isArray(cfg?.disabled) && cfg.disabled.includes(name);
}

// Read-modify-write the WHOLE piforge.json: other extensions own other keys.
function updateLlmConfig(change: (llm: LlmConfig) => void): LlmConfig {
  const cfg = readJson(PIFORGE_CONFIG) ?? {};
  cfg.llm = cfg.llm ?? {};
  change(cfg.llm);
  writeJson(PIFORGE_CONFIG, cfg);
  return cfg.llm;
}

const hasLlmSection = () => !!readJson(PIFORGE_CONFIG)?.llm;

// First run: take the addresses and the contexts already in models.json, so the
// setup starts exactly where the hand-written file was.
function loadLlmConfig(): LlmConfig {
  const existing = readJson(PIFORGE_CONFIG)?.llm as (LlmConfig & { localai?: string }) | undefined;
  // "localai" came from the dropped local-ai-server support: clean it out.
  if (existing && "localai" in existing) return updateLlmConfig((llm: any) => void delete llm.localai);
  if (existing) return existing;

  const providers = readJson(MODELS_JSON)?.providers ?? {};
  const lmstudio = providers.lmstudio?.baseUrl ? normalizeAddress(providers.lmstudio.baseUrl, DEFAULT_PORT.lmstudio) : undefined;
  const known: Record<string, number> = {};
  for (const m of providers.lmstudio?.models ?? []) {
    if (m?.id && typeof m.contextWindow === "number") known[m.id] = m.contextWindow;
  }
  return updateLlmConfig((llm) => {
    if (lmstudio) llm.lmstudio = lmstudio;
    llm.contexts = llm.contexts ?? {};
    if (lmstudio) llm.contexts[hostKey(lmstudio)] = { ...known, ...(llm.contexts[hostKey(lmstudio)] ?? {}) };
  });
}

// "192.168.1.50" -> "http://192.168.1.50:1234"; "localhost" becomes 127.0.0.1 because
// LM Studio listens on IPv4 only and Node resolves localhost to ::1 (ECONNREFUSED).
export function normalizeAddress(input: string, defaultPort: string): string {
  let s = input.trim().replace(/\/+$/, "").replace(/\/v1$/, "").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(s)) s = "http://" + s;
  const u = new URL(s);
  if (u.hostname === "localhost") u.hostname = "127.0.0.1";
  if (!u.port && u.protocol === "http:") u.port = defaultPort;
  return `${u.protocol}//${u.host}`;
}

const hasPort = (input: string) => /^(https?:\/\/)?[^/]+:\d+/i.test(input.trim());
const hostKey = (address: string) => new URL(address).host;

function kindOfProvider(provider: string): Kind | undefined {
  return (Object.keys(PROVIDER) as Kind[]).find((k) => PROVIDER[k] === provider);
}

function savedContext(llm: LlmConfig, kind: Kind, modelId: string): number | undefined {
  const address = llm[kind];
  if (!address) return undefined;
  const v = llm.contexts?.[hostKey(address)]?.[modelId];
  return typeof v === "number" && v > 0 ? v : undefined;
}

function saveContext(kind: Kind, modelId: string, ctxLen: number): LlmConfig {
  return updateLlmConfig((llm) => {
    const host = hostKey(llm[kind]!);
    llm.contexts = llm.contexts ?? {};
    llm.contexts[host] = { ...(llm.contexts[host] ?? {}), [modelId]: ctxLen };
  });
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// "http://127.0.0.1:1234/v1" -> "http://127.0.0.1:1234"
const serverOf = (baseUrl: string | undefined) => (baseUrl ?? "").replace(/\/+$/, "").replace(/\/v1$/, "");

// Remembers where models live: "seen" when a server lists them, "used" when picked.
// Only writes piforge.json when something actually changed (at most once a day per model).
function recordSources(entries: { key: string; url: string; seen?: boolean; used?: boolean }[]) {
  if (entries.length === 0) return;
  const day = today();
  const cfg = readJson(PIFORGE_CONFIG) ?? {};
  const sources: Record<string, ModelSource> = cfg.llm?.sources ?? {};
  const dirty = entries.some((e) => {
    const s = sources[e.key];
    return !s || s.url !== e.url || (e.seen && s.seen !== day) || (e.used && s.used !== day);
  });
  if (!dirty) return;
  const llm = updateLlmConfig((llm) => {
    llm.sources = llm.sources ?? {};
    for (const e of entries) {
      const s = { ...(llm.sources[e.key] ?? {}), url: e.url };
      if (e.seen) s.seen = day;
      if (e.used) s.used = day;
      llm.sources[e.key] = s;
    }
  });
  sourcesCache = llm.sources;
}

// What the /model picker reads on every redraw: kept in memory, not re-read from disk.
let sourcesCache: Record<string, ModelSource> | undefined;

// ── servers ────────────────────────────────────────────────────────────────

async function getJson(url: string, timeoutMs: number, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) {
    const message = json?.error?.message ?? json?.error ?? `HTTP ${res.status}`;
    throw Object.assign(new Error(message), { status: res.status });
  }
  return json;
}

const lmApi = (base: string, method: "GET" | "POST", endpoint: string, body?: unknown, timeoutMs = API_TIMEOUT_MS) =>
  getJson(`${base}${endpoint}`, timeoutMs, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const REASONING_HINT = /qwen3|qwen4|qwq|r1|think|reason|gpt-oss|magistral/i;

async function discoverLmStudio(base: string): Promise<ServerModel[]> {
  const res = await lmApi(base, "GET", "/api/v1/models", undefined, DISCOVERY_TIMEOUT_MS);
  return (res.models ?? [])
    .filter((m: any) => m?.key && !String(m.type ?? "").startsWith("embed"))
    .map((m: any) => {
      const inst: any[] = m.loaded_instances ?? [];
      return {
        id: m.key,
        name: `${m.display_name ?? m.key}${m.quantization?.name ? ` ${m.quantization.name}` : ""} (LM Studio)`,
        vision: !!m.capabilities?.vision,
        reasoning: !!m.capabilities?.reasoning,
        maxCtx: typeof m.max_context_length === "number" ? m.max_context_length : undefined,
        loaded: inst.length > 0,
        loadedCtx: inst[0]?.config?.context_length,
      };
    });
}

// Plain /v1/models: ids only, plus the running context when the server says it
// (vLLM max_model_len, llama-server meta.n_ctx).
async function discoverOpenAI(base: string): Promise<ServerModel[]> {
  const res = await getJson(`${base}/v1/models`, DISCOVERY_TIMEOUT_MS);
  return (res.data ?? [])
    .filter((m: any) => m?.id && !/embed/i.test(m.id))
    .map((m: any) => {
      const served = m.max_model_len ?? m.meta?.n_ctx ?? m.meta?.n_ctx_train;
      return {
        id: m.id,
        name: `${m.id} (${hostKey(base)})`,
        vision: false,
        reasoning: REASONING_HINT.test(m.id),
        servedCtx: typeof served === "number" && served > 0 ? served : undefined,
      };
    });
}

// Unsloth Studio's /v1/models lists EVERY downloaded model ("loaded" marks the running
// one, with its context). A second row for the same model is folded into its repo row; a
// local path with no repo twin stays, named after its last two folders.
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

async function discoverUnsloth(base: string): Promise<ServerModel[]> {
  // Studio off: fail here after the short timeout instead of waiting for the long one.
  await getJson(`${base}/api/liveness`, DISCOVERY_TIMEOUT_MS);
  const res = await getJson(`${base}/v1/models`, UNSLOTH_TIMEOUT_MS, { headers: unslothHeaders(base) });
  const rows: any[] = (res.data ?? []).filter((m: any) => m?.id && !/embed/i.test(m.id));
  const twins = new Map(rows.map((m) => [m, repoTwin(m, rows)]));
  const out: ServerModel[] = [];
  for (const m of rows) {
    const twin = twins.get(m);
    if (!twin) continue;
    twin.context_length ??= m.context_length;
    twin.max_context_length ??= m.max_context_length;
    twin.loaded = twin.loaded || m.loaded;
  }
  for (const m of rows) {
    if (twins.get(m)) continue;
    const label = isLocalPath(m.id) ? pathTail(m.id) : m.id;
    const loadedCtx = m.loaded && typeof m.context_length === "number" && m.context_length > 0 ? m.context_length : undefined;
    out.push({
      loaded: !!m.loaded,
      loadedCtx,
      id: m.id,
      name: `${label}${m.quant ? ` ${m.quant}` : ""} (Unsloth)`,
      vision: false,
      reasoning: REASONING_HINT.test(m.id),
      maxCtx: typeof m.max_context_length === "number" ? m.max_context_length : undefined,
      // only a loaded model has a real context: Studio picks it from its own launch settings
      servedCtx: m.loaded && typeof m.context_length === "number" && m.context_length > 0 ? m.context_length : undefined,
    });
  }
  return out;
}

const unslothKey = (): string | undefined => process.env.UNSLOTH_API_KEY ?? readJson(PIFORGE_CONFIG)?.llm?.unslothApiKey;
const bearer = (key: string | undefined): Record<string, string> => (key ? { Authorization: `Bearer ${key}` } : {});

// The saved key goes only to the saved Studio: a LAN scan also talks to unknown machines.
function unslothHeaders(address: string): Record<string, string> {
  const saved = readJson(PIFORGE_CONFIG)?.llm?.unsloth;
  return saved && hostKey(saved) === hostKey(address) ? bearer(unslothKey()) : {};
}

async function isUnsloth(address: string, timeoutMs = DISCOVERY_TIMEOUT_MS): Promise<boolean> {
  try {
    const live = await getJson(`${address}/api/liveness`, timeoutMs);
    return /unsloth/i.test(String(live?.service ?? ""));
  } catch {
    return false;
  }
}

// The text next to an Unsloth server in the setup wizard.
async function describeUnsloth(address: string): Promise<string> {
  try {
    const r = await getJson(`${address}/v1/models`, UNSLOTH_TIMEOUT_MS, { headers: unslothHeaders(address) });
    const rows: any[] = r.data ?? [];
    const loaded = rows.filter((m) => m.loaded).map((m) => (isLocalPath(m.id) ? pathTail(m.id) : m.id));
    return loaded.length ? `loaded: ${[...new Set(loaded)].join(", ")}` : `${rows.length} models, none loaded`;
  } catch (e: any) {
    return e?.status === 401 ? "needs an API key (pick it and pi helps you)" : "model list not available right now";
  }
}

// What answers on host:port? Unsloth Studio says so on /api/liveness; then LM Studio
// (it also answers /v1/models), then any OpenAI server.
async function identify(address: string): Promise<FoundServer | undefined> {
  if (await isUnsloth(address, 1500)) return { kind: "unsloth", address, detail: await describeUnsloth(address) };
  try {
    const r = await getJson(`${address}/api/v1/models`, 1500);
    if (Array.isArray(r?.models)) {
      const llms = r.models.filter((m: any) => !String(m.type ?? "").startsWith("embed"));
      return { kind: "lmstudio", address, detail: `${llms.length} models` };
    }
  } catch {}
  try {
    const r = await getJson(`${address}/v1/models`, 1500);
    if (Array.isArray(r?.data)) {
      const ids = r.data.map((m: any) => m.id).filter(Boolean);
      return { kind: "openai", address, detail: ids.slice(0, 2).join(", ") + (ids.length > 2 ? ` +${ids.length - 2}` : "") || "no models" };
    }
  } catch {}
  return undefined;
}

function tcpOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(SCAN_CONNECT_MS, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

async function pool<T, R>(items: T[], parallel: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, worker));
  return out;
}

// This machine's LAN IPv4s (VPN and virtual adapters skipped) → their /24 prefixes.
function lanAddresses(): { own: string[]; prefixes: string[] } {
  const own: string[] = [];
  const prefixes = new Set<string>();
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (SKIP_INTERFACES.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal || a.address.startsWith("169.254.")) continue;
      own.push(a.address);
      prefixes.add(a.address.split(".").slice(0, 3).join("."));
    }
  }
  return { own, prefixes: [...prefixes].slice(0, SCAN_MAX_SUBNETS) };
}

// hosts × ports → open ports → identified servers. This PC is always 127.0.0.1
// (its own LAN IPs are skipped so the same server is not listed twice).
export async function scan(hosts: string[], ports = SCAN_PORTS): Promise<FoundServer[]> {
  const targets = hosts.flatMap((host) => ports.map((port) => ({ host, port })));
  const open = (await pool(targets, SCAN_PARALLEL, async (t) => ((await tcpOpen(t.host, t.port)) ? t : undefined))).filter(Boolean) as { host: string; port: number }[];
  const found = await pool(open, 16, (t) => identify(`http://${t.host}:${t.port}`));
  return found.filter(Boolean) as FoundServer[];
}

function lanHosts(): string[] {
  const { own, prefixes } = lanAddresses();
  const hosts = ["127.0.0.1"];
  for (const p of prefixes) for (let i = 1; i <= 254; i++) if (!own.includes(`${p}.${i}`)) hosts.push(`${p}.${i}`);
  return hosts;
}

// ── models.json ────────────────────────────────────────────────────────────

// Last discovery, per "provider/model": the max LM Studio can load / the context a generic server runs.
const lastMaxCtx = new Map<string, number>();
const lastServedCtx = new Map<string, number>();

// What each configured server has in memory right now, per "provider/model" → loaded context
// (0 = loaded, context unknown). Only providers that can say (LM Studio, Unsloth) are in
// loadedKnown; the /model picker marks their loaded models and lists them on top.
let loadedNow = new Map<string, number>();
let loadedKnown = new Set<string>();
const LOADED_KINDS: Kind[] = ["lmstudio", "unsloth"];

function recordLoaded(found: Found, llm: LlmConfig) {
  const next = new Map(loadedNow);
  const known = new Set(loadedKnown);
  for (const kind of LOADED_KINDS) {
    const provider = PROVIDER[kind];
    if (!llm[kind]) {
      known.delete(provider);
      continue;
    }
    if (!found[kind]) continue; // not reached this time: keep what we knew
    for (const key of [...next.keys()]) if (key.startsWith(provider + "/")) next.delete(key);
    for (const m of found[kind]!) if (m.loaded) next.set(`${provider}/${m.id}`, m.loadedCtx ?? 0);
    known.add(provider);
  }
  loadedNow = next;
  loadedKnown = known;
}

// Asks only the servers that can say what is loaded; never touches models.json.
let loadedInFlight: Promise<void> | undefined;
function refreshLoaded(): Promise<void> {
  loadedInFlight ??= (async () => {
    const llm = loadLlmConfig();
    const found: Found = {};
    await Promise.all(
      LOADED_KINDS.filter((k) => llm[k]).map(async (k) => {
        try {
          found[k] = await (k === "lmstudio" ? discoverLmStudio : discoverUnsloth)(llm[k]!);
        } catch {}
      }),
    );
    recordLoaded(found, llm);
  })().finally(() => (loadedInFlight = undefined));
  return loadedInFlight;
}

// "● loaded @ 133k" after a picker row (empty when not loaded or not knowable).
function loadedBadge(m: any): string {
  if (!m?.provider || !m?.id || !loadedKnown.has(m.provider)) return "";
  const ctx = loadedNow.get(`${m.provider}/${m.id}`);
  if (ctx === undefined) return "";
  return ctx ? `  ● loaded @ ${fmtK(ctx)}` : "  ● loaded";
}

// Lines under the picker's search box: what every server has in memory right now.
function loadedSummary(): string[] {
  const llm = readJson(PIFORGE_CONFIG)?.llm ?? {};
  const lines: string[] = [];
  for (const kind of LOADED_KINDS) {
    const provider = PROVIDER[kind];
    if (!loadedKnown.has(provider) || !llm[kind]) continue;
    const rows = [...loadedNow].filter(([k]) => k.startsWith(provider + "/"));
    const what = rows.length ? rows.map(([k, c]) => `${k.slice(provider.length + 1)}${c ? ` (${fmtK(c)})` : ""}`).join(", ") : "nothing";
    lines.push(`● ${KIND_LABEL[kind]} ${hostKey(llm[kind])} has loaded: ${what}`);
  }
  return lines;
}

function contextFor(llm: LlmConfig, kind: Kind, m: ServerModel): number {
  if (m.servedCtx) return m.servedCtx;
  const saved = savedContext(llm, kind, m.id);
  if (saved) return m.maxCtx ? Math.min(saved, m.maxCtx) : saved;
  return m.maxCtx ? Math.min(FALLBACK_CTX, m.maxCtx) : FALLBACK_CTX;
}

// A provider as pi needs it: the existing provider settings (api, apiKey, compat) are
// kept, baseUrl and the model list come from the config and the server.
function buildProvider(llm: LlmConfig, kind: Kind, found: ServerModel[] | undefined, current: any): any {
  const previous = new Map<string, any>((current?.models ?? []).map((m: any) => [m.id, m]));
  const models = found
    ? found.map((m) => ({
        id: m.id,
        name: previous.get(m.id)?.name ?? m.name,
        reasoning: m.reasoning,
        input: m.vision ? ["text", "image"] : ["text"],
        contextWindow: contextFor(llm, kind, m),
        maxTokens: previous.get(m.id)?.maxTokens ?? DEFAULT_MAX_TOKENS,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }))
    : (current?.models ?? []).map((m: any) => ({ ...m, contextWindow: savedContext(llm, kind, m.id) ?? m.contextWindow }));
  return {
    api: "openai-completions",
    apiKey: kind === "lmstudio" ? "lm-studio" : "none",
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    ...(current ?? {}),
    // Studio treats a bearer as keyless only if it is empty or one of its approved
    // placeholders ("not-needed", "lm-studio"…); any other made-up key is a 401.
    ...(kind === "unsloth" ? { apiKey: process.env.UNSLOTH_API_KEY ?? llm.unslothApiKey ?? "not-needed" } : {}),
    baseUrl: `${llm[kind]}/v1`,
    models,
  };
}

type Found = Partial<Record<Kind, ServerModel[]>>;

// Writes models.json (pi's own file, read by /lmstudio too) and registers the
// same providers live, so /model shows the change without a /reload. Providers of servers
// that are not configured are left as they are.
function applyProviders(pi: ExtensionAPI, llm: LlmConfig, found: Found, writeFile: boolean): boolean {
  const file = readJson(MODELS_JSON) ?? { providers: {} };
  file.providers = file.providers ?? {};
  for (const kind of KINDS) {
    const name = PROVIDER[kind];
    if (!llm[kind]) continue;
    // A generic server never reached has nothing worth writing yet.
    if (!found[kind] && !file.providers[name]?.models?.length) continue;
    file.providers[name] = buildProvider(llm, kind, found[kind], file.providers[name]);
  }
  const changed = writeFile ? writeJson(MODELS_JSON, file, MODELS_BACKUP) : false;

  for (const kind of KINDS) {
    const p = file.providers[PROVIDER[kind]];
    if (llm[kind] && p?.models?.length) pi.registerProvider(PROVIDER[kind], p);
  }
  return changed;
}

interface RefreshResult {
  llm: LlmConfig;
  found: Found;
  errors: Partial<Record<Kind, string>>;
  changed: boolean;
}

async function refresh(pi: ExtensionAPI, writeFile: boolean): Promise<RefreshResult> {
  const llm = loadLlmConfig();
  const found: Found = {};
  const errors: Partial<Record<Kind, string>> = {};
  const run = async (kind: Kind, fn: (base: string) => Promise<ServerModel[]>) => {
    if (!llm[kind]) return;
    try {
      found[kind] = await fn(llm[kind]!);
      for (const m of found[kind]!) {
        const key = `${PROVIDER[kind]}/${m.id}`;
        if (m.maxCtx) lastMaxCtx.set(key, m.maxCtx);
        if (m.servedCtx) lastServedCtx.set(key, m.servedCtx);
      }
    } catch (e: any) {
      if (kind === "unsloth" && e?.status === 401) errors[kind] = "needs an API key (type /unsloth key)";
      else errors[kind] = e?.name === "TimeoutError" ? "not reachable" : (e?.message ?? String(e));
    }
  };
  await Promise.all([run("lmstudio", discoverLmStudio), run("openai", discoverOpenAI), run("unsloth", discoverUnsloth)]);
  recordLoaded(found, llm);
  // Studio reports a context only for the loaded model: remember it, so the model keeps
  // that context in pi after Studio unloads it (instead of falling back to 32k).
  if (writeFile && llm.unsloth) {
    const served = (found.unsloth ?? []).filter((m) => m.servedCtx && savedContext(llm, "unsloth", m.id) !== m.servedCtx);
    if (served.length) {
      const updated = updateLlmConfig((c) => {
        const host = hostKey(c.unsloth!);
        c.contexts = c.contexts ?? {};
        c.contexts[host] = { ...(c.contexts[host] ?? {}), ...Object.fromEntries(served.map((m) => [m.id, m.servedCtx!])) };
      });
      llm.contexts = updated.contexts;
    }
  }
  const changed = applyProviders(pi, llm, found, writeFile);
  if (writeFile) {
    recordSources(KINDS.flatMap((k) => (found[k] ?? []).map((m) => ({ key: `${PROVIDER[k]}/${m.id}`, url: llm[k]!, seen: true }))));
  }
  return { llm, found, errors, changed };
}

// ── connecting to Unsloth Studio, and its API key ──────────────────────────
// Studio loads and unloads models only for a "Full access" key; its keyless mode covers just
// chat and the model list. Nobody has to know where the key goes: pi tests it when
// connecting and before it loads a model. With keyless access on, connecting just works; pi
// asks when Studio refuses it, or when a model has to be loaded. The user then chooses: paste
// a key, or go without one and load the models in Studio by hand.

// full = pi may load and unload models, chat-only = it can use what Studio has loaded
type UnslothAccess = "full" | "chat-only" | "none";

type KeyCheck = "ok" | "refused" | "inference-only" | "offline";

const KEY_PROBLEM: Record<Exclude<KeyCheck, "ok">, string> = {
  refused: "Unsloth refused that key.",
  "inference-only": 'That key is "Inference only": it cannot load models. Create one with "Full access".',
  offline: "Unsloth stopped answering, so the key could not be tested.",
};

// Asks Studio to unload a model that does not exist. It checks the key first (401, or 403
// for an "Inference only" key), then finds no such model: a real one is never touched.
async function checkUnslothKey(address: string, key: string | undefined): Promise<KeyCheck> {
  if (!(await isUnsloth(address))) return "offline";
  try {
    const res = await fetch(`${address}/models/unload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...bearer(key) },
      body: JSON.stringify({ model: "pi-key-check/none" }),
      signal: AbortSignal.timeout(UNSLOTH_TIMEOUT_MS),
    });
    if (res.status === 401) return "refused";
    return res.status === 403 ? "inference-only" : "ok";
  } catch {
    return "offline";
  }
}

// Studio's model list and its chat follow the same "Keyless API access" switch.
async function keylessIsOn(address: string): Promise<boolean> {
  return getJson(`${address}/v1/models`, UNSLOTH_TIMEOUT_MS).then(() => true, () => false);
}

const WITH_KEY = "Paste a key: pi loads and switches the models for you (recommended)";
const WITHOUT_KEY = "No key: you load the model in Unsloth, pi only chats with it";
const CHECK_AGAIN = "Done, check again";

const keylessGuide = (address: string) =>
  [
    `To use Unsloth at ${hostKey(address)} without a key, turn it on there first:`,
    "  Settings > Remote & LAN > Keyless API access",
    "  (everyone on your network can then chat with your models)",
  ].join("\n");

const keyGuide = (address: string) =>
  [
    `Create an API key for Unsloth at ${hostKey(address)} (only once):`,
    "  1. In Unsloth: Settings > API & Deploy > Access tokens",
    '  2. Create one with "Full access" and copy it (Unsloth shows it only once)',
    "  3. Paste it here",
  ].join("\n");

const notFoundGuide = (address: string) =>
  [
    `unsloth: no Unsloth Studio answers at ${hostKey(address)}. On that PC, check:`,
    "  1. Unsloth is open",
    "  2. Settings > Remote & LAN: press Start (if it is grey, set a Remote password first)",
    `  3. the firewall lets port ${new URL(address).port} in`,
  ].join("\n");

// Asks until Studio accepts a key. Undefined = the user cancelled.
async function askUnslothKey(ctx: any, address: string): Promise<string | undefined> {
  let problem = "";
  for (;;) {
    const key = (await ctx.ui.input(problem + keyGuide(address), "sk-unsloth-…"))?.trim();
    if (!key) return undefined;
    const check = await checkUnslothKey(address, key);
    if (check === "ok") return key;
    problem = `${KEY_PROBLEM[check]}\n\n`;
  }
}

// Asks how to use a Studio that refuses pi. "Without a key" waits until keyless access is on.
async function chooseUnslothAccess(ctx: any, address: string): Promise<UnslothAccess> {
  const title = `Unsloth at ${hostKey(address)} wants an API key before pi can load models. What do you prefer?`;
  let choice = await ctx.ui.select(title, [WITH_KEY, WITHOUT_KEY]);
  while (choice === WITHOUT_KEY || choice === CHECK_AGAIN) {
    if (await keylessIsOn(address)) return saveUnslothAccess("chat-only");
    choice = await ctx.ui.select(keylessGuide(address), [CHECK_AGAIN, WITH_KEY]);
  }
  const key = choice === WITH_KEY ? await askUnslothKey(ctx, address) : undefined;
  return key ? saveUnslothAccess("full", key) : "none";
}

// A refused key is removed too: Studio rejects a wrong key even where no key would do.
function saveUnslothAccess(access: UnslothAccess, key?: string): UnslothAccess {
  loadLlmConfig();
  updateLlmConfig((llm) => {
    delete llm.unslothApiKey;
    delete llm.unslothKeyless;
    if (key) llm.unslothApiKey = key;
    else llm.unslothKeyless = true;
  });
  return access;
}

// What pi may do on this Studio, asking the user when that is not enough. Also "full" when
// Studio does not answer: the caller's own request reports that better.
//   connect    — chatting is enough    load — pi has to load a model    new-key — /unsloth key
type UnslothNeed = "connect" | "load" | "new-key";
async function ensureUnslothAccess(ctx: any, address: string, need: UnslothNeed): Promise<UnslothAccess> {
  if (need !== "new-key") {
    const key = unslothKey();
    const check = await checkUnslothKey(address, key);
    if (check === "ok" || check === "offline") return "full";
    // A saved key that stopped working is worth a question; having none is not.
    const askedBefore = !!readJson(PIFORGE_CONFIG)?.llm?.unslothKeyless;
    if (!key && (need === "connect" || askedBefore) && (await keylessIsOn(address))) return "chat-only";
  }
  if (!ctx.hasUI) return "none";
  if (process.env.UNSLOTH_API_KEY) {
    ctx.ui.notify("unsloth: the UNSLOTH_API_KEY variable is set and wins over a saved key — change or unset it", "error");
    return "none";
  }
  if (need === "new-key") {
    const key = await askUnslothKey(ctx, address);
    if (key) saveUnslothAccess("full", key);
    ctx.ui.notify(key ? "unsloth: the key works — saved on this machine" : "unsloth: cancelled — nothing changed", "info");
    return key ? "full" : "none";
  }
  const access = await chooseUnslothAccess(ctx, address);
  if (access === "full") ctx.ui.notify("unsloth: the key works — saved on this machine", "info");
  if (access === "none") ctx.ui.notify(`unsloth: not set up — type /unsloth connect ${hostKey(address)} to try again`, "warning");
  return access;
}

// Reachable → key or keyless → save the address → discover. Says "connected" only when all of it worked.
async function connectUnsloth(pi: ExtensionAPI, ctx: any, input: string, need: UnslothNeed = "connect"): Promise<boolean> {
  let address: string;
  try {
    address = normalizeAddress(input, DEFAULT_PORT.unsloth);
  } catch {
    ctx.ui.notify(`unsloth: "${input}" is not an address`, "error");
    return false;
  }
  if (!(await isUnsloth(address))) {
    ctx.ui.notify(notFoundGuide(address), "error");
    return false;
  }
  const access = await ensureUnslothAccess(ctx, address, need);
  if (access === "none") return false;
  loadLlmConfig();
  updateLlmConfig((llm) => {
    llm.unsloth = address;
  });
  const { found, errors } = await refresh(pi, true);
  const noKey = access === "chat-only" ? "\nNo key needed to chat with the model loaded in Unsloth. To let pi load and switch models too: /unsloth key" : "";
  if (found.unsloth) ctx.ui.notify(`unsloth: connected to ${address} — ${found.unsloth.length} models in /model${noKey}`, "info");
  else ctx.ui.notify(`unsloth: ${address} is saved, but its model list failed (${errors.unsloth}) — try /llm refresh`, "warning");
  return true;
}

// ── first-use context question ─────────────────────────────────────────────

const fmtK = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}k` : String(n));

async function askContext(ctx: any, provider: string, modelId: string): Promise<number | undefined> {
  const max = lastMaxCtx.get(`${provider}/${modelId}`);
  const choices = CTX_CHOICES.filter((n) => !max || n <= max);
  const rows = choices.map((n) => `${fmtK(n)} (${n})`);
  if (max && !choices.includes(max)) rows.push(`max ${fmtK(max)} (${max}) — needs a lot of VRAM`);
  rows.push("Custom…");
  const pick = await ctx.ui.select(`Context length for ${modelId} on this server? (asked once, /llm ctx to change)`, rows);
  if (!pick) return undefined;
  if (pick === "Custom…") {
    const input = await ctx.ui.input("Context length (tokens)", `e.g. 95000${max ? ` (max ${max})` : ""}`);
    const n = input ? parseInt(input.replace(/[^0-9]/g, ""), 10) : NaN;
    if (!n || n <= 0) return undefined;
    return max ? Math.min(n, max) : n;
  }
  return parseInt(pick.slice(pick.indexOf("(") + 1), 10);
}

let selectSeq = 0;

// lmstudio-console loads the model at model.contextWindow. When it runs after this
// handler it already sees the chosen value; if pi called it first, it loaded at the
// old value, so once the model is up, reload it at the chosen context.
function ensureLoadedAt(ctx: any, base: string, modelId: string, ctxLen: number, seq: number) {
  if (isDisabled("lmstudio-console")) return;
  (async () => {
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (Date.now() < deadline && seq === selectSeq) {
      await new Promise((r) => setTimeout(r, VERIFY_POLL_MS));
      const { models } = await lmApi(base, "GET", "/api/v1/models");
      const m = models.find((x: any) => x.key === modelId || x.key === modelId.split("@")[0]);
      const inst: any[] = m?.loaded_instances ?? [];
      if (!m || inst.length === 0) continue;
      const loadedCtx = inst[0]?.config?.context_length;
      if (!loadedCtx || loadedCtx === ctxLen || seq !== selectSeq) return;
      ctx.ui.notify(`llm-setup: ${modelId} loaded @ ${loadedCtx}, reloading @ ${ctxLen}…`, "info");
      for (const i of inst) await lmApi(base, "POST", "/api/v1/models/unload", { instance_id: i.id });
      await lmApi(base, "POST", "/api/v1/models/load", { model: m.key, context_length: ctxLen }, LOAD_TIMEOUT_MS);
      ctx.ui.notify(`llm-setup: ${modelId} loaded @ ${ctxLen} ctx`, "info");
      return;
    }
  })().catch((e: any) => ctx.ui.notify(`llm-setup: could not check the loaded context — ${e?.message ?? e}`, "warning"));
}

// Asks the context of a model the first time it is used on this machine. Mutates the
// model object in place: handlers after this one (lmstudio-console) and pi's own context
// accounting see the chosen value.
async function onModelUsed(pi: ExtensionAPI, ctx: any, model: any) {
  if (ctx.hasUI && model?.provider && model?.id && model?.baseUrl) {
    try {
      recordSources([{ key: `${model.provider}/${model.id}`, url: serverOf(model.baseUrl), used: true }]);
    } catch {}
  }
  const kind = kindOfProvider(model?.provider);
  // Unsloth Studio picks the context from its own launch settings: nothing to ask.
  if (!ctx.hasUI) return;
  const seq = ++selectSeq; // any new pick stops ensureLoadedAt from reloading the old model
  if (kind !== "lmstudio" && kind !== "openai") return;
  const llm = loadLlmConfig();
  if (!llm[kind] || savedContext(llm, kind, model.id)) return;
  if (lastServedCtx.has(`${model.provider}/${model.id}`)) return; // the server decides it

  const chosen = await askContext(ctx, model.provider, model.id);
  if (!chosen) {
    ctx.ui.notify(`llm-setup: no context chosen — ${model.id} uses ${model.contextWindow ?? FALLBACK_CTX} ctx this time`, "info");
    return;
  }
  const updated = saveContext(kind, model.id, chosen);
  model.contextWindow = chosen;
  applyProviders(pi, updated, {}, true);
  ctx.ui.notify(`llm-setup: ${model.id} → ${chosen} ctx on ${hostKey(updated[kind]!)} (saved)`, "info");
  if (kind === "lmstudio") ensureLoadedAt(ctx, updated.lmstudio!, model.id, chosen, seq);
}

// ── setup wizard ───────────────────────────────────────────────────────────

const serverRow = (s: FoundServer) => `${KIND_LABEL[s.kind].padEnd(10)} ${hostKey(s.address).padEnd(21)} ${s.detail}`;

async function findServers(ctx: any): Promise<FoundServer[] | undefined> {
  const where = await ctx.ui.select("Where are the model servers?", [
    "This PC (localhost)",
    "Scan the local network",
    "Type an address…",
  ]);
  if (!where) return undefined;

  if (where.startsWith("Type")) {
    const input = (await ctx.ui.input("Server address", "e.g. 192.168.1.50 or 192.168.1.50:1234"))?.trim();
    if (!input) return undefined;
    let address: string;
    try {
      address = normalizeAddress(input, "1");
    } catch {
      ctx.ui.notify(`llm-setup: "${input}" is not an address`, "error");
      return [];
    }
    const host = new URL(address).hostname;
    ctx.ui.setStatus("llm-setup", `checking ${host}…`);
    try {
      return hasPort(input) ? [await identify(address)].filter(Boolean) as FoundServer[] : await scan([host]);
    } finally {
      ctx.ui.setStatus("llm-setup", undefined);
    }
  }

  const hosts = where.startsWith("This PC") ? ["127.0.0.1"] : lanHosts();
  const subnets = lanAddresses().prefixes.map((p) => `${p}.0/24`).join(", ");
  ctx.ui.setStatus("llm-setup", hosts.length > 1 ? `scanning ${subnets}…` : "checking this PC…");
  if (hosts.length > 1) ctx.ui.notify(`llm-setup: scanning ${subnets} on ports ${SCAN_PORTS.join(", ")} — a few seconds…`, "info");
  try {
    return await scan(hosts);
  } finally {
    ctx.ui.setStatus("llm-setup", undefined);
  }
}

// Find servers, let the user pick one per kind, save, rediscover. Returns false when
// nothing was chosen (the previous setup is kept untouched).
async function runSetup(pi: ExtensionAPI, ctx: any): Promise<boolean> {
  let found = await findServers(ctx);
  while (found && found.length === 0) {
    ctx.ui.notify("llm-setup: no LM Studio / Unsloth / OpenAI server found there", "warning");
    found = await findServers(ctx);
  }
  if (!found) return false;

  const picked: Partial<Record<Kind, string>> = {};
  for (;;) {
    const left = found.filter((s) => !picked[s.kind]);
    if (left.length === 0) break;
    const any = Object.keys(picked).length > 0;
    const rows = left.map(serverRow);
    if (any) rows.push("Done");
    const choice = await ctx.ui.select(any ? "Add another server? (one per kind)" : "Pick the server Pi should use", rows);
    if (!choice || choice === "Done") break;
    const s = left[rows.indexOf(choice)];
    picked[s.kind] = s.address;
  }
  if (picked.unsloth && (await ensureUnslothAccess(ctx, picked.unsloth, "connect")) === "none") delete picked.unsloth;
  if (Object.keys(picked).length === 0) return false;

  loadLlmConfig();
  updateLlmConfig((llm) => {
    for (const k of KINDS) {
      if (picked[k]) llm[k] = picked[k];
      else delete llm[k];
    }
  });
  const r = await refresh(pi, true);
  ctx.ui.notify(`llm-setup: done\n${statusText(r)}`, "info");
  return true;
}

async function runReset(pi: ExtensionAPI, ctx: any) {
  const how = await ctx.ui.select("Reset the local LLM setup", [
    "Run the setup again (keep the saved context lengths)",
    "Forget the context lengths too, then run the setup",
    "Cancel",
  ]);
  if (!how || how === "Cancel") return;
  // Addresses are only replaced when the wizard finishes; contexts go now if asked.
  if (how.startsWith("Forget")) {
    loadLlmConfig();
    updateLlmConfig((llm) => {
      llm.contexts = {};
    });
    ctx.ui.notify("llm-setup: saved context lengths forgotten — each model is asked again on first use", "info");
  }
  if (!(await runSetup(pi, ctx))) ctx.ui.notify("llm-setup: setup cancelled — addresses unchanged", "info");
}

// ── extension ──────────────────────────────────────────────────────────────

function statusText(r: RefreshResult): string {
  const { llm, found, errors } = r;
  const lines: string[] = [];
  for (const kind of KINDS) {
    const address = llm[kind];
    const label = `${KIND_LABEL[kind]}:`.padEnd(12);
    if (!address) {
      lines.push(`${label}(not set)`);
      continue;
    }
    const state = errors[kind] ? `  ✗ ${errors[kind]}` : found[kind] ? `  ✓ ${found[kind]!.length} models` : "";
    lines.push(`${label}${address}${state}`);
    for (const m of found[kind] ?? []) {
      const saved = savedContext(llm, kind, m.id);
      const c = m.servedCtx ? `${m.servedCtx} ctx (server)` : saved ? `${saved} ctx` : "context asked on first use";
      lines.push(`    ${m.id} — ${c}`);
    }
  }
  return lines.join("\n");
}

// ── /model picker hooks ────────────────────────────────────────────────────
// pi's built-in /model picker (patched by patch-pi-model-selector.sh) calls these two
// globals: the server each model comes from, and the "Scan models on the configured
// LLM endpoint" row. Without the patch they are simply never called.

const localModelKeys = () => {
  const providers = readJson(MODELS_JSON)?.providers ?? {};
  return new Set(KINDS.flatMap((k) => (providers[PROVIDER[k]]?.models ?? []).map((m: any) => `${PROVIDER[k]}/${m.id}`)));
};

// Rediscovers the configured servers; returns what the list gained / lost.
async function scanConfigured(pi: ExtensionAPI): Promise<string> {
  const llm = loadLlmConfig();
  if (!KINDS.some((k) => llm[k])) return "No LLM endpoint configured — run /llm setup first";
  const before = localModelKeys();
  const r = await refresh(pi, true);
  const after = localModelKeys();
  const added = [...after].filter((k) => !before.has(k));
  const removed = [...before].filter((k) => !after.has(k));
  const lines: string[] = [];
  for (const k of KINDS) {
    if (!r.llm[k]) continue;
    lines.push(r.errors[k] ? `${r.llm[k]}: ✗ ${r.errors[k]} — list unchanged` : `${r.llm[k]}: ✓ ${r.found[k]!.length} models`);
  }
  for (const key of added) {
    const [provider, ...rest] = key.split("/");
    const id = rest.join("/");
    const saved = savedContext(r.llm, kindOfProvider(provider)!, id);
    lines.push(`+ ${key} — ${saved ? `${fmtK(saved)} ctx (from /llm)` : "context asked on first use"}`);
  }
  for (const key of removed) lines.push(`− ${key} (no longer on the server)`);
  if (!added.length && !removed.length) lines.push("no new models");
  return lines.join("\n");
}

// "  127.0.0.1:1234 · 131k · used 2026-12-14 (was on 192.168.1.57:1234)"
function modelSource(m: any): string {
  if (!m?.provider || !m?.id) return "";
  const url = serverOf(m.baseUrl);
  let host = url;
  try {
    host = new URL(url).host;
  } catch {}
  const src = (sourcesCache ??= readJson(PIFORGE_CONFIG)?.llm?.sources ?? {})[`${m.provider}/${m.id}`];
  const parts = [host];
  if (m.contextWindow) parts.push(`${fmtK(m.contextWindow)} ctx`);
  if (src?.used) parts.push(`used ${src.used}`);
  else if (src?.seen) parts.push(`seen ${src.seen}`);
  let out = "  " + parts.filter(Boolean).join(" · ");
  if (src?.url && url && src.url !== url) out += ` (was on ${hostKey(src.url)})`;
  return out;
}

export default function (pi: ExtensionAPI) {
  // HOOKS FOR PI'S PATCHED /model PICKER (patch-pi-model-selector.mjs)
  (globalThis as any).__piforgeScanModels = () => scanConfigured(pi);
  (globalThis as any).__piforgeModelSource = modelSource;
  (globalThis as any).__piforgeModelLoaded = loadedBadge;
  (globalThis as any).__piforgeLoadedSummary = loadedSummary;
  // THE PICKER CALLS THIS WHEN IT OPENS; onChange REDRAWS IT ONCE THE SERVERS ANSWERED
  (globalThis as any).__piforgeLoadedRefresh = (onChange: () => void) =>
    refreshLoaded().then(onChange, () => {});
  // HOOKS FOR /unsloth (unsloth-console.ts): CONNECT TO A STUDIO, ASK WHAT PI MAY DO THERE, REDISCOVER ITS MODELS
  (globalThis as any).__piforgeUnslothConnect = (ctx: any, address: string, need?: UnslothNeed) => connectUnsloth(pi, ctx, address, need);
  (globalThis as any).__piforgeUnslothAccess = (ctx: any, address: string, need: UnslothNeed) => ensureUnslothAccess(ctx, address, need);
  (globalThis as any).__piforgeLlmRefresh = () => refresh(pi, true);

  pi.on("session_start", async (_event, ctx: any) => {
    if (isDisabled()) return;
    // Nothing configured anywhere yet: run the wizard instead of guessing.
    const providers = readJson(MODELS_JSON)?.providers ?? {};
    if (ctx.hasUI && !hasLlmSection() && !providers.lmstudio) {
      ctx.ui.notify("llm-setup: no local model server configured yet — let's find one", "info");
      if (!(await runSetup(pi, ctx))) return;
    }
    // Background pi runs only register the providers: no file writes, no questions.
    const r = await refresh(pi, ctx.hasUI);
    if (ctx.hasUI) {
      const down = (Object.keys(r.errors) as Kind[]).map((k) => `${KIND_LABEL[k]} at ${r.llm[k]} ${r.errors[k]}`);
      if (down.length) ctx.ui.notify(`llm-setup: ${down.join("; ")} — using the last known models (/llm setup to point elsewhere)`, "warning");
      else if (r.changed) ctx.ui.notify(`llm-setup: models.json updated from the servers (/llm status)`, "info");
    }
    await onModelUsed(pi, ctx, ctx.model);
  });

  pi.on("model_select", async (event: any, ctx: any) => {
    if (isDisabled()) return;
    await onModelUsed(pi, ctx, event.model);
  });

  const setAddress = async (ctx: any, kind: Kind, input: string) => {
    let address: string;
    try {
      address = normalizeAddress(input, DEFAULT_PORT[kind]);
    } catch {
      ctx.ui.notify(`llm-setup: "${input}" is not an address`, "error");
      return;
    }
    loadLlmConfig();
    updateLlmConfig((llm) => {
      llm[kind] = address;
    });
    const r = await refresh(pi, true);
    ctx.ui.notify(`llm-setup: ${KIND_LABEL[kind]} → ${address}\n${statusText(r)}`, r.errors[kind] ? "warning" : "info");
  };

  const setContext = async (ctx: any, modelId: string, ctxLen: number, kind: Kind = "lmstudio") => {
    const llm = saveContext(kind, modelId, ctxLen);
    applyProviders(pi, llm, {}, true);
    if (ctx.model?.provider === PROVIDER[kind] && ctx.model.id === modelId) ctx.model.contextWindow = ctxLen;
    ctx.ui.notify(`llm-setup: ${modelId} → ${ctxLen} ctx on ${hostKey(llm[kind]!)} (next load; /lmstudio to reload now)`, "info");
  };

  const usage = "usage: /llm [setup | reset | scan | status | refresh | lmstudio <address> | openai <address> | unsloth <address> | ctx <model> <tokens>]";

  pi.registerCommand("llm", {
    description: "Local LLM setup: find servers (this PC / LAN scan / address), model discovery, per-model context",
    handler: async (args, ctx: any) => {
      if (isDisabled()) {
        ctx.ui.notify("llm-setup is disabled (/piforge enable llm-setup)", "info");
        return;
      }
      const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = parts[0];
      try {
        if (sub === "setup") {
          if (!(await runSetup(pi, ctx))) ctx.ui.notify("llm-setup: setup cancelled — nothing changed", "info");
          return;
        }
        if (sub === "reset") return await runReset(pi, ctx);
        if (sub === "scan") {
          ctx.ui.setStatus("llm-setup", "scanning…");
          const found = await scan(lanHosts()).finally(() => ctx.ui.setStatus("llm-setup", undefined));
          return ctx.ui.notify(found.length ? found.map(serverRow).join("\n") : "llm-setup: no model server found on this PC or the LAN", "info");
        }
        if (sub === "lmstudio" || sub === "openai" || sub === "unsloth") {
          if (!parts[1]) return ctx.ui.notify(`usage: /llm ${sub} <address>  (e.g. 192.168.1.50)`, "info");
          if (sub === "unsloth") return void (await connectUnsloth(pi, ctx, parts[1]));
          return await setAddress(ctx, sub, parts[1]);
        }
        if (sub === "refresh" || sub === "status") {
          const r = await refresh(pi, true);
          return ctx.ui.notify(statusText(r), Object.keys(r.errors).length ? "warning" : "info");
        }
        if (sub === "ctx") {
          const n = parts[2] ? parseInt(parts[2], 10) : NaN;
          if (!parts[1] || !n || n <= 0) return ctx.ui.notify("usage: /llm ctx <model-id> <tokens>", "info");
          const llm = loadLlmConfig();
          const kind: Kind = llm.lmstudio ? "lmstudio" : llm.openai ? "openai" : "lmstudio";
          if (!llm[kind]) return ctx.ui.notify("llm-setup: no server configured — /llm setup", "warning");
          return await setContext(ctx, parts[1], n, kind);
        }
        if (sub) return ctx.ui.notify(usage, "info");

        // menu
        const r = await refresh(pi, true);
        const action = await ctx.ui.select(statusText(r), [
          "Setup: find the servers (this PC / scan LAN / address)",
          "Reset and run the setup again…",
          "Change a model's context…",
          "Cancel",
        ]);
        if (!action || action === "Cancel") return;
        if (action.startsWith("Setup")) {
          if (!(await runSetup(pi, ctx))) ctx.ui.notify("llm-setup: setup cancelled — nothing changed", "info");
          return;
        }
        if (action.startsWith("Reset")) return await runReset(pi, ctx);

        const entries = (["lmstudio", "openai"] as Kind[]).flatMap((k) =>
          // UNSLOTH IS LEFT OUT: STUDIO PICKS THE CONTEXT ITSELF
          (r.found[k] ?? []).filter((m) => !m.servedCtx).map((m) => ({ kind: k, id: m.id })),
        );
        if (entries.length === 0) return ctx.ui.notify("llm-setup: no models with a choosable context on the configured servers", "warning");
        const rows = entries.map((e) => `${e.id} — ${savedContext(r.llm, e.kind, e.id) ?? "not set"}`);
        const pick = await ctx.ui.select("Model", rows);
        if (!pick) return;
        const e = entries[rows.indexOf(pick)];
        const n = await askContext(ctx, PROVIDER[e.kind], e.id);
        if (n) await setContext(ctx, e.id, n, e.kind);
      } catch (e: any) {
        ctx.ui.setStatus("llm-setup", undefined);
        ctx.ui.notify(`llm-setup: ${e?.message ?? e}`, "error");
      }
    },
  });
}
