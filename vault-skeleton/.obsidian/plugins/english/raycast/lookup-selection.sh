#!/bin/bash

# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title 查选中的词 Look up selection
# @raycast.mode fullOutput
# @raycast.packageName English
# @raycast.icon 🔎
# @raycast.description Look up the text selected in any app (dictionary; a sentence goes to AI translate), saved to Obsidian English notes

# Copy the selection from the front app, keeping the clipboard as it was.
old=$(pbpaste 2>/dev/null)
printf '' | pbcopy
osascript -e 'tell application "System Events" to keystroke "c" using command down' >/dev/null 2>&1
sleep 0.25
sel=$(pbpaste 2>/dev/null)
printf '%s' "$old" | pbcopy

sel=$(printf '%s' "$sel" | tr '\n' ' ' | sed -E 's/^[[:space:]]+|[[:space:]]+$//g')
if [ -z "$sel" ]; then
  echo "Nothing selected. Select a word in any app first, or use 查词 Look up to type one."
  exit 0
fi
# More than 4 words (or long text): translate with AI; otherwise the dictionary.
words=$(printf '%s' "$sel" | wc -w | tr -d ' ')
if [ "$words" -gt 4 ] || [ ${#sel} -gt 60 ]; then
  exec /usr/bin/python3 "$(dirname "$0")/../vocab.py" translate "$sel" --source raycast
fi
exec /usr/bin/python3 "$(dirname "$0")/../vocab.py" lookup "$sel" --source raycast
