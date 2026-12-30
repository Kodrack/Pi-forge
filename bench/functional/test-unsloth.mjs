// FUNCTIONAL test: llm-setup + unsloth-console against the Unsloth Studio running on
// this PC, with the home folder pointed at a throwaway copy (the real ~/.pi files are
// never touched). Read-only on Studio: nothing is loaded or unloaded.
//
//   node bench/functional/test-unsloth.mjs

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { fileURLToPath, pathToFileURL } from "url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "piforge-fn-unsloth-")));
fs.mkdirSync(path.join(TMP, ".pi", "agent"), { recursive: true });
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
const PIFORGE = path.join(TMP, ".pi", "piforge.json");
const MODELS = path.join(TMP, ".pi", "agent", "models.json");
fs.writeFileSync(PIFORGE, JSON.stringify({ llm: {} }, null, 2));
fs.writeFileSync(MODELS, JSON.stringify({ providers: {} }, null, 2));

async function load(name) {
  const out = path.join(TMP, `${name}.ts`);
  fs.writeFileSync(out, fs.readFileSync(path.join(REPO_ROOT, "extensions", `${name}.ts`), "utf-8").replace(/^import type .*$/m, "// (type-only import stripped)"));
  return import(pathToFileURL(out).href);
}
const llmSetup = await load("llm-setup");
const unslothConsole = await load("unsloth-console");

const registered = {};
const commands = {};
let selected;
const pi = {
  on: () => {},
  registerCommand: (name, c) => { commands[name] = c; },
  registerProvider: (name, cfg) => { registered[name] = cfg; },
  setModel: async (m) => { selected = m; return true; },
};
llmSetup.default(pi);
unslothConsole.default(pi);

const notes = [];
const ctx = {
  hasUI: true,
  ui: { notify: (m, l) => notes.push(`${l}: ${m}`), select: async () => undefined, input: async () => undefined, setStatus: () => {} },
  modelRegistry: {
    find: (provider, id) => {
      const m = registered[provider]?.models?.find((x) => x.id === id);
      return m ? { ...m, provider } : undefined;
    },
  },
};

const results = [];
const check = (label, ok, extra = "") => results.push([label, ok, extra]);

const up = await fetch("http://127.0.0.1:8888/api/liveness", { signal: AbortSignal.timeout(2000) }).then((r) => r.json()).catch(() => undefined);
if (!up) {
  console.log("SKIP: no Unsloth Studio on 127.0.0.1:8888");
  process.exit(0);
}

// ---- scan finds Studio as "unsloth", not as a generic OpenAI server ----
const found = await llmSetup.scan(["127.0.0.1"]);
const studio = found.find((s) => s.address === "http://127.0.0.1:8888");
check("scan identifies 127.0.0.1:8888 as Unsloth", studio?.kind === "unsloth", studio?.detail);

// ---- /unsloth status: finds Studio, writes the provider ----
await commands.unsloth.handler("status", ctx);
const cfg = JSON.parse(fs.readFileSync(PIFORGE, "utf-8"));
const models = JSON.parse(fs.readFileSync(MODELS, "utf-8"));
const prov = models.providers.unsloth;
check("llm.unsloth saved", cfg.llm.unsloth === "http://127.0.0.1:8888", cfg.llm.unsloth);
check("models.json has provider unsloth @ /v1", prov?.baseUrl === "http://127.0.0.1:8888/v1", prov?.baseUrl);
check("no local-path ids in the provider", prov?.models?.every((m) => !/^[a-z]:[\\/]/i.test(m.id)));
const loaded = prov?.models?.find((m) => m.contextWindow > 32768);
if (!loaded) {
  console.log("SKIP: no model loaded in Unsloth Studio (load one, then run again)");
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
}
check("loaded model carries Studio's context", !!loaded, loaded && `${loaded.id} @ ${loaded.contextWindow}`);
check("loaded context remembered in llm.contexts", !!cfg.llm.contexts?.["127.0.0.1:8888"]?.[loaded?.id]);
check("status lists models", notes.some((n) => n.includes("Unsloth Studio @") && n.includes("●")));

// ---- /unsloth use: the loaded model, no load needed ----
await commands.unsloth.handler("use", ctx);
check("pi switched to the loaded unsloth model", selected?.provider === "unsloth" && selected?.id === loaded?.id, selected?.id);

// ---- /model picker hooks: loaded marks ----
const badge = globalThis.__piforgeModelLoaded?.({ provider: "unsloth", id: loaded?.id });
check("picker marks the loaded model", /● loaded @ \d+k/.test(badge ?? ""), badge);
const other = prov.models.find((m) => m.id !== loaded?.id);
check("picker leaves unloaded models unmarked", globalThis.__piforgeModelLoaded?.({ provider: "unsloth", id: other?.id }) === "");
let redrawn = false;
await globalThis.__piforgeLoadedRefresh?.(() => { redrawn = true; });
const summary = globalThis.__piforgeLoadedSummary?.() ?? [];
check("picker refresh redraws and summarises", redrawn && summary.some((l) => l.includes("Unsloth 127.0.0.1:8888 has loaded:") && l.includes(loaded?.id)), summary.join(" | "));

// ---- a real chat through the provider settings ----
const res = await fetch(`${prov.baseUrl}/chat/completions`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${prov.apiKey}` },
  body: JSON.stringify({ model: loaded.id, messages: [{ role: "user", content: "say hi" }], max_tokens: 8 }),
});
check("chat completion works with the provider's key", res.ok, `HTTP ${res.status}`);

for (const [label, ok, extra] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  (${extra})` : ""}`);
console.log(notes.map((n) => "  note: " + n.split("\n")[0]).join("\n"));
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
