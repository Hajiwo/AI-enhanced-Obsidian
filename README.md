# AI Enhanced Obsidian

A curated, note-free **Obsidian workstation skeleton** combining **19 custom AI & learning plugins**, **12 core community plugins**, the **Swiss** (and **Minimal**) theme, **4 custom CSS snippets**, and a clean **6-domain knowledge architecture** — ready to bootstrap on any machine with one command.

---

## Architecture Overview

```mermaid
flowchart TD
    L4["Layer 4: 19 Custom Plugins (AI Ops, Margin Notes, STEM, Concept Graph, Git)"]
    L3["Layer 3: 12 Community Plugins (Omnisearch, Dataview, Templater, Excalidraw, PDF++, MCP)"]
    L2["Layer 2: Visual Shell (Swiss + Minimal themes, 4 CSS snippets, Vim & hotkeys)"]
    L1["Layer 1: 6-Domain Vault Skeleton (1 学习 .. 6 思考, Templates, AI Skills, Note Regulation)"]
    L4 --> L3 --> L2 --> L1
```

---

## Quick Start

```bash
git clone https://github.com/Hajiwo/AI-enhanced-Obsidian.git
cd AI-enhanced-Obsidian
./setup.sh ~/Documents/my-ai-vault
```

What `setup.sh` does:
1. Copies the sanitized `vault-skeleton/` (configs, themes, CSS snippets, 19 custom plugins, templates, AI skills, and empty 6-domain folders) to your target path.
2. Automatically downloads the latest releases of all **12 community plugins** from the official Obsidian registry (`scripts/install-community-plugins.py`).
3. Initializes `git` in the new vault (so `note-git` works immediately).
4. Checks optional local dependencies (`git`, `python3`, `claude` CLI, `ffmpeg`).

Then open Obsidian -> **Open folder as vault** -> select your new folder -> **Trust author and enable plugins** -> configure your API keys inside **AI Hub**.

---

## Included Plugins (31 Total)

### Custom Plugins (19, bundled & sanitized)

| Category | Plugin | What It Does |
|---|---|---|
| **AI & Automation** | `ai-hub` | Control panel for custom plugins: status, models, usage, health check, git protection |
| | `claude-task` | Delegate vault organization tasks to Claude / Gemini with plan preview & undo |
| | `claude-mirror` | Read-only live mirror of Claude Code sessions in the right sidebar (`⌘⇧O`) |
| | `ai-complete` | Copilot-style inline ghost text completion (Gemini; `Tab` / `⌥→` to accept) |
| | `diary-assistant` | AI diary chat panel using vault activity, tasks, and profile |
| **Reading & UX** | `margin-notes` | Sidebar annotations + Ask Claude + `⌘⇧K` custom paragraph instructions |
| | `margins` | Wide-screen left scroll-synced outline + right margin sidenotes + AI critique |
| | `block-link` | `⌘⇧G` block-level link / embed insertion across notes |
| | `voice-note` | Record inline voice annotations attached to selected text |
| | `pdf-float` | `⌘⇧P` top-half floating PDF viewer with remembered page numbers |
| | `vertical-tabs` | Chrome-style vertical tabs on the left with groups, pins, and search |
| **Learning & STEM** | `concept-network` | Cross-course concept graph (`Concepts/` & `Relations/`, `⌘⇧C`, `⌘⇧E`, `⌘⇧R`) |
| | `course-index` | Course folder auto-triage, slide sync, and style-matched note generation |
| | `code-runner` | Run Python / Shell code blocks inline with `[!output]` & matplotlib plots |
| | `sandbox` | Interactive `sandbox` blocks (p5.js, Three.js, Matter.js, Plotly, lil-gui) |
| | `english` | `⌘⇧D` dictionary/AI lookup, word-cluster notes, and FSRS spaced repetition |
| **Workflow & Git** | `current-work` | `current-work` dashboard cards with links and progress bars on `Home.md` |
| | `checkpoints` | `⌘⇧S` topic resume log (`3 生活/checkpoints.md`) |
| | `note-git` | Per-note Git diff, snapshot, history viewer, and one-click rollback |

### Community Plugins (12, auto-installed via `setup.sh`)

- **Search & Navigation**: `omnisearch`, `darlal-switcher-plus` (Quick Switcher++)
- **Structure & Templates**: `dataview`, `templater-obsidian`
- **Visual & PDF**: `obsidian-excalidraw-plugin`, `pdf-plus`, `image-converter`
- **Export & API/MCP**: `obsidian-enhancing-export` (`⌘H`), `obsidian-local-rest-api`
- **Typography & Theme**: `heading-level-indent`, `obsidian-contextual-typography`, `obsidian-minimal-settings`

---

## Vault Skeleton Structure

```text
vault-skeleton/
├── Home.md                         # Starter Home dashboard
├── Current work.md                 # Starter task board
├── claude note regulation.md       # Shared AI note-writing guidelines
├── 1 学习/                          # Courses, knowledge notes, concept network, English
├── 2 项目与求职/                     # Projects & career
├── 3 生活/                          # Writing, diary, checkpoints.md
├── 4 收藏/                          # Clippings & inbox
├── 5 系统/                          # Templates, Excalidraw, AI Skills, plugin guides
└── 6 思考/                          # Reflections & ideas
```

---

## Maintaining / Syncing Updates

If you evolve your plugins, snippets, or configs inside your personal vault, sync them back into this repository (automatically stripping notes, caches, and secrets):

```bash
./scripts/export-from-vault.sh /path/to/your/vault-main
```

---

## Security & Privacy

This repository contains **zero personal notes, zero API keys, and zero plugin history/caches**. All `data.json` files and personal state are excluded via `.gitignore`.
