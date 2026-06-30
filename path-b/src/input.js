/* input.js — unified input (§3.5): keyboard + Gamepad API + WebHID.
 *
 * Keyboard & WebHID are event-driven (latched the instant they fire). Gamepad is
 * polled late (once per main-thread rAF, right before frames are queued). All
 * three are OR-combined and pushed to the emulator's input target via setButton,
 * which writes either a plain array (main thread) or a SharedArrayBuffer (worker). */

export const PAD = {
  B: 0, Y: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7,
  A: 8, X: 9, L: 10, R: 11
};

const KEYMAP = {
  KeyZ: PAD.B, KeyX: PAD.A, KeyA: PAD.Y, KeyS: PAD.X,
  KeyQ: PAD.L, KeyW: PAD.R,
  Enter: PAD.START, ShiftRight: PAD.SELECT, ShiftLeft: PAD.SELECT, Backspace: PAD.SELECT,
  ArrowUp: PAD.UP, ArrowDown: PAD.DOWN, ArrowLeft: PAD.LEFT, ArrowRight: PAD.RIGHT
};

// Standard-mapping gamepad button index -> SNES pad id, by physical position
// (bottom=B, right=A, left=Y, top=X — the SNES/Nintendo layout).
const GP = { 0: PAD.B, 1: PAD.A, 2: PAD.Y, 3: PAD.X, 4: PAD.L, 5: PAD.R, 6: PAD.L, 7: PAD.R, 8: PAD.SELECT, 9: PAD.START, 12: PAD.UP, 13: PAD.DOWN, 14: PAD.LEFT, 15: PAD.RIGHT };

export class InputManager {
  constructor(setButton) {
    this.set = setButton;                 // (id, 0|1)
    this.kb = new Int8Array(16);
    this.gp = new Int8Array(16);
    this.hid = new Int8Array(16);
    this.gamepadConnected = false;
    this.hidDevice = null;
    this.hidMap = null;                   // [{id, byte, mask}] from calibration
    this._binding = null;
  }
  _commit() { for (let i = 0; i < 16; i++) this.set(i, (this.kb[i] | this.gp[i] | this.hid[i]) ? 1 : 0); }

  attachKeyboard(target = window) {
    const on = (v) => (e) => { const id = KEYMAP[e.code]; if (id === undefined) return; this.kb[id] = v; this._commit(); e.preventDefault(); };
    target.addEventListener('keydown', on(1));
    target.addEventListener('keyup', on(0));
  }

  // Called once per main-thread rAF.
  pollGamepad() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    let pad = null;
    for (const p of pads) { if (p && p.connected) { pad = p; break; } }
    this.gamepadConnected = !!pad;
    if (!pad) { if (this.gp.some((v) => v)) { this.gp.fill(0); this._commit(); } return; }
    this.gp.fill(0);
    for (const k in GP) { const b = pad.buttons[k]; if (b && (b.pressed || b.value > 0.5)) this.gp[GP[k]] = 1; }
    const ax = pad.axes[0] || 0, ay = pad.axes[1] || 0, th = 0.4;
    if (ax < -th) this.gp[PAD.LEFT] = 1; else if (ax > th) this.gp[PAD.RIGHT] = 1;
    if (ay < -th) this.gp[PAD.UP] = 1; else if (ay > th) this.gp[PAD.DOWN] = 1;
    this._commit();
  }

  /* ---- WebHID (Chrome): direct device reports, lower latency than Gamepad API ---- */
  get hidSupported() { return typeof navigator !== 'undefined' && 'hid' in navigator; }

  async connectHID() {
    if (!this.hidSupported) throw new Error('WebHID not supported in this browser');
    const devices = await navigator.hid.requestDevice({ filters: [] });
    const dev = devices && devices[0];
    if (!dev) return null;
    if (!dev.opened) await dev.open();
    this.hidDevice = dev;
    dev.addEventListener('inputreport', (e) => this._onReport(e));
    return dev;
  }
  _onReport(e) {
    const data = new Uint8Array(e.data.buffer);
    if (this._binding) { this._capture(data); return; }
    if (!this.hidMap) return;
    for (const m of this.hidMap) this.hid[m.id] = (data[m.byte] & m.mask) ? 1 : 0;
    this._commit();
  }
  // Resolve once a rising bit is seen; stores {byte,mask} for `id`.
  bindButton(id) {
    return new Promise((resolve) => { this._binding = { id, baseline: null, resolve }; });
  }
  _capture(data) {
    const b = this._binding;
    if (!b.baseline) { b.baseline = data.slice(); return; }
    for (let i = 0; i < data.length; i++) {
      const rising = data[i] & ~b.baseline[i];   // bits that went 0 -> 1
      if (rising) {
        this.hidMap = (this.hidMap || []).filter((m) => m.id !== b.id);
        this.hidMap.push({ id: b.id, byte: i, mask: rising });
        this._binding = null;
        b.resolve({ id: b.id, byte: i, mask: rising });
        return;
      }
    }
  }
}
