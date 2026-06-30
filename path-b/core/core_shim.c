/*
 * core_shim.c — a thin libretro frontend, compiled alongside the Snes9x
 * libretro core, exposing a tiny purpose-built API to JavaScript.
 *
 * The JS side owns the loop (run-ahead, present, audio, input) — this shim only
 * implements the libretro callbacks the core requires and hands JS raw buffers:
 *   - video: converted to RGBA8888 once per frame
 *   - audio: accumulated (interleaved s16 stereo) per frame
 *   - input: a flat [port][button] state array JS writes before each run
 *   - state: serialize / unserialize for run-ahead
 *
 * Built into snes9x.js + snes9x.wasm by path-b/scripts/build-core.sh.
 */
#include <string.h>
#include <stdlib.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdarg.h>
#include <emscripten.h>
#include "libretro.h"

/* em++ compiles .c as C++; keep the exported symbols un-mangled so the
 * JS side (and -sEXPORTED_FUNCTIONS=_core_*) can find them. */
#ifdef __cplusplus
extern "C" {
#endif

#define MAX_PORTS 2
#define JOYPAD_IDS 16

/* ---- video ---- */
static uint8_t *g_rgba = NULL;
static size_t   g_rgba_cap = 0;
static unsigned g_vw = 0, g_vh = 0;
static enum retro_pixel_format g_fmt = RETRO_PIXEL_FORMAT_0RGB1555;

/* ---- audio (interleaved s16 stereo, reset each frame) ---- */
static int16_t *g_audio = NULL;
static size_t   g_audio_cap = 0;   /* in samples (int16) */
static size_t   g_audio_len = 0;

/* ---- input ---- */
static int16_t g_input[MAX_PORTS][JOYPAD_IDS];

/* ---- av info ---- */
static struct retro_system_av_info g_av;

/* ---------- libretro callbacks ---------- */
/* bsnes logs during retro_init; if we don't provide this, its log pointer stays
 * NULL and the first log call is a "null function" crash. */
static void shim_log(enum retro_log_level level, const char *fmt, ...) {
  (void)level;
  va_list ap; va_start(ap, fmt); vprintf(fmt, ap); va_end(ap);
}

static bool env_cb(unsigned cmd, void *data) {
  switch (cmd) {
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
      *(bool *)data = true; return true;

    case RETRO_ENVIRONMENT_GET_LOG_INTERFACE:
      ((struct retro_log_callback *)data)->log = shim_log; return true;

    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT:
      g_fmt = *(const enum retro_pixel_format *)data; return true;

    case RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY:
    case RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY:
      *(const char **)data = "."; return true;

    case RETRO_ENVIRONMENT_GET_VARIABLE: {
      struct retro_variable *v = (struct retro_variable *)data;
      /* bsnes-jg coprocessor speed options: trade a little accuracy on SA-1 /
       * DSP / SuperFX games (common in kaizo) for fewer chip syncs => more speed.
       * No effect on base SNES. */
      if (v->key && !strcmp(v->key, "bsnes_jg_coproc_delaysync")) { v->value = "on"; return true; }
      if (v->key && !strcmp(v->key, "bsnes_jg_coproc_preferhle")) { v->value = "on"; return true; }
      v->value = NULL; return false;            /* everything else: core defaults */
    }
    case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
      *(bool *)data = false; return true;

    case RETRO_ENVIRONMENT_SET_VARIABLES:
    case RETRO_ENVIRONMENT_SET_CORE_OPTIONS:
    case RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2:
    case RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS:
    case RETRO_ENVIRONMENT_SET_CONTROLLER_INFO:
      return true;

    case RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO:
      g_av = *(const struct retro_system_av_info *)data; return true;
    case RETRO_ENVIRONMENT_SET_GEOMETRY:
      g_av.geometry = *(const struct retro_game_geometry *)data; return true;

    default:
      return false;   /* GET_INPUT_BITMASKS, log iface, etc. -> core falls back */
  }
}

static void ensure_rgba(size_t need) {
  if (need > g_rgba_cap) { free(g_rgba); g_rgba = (uint8_t *)malloc(need); g_rgba_cap = need; }
}

static void video_cb(const void *data, unsigned width, unsigned height, size_t pitch) {
  if (!data) return;                 /* duped frame: keep last buffer */
  g_vw = width; g_vh = height;
  ensure_rgba((size_t)width * height * 4);

  for (unsigned y = 0; y < height; y++) {
    uint8_t *dst = g_rgba + (size_t)y * width * 4;
    if (g_fmt == RETRO_PIXEL_FORMAT_XRGB8888) {
      const uint32_t *row = (const uint32_t *)((const uint8_t *)data + y * pitch);
      for (unsigned x = 0; x < width; x++) {
        uint32_t p = row[x];
        dst[x*4+0] = (p >> 16) & 0xff;
        dst[x*4+1] = (p >> 8)  & 0xff;
        dst[x*4+2] =  p        & 0xff;
        dst[x*4+3] = 255;
      }
    } else if (g_fmt == RETRO_PIXEL_FORMAT_RGB565) {
      const uint16_t *row = (const uint16_t *)((const uint8_t *)data + y * pitch);
      for (unsigned x = 0; x < width; x++) {
        uint16_t p = row[x];
        uint8_t r = (p >> 11) & 0x1f, g = (p >> 5) & 0x3f, b = p & 0x1f;
        dst[x*4+0] = (r << 3) | (r >> 2);
        dst[x*4+1] = (g << 2) | (g >> 4);
        dst[x*4+2] = (b << 3) | (b >> 2);
        dst[x*4+3] = 255;
      }
    } else { /* 0RGB1555 */
      const uint16_t *row = (const uint16_t *)((const uint8_t *)data + y * pitch);
      for (unsigned x = 0; x < width; x++) {
        uint16_t p = row[x];
        uint8_t r = (p >> 10) & 0x1f, g = (p >> 5) & 0x1f, b = p & 0x1f;
        dst[x*4+0] = (r << 3) | (r >> 2);
        dst[x*4+1] = (g << 3) | (g >> 2);
        dst[x*4+2] = (b << 3) | (b >> 2);
        dst[x*4+3] = 255;
      }
    }
  }
}

static void push_audio(const int16_t *src, size_t samples) {
  if (g_audio_len + samples > g_audio_cap) {
    g_audio_cap = (g_audio_len + samples) * 2;
    g_audio = (int16_t *)realloc(g_audio, g_audio_cap * sizeof(int16_t));
  }
  memcpy(g_audio + g_audio_len, src, samples * sizeof(int16_t));
  g_audio_len += samples;
}
static void audio_sample_cb(int16_t l, int16_t r) { int16_t s[2] = { l, r }; push_audio(s, 2); }
static size_t audio_batch_cb(const int16_t *data, size_t frames) { push_audio(data, frames * 2); return frames; }

static void input_poll_cb(void) {}
static int16_t input_state_cb(unsigned port, unsigned device, unsigned index, unsigned id) {
  (void)index;
  if (device != RETRO_DEVICE_JOYPAD || port >= MAX_PORTS || id >= JOYPAD_IDS) return 0;
  return g_input[port][id];
}

/* ---------- exported API ---------- */
EMSCRIPTEN_KEEPALIVE void core_init(void) {
  retro_set_environment(env_cb);
  retro_set_video_refresh(video_cb);
  retro_set_audio_sample(audio_sample_cb);
  retro_set_audio_sample_batch(audio_batch_cb);
  retro_set_input_poll(input_poll_cb);
  retro_set_input_state(input_state_cb);
  retro_init();
}

EMSCRIPTEN_KEEPALIVE int core_load_rom(const uint8_t *buf, int len) {
  struct retro_game_info info;
  memset(&info, 0, sizeof(info));
  info.data = buf;
  info.size = (size_t)len;
  bool ok = retro_load_game(&info);
  if (ok) {
    retro_get_system_av_info(&g_av);
    /* Plug a standard controller into both ports. Required by bsnes — its
     * CPU::joypadEdge dereferences controllerPort.device, which is NULL until
     * a device is connected (snes9x defaults this; bsnes does not). */
    retro_set_controller_port_device(0, RETRO_DEVICE_JOYPAD);
    retro_set_controller_port_device(1, RETRO_DEVICE_JOYPAD);
  }
  return ok ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE void core_run(void) { g_audio_len = 0; retro_run(); }
EMSCRIPTEN_KEEPALIVE void core_reset(void) { retro_reset(); }

EMSCRIPTEN_KEEPALIVE int      core_video_w(void)   { return (int)g_vw; }
EMSCRIPTEN_KEEPALIVE int      core_video_h(void)   { return (int)g_vh; }
EMSCRIPTEN_KEEPALIVE uint8_t *core_video_ptr(void) { return g_rgba; }

EMSCRIPTEN_KEEPALIVE int16_t *core_audio_ptr(void) { return g_audio; }
EMSCRIPTEN_KEEPALIVE int      core_audio_len(void) { return (int)g_audio_len; } /* interleaved s16 count */
EMSCRIPTEN_KEEPALIVE double   core_sample_rate(void){ return g_av.timing.sample_rate; }
EMSCRIPTEN_KEEPALIVE double   core_fps(void)        { return g_av.timing.fps; }

EMSCRIPTEN_KEEPALIVE void core_set_input(int port, int id, int value) {
  if (port >= 0 && port < MAX_PORTS && id >= 0 && id < JOYPAD_IDS) g_input[port][id] = value ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE int core_serialize_size(void)                  { return (int)retro_serialize_size(); }
EMSCRIPTEN_KEEPALIVE int core_serialize(uint8_t *buf, int size)     { return retro_serialize(buf, (size_t)size) ? 1 : 0; }
EMSCRIPTEN_KEEPALIVE int core_unserialize(const uint8_t *buf, int size) { return retro_unserialize(buf, (size_t)size) ? 1 : 0; }

#ifdef __cplusplus
}
#endif
