#!/bin/bash

# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title 查词 Look up
# @raycast.mode fullOutput
# @raycast.packageName English
# @raycast.icon 📖
# @raycast.argument1 { "type": "text", "placeholder": "word or phrase" }
# @raycast.description Dictionary lookup (Youdao + English), saved to Obsidian English notes

exec /usr/bin/python3 "$(dirname "$0")/../vocab.py" lookup "$1" --source raycast
