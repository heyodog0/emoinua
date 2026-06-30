/* worker-emulator.js — main-thread handle to the emulation worker (M6).
 * Same surface as Emulator (init/loadROM/initAudio/start/stop/reset/setRunahead/
 * attachKeyboard/measureLatency/onhud) so ui.js can use either transparently.
 * Main thread does only input + frame pacing; the worker does everything else. */
import { AudioEngine } from './audio.js';
import { InputManager } from './input.js';
import { coreUrl } from './frontend.js';

export class WorkerEmulator {
  constructor(canvas) {
    this.canvas = canvas;
    this.mode = 'worker';
    this.worker = null;
    this.audio = null;
    this.runahead = 1;
    this.onhud = null;
    this.running = false;
    this._raf = 0;
    this.sampleRate = 32040;
    this.coreFps = 60.0988;
    this.im = new InputManager((id, v) => Atomics.store(this.input, id, v ? 1 : 0));
  }
  static supported() {
    return typeof Worker !== 'undefined'
      && typeof OffscreenCanvas !== 'undefined'
      && 'transferControlToOffscreen' in HTMLCanvasElement.prototype
      && AudioEngine.supported;
  }
  _once(type) {
    return new Promise((resolve) => {
      const h = (e) => { if (e.data && e.data.type === type) { this.worker.removeEventListener('message', h); resolve(e.data); } };
      this.worker.addEventListener('message', h);
    });
  }

  async init(coreName = 'snes9x') {
    this.coreName = coreName;
    this.audio = new AudioEngine();
    await this.audio.init(new URL('./audio-worklet.js', import.meta.url).href);
    this.ctrlSab = new SharedArrayBuffer(4);
    this.ctrl = new Int32Array(this.ctrlSab);            // [pending]
    this.inputSab = new SharedArrayBuffer(64);
    this.input = new Int32Array(this.inputSab);          // 16 buttons

    this.worker = new Worker(new URL('./emu-worker.js', import.meta.url), { type: 'module' });
    this.worker.addEventListener('message', (e) => {
      const d = e.data;
      if (d && d.type === 'stats' && this.onhud) this.onhud({ fps: d.fps, w: d.w, h: d.h, gp: this.im.gamepadConnected });
      if (d && d.type === 'error') console.error('[emu-worker]', d.msg);
    });
    // surface a worker boot/runtime failure instead of hanging forever on 'ready'
    const failed = new Promise((_, rej) => {
      this.worker.addEventListener('error', (e) =>
        rej(new Error('worker error: ' + (e.message || 'load failed') + ' @' + (e.filename || '?') + ':' + (e.lineno || 0))));
      this.worker.addEventListener('message', (e) => { if (e.data && e.data.type === 'error') rej(new Error(e.data.msg)); });
    });

    const off = this.canvas.transferControlToOffscreen();
    const ready = this._once('ready');
    this.worker.postMessage({
      type: 'init', canvas: off, ctxRate: this.audio.ctxRate, coreUrl: coreUrl(coreName),
      ctrlSab: this.ctrlSab, inputSab: this.inputSab,
      ringData: this.audio.ring.dataSab, ringIdx: this.audio.ring.idxSab, ringCap: this.audio.ring.cap
    }, [off]);
    await Promise.race([ready, failed]);
  }

  async initAudio() { return 'worklet'; }   // set up in init()

  async loadROM(bytes) {
    const loaded = this._once('loaded');
    const copy = bytes.slice();             // detachable copy to transfer
    this.worker.postMessage({ type: 'load', rom: copy.buffer, runahead: this.runahead }, [copy.buffer]);
    const d = await loaded;
    this.sampleRate = d.sampleRate; this.coreFps = d.fps || 60.0988;
    return { sampleRate: d.sampleRate, fps: this.coreFps };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.audio.resume();
    this.worker.postMessage({ type: 'start' });
    // Pace emulation to the core's fps via a wall-clock accumulator, so a 120/144 Hz
    // display doesn't run the game fast. rAF is only the heartbeat; how many emulated
    // frames are "due" is decided by elapsed time, not by refresh rate.
    const period = 1000 / (this.coreFps || 60.0988);
    let last = performance.now(), acc = 0;
    const tick = (now) => {
      if (!this.running) return;
      this.im.pollGamepad();                          // late gamepad sample -> input SAB
      acc += now - last; last = now;
      const due = Math.floor(acc / period);
      if (due > 0 && Atomics.load(this.ctrl, 0) === 0) {
        const n = Math.min(due, 4);                 // cap catch-up; clear the backlog
        acc -= due * period;
        Atomics.store(this.ctrl, 0, 1);
        this.worker.postMessage({ type: 'tick', frames: n });
      }
      if (acc > period * 8) acc = period * 8;        // clamp if the worker is busy
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }
  stop() { this.running = false; cancelAnimationFrame(this._raf); }
  reset() { this.worker.postMessage({ type: 'reset' }); }
  setRunahead(n) { this.runahead = Math.max(0, n | 0); this.worker.postMessage({ type: 'setRunahead', n: this.runahead }); }

  attachKeyboard(target = window) { this.im.attachKeyboard(target); }
  connectController() { return this.im.connectHID(); }

  measureLatency(buttonId = 0) {
    const p = this._once('measured').then((d) => d.result);
    this.worker.postMessage({ type: 'measure', buttonId });
    return p;
  }
}
