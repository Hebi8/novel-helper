# hebi8L

[简体中文](README.zh-CN.md)

A macOS writing space for long fiction, built with Electron, React and CodeMirror 6. A book is a folder of Markdown and text files. Ghost text continues from the cursor with the book's lore, characters, outlines and previous chapters in context. The sidebars keep reference material and an ACP assistant beside the manuscript.

The interface is in Chinese. The VS Code extension remains on the [`vscode-extension`](https://github.com/Hebi8/novel-helper/tree/vscode-extension) branch. Manuscripts, lore, outlines and `.novel-helper/` metadata (marker, buoys and templates) share the same formats in both applications, while the Mac app stores snapshots locally in its own application data directory: the extension cannot see the app's snapshots, and the app leaves any `.novel-helper/snapshots` inside a book unread and untouched.

## Run from source

On an Apple Silicon Mac, install Node.js 22 or later, then:

```sh
npm ci
npm run dev
```


```sh
npm run check
npm test
npm run build
npm run e2e
npm run pack
```

`pack` produces an unsigned arm64 application at `release/mac-arm64/hebi8L.app`, using `build/icon.icns`. It only builds a directory target: no DMG, notarization or automatic updates.

## Open or create a book

Use **⌘O** or **打开文件夹** to choose a folder. If the folder is not itself a book, marked books within four directory levels are listed for selection. When an unmarked folder contains both book files and marked books below it, the folder itself is listed first alongside those books; it is marked only if selected. An unmarked folder with book files and no marked books below it is marked in place. Otherwise, initialization lets you choose Chinese or English directory names and select the folders and starter files to create. Existing items are omitted and never overwritten.

**新建一本书** on the welcome page uses the same flow. The system folder chooser can create a new folder. Open books appear as tabs in a single window (click **＋** in the tab bar to open another book or switch to one in iCloud or recent books); reopening an already-open book switches to its existing tab. The app restores open book tabs, document tabs and cursors on launch.

## Writing and navigation

| Action | Shortcut or location |
|---|---|
| Accept / dismiss ghost text | Tab / Esc; typing also dismisses it |
| Accept the first sentence | ⌘→ |
| Request a continuation | ⌥\ |
| New chapter, continuing the numbering | ⌘N, hover button or `⋯`/context menu in the chapter tree |
| New volume or nested level, with its first chapter | Hover button on the book row or `⋯`/context menu in the chapter tree |
| Rename the book (`title` in `.novel-helper/project.json`) | Double-click the book row, its `⋯` menu, or **文件 → 重命名书…** |
| Rename a chapter, level or lore entry | Its `⋯` or context menu |
| Move a chapter, level (with companions and buoys) or lore entry to Trash | Its `⋯` or context menu |
| Reveal a chapter, outline or lore item in Finder | Its `⋯` or context menu |
| Quick open | ⌘P |
| Find and replace in the current file | ⌘F |
| Literal, case-insensitive book search | ⌘⇧F; total count, first 200 matches, no book-wide replacement |
| Lore card / open lore file / open beside | ⌘I / F12 / ⌥F12 |
| Split / focus | ⌘\ / ⌃⌘F |
| Switch / cycle / close book tab | ⌘1–9 / ⌃Tab, ⌃⇧Tab / ⌘W |
| Toggle left sidebar | ⌘0 (left sections via sidebar header or **视图** menu) |
| Right sections / toggle right sidebar | ⌥⌘1–3 / ⌥⌘0 |
| Focus assistant / stop assistant | ⌘L / ⌘. |
| Settings | ⌘, |

The left sidebar edits chapters, outlines and lore. The right sidebar reads outlines and lore, and holds the assistant. Chapters, outlines and other files are edited as plain Markdown in tabs; lore entries keep the full document in the editor while hiding the frontmatter block behind a left-aligned header (read-only filename title with a **源码** / **表单** toggle on the right), a two-column property grid and a thin divider above the body, preserving undo history across mode switches (switching automatically to raw source when find or book search jumps to a match inside hidden frontmatter, and falling back to raw source untouched when frontmatter lacks a newline after its closing delimiter or cannot be rewritten losslessly). Font, size and optional current-line centering are configurable; colors follow the system. Focus mode hides application chrome and restores the previous sidebar state when toggled again. Esc remains available to dismiss ghost text.

Typing pauses save after one second; switching tabs, leaving the window and starting an assistant turn also save. Search, rename and moving items to the Trash save pending edits first. IME composition is respected. External changes reload clean documents; unsaved documents show a conflict with a diff and a choice of versions. Files retain their line endings. Unsupported encoding or mixed line endings stop editing. Chapters, levels (together with their outlines, summaries and buoy records) and lore entries can be moved to the macOS Trash after confirmation; there is no dragging or reorder interface.

See [`docs/ux.md`](docs/ux.md) for the complete behavior and [`docs/layout.html`](docs/layout.html) for the layout.

## Book files

```text
MyBook/
├── chapters/
│   └── Volume 1/
│       ├── Chapter 1.md
│       └── Chapter 2.md
├── outlines/
│   ├── book.md
│   ├── Volume 1.md
│   └── Volume 1/
│       └── Chapter 2.md
├── summaries/
│   └── Chapter 1.md
├── characters/
│   └── Lin.md
└── lore/
    └── Style.md
```

Recognized default folders:

- Chapters: `正文`, `章节`, `chapters`, `manuscript`.
- Outlines: `大纲`, `细纲`, `outline`, `outlines`.
- Summaries: `摘要`, `summary`, `summaries`.
- Lore: `设定`, `人物`, `角色`, `资料`, `世界观`, `lore`, `characters`, `worldbuilding`.

Both `.md` and `.txt` are supported. Each directory beneath the chapter root is a level; levels may nest without a fixed depth. A companion outline has the same name as its chapter or level. Prefer the matching hierarchy, but a shallower outline or summary also matches when unambiguous. The book outline is named `全书`, `总纲` or `book` by default. A missing outline does not block writing. Chapter paths sort naturally, including Arabic and Chinese numbers.

Lore entries use optional YAML frontmatter:

```markdown
---
name: Lin
aliases: [Xiaoman, Miss Lin]
type: Character
always: true
summary: A seventeen-year-old postal worker in the harbor town.
---
The entry's full text goes here.
```

Without `name`, the filename is the name. `aliases` also match mentions. `type` is an author-defined category; without it, the top-level folder supplies the group. `always` includes the entry with every request. `summary` replaces the body in context; otherwise the body is truncated to the configured entry budget. Names use longest matching and English word boundaries. Opening a lore entry shows its read-only filename title and a two-column property grid for `type` (a menu of all types in the book plus an input for a new type), `aliases` (removable pills with borderless **＋ 添加** input, Enter to add, and comma/顿号 paste splitting without duplicates), `always` (a toggle switch), `summary` (borderless wrapping text edited in place, kept single-line on disk with Enter ignored and pasted newlines turned into spaces) and other single-line string, boolean or string-list frontmatter fields above the body: every edit writes immediately to the underlying full document after IME composition ends, participating directly in **⌘Z** undo/redo, autosave and conflict handling (leaving empty absent fixed fields unwritten, switching between **表单** and **源码** in the title row without resetting undo history, switching to raw source when searching into hidden frontmatter, and showing raw source untouched whenever frontmatter lacks a newline after its closing delimiter or cannot be rewritten losslessly). Hovering a group in the left lore tree reveals **＋** to create an entry preselected to that group, while **＋ 新建条目** at the bottom preselects the open lore entry's type (or the first type); the new-entry dialog offers clickable type chips plus **＋ 新类型**, previews `建在 <folder>/<name>.md`, disables **新建** when the name is empty, duplicate or invalid, and opens the created entry. The lore context menu likewise changes only the selected frontmatter field.

Optional lore templates live in `.novel-helper/templates/`, named after a type, with `default.md` as the general template. Template fields are `{{name}}` and `{{type}}`.

## Outlines and buoys

Folders, files and headings in the outline directory form a graph. A file and its same-named folder represent the same node. A single leading `# Title` names the file rather than adding a plot node. The remaining headings become nodes in written order. Leaf nodes form the main sequence; files use natural name order.

A standalone line `→ Node title` (or `-> Node title`) adds a connection. Disambiguate with `path#Heading`, with or without the file extension, or use `#Heading` in the same file:

```markdown
## Cross the sea

The two travelers persuade the boatman to help.

→ Light the tower
→ Volume 2/Chapter 13#The boat returns
```

Each chapter has one or two buoys: inside one node, bridging from one to another, or following two in parallel. The right outline panel can place, advance, retreat or relocate them. The last active chapter remains the target while an outline file is being edited.

Buoys are stored in `.novel-helper/buoys/<chapter-path>.json`, with a history of marks; nothing is inserted into the manuscript. Short new chapters inherit the previous chapter's position or begin at their companion outline. By default, after 1,000 net new characters, the next continuation also checks whether the position should move one connected step. Set `position.updateChars` to `0` to disable automatic movement. Lost or uninitialized positions can be relocated. Renaming from the chapter tree moves companion files and rewrites buoy paths and node references together. File renaming uses hard links to avoid overwriting existing files. exFAT and some network volumes do not support them; on these volumes chapter renaming stops without changing files and the app explains why.

Shared companions, destination conflicts, case-only name changes and unreadable records stop the rename before anything moves. If an unexpected error interrupts the moves, the app reports completed and remaining operations and updates tabs to the paths that actually changed; it does not roll back.

Requests include always-on lore, the book and ancestor outlines, previous chapters (summaries when available), current buoy nodes and the next node, matching lore, and text around the cursor. Without buoys, the same-named chapter outline is used. The status bar and **续写** menu open read-only request and usage reports rendered as formatted Markdown.

## Settings

**⌘,** opens a 7-category settings window: **编辑器** (typography, headings, focus/scroll, input, word count and folder rules), **外观** (theme), **续写** (trigger, providers/models and context budgets), **助手** (ACP agent and snapshots), **用量** (daily limit and prices), **iCloud** (sync folder status), and **关于** (app info). Numbers and text edit in place. Arrays and objects use JSON in a small dialog; invalid JSON is not saved. Defaults are listed in [`src/shared/defaults.ts`](src/shared/defaults.ts). There is no `files.storyFolder` setting: the selected folder is the book root.

Providers include Anthropic, OpenAI, DeepSeek, Gemini and OpenAI-compatible endpoints. Each provider's API key is entered separately and never displayed. Custom endpoints use `openaiCompatible.baseUrl` and `openaiCompatible.model`; extra request fields use `extraRequestBody`.

`usage.prices` maps model IDs to USD prices per million tokens (`input`, `output`, `cacheRead`, `cacheWrite`). `usage.dailyLimitUsd` is an estimated daily limit: `0` means unlimited. Reaching the limit stops automatic requests; manually requested continuation remains available. Usage without known prices is marked unpriced rather than assumed free. Assistant usage (through a local ACP agent on desktop or your configured API provider on mobile) is also recorded in this ledger and shown in the status bar and usage report (for subscription sign-in, shown as a reference estimate converted at API prices rather than an actual charge), but it is excluded from `usage.dailyLimitUsd`, which only counts continuation and outline-position API requests.

All settings belong to the application. A book cannot change providers, endpoints, credentials, prices, limits or assistant commands.

## Assistant

On Mac desktop, the default assistant preset is Google Antigravity (`agy`), defaulting to `gemini-4-hydrogen` until you pick another model in the panel. Install and log in to the `agy` CLI locally (for example `~/.local/bin/agy`, running `agy acp --login` if needed); when resolving `agy`, the app skips macOS Antigravity IDE launcher symlinks (`Antigravity.app`). By default, **Antigravity 插件与 Hook** (`assistant.agyCustomizations`) is off so `agy` runs in a clean isolated environment under `<userData>/agy-gemini` without loading global `~/.gemini` plugins, hooks or memory; enable it to load your global Antigravity customizations. You can also switch `assistant.agent` to **Claude Code** (which requires Node.js 22+ and `npx` to start `@agentclientprotocol/claude-agent-acp`) or a custom ACP command. On iOS/iPadOS, the assistant uses the Single-API tool-calling loop defaulting to **Gemini** (`gemini-3.5-flash-lite`), with its API key configurable directly in **设置 → 助手**. Desktop ACP presets do not manage the agent's login or give it the continuation API key, and the login-shell PATH is loaded when the app starts.

The assistant receives the open file, cursor and selection. When the agent reports model or thought-level options through ACP, a button beside the send button opens a popover to switch the model and effort level and remembers each selection per agent (starting the agent in the background to read options the first time the panel is shown without cached options, ending any in-flight connection first if the agent is switched, and otherwise waiting until the first message), restoring the model before thought level on new or resumed sessions while keeping remembered values untouched if absent from the agent's current list. Permissions beyond permitted book operations appear as **允许这一次** or **不允许**; dot-folders (`.gemini`, `.agents`, `.claude`) and root-level agent instruction files (`GEMINI.md`, `AGENTS.md`, `CLAUDE.md`) require permission before editing. When using the Claude Code preset, its adapter also loads the book's `.claude` settings whose allow rules and hooks do not pass through the app's permission cards; inspect that directory before using someone else's book.

Every assistant turn has before/after snapshots, a file list, diffs and a way to revert the entire turn. Reverting writes restored files via same-directory temporary files before renaming, saves the current state first and can itself be undone. Assistant snapshot retention defaults to 50. Desktop ACP presets and custom agents are configured with `assistant.agent`, `assistant.agyCustomizations`, `assistant.command` and JSON `assistant.args`. Agent changes apply at its next start.

Manual edits also have timed snapshots under `snapshots/<book-id>/` in the application data directory (where `<book-id>` is the first 16 hex digits of the SHA-256 of the book's `realpath`, alongside `book.json` recording that real path): once the configured interval (`snapshots.intervalMinutes`, default `10`, `0` disables without scanning or holding a baseline; changing `0` to non-`0` baselines open books from that moment) has elapsed since the book's last snapshot of any kind, file saves and renames schedule a whole-book checkpoint in the background without waiting on the scan (notifying once in the top notice bar on failure), while subsequent book writes and assistant turn snapshots wait for any running baseline or timed scan to finish (retrying a failed baseline before the next write, notifying at most once until built); closing the book, closing the window or quitting also saves one if files changed since the last snapshot and flushes pending snapshots before exit (skipped while an assistant turn is running). Retention defaults to `100` (`snapshots.keep`), counted separately from assistant snapshots, with unchanged files deduplicated by content hash. **快照** in the top bar lists snapshots chronologically with per-file diffs and undoable point-in-time revert, while leaving any `.novel-helper/snapshots` inside the book unread, untouched and excluded from scans.

## Syncing across two Macs

- On one Mac, choose **存到 iCloud** from the book-name menu in the top bar (or **文件 → 存到 iCloud**). After confirmation, the app saves all open edits, covers the window with a blocking **正在存到 iCloud…** overlay until switching finishes or fails, and copies the book into `~/Library/Mobile Documents/com~apple~CloudDocs/hebi8L/<Folder>/` (recording each source file's path, size and modification time first, copying to `<Folder>.partial` while skipping `.git`, `node_modules` and legacy `.novel-helper/snapshots`, verifying every copied file byte-for-byte and rechecking that no source file changed, then exclusively `mkdir`-creating `<Folder>` before renaming `<Folder>.partial` onto it; aborting without touching any existing target and moving `.partial` to the Trash via `shell.trashItem` if the source changed during copy, the target appeared concurrently, or any step fails; refusing if there are unresolved conflicts, a running assistant turn, or an existing folder of the same name in iCloud). The original folder is left untouched; the app then replaces the current book tab in place with the iCloud copy, replaces the old path in **最近打开**, and shows a one-time notice at the top of the tab.
- On another Mac signed in to the same Apple Account, the welcome page lists folders under `hebi8L/` in **iCloud 里的书** (shown whenever at least one book folder exists, without deduplicating against **最近打开**, and watching the folder while the welcome page is open so newly synced books appear automatically); click a book to open it and keep writing. No iCloud UI is shown when `~/Library/Mobile Documents/com~apple~CloudDocs` does not exist, and **存到 iCloud** is hidden when the open book is already in iCloud Drive.
- In Finder, choose **Keep Downloaded** (**保留下载**) on the book folder so chapters stay downloaded on disk rather than cloud-only placeholders.
- Snapshots stay local on each Mac under its own application data directory and are never synced through iCloud. Saving a book to iCloud starts a new snapshot history under its new path; the old snapshots remain on that Mac's disk but are no longer visible in the UI.
- Conflict copies are only recognized for books inside iCloud Drive (`~/Library/Mobile Documents/`). Inside iCloud Drive, avoid naming a regular file `Name 2.md` alongside `Name.md`, as it will be treated as a conflict copy.
- When iCloud leaves a conflict copy (`<name> 2.md`, `<name> 3.md`… alongside `<name>.md` in the same folder), `.md` conflict copies do not participate in chapter numbering, sorting, context budgets or lore matching. Instead, they appear beneath the original file in the left chapter, outline and lore trees with a **冲突副本** badge, and the status bar shows **有 N 个冲突副本** (clicking opens the first one). Opening a conflict copy shows the diff against the original with confirmed **用副本替换原文** (verifying content hashes before and after saving a snapshot that includes the current original, refreshing the diff without replacing if a file just changed, refusing if the original exceeds 5 MB or cannot be snapshotted, and otherwise atomically writing the original and moving the copy to the Trash) and **删除副本** (verifying the copy's hash before moving it to the Trash via `shell.trashItem`), refusing with an explanation if either file has unsaved edits or an unresolved conflict in the editor. `.json` conflict copies under `.novel-helper/buoys/` and `.novel-helper/project.json` are ignored on read without errors or merging.

## Data and logs

- Manuscripts, lore and outlines stay in the selected book folder.
- `.novel-helper/project.json` marks the book and stores its optional `title` (falling back to the folder name); buoys and templates also live under `.novel-helper/`.
- Application settings, window state, shared usage records, per-book assistant conversations and per-book snapshots (`snapshots/<book-id>/`, with `book.json`) live under `~/Library/Application Support/Novel Helper` (preserved across the rename to `hebi8L`, along with the existing keychain item).
- API keys remain encrypted using macOS safe storage backed by the system keychain, in the application data directory.
- Logs are in the application's `logs/` directory. **帮助 → 打开日志** reveals it in Finder.

## License

[MIT](LICENSE). Bundled dependencies and their license texts are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Electron's distribution includes its own license files.
