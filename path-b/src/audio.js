/* audio.js — producer-side audio: a linear resampler with dynamic rate control
 * (§3.3) and the main-thread AudioWorklet wiring.
 *
 * RateController converts the core's s16 output (≈32040 Hz) to the AudioContext
 * rate and nudges that rate by up to ±0.5% to keep the ring near a target fill —
 * so the 60.0988-vs-60.000 Hz drift becomes inaudible pitch wobble instead of a
 * dropped frame. It runs wherever the core runs (main thread now; worker in M6).
 *
 * AudioEngine owns the AudioContext, the SAB ring, and the worklet node (always
 * on the main thread — AudioContext can't be created in a worker). */
import { AudioRing } from './ringbuffer.js';

export class RateController {
  constructor(coreRate, ctxRate, targetFillFrames) {
    this.coreRate = coreRate || 32040;
    this.ctxRate = ctxRate || 48000;
    this.targetFill = targetFillFrames || Math.round(this.ctxRate * 0.045);
    this.frac = 0; this.lastL = 0; this.lastR = 0;
    this.drc = 0;
    this.scratch = new Float32Array(8192);
  }
  // s16: Int16Array view (interleaved stereo), frames = s16.length/2. Writes into ring.
  push(s16, frames, ring) {
    if (frames <= 0) return;
    const fill = ring.fillFrames();
    const err = fill - this.targetFill;
    // proportional control, clamped to ±0.5%
    this.drc = Math.max(-0.005, Math.min(0.005, -err / (this.targetFill || 1) * 0.005));
    const step = this.coreRate / (this.ctxRate * (1 + this.drc)); // input frames per output frame

    const need = (Math.ceil((frames - this.frac) / step) + 2) * 2;
    if (need > this.scratch.length) this.scratch = new Float32Array(need);
    const out = this.scratch;

    // combined index space: 0 = carried last sample, k = current[k-1]
    const gL = (i) => i === 0 ? this.lastL : s16[(i - 1) * 2] / 32768;
    const gR = (i) => i === 0 ? this.lastR : s16[(i - 1) * 2 + 1] / 32768;

    let pos = this.frac, n = 0;
    while (Math.floor(pos) + 1 <= frames) {
      const i = Math.floor(pos), f = pos - i;
      const l0 = gL(i), l1 = gL(i + 1), r0 = gR(i), r1 = gR(i + 1);
      out[n++] = l0 + (l1 - l0) * f;
      out[n++] = r0 + (r1 - r0) * f;
      pos += step;
    }
    this.frac = pos - frames;
    this.lastL = s16[(frames - 1) * 2] / 32768;
    this.lastR = s16[(frames - 1) * 2 + 1] / 32768;
    ring.write(out, n >> 1);
  }
}

export class AudioEngine {
  constructor() {
    this.ctx = null; this.node = null; this.ring = null;
    this.ctxRate = 48000; this.underruns = 0; this.ok = false;
  }
  static get supported() {
    return typeof SharedArrayBuffer !== 'undefined' && self.crossOriginIsolated === true
      && typeof AudioWorkletNode !== 'undefined';
  }
  async init(workletUrl, capFrames = 8192) {
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC({ latencyHint: 'interactive' });
    this.ctxRate = this.ctx.sampleRate;
    await this.ctx.audioWorklet.addModule(workletUrl);
    this.ring = new AudioRing(capFrames);
    this.node = new AudioWorkletNode(this.ctx, 'ring-processor', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: { dataSab: this.ring.dataSab, idxSab: this.ring.idxSab, cap: capFrames }
    });
    this.node.port.onmessage = (e) => { if (e.data && 'underruns' in e.data) this.underruns = e.data.underruns; };
    this.node.connect(this.ctx.destination);
    this.ok = true;
  }
  resume() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); }
}
