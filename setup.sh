#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKELETON_DIR="$REPO_DIR/vault-skeleton"

SKIP_COMMUNITY=false
INIT_GIT=true
TARGET_DIR=""

usage() {
  cat <<EOF
Usage: ./setup.sh [options] [target_vault_path]

Creates a ready-to-use AI Enhanced Obsidian vault from vault-skeleton/.

Options:
  --skip-community   Do not download community plugins (install manually in Obsidian)
  --no-git           Do not run 'git init' in the new vault
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-community) SKIP_COMMUNITY=true; shift ;;
    --no-git)         INIT_GIT=false; shift ;;
    -h|--help)        usage; exit 0 ;;
    *)
      if [[ -z "$TARGET_DIR" ]]; then
        TARGET_DIR="$1"
        shift
      else
        echo "Unexpected argument: $1" >&2
        usage
        exit 1
      fi
      ;;
  esac
done

if [[ -z "$TARGET_DIR" ]]; then
  read -r -p "Target path for your new Obsidian vault [./my-ai-vault]: " TARGET_DIR
  TARGET_DIR="${TARGET_DIR:-./my-ai-vault}"
fi

# Expand leading ~
TARGET_DIR="${TARGET_DIR/#\~/$HOME}"

if [[ -e "$TARGET_DIR" ]] && [[ -n "$(ls -A "$TARGET_DIR" 2>/dev/null || true)" ]]; then
  echo "Error: Target directory '$TARGET_DIR' already exists and is not empty." >&2
  echo "Choose a new folder path so existing notes are never overwritten." >&2
  exit 1
fi

echo "==> Creating vault at: $TARGET_DIR"
mkdir -p "$TARGET_DIR"
cp -R "$SKELETON_DIR/." "$TARGET_DIR/"

if [[ "$SKIP_COMMUNITY" == false ]]; then
  if command -v python3 >/dev/null 2>&1; then
    echo ""
    echo "==> Installing curated community plugins..."
    python3 "$REPO_DIR/scripts/install-community-plugins.py" "$TARGET_DIR" || true
  else
    echo "Warning: python3 not found; skipping automatic community plugin download."
  fi
fi

if [[ "$INIT_GIT" == true ]] && command -v git >/dev/null 2>&1; then
  echo ""
  echo "==> Initializing Git repository (required for note-git)..."
  git -C "$TARGET_DIR" init -q
  git -C "$TARGET_DIR" add .
  git -C "$TARGET_DIR" commit -q -m "Initial vault setup from AI-enhanced-Obsidian" || true
fi

echo ""
echo "==> Environment Check (optional dependencies for AI & STEM plugins)"
check_cmd() {
  local cmd="$1"
  local label="$2"
  if command -v "$cmd" >/dev/null 2>&1; then
    echo "  [OK]      $label ($cmd)"
  else
    echo "  [MISSING] $label ($cmd) — optional, install if you use related plugins"
  fi
}
check_cmd git     "Git (note-git, ai-hub)"
check_cmd python3 "Python 3 (code-runner, english, claude-task STT)"
check_cmd claude  "Claude Code CLI (claude-task, course-index, margin-notes, margins, diary-assistant)"
check_cmd ffmpeg  "FFmpeg (voice / audio features)"

cat <<EOF

Done! Your AI Enhanced Obsidian vault is ready at:
  $TARGET_DIR

Next steps:
  1. Open Obsidian -> "Open folder as vault" -> select: $TARGET_DIR
  2. When prompted, click "Trust author and enable plugins" (turn off Restricted Mode).
  3. Open the AI Hub plugin settings to add your Gemini API key (and check Claude CLI status).
  4. Review "claude note regulation.md" and "5 系统/使用说明与示例/" for plugin guides & hotkeys.
EOF
