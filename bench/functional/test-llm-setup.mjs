// FUNCTIONAL test: drives the REAL llm-setup code against a fake ExtensionAPI,
// with the home folder pointed at a throwaway copy (the real ~/.pi files are
// never touched). Discovery talks to the LM Studio at the address in the copied
// models.json when it is up; the parts that need it are skipped otherwise.
//
//   bash bench/run-functional.sh

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { fileURLToPath, pathToFileURL } from "url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REAL_HOME = os.homedir();
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "piforge-fn-llm-")));
fs.mkdirSync(path.join(TMP, ".pi", "agent"), { recursive: true });

// Throwaway home: os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
const PIFORGE = path.join(TMP, ".pi", "piforge.json");
const MODELS = path.join(TMP, ".pi", "agent", "models.json");

const realModels = path.join(REAL_HOME, ".pi", "agent", "models.json");
const seedModels = fs.existsSync(realModels)
  ? JSON.parse(fs.readFileSync(realModels, "utf-8"))
  : {
      providers: {
        lmstudio: { baseUrl: "http://localhost:1234/v1", api: "openai-completions", apiKey: "lm-studio", models: [{ id: "old-model", name: "Old", reasoning: false, input: ["text"], contextWindow: 90000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] },
        localai: { baseUrl: "http://127.0.0.1:1240/v1", api: "openai-completions", apiKey: "local", models: [{ id: "qwen4-35b-a3b" }] },
      },
    };
// The first-use question is tested on qwen/qwen4-35b-a3b: it must not be already known.
seedModels.providers.lmstudio.models = seedModels.providers.lmstudio.models.filter((m) => m.id !== "qwen/qwen4-35b-a3b");
fs.writeFileSync(MODELS, JSON.stringify(seedModels, null, 2));
// lmstudio-console disabled: the reload check must not touch a real server here.
fs.writeFileSync(PIFORGE, JSON.stringify({ disabled: ["queue", "lmstudio-console"], limits: { x: { y: 1 } } }, null, 2));

const SRC = path.join(REPO_ROOT, "extensions", "llm-setup.ts");
const stripped = path.join(TMP, "llm-setup.ts");
fs.writeFileSync(stripped, fs.readFileSync(SRC, "utf-8").replace(/^import type .*$/m, "// (type-only import stripped)"));
const mod = await import(pathToFileURL(stripped).href);

const handlers = {};
let command;
const registered = {};
mod.default({
  on: (ev, h) => { handlers[ev] = h; },
  registerCommand: (name, c) => { if (name === "llm") command = c; },
  registerProvider: (name, cfg) => { registered[name] = cfg; },
});

const notes = [];
let selectAnswers = [];
let selectCalls = 0;
const ui = {
  notify: (m, level) => notes.push(`${level}: ${m}`),
  select: async (_title, rows) => { selectCalls++; const a = selectAnswers.shift(); return typeof a === "function" ? a(rows) : a; },
  input: async () => undefined,
  setStatus: () => {},
};
const read = (f) => JSON.parse(fs.readFileSync(f, "utf-8"));

const results = [];
const check = (label, ok) => results.push([label, ok]);

// ---- address normalization ----
const n = mod.normalizeAddress;
check("bare IP gets http:// and port 1234", n("192.168.1.50", "1234") === "http://192.168.1.50:1234");
check("localhost becomes 127.0.0.1 (IPv6 trap)", n("http://localhost:1234/v1", "1234") === "http://127.0.0.1:1234");
check("explicit port kept, trailing /v1/ dropped", n("10.0.0.2:9999/v1/", "1234") === "http://10.0.0.2:9999");

// ---- first session: migration + discovery + first-use question ----
const lmUp = await fetch("http://127.0.0.1:1234/api/v1/models", { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
const model = { provider: "lmstudio", id: "qwen/qwen4-35b-a3b", contextWindow: 32768 };
selectAnswers = [(rows) => rows.find((r) => r.startsWith("128k"))];
await handlers.session_start({}, { hasUI: true, ui, model });

const cfg = read(PIFORGE);
check("piforge.json keeps its other keys", cfg.disabled?.includes("queue") && cfg.limits?.x?.y === 1);
check("llm.lmstudio migrated from models.json (normalized)", cfg.llm?.lmstudio === n(seedModels.providers.lmstudio.baseUrl, "1234"));
check("local-ai is not migrated (dropped)", cfg.llm?.localai === undefined);
const host = new URL(cfg.llm.lmstudio).host;
const firstOld = seedModels.providers.lmstudio.models.find((m) => m.id !== model.id);
check("existing contexts migrated (not asked again)", cfg.llm.contexts[host][firstOld.id] === firstOld.contextWindow);

if (lmUp && cfg.llm.lmstudio === "http://127.0.0.1:1234") {
  const prov = read(MODELS).providers.lmstudio;
  const q4 = prov.models.find((m) => m.id === model.id);
  check("first use asked once and saved 131072", selectCalls === 1 && cfg.llm.contexts[host][model.id] === 131072);
  check("model object mutated for later handlers", model.contextWindow === 131072);
  check("models.json lists discovered model with saved ctx", q4?.contextWindow === 131072);
  check("vision detected from server", q4?.input?.includes("image"));
  check("no embedding models", !prov.models.some((m) => /embed/i.test(m.id)));
  check("provider settings kept (apiKey, compat)", prov.apiKey === seedModels.providers.lmstudio.apiKey);
  check("registered live (no /reload)", registered.lmstudio?.models?.some((m) => m.id === model.id));
  check("backup written", fs.existsSync(MODELS + ".bak-llm-setup"));

  // ---- second selection of the same model: no question ----
  await handlers.model_select({ model: { ...model, contextWindow: 131072 } }, { hasUI: true, ui });
  check("saved model is not asked again", selectCalls === 1);

  // ---- cancelled question: nothing saved, asked again next time ----
  const other = prov.models.find((m) => !cfg.llm.contexts[host][m.id]);
  if (other) {
    selectAnswers = [undefined];
    await handlers.model_select({ model: { provider: "lmstudio", id: other.id, contextWindow: 32768 } }, { hasUI: true, ui });
    check("cancel saves nothing", read(PIFORGE).llm.contexts[host][other.id] === undefined);
  }
} else {
  console.log("  (LM Studio not up on 127.0.0.1:1234 — discovery checks skipped)");
}

// ---- background run: no files written, no question ----
const before = fs.readFileSync(MODELS, "utf-8");
selectCalls = 0;
await handlers.session_start({}, { hasUI: false, ui, model: { provider: "lmstudio", id: "never-seen", contextWindow: 32768 } });
check("background run writes nothing and asks nothing", fs.readFileSync(MODELS, "utf-8") === before && selectCalls === 0);

// ---- address change to an unreachable machine: saved, models kept ----
const modelsBefore = read(MODELS).providers.lmstudio.models.map((m) => m.id).join(",");
await command.handler("lmstudio 10.255.255.1", { hasUI: true, ui, model: undefined });
const after = read(MODELS).providers.lmstudio;
check("new address saved in piforge.json", read(PIFORGE).llm.lmstudio === "http://10.255.255.1:1234");
check("models.json baseUrl follows (lmstudio-console reads it)", after.baseUrl === "http://10.255.255.1:1234/v1");
check("unreachable server keeps the last known models", after.models.map((m) => m.id).join(",") === modelsBefore);
check("user told it is unreachable", notes.some((m) => m.startsWith("warning") && m.includes("10.255.255.1")));

// ---- /llm ctx ----
await command.handler("ctx some/model 50000", { hasUI: true, ui, model: undefined });
check("/llm ctx saves per machine", read(PIFORGE).llm.contexts["10.255.255.1:1234"]["some/model"] === 50000);

// ---- leftover "localai" key from the dropped local-ai support is cleaned out ----
{
  const c = read(PIFORGE);
  c.llm.localai = "http://127.0.0.1:1240";
  fs.writeFileSync(PIFORGE, JSON.stringify(c, null, 2));
  await command.handler("status", { hasUI: true, ui, model: undefined });
  check("old llm.localai key removed", read(PIFORGE).llm.localai === undefined);
}

// ---- scan of this PC: finds whatever runs on the known ports ----
const local = await mod.scan(["127.0.0.1"]);
console.log(`  (this PC: ${local.map((s) => `${s.kind}@${new URL(s.address).host}`).join(", ") || "nothing running"})`);
if (lmUp) check("scan identifies LM Studio on :1234", local.some((s) => s.kind === "lmstudio" && s.address === "http://127.0.0.1:1234"));
check("scan of a dead host finds nothing", (await mod.scan(["10.255.255.1"], [1234])).length === 0);

// ---- reset: forget contexts, then cancel the wizard → addresses untouched ----
const addrBefore = read(PIFORGE).llm.lmstudio;
selectAnswers = [(rows) => rows.find((r) => r.startsWith("Forget")), undefined];
await command.handler("reset", { hasUI: true, ui, model: undefined });
check("reset can forget the contexts", Object.keys(read(PIFORGE).llm.contexts).length === 0);
check("cancelled wizard keeps the addresses", read(PIFORGE).llm.lmstudio === addrBefore);

// ---- setup wizard: This PC → pick LM Studio → Done ----
if (lmUp) {
  selectAnswers = [
    (rows) => rows.find((r) => r.startsWith("This PC")),
    (rows) => rows.find((r) => r.startsWith("LM Studio")),
    "Done",
  ];
  await command.handler("setup", { hasUI: true, ui, model: undefined });
  const llm = read(PIFORGE).llm;
  check("wizard saves the picked LM Studio", llm.lmstudio === "http://127.0.0.1:1234");
  check("wizard drops kinds not picked", llm.localai === undefined && llm.openai === undefined);
  check("wizard rediscovers into models.json", read(MODELS).providers.lmstudio.baseUrl === "http://127.0.0.1:1234/v1" && read(MODELS).providers.lmstudio.models.length > 0);
}

let failed = 0;
for (const [label, ok] of results) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failed++;
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `llm-setup: ${failed} FAILED` : "llm-setup: ALL PASS");
process.exit(failed ? 1 : 0);
