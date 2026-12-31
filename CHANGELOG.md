# Changelog

## [v2.0.10] - 2026-12-31

### Added
- A Changed files switch in Settings → General → Timeline. It is on by default; turn it off to hide the card under a reply that lists the files a run changed. (`1b91947`)

### Removed
- PiShift² no longer gives omp its `pishift-preview` skill. (`6364f09`)

## [v2.0.9] - 2026-12-29

### Added
- A preview build for x64 Linux (Ubuntu 22.04 or newer): extract the .tar.gz and run `./PiShiftSquared.sh`. It has no app update button, menu entry or admin restart. (`0458800`)
- On Linux, the Processes tab lists what each chat is running, and closing the app stops it. (`0458800`)

## [v2.0.8] - 2026-12-28

### Added
- Your NanoGPT balance, shown with the usage strip. It appears when omp holds a NanoGPT key. (`b66656d`)

### Fixed
- Claude's reply no longer ends up inside the thinking box. (`eb20cc9`)
- Hide thought popups now also keeps thinking closed for models that stream it as they think, such as DeepSeek. Press the Thinking row to read it. (`cb80634`)
- A message you steer with Enter no longer vanishes from the chat. (`2f973cf`)

## [v2.0.7] - 2026-12-28

### Added
- Ctrl+Shift+V in the composer attaches the copied text as a file, such as pasted-text-1.txt, instead of typing it into your message. (`d762177`)
- A Paste as file item in the composer right-click menu. (`d762177`)

### Changed
- Paste as plain text in that menu no longer has the Ctrl+Shift+V shortcut. Other text boxes still paste plain text with it. (`d762177`)

## [v2.0.6] - 2026-12-28

### Added
- A Message lines switch in Settings > General > Timeline hides the lines beside the chat. (`c85f01f`)
- Click the Changed files title to collapse its list of files, and click it again to open it. (`c85f01f`)

### Fixed
- Pasting or attaching an image no longer adds "Image1" to your message. The composer shows just its thumbnail, back at the larger size. (`c85f01f`)

## [v2.0.5] - 2026-12-27

### Added
- Annotate an image before you send it: hover its thumbnail and click the pencil to draw on it, drop numbered markers, or black out private details. (`a33a5d7`)
- Hand a chat off to a new one: type `/handoff`, with a focus if you like, or pick Hand off to New Chat from a chat's menu. omp writes a summary, a new chat opens from it and the old chat is left as it is. (`a33a5d7`)
- Side chat: open another chat in a side panel tab beside the one you are in, read it as it streams and reply to it. (`a33a5d7`)
- Keep or Undo each change in the Changed files card, and omp is told what you undid. Files that omp wrote whole now show their changes too. (`a33a5d7`)
- Live preview: the agent can show an HTML page or a localhost dev server in the side panel, which reloads as files change. (`a33a5d7`)
- A column of short lines beside the chat, one for each of your messages: hover to read its first line, click to jump to it. (`a33a5d7`)
- omp's guess at your next message shows as faint text in the empty composer when omp's predictions are on. Tab or the right arrow writes it in without sending it. (`a33a5d7`)

### Changed
- An attached image shows in your text as a small Image1, Image2 chip with its picture instead of `@filename`. Removing the chip or the thumbnail removes both, and the thumbnails are smaller. (`a33a5d7`)
- Timeline width is now a Chat width slider in Settings, in place of the three fixed widths. (`a33a5d7`)

### Fixed
- Updating omp from PiShift² updates the omp that PiShift² runs, even when another omp comes first on your PATH. (`a33a5d7`)

## [v2.0.4] - 2026-12-25

### Fixed
- A question from omp shows all of its text in the question box and in the Terminal panel, not only the last line above the answers. A long one shows a scrollbar. (`9b24db3`)

## [v2.0.3] - 2026-12-25

### Added
- PiShift² tells you when a newer PiShift² or omp is out: an Update button appears in the title bar (or under the sidebar tabs), and nothing installs until you pick it. Updating PiShift² restarts the app and stops running chats. (`6b4fc0e`)
- Home shows what your omp usage costs: cost and tokens per day, and the costliest models and projects, for the range you pick. Costs are list-price estimates and include subagents. (`e59ba6c`)
- Phone access: Settings > Pairing shows a QR code that opens your chats in your phone's browser on the same network. It is off until you switch it on, and you can remove paired devices at any time. (`be7e0c5`)

