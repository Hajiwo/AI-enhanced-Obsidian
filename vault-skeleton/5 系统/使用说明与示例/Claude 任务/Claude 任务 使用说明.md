[[Home]]
[[系统 Index]]

## What it does

- Press **⌘⇧I**, or click the 🤖 icon in the ribbon, to open the **Claude 任务** panel on the right. Type a task and press Enter. ^[⇧回车换行]
- Example tasks: merge two indexes into one, move or rename notes, tidy a folder into the topic layout, add a property to several notes.
- "This note" means the note you have open, shown under the input box.

## Claude or Gemini

- The label at the top of the panel (**✳ Claude · sonnet** / **✦ Gemini · gemini-2.5-flash**) opens a model menu: Claude Haiku / Sonnet / Opus, a few Gemini picks (Flash-Lite, Flash 2.5, Flash 3.5, Pro …), and **更多 Gemini 模型…**, which lists every text model your API key can use (listing costs no tokens). Picking a different model starts a new conversation. ^[点面板顶部的标签选 AI 和模型；「更多」里能搜到 key 可用的所有 Gemini 文字模型]
- **Claude** runs the local `claude` command (Claude Code) and reads files with its own tools.
- **Gemini** uses the Gemini API. It reads files through the plugin's read-only tools (read a file or PDF, list a folder, search). Questions and plans work the same way as with Claude, and the plan check, 执行 and undo are identical.
- The Gemini key is kept in Obsidian's secret storage (by default the same entry Gemini Scribe uses), never in the plugin's files. To add or change it: Settings → Claude 任务 → **更换 key…**, or the model menu at the top of the panel → **设置 Gemini API key…**. Paste the key and press Enter. It is checked with Google first (this costs no tokens), then saved. You choose where it goes: the entry shared with Gemini Scribe, so both use the new key, or `claude-task-gemini` for this plugin only. ^[设置里点「更换 key…」或面板顶部菜单「设置 Gemini API key…」，粘贴新 key，先向 Google 验证再保存]
- Under the input box, a line shows **today's use** of the current model: requests and input/output tokens. Gemini counts every API call (one task can make several, one per file it reads), and the day resets at midnight Pacific time, like Google's quota. After Google refuses a request for quota, the line also shows the daily limit and roughly how many requests are left. 「查看额度」 opens Google AI Studio for the exact numbers. ^[输入框下面显示今天用了多少：请求次数和 tokens；Gemini 碰到额度上限后还会显示每天上限和大约剩余次数]
- Switching the model while a request is running drops that request, and the 发送 button works again right away. A Gemini call that hangs is stopped after 2 minutes.
- The default model is `gemini-2.5-flash`, which is fast and cheap: a question about the open note costs about 2–3k tokens. When the model is busy (429/503), the panel retries once and then falls back to `gemini-2.5-flash`. You can change the model in Settings → Claude 任务.

## The open note comes first

- The open note's text (and your selection, if any) goes along with every task. "这篇", "这里", "选中的这段", or anything you mention without saying where it is, is looked for in this note first, then in the workspace, then in the whole vault. ^[先当前笔记，再工作区，再整个库]
- You can also just ask questions ("这篇讲了什么", "哪里写错了"). Claude answers in the panel and changes nothing.
- If you switch to another note in the middle of a conversation, the next message brings that note along.

## Workspace

- A task you type while a note is open starts in that note's **workspace**: Claude looks there first and keeps its changes there. ^[在当前笔记下提问，就只在它所在的工作区里工作]
- Which folder counts as the workspace:
  - a course note → its topic folder (e.g. `agent robotic/`)
  - otherwise → the folder of the nearest area index above the note
  - otherwise → the note's own folder
- The file list of the workspace is sent with the task, so Claude needs fewer lookups and fewer tokens.
- Steps outside the workspace are marked **↗ 在工作区之外** in the plan.
- Click the **范围** chip under the input box to switch to the whole vault. On Home the whole vault is always used.
- The scope is fixed when a conversation starts; press **+** to start fresh after switching notes.

## How it stays safe

- Claude only **reads** the vault (Read, Glob, Grep). It cannot change anything itself. ^[Claude 只读，不能直接改文件]
- It replies with a **plan**: every move, edit, new file and deletion, each with its reason. For edits you can open the new content, and you get a warning if it is much shorter than before.
- The plugin checks the plan first: missing files, name clashes, and changes inside `.obsidian` block **执行**.
- Nothing changes until you press **执行**. Obsidian then carries out the plan; moving or renaming updates every link.
- If the plan isn't right, press **不要**, or just type how to change it. The conversation continues, and Claude knows whether the last plan was carried out.
- **撤销** (in the panel, or the command 撤销上一个 Claude 任务) reverses the latest task: moves go back, edits are restored, new files go to the trash, trashed notes are recreated.

## Cost

- One task reads the files it needs. A small task costs about 20–40k input tokens with Sonnet. You can switch to Haiku in Settings → Claude 任务 for simple moves.
- **+** at the top of the panel starts a fresh conversation, which avoids carrying the old context along.

## 文字大小

- 面板右上角的 **A−** / **A+** 调整对话文字的大小（80%–220%），会记住。点中间的百分比恢复 100%。

## 浮动窗口（⌘⇧I）

- 在任何地方按 ⌘⇧I（笔记、PDF、画布、设置页都行），任务面板以浮动窗口出现，光标直接在输入框里。
- 再按一次 ⌘⇧I 或按 Esc 收起；对话会保留，正在跑的任务不会中断。窗口开着但光标在别处时，按 ⌘⇧I 是把光标拉回输入框。
- 拖顶部的条移动，拖右下角改大小，位置和大小会记住。
- 「当前笔记」仍然是你正在看的那篇笔记。
- 想放回右侧栏：命令面板里搜「在右侧栏打开 Claude 任务」。侧栏和浮动窗口是两个独立的对话。
