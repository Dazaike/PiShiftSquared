# PiShift²

`complete rewrite` `built on Rust` `objectively squared`

**A completely new rewrite, built on Rust.** That is the whole pitch. Everything else is us showing off.

This is the new and improved PiShift, now called PiShift². It was originally [PiShift](https://github.com/Dazaike/pishift), a terminal app in an Electron costume. We took the costume off and set it on fire. What is left is a native Rust window that does not ship a web browser to draw some text.

PiShift² is a desktop app for the [omp](https://github.com/can1357/oh-my-pi) coding agent, on Windows and, as a preview, on Linux. A small local bridge (TypeScript, run by Bun) talks to omp. Version 2.0.10.

## What it does

`features, not a roadmap`

- **Chats with omp.** Plan mode, thinking levels, subagents and background jobs. Watch it work instead of pretending you read the diff.
- **Terminal tab.** Draws your chat with omp's own terminal renderer, subagents included. We did not build a lookalike, because lookalikes are how you get lookalike bugs.
- **Live commands.** A running command shows its chain or loop, the step it is on, how long each one took and what it printed. No more staring at a spinner and hoping.
- **Processes tab.** Lists what every chat is running and how much memory it is eating, with a Stop button. Close the app and everything its agents started goes with it. Your orphaned `node.exe` collection ends here.
- **Spend on Home.** What your omp usage costs, by day, model and project. List-price estimates, so do not panic in front of the accountant.
- **Phone access.** Settings > Pairing shows a QR code; your phone's browser gets your chats over the same Wi-Fi. It is off until you turn it on, it is plain HTTP, and a paired phone can run commands on your PC, so pair your phone and not your flatmate's.
- **Update button.** Appears when a newer PiShift² or omp is out. Nothing installs itself.
- **The rest.** Provider usage and your NanoGPT balance in the sidebar, chat names that write themselves, undo and redo, reopening the chat you closed by accident, and a side tab for `/btw` questions.

## Requirements

`read this before opening an issue`

- Windows 10 or 11, 64-bit. Linux has [its own section](#linux-preview).
- omp, signed in to a model provider. Tested with 19.8.14.
- [Bun](https://bun.sh). Tested with 1.4.

## Run it

`idiot-proof`

1. Download `PiShiftSquared-2.0.10-Setup.exe` from the latest release.
2. Run it. It installs for your user, adds a PiShift² shortcut and opens the app.

The setup is not signed, so Windows may ask if you are sure. You are.

Allergic to installers? Take `PiShiftSquared-2.0.10-windows-x64.zip`, extract it and double-click `PiShiftSquared.cmd`. Not the `.exe` inside. That opens the app without the bridge, and then it has nobody to talk to.

## Linux (preview)

`no setup, no refunds`

x64, glibc 2.35 or newer (Ubuntu 22.04 and later), with omp and Bun installed. Download `PiShiftSquared-2.0.10-linux-x64.tar.gz` from the latest release, extract it and run `./PiShiftSquared.sh` in the `PiShiftSquared` folder. Not the binary beside it, for the same reason as on Windows. There is no app update button, menu entry or admin restart on Linux.

## Build it yourself

`for people who trust nobody`

You need the Rust toolchain named in `app/rust-toolchain.toml`.

```powershell
cd app
cargo build --profile dev-fast -p PiShiftSquared --no-default-features --features knobs
cd ..
powershell -ExecutionPolicy Bypass -File webchat/native.ps1 -Dev
```

The first build is long. Go outside.

Changed the bridge?

```powershell
bun install
bun run typecheck
bun run test
```

Packaging a release? The phone needs the web app, built into `webchat/ui-dist` first:

```powershell
pwsh app/scripts/web.ps1 -NoServe -Out "$PWD/webchat/ui-dist"
cargo build --manifest-path app/Cargo.toml --profile release-thin -p PiShiftSquared --no-default-features --features embed-plugins,knobs
python installer/package.py
```

## Credits

`we did not invent the wheel`

The app is built from [OpenCode](https://github.com/anomalyco/opencode)'s desktop app, used under the MIT License. PiShift² is not made or endorsed by Anomaly, and OpenCode is their trademark. Third-party notices are in `app/THIRD_PARTY_NOTICES.md`.

## License

MIT. See `LICENSE`. It is short. Read it.
