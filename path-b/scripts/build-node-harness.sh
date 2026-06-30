#!/usr/bin/env bash
# Build a headless node benchmark/diff harness for a core: links node_harness.c +
# core_shim.c against an already-built libretro core archive (run build-core.sh first).
#
#   build-node-harness.sh snes9x
#   build-node-harness.sh bsnes-rewind
#   build-node-harness.sh bsnes-mercury [performance|balanced|accuracy]   # default performance
#
# Produces path-b/core/<name>_node.js. Run:
#   node path-b/core/<name>_node.js <rom.sfc> [frames] [hashEvery] [dump.ppm] [play|rt]
#     play -> apply a deterministic input script (reach in-level gameplay)
#     rt   -> serialize round-trip determinism test (run-ahead safety)
set -euo pipefail
CORE="${1:-snes9x}"; PROFILE="${2:-performance}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; OUT="$ROOT/path-b/core"
source "$ROOT/build/emsdk/emsdk_env.sh" 2>/dev/null

case "$CORE" in
  snes9x)        LIB="$ROOT/build/snes9x/libretro/snes9x_libretro_emscripten.a"; OUTN="snes9x"; ASYNC="-flto" ;;
  bsnes-rewind)  LIB="$ROOT/build/bsnes-jg/libretro/bsnes-jg_libretro_emscripten.a"; OUTN="bsnes-rewind"; ASYNC="-sASYNCIFY=1 -sASYNCIFY_STACK_SIZE=1048576" ;;
  bsnes-mercury) LIB="$ROOT/build/bsnes-mercury/bsnes_mercury_${PROFILE}_libretro_emscripten.a"; OUTN="bsnes-mercury-${PROFILE}"; ASYNC="-sASYNCIFY=1 -sASYNCIFY_STACK_SIZE=1048576" ;;
  *) echo "unknown core: $CORE"; exit 1 ;;
esac
[ -f "$LIB" ] || { echo "missing core archive $LIB — run build-core.sh $CORE first"; exit 1; }

echo ">> linking node harness -> $OUT/${OUTN}_node.js"
em++ "$OUT/node_harness.c" "$OUT/core_shim.c" "$LIB" \
  -I "$OUT" -O3 -msimd128 $ASYNC \
  -sENVIRONMENT=node -sNODERAWFS=1 -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=268435456 \
  -sEXPORTED_FUNCTIONS=_main,_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8 \
  -o "$OUT/${OUTN}_node.js"
echo "OK: node $OUT/${OUTN}_node.js <rom.sfc> [frames] [hashEvery] [dump.ppm] [play|rt]"
