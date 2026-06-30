/* bsnes-worker.js — runs bsnes-rewind's blocking main() loop on a dedicated worker.
 * Receives SABs + a shared framebuffer (setup), then the ROM (which starts main()).
 * Once main() loops it blocks this worker's event loop, so everything after is
 * done via SAB globals + EM_JS from inside bsnes_driver.c. */
import { RateController } from './audio.js';
import { AudioRing } from './ringbuffer.js';

// Core module is chosen at setup (bsnes-rewind = bsnes-jg accuracy, or
// bsnes-mercury = scanline-PPU performance). Both use the identical driver,
// exports (_main/_malloc/_free) and SAB protocol, so they're interchangeable here.
let started = false;
let coreFile = 'bsnes-rewind.js';
onmessage = async (e) => {
  const d = e.data;
  if (d.type === 'setup') {
    if (d.core) coreFile = d.core;
    globalThis.__fb = new Uint8Array(d.fbSab);              // shared framebuffer; main thread blits it
    globalThis.__input = new Int32Array(d.inputSab);
    globalThis.__stats = new Int32Array(d.statsSab);
    globalThis.__pace = new Int32Array(d.paceSab);
    globalThis.__ctrl = new Int32Array(d.ctrlSab);          // [runahead, reset]
    globalThis.__ring = AudioRing.fromShared(d.ringData, d.ringIdx, d.ringCap);
    globalThis.__ctxRate = d.ctxRate;
    globalThis.__RateController = RateController;            // driver instantiates post-load (needs core rate)
  } else if (d.type === 'rom') {
    globalThis.__rom = new Uint8Array(d.rom);
    if (!started) {
      started = true;
      try {
        const { default: Core } = await import(new URL('../core/' + coreFile, import.meta.url));
        await Core();
      } catch (err) { postMessage({ type: 'error', msg: String(err && err.stack || err) }); }
    }
  }
};
