# rsync GUI (Tauri)

Lightweight desktop frontend for `rsync` — Rust backend, vanilla HTML/CSS/JS, no frontend framework.

## Project structure

```
rsync-gui/
├── package.json              # just the Tauri CLI
├── src/                      # frontend (served as static files)
│   ├── index.html
│   ├── styles.css
│   └── main.js
└── src-tauri/
    ├── Cargo.toml            # release profile tuned for size
    ├── build.rs
    ├── tauri.conf.json
    ├── capabilities/default.json
    ├── icons/icon.png
    └── src/
        ├── main.rs           # thin binary entry
        └── lib.rs            # run_rsync command + progress/log events
```

## 1. Linux system dependencies

Tauri renders via the system WebKitGTK. On Debian/Ubuntu:

```bash
sudo apt update
sudo apt install -y \
  libwebkit2gtk-4.1-dev \
  build-essential curl wget file \
  libxdo-dev \
  libssl-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev \
  rsync
```

Fedora:

```bash
sudo dnf install -y webkit2gtk4.1-devel openssl-devel curl wget file \
  libappindicator-gtk3-devel librsvg2-devel rsync
sudo dnf group install -y "c-development"
```

Arch:

```bash
sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file \
  openssl libayatana-appindicator librsvg rsync
```

## 2. Rust toolchain

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"
```

## 3. Install the project's JS deps (Tauri CLI only)

```bash
cd rsync-gui
npm install
```

## 4. Run in dev

```bash
npm run dev
```

## 5. Build the release binary + AppImage

```bash
npm run build
```

Outputs:
- Binary: `src-tauri/target/release/rsync-gui`
- AppImage: `src-tauri/target/release/bundle/appimage/*.AppImage`

## Notes

- Commands are passed to `rsync` as an argument array — never through a shell — so there is no shell-injection surface.
- Progress is parsed from `rsync --info=progress2` stdout in Rust and pushed to the UI via Tauri `progress`/`log` events.
- The included `icon.png` is a 32×32 placeholder; replace with your own and run
  `npx tauri icon path/to/icon.png` to generate the full icon set.
- Backend unit test: `cd src-tauri && cargo test` (covers the percent parser).
```
