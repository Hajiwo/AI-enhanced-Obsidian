[[Home]]
[[系统 Index]]

## What it does
A read-only pane in the right sidebar that shows a Claude desktop (Claude Code) conversation live, so you can read the replies without switching apps. It only reads the session files on disk: no AI calls, no tokens.^[只读镜像，不花 token。]

## Open it
**⌘⇧O**, the ribbon icon *messages-square*, or the command **打开 Claude 对话镜像**.

## Which conversation
The menu at the top:
- **跟随最新会话**: follows whichever session was written to most recently (default).
- A session's name: pins that one. Names are the session titles shown in the Claude app, or the first message.

Side sessions working on plugins write to the same folder, so pin the main session if the view keeps jumping.^[其他会话也会写入，固定一个就不会跳。]

## What is shown
Your messages (highlighted), Claude's text replies with math and links rendered, and runs of tool steps as one grey line (`⚙ 4 个工具步骤 · 最后：…`). System reminders, summaries and sub-agent work are hidden. It keeps the last 120 items; the ⤓ button jumps to the bottom, and it scrolls by itself while you are at the bottom.

## Source
`.obsidian/plugins/claude-mirror`, reading `~/.claude/projects/-Users-dong-Documents-obsidian-vault-main/*.jsonl` (only the last 1.5 MB on open, then appended lines).
