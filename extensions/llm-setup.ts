// llm-setup.ts
// One place to say WHERE Pi's local models live; the models themselves are discovered.
//
// Config: the "llm" section of ~/.pi/piforge.json (created on first run from the
// current ~/.pi/agent/models.json, so nothing changes until you change it):
//
//   "llm": {
//     "lmstudio": "http://127.0.0.1:1234",        LM Studio server (this PC or another machine)
//     "localai":  "http://127.0.0.1:1240",        local-ai-server manager (optional)
//     "openai":   "http://192.168.1.60:8000",     any other OpenAI-compatible server (optional:
//                                                 llama-server, vLLM, Ollama…) → provider "lan-openai"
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
// /lmstudio, /localai and /model are unchanged: they keep reading models.json.
//
// Commands:
//   /llm                       — menu: setup, reset, addresses, contexts
//   /llm setup                 — wizard: this PC / scan the LAN / type an address → pick servers
//   /llm reset                 — run the wizard again, optionally forgetting the saved contexts
//   /llm scan                  — list the model servers found on this PC and the LAN
//   /llm status                — addresses, reachability, models and their contexts
//   /llm lmstudio <address>    — point at another LM Studio (e.g. 192.168.1.50 -> :1234)
//   /llm localai <address>     — point at another local-ai-server (default port 1240)
//   /llm openai <address>      — point at an OpenAI-compatible server (default port 8080)
//   /llm refresh               — rediscover the models now
//   /llm ctx <model> <tokens>  — change the saved context of a model on the current machine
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
const API_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 600_000;
const VERIFY_POLL_MS = 3_000;

// What a model gets until its context is chosen (and what background runs use).
const FALLBACK_CTX = 32_768;
const DEFAULT_MAX_TOKENS = 16_384;
const CTX_CHOICES = [32_768, 65_536, 131_072, 262_144];

// Scan: TCP connect first (cheap), HTTP identify only the open ports.
const SCAN_PORTS = [1234, 1240, 8080, 8000, 11434]; // LM Studio, local-ai, llama-server, vLLM, Ollama
const SCAN_CONNECT_MS = 400;
const SCAN_PARALLEL = 200;
const SCAN_MAX_SUBNETS = 4;
const SKIP_INTERFACES = /mullvad|wireguard|tailscale|zerotier|vethernet|virtualbox|vmware|hyper-v|wsl|loopback|bluetooth|docker/i;

type Kind = "lmstudio" | "localai" | "openai";
const PROVIDER: Record<Kind, string> = { lmstudio: "lmstudio", localai: "localai", openai: "lan-openai" };
const DEFAULT_PORT: Record<Kind, string> = { lmstudio: "1234", localai: "1240", openai: "8080" };
const KIND_LABEL: Record<Kind, string> = { lmstudio: "LM Studio", localai: "local-ai", openai: "OpenAI API" };

interface LlmConfig {
  lmstudio?: string;
  localai?: string;
  openai?: string;
  contexts?: Record<string, Record<string, number>>;
}

interface ServerModel {
  id: string;
  name: string;
  vision: boolean;
  reasoning: boolean;
  maxCtx?: number; // LM Studio: the most it can load
  servedCtx?: number; // generic server: the context it is actually running with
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

// Atomic write; returns false when the content is already identical (no write).
function writeJson(file: string, data: unknown, backup?: string): boolean {
  const text = JSON.stringify(data, null, 2) + "\n";
  let old: string | undefined;
  try {
    old = fs.readFileSync(file, "utf-8");
  } catch {}
  if (old !== undefined && old.replace(/\r\n/g, "\n") === text) return false;
  if (backup && old !== undefined) fs.writeFileSync(backup, old);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, text);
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
  const existing = readJson(PIFORGE_CONFIG)?.llm as LlmConfig | undefined;
  if (existing) return existing;

