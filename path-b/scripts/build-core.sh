#!/usr/bin/env bash
# Build a libretro SNES core + core_shim.c into a modular ES6 WASM module that
# the custom JS frontend drives.  Usage:  build-core.sh [snes9x|bsnes-rewind|bsnes-mercury] [profile]
#
#   snes9x        -> path-b/core/snes9x.js + .wasm   (light, run-ahead headroom)
#   bsnes-rewind  -> path-b/core/bsnes-rewind.js     (OUR FORK of bsnes-jg, made to
#                    run + rewind in WASM: emscripten_fiber libco backend + Asyncify,
#                    and eventually a fiber-snapshot serialize patch for run-ahead)
#   bsnes-mercury -> path-b/core/bsnes-mercury.js    (libretro/bsnes-mercury, the
#                    historical fast bsnes: scanline PPU "performance" profile.
#                    Reuses the SAME emscripten_fiber libco backend + Asyncify +
#                    driver as bsnes-rewind. 2nd arg picks the profile:
#                    performance (default) | balanced | accuracy)
set -euo pipefail

CORE="${1:-snes9x}"
PROFILE="${2:-performance}"   # bsnes-mercury only: performance|balanced|accuracy
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BUILD="$ROOT/build"
OUT="$ROOT/path-b/core"
SHIM="$OUT/core_shim.c"
JOBS="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"

case "$CORE" in
  snes9x)
    SRC="$BUILD/snes9x"; REPO="https://github.com/libretro/snes9x.git"
    MK="$SRC/libretro"; OUTJS="$OUT/snes9x.js"; EXPORT_NAME="Snes9xCore"
    OPT="-O3 -msimd128 -flto"        # SIMD + LTO; LTO codegen happens at link
    SOURCES=("$SHIM")               # driven by JS via ccall (tick-per-frame)
    EXPORTS=_malloc,_free,_core_init,_core_load_rom,_core_run,_core_reset,_core_video_w,_core_video_h,_core_video_ptr,_core_audio_ptr,_core_audio_len,_core_sample_rate,_core_fps,_core_set_input,_core_serialize_size,_core_serialize,_core_unserialize
    RUNTIME=ccall,cwrap,getValue,setValue,HEAPU8,HEAPU16,HEAP16,HEAP32
    MEM=67108864
    EXTRA_LINK=""
    ;;
  bsnes-rewind)
    # Upstream is bsnes-jg; bsnes-rewind = bsnes-jg + our WASM/run-ahead patches.
    SRC="$BUILD/bsnes-jg"; REPO="https://github.com/libretro/bsnes-jg.git"
    MK="$SRC/libretro"; OUTJS="$OUT/bsnes-rewind.js"; EXPORT_NAME="BsnesRewindCore"
    # NO -flto: LTO breaks Asyncify's instrumentation of the indirectly-called
    # fiber entry points (manifests as "null function" on rewind).
    OPT="-O3 -msimd128"
    # bsnes_driver.c runs the blocking main() loop (fibers need main()-driving, not
    # ccall); the shim provides the core_* API it calls.
    SOURCES=("$OUT/bsnes_driver.c" "$SHIM")
    EXPORTS=_main,_malloc,_free
    RUNTIME=HEAPU8,HEAP16,HEAP32
    MEM=268435456
    # libco's WASM path falls back to sjlj.c (no real stack switching) — replaced
    # with our emscripten_fiber backend, which needs Asyncify.
    EXTRA_LINK="-sASYNCIFY=1 -sASYNCIFY_STACK_SIZE=1048576"
    ;;
  bsnes-mercury)
    # libretro/bsnes-mercury: top-level Makefile is the modern libretro build and
    # already has a `platform=emscripten` branch (STATIC_LINKING=1 -> emar archives
    # objects into *_libretro_emscripten.bc, same shape as snes9x/bsnes-jg). It
    # builds from the REPO ROOT (not a libretro/ subdir) and selects the profile
    # (scanline PPU = the speed win) via PROFILE=.
    SRC="$BUILD/bsnes-mercury"; REPO="https://github.com/libretro/bsnes-mercury.git"
    MK="$SRC"; OUTJS="$OUT/bsnes-mercury.js"; EXPORT_NAME="BsnesMercuryCore"
    OPT="-O3 -msimd128"        # no -flto: fiber backend needs Asyncify (LTO breaks it)
    SOURCES=("$OUT/bsnes_driver.c" "$SHIM")   # same blocking main() driver as bsnes-rewind
    EXPORTS=_main,_malloc,_free
    RUNTIME=HEAPU8,HEAP16,HEAP32
    MEM=268435456
    EXTRA_LINK="-sASYNCIFY=1 -sASYNCIFY_STACK_SIZE=1048576"
    MAKEARGS="PROFILE=$PROFILE"               # performance|balanced|accuracy
    # mercury ships a 2014-era libretro.h (no SET_CORE_OPTIONS[_V2] the shim uses).
    # libretro env IDs are append-only/ABI-stable, so drive the old core with the
    # vendored modern header instead (path-b/core/libretro.h).
    SHIMINC="$OUT"
    ;;
  *) echo "unknown core: $CORE (use snes9x, bsnes-rewind, or bsnes-mercury)"; exit 1 ;;
