# emoinua

**Play any SNES game in any browser, with nothing to install, less input lag, and a core that's fast *and* accurate.** No download, no accounts, no server. You bring your own ROM; it's read locally and **never uploaded**.

Open a tab and you're playing. Most browser emulators trade away either speed or accuracy and add noticeable input lag. emoinua is a custom emulation loop (not a generic libretro embed) built to feel right, even on modest hardware.

## Why it's different

- **Lower input lag.** A custom loop with **run-ahead** hides internal emulation latency, plus a low-latency present path and audio-driven rate control. The difference is obvious in anything twitchy — action games, platformers, speedruns.
- **Fast *and* accurate, on a slider.** One click picks your trade-off across the whole SNES library. emoinua bundles three upstream emulator cores, compiled to WebAssembly:
  - **[snes9x](https://github.com/libretro/snes9x)** — fastest; runs on modest hardware.
  - **[bsnes-mercury](https://github.com/libretro/bsnes-mercury)** — the historical *performance* bsnes (scanline PPU) ported to WASM: **~3.9× faster than the accuracy core** while keeping cycle-accurate CPU/bus/IRQ timing. Special-chip games (SA-1, SuperFX, DSP) and accuracy-sensitive titles render *correctly* and still run on modest hardware.
  - **[bsnes-rewind](https://github.com/libretro/bsnes-jg)** ([bsnes-jg](https://github.com/libretro/bsnes-jg)) — full accuracy.

  These are third-party cores under their own licenses (snes9x is non-commercial; the bsnes cores are GPL). Full attribution and license texts: **[CREDITS.md](./CREDITS.md)** and [`licenses/`](./licenses/).
- **Instant + shareable.** Pure static site behind a single link. Drop your ROM once and it's remembered in your browser (locally, never uploaded) — after that it just boots.
- **Yours stays yours.** ROMs are read with the File API and never leave the device. Nothing is hosted here but the player.

> **Kaizo is the stress test, not the scope.** Warpcade started as a player for Kaizo Super Mario World — the most latency- *and* accuracy-demanding way anyone plays SNES. If it nails frame-perfect kaizo, it nails everything else. It plays the entire SNES library.

## Use it

Drop in your ROM once — it's remembered (IndexedDB, local only) and auto-boots next time. Resize with the on-screen `−` / `+` (or `-` `=` `0` keys); the bar can be hidden. Switch cores anytime.

Controls: `Z`=B `X`=A `A`=Y `S`=X `Q`/`W`=L/R `Enter`=Start `Shift`=Select, arrows = D-pad. A plugged-in gamepad works automatically (WebHID for the lowest latency).

## How it works

All three bsnes-family cores are cooperative-threaded (libco) emulators compiled to WebAssembly via a custom **`emscripten_fiber`** backend, driven by a loop we own: run-ahead via state serialization, a worker-decoupled architecture over SharedArrayBuffer, and an AudioWorklet ring with dynamic rate control. The standout is **bsnes-mercury** — getting a cycle-accurate, cooperative-threaded emulator to run *fast* in the browser is the hard part; notes live in `path-b/core/` and the commit history.

## Run locally

Run-ahead, threads, and audio need **cross-origin isolation** (COOP/COEP), which a plain static server won't set. Use the included dev server:

```bash
node serve.mjs            # http://localhost:8080
```

On `localhost`, ROMs in a (gitignored) `rom_stuff/` auto-load for dev convenience — see `AUTO_ROMS` in `path-b/src/ui.js`. A deployed site never auto-fetches a ROM; you always supply your own.

## Rebuild the cores

Needs `build/emsdk` (Emscripten); the first run fetches the toolchain + core source.

```bash
bash path-b/scripts/build-core.sh snes9x
bash path-b/scripts/build-core.sh bsnes-mercury performance   # or balanced | accuracy
bash path-b/scripts/build-core.sh bsnes-rewind
```

Compiled `path-b/core/*.{js,wasm}` are committed so the static site deploys with **no build step**. Headless benchmark/diff harness: `path-b/scripts/build-node-harness.sh`.

## Deploy

The committed cores make this a pure static site. The COOP/COEP headers are **required** — without them SharedArrayBuffer is disabled and the worker cores break:

- **Vercel** — `vercel.json` sets the headers → `vercel --prod`.
- **Netlify / Cloudflare Pages** — via `_headers`.
- **GitHub Pages** — can't set headers → won't work.

## Legal

You supply your own ROM (read locally, never uploaded). No ROMs or romhack patches are committed (`.sfc`/`.smc`/`.bps`/`rom_stuff/` are gitignored). Bundled emulator cores keep their own licenses — see [CREDITS.md](./CREDITS.md) and `licenses/`. Note: **snes9x is non-commercial**; the **bsnes cores are GPL**. Don't monetize while shipping snes9x.

## Layout

| Path | What |
| --- | --- |
| `path-b/` | the player — `index.html`, `src/` (loop, audio, input, ui), `core/` (cores + C shim/driver), `scripts/` (build) |
| `path-a/` | older EmulatorJS baseline, kept for comparison |
| `rom-patcher-js/` | dependency-free BPS/IPS/UPS patcher |
| `serve.mjs` | zero-dep dev server (COOP/COEP) |
| `vercel.json`, `_headers` | cross-origin isolation headers |
| `licenses/`, `CREDITS.md` | third-party core licenses & attribution |
| `build/` | Emscripten + core source (gitignored) |
