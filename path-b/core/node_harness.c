/* node_harness.c — headless benchmark + differential-test driver.
 *
 * Links against core_shim.c (the libretro frontend) exactly like bsnes_driver.c,
 * but instead of the browser worker's infinite Atomics-paced loop it runs a
 * BOUNDED frame loop inside main() and exits. main()-driving is required for the
 * fiber/Asyncify cores (bsnes-rewind, bsnes-mercury): the cooperative-thread swaps
 * only pump when unwound to a stable outer frame, which main() provides (a per-frame
 * ccall does NOT — that was the original "counter=0" bug). snes9x has no fibers so
 * it works here too.
 *
 * Output (stdout, line-oriented so a JS differ can parse it):
 *   LOADED <rom> len=<n> fps=<core fps> rate=<sample rate> w=<w> h=<h>
 *   F <frame> <w> <h> <fnv1a64 hex>        (one per sampled frame)
 *   DONE frames=<n> secs=<wall> fps=<measured> rolling=<combined hash>
 *
 * Build via path-b/scripts/build-node-harness.sh <core>. Run:
 *   node path-b/core/<core>_node.js <rom.sfc> [frames=600] [hashEvery=1]
 */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <emscripten.h>

/* core_shim.c API. em++ compiles .c as C++, so match the shim's extern "C"
 * linkage or these references get mangled and fail to resolve. */
#ifdef __cplusplus
extern "C" {
#endif
void     core_init(void);
int      core_load_rom(const uint8_t *, int);
void     core_run(void);
int      core_video_w(void);
int      core_video_h(void);
uint8_t *core_video_ptr(void);
void     core_set_input(int, int, int);
double   core_sample_rate(void);
double   core_fps(void);
int      core_serialize_size(void);
int      core_serialize(uint8_t *, int);
int      core_unserialize(const uint8_t *, int);
#ifdef __cplusplus
}
#endif

static uint64_t fnv1a(const uint8_t *p, size_t n) {
  uint64_t h = 1469598103934665603ULL;
  for (size_t i = 0; i < n; i++) { h ^= p[i]; h *= 1099511628211ULL; }
  return h;
}

/* Hash the frame NORMALIZED to 256 columns so the accuracy PPU's 512-wide output
 * (each non-hires pixel doubled) is directly comparable to the performance PPU's
 * native 256-wide output. For w==512 we sample even columns; w==256 is as-is.
 * => identical hash means identical visible rendering across the two PPUs. */
static uint64_t fnv1a_norm(const uint8_t *rgba, int w, int h) {
  uint64_t hh = 1469598103934665603ULL;
  int stepx = (w >= 512) ? (w / 256) : 1;
  for (int y = 0; y < h; y++) {
    const uint8_t *row = rgba + (size_t)y * w * 4;
    for (int x = 0; x < w; x += stepx) {
      const uint8_t *px = row + (size_t)x * 4;
      for (int b = 0; b < 4; b++) { hh ^= px[b]; hh *= 1099511628211ULL; }
    }
  }
  return hh;
}

/* RetroPad button ids (libretro JOYPAD): B=0 Y=1 SELECT=2 START=3 UP=4 DOWN=5
 * LEFT=6 RIGHT=7 A=8 X=9 L=10 R=11. Deterministic script so both cores get the
 * SAME inputs through real gameplay: mash START past title/file-select, then hold
 * RIGHT and jump periodically. Identical script => any state drift between cores
 * is a CPU-timing determinism difference; matching state isolates PPU rendering. */
static void scripted_input(int frame) {
  for (int id = 0; id < 12; id++) core_set_input(0, id, 0);
  if (frame < 300) {                       /* clear title / intro / file-select */
    if ((frame % 24) < 4) core_set_input(0, 3 /*START*/, 1);
    if ((frame % 48) < 4) core_set_input(0, 8 /*A*/, 1);
  } else {                                 /* in-game: run right, jump */
    core_set_input(0, 7 /*RIGHT*/, 1);
    if ((frame % 32) < 6) core_set_input(0, 8 /*A*/, 1);
  }
}

