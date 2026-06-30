# emoinua

**[▶ Play → emoinua.vercel.app](https://emoinua.vercel.app)**

Play any SNES game in any browser — nothing to install, low input lag, and a core that's fast *and* accurate. You bring your own ROM; it's read locally and **never uploaded**. Open a tab and you're playing.

It's a custom emulation loop (not a generic libretro embed): run-ahead to cut input lag, audio-driven rate control, and a worker/SharedArrayBuffer architecture. Three upstream cores, compiled to WebAssembly, on a one-click speed↔accuracy slider:

- **[snes9x](https://github.com/libretro/snes9x)** — fastest; runs on modest hardware.
- **[bsnes-mercury](https://github.com/libretro/bsnes-mercury)** — the *performance* bsnes (scanline PPU) in WASM: **~3.9× faster than the accuracy core**, still cycle-accurate on CPU/bus/IRQ timing, so special-chip games (SA-1, SuperFX, DSP) render correctly.
- **[bsnes-rewind](https://github.com/libretro/bsnes-jg)** — full accuracy (bsnes-jg).

All three run cooperative-threaded in WASM via a custom `emscripten_fiber` libco backend. Cores are third-party under their own licenses (snes9x non-commercial; bsnes GPL) — see **[CREDITS.md](./CREDITS.md)**.

## Use

Drop in a ROM once — it's remembered (IndexedDB, local) and auto-boots after. Resize with `−`/`+` (or `-` `=` `0`); the bar hides on request. Switch cores anytime. Controls: `Z`=B `X`=A `A`=Y `S`=X `Q`/`W`=L/R `Enter`=Start `Shift`=Select, arrows = D-pad; a gamepad works automatically.

## Develop

Run-ahead/threads/audio need cross-origin isolation (COOP/COEP), so use the dev server:

```bash
node serve.mjs            # http://localhost:8080
```

Rebuild a core (needs Emscripten in `build/`):

```bash
bash path-b/scripts/build-core.sh bsnes-mercury performance   # | balanced | accuracy | snes9x | bsnes-rewind
```

Compiled `path-b/core/*.{js,wasm}` are committed, so it deploys as a pure static site. The COOP/COEP headers in `vercel.json` (and `_headers` for Netlify/Cloudflare) are **required** — GitHub Pages can't set them and won't work.

## Legal

You supply your own ROM (local, never uploaded). No ROMs or romhack patches are committed. Bundled cores keep their own licenses — see [CREDITS.md](./CREDITS.md) and `licenses/`.
