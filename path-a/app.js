/* app.js — minimal Path A player.
 * Local ROM read -> optional in-browser patch (RomPatcher) -> EmulatorJS boot.
 * The ROM never leaves the browser. A patch is optional: a ready-to-play hack
 * ROM (or any ROM) boots on its own; supply a patch only if you want to apply one. */
(function () {
  'use strict';

  var EJS_DATA = 'https://cdn.emulatorjs.org/stable/data/';
  var SMW_CRC = 0xb19ed489;   // stock Super Mario World (USA), headerless
  var SMW_SIZE = 524288;

  var state = {
    rom: null, romName: '', headerStripped: false,
    patch: null, patchName: '', patchFormat: null,
    booted: false, wasm: typeof WebAssembly !== 'undefined'
  };

  var $ = function (id) { return document.getElementById(id); };

  function status(msg, cls) {
    var el = $('status');
    el.textContent = msg;
    el.className = 'status' + (cls ? ' ' + cls : '');
  }
  function fmtBytes(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }
  function esc(s) { var d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
  function showErrBtns(show) { $('errbtns').classList.toggle('show', !!show); }

  /* ---------- environment ---------- */
  function detectEnv() {
    var iso = (typeof self !== 'undefined' && self.crossOriginIsolated === true);
    if (!state.wasm) {
      status('This browser cannot run the emulator (WebAssembly is disabled).', 'err');
      $('play').disabled = true;
    }
    if (!iso) {
      var n = $('iso-note');
      n.classList.add('show');
      n.innerHTML = 'Running single-threaded — run-ahead is off. For lowest latency, serve with '
        + '<code>COOP/COEP</code> headers (see <code>serve.mjs</code> / <code>vercel.json</code>).';
    }
  }

  /* ---------- ROM ---------- */
  function loadRom(file) {
    file.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      state.romName = file.name;
      state.headerStripped = (bytes.length % 1024 === 512);
      state.rom = state.headerStripped ? bytes.subarray(512) : bytes;

      var crc = RomPatcher.crc32(state.rom);
      var tag = (state.rom.length === SMW_SIZE && crc === SMW_CRC) ? ' · Super Mario World' : '';
      var hdr = state.headerStripped ? ' · header stripped' : '';
      $('rom-meta').innerHTML = '<b>' + esc(file.name) + '</b> — ' + fmtBytes(state.rom.length) + tag + hdr;
      $('rom-drop').classList.add('set');
      refreshPlay();
    }).catch(function (e) { status('Could not read ROM: ' + e.message, 'err'); });
  }

  /* ---------- patch ---------- */
  function setPatch(bytes, name, bundled) {
    var fmt = RomPatcher.detectFormat(bytes);
    if (!fmt) { status('That file is not a BPS/IPS/UPS patch.', 'err'); return false; }
    state.patch = bytes; state.patchName = name; state.patchFormat = fmt;
    $('patch-meta').innerHTML = '<b>' + esc(name) + '</b> — ' + fmt + (bundled ? ' · bundled' : '')
      + ' <span class="clear" id="patch-clear">remove</span>';
    $('patch-drop').classList.add('set');
    var c = $('patch-clear');
    if (c) c.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); clearPatch(); });
    refreshPlay();
    return true;
  }
  function clearPatch() {
    state.patch = null; state.patchName = ''; state.patchFormat = null;
    $('patch-drop').classList.remove('set');
    $('patch-meta').innerHTML = '';
    $('patch').value = '';
    showErrBtns(false);
    refreshPlay();
  }
  function loadPatchFile(file) {
    file.arrayBuffer().then(function (buf) {
      setPatch(new Uint8Array(buf), file.name, false);
    }).catch(function (e) { status('Could not read patch: ' + e.message, 'err'); });
  }
  function checkBundled() {
    fetch('../hack.bps', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw 0; return r.arrayBuffer();
    }).then(function (buf) {
      var bytes = new Uint8Array(buf);
      if (RomPatcher.detectFormat(bytes)) setPatch(bytes, 'hack.bps', true);
    }).catch(function () { /* no bundled patch — fine, patch is optional */ });
  }

  /* ---------- play ---------- */
  function refreshPlay() {
    if (state.booted) return;
    $('play').disabled = !(state.rom && state.wasm);
    if (state.rom) {
      status(state.patch ? 'Ready — will apply ' + state.patchFormat + ' patch.' : 'Ready to play.', 'ok');
      showErrBtns(false);
    }
  }

  function applyWithFallback(force) {
    var candidates = [state.rom];
    if (!state.headerStripped && state.rom.length % 1024 === 512) candidates.push(state.rom.subarray(512));
    var lastErr = null;
    for (var i = 0; i < candidates.length; i++) {
      try { return { ok: true, bytes: RomPatcher.applyPatch(candidates[i], state.patch, { validate: !force }) }; }
      catch (e) { lastErr = e; }
    }
    return { ok: false, error: lastErr };
  }

  function play(opts) {
    opts = opts || {};
    if (!state.rom) return;

    // No patch (or explicitly skipping): boot the ROM directly.
    if (!state.patch || opts.skipPatch) {
      boot(state.rom, state.romName.replace(/\.[^.]+$/, ''));
      return;
    }

    status('Applying ' + state.patchFormat + ' patch…');
    var r = applyWithFallback(!!opts.force);
    if (!r.ok) {
      var e = r.error || {};
      status('Patch failed: ' + (e.message || e), 'err');
      // Offer escape hatches: play the raw ROM, or force past the CRC check.
      if (e.code === 'SOURCE_CRC' || e.code === 'TARGET_CRC') showErrBtns(true);
      return;
    }
    if (opts.force) status('Patched (verification skipped).', 'ok');
    boot(r.bytes, (state.patchName || state.romName).replace(/\.[^.]+$/, ''));
  }

  /* ---------- EmulatorJS ---------- */
  function boot(romBytes, name) {
    state.booted = true;
    var useThreads = (self.crossOriginIsolated === true);

    window.EJS_player = '#game';
    window.EJS_core = $('core').value;
    window.EJS_pathtodata = EJS_DATA;
    window.EJS_threads = useThreads;
    window.EJS_startOnLoaded = true;
    window.EJS_gameName = name || 'Game';
    window.EJS_color = '#7c83ff';
    window.EJS_gameUrl = URL.createObjectURL(new Blob([romBytes]));
    // NOTE: EmulatorJS does not expose RetroArch's run-ahead, so there is no
    // reliable way to remove SMW's internal input lag from here. Threads (only
    // when cross-origin isolated) are the main performance lever Path A can pull.
    if (!useThreads) {
      console.warn('[kaizo] Not cross-origin isolated → single-threaded → expect more stutter and input lag. '
        + 'Serve with COOP/COEP headers (run: node serve.mjs) to enable threads.');
    }
    console.info('[kaizo] boot: core=' + window.EJS_core + ' threads=' + useThreads
      + ' crossOriginIsolated=' + (self.crossOriginIsolated === true));

    status('Booting…', 'ok');
    $('now-playing').textContent = name || 'Now playing';
    $('stage').classList.add('show');
    $('play').disabled = true;

    var s = document.createElement('script');
    s.src = EJS_DATA + 'loader.js';
    s.crossOrigin = 'anonymous';
    s.onerror = function () { status('Could not load the emulator from the CDN (check your connection).', 'err'); };
    document.body.appendChild(s);
    $('stage').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ---------- wiring ---------- */
  function wireZone(zoneId, onFile) {
    var el = $(zoneId), input = el.querySelector('input[type=file]');
    input.addEventListener('change', function () { if (input.files[0]) onFile(input.files[0]); });
    ['dragenter', 'dragover'].forEach(function (ev) {
      el.addEventListener(ev, function (e) { e.preventDefault(); el.classList.add('hot'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      el.addEventListener(ev, function (e) { e.preventDefault(); el.classList.remove('hot'); });
    });
    el.addEventListener('drop', function (e) { if (e.dataTransfer.files[0]) onFile(e.dataTransfer.files[0]); });
  }

  function init() {
    detectEnv();
    wireZone('rom-drop', loadRom);
    wireZone('patch-drop', loadPatchFile);
    $('play').addEventListener('click', function () { play(); });
    $('skip').addEventListener('click', function () { play({ skipPatch: true }); });
    $('force').addEventListener('click', function () { play({ force: true }); });
    $('reload').addEventListener('click', function () { location.reload(); });
    checkBundled();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
