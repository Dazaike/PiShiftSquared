# PiShift²

A Windows desktop app for the [omp](https://github.com/can1357/oh-my-pi) coding agent. Version 0.1.0.

PiShift² is a native app (Rust) that talks to a small local bridge (TypeScript, run by Bun), which runs omp.

## What it does

- Chats with omp, with plan mode, thinking levels, subagents and background jobs.
- A Terminal side tab that draws the chat with omp's own terminal renderer.
- A Processes tab listing what each chat is running, with memory use and a Stop button. Closing the app stops everything its agents started.
- Provider usage in the sidebar, chat names, undo and redo, and a side tab for `/btw` questions.

## Requirements

- Windows 10 or 11, 64-bit
- omp, signed in to a model provider (tested with 19.8.12)
- [Bun](https://bun.sh) (tested with 1.4)

## Run

1. Download `PiShiftSquared-0.1.0-windows-x64.zip` from the latest release and extract it.
2. Double-click `PiShiftSquared.cmd`.

The exe is not signed, so Windows may ask you to confirm the first start. Opening `PiShiftSquared.exe` on its own does not start the bridge.

## Build from source

Requires the Rust toolchain named in `app/rust-toolchain.toml`.

```powershell
cd app
cargo build --profile dev-fast -p PiShiftSquared --no-default-features --features knobs
cd ..
powershell -ExecutionPolicy Bypass -File webchat/native.ps1 -Dev
```

Bridge checks: `bun install`, `bun run typecheck`, `bun run test`.

## Credits

The app is built from [OpenCode](https://github.com/anomalyco/opencode)'s desktop app, used under the MIT License. PiShift² is not made or endorsed by Anomaly, and OpenCode is their trademark. Third-party notices: `app/THIRD_PARTY_NOTICES.md`.

## License

MIT. See `LICENSE`.
