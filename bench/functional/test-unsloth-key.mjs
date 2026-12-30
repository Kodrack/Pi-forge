// FUNCTIONAL test: how a user gets connected to Unsloth Studio, with an API key or keyless.
// Drives the REAL llm-setup + unsloth-console + lmstudio-console code against FAKE servers on
// random ports, with the home folder pointed at a throwaway one: no real server, key or
// ~/.pi file is touched.
//
//   node --experimental-strip-types bench/functional/test-unsloth-key.mjs

import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import * as os from "os";
import { fileURLToPath, pathToFileURL } from "url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "piforge-fn-unsloth-key-")));
fs.mkdirSync(path.join(TMP, ".pi", "agent"), { recursive: true });
process.env.USERPROFILE = TMP;
process.env.HOME = TMP;
for (const name of ["UNSLOTH_API_KEY", "UNSLOTH_URL", "LMSTUDIO_URL"]) delete process.env[name];
const PIFORGE = path.join(TMP, ".pi", "piforge.json");
const MODELS = path.join(TMP, ".pi", "agent", "models.json");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf-8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- fake servers ----
const GOOD = "sk-unsloth-good";
const NEWER = "sk-unsloth-newer";
const CHAT_ONLY = "sk-unsloth-chat-only";
let log = []; // what was loaded / unloaded, in order
// keyless = Studio's "Keyless API access": the list and chat are open, loading still wants a key.
// shortName = the running model is listed a second time by its bare name, as Studio does.
const STUDIO_DEFAULTS = { keys: [GOOD], needsKey: true, keyless: false, listMs: 0, shortName: false };
const studio = { ...STUDIO_DEFAULTS, loaded: new Set() };
const lm = { loaded: new Set() };
const UN_IDS = ["org/un-a", "org/un-b"];

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const [status, json] = await handler(`${req.method} ${req.url}`, body ? JSON.parse(body) : {}, req.headers.authorization);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

// Same rules as the real Studio: the key is checked before the model name.
const studioServer = await serve(async (route, body, authorization) => {
  if (route === "GET /api/liveness") return [200, { status: "alive", service: "Unsloth UI Backend" }];
  const key = authorization?.replace("Bearer ", "");
  const isKey = key?.startsWith("sk-unsloth-");
  if (route === "GET /v1/models") {
    if (isKey ? ![...studio.keys, CHAT_ONLY].includes(key) : studio.needsKey && !studio.keyless) return [401, { error: { message: "Not authenticated" } }];
    await sleep(studio.listMs);
    const second = studio.shortName ? [...studio.loaded].map((id) => ({ id: id.split("/")[1], quant: "Q4", loaded: true, context_length: 77000 })) : [];
    return [200, { data: [...second, ...UN_IDS.map((id) => ({ id, quant: "Q4", loaded: studio.loaded.has(id) }))] }];
  }
  if (key === CHAT_ONLY) return [403, { detail: "This API key is inference only" }];
  if (studio.needsKey && !studio.keys.includes(key)) return [401, { detail: "Not authenticated" }];
  if (!UN_IDS.includes(body.model)) return [404, { detail: "Model not found" }];
  log.push(`${route.endsWith("unload") ? "unload" : "load"} ${body.model}`);
  if (route.endsWith("unload")) studio.loaded.delete(body.model);
  else studio.loaded.add(body.model);
  return [200, { success: true }];
});
const lmServer = await serve(async (route, body) => {
  if (route === "GET /api/v1/models")
    return [200, { models: [{ key: "lm-a", type: "llm", max_context_length: 100000, loaded_instances: lm.loaded.has("lm-a") ? [{ id: "lm-a", config: { context_length: 4096 } }] : [] }] }];
  if (route === "POST /api/v1/models/unload") {
    log.push(`unload ${body.instance_id}`);
    lm.loaded.delete(body.instance_id);
    return [200, {}];
  }
  return [404, {}];
});
// Another machine on the LAN that also says it is Unsloth: it must never see the saved key.
const seenByStranger = [];
const strangerServer = await serve(async (route, _body, authorization) => {
  seenByStranger.push(authorization);
  return route === "GET /api/liveness" ? [200, { service: "Unsloth UI Backend" }] : [401, {}];
});
const STUDIO = urlOf(studioServer);
const LMSTUDIO = urlOf(lmServer);
process.env.LMSTUDIO_URL = LMSTUDIO;

