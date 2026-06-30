/* ui.js — minimal boot-and-play.
 * Auto-loads a ROM (a remembered one, else a local default) so there's nothing to
 * click. No chrome: just the game, a zoomable canvas, and a bar that hides until
 * you reach the bottom edge. */
import { Emulator } from './frontend.js';
import { WorkerEmulator } from './worker-emulator.js';
import { BsnesEmulator } from './bsnes-emulator.js';

const $ = (id) => document.getElementById(id);
const RomPatcher = window.RomPatcher;

// Local-dev auto-load (rom_stuff/ is gitignored). First that exists wins; if none
// resolve (e.g. the deployed site), the drop zone appears. A ROM picked via the
// "rom" button is remembered in IndexedDB and always takes priority over these.
const AUTO_ROMS = [
  '../rom_stuff/Kaizo Kindergarten v1.09 (1).sfc',
  '../rom_stuff/Kaizo Mario (English).sfc',
  '../rom_stuff/Super Mario World (USA).sfc',
];

const state = { rom: null, headerStripped: false, patch: null, emu: null, started: false };

function status(msg) { const e = $('status'); if (e) e.textContent = msg || ''; }

/* ---- ROM persistence (IndexedDB: binary, stays on device) ---- */
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('kaizo', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function idbSet(k, v) { const d = await idb(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = () => rej(t.error); }); }
async function idbGet(k) { const d = await idb(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readonly'); const q = t.objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }

function setRomBytes(buf) {
  const bytes = new Uint8Array(buf);
  state.headerStripped = (bytes.length % 1024 === 512);
  state.rom = state.headerStripped ? bytes.subarray(512) : bytes;
}
function applyPatch() {
  if (!state.patch) return state.rom;
  const tries = [state.rom];
  if (!state.headerStripped && state.rom.length % 1024 === 512) tries.push(state.rom.subarray(512));
  let err;
  for (const src of tries) { try { return RomPatcher.applyPatch(src, state.patch, { validate: true }); } catch (e) { err = e; } }
  throw err;
}

/* ---- canvas zoom (scroll over the game, or - = 0 keys; remembered) ---- */
let zoom = localStorage.getItem('zoom') || 'fit';   // 'fit' or a CSS-pixel height
function applyZoom() {
  const c = $('screen'); if (!c) return;
  if (zoom === 'fit') { c.style.maxHeight = ''; c.style.maxWidth = ''; c.style.height = 'auto'; c.style.width = 'min(100vw, calc((100vh - 34px) * 256 / 224))'; }
  else { c.style.maxHeight = 'none'; c.style.maxWidth = 'none'; c.style.width = 'auto'; c.style.height = parseInt(zoom, 10) + 'px'; }
  $('zoominfo').textContent = zoom === 'fit' ? 'fit' : Math.round(parseInt(zoom, 10) / 224 * 100) + '%';
}
function curH() { return zoom === 'fit' ? $('screen').getBoundingClientRect().height : parseInt(zoom, 10); }
function setZoom(z) { zoom = z; if (z === 'fit') localStorage.removeItem('zoom'); else localStorage.setItem('zoom', String(z)); applyZoom(); }

/* ---- play ---- */
function resumeAudioOnGesture() {
  const r = () => { try { state.emu && state.emu.audio && state.emu.audio.resume(); } catch {} };
  r();
  const once = () => { r(); window.removeEventListener('pointerdown', once); window.removeEventListener('keydown', once); };
  window.addEventListener('pointerdown', once); window.addEventListener('keydown', once);
}

async function play() {
  if (!state.rom || state.started) return;
  state.started = true;
  let romBytes;
  try { romBytes = applyPatch(); } catch (e) { status('patch failed: ' + (e.message || e)); $('setup').classList.add('show'); state.started = false; return; }
  try {
    const core = $('core').value;
    const E = (core === 'bsnes-rewind' || core === 'bsnes-mercury') ? BsnesEmulator
      : (WorkerEmulator.supported() ? WorkerEmulator : Emulator);
    state.emu = new E($('screen'));
    await state.emu.init(core);
    state.emu.attachKeyboard(window);
    { // apply remembered run-ahead (else keep the core's default), reflect in the bar
      const ra = parseInt(localStorage.getItem('runahead') ?? String(state.emu.runahead ?? 1), 10);
      if (state.emu.setRunahead) state.emu.setRunahead(ra);
      $('rainfo').textContent = String(state.emu.runahead ?? ra);
    }
    state.emu.onhud = ({ fps, gp }) => { $('hud').textContent = fps + ' fps' + (gp ? ' 🎮' : ''); };
    await state.emu.loadROM(romBytes);
    await state.emu.initAudio();
    $('setup').classList.remove('show');
    document.body.classList.add('playing');   // reveal the canvas (hidden until now so the drop zone stays centered)
    state.emu.start();
    applyZoom();
    resumeAudioOnGesture();
  } catch (e) { status('failed: ' + (e.message || e)); $('setup').classList.add('show'); state.started = false; console.error(e); }
}

/* ---- ROM input ---- */
async function useFile(file) {
  const buf = await file.arrayBuffer();
  await idbSet('rom', { name: file.name, bytes: buf }).catch(() => {});   // remember (takes priority)
  location.reload();
}
(() => {
  const el = $('rom-drop'), input = el.querySelector('input');
  input.addEventListener('change', () => input.files[0] && useFile(input.files[0]));
  ['dragenter', 'dragover'].forEach((ev) => el.addEventListener(ev, (e) => { e.preventDefault(); el.classList.add('hot'); }));
  ['dragleave', 'drop'].forEach((ev) => el.addEventListener(ev, (e) => { e.preventDefault(); el.classList.remove('hot'); }));
  el.addEventListener('drop', (e) => e.dataTransfer.files[0] && useFile(e.dataTransfer.files[0]));
})();

/* ---- minimal controls ---- */
$('reset').addEventListener('click', () => state.emu && state.emu.reset());
$('changerom').addEventListener('click', () => $('rom').click());     // pick a different ROM
$('core').addEventListener('change', () => { localStorage.setItem('core', $('core').value); location.reload(); });

// zoom: + / − buttons (and - = 0 keys); no wheel — trackpad scroll triggered it by accident
const zoomBy = (f) => setZoom(Math.max(112, Math.min(2400, Math.round(curH() * f))));
$('zoomin').addEventListener('click', () => zoomBy(1.15));
$('zoomout').addEventListener('click', () => zoomBy(1 / 1.15));
$('zoominfo').addEventListener('click', () => setZoom('fit'));
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT') return;
  if (e.key === '0') setZoom('fit');
  else if (e.key === '-' || e.key === '_') zoomBy(1 / 1.15);
  else if (e.key === '=' || e.key === '+') zoomBy(1.15);
});

