/* bsnes-emulator.js — main-thread handle for the bsnes-rewind worker.
 * Unlike WorkerEmulator (snes9x, tick-driven), bsnes-rewind runs its own blocking
 * loop in the worker (fibers require main()-driving). So here the main thread only:
 *   - sets up SABs + OffscreenCanvas + the AudioWorklet ring,
 *   - feeds input (InputManager -> input SAB) and control (run-ahead/reset -> ctrl SAB),
 *   - reads the frame counter from a stats SAB to drive the HUD.
 * API matches Emulator so ui.js can use it interchangeably. */
import { AudioEngine } from './audio.js';
import { InputManager } from './input.js';

export class BsnesEmulator {
  constructor(canvas) {
    this.canvas = canvas;
    this.mode = 'bsnes';
    this.core = 'bsnes-rewind';        // set in init(core); selects the worker's core module
    this.worker = null;
    this.audio = null;
    this.runahead = 1;   // viable now (fiber-snapshot serialize): ~60fps w/ run-ahead on capable machines
    this.onhud = null;
    this.running = false;
    this._raf = 0;
    this.sampleRate = 32040;
    this.coreFps = 60.0988;
  }
  static supported() {
    return typeof Worker !== 'undefined'
      && typeof SharedArrayBuffer !== 'undefined'   // needs cross-origin isolation (COOP/COEP)
      && AudioEngine.supported;
  }

  async init(core = 'bsnes-rewind') {
    this.core = core;
    this.mode = core;                  // shown in the HUD
    // Run-ahead works on BOTH cores. bsnes-rewind uses the fiber-snapshot serialize;
    // mercury (higan v094) never memcpys the cothread stack (it serializes via a
    // canonical suspend point), so its native serialize round-trips correctly under
    // emscripten_fiber with no patch — verified bit-exact (round_trip=MATCH).
    this.audio = new AudioEngine();
    await this.audio.init(new URL('./audio-worklet.js', import.meta.url).href);
    this.inputSab = new SharedArrayBuffer(64); this.input = new Int32Array(this.inputSab);
    this.statsSab = new SharedArrayBuffer(16); this.stats = new Int32Array(this.statsSab); // [frameSeq,w,h]
    this.paceSab = new SharedArrayBuffer(4);
    this.ctrlSab = new SharedArrayBuffer(8); this.ctrl = new Int32Array(this.ctrlSab);      // [runahead,reset]
    this.fbSab = new SharedArrayBuffer(512 * 512 * 4);      // shared RGBA frame (covers 512x480 interlaced)
    this.fb = new Uint8Array(this.fbSab);
    this.im = new InputManager((id, v) => Atomics.store(this.input, id, v ? 1 : 0));

    // Display stays on the MAIN thread: the worker's blocking loop can't composite
    // a transferred OffscreenCanvas, so the worker writes frames to fbSab and we
    // blit them here in start()'s rAF loop.
    this._ctx = this.canvas.getContext('2d', { alpha: false });
    this._ctx.imageSmoothingEnabled = false;
    this._seq = 0; this._iw = 0; this._ih = 0; this._img = null;

    this.worker = new Worker(new URL('./bsnes-worker.js', import.meta.url), { type: 'module' });
    this.worker.addEventListener('message', (e) => { if (e.data && e.data.type === 'error') console.error('[bsnes-worker]', e.data.msg); });
    this.worker.addEventListener('error', (e) => console.error('[bsnes-worker]', e.message, e.filename, e.lineno));

    this.worker.postMessage({
      type: 'setup', core: this.core + '.js', fbSab: this.fbSab, ctxRate: this.audio.ctxRate,
      inputSab: this.inputSab, statsSab: this.statsSab, paceSab: this.paceSab, ctrlSab: this.ctrlSab,
      ringData: this.audio.ring.dataSab, ringIdx: this.audio.ring.idxSab, ringCap: this.audio.ring.cap
    });
  }

  _blit() {
    const seq = Atomics.load(this.stats, 0);
    if (seq === this._seq) return;                          // no new frame
    this._seq = seq;
    const w = Atomics.load(this.stats, 1), h = Atomics.load(this.stats, 2);
    if (!w || !h) return;
    if (w !== this._iw || h !== this._ih) {
      this.canvas.width = w; this.canvas.height = h;
      this._img = this._ctx.createImageData(w, h); this._iw = w; this._ih = h;
    }
    this._img.data.set(this.fb.subarray(0, w * h * 4));
    this._ctx.putImageData(this._img, 0, 0);
  }

  async initAudio() { return 'worklet'; }   // set up in init()

  async loadROM(bytes) {
    const copy = bytes.slice();
    this.worker.postMessage({ type: 'rom', rom: copy.buffer }, [copy.buffer]);  // triggers the worker's main() loop
    return { sampleRate: this.sampleRate, fps: this.coreFps };
  }

  start() {
    if (this.running) return;
    this.running = true;
    Atomics.store(this.ctrl, 0, this.runahead);   // push default run-ahead to the driver
    this.audio.resume();
    let last = 0, lastT = performance.now();
    const tick = (t) => {
      if (!this.running) return;
      this._blit();                                           // draw newest frame from fbSab
      this.im.pollGamepad();                                  // -> input SAB
      if (t - lastT >= 500) {                                 // HUD from stats SAB
        const frames = Atomics.load(this.stats, 0);
        const fps = Math.round((frames - last) * 1000 / (t - lastT));
        last = frames; lastT = t;
        if (this.onhud) this.onhud({ fps, w: Atomics.load(this.stats, 1), h: Atomics.load(this.stats, 2), gp: this.im.gamepadConnected });
      }
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }
  stop() { this.running = false; cancelAnimationFrame(this._raf); }
  reset() { Atomics.store(this.ctrl, 1, 1); }
  setRunahead(n) { this.runahead = Math.max(0, n | 0); Atomics.store(this.ctrl, 0, this.runahead); }
  attachKeyboard(target = window) { this.im.attachKeyboard(target); }
  connectController() { return this.im.connectHID(); }
  measureLatency() { return Promise.resolve({ frames: -1, note: 'n/a in bsnes worker mode' }); }
}
