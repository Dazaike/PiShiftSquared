# Changelog

## [v0.1.2] - 2026-12-23

### Fixed
- A fresh install now starts. v0.1.0 and v0.1.1 stopped at "The bridge to omp did not start" because the bridge wanted a web UI that the download does not contain and the app never uses. The robots had one on their own machine. The robots have been spoken to.

## [v0.1.1] - 2026-12-23

Things you complained about, fixed the same day.

### Added
- A running chain of commands lists each one under the status line, with the current one marked. No more guessing which of your eleven `&&`s is stuck.
- Files that omp records as edited or written by a command get their own cards, diffs included, instead of hiding inside a wall of shell.
- "Hide thought popups" in the composer's `+` menu, for people who do not want to watch it think.
- A Windows setup exe (`6d8c2cf`). Added to v0.1.0 after release, listed here for the record.

### Changed
- The Terminal tab drops omp's input box and status line. You already have an input box. It is right there.

## [v0.1.0] - 2026-12-23

**A completely new rewrite, built on Rust.** The new and improved [PiShift](https://github.com/Dazaike/pishift), now squared. First release of this repository, so there is no earlier version to mock.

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
