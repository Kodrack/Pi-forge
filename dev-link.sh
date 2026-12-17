#!/usr/bin/env bash
# PiForge dev linker — symlink the installed files back to this repo so edits
# are live with no copy step. After editing any extension, just /reload in Pi
# (or restart `pi`) — no re-install needed.
#
# Run once: bash dev-link.sh
# Undo (go back to real copies): bash install.sh
set -e

PIFORGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PI_DIR="$HOME/.pi/agent"

mkdir -p "$PI_DIR/extensions" "$PI_DIR/skills/incremental-codegen" "$PI_DIR/prompts"

# Where this repo is, so /piforge update can find it (pwd -W = Windows path in Git Bash)
(cd "$PIFORGE_DIR" && { pwd -W 2>/dev/null || pwd; }) > "$HOME/.pi/piforge-repo"

# Limits used to be tuned by editing the installed incremental-guard.ts; linking
# replaces it. Move any such edits into ~/.pi/piforge.json first.
node "$PIFORGE_DIR/migrate-config.mjs" "$PI_DIR/extensions/incremental-guard.ts" \
  "$PIFORGE_DIR/extensions/incremental-guard.ts" "$HOME/.pi/piforge.json" "$PIFORGE_DIR/config/piforge.json"

echo "Linking extensions → repo (live edits)..."
for f in "$PIFORGE_DIR/extensions/"*.ts; do
  [ -e "$f" ] || continue
  base="$(basename "$f")"
  ln -sfn "$f" "$PI_DIR/extensions/$base"
  echo "  ~/.pi/agent/extensions/$base → repo"
done

# Prompt templates (/explain …) — Pi loads ~/.pi/agent/prompts/*.md as slash commands
for f in "$PIFORGE_DIR/prompts/"*.md; do
  [ -e "$f" ] || continue
  base="$(basename "$f")"
  ln -sfn "$f" "$PI_DIR/prompts/$base"
  echo "  ~/.pi/agent/prompts/$base → repo"
done

# Skill + /guide doc (edited less often, but link them too for consistency)
ln -sfn "$PIFORGE_DIR/skills/incremental-codegen/SKILL.md" "$PI_DIR/skills/incremental-codegen/SKILL.md"
# Pipeline skill is a whole folder → link the folder (a real copy from install.sh is removed first,
# otherwise ln would put the link INSIDE it)
if [ -d "$PI_DIR/skills/pipeline" ] && [ ! -L "$PI_DIR/skills/pipeline" ]; then rm -rf "$PI_DIR/skills/pipeline"; fi
ln -sfn "$PIFORGE_DIR/skills/pipeline" "$PI_DIR/skills/pipeline"
echo "  ~/.pi/agent/skills/pipeline → repo (run.py engine for /pipeline)"
ln -sfn "$PIFORGE_DIR/config/piforge-self.md" "$HOME/.pi/piforge-self.md"

# Global AGENTS.md — Pi loads ~/.pi/agent/AGENTS.md natively in every project
ln -sfn "$PIFORGE_DIR/project-template/AGENTS.md" "$PI_DIR/AGENTS.md"
echo "  ~/.pi/agent/AGENTS.md → repo project-template/AGENTS.md (global contract)"

# Drop CLAUDE.md from Pi's context-file candidates (see patch-pi-loader.sh).
# Patches Pi's own dist/, so it is independent of the symlinks above.
bash "$PIFORGE_DIR/patch-pi-loader.sh"

echo ""
echo "✓ Linked. Edit any extension in the repo, then /reload in Pi to load it."
echo "  Config files (models.json, settings.json, piforge.json) are intentionally"
echo "  NOT linked — those are tuned per-machine in ~/.pi/. Run install.sh to revert."