esac
MAKEARGS="${MAKEARGS:-}"
SHIMINC="${SHIMINC:-$MK}"   # where core_shim.c finds libretro.h (snes9x/bsnes-jg: the libretro/ subdir = $MK)

echo ">> activating emscripten"
# shellcheck disable=SC1091
source "$BUILD/emsdk/emsdk_env.sh"

echo ">> ensuring $CORE source"
[ -d "$SRC" ] || git clone --depth 1 "$REPO" "$SRC"

# bsnes-rewind fork patches: emscripten_fiber libco backend + fiber-snapshot serialize.
if [ "$CORE" = "bsnes-rewind" ]; then
  echo ">> applying bsnes-rewind fork patches"
  cp -f "$OUT/libco_emscripten.c" "$SRC/deps/libco/sjlj.c"   # WASM coroutine backend
  python3 "$ROOT/path-b/scripts/patch-bsnes.py" "$SRC"       # serializeStack fiber snapshot
fi

# bsnes-mercury: same WASM coroutine backend. mercury's libco.c falls through to
# sjlj.c under wasm32 (__GNUC__, no arch match) just like bsnes-jg, so overwrite
# that file. Unlike bsnes-jg's deps/libco, mercury's older libco has no settings.h
# (our backend #includes it for thread_local) -> vendor a single-threaded stub.
# (No serialize patch yet: run-ahead is deferred; boot/render/perf/diff need only retro_run.)
if [ "$CORE" = "bsnes-mercury" ]; then
  echo ">> applying bsnes-mercury WASM libco backend (profile=$PROFILE)"
  cp -f "$OUT/libco_emscripten.c" "$SRC/libco/sjlj.c"
  cat > "$SRC/libco/settings.h" <<'EOF'
/* vendored for the emscripten_fiber libco backend: single-threaded WASM, so the
 * fiber state is a plain static and thread_local is a no-op. */
#if defined(LIBCO_C)
  #if !defined(thread_local)
    #define thread_local
  #endif
#endif
EOF
fi

echo ">> building $CORE libretro core (emscripten) with: $OPT"
cd "$MK"
# make tracks timestamps, not flag changes — clean so new CFLAGS take effect.
# CFLAGS/CXXFLAGS are passed via ENVIRONMENT (not `make VAR=`) so the core
# Makefiles' `CXXFLAGS += $(FLAGS)` still appends their includes/profile defines.
CFLAGS="$OPT" CXXFLAGS="$OPT" emmake make platform=emscripten $MAKEARGS clean 2>/dev/null || true
CFLAGS="$OPT" CXXFLAGS="$OPT" emmake make platform=emscripten $MAKEARGS -j"$JOBS"

OBJ="$(find "$MK" -maxdepth 1 -name '*_libretro_emscripten.bc' | head -1)"  # the fresh archive (not a stale .a)
[ -n "$OBJ" ] || { echo "!! core object not found"; exit 1; }
LIB="${OBJ%.*}.a"; cp -f "$OBJ" "$LIB"             # libretro emits an ar archive named *.bc
echo ">> core library: $LIB"

echo ">> linking -> $OUTJS"
em++ "${SOURCES[@]}" "$LIB" -I"$SHIMINC" -I"$MK" $OPT \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME="$EXPORT_NAME" \
  -sENVIRONMENT=web,worker \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY="$MEM" \
  $EXTRA_LINK \
  -sEXPORTED_FUNCTIONS="$EXPORTS" \
  -sEXPORTED_RUNTIME_METHODS="$RUNTIME" \
  -o "$OUTJS"

echo ">> done:"
ls -la "$OUTJS" "${OUTJS%.js}.wasm"
echo "BUILD OK ($CORE)"
