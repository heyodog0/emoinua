/* measure.js — automated latency measurement (§3.7).
 *
 * Measures the core's internal input-response latency in frames: from the same
 * save-state, run N frames with a button held vs. not held, and report the first
 * frame whose framebuffer diverges. Deterministic thanks to serialize/unserialize,
 * so it can run "invisibly" mid-game and restore the live state afterward.
 *
 * Note: this measures the game's internal lag (what run-ahead shaves). End-to-end
 * photon latency additionally includes present + input-sampling, measured with a
 * high-speed camera (the runbook's method (a)). */

function fnvFramebuffer(M, fn) {
  const p = fn.vptr(), w = fn.vw(), h = fn.vh();
  const u = M.HEAPU8;
  let x = 2166136261 >>> 0;
  const N = w * h * 4;
  // sample every ~257 bytes — fast and plenty sensitive to any on-screen change
  for (let i = 0; i < N; i += 257) { x = Math.imul(x ^ u[p + i], 16777619); }
  return x >>> 0;
}

/* fn: the cwrapped core table; M: the Module (for heap + malloc/free). */
export function measureLatency(M, fn, buttonId, maxFrames = 24) {
  const size = fn.ssize();
  if (!size) return { frames: -1, error: 'no save-state' };
  const snap = M._malloc(size);
  fn.ser(snap, size);

  const setBtn = (v) => { for (let id = 0; id < 16; id++) fn.setInput(0, id, id === buttonId ? v : 0); };

  // baseline: no input
  setBtn(0);
  const base = new Array(maxFrames);
  for (let i = 0; i < maxFrames; i++) { fn.run(); base[i] = fnvFramebuffer(M, fn); }

  // same start, button held
  fn.unser(snap, size);
  setBtn(1);
  let frames = -1;
  for (let i = 0; i < maxFrames; i++) {
    fn.run();
    if (fnvFramebuffer(M, fn) !== base[i]) { frames = i + 1; break; }
  }

  // restore the live state
  fn.unser(snap, size);
  setBtn(0);
  M._free(snap);
  return { frames, maxFrames };
}
