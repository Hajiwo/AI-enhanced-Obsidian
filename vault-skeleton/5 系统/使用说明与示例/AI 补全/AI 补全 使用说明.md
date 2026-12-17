[[Home]]
[[系统 Index]]

## What it does
While you write, pause for a moment: Gemini guesses how the sentence goes on and shows it as grey text after the cursor, like Copilot in VS Code.^[停顿一下，AI 在光标后用灰字猜你接下来要写的话。]

## Keys
| Key | Does |
| --- | --- |
| **Tab** | Accept the whole suggestion |
| **⌥→** | Accept one word |
| **Esc**, moving the cursor | Dismiss it |
| Typing the same letters | Keeps the rest of the suggestion |
| **⌥⌘A** or click **✦ 补全** in the status bar | Turn it on or off |

Tab only does this while a grey suggestion is visible; otherwise it indents as usual. Nothing is sent while you are composing Chinese with the input method, inside the frontmatter, or in the middle of a word.^[输入法选字时、属性区里、单词中间都不会触发。]

## Status bar
`✦ 补全` on · `✦ …` waiting for Gemini · `✦ 补全关` off · `✦ 补全出错` hover for the error.

## Cost
Each suggestion sends about 1,500 characters before the cursor and 300 after, plus the note title and heading path, to the model chosen in the settings (default *Gemini Flash-Lite*, about half a second). Usage shows on the [[Obsidian 管理 Index|插件管理]] page under *ai-complete*. A longer pause setting means fewer calls.^[停顿时间设长一点更省额度。]

## Source
`.obsidian/plugins/ai-complete` (calls go through the AI hub).
