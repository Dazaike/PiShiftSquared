# Changelog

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
