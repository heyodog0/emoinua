/* frontend.js — custom libretro frontend (Path B, milestone M2).
 * Owns the loop: loads the Snes9x WASM core, runs frames, blits video,
 * plays audio, and feeds input. This is the foundation the §3 latency
 * techniques (run-ahead, low-latency present, rate control) build on.  */
import { AudioEngine, RateController } from './audio.js';
import { measureLatency } from './measure.js';
import { InputManager, PAD } from './input.js';

export { PAD };

// core name -> module file (built by build-core.sh)
export const CORE_FILES = { 'snes9x': 'snes9x.js', 'bsnes-rewind': 'bsnes-rewind.js' };
export function coreUrl(name) {
  return new URL('../core/' + (CORE_FILES[name] || 'snes9x.js'), import.meta.url).href;
}

export class Emulator {
  constructor(canvas) {
    this.canvas = canvas;
    this.mode = 'main';
    // desynchronized: bypass the compositor where possible (lower present latency, §3.2)
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.ctx.imageSmoothingEnabled = false;
    this.M = null;
    this.fn = {};
    this.romPtr = 0;
    this.running = false;
    // run-ahead (§3.1): emulate N extra frames and roll back, shaving SMW's
    // internal input lag. statePtr is a reusable save-state buffer in wasm heap.
    this.runahead = 1;
    this.statePtr = 0;
    this.stateSize = 0;
    this.imageData = null;
    this.iw = 0; this.ih = 0;
    this.input = new Int8Array(16);     // current button state, port 0
    this.im = new InputManager((id, v) => { this.input[id] = v; });
    this.audioEngine = null;     // worklet path (M3)
    this.rate = null;            // RateController
    this.audioMode = 'none';
    this.audioCtx = null;        // fallback scheduler path
    this.playhead = 0;
    this.sampleRate = 32040;
    this.coreFps = 60.0988;
    this._raf = 0;
    this._frames = 0; this._fpsT = 0; this.fps = 0;
    this.onhud = null;                  // optional callback({fps,w,h})
  }

  async init(coreName = 'snes9x') {
    this.coreName = coreName;
    const factory = (await import(coreUrl(coreName))).default;
    const M = await factory();
    this.M = M;
    const cw = (name, ret, args) => M.cwrap(name, ret, args);
    this.fn = {
      init: cw('core_init', null, []),
      loadRom: cw('core_load_rom', 'number', ['number', 'number']),
      run: cw('core_run', null, []),
      reset: cw('core_reset', null, []),
      vw: cw('core_video_w', 'number', []),
      vh: cw('core_video_h', 'number', []),
      vptr: cw('core_video_ptr', 'number', []),
      aptr: cw('core_audio_ptr', 'number', []),
      alen: cw('core_audio_len', 'number', []),
      srate: cw('core_sample_rate', 'number', []),
      cfps: cw('core_fps', 'number', []),
      setInput: cw('core_set_input', null, ['number', 'number', 'number']),
      ssize: cw('core_serialize_size', 'number', []),
      ser: cw('core_serialize', 'number', ['number', 'number']),
      unser: cw('core_unserialize', 'number', ['number', 'number'])
    };
    this.fn.init();
  }

  loadROM(bytes) {
    const M = this.M;
    if (this.romPtr) { M._free(this.romPtr); this.romPtr = 0; }
    this.romPtr = M._malloc(bytes.length);
    M.HEAPU8.set(bytes, this.romPtr);
    const ok = this.fn.loadRom(this.romPtr, bytes.length);
    if (!ok) throw new Error('Core rejected the ROM (retro_load_game failed).');
    this.sampleRate = this.fn.srate() || 32040;
    this.coreFps = this.fn.cfps() || 60.0988;
    this._ensureState();
    return { sampleRate: this.sampleRate, fps: this.coreFps };
  }

  /* ---- save-state (run-ahead) ---- */
  _ensureState() {
    const size = this.fn.ssize();
    if (size > this.stateSize) {
      if (this.statePtr) this.M._free(this.statePtr);
      this.statePtr = this.M._malloc(size);
      this.stateSize = size;
    }
    return size;
  }
  _save() { return this.statePtr && this.fn.ser(this.statePtr, this.stateSize) === 1; }
  _load() { return this.statePtr && this.fn.unser(this.statePtr, this.stateSize) === 1; }
  setRunahead(n) { this.runahead = Math.max(0, n | 0); }

  /* ---- input (keyboard + gamepad + WebHID via InputManager) ---- */
  attachKeyboard(target = window) { this.im.attachKeyboard(target); }
  connectController() { return this.im.connectHID(); }
  _pumpInput() {
    for (let id = 0; id < 16; id++) this.fn.setInput(0, id, this.input[id]);
  }

