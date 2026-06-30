/* audio-worklet.js — AudioWorkletProcessor that drains the SAB ring at the audio
 * hardware clock. Self-contained (AudioWorklet modules can't use ES imports).
 * Loaded via audioWorklet.addModule(). */
class RingProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.data = new Float32Array(o.dataSab);
    this.idx = new Int32Array(o.idxSab);
    this.cap = o.cap;
    this.underruns = 0;
    // report underruns occasionally so the main thread can show health
    this.report = 0;
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    const n = L.length;
    const cap = this.cap, data = this.data, idx = this.idx;
    let r = Atomics.load(idx, 0);
    const w = Atomics.load(idx, 1);
    let avail = (w - r + cap) % cap;
    for (let i = 0; i < n; i++) {
      if (avail > 0) {
        const di = (r % cap) * 2;
        L[i] = data[di]; R[i] = data[di + 1];
        r = (r + 1) % cap; avail--;
      } else { L[i] = 0; R[i] = 0; this.underruns++; }
    }
    Atomics.store(idx, 0, r);
    if (++this.report >= 200) { this.report = 0; this.port.postMessage({ underruns: this.underruns }); }
    return true;
  }
}
registerProcessor('ring-processor', RingProcessor);
