/*
 * RomPatcher.js — self-contained, dependency-free ROM patch applier.
 *
 * Implements BPS, IPS and UPS patching directly over Uint8Arrays, with CRC32
 * verification for BPS/UPS. Exposes a tiny global API matching the shape used
 * in the build runbook:
 *
 *     RomPatcher.applyPatch(romBytes, patchBytes) -> Uint8Array
 *
 * Everything runs in the browser; no ROM ever leaves the page.
 *
 * Format references:
 *   IPS — https://zerosoft.zophar.net/ips.php
 *   BPS — byuu's beat spec (bps_spec.md)
 *   UPS — byuu's ups spec
 */
(function (global) {
  'use strict';

  /* ---- CRC32 (zlib/PNG polynomial) ------------------------------------ */
  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes, start, end) {
    start = start || 0;
    end = (end === undefined) ? bytes.length : end;
    var c = 0xffffffff;
    for (var i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function hex(n) { return ('00000000' + (n >>> 0).toString(16)).slice(-8); }

  /* ---- Errors --------------------------------------------------------- */
  function RomPatcherError(message, code, detail) {
    this.name = 'RomPatcherError';
    this.message = message;
    this.code = code || 'ERROR';
    this.detail = detail || null;
  }
  RomPatcherError.prototype = Object.create(Error.prototype);
  RomPatcherError.prototype.constructor = RomPatcherError;

  /* ---- Reader: variable-length numbers used by BPS/UPS ----------------- */
  function Reader(bytes) { this.b = bytes; this.o = 0; }
  // Multiply (not bit-shift) the running scale so files >256MB never overflow
  // the 32-bit bitwise domain — SNES ROMs are tiny, but this keeps it correct.
  Reader.prototype.vlv = function () {
    var data = 0, shift = 1, x;
    while (true) {
      x = this.b[this.o++];
      data += (x & 0x7f) * shift;
      if (x & 0x80) break;
      shift *= 0x80;
      data += shift;
    }
    return data;
  };
  Reader.prototype.signed = function () {
    var data = this.vlv();
    var neg = data % 2;
    var mag = (data - neg) / 2;
    return neg ? -mag : mag;
  };

  function readLE32(b, off) {
    return ((b[off]) | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
  }

  function magicIs(b, str) {
    if (b.length < str.length) return false;
    for (var i = 0; i < str.length; i++) if (b[i] !== str.charCodeAt(i)) return false;
    return true;
  }

  /* ---- Format detection ----------------------------------------------- */
  function detectFormat(patch) {
    if (magicIs(patch, 'PATCH')) return 'IPS';
    if (magicIs(patch, 'BPS1')) return 'BPS';
    if (magicIs(patch, 'UPS1')) return 'UPS';
    return null;
  }

  /* ---- BPS ------------------------------------------------------------ */
  function applyBPS(source, patch, validate) {
    var r = new Reader(patch);
    r.o = 4; // skip "BPS1"
    var sourceSize = r.vlv();
    var targetSize = r.vlv();
    var metaSize = r.vlv();
    r.o += metaSize; // skip metadata block

    if (validate && source.length !== sourceSize) {
      // not fatal on its own — CRC below is authoritative — but a strong hint
    }

    var target = new Uint8Array(targetSize);
    var outPos = 0, srcRel = 0, tgtRel = 0;
    var end = patch.length - 12;

    while (r.o < end) {
      var data = r.vlv();
      var command = data % 4;
      var length = (data - command) / 4 + 1;
      switch (command) {
        case 0: // SourceRead: copy from source at the current output position
          while (length-- > 0) { target[outPos] = source[outPos]; outPos++; }
          break;
        case 1: // TargetRead: copy literal bytes from the patch
          while (length-- > 0) { target[outPos++] = patch[r.o++]; }
          break;
        case 2: // SourceCopy: copy from a moving cursor in source
          srcRel += r.signed();
          while (length-- > 0) { target[outPos++] = source[srcRel++]; }
          break;
        case 3: // TargetCopy: copy from a moving cursor in already-written output
          tgtRel += r.signed();
          while (length-- > 0) { target[outPos++] = target[tgtRel++]; }
          break;
      }
    }

    if (validate) {
      var expSrc = readLE32(patch, patch.length - 12);
      var expTgt = readLE32(patch, patch.length - 8);
      var expPatch = readLE32(patch, patch.length - 4);
      var gotSrc = crc32(source);
      if (gotSrc !== expSrc) {
        throw new RomPatcherError(
          'Source ROM does not match this patch (CRC32 expected ' + hex(expSrc) +
          ', got ' + hex(gotSrc) + '). Wrong base ROM, or a copier header needs stripping.',
          'SOURCE_CRC', { expected: expSrc, actual: gotSrc });
      }
      var gotTgt = crc32(target);
      if (gotTgt !== expTgt) {
        throw new RomPatcherError(
          'Patched output failed verification (CRC32 expected ' + hex(expTgt) +
          ', got ' + hex(gotTgt) + ').', 'TARGET_CRC', { expected: expTgt, actual: gotTgt });
      }
      var gotPatch = crc32(patch, 0, patch.length - 4);
      if (gotPatch !== expPatch) {
        throw new RomPatcherError(
          'Patch file is corrupt (CRC32 expected ' + hex(expPatch) +
          ', got ' + hex(gotPatch) + ').', 'PATCH_CRC', { expected: expPatch, actual: gotPatch });
      }
    }
    return target;
  }

  /* ---- UPS ------------------------------------------------------------ */
  function applyUPS(source, patch, validate) {
    var r = new Reader(patch);
    r.o = 4; // skip "UPS1"
    r.vlv(); // inputSize  (informational)
    var outSize = r.vlv();
    var out = new Uint8Array(outSize);

    var ip = 0; // shared cursor through source
    var op = 0; // cursor through output
    function readIn() { return (ip < source.length) ? source[ip++] : (ip++, 0); }

    var end = patch.length - 12;
    while (r.o < end) {
      var length = r.vlv();
      while (length-- > 0) out[op++] = readIn();
      while (true) {
        var x = patch[r.o++];
        out[op++] = x ^ readIn();
        if (x === 0) break;
      }
    }
    while (op < outSize) out[op++] = readIn();

    if (validate) {
      var expIn = readLE32(patch, patch.length - 12);
      var expOut = readLE32(patch, patch.length - 8);
      var expPatch = readLE32(patch, patch.length - 4);
      var gotIn = crc32(source);
      if (gotIn !== expIn) {
        throw new RomPatcherError(
          'Source ROM does not match this patch (CRC32 expected ' + hex(expIn) +
          ', got ' + hex(gotIn) + ').', 'SOURCE_CRC', { expected: expIn, actual: gotIn });
      }
      var gotOut = crc32(out);
      if (gotOut !== expOut) {
        throw new RomPatcherError(
          'Patched output failed verification (CRC32 expected ' + hex(expOut) +
          ', got ' + hex(gotOut) + ').', 'TARGET_CRC', { expected: expOut, actual: gotOut });
      }
      var gotPatch = crc32(patch, 0, patch.length - 4);
      if (gotPatch !== expPatch) {
        throw new RomPatcherError(
          'Patch file is corrupt (CRC32 expected ' + hex(expPatch) +
          ', got ' + hex(gotPatch) + ').', 'PATCH_CRC', { expected: expPatch, actual: gotPatch });
      }
    }
    return out;
  }

  /* ---- IPS (no checksums in the format) ------------------------------- */
  function applyIPS(source, patch) {
    var out = source.slice();            // start from a copy of the ROM
    var size = out.length;
    function ensure(n) {
      if (n > out.length) {
        var cap = out.length || 1;
        while (cap < n) cap *= 2;
        var nb = new Uint8Array(cap);
        nb.set(out);
        out = nb;
      }
      if (n > size) size = n;
    }

    var o = 5; // skip "PATCH"
    while (o + 3 <= patch.length) {
      // EOF marker?
      if (patch[o] === 0x45 && patch[o + 1] === 0x4f && patch[o + 2] === 0x46) {
        o += 3;
        // optional 3-byte truncate extension
        if (patch.length - o === 3) {
          size = (patch[o] << 16) | (patch[o + 1] << 8) | patch[o + 2];
        }
        break;
      }
      var offset = (patch[o] << 16) | (patch[o + 1] << 8) | patch[o + 2]; o += 3;
      var len = (patch[o] << 8) | patch[o + 1]; o += 2;
      if (len === 0) { // RLE record
        var run = (patch[o] << 8) | patch[o + 1]; o += 2;
        var val = patch[o]; o += 1;
        ensure(offset + run);
        for (var i = 0; i < run; i++) out[offset + i] = val;
      } else {
        ensure(offset + len);
        for (var j = 0; j < len; j++) out[offset + j] = patch[o + j];
        o += len;
      }
    }
    return out.subarray(0, size);
  }

  /* ---- Public API ----------------------------------------------------- */
  function applyPatch(romBytes, patchBytes, opts) {
    opts = opts || {};
    var validate = opts.validate !== false;
    if (!(romBytes instanceof Uint8Array)) romBytes = new Uint8Array(romBytes);
    if (!(patchBytes instanceof Uint8Array)) patchBytes = new Uint8Array(patchBytes);

    var fmt = detectFormat(patchBytes);
    if (!fmt) {
      throw new RomPatcherError(
        'Unrecognized patch format — expected a .bps, .ips or .ups file.', 'BAD_FORMAT');
    }
    if (fmt === 'BPS') return applyBPS(romBytes, patchBytes, validate);
    if (fmt === 'UPS') return applyUPS(romBytes, patchBytes, validate);
    return applyIPS(romBytes, patchBytes);
  }

  global.RomPatcher = {
    applyPatch: applyPatch,
    detectFormat: detectFormat,
    crc32: crc32,
    hex: hex,
    RomPatcherError: RomPatcherError
  };
})(typeof window !== 'undefined' ? window : this);