  /* ---- audio ---- */
  // Worklet + dynamic rate control (§3.3) when cross-origin isolated; otherwise a
  // simple scheduled-buffer fallback so it still plays single-threaded.
  async initAudio() {
    if (this.audioMode !== 'none') return this.audioMode;
    if (AudioEngine.supported) {
      this.audioEngine = new AudioEngine();
      await this.audioEngine.init(new URL('./audio-worklet.js', import.meta.url).href);
      this.audioEngine.resume();
      this.rate = new RateController(this.sampleRate, this.audioEngine.ctxRate);
      this.audioMode = 'worklet';
    } else {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AC();
      this.playhead = this.audioCtx.currentTime + 0.05;
      this.audioMode = 'fallback';
    }
    return this.audioMode;
  }
  _flushAudio() {
    const len = this.fn.alen();          // interleaved s16 count
    if (len <= 0) return;
    const ptr = this.fn.aptr();
    const s16 = this.M.HEAP16.subarray(ptr >> 1, (ptr >> 1) + len);
    const frames = len >> 1;
    if (this.audioMode === 'worklet') {
      this.rate.push(s16, frames, this.audioEngine.ring);
      return;
    }
    if (!this.audioCtx) return;
    const buf = this.audioCtx.createBuffer(2, frames, this.sampleRate);
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    for (let i = 0; i < frames; i++) { L[i] = s16[2 * i] / 32768; R[i] = s16[2 * i + 1] / 32768; }
    const node = this.audioCtx.createBufferSource();
    node.buffer = buf; node.connect(this.audioCtx.destination);
    const now = this.audioCtx.currentTime;
    if (this.playhead < now) this.playhead = now + 0.02;   // recover from underrun
    node.start(this.playhead);
    this.playhead += frames / this.sampleRate;
  }

  /* ---- video ---- */
  _present() {
    const w = this.fn.vw(), h = this.fn.vh();
    if (w === 0 || h === 0) return;
    if (w !== this.iw || h !== this.ih) {
      this.iw = w; this.ih = h;
      this.canvas.width = w; this.canvas.height = h;
      this.imageData = this.ctx.createImageData(w, h);
    }
    const ptr = this.fn.vptr();
    const src = this.M.HEAPU8.subarray(ptr, ptr + w * h * 4);
    this.imageData.data.set(src);
    this.ctx.putImageData(this.imageData, 0, 0);
  }

  /* ---- one emulated frame; present only the displayed one (run-ahead) ---- */
  _frame(present) {
    this._pumpInput();          // sample input as late as possible (§3.5)
    this.fn.run();              // advance the real timeline by one frame
    this._flushAudio();         // audio for every advanced frame
    if (!present) return;       // intermediate catch-up frame: don't present / run-ahead

    if (this.runahead > 0 && this._save()) {
      for (let i = 0; i < this.runahead; i++) this.fn.run();   // peek N frames ahead
      this._present();          // show the future frame -> input appears sooner
      this._load();             // roll back to the real timeline
    } else {
      this._present();
    }
  }

  /* ---- loop: pace emulation to the core's fps, independent of display refresh ---- */
  start() {
    if (this.running) return;
    if (this.audioMode === 'worklet') this.audioEngine.resume();
    else if (this.audioCtx && this.audioCtx.state === 'suspended') this.audioCtx.resume();
    this.running = true;
    const period = 1000 / (this.coreFps || 60.0988);   // ms per emulated frame
    this._fpsT = this._last = performance.now();
    this._acc = 0;
    const tick = (t) => {
      if (!this.running) return;
      this.im.pollGamepad();                                  // late gamepad sample
      this._acc += t - this._last; this._last = t;
      if (this._acc > period * 8) this._acc = period * 8;     // clamp (avoid spiral)
      let due = Math.floor(this._acc / period);
      if (due > 4) due = 4;                                   // cap catch-up per rAF
      for (let i = 0; i < due; i++) { this._acc -= period; this._frame(i === due - 1); this._frames++; }
      if (t - this._fpsT >= 500) {
        this.fps = Math.round((this._frames * 1000) / (t - this._fpsT));
        this._frames = 0; this._fpsT = t;
        if (this.onhud) this.onhud({ fps: this.fps, w: this.iw, h: this.ih, gp: this.im.gamepadConnected });
      }
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }
  stop() { this.running = false; cancelAnimationFrame(this._raf); }
  reset() { this.fn.reset(); }

  /* ---- latency measurement (§3.7): pause, measure invisibly, resume ---- */
  measureLatency(buttonId = PAD.B) {
    const wasRunning = this.running;
    if (wasRunning) this.stop();
    const r = measureLatency(this.M, this.fn, buttonId);
    if (wasRunning) this.start();
    return r;
  }
}
