// PiForge — teach pi's built-in /model picker (and Ctrl+L) where local models live.
//
// WHY: /model shows only "id [provider]". With several LM Studio / OpenAI servers (this PC,
// another PC on the LAN) you cannot tell which server a model is on, and after /llm setup
// new models only show up after a restart. pi handles /model BEFORE extension commands,
// so an extension cannot replace it: the picker itself is patched.
//
// What the patch adds to dist/modes/interactive/components/model-selector.js:
//   - after each model: "127.0.0.1:1234 · 128k ctx · used 2026-12-14 (was on X)"
//     from globalThis.__piforgeModelSource (llm-setup.ts)
//   - "● loaded @ 133k" after every model LM Studio / Unsloth has in memory right now, and
//     a "● Unsloth 127.0.0.1:8888 has loaded: …" line per server under the list; asked
//     each time the picker opens (globalThis.__piforgeLoadedRefresh, llm-setup.ts)
//   - a last row "⟳ Scan models on the configured LLM endpoint": runs
//     globalThis.__piforgeScanModels (llm-setup.ts: rediscovers the /llm servers, adds their
//     new models with the saved contexts), shows the result and reloads the list
// Without llm-setup.ts loaded both hooks are absent and the picker behaves as upstream.
//
// Idempotent. Re-run after every `npm i -g @mariozechner/pi-coding-agent` (an upgrade
// replaces dist/). Called by install.sh.
//   node patch-pi-model-selector.mjs [path/to/pi-coding-agent/dist]
// Revert: mv model-selector.js.piforge-bak model-selector.js  (path printed below)

import * as fs from "fs";
import * as path from "path";
import { execSync } from "child_process";

// v2 adds the "loaded" marks. A file patched by v1 is re-patched from its backup.
const MARKER = "PIFORGE-MODEL-PICKER v2";
const OLD_MARKERS = ["PIFORGE-MODEL-PICKER"];

