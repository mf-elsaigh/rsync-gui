# RsyncGUI

A lightweight desktop frontend for `rsync` — built with **Tauri v2** (Rust backend) and a
vanilla HTML/CSS/JS frontend (no framework). Designed to stay responsive on huge transfers
(100k+ files) and to ship small.

## Features

- **Simple / Advanced modes.** Simple offers friendly presets (Copy/merge, Mirror, Update only)
  plus plain-language toggles. Advanced exposes the full rsync flag grid (Basic, Delete & Sync,
  Safety, Permissions & Time, Output, `--exclude`, `--bwlimit`).
- **Native folder pickers** for source and destination (Tauri dialog plugin).
- **Live command preview** — see the exact `rsync` command before running it.
- **Real-time progress** — progress bar plus speed / ETA / file count, parsed from
  `rsync --info=progress2`.
- **Start / Cancel** — Cancel kills the running rsync child process.
- **Bounded output log** — last 500 lines, collapsed by default.

## Why it stays responsive

The hang-prone parts of a naive rsync GUI are all handled in the Rust backend:

- **Throttled events.** Progress is flushed to the UI at most every 250 ms (never per output
  chunk), so the webview is never flooded.
- **Raw-byte stdout parsing.** rsync redraws the progress line with carriage returns (`\r`),
  not newlines, so stdout is read byte-by-byte and split on both `\r` and `\n`
  (`BufReader::read_line` alone would block).
- **Off-thread I/O.** `run_rsync` is an async command; all blocking work runs in
  `spawn_blocking`, so the UI thread never blocks during a transfer.
- **Bounded log.** The frontend keeps a 500-line ring buffer instead of growing the DOM.

## Project structure

```
RsyncGUI/
├── package.json              # Tauri CLI only
├── src/                      # frontend (static files)
│   ├── index.html
│   ├── styles.css
│   └── main.js               # options grid, modes, preview, event listeners
└── src-tauri/
    ├── Cargo.toml            # release profile tuned for size
    ├── tauri.conf.json       # bundle targets: deb + appimage
    ├── capabilities/default.json
    ├── icons/                # full generated icon set
    └── src/
        ├── main.rs           # thin binary entry
        └── lib.rs            # run_rsync + cancel commands, progress/log events
```

## Build

### 1. Linux system dependencies

Tauri renders via the system WebKitGTK.

**Debian / Ubuntu:**
```bash
sudo apt update
sudo apt install -y \
  libwebkit2gtk-4.1-dev \
  build-essential curl wget file \
  libxdo-dev libssl-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev \
  rsync
```

**Fedora:**
```bash
sudo dnf install -y webkit2gtk4.1-devel openssl-devel curl wget file \
  libappindicator-gtk3-devel librsvg2-devel rsync
sudo dnf group install -y "c-development"
```

**Arch:**
```bash
sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file \
  openssl libayatana-appindicator librsvg rsync
```

### 2. Rust toolchain

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
```

### 3. JS deps (Tauri CLI only)

```bash
cd RsyncGUI
npm install
```

### 4. Run in dev

```bash
npm run dev
```

### 5. Build a release

```bash
npm run build                 # builds both deb + appimage (per tauri.conf.json)
npx tauri build --bundles deb # deb only (faster)
```

**Outputs:**
- Raw binary: `src-tauri/target/release/rsync-gui` (~3.3 MB)
- deb: `src-tauri/target/release/bundle/deb/*.deb` (~1.4 MB) — **recommended for Debian/Ubuntu**
- AppImage: `src-tauri/target/release/bundle/appimage/*.AppImage` (~102 MB)

The AppImage is large because it bundles the WebKitGTK + GTK runtime so it runs anywhere.
The deb declares those as system dependencies instead, so it's far smaller — prefer the deb
unless you need a zero-dependency portable build.

Install the deb:
```bash
sudo dpkg -i src-tauri/target/release/bundle/deb/rsync-gui_*.deb
```

## Notes

- Commands are passed to `rsync` as an argument array — never through a shell — so there is no
  shell-injection surface. `--info=progress2` is always added internally.
- Backend unit test (covers the progress2 parser): `cd src-tauri && cargo test`.
- Regenerate the icon set from a 1024×1024 PNG: `npx tauri icon path/to/icon.png`.
```
