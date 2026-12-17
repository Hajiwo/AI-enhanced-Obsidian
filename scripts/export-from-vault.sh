#!/usr/bin/env bash
set -euo pipefail

# Sync sanitized configs, themes, CSS snippets, templates, skills, and custom plugins
# from a live Obsidian vault into vault-skeleton/ without copying personal notes or secrets.

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_VAULT="${1:-$REPO_DIR/../vault-main}"

if [[ ! -d "$SOURCE_VAULT/.obsidian" ]]; then
  echo "Error: '$SOURCE_VAULT' does not look like an Obsidian vault." >&2
  exit 1
fi

python3 - "$SOURCE_VAULT" "$REPO_DIR" << 'EOF'
import json, os, re, shutil, sys

VAULT = sys.argv[1]
REPO = sys.argv[2]
SKEL = os.path.join(REPO, "vault-skeleton")
OBS_SRC = os.path.join(VAULT, ".obsidian")
OBS_DST = os.path.join(SKEL, ".obsidian")

with open(os.path.join(REPO, "config", "custom-plugins.manifest.json"), encoding="utf-8") as f:
    CUSTOM_PLUGINS = [p["id"] for p in json.load(f)["plugins"]]

with open(os.path.join(REPO, "config", "community-plugins.lock.json"), encoding="utf-8") as f:
    COMMUNITY_PLUGINS = json.load(f)["plugins"]

EXCLUDED_NAMES = {
    "data.json", "conversations.json", ".DS_Store", ".git",
    "__pycache__", "cache", "manim-cache", "data", "node_modules"
}

# Sync core .obsidian JSON configs (keep templates.json pointing to System/templates)
for fn in ["app.json", "appearance.json", "canvas.json", "core-plugins.json", "graph.json", "types.json"]:
    sp = os.path.join(OBS_SRC, fn)
    if os.path.exists(sp):
        shutil.copy2(sp, os.path.join(OBS_DST, fn))
with open(os.path.join(OBS_DST, "templates.json"), "w", encoding="utf-8") as f:
    json.dump({"folder": "System/templates"}, f, indent=2)
    f.write("\n")

# Sync hotkeys.json (sanitized)
with open(os.path.join(OBS_SRC, "hotkeys.json"), encoding="utf-8") as f:
    hk = json.load(f)
hk.pop("digitalgarden:publish-note", None)
with open(os.path.join(OBS_DST, "hotkeys.json"), "w", encoding="utf-8") as f:
    json.dump(hk, f, indent=2, ensure_ascii=False)
    f.write("\n")

# Sync community-plugins.json
with open(os.path.join(OBS_DST, "community-plugins.json"), "w", encoding="utf-8") as f:
    json.dump(COMMUNITY_PLUGINS + CUSTOM_PLUGINS, f, indent=2, ensure_ascii=False)
    f.write("\n")

# Sync themes
for theme in ["Swiss", "Minimal"]:
    tsrc = os.path.join(OBS_SRC, "themes", theme)
    tdst = os.path.join(OBS_DST, "themes", theme)
    if os.path.isdir(tsrc):
        if os.path.exists(tdst):
            shutil.rmtree(tdst)
        shutil.copytree(tsrc, tdst, ignore=shutil.ignore_patterns(".DS_Store"))

# Sync CSS snippets
for fn in os.listdir(os.path.join(OBS_SRC, "snippets")):
    if fn.endswith(".css"):
        shutil.copy2(os.path.join(OBS_SRC, "snippets", fn), os.path.join(OBS_DST, "snippets", fn))

# Sync custom plugins (sanitized)
for pid in CUSTOM_PLUGINS:
    psrc = os.path.join(OBS_SRC, "plugins", pid)
    pdst = os.path.join(OBS_DST, "plugins", pid)
    if not os.path.isdir(psrc):
        continue
    if os.path.exists(pdst):
        shutil.rmtree(pdst)
    os.makedirs(pdst, exist_ok=True)
    for item in sorted(os.listdir(psrc)):
        if item in EXCLUDED_NAMES or item.startswith("."):
            continue
        sp = os.path.join(psrc, item)
        dp = os.path.join(pdst, item)
        if os.path.isdir(sp):
            shutil.copytree(sp, dp, ignore=shutil.ignore_patterns(".DS_Store", "__pycache__", "*.pyc"))
        else:
            shutil.copy2(sp, dp)
    if pid == "claude-task":
        mjs = os.path.join(pdst, "main.js")
        if os.path.exists(mjs):
            with open(mjs, encoding="utf-8") as f:
                txt = f.read()
            txt = re.sub(
                r"const STT_PYTHON = '/Users/[^/]+/[^']+';",
                "const STT_PYTHON = process.env.OBSIDIAN_STT_PYTHON || 'python3';",
                txt
            )
            with open(mjs, "w", encoding="utf-8") as f:
                f.write(txt)

# Sync claude note regulation.md
reg_src = os.path.join(VAULT, "claude note regulation.md")
if os.path.exists(reg_src):
    shutil.copy2(reg_src, os.path.join(SKEL, "claude note regulation.md"))

print(f"Synced {len(CUSTOM_PLUGINS)} custom plugins and configs from {VAULT}")
EOF