// ---- the real extensions ----
const handlers = { model_select: [], session_start: [] };
const commands = {};
const pi = {
  on: (event, handler) => handlers[event]?.push(handler),
  registerCommand: (name, command) => { commands[name] = command; },
  registerProvider: () => {},
  setModel: async () => true,
};
let llmSetup;
for (const name of ["llm-setup", "lmstudio-console", "unsloth-console"]) {
  const out = path.join(TMP, `${name}.ts`);
  fs.writeFileSync(out, fs.readFileSync(path.join(REPO_ROOT, "extensions", `${name}.ts`), "utf-8").replace(/^import type .*$/m, "// (type-only import stripped)"));
  const module = await import(pathToFileURL(out).href);
  module.default(pi);
  if (name === "llm-setup") llmSetup = module;
}

// ---- a user who types the queued answers ----
let notes = [];
let questions = [];
let answers = [];
let choices = [];
let menus = [];
const ctx = {
  hasUI: true,
  modelRegistry: { find: () => undefined },
  ui: {
    notify: (message, level) => notes.push(`${level}: ${message}`),
    input: async (title) => { questions.push(title); return answers.shift(); },
    select: async (title, rows) => {
      menus.push(title);
      let wanted = choices.shift();
      if (typeof wanted === "function") wanted = wanted();
      return rows.find((r) => wanted && r.includes(wanted));
    },
    setStatus: () => {},
  },
};
const said = (text) => notes.some((n) => n.includes(text));
const llm = () => readJson(PIFORGE).llm;
const unsloth = (args, c = ctx) => commands.unsloth.handler(args, c);
const PASTE = "Paste a key";
const NO_KEY = "No key";
const asked = () => menus.length + questions.length;
const pickModel = async (id, c = ctx, provider = "unsloth") => {
  for (const handler of handlers.model_select) await handler({ model: { provider, id, contextWindow: 8192 } }, c);
  await sleep(1100);
  await globalThis.__piforgeSwap.queue;
  await sleep(50);
};
function start({ key, noKey = false, connected = false, typed = [], picks = [], lmLoaded = [], ...server } = {}) {
  log = [];
  notes = [];
  questions = [];
  answers = [...typed];
  choices = [...picks];
  menus = [];
  lm.loaded = new Set(lmLoaded);
  Object.assign(studio, STUDIO_DEFAULTS, { loaded: new Set() }, server);
  fs.writeFileSync(PIFORGE, JSON.stringify({ disabled: ["queue"], llm: { lmstudio: LMSTUDIO, ...(connected ? { unsloth: STUDIO } : {}), ...(key ? { unslothApiKey: key } : {}), ...(noKey ? { unslothKeyless: true } : {}) } }));
  fs.writeFileSync(MODELS, JSON.stringify({ providers: {} }));
}

const results = [];
const check = (label, ok) => results.push([label, !!ok]);

// ---- connecting ----
start({ picks: [PASTE], typed: ["sk-unsloth-wrong", CHAT_ONLY, ` ${GOOD} `], loaded: new Set(["org/un-a"]) });
await unsloth(`connect ${STUDIO}`);
check("a Studio that wants a key: pi asks what the user prefers", menus[0]?.includes("wants an API key"));
check("choosing a key shows where to create it", questions[0]?.includes("API & Deploy > Access tokens"));
check("a wrong key is explained and asked again", questions[1]?.startsWith("Unsloth refused that key."));
check('an "Inference only" key is explained and asked again', questions[2]?.includes('Create one with "Full access"'));
check("the good key and the address are saved, other settings kept", llm().unslothApiKey === GOOD && llm().unsloth === STUDIO && readJson(PIFORGE).disabled[0] === "queue");
check("pi's provider uses the key", readJson(MODELS).providers.unsloth?.apiKey === GOOD);
check("then it says connected, with the number of models", said(`connected to ${STUDIO} — 2 models`));
check("testing keys never touches the loaded model", log.length === 0 && studio.loaded.has("org/un-a"));
check("no message shows the key", !notes.some((n) => n.includes(GOOD)));
if (process.platform !== "win32") check("the files with the key are readable by the user only", [PIFORGE, MODELS].every((f) => (fs.statSync(f).mode & 0o077) === 0));