### Changed
- The ranges on Home now cover whole days, today included. (`e59ba6c`)

### Fixed
- File diffs fold open and shut like commands and thoughts. (`917f821`)
- Pair a device no longer stays on "Setting up remote access…" forever. (`be7e0c5`)

## [v2.0.2] - 2026-12-24

### Added
- Pin Browser, Terminal, Usage and the other New tab rows to the chat header, and drag the header icons into any order. (`e589cda`)
- Pin commands and skills to the chat header from the `/` menu and run them in one click, without losing what you have typed. (`e589cda`)

### Changed
- A chat in no project runs in a temporary folder and says No project, instead of running in the app's own folder. (`aa70169`)

### Fixed
- A folder you add as a project is listed under its own name, not filed under `C:` as a worktree. (`aa70169`)
- Projects and recent folders are ordered by when you last used them, and include folders you have added but not chatted in yet. (`aa70169`)

## [v2.0.1] - 2026-12-24

### Fixed
- Closing the app no longer leaves `omp.exe` and MCP servers (`node.exe`, `vp.exe`) running for up to 15 minutes. Ones your terminal omp is using are left alone. (`2016beb`)

## [v2.0.0] - 2026-12-24

### Added
- A running command is drawn the way omp's terminal draws it: `&&` chains, loops with their count and variable, how long each step took, the latest output and the time so far. It replaces the plain list of chain steps. (`d0dcef5`)
- The Terminal tab works in subagent chats. A running subagent updates live. A finished one is read from its transcript and left asleep. (`6e5de0d`)
- A message to a subagent gets its own card, "Talked to" and the name, instead of posing as a file you edited. (`3e805cc`)
- A slash command you send is boxed by name, so it stops looking like a typo. (`d0dcef5`)
- An X beside a new chat's project starts it in a temporary folder, in no project. (`d0dcef5`)
- Click the folder name in a chat's header to open the folder. The badge beside it still opens the details card. (`d0dcef5`)
- Right-click empty space in the sidebar list to reopen a closed chat. (`d0dcef5`)

### Changed
- Starting up no longer waits about 2 seconds for Windows to work out that nothing is listening yet. (`42701b0`)
- The subagent list says `high`, not `high (auto)`. (`ea5efaf`)

### Fixed
- A `/skill:` command no longer sits at Pending while omp is already running it. Reopened chats show what you typed instead of the whole skill file, and you can undo it. (`d0dcef5`)

## [v0.1.2] - 2026-12-23

### Fixed
- A fresh install now starts. v0.1.0 and v0.1.1 stopped at "The bridge to omp did not start" because the bridge wanted a web UI that the download does not contain and the app never uses. The robots had one on their own machine. The robots have been spoken to.

## [v0.1.1] - 2026-12-23

### Added
- A running chain of commands lists each one under the status line, with the current one marked. No more guessing which of your eleven `&&`s is stuck.
- Files that omp records as edited or written by a command get their own cards, diffs included, instead of hiding inside a wall of shell.
- "Hide thought popups" in the composer's `+` menu, for people who do not want to watch it think.
- A Windows setup exe (`6d8c2cf`). Added to v0.1.0 after release, listed here for the record.

### Changed
- The Terminal tab drops omp's input box and status line. You already have an input box. It is right there.

## [v0.1.0] - 2026-12-23

### Added
- A real Windows app, built from OpenCode's desktop app, running omp through a local bridge.
- omp's own terminal view in a side tab.
- A Processes tab with memory use and Stop. Closing the app cleans up after your agents, since they will not.
- A provider usage strip with a popup per provider, so you can watch your quota leave in real time.
- Plan mode with plan attachments, automatic chat names, undo and redo, and `/btw` follow-ups.

### Changed
- The `/` menu lists omp's commands, plus `/btw` and `/quota`. One `/compact` is enough.

### Removed
- OpenCode's provider, model, worktree and server settings, its updater and its terminal. Settings that do nothing are decoration.
