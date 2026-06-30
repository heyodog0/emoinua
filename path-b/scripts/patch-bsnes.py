#!/usr/bin/env python3
# bsnes-rewind fork patch: replace bsnes-jg's serializeStack (which raw-copies the
# cothread_t as a flat Thread::Size buffer) with a fiber-aware snapshot, so fast
# deterministic serialization (co_serializable()==true, no runToSave) works under
# WASM/emscripten_fiber. Idempotent. Usage: patch-bsnes.py <bsnes-jg-src-dir>
import sys, os

src = sys.argv[1]
p = os.path.join(src, "src", "sfc.cpp")
s = open(p).read()

OLD = """void Thread::serializeStack(serializer& s) {
  static uint8_t stack[Thread::Size];
  bool active = co_active() == thread;

  if(s.mode() == serializer::Size) {
    s.array(stack, Thread::Size);
    s.boolean(active);
  }

  if(s.mode() == serializer::Load) {
    s.array(stack, Thread::Size);
    s.boolean(active);
    std::memcpy(thread, stack, Thread::Size);
    if(active) scheduler.active = thread;
  }

  if(s.mode() == serializer::Save) {
    std::memcpy(stack, thread, Thread::Size);
    s.array(stack, Thread::Size);
    s.boolean(active);
  }
}"""

NEW = """// bsnes-rewind: snapshot the emscripten_fiber's live stacks (libco WASM backend),
// not a flat Thread::Size buffer (the cothread_t isn't one under WASM).
extern "C" unsigned co_serialize(cothread_t, uint8_t*, unsigned);
extern "C" void co_unserialize(cothread_t, const uint8_t*);
void Thread::serializeStack(serializer& s) {
  static const unsigned CO_SNAP_MAX = 262144u;
  static uint8_t buf[CO_SNAP_MAX];
  bool active = co_active() == thread;
  if(s.mode() == serializer::Size) { s.array(buf, CO_SNAP_MAX); s.boolean(active); }
  if(s.mode() == serializer::Save) { std::memset(buf, 0, CO_SNAP_MAX); co_serialize(thread, buf, CO_SNAP_MAX); s.array(buf, CO_SNAP_MAX); s.boolean(active); }
  if(s.mode() == serializer::Load) { s.array(buf, CO_SNAP_MAX); s.boolean(active); co_unserialize(thread, buf); if(active) scheduler.active = thread; }
}"""

if "co_serialize" in s:
    print("patch-bsnes: serializeStack already patched")
elif OLD in s:
    open(p, "w").write(s.replace(OLD, NEW))
    print("patch-bsnes: serializeStack patched")
else:
    print("patch-bsnes: ERROR could not find serializeStack to patch", file=sys.stderr)
    sys.exit(1)

# Bsnes::serialize hardcodes synchronize=true (forces slow runToSave). Pass false:
# System::serialize keeps it false only when co_serializable() is true (it is, for us),
# so this enables the FAST fiber-snapshot path for run-ahead.
b = os.path.join(src, "src", "bsnes.cpp")
bs = open(b).read()
# serialize() AND serializeSize() must use the SAME synchronize value, else the
# reported size (synchronize=true: no stacks) won't match what serialize writes
# (synchronize=false: fiber-snapshot stacks) -> overflow.
n = bs.count("system.serialize(true)") + bs.count("system.serializeSize(true)")
bs = bs.replace("system.serializeSize(true)", "system.serializeSize(false)")
bs = bs.replace("system.serialize(true)", "system.serialize(false)")
if n:
    open(b, "w").write(bs)
    print("patch-bsnes: Bsnes serialize + serializeSize -> synchronize=false")
else:
    print("patch-bsnes: Bsnes::serialize already false (or not found)")
