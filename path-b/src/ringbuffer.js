/* ringbuffer.js — lock-free single-producer/single-consumer ring of interleaved
 * stereo Float32 samples, backed by SharedArrayBuffer so it can be shared with
 * an AudioWorklet (and, in M6, an emulation worker). Requires crossOriginIsolated. */
export class AudioRing {
  constructor(capFrames = 8192) {
    this.cap = capFrames;                              // capacity in stereo frames
    this.dataSab = new SharedArrayBuffer(capFrames * 2 * 4);
    this.idxSab = new SharedArrayBuffer(8);            // Int32[ readFrame, writeFrame ]
    this.data = new Float32Array(this.dataSab);
    this.idx = new Int32Array(this.idxSab);
  }
  // Rehydrate a view over already-shared buffers (consumer / worker side).
  static fromShared(dataSab, idxSab, capFrames) {
    const r = Object.create(AudioRing.prototype);
    r.cap = capFrames; r.dataSab = dataSab; r.idxSab = idxSab;
    r.data = new Float32Array(dataSab); r.idx = new Int32Array(idxSab);
    return r;
  }
  fillFrames() {
    const w = Atomics.load(this.idx, 1), r = Atomics.load(this.idx, 0);
    return (w - r + this.cap) % this.cap;
  }
  freeFrames() { return this.cap - 1 - this.fillFrames(); }
  // Write `frames` stereo frames from interleaved Float32 `src`. Returns frames written
  // (fewer than requested on overrun — caller may treat the shortfall as dropped).
  write(src, frames) {
    const w = Atomics.load(this.idx, 1);
    const n = Math.min(frames, this.freeFrames());
    const cap = this.cap, data = this.data;
    for (let f = 0; f < n; f++) {
      const di = ((w + f) % cap) * 2;
      data[di] = src[f * 2];
      data[di + 1] = src[f * 2 + 1];
    }
    Atomics.store(this.idx, 1, (w + n) % cap);
    return n;
  }
}
