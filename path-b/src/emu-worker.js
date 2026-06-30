/* emu-worker.js — the emulation core + loop, off the main thread (§3.4).
 * Presents directly to a transferred OffscreenCanvas, resamples audio into the
 * shared ring, and reads input from a shared array. The main thread only paces
 * frames (one "tick" per display refresh) and writes input. */
import { RateController } from './audio.js';
import { AudioRing } from './ringbuffer.js';
import { measureLatency } from './measure.js';

let M = null, fn = null, ctx = null, imageData = null;
let iw = 0, ih = 0;
let romPtr = 0, statePtr = 0, stateSize = 0;
let runahead = 1, sampleRate = 32040, ctxRate = 48000;
let ring = null, rate = null, ctrl = null, input = null;
let running = false, frames = 0, fpsT = 0;

function cwrapAll() {
  const cw = (n, r, a) => M.cwrap(n, r, a);
  fn = {
    init: cw('core_init', null, []), loadRom: cw('core_load_rom', 'number', ['number', 'number']),
    run: cw('core_run', null, []), reset: cw('core_reset', null, []),
    vw: cw('core_video_w', 'number', []), vh: cw('core_video_h', 'number', []), vptr: cw('core_video_ptr', 'number', []),
    aptr: cw('core_audio_ptr', 'number', []), alen: cw('core_audio_len', 'number', []),
    srate: cw('core_sample_rate', 'number', []), cfps: cw('core_fps', 'number', []),
    setInput: cw('core_set_input', null, ['number', 'number', 'number']),
    ssize: cw('core_serialize_size', 'number', []), ser: cw('core_serialize', 'number', ['number', 'number']),
    unser: cw('core_unserialize', 'number', ['number', 'number'])
  };
}
function ensureState() {
  const s = fn.ssize();
  if (s > stateSize) { if (statePtr) M._free(statePtr); statePtr = M._malloc(s); stateSize = s; }
}
function present() {
  const w = fn.vw(), h = fn.vh();
  if (!w || !h) return;
  if (w !== iw || h !== ih) { iw = w; ih = h; ctx.canvas.width = w; ctx.canvas.height = h; imageData = ctx.createImageData(w, h); }
  const p = fn.vptr();
  imageData.data.set(M.HEAPU8.subarray(p, p + w * h * 4));
  ctx.putImageData(imageData, 0, 0);
}
function flushAudio() {
  const len = fn.alen();
  if (len <= 0 || !rate) return;
  const p = fn.aptr();
  rate.push(M.HEAP16.subarray(p >> 1, (p >> 1) + len), len >> 1, ring);
}
function doFrame(present_) {
  for (let id = 0; id < 16; id++) fn.setInput(0, id, Atomics.load(input, id)); // late input sample
  fn.run();
  flushAudio();
  if (present_) {
    if (runahead > 0 && fn.ser(statePtr, stateSize) === 1) {
      for (let i = 0; i < runahead; i++) fn.run();
      present();
      fn.unser(statePtr, stateSize);
    } else {
      present();
    }
  }
  frames++;
  const t = performance.now();
  if (t - fpsT >= 500) { postMessage({ type: 'stats', fps: Math.round(frames * 1000 / (t - fpsT)), w: iw, h: ih }); frames = 0; fpsT = t; }
}

onmessage = (e) => {
  const d = e.data;
  switch (d.type) {
    case 'init':
      ctxRate = d.ctxRate || 48000;
      ctrl = new Int32Array(d.ctrlSab);
      input = new Int32Array(d.inputSab);
      ring = AudioRing.fromShared(d.ringData, d.ringIdx, d.ringCap);
      ctx = d.canvas.getContext('2d', { alpha: false, desynchronized: true });
      ctx.imageSmoothingEnabled = false;
      import(d.coreUrl).then((m) => m.default()).then((mod) => {
        M = mod; cwrapAll(); fn.init(); postMessage({ type: 'ready' });
      }).catch((err) => postMessage({ type: 'error', msg: 'core load: ' + (err && err.message || err) }));
      break;
    case 'load': {
      const bytes = new Uint8Array(d.rom);
      if (romPtr) M._free(romPtr);
      romPtr = M._malloc(bytes.length);
      M.HEAPU8.set(bytes, romPtr);
      if (!fn.loadRom(romPtr, bytes.length)) { postMessage({ type: 'error', msg: 'core rejected ROM' }); break; }
      sampleRate = fn.srate() || 32040;
      ensureState();
      rate = new RateController(sampleRate, ctxRate);
      runahead = d.runahead ?? 1;
      postMessage({ type: 'loaded', sampleRate, fps: fn.cfps() });
      break;
    }
    case 'start': running = true; fpsT = performance.now(); break;
    case 'tick': {                                  // run d.frames emulated frames; present the last
      const n = (d.frames | 0) || 1;
      if (running && fn) for (let i = 0; i < n; i++) doFrame(i === n - 1);
      Atomics.store(ctrl, 0, 0);                     // clear pending
      break;
    }
    case 'setRunahead': runahead = Math.max(0, d.n | 0); break;
    case 'reset': if (fn) fn.reset(); break;
    case 'measure': postMessage({ type: 'measured', result: measureLatency(M, fn, d.buttonId ?? 0) }); break;
  }
};