  const providers = readJson(MODELS_JSON)?.providers ?? {};
  const lmstudio = providers.lmstudio?.baseUrl ? normalizeAddress(providers.lmstudio.baseUrl, DEFAULT_PORT.lmstudio) : undefined;
  const localai = providers.localai?.baseUrl ? normalizeAddress(providers.localai.baseUrl, DEFAULT_PORT.localai) : undefined;
  const known: Record<string, number> = {};
  for (const m of providers.lmstudio?.models ?? []) {
    if (m?.id && typeof m.contextWindow === "number") known[m.id] = m.contextWindow;
  }
  return updateLlmConfig((llm) => {
    if (lmstudio) llm.lmstudio = lmstudio;
    if (localai) llm.localai = localai;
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

// ── servers ────────────────────────────────────────────────────────────────

async function getJson(url: string, timeoutMs: number, init?: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) throw new Error(json?.error?.message ?? json?.error ?? `HTTP ${res.status}`);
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
    .map((m: any) => ({
      id: m.key,
      name: `${m.display_name ?? m.key}${m.quantization?.name ? ` ${m.quantization.name}` : ""} (LM Studio)`,
      vision: !!m.capabilities?.vision,
      reasoning: !!m.capabilities?.reasoning,
      maxCtx: typeof m.max_context_length === "number" ? m.max_context_length : undefined,
    }));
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

// What answers on host:port? local-ai first: it also proxies /v1.
async function identify(address: string): Promise<FoundServer | undefined> {
  try {
    const s = await getJson(`${address}/manager/status`, 1500);
    if (typeof s?.state === "string") return { kind: "localai", address, detail: `${s.model ?? "?"} — ${s.state}` };
  } catch {}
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
    baseUrl: `${llm[kind]}/v1`,
    models,
  };
}

type Found = Partial<Record<Kind, ServerModel[]>>;

// Writes models.json (pi's own file, read by /lmstudio and /localai too) and registers the
// same providers live, so /model shows the change without a /reload. Providers of servers
// that are not configured are left as they are.
function applyProviders(pi: ExtensionAPI, llm: LlmConfig, found: Found, writeFile: boolean): boolean {
  const file = readJson(MODELS_JSON) ?? { providers: {} };
  file.providers = file.providers ?? {};
  for (const kind of ["lmstudio", "openai"] as Kind[]) {
    const name = PROVIDER[kind];
    if (!llm[kind]) continue;
    // A generic server never reached has nothing worth writing yet.
    if (!found[kind] && !file.providers[name]?.models?.length) continue;
    file.providers[name] = buildProvider(llm, kind, found[kind], file.providers[name]);
  }
  if (llm.localai && file.providers.localai) {
    file.providers.localai = { ...file.providers.localai, baseUrl: `${llm.localai}/v1` };
  }
  const changed = writeFile ? writeJson(MODELS_JSON, file, MODELS_BACKUP) : false;

  for (const kind of ["lmstudio", "openai"] as Kind[]) {
    const p = file.providers[PROVIDER[kind]];
    if (llm[kind] && p?.models?.length) pi.registerProvider(PROVIDER[kind], p);
  }
  if (llm.localai && file.providers.localai?.models?.length) {
    pi.registerProvider("localai", { baseUrl: file.providers.localai.baseUrl });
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
      errors[kind] = e?.name === "TimeoutError" ? "not reachable" : (e?.message ?? String(e));
    }
  };
  await Promise.all([run("lmstudio", discoverLmStudio), run("openai", discoverOpenAI)]);
  const changed = applyProviders(pi, llm, found, writeFile);
  return { llm, found, errors, changed };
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
  const kind = kindOfProvider(model?.provider);
  if (!ctx.hasUI || (kind !== "lmstudio" && kind !== "openai")) return;
  const seq = ++selectSeq;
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
    ctx.ui.notify("llm-setup: no LM Studio / local-ai / OpenAI server found there", "warning");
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
  if (Object.keys(picked).length === 0) return false;

  loadLlmConfig();
  updateLlmConfig((llm) => {
    for (const k of ["lmstudio", "localai", "openai"] as Kind[]) {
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
  for (const kind of ["lmstudio", "localai", "openai"] as Kind[]) {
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

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx: any) => {
    if (isDisabled()) return;
    // Nothing configured anywhere yet: run the wizard instead of guessing.
    const providers = readJson(MODELS_JSON)?.providers ?? {};
    if (ctx.hasUI && !hasLlmSection() && !providers.lmstudio && !providers.localai) {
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
    if (kind === "localai") {
      const ok = await fetch(`${address}/manager/status`, { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) }).then((x) => x.ok).catch(() => false);
      ctx.ui.notify(`llm-setup: local-ai → ${address} ${ok ? "✓ reachable" : "✗ not reachable (saved anyway)"}`, ok ? "info" : "warning");
      return;
    }
    ctx.ui.notify(`llm-setup: ${KIND_LABEL[kind]} → ${address}\n${statusText(r)}`, r.errors[kind] ? "warning" : "info");
  };

  const setContext = async (ctx: any, modelId: string, ctxLen: number, kind: Kind = "lmstudio") => {
    const llm = saveContext(kind, modelId, ctxLen);
    applyProviders(pi, llm, {}, true);
    if (ctx.model?.provider === PROVIDER[kind] && ctx.model.id === modelId) ctx.model.contextWindow = ctxLen;
    ctx.ui.notify(`llm-setup: ${modelId} → ${ctxLen} ctx on ${hostKey(llm[kind]!)} (next load; /lmstudio to reload now)`, "info");
  };

  const usage = "usage: /llm [setup | reset | scan | status | refresh | lmstudio <address> | localai <address> | openai <address> | ctx <model> <tokens>]";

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
        if (sub === "lmstudio" || sub === "localai" || sub === "openai") {
          if (!parts[1]) return ctx.ui.notify(`usage: /llm ${sub} <address>  (e.g. 192.168.1.50)`, "info");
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
