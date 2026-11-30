# LyricDisplay NDI™ Companion

Headless Electron application that broadcasts [LyricDisplay](https://github.com/PeterAlaks/lyric-display-app) output pages over [NDI®](https://ndi.video) for use in OBS, vMix, and other NDI-capable production software.

## How it works

1. The main LyricDisplay app launches this companion automatically. The first process is the **coordinator**: it serves the main app's IPC commands and aggregates telemetry.
2. For each enabled output the coordinator starts a **render worker**, which is the same executable run with `--render-worker`. Each worker is a separate Electron instance with its own GPU process, so heavy outputs render in parallel instead of queueing behind one software compositor thread. A worker that exits unexpectedly is restarted, up to 3 times per minute, without affecting other outputs.
3. A worker opens an invisible (offscreen) browser window that loads the same output page you see on screen. Chromium only paints when content changes; each paint is captured at an explicit 1.0 device scale.
4. Frames go through a latest-frame pump to [Grandi 2](https://www.npmjs.com/package/grandi) and the NDI SDK 6 runtime. NDI's video clock paces sends, the newest frame always wins, and the last frame is re-sent while a slide is static, so receivers that connect later still get a picture.
5. Chromium paints premultiplied alpha, but NDI's BGRA format is straight alpha, so each new frame is converted once before sending. Frames that stay fully opaque for a second are sent as BGRX, which lets NDI skip alpha encoding.
6. NDI receivers on the local network (OBS, vMix, Wirecast, etc.) pick up the streams with full transparency support.

## Installation

End users do **not** need to install this manually. The main LyricDisplay app downloads, installs, and manages the companion automatically from the NDI settings panel.

### For development

```bash
cd lyricdisplay-ndi
npm install
```

Development and packaging require Node.js 22.12 or newer. On Linux, install the Avahi client libraries and run `avahi-daemon` so NDI discovery can operate.

The companion is launched automatically by the main app during development. You can also run it standalone:

```bash
npx electron . --host 127.0.0.1 --port 9137 --app-url http://localhost:5173 --no-hash
```

## CLI options

| Flag | Default | Description |
|------|---------|-------------|
| `--host <ip>` | `127.0.0.1` | IPC server bind address |
| `--port <port>` | `9137` | IPC server port |
| `--app-url <url>` | `http://127.0.0.1:4000` | Base URL of the LyricDisplay backend |
| `--user-data-dir <path>` | `<appData>/LyricDisplay/NDI/User Data` | Managed Electron and Chromium state directory |
| `--no-hash` | _(hash routing)_ | Use path-based routing (for dev with Vite) |

The main LyricDisplay app supplies `--app-url` automatically, including a custom production server port selected under **Preferences → Advanced → Production Server Port**. Port 4000 is only the standalone fallback. When launching the companion manually, set `--app-url` to LyricDisplay's currently active URL.

## Building

```bash
npm run build
```

Produces a platform-specific `.zip` archive in `dist/` via electron-builder.

## Releasing

```bash
npm run release
```

Bumps the version, commits, tags, and pushes. GitHub Actions builds and uploads platform archives to the release.

## Architecture

```
src/
  main.js           – Electron entry point (coordinator or render worker mode)
  cli.js            – CLI parsing, worker launch arguments, output configuration
  settings.js       – Persistent settings (electron-store)
  ipc.js            – TCP JSON-line protocol server for the main app
  ipcProtocol.js    – Protocol helpers, including the coordinator/worker channel
  outputManager.js  – Coordinator: supervises one render worker per output
  renderWorker.js   – One output: offscreen window, paint capture, NDI sender
  framePipeline.js  – Latest-frame pump, straight-alpha conversion, BGRA/BGRX choice
  outputStats.js    – Cadence statistics, health warnings, telemetry aggregation
  ndiSender.js      – grandi NDI sender wrapper
```

Workers talk to the coordinator over a loopback socket authenticated with a per-launch token. Commands do not go over stdin because Electron's main-process stdin is not a usable pipe on Windows. When the coordinator exits, the socket closes and every worker shuts itself down. Worker launch arguments always use the `--switch=value` form, because Electron exits before running any JavaScript when a URL positional is followed by another positional.

`npm test` covers the pump, alpha conversion, telemetry, CLI, and protocol logic. The offscreen smoke test (`npm run test:offscreen`) checks real frame capture.

## Trademarks

NDI® is a registered trademark of Vizrt NDI AB. This project is not affiliated with or endorsed by Vizrt NDI AB. For more information about NDI, visit [ndi.video](https://ndi.video).

## License

This project is part of [LyricDisplay](https://github.com/PeterAlaks/lyric-display-app) and is licensed under the GNU General Public License, version 3 or later. See the main repository for full license details.