int main(int argc, char **argv) {
  const char *rom = argc > 1 ? argv[1] : "rom.sfc";
  int frames      = argc > 2 ? atoi(argv[2]) : 600;
  int hash_every  = argc > 3 ? atoi(argv[3]) : 1;   /* 0 = perf only (no hashing) */
  int play        = (argc > 5 && strcmp(argv[5], "play") == 0);  /* apply input script */

  FILE *f = fopen(rom, "rb");
  if (!f) { printf("ERR open %s\n", rom); return 1; }
  fseek(f, 0, SEEK_END); long len = ftell(f); fseek(f, 0, SEEK_SET);
  uint8_t *buf = (uint8_t *)malloc(len);
  if (fread(buf, 1, len, f) != (size_t)len) { printf("ERR read\n"); return 1; }
  fclose(f);
  /* strip a 512-byte copier header if present */
  uint8_t *romp = buf; long romlen = len;
  if ((len % 1024) == 512) { romp = buf + 512; romlen = len - 512; }

  core_init();
  if (!core_load_rom(romp, (int)romlen)) { printf("ERR load_rom\n"); return 1; }
  /* prime one frame so geometry is known */
  core_run();

  /* serialize round-trip determinism test (argv[5]=="rt"): the core of run-ahead.
   * run to frame F, save; run R frames -> hashes A; restore; run R frames -> hashes B.
   * A must equal B for run-ahead to be safe under emscripten_fiber. */
  if (argc > 5 && strcmp(argv[5], "rt") == 0) {
    int F = frames, R = (hash_every > 0 ? hash_every : 64);
    for (int i = 1; i < F; i++) core_run();              /* advance to frame F */
    int sz = core_serialize_size();
    uint8_t *snap = (uint8_t *)malloc(sz);
    int okser = core_serialize(snap, sz);
    printf("RT serialize_size=%d serialize_ok=%d\n", sz, okser);
    uint64_t A[256], B[256]; if (R > 256) R = 256;
    for (int i = 0; i < R; i++) { core_run(); A[i] = fnv1a_norm(core_video_ptr(), core_video_w(), core_video_h()); }
    int okun = core_unserialize(snap, sz);
    for (int i = 0; i < R; i++) { core_run(); B[i] = fnv1a_norm(core_video_ptr(), core_video_w(), core_video_h()); }
    int firstmiss = -1;
    for (int i = 0; i < R; i++) if (A[i] != B[i]) { firstmiss = i; break; }
    printf("RT unserialize_ok=%d R=%d round_trip=%s first_mismatch=%d\n",
           okun, R, firstmiss < 0 ? "MATCH" : "MISMATCH", firstmiss);
    fflush(stdout);
    return 0;
  }
  printf("LOADED %s len=%ld fps=%.4f rate=%.1f w=%d h=%d\n",
         rom, romlen, core_fps(), core_sample_rate(), core_video_w(), core_video_h());
  fflush(stdout);

  double t0 = emscripten_get_now();
  uint64_t rolling = 1469598103934665603ULL;
  for (int i = 0; i < frames; i++) {
    if (play) scripted_input(i);
    core_run();   /* no-input: deterministic attract/title; play: scripted gameplay */
    if (hash_every > 0 && (i % hash_every) == 0) {
      int w = core_video_w(), h = core_video_h();
      uint64_t hsh = fnv1a_norm(core_video_ptr(), w, h);   /* normalized to 256 cols */
      printf("F %d %d %d %016llx\n", i, w, h, (unsigned long long)hsh);
      rolling ^= hsh; rolling *= 1099511628211ULL;
    }
  }
  double secs = (emscripten_get_now() - t0) / 1000.0;
  printf("DONE frames=%d secs=%.3f fps=%.1f rolling=%016llx\n",
         frames, secs, frames / secs, (unsigned long long)rolling);

  /* optional 4th arg: dump the final frame as a binary PPM (P6) for visual check
   * (RGBA -> RGB). NODERAWFS lets us write straight to the host path. */
  if (argc > 4) {
    int w = core_video_w(), h = core_video_h();
    const uint8_t *rgba = core_video_ptr();
    FILE *o = fopen(argv[4], "wb");
    if (o) {
      fprintf(o, "P6\n%d %d\n255\n", w, h);
      for (long i = 0; i < (long)w * h; i++) fwrite(rgba + i * 4, 1, 3, o);
      fclose(o);
      printf("DUMP %s %dx%d\n", argv[4], w, h);
    }
  }
  fflush(stdout);
  return 0;
}
