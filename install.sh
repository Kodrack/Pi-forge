#!/usr/bin/env bash
# PiForge installer
# Sets up the full Pi coding-agent enforcement stack for local LLMs.
# Run from the piforge/ directory: bash install.sh
#   --update   ask nothing, keep models.json / settings.json (used by /piforge update)

set -e

PIFORGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PI_DIR="$HOME/.pi/agent"
UPDATE_ONLY=false
if [ "${1:-}" = "--update" ]; then UPDATE_ONLY=true; fi

echo ""
echo "╔══════════════════════════════════════╗"
echo "║           PiForge Installer          ║"
echo "╚══════════════════════════════════════╝"
echo ""

# ---------- 1. Check pi is installed ----------
if ! command -v pi &>/dev/null; then
  echo "✗ 'pi' not found. Install it first:"
  echo "  npm install -g @mariozechner/pi-coding-agent"
  echo ""
  exit 1
fi
echo "✓ pi found: $(which pi)"

# ---------- 2. Create ~/.pi/agent directories ----------
mkdir -p "$PI_DIR/extensions"
mkdir -p "$PI_DIR/skills/incremental-codegen"
mkdir -p "$PI_DIR/prompts"
echo "✓ ~/.pi/agent directories ready"

# Where this repo is, so /piforge update can find it (pwd -W = Windows path in Git Bash)
(cd "$PIFORGE_DIR" && { pwd -W 2>/dev/null || pwd; }) > "$HOME/.pi/piforge-repo"

# ---------- 2b. Keep machine tuning across the update ----------
# Limits used to be tuned by editing the installed incremental-guard.ts; the copy
# below replaces it. Move any such edits into ~/.pi/piforge.json first.
node "$PIFORGE_DIR/migrate-config.mjs" "$PI_DIR/extensions/incremental-guard.ts" \
  "$PIFORGE_DIR/extensions/incremental-guard.ts" "$HOME/.pi/piforge.json" "$PIFORGE_DIR/config/piforge.json"

# ---------- 3. Copy extensions ----------
for f in "$PIFORGE_DIR/extensions/"*.ts; do
  base="$(basename "$f")"
  cp "$f" "$PI_DIR/extensions/$base"
  echo "    ~/.pi/agent/extensions/$base"
done
echo "✓ Extensions installed"

# ---------- 3b. Copy prompt templates (/explain …) ----------
# Pi loads ~/.pi/agent/prompts/*.md natively as slash commands.
for f in "$PIFORGE_DIR/prompts/"*.md; do
  [ -e "$f" ] || continue
  base="$(basename "$f")"
  cp "$f" "$PI_DIR/prompts/$base"
  echo "    ~/.pi/agent/prompts/$base"
done
echo "✓ Prompt templates installed"

# ---------- 4. Copy piforge guide ----------
cp "$PIFORGE_DIR/config/piforge-self.md" "$HOME/.pi/piforge-self.md"
echo "✓ PiForge guide installed: ~/.pi/piforge-self.md"
echo ""
echo "  Knowledge files are now PROJECT-LOCAL."
echo "  Copy knowledge/*.md to your project's knowledge/ folder:"
echo "    cp -r $PIFORGE_DIR/knowledge/ <your-project>/knowledge/"

# ---------- 5. Copy skill ----------
cp "$PIFORGE_DIR/skills/incremental-codegen/SKILL.md" "$PI_DIR/skills/incremental-codegen/SKILL.md"
echo "✓ Skill installed: incremental-codegen"

# Pipeline skill = a whole folder (SKILL.md + run.py engine + templates + example).
# Replace it entirely (also drops a dev-link.sh symlink) so removed files don't linger.
rm -rf "$PI_DIR/skills/pipeline"
cp -R "$PIFORGE_DIR/skills/pipeline" "$PI_DIR/skills/pipeline"
rm -rf "$PI_DIR/skills/pipeline/__pycache__"
echo "✓ Skill installed: pipeline (engine for /pipeline — needs python 3)"

# ---------- 5b. Global AGENTS.md (workflow contract) ----------
# Pi loads ~/.pi/agent/AGENTS.md natively as a GLOBAL context file in every
# project, before any project-local AGENTS.md. The PiForge workflow contract
# is static — install it once here; per-project AGENTS.md files are optional
# and should contain ONLY project-specific rules.
cp "$PIFORGE_DIR/project-template/AGENTS.md" "$PI_DIR/AGENTS.md"
echo "✓ Global AGENTS.md installed: ~/.pi/agent/AGENTS.md (applies to every project)"