for (const picks of [[], [PASTE], [NO_KEY]]) {
  start({ picks });
  await unsloth(`connect ${STUDIO}`);
  check(`cancelling (${picks[0] ?? "the first menu"}) saves nothing and does not say connected`, !llm().unsloth && !llm().unslothApiKey && !llm().unslothKeyless && said("not set up") && !said("connected to"));
}

start({ key: GOOD });
await unsloth(`connect ${STUDIO}`);
check("a key that already works is not asked again", asked() === 0 && said("connected to"));

start({ needsKey: false });
await unsloth(`connect ${STUDIO}`);
check("a Studio that wants no key: no question", asked() === 0 && said("connected to") && !llm().unslothApiKey);

start({ key: GOOD, listMs: 4000 });
await unsloth(`connect ${STUDIO}`);
check("a slow first model list (4 s) still connects", said("2 models in /model"));

start();
await unsloth("connect 127.0.0.1:1");
check("nothing answers: says what to check on that PC, saves nothing", said("Remote & LAN") && said("firewall") && !llm().unsloth);

start({ typed: [NEWER], key: GOOD, connected: true, keys: [GOOD, NEWER] });
await unsloth("key");
check("/unsloth key replaces a key that still works", questions.length === 1 && llm().unslothApiKey === NEWER);

start({ key: GOOD });
process.env.UNSLOTH_API_KEY = "sk-unsloth-wrong";
await unsloth(`connect ${STUDIO}`);
delete process.env.UNSLOTH_API_KEY;
check("a refused UNSLOTH_API_KEY is named instead of asking", asked() === 0 && said("UNSLOTH_API_KEY"));

// ---- /llm setup ----
start({ typed: [STUDIO, GOOD], picks: ["Type an address", "Unsloth", PASTE] });
await commands.llm.handler("setup", ctx);
check("/llm setup asks for the key of a picked Unsloth", questions[1]?.includes("Create an API key") && llm().unsloth === STUDIO && llm().unslothApiKey === GOOD);

start({ key: GOOD, connected: true });
const found = await llmSetup.scan(["127.0.0.1"], [strangerServer.address().port, studioServer.address().port]);
check("a scan finds both Unsloth servers", found.filter((s) => s.kind === "unsloth").length === 2);
check("a scan never sends the saved key to another machine", seenByStranger.length > 0 && seenByStranger.every((a) => a === undefined));

// ---- keyless ----
start({ keyless: true });
await unsloth(`connect ${STUDIO}`);
check("keyless on: connecting just works, no question, and says what a key adds", asked() === 0 && said("connected to") && said("/unsloth key") && llm().unsloth === STUDIO);
check("pi's provider then sends no real key", readJson(MODELS).providers.unsloth?.apiKey === "not-needed");

start({ picks: [NO_KEY, () => { studio.keyless = true; return "check again"; }] });
await unsloth(`connect ${STUDIO}`);
check('keyless off + "No key": explains the switch, checks again, then connects', menus[1]?.includes("Keyless API access") && said("connected to") && llm().unslothKeyless === true);

start({ picks: [NO_KEY, PASTE], typed: [GOOD] });
await unsloth(`connect ${STUDIO}`);
check("from the keyless guide the user can still paste a key", said("connected to") && llm().unslothApiKey === GOOD && !llm().unslothKeyless);

