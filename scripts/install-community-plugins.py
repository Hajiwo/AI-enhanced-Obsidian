#!/usr/bin/env python3
"""
Download the latest releases of curated Obsidian community plugins directly
from GitHub using the official obsidianmd/obsidian-releases registry.

Zero external dependencies (Python 3 stdlib only).
"""

import concurrent.futures
import json
import os
import sys
import urllib.error
import urllib.request

REGISTRY_URL = (
    "https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json"
)
USER_AGENT = "AI-enhanced-Obsidian-Setup/1.0"


def fetch_bytes(url: str, timeout: int = 20) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def install_plugin(plugin_id: str, repo: str, plugins_dir: str) -> tuple[str, bool, str]:
    dest_dir = os.path.join(plugins_dir, plugin_id)
    os.makedirs(dest_dir, exist_ok=True)
    base = f"https://github.com/{repo}/releases/latest/download"

    for filename, required in [("manifest.json", True), ("main.js", True), ("styles.css", False)]:
        url = f"{base}/{filename}"
        try:
            data = fetch_bytes(url)
            with open(os.path.join(dest_dir, filename), "wb") as f:
                f.write(data)
        except urllib.error.HTTPError as e:
            if not required and e.code == 404:
                continue
            return (plugin_id, False, f"HTTP {e.code} downloading {filename} from {repo}")
        except Exception as e:
            if not required:
                continue
            return (plugin_id, False, f"Error downloading {filename}: {e}")

    return (plugin_id, True, f"installed from {repo}")


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: install-community-plugins.py <target-vault-path> [lockfile-path]")
        return 1

    target_vault = os.path.abspath(sys.argv[1])
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    lockfile = sys.argv[2] if len(sys.argv) > 2 else os.path.join(repo_root, "config", "community-plugins.lock.json")

    with open(lockfile, encoding="utf-8") as f:
        plugin_ids: list[str] = json.load(f)["plugins"]

    plugins_dir = os.path.join(target_vault, ".obsidian", "plugins")
    os.makedirs(plugins_dir, exist_ok=True)

    print(f"Fetching official Obsidian community plugin registry...")
    try:
        registry = json.loads(fetch_bytes(REGISTRY_URL).decode("utf-8"))
    except Exception as e:
        print(f"Failed to fetch Obsidian registry: {e}")
        print("You can still install the plugins inside Obsidian Settings -> Community Plugins.")
        return 1

    repo_by_id = {entry["id"]: entry["repo"] for entry in registry if "id" in entry and "repo" in entry}

    missing_in_registry = [pid for pid in plugin_ids if pid not in repo_by_id]
    if missing_in_registry:
        print(f"Warning: not found in official registry: {', '.join(missing_in_registry)}")

    to_install = [(pid, repo_by_id[pid]) for pid in plugin_ids if pid in repo_by_id]
    print(f"Installing {len(to_install)} community plugins into {plugins_dir}...")

    ok_count = 0
    failed = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(install_plugin, pid, repo, plugins_dir) for pid, repo in to_install]
        for fut in concurrent.futures.as_completed(futures):
            pid, ok, msg = fut.result()
            if ok:
                ok_count += 1
                print(f"  [OK]   {pid} ({msg})")
            else:
                failed.append((pid, msg))
                print(f"  [FAIL] {pid} ({msg})")

    print(f"\nCommunity plugins installed: {ok_count}/{len(to_install)}")
    if failed:
        print("Some plugins failed to download; you can install them inside Obsidian's Community Plugins browser.")
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