# ---------- 6. Config files (prompt before overwriting) ----------
# models.json  — LM Studio provider + model list (edit model id to match yours)
# settings.json — defaultProvider/Model, thinking level, compaction:
#                 keepRecentTokens=12000, reserveTokens=8192
# piforge.json — THIS machine's PiForge settings: extension toggles ("disabled")
#                and guard limit overrides ("limits"). Installed only if missing —
#                never overwritten, so a reinstall keeps your toggles and limits.
if [ -f "$HOME/.pi/piforge.json" ]; then
  echo "  piforge.json kept (machine-local toggles + limits) — compare with config/piforge.json for new defaults"
else
  cp "$PIFORGE_DIR/config/piforge.json" "$HOME/.pi/piforge.json"
  echo "✓ piforge.json installed — run /piforge in a session to see and toggle what is disabled"
fi

for file in models.json settings.json; do
  src="$PIFORGE_DIR/config/$file"
  dst="$PI_DIR/$file"
  if [ -f "$dst" ] && $UPDATE_ONLY; then
    echo "  $file kept"
  elif [ -f "$dst" ]; then
    read -r -p "  $file already exists — overwrite? [y/N] " answer
    if [[ "$answer" =~ ^[Yy]$ ]]; then
      cp "$src" "$dst"
      echo "✓ $file overwritten"
    else
      echo "  $file skipped (keeping existing)"
      echo "  ↳ Check config/$file for recommended values (compaction, thinkingLevel, etc.)"
    fi
  else
    cp "$src" "$dst"
    echo "✓ $file installed"
  fi
done

# ---------- 6b. Patch Pi's context-file loader ----------
# Pi picks ONE context file per directory from
#   ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]
# for the cwd and EVERY ancestor dir. PiForge's contract is a single global
# AGENTS.md, so drop the CLAUDE.md fallbacks — otherwise any repo with a
# CLAUDE.md and no AGENTS.md silently feeds Claude-Code instructions to the
# local model. Idempotent; must be re-run after upgrading pi.
bash "$PIFORGE_DIR/patch-pi-loader.sh"

# ---------- 6c. Patch Pi's /model picker ----------
# Shows the server each model comes from (+ context, last seen/used) and adds a
# "Scan models on the configured LLM endpoint" row, both fed by llm-setup.ts.
# Idempotent; must be re-run after upgrading pi.
node "$PIFORGE_DIR/patch-pi-model-selector.mjs" || true

# ---------- 7. Done ----------
echo ""
echo "╔══════════════════════════════════════╗"
echo "║           Installation done          ║"
echo "╚══════════════════════════════════════╝"
echo ""
echo "Next steps:"
echo "  1. Start LM Studio and load your model (server on :1234)"
echo "  2. Edit ~/.pi/agent/models.json — set your model id to match LM Studio"
echo "  3. (optional) Add a project AGENTS.md with ONLY project-specific rules —"
echo "     the workflow contract is now global (~/.pi/agent/AGENTS.md)"
echo "  4. Run: pi"
echo "  5. Tune PiForge for this machine from inside pi: /piforge limits, /piforge set …"
echo "     (saved to ~/.pi/piforge.json — updates never overwrite it)"
echo ""
echo "  You should see these on startup:"
echo "    incremental-guard active (write: 100 lines/6000 chars, edit: 60 lines/3000 chars, bash: 100 lines/6000 chars)"
echo "    thinking-guard active (max 2000 chars / 60 lines of thinking per turn)"
echo "    context-monitor active — warn at 65%, urgent at 80%"
echo "    analysis-guard active (triggers on responses >1000 chars with no file write)"
echo "    state-guard active — will enforce _state.md read before source files"
echo "    loop-guard active — detects repetition loops via Jaccard similarity"
echo "    purpose-anchor active — will capture session purpose from first prompt"
echo "    session-manager: session-001 — .think/ ready"
echo "    distill levels: L1 N/N (%) | L2 ... (if distilled data exists)"
echo ""
echo "  Commands:"
echo "    /distill [path]              — build codebase knowledge base"
echo "    /l1 /l2 /l3 \"question\"       — query specific distill level"
echo "    /distill-status              — show distill coverage per level"
echo "    /purpose                     — view/set session purpose"
echo "    /purpose-clear               — reset session purpose"
echo "    /sessions                    — list all .think/ sessions"
echo "    /switch-session [session-id] — switch to a previous session"
echo "    /forget <name>              — remove active knowledge"
echo "    /guide                      — load PiForge guide into context"
echo "    /important \"note\"            — persistent note (survives compaction)"
echo "    /important -compact \"note\"  — same + force compaction after"
echo "    /q \"message\"                — queue work for after Pi finishes"
echo "    /explain <file> — <one thing> — animated HTML explainer page, verified against the code"
echo "  Pi can also call distill_codebase as a tool autonomously."
echo ""
