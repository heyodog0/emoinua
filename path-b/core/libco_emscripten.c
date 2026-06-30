/*
 * libco_emscripten.c — a libco backend built on emscripten_fiber (Asyncify).
 *
 * libco's stock WASM path falls through to sjlj.c (setjmp/longjmp + sigaltstack),
 * which can't switch stacks under WebAssembly. bsnes models each chip as a
 * cooperative coroutine, so we provide a real backend using emscripten_fiber_*,
 * which gives true multiple stacks (requires linking with -sASYNCIFY).
 *
 * build-core.sh copies this over deps/libco/sjlj.c for the bsnes-jg build.
 */
#define LIBCO_C
#include "libco.h"
#include "settings.h"

#include <emscripten/fiber.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Per-fiber Asyncify stack: must hold the unwound call frames at a swap point.
 * bsnes's CPU<->coprocessor call chains get deep, so this must be generous —
 * too small silently corrupts memory and shows up as "null function" on rewind. */
#define ASYNCIFY_STACK_BYTES (512 * 1024)
/* bsnes asks for Thread::Size (~16 KB on wasm32) C stacks — fine natively, but
 * WASM spills everything to the linear-memory stack and uses far more, so a
 * 16 KB fiber stack overflows immediately. Always give fibers a generous stack. */
#define DEFAULT_CSTACK_BYTES (1024 * 1024)
#define MIN_CSTACK_BYTES     (1024 * 1024)

typedef struct {
  emscripten_fiber_t fiber;
  void (*entry)(void);
  void* c_stack;
  void* asyncify_stack;
} cothread_struct;

static thread_local cothread_struct  co_primary;
static thread_local cothread_struct* co_running = 0;

static void entry_trampoline(void* arg) {
  cothread_struct* t = (cothread_struct*)arg;
  t->entry();
  abort();                 /* libco entrypoints are not expected to return */
}

static void ensure_primary(void) {
  if (co_running) return;
  co_primary.asyncify_stack = malloc(ASYNCIFY_STACK_BYTES);
  emscripten_fiber_init_from_current_context(
    &co_primary.fiber, co_primary.asyncify_stack, ASYNCIFY_STACK_BYTES);
  co_running = &co_primary;
}

cothread_t co_active(void) {
  ensure_primary();
  return (cothread_t)co_running;
}

cothread_t co_create(unsigned int size, void (*entry)(void)) {
  ensure_primary();
  cothread_struct* t = (cothread_struct*)calloc(1, sizeof(cothread_struct));
  if (!t) return 0;
  size_t cstack = (size > MIN_CSTACK_BYTES) ? size : DEFAULT_CSTACK_BYTES;  /* ignore tiny Thread::Size */
  t->c_stack = malloc(cstack);
  t->asyncify_stack = malloc(ASYNCIFY_STACK_BYTES);
  t->entry = entry;
  if (!t->c_stack || !t->asyncify_stack) { free(t->c_stack); free(t->asyncify_stack); free(t); return 0; }
  emscripten_fiber_init(&t->fiber, entry_trampoline, t,
                        t->c_stack, cstack, t->asyncify_stack, ASYNCIFY_STACK_BYTES);
  return (cothread_t)t;
}

/* higan/bsnes sometimes use co_derive (caller-provided memory). emscripten_fiber
 * manages its own stacks, so we just create a normal fiber. */
cothread_t co_derive(void* memory, unsigned int size, void (*entry)(void)) {
  (void)memory;
  return co_create(size, entry);
}

void co_delete(cothread_t handle) {
  cothread_struct* t = (cothread_struct*)handle;
  if (!t || t == &co_primary) return;
  free(t->c_stack);
  free(t->asyncify_stack);
  free(t);
}

void co_switch(cothread_t handle) {
  cothread_struct* t = (cothread_struct*)handle;
  cothread_struct* old = co_running;
  co_running = t;
  emscripten_fiber_swap(&old->fiber, &t->fiber);
}

/* Returning true tells bsnes it can do FAST deterministic serialization
 * (synchronize=false, no runToSave) — provided we can snapshot/restore a
 * suspended fiber. We can: co_serialize/co_unserialize below. */
int co_serializable(void) { return 1; }

/* ---- fiber snapshot for run-ahead (same-session save/restore) ----
 * A suspended fiber's full state lives in linear memory: the live C-stack region
 * [stack_ptr, stack_base) and the live Asyncify-stack region [base, asyncify_ptr),
 * plus the fiber struct (stack pointers, rewind id). We snapshot all three. Run-
 * ahead restores into the SAME buffers (addresses unchanged), so the absolute
 * pointers stay valid. Format: [u32 c_used][u32 a_used][struct][c-stack][a-stack].
 * Returns bytes written (0 if it wouldn't fit in cap). */
unsigned co_serialize(cothread_t handle, uint8_t* out, unsigned cap) {
  cothread_struct* t = (cothread_struct*)handle;
  uintptr_t cbase = (uintptr_t)t->fiber.stack_base;
  uintptr_t cptr  = (uintptr_t)t->fiber.stack_ptr;
  uintptr_t abase = (uintptr_t)t->asyncify_stack;
  uintptr_t aptr  = (uintptr_t)t->fiber.asyncify_data.stack_ptr;
  unsigned c_used = (cbase >= cptr) ? (unsigned)(cbase - cptr) : 0u;
  unsigned a_used = (aptr >= abase) ? (unsigned)(aptr - abase) : 0u;
  unsigned total = 8u + (unsigned)sizeof(cothread_struct) + c_used + a_used;
  if (total > cap) return 0u;
  uint8_t* p = out;
  memcpy(p, &c_used, 4); p += 4;
  memcpy(p, &a_used, 4); p += 4;
  memcpy(p, t, sizeof(cothread_struct)); p += sizeof(cothread_struct);
  memcpy(p, (const void*)cptr, c_used); p += c_used;
  memcpy(p, (const void*)abase, a_used); p += a_used;
  return total;
}

void co_unserialize(cothread_t handle, const uint8_t* in) {
  cothread_struct* t = (cothread_struct*)handle;
  const uint8_t* p = in;
  unsigned c_used, a_used;
  memcpy(&c_used, p, 4); p += 4;
  memcpy(&a_used, p, 4); p += 4;
  memcpy(t, p, sizeof(cothread_struct)); p += sizeof(cothread_struct);  /* same-session: buffers unchanged */
  uintptr_t cbase = (uintptr_t)t->fiber.stack_base;
  memcpy((void*)(cbase - c_used), p, c_used); p += c_used;
  memcpy((void*)((uintptr_t)t->asyncify_stack), p, a_used);
}

#ifdef __cplusplus
}
#endif
