/* bsnes_driver.c — main-loop driver for cooperative-threaded bsnes-rewind.
 *
 * bsnes's chips are libco coroutines -> on WASM they run via emscripten_fiber +
 * Asyncify, whose unwind/rewind trampoline only pumps when driven by the runtime
 * (inside main(), NOT a per-frame ccall). emscripten_sleep can't be used to yield
 * (it shares the Asyncify state machine with the fiber swaps). So bsnes-rewind
 * runs in a DEDICATED WORKER: main() runs a tight loop (fibers pump within
 * core_run), paces with Atomics.wait (synchronous, doesn't touch Asyncify), and
 * presents to an OffscreenCanvas. The worker event loop is blocked by the loop,
 * so all I/O is via SAB + EM_JS globals set by the worker (see bsnes-worker.js):
 *   __rom Uint8Array · __cvs OffscreenCanvas · __input Int32[16] (buttons)
 *   __stats Int32[1] (frames) · __pace Int32[1] (Atomics.wait target)
 *   __ctrl Int32[2] = [runaheadFrames, resetFlag]
 *   __ring AudioRing + __rate RateController (audio) · __ctxRate
 */
#include <emscripten.h>
#include <stdint.h>
#include <stdlib.h>

#ifdef __cplusplus
extern "C" {
#endif

void core_init(void);
int  core_load_rom(const uint8_t *, int);
void core_run(void);
void core_reset(void);
int  core_video_w(void);
int  core_video_h(void);
uint8_t *core_video_ptr(void);
void core_set_input(int, int, int);
int16_t *core_audio_ptr(void);
int  core_audio_len(void);
double core_sample_rate(void);
int  core_serialize_size(void);
int  core_serialize(uint8_t *, int);
int  core_unserialize(const uint8_t *, int);

EM_JS(int, js_rom_size, (void), { return globalThis.__rom ? globalThis.__rom.length : 0; });
EM_JS(void, js_copy_rom, (uint8_t *dst), { HEAPU8.set(globalThis.__rom, dst); });
EM_JS(void, js_read_input, (int *out), {
  var inp = globalThis.__input;
  for (var i = 0; i < 16; i++) HEAP32[(out >> 2) + i] = inp ? Atomics.load(inp, i) : 0;
});
EM_JS(int, js_ctrl, (int idx), { return globalThis.__ctrl ? Atomics.load(globalThis.__ctrl, idx) : 0; });
EM_JS(void, js_ctrl_set, (int idx, int v), { if (globalThis.__ctrl) Atomics.store(globalThis.__ctrl, idx, v); });
/* The blocking main() loop never returns to this worker's event loop, so a
 * transferred OffscreenCanvas would never composite to the visible <canvas>
 * (that was the all-black bug). Instead copy the RGBA frame into a shared buffer;
 * the MAIN thread blits it to a normal canvas in its rAF (which always composites
 * and, unlike a worker OffscreenCanvas, is also captured by headless screenshots). */
EM_JS(void, js_present, (uint8_t *ptr, int w, int h), {
  var fb = globalThis.__fb; if (!fb) return;
  var n = w * h * 4;
  if (n > 0 && n <= fb.length) fb.set(HEAPU8.subarray(ptr, ptr + n));
  if (globalThis.__stats) {
    Atomics.store(globalThis.__stats, 1, w);
    Atomics.store(globalThis.__stats, 2, h);
    Atomics.add(globalThis.__stats, 0, 1);   /* publish the frame: bump seq last */
  }
});
EM_JS(void, js_audio_setup, (double coreRate), {
  if (globalThis.__RateController && globalThis.__ring)
    globalThis.__rate = new globalThis.__RateController(coreRate, globalThis.__ctxRate || 48000);
});
EM_JS(void, js_flush_audio, (int ptr, int count), {
  var r = globalThis.__rate, ring = globalThis.__ring;
  if (!r || !ring || count <= 0) return;
  r.push(HEAP16.subarray(ptr >> 1, (ptr >> 1) + count), count >> 1, ring);
});
/* synchronous sleep that does NOT use Asyncify (unlike emscripten_sleep) */
EM_JS(void, js_pace, (int ms), { if (ms >= 1 && globalThis.__pace) Atomics.wait(globalThis.__pace, 0, 0, ms); });

static uint8_t *g_state = 0;
static int g_state_size = 0;
static void present_now(void) { int w = core_video_w(), h = core_video_h(); if (w && h) js_present(core_video_ptr(), w, h); }

int main(void) {
  core_init();
  while (js_rom_size() == 0) js_pace(16);             /* wait for the ROM */
  int len = js_rom_size();
  uint8_t *rom = (uint8_t *)malloc(len);
  js_copy_rom(rom);
  if (!core_load_rom(rom, len)) return 1;
  js_audio_setup(core_sample_rate());

  int input[16];
  const double period = 1000.0 / 60.0988;
  double next = emscripten_get_now();
  for (;;) {
    if (js_ctrl(1)) { core_reset(); js_ctrl_set(1, 0); }   /* reset request */
    int runahead = js_ctrl(0);

    js_read_input(input);
    for (int i = 0; i < 16; i++) core_set_input(0, i, input[i]);

    core_run();                                            /* real frame; fibers pump here */
    int alen = core_audio_len();
    if (alen > 0) js_flush_audio((int)(intptr_t)core_audio_ptr(), alen);  /* real-frame audio only */

    if (runahead > 0) {                                    /* run-ahead (M2) */
      int sz = core_serialize_size();
      if (sz > g_state_size) { free(g_state); g_state = (uint8_t *)malloc(sz); g_state_size = sz; }
      if (g_state && core_serialize(g_state, g_state_size)) {
        for (int i = 0; i < runahead; i++) core_run();
        present_now();                                     /* show the future frame */
        core_unserialize(g_state, g_state_size);           /* roll back */
      } else {
        present_now();
      }
    } else {
      present_now();
    }

    next += period;
    double now = emscripten_get_now();
    double delay = next - now;
    if (delay < 0) { delay = 0; next = now; }
    js_pace((int)(delay + 0.5));
  }
  return 0;
}

#ifdef __cplusplus
}
#endif