function findDist() {
  if (process.argv[2]) return process.argv[2];
  try {
    const root = execSync("npm root -g", { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const d = path.join(root, "@mariozechner", "pi-coding-agent", "dist");
    if (fs.existsSync(d)) return d;
  } catch {}
  return undefined;
}

const dist = findDist();
const file = dist && path.join(dist, "modes", "interactive", "components", "model-selector.js");
if (!file || !fs.existsSync(file)) {
  console.log("  ⚠ pi's model-selector.js not found — skipped /model picker patch");
  process.exit(0);
}

let src = fs.readFileSync(file, "utf-8");
if (src.includes(MARKER)) {
  console.log("✓ Pi /model picker already patched (server per model + loaded marks + scan row)");
  process.exit(0);
}
if (OLD_MARKERS.some((m) => src.includes(m))) {
  // an older PiForge patch: start again from pi's own file
  if (!fs.existsSync(file + ".piforge-bak")) {
    console.log("  ⚠ /model picker has an older PiForge patch and no backup — reinstall pi to upgrade it");
    process.exit(0);
  }
  src = fs.readFileSync(file + ".piforge-bak", "utf-8");
}
const original = src;

const HELPERS = `
// ${MARKER}: helpers called by the patched lines below (hooks set by PiForge llm-setup.ts)
const PIFORGE_SCAN_ID = "⟳ Scan models on the configured LLM endpoint";
const piforgeScanModel = { provider: "", id: PIFORGE_SCAN_ID, name: "rediscovers the /llm server(s) and adds their new models", piforgeScan: true };
const piforgeWithScan = (items) => (globalThis.__piforgeScanModels ? [...items.filter((i) => !i.piforgeScan), { provider: "", id: PIFORGE_SCAN_ID, model: piforgeScanModel, piforgeScan: true }] : items);
const piforgeSource = (model) => { try { return globalThis.__piforgeModelSource?.(model) ?? ""; } catch { return ""; } };
const piforgeLoaded = (model) => { try { return globalThis.__piforgeModelLoaded?.(model) ?? ""; } catch { return ""; } };
const piforgeLoadedLines = () => { try { return globalThis.__piforgeLoadedSummary?.() ?? []; } catch { return []; } };
`;

const FUZZY = "fuzzyFilter(this.activeModels, query, ({ id, provider }) => `${id} ${provider} ${provider}/${id} ${provider} ${id}`)";
const BADGE = 'const providerBadge = theme.fg("muted", `[${item.provider}]`);';
const INIT = "        this.loadModels().then(() => {\n";
const NAME_LINE = 'this.listContainer.addChild(new Text(theme.fg("muted", `  Model Name: ${selected.model.name}`), 0, 0));';

// [anchor, replacement, expected count]
const edits = [
  ['import { keyHint } from "./keybinding-hints.js";\n', (a) => a + HELPERS, 1],
  ["this.allModels = this.sortModels(models);", () => "this.allModels = piforgeWithScan(this.sortModels(models));", 1],
  [
    'this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;',
    () => 'this.activeModels = this.scope === "scoped" ? piforgeWithScan(this.scopedModelItems) : this.allModels;',
    2,
  ],
  [FUZZY, (a) => `piforgeWithScan(${a})`, 1],
  [BADGE, () =>
      'const providerBadge = item.piforgeScan ? "" : theme.fg("muted", `[${item.provider}]`) + theme.fg("dim", piforgeSource(item.model)) + theme.fg("success", piforgeLoaded(item.model));',
    2,
  ],
  [
    INIT,
    (a) =>
      "        // " + MARKER + ": ask the servers what they have loaded, redraw when they answer\n" +
      "        globalThis.__piforgeLoadedRefresh?.(() => { this.updateList(); this.tui.requestRender(); });\n" +
      a,
    1,
  ],
  [
    NAME_LINE,
    (a) =>
      a +
      '\n            for (const l of piforgeLoadedLines()) this.listContainer.addChild(new Text(theme.fg("success", "  " + l), 0, 0));' +
      '\n            for (const l of (this.piforgeScanMsg ?? "").split("\\n").filter(Boolean)) this.listContainer.addChild(new Text(theme.fg("accent", "  " + l), 0, 0));',
    1,
  ],
  ["    handleSelect(model) {\n", (a) => a + "        if (model?.piforgeScan) { void this.piforgeRunScan(); return; }\n", 1],
  [
    "    getSearchInput() {\n",
    (a) =>
      `    // ${MARKER}: the scan row — rediscover, show what changed, reload the list
    async piforgeRunScan() {
        if (this.piforgeScanning) return;
        this.piforgeScanning = true;
        this.piforgeScanMsg = "Scanning the /llm server(s)…";
        this.updateList();
        this.tui.requestRender();
        try {
            this.piforgeScanMsg = await globalThis.__piforgeScanModels();
        }
        catch (e) {
            this.piforgeScanMsg = "Scan failed: " + (e?.message ?? e);
        }
        this.piforgeScanning = false;
        await this.loadModels();
        this.filterModels(this.searchInput.getValue());
        this.tui.requestRender();
    }
` + a,
    1,
  ],
];

for (const [anchor, make, count] of edits) {
  const found = src.split(anchor).length - 1;
  if (found !== count) {
    console.log(`  ⚠ /model picker patch skipped: expected ${count}× but found ${found}× of:\n      ${anchor.trim().slice(0, 100)}`);
    console.log("    pi's model-selector.js has changed; the picker stays as upstream.");
    process.exit(0);
  }
  src = src.split(anchor).join(make(anchor));
}

if (!fs.existsSync(file + ".piforge-bak")) fs.writeFileSync(file + ".piforge-bak", original);
fs.writeFileSync(file, src);
console.log("✓ Pi /model picker patched — server per model, loaded marks, \"Scan models on the configured LLM endpoint\" row");
console.log(`    backup: ${file}.piforge-bak`);
console.log("    Re-run install.sh after upgrading pi (upgrades revert this).");
