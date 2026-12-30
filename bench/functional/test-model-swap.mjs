// FUNCTIONAL test: one model in VRAM across LM Studio and Unsloth Studio. Drives the REAL
// lmstudio-console + unsloth-console code against two FAKE servers on random ports, with
// the home folder pointed at a throwaway one: no real server or ~/.pi file is touched.
//
//   node --experimental-strip-types bench/functional/test-model-swap.mjs

import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import * as os from "os";
import { fileURLToPath, pathToFileURL } from "url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "piforge-fn-swap-")));
fs.mkdirSync(path.join(TMP, ".pi", "agent"), { recursive: true });
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
delete process.env.UNSLOTH_API_KEY;

// ---- fake servers: shared log of what was loaded / unloaded, in order ----
let log = [];
const lm = { loaded: new Set(), loadMs: 0 };
const un = { loaded: new Set(), loadMs: 0, unloadLies: false };
const LM_IDS = ["lm-a", "lm-b"];
const UN_ROWS = [{ id: "org/un-a", quant: "Q4" }, { id: "org/un-b", quant: "Q4" }, { id: "org/un-b:Q4", quant: "Q4" }, { id: "org/tts", quant: "Q8", task: "text-to-speech" }];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serve(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      const out = await handler(`${req.method} ${req.url}`, body ? JSON.parse(body) : {});
      res.writeHead(out ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out ?? { error: "not found" }));
    });
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}
const lmServer = await serve(async (route, b) => {
  if (route === "GET /api/v1/models")
    return { models: LM_IDS.map((key) => ({ key, type: "llm", max_context_length: 100000, loaded_instances: lm.loaded.has(key) ? [{ id: key, config: { context_length: 4096 } }] : [] })) };
  if (route === "POST /api/v1/models/load") {
    log.push(`load ${b.model}`);
    await sleep(lm.loadMs);
    lm.loaded.add(b.model);
    return { instance_id: b.model, load_time_seconds: 0, status: "loaded" };
  }
  if (route === "POST /api/v1/models/unload") {
    log.push(`unload ${b.instance_id}`);
    lm.loaded.delete(b.instance_id);
    return { instance_id: b.instance_id };
  }
});
const unServer = await serve(async (route, b) => {
  if (route === "GET /v1/models") return { data: UN_ROWS.map((r) => ({ ...r, loaded: un.loaded.has(r.id) })) };
  if (route === "POST /models/load") {
    log.push(`load ${b.model}`);
    await sleep(un.loadMs);
    un.loaded.add(b.model.replace(/:Q4$/, "")); // like Studio: only the repo row is flagged
    return { success: true };
  }
  if (route === "POST /models/unload") {
    log.push(`unload ${b.model}`);
    if (!un.unloadLies) un.loaded.delete(b.model);
    return { success: true };
  }
});
const LM_URL = `http://127.0.0.1:${lmServer.address().port}`;
const UN_URL = `http://127.0.0.1:${unServer.address().port}`;
process.env.LMSTUDIO_URL = LM_URL;
process.env.UNSLOTH_URL = UN_URL;

// ---- load the real extensions ----
const handlers = { model_select: [], session_start: [] };
const pi = {
  on: (name, h) => handlers[name]?.push(h),
  registerCommand: () => {},
  setModel: async () => true,
};
for (const name of ["lmstudio-console", "unsloth-console"]) {
  const out = path.join(TMP, `${name}.ts`);
  fs.writeFileSync(out, fs.readFileSync(path.join(REPO_ROOT, "extensions", `${name}.ts`), "utf-8").replace(/^import type .*$/m, "// (type-only import stripped)"));
  (await import(pathToFileURL(out).href)).default(pi);
}

let notes = [];
const ctx = { hasUI: true, ui: { notify: (m, l) => notes.push(`${l}: ${m}`), setStatus: () => {} } };
const LM = (id) => ({ provider: "lmstudio", id, contextWindow: 8192 });
const UN = (id) => ({ provider: "unsloth", id, contextWindow: 8192 });
const emit = async (event, payload, c = ctx) => { for (const h of handlers[event]) await h(payload, c); };
const pick = (model) => emit("model_select", { model });
const settle = async () => { await sleep(1000); await globalThis.__piforgeSwap.queue; await sleep(20); };