// drag any corner of the game to resize (sizes about the center, aspect-locked)
function gripDrag(e) {
  e.preventDefault();
  const move = (ev) => {
    const r = $('screen').getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const h = Math.max(Math.abs(ev.clientY - cy) * 2, Math.abs(ev.clientX - cx) * 2 * 224 / 256);
    setZoom(Math.max(112, Math.min(2400, Math.round(h))));
  };
  const up = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); };
  document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
}
for (const g of document.querySelectorAll('.grip')) g.addEventListener('pointerdown', gripDrag);

// run-ahead: − / + in the bar (frames; higher = less input lag, more CPU). Persisted.
function setRA(n) {
  n = Math.max(0, Math.min(4, n));
  localStorage.setItem('runahead', String(n));
  $('rainfo').textContent = String(n);
  if (state.emu && state.emu.setRunahead) state.emu.setRunahead(n);
}
$('raless').addEventListener('click', () => setRA((parseInt($('rainfo').textContent, 10) || 0) - 1));
$('ramore').addEventListener('click', () => setRA((parseInt($('rainfo').textContent, 10) || 0) + 1));
$('rainfo').textContent = localStorage.getItem('runahead') ?? '1';

// bar visible by default; "hide" -> auto mode (reveals only when pointer nears the bottom)
let barHidden = localStorage.getItem('barHidden') === '1';
function applyBar() {
  $('bar').classList.toggle('auto', barHidden);
  if (!barHidden) $('bar').classList.remove('show');
  $('hidebar').textContent = barHidden ? 'show' : 'hide';
}
$('hidebar').addEventListener('click', () => { barHidden = !barHidden; localStorage.setItem('barHidden', barHidden ? '1' : '0'); applyBar(); });
window.addEventListener('mousemove', (e) => {
  if (!barHidden) return;
  $('bar').classList.toggle('show', e.clientY > window.innerHeight - 46 || $('bar').matches(':hover'));
});
applyBar();

/* ---- bundled patch (optional, for the hosted product) ---- */
const patchReady = fetch('./hack.bps', { cache: 'no-store' })
  .then((r) => r.ok ? r.arrayBuffer() : Promise.reject())
  .then((buf) => { const b = new Uint8Array(buf); if (RomPatcher.detectFormat(b)) state.patch = b; })
  .catch(() => {});

/* ---- startup: remembered ROM > local default > drop zone ---- */
(async () => {
  if (typeof WebAssembly === 'undefined') { status('WebAssembly is disabled — cannot run.'); $('setup').classList.add('show'); return; }
  const savedCore = localStorage.getItem('core');
  if (savedCore && [...$('core').options].some((o) => o.value === savedCore)) $('core').value = savedCore;
  applyZoom();
  await patchReady;

  let saved = null; try { saved = await idbGet('rom'); } catch {}
  if (saved && saved.bytes) { setRomBytes(saved.bytes); return play(); }

  // AUTO_ROMS is a LOCAL-DEV convenience only (rom_stuff/ isn't deployed). On the
  // hosted site we never auto-fetch a ROM — the user supplies their own (then it's
  // remembered in IndexedDB for next time).
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  if (isLocal) {
    for (const url of AUTO_ROMS) {
      try { const r = await fetch(encodeURI(url), { cache: 'no-store' }); if (r.ok) { setRomBytes(await r.arrayBuffer()); return play(); } } catch {}
    }
  }
  $('setup').classList.add('show');                    // nothing remembered -> drop zone
})();
