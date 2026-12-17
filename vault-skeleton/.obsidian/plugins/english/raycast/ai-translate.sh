#!/bin/bash

# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title AI 翻译 Translate
# @raycast.mode fullOutput
# @raycast.packageName English
# @raycast.icon 🤖
# @raycast.argument1 { "type": "text", "placeholder": "sentence, phrase or 中文" }
# @raycast.description Claude Haiku translation (English first), saved to Obsidian English notes

exec /usr/bin/python3 "$(dirname "$0")/../vocab.py" translate "$1" --source raycast
