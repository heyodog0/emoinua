# Credits & licenses

This project bundles, as compiled WebAssembly, third-party SNES emulator cores.
Each remains under its own license; full texts are in [`licenses/`](./licenses/).

| Core (in-app name) | Upstream | License | Notes |
|---|---|---|---|
| **snes9x** | [libretro/snes9x](https://github.com/libretro/snes9x) | Snes9x license ([text](./licenses/snes9x-LICENSE.txt)) | **Non-commercial.** Free to use/redistribute non-commercially; selling or commercial use needs the authors' permission. |
| **bsnes-mercury** (performance / scanline PPU) | [libretro/bsnes-mercury](https://github.com/libretro/bsnes-mercury) | GPLv3 ([text](./licenses/bsnes-mercury-LICENSE.txt)) | higan v094 fork; the historical fast bsnes profile. |
| **bsnes-rewind** (bsnes-jg, accuracy) | [libretro/bsnes-jg](https://github.com/libretro/bsnes-jg) | GPL ([text](./licenses/bsnes-jg-COPYING.txt)) | |

## GPL corresponding source

The committed `path-b/core/*.wasm` for the bsnes cores are GPL works. The
corresponding source is: the **upstream repositories above**, plus this repo's
modifications and build inputs —
[`path-b/core/core_shim.c`](./path-b/core/core_shim.c),
[`bsnes_driver.c`](./path-b/core/bsnes_driver.c),
[`libco_emscripten.c`](./path-b/core/libco_emscripten.c),
[`path-b/scripts/patch-bsnes.py`](./path-b/scripts/patch-bsnes.py) —
built with [`path-b/scripts/build-core.sh`](./path-b/scripts/build-core.sh).

## Other

- ROM patcher: a vendored, dependency-free BPS/IPS/UPS implementation
  (`rom-patcher-js/RomPatcher.js`).
- **No game ROMs or romhack patches are included.** Users supply their own ROM,
  read locally in the browser and never uploaded.

If you redistribute the compiled cores, keep the license texts in `licenses/`
alongside them.