start({ key: "sk-unsloth-revoked", connected: true, keyless: true, picks: [NO_KEY] });
await unsloth(`connect ${STUDIO}`);
check("a key that stopped working is asked about, and removed when going keyless", menus.length === 1 && !llm().unslothApiKey && readJson(MODELS).providers.unsloth?.apiKey === "not-needed");

start({ noKey: true, connected: true, keyless: true, typed: [GOOD] });
await unsloth("key");
check("/unsloth key adds a key later", llm().unslothApiKey === GOOD && !llm().unslothKeyless);

start({ connected: true, keyless: true, loaded: new Set(["org/un-a"]), lmLoaded: ["lm-a"] });
await pickModel("org/un-a");
check("keyless, picking the loaded model: no question, only LM Studio is emptied", asked() === 0 && log.join(", ") === "unload lm-a" && studio.loaded.has("org/un-a"));

start({ connected: true, keyless: true, loaded: new Set(["org/un-a"]), picks: [PASTE], typed: [GOOD] });
await pickModel("org/un-b");
check("keyless, picking another model: pi asks for a key, then switches", menus.length === 1 && log.join(", ") === "unload org/un-a, load org/un-b");

start({ connected: true, noKey: true, keyless: true, loaded: new Set(["org/un-a"]), lmLoaded: ["lm-a"] });
await pickModel("org/un-b");
check("keyless by choice, picking another model: not asked again, told which one is loaded, nothing touched", asked() === 0 && log.length === 0 && said("pick org/un-a (loaded now)"));

start({ connected: true, noKey: true, keyless: true });
await unsloth("load org/un-a");
check("keyless by choice, /unsloth load: says it needs a key", asked() === 0 && log.length === 0 && said("without a key pi cannot load"));

start({ connected: true, noKey: true, keyless: true, loaded: new Set(["org/un-a"]) });
await pickModel("lm-a", ctx, "lmstudio");
check("keyless: LM Studio does not load on top of a model pi cannot unload, user told", log.length === 0 && notes.some((n) => n.startsWith("error") && n.includes("do it in Unsloth")));

// ---- the running model listed twice ----
start({ key: GOOD, connected: true, shortName: true, loaded: new Set(["org/un-a"]) });
await pickModel("org/un-a");
check("picking the model that is already loaded never unloads it", log.length === 0 && studio.loaded.has("org/un-a"));
const listed = readJson(MODELS).providers.unsloth?.models ?? [];
check("it is listed once, with its real context", listed.length === 2 && listed.find((m) => m.id === "org/un-a")?.contextWindow === 77000);

// ---- picking a model in /model ----
start({ key: GOOD, connected: true, lmLoaded: ["lm-a"] });
await pickModel("org/un-a");
check("picking a model with a working key: no question, LM Studio emptied, model loaded", asked() === 0 && log.join(", ") === "unload lm-a, load org/un-a");

start({ connected: true, picks: [PASTE], typed: [GOOD], lmLoaded: ["lm-a"] });
await pickModel("org/un-a");
check("picking a model without a key asks for it, then loads the model", questions.length === 1 && log.join(", ") === "unload lm-a, load org/un-a");
check("and pi's provider gets the new key", readJson(MODELS).providers.unsloth?.apiKey === GOOD);

start({ key: "sk-unsloth-revoked", connected: true, lmLoaded: ["lm-a"] });
await pickModel("org/un-a");
check("cancelling leaves the LM Studio model loaded", log.length === 0 && lm.loaded.has("lm-a") && said("not set up"));

start({ connected: true, typed: [GOOD] });
await pickModel("org/un-a", { ...ctx, hasUI: false });
check("a background run never asks", asked() === 0 && log.length === 0);

for (const server of [studioServer, lmServer, strangerServer]) {
  server.close();
  server.closeAllConnections();
}
let failed = 0;
for (const [label, ok] of results) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failed++;
}
fs.rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `unsloth-key: ${failed} FAILED` : `unsloth-key: ALL PASS (${results.length})`);
process.exit(failed ? 1 : 0);