const results = [];
function check(label, expected, extraOk = true) {
  const got = log.join(", ");
  results.push([label, got === expected && extraOk, got === expected ? "" : `got: ${got || "nothing"}`]);
}
function reset(lmLoaded = [], unLoaded = []) {
  log = [];
  notes = [];
  lm.loaded = new Set(lmLoaded);
  un.loaded = new Set(unLoaded);
}

reset([], ["org/un-a"]);
await pick(LM("lm-a")); await settle();
check("Unsloth → LM Studio: unload first, then load", "unload org/un-a, load lm-a");

reset(["lm-a"], []);
await pick(UN("org/un-a")); await settle();
check("LM Studio → Unsloth: unload first, then load", "unload lm-a, load org/un-a");

reset(["lm-a"], []);
await pick(LM("lm-b")); await settle();
check("LM Studio → LM Studio still swaps", "unload lm-a, load lm-b");

reset([], ["org/un-a"]);
await pick(UN("org/un-b")); await settle();
check("Unsloth → Unsloth: old one unloaded first", "unload org/un-a, load org/un-b");

reset(["lm-a"], ["org/un-a"]);
await pick(LM("lm-a")); await settle();
check("target already loaded: only the other server is emptied", "unload org/un-a");

reset([], ["org/un-b"]);
await pick(UN("org/un-b:Q4")); await settle();
check("repo:quant row of the loaded model is not reloaded", "");

reset([], ["org/tts"]);
await pick(LM("lm-a")); await settle();
check("speech model in Studio does not block the swap", "load lm-a");

reset([], []);
await pick(LM("lm-a")); await pick(UN("org/un-a")); await pick(LM("lm-b")); await settle();
check("fast cycling across servers loads only the last pick", "load lm-b");

reset([], []);
lm.loadMs = 1500;
await pick(LM("lm-a")); await sleep(1000); await pick(UN("org/un-a")); await settle();
lm.loadMs = 0;
check("switch during a load: it finishes, is unloaded, then the new one loads", "load lm-a, unload lm-a, load org/un-a");

reset([], ["org/un-a"]);
un.unloadLies = true;
await pick(LM("lm-a")); await settle();
un.unloadLies = false;
check("unload did not work: nothing is loaded on top, user told", "unload org/un-a", notes.some((n) => n.startsWith("error") && n.includes("still loaded")));

reset(["lm-a"], []);
await pick(UN("org/missing")); await settle();
check("model not on the server: the other one is left loaded, user told", "", notes.some((n) => n.startsWith("warning") && n.includes("org/missing")));

reset(["lm-a"], []);
await emit("session_start", {}, { ...ctx, model: UN("org/un-a") }); await settle();
check("session starting on an Unsloth model swaps too", "unload lm-a, load org/un-a");

reset(["lm-a"], []);
await emit("session_start", {}, { ...ctx, hasUI: false, model: UN("org/un-a") }); await settle();
check("background run does not empty the other server", "");

reset([], ["org/un-a"]);
process.env.UNSLOTH_URL = "http://10.255.255.1:8888";
await pick(LM("lm-a")); await settle();
process.env.UNSLOTH_URL = UN_URL;
check("Studio on another machine is left alone", "load lm-a");

reset([], []);
await new Promise((r) => { unServer.close(r); unServer.closeAllConnections(); });
await pick(LM("lm-a")); await settle();
check("other server not running: just loads", "load lm-a");

lmServer.close();
lmServer.closeAllConnections();
let failed = 0;
for (const [label, ok, extra] of results) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${extra ? `  (${extra})` : ""}`);
  if (!ok) failed++;
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `model-swap: ${failed} FAILED` : "model-swap: ALL PASS");
process.exit(failed ? 1 : 0);
