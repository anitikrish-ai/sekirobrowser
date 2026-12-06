/**
 * Sekiro Browser Edition — Real-Time Input Mapping & Windows Host Injection Engine
 *
 * Maps Desktop Keyboard, Pointer-Lock Mouse, W3C Gamepad, and Mobile Multi-Touch
 * controls directly to Sekiro's native XInput (Xbox 360 Controller via ViGEmBus)
 * and Win32 SendInput scan codes.
 */

const { spawn } = require('child_process');
const path = require('path');

// XInput button bitmasks (XINPUT_GAMEPAD_*)
const XINPUT_BUTTONS = {
  DPAD_UP:        0x0001,
  DPAD_DOWN:      0x0002,
  DPAD_LEFT:      0x0004,
  DPAD_RIGHT:     0x0008,
  START:          0x0010,
  BACK:           0x0020,
  LEFT_THUMB:     0x0040, // Crouch / Stealth
  RIGHT_THUMB:    0x0080, // Lock-On / Camera Reset
  LEFT_SHOULDER:  0x0100, // Deflect / Guard (L1 / LB)
  RIGHT_SHOULDER: 0x0200, // Attack (R1 / RB)
  A:              0x1000, // Jump
  B:              0x2000, // Dodge / Step / Sprint
  X:              0x4000, // Interact / Collect Loot / Hug Wall
  Y:              0x8000  // Use Quick Item / Healing Gourd / Switch Prosthetic
};

// Default Sekiro action-to-XInput & Keyboard mapping table
const SEKIRO_ACTIONS = {
  attack:     { xinputButton: XINPUT_BUTTONS.RIGHT_SHOULDER, mouseButton: 'left',  vkCode: 0x01, label: 'Attack (Kusabimaru)' },
  deflect:    { xinputButton: XINPUT_BUTTONS.LEFT_SHOULDER,  mouseButton: 'right', vkCode: 0x02, label: 'Deflect / Guard' },
  jump:       { xinputButton: XINPUT_BUTTONS.A,              key: 'Space',         vkCode: 0x20, scanCode: 0x39, label: 'Jump' },
  dodge:      { xinputButton: XINPUT_BUTTONS.B,              key: 'ShiftLeft',     vkCode: 0xA0, scanCode: 0x2A, label: 'Dodge / Sprint' },
  interact:   { xinputButton: XINPUT_BUTTONS.X,              key: 'KeyE',          vkCode: 0x45, scanCode: 0x12, label: 'Interact / Loot' },
  crouch:     { xinputButton: XINPUT_BUTTONS.LEFT_THUMB,     key: 'KeyQ',          vkCode: 0x51, scanCode: 0x10, label: 'Crouch / Stealth' },
  lockOn:     { xinputButton: XINPUT_BUTTONS.RIGHT_THUMB,    mouseButton: 'middle',vkCode: 0x04, scanCode: 0x13, label: 'Camera Lock-On' },
  useItem:    { xinputButton: XINPUT_BUTTONS.Y,              key: 'KeyR',          vkCode: 0x52, scanCode: 0x13, label: 'Use Healing Gourd / Item' },
  prosthetic: { xinputTrigger: 'rightTrigger',               key: 'ControlLeft',   vkCode: 0xA2, scanCode: 0x1D, label: 'Use Prosthetic Tool' },
  grapple:    { xinputTrigger: 'leftTrigger',                key: 'KeyF',          vkCode: 0x46, scanCode: 0x21, label: 'Grappling Hook' },
  dpadUp:     { xinputButton: XINPUT_BUTTONS.DPAD_UP,        key: 'ArrowUp',       vkCode: 0x26, scanCode: 0x48, label: 'Cycle Quick Item' },
  dpadDown:   { xinputButton: XINPUT_BUTTONS.DPAD_DOWN,      key: 'ArrowDown',     vkCode: 0x28, scanCode: 0x50, label: 'Eavesdrop / Cycle Item' },
  dpadLeft:   { xinputButton: XINPUT_BUTTONS.DPAD_LEFT,      key: 'ArrowLeft',     vkCode: 0x25, scanCode: 0x4B, label: 'Cycle Combat Art / Left' },
  dpadRight:  { xinputButton: XINPUT_BUTTONS.DPAD_RIGHT,     key: 'ArrowRight',    vkCode: 0x27, scanCode: 0x4D, label: 'Switch Prosthetic Tool' },
  pauseMenu:  { xinputButton: XINPUT_BUTTONS.START,          key: 'Escape',        vkCode: 0x1B, scanCode: 0x01, label: 'Pause / Equipment Menu' }
};

function clampAxis(val) {
  const n = Number(val) || 0;
  return Math.max(-1, Math.min(1, n));
}

function floatToInt16(val) {
  const clamped = clampAxis(val);
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

function floatToTriggerUint8(val) {
  const n = Math.max(0, Math.min(1, Number(val) || 0));
  return Math.round(n * 255);
}

/**
 * Maintains the composite controller and keyboard/mouse state for a connected player
 * and dispatches low-latency updates to the Windows native input worker.
 */
class SekiroInputEngine {
  constructor(options = {}) {
    this.dryRun = options.dryRun !== undefined ? options.dryRun : process.platform !== 'win32';
    this.state = {
      buttonsMask: 0,
      leftTrigger: 0,
      rightTrigger: 0,
      lx: 0,
      ly: 0,
      rx: 0,
      ry: 0,
      pressedKeys: new Set(),
      mouseButtons: { left: false, right: false, middle: false }
    };
    this.worker = null;
    this.dispatchedFrames = 0;
  }

  startNativeWorker() {
    if (this.dryRun) {
      return;
    }
    const scriptPath = path.join(__dirname, 'windows-input-worker.ps1');
    this.worker = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath
    ], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
  }

  stopNativeWorker() {
    this.resetAllInputs();
    if (this.worker) {
      this.worker.kill();
      this.worker = null;
    }
  }

  /**
   * Processes a structured input packet from WebRTC DataChannel or WebSocket.
   */
  processInputMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return null;
    }

    switch (msg.type) {
      case 'touch_state':
      case 'gamepad_state':
        return this.applyControllerFrame(msg);

      case 'action_button':
        return this.applyActionButton(msg.action, Boolean(msg.pressed));

      case 'touch_look':
      case 'mouse_move':
        return this.applyCameraDelta(Number(msg.dx) || 0, Number(msg.dy) || 0);

      case 'mouse_button':
        return this.applyMouseButton(msg.button, Boolean(msg.pressed));

      case 'key_event':
        return this.applyKeyEvent(msg.code, Boolean(msg.pressed));

      case 'reset_all':
        return this.resetAllInputs();

      default:
        return null;
    }
  }

  applyControllerFrame(frame) {
    let mask = 0;
    if (Array.isArray(frame.actions)) {
      for (const act of frame.actions) {
        const def = SEKIRO_ACTIONS[act];
        if (def && def.xinputButton) {
          mask |= def.xinputButton;
        }
      }
    }
    if (typeof frame.buttonsMask === 'number') {
      mask |= (frame.buttonsMask & 0xFFFF);
    }

    this.state.buttonsMask = mask;
    this.state.lx = floatToInt16(frame.lx);
    this.state.ly = floatToInt16(frame.ly);
    this.state.rx = floatToInt16(frame.rx);
    this.state.ry = floatToInt16(frame.ry);
    this.state.leftTrigger = floatToTriggerUint8(
      frame.leftTrigger || (Array.isArray(frame.actions) && frame.actions.includes('grapple') ? 1 : 0)
    );
    this.state.rightTrigger = floatToTriggerUint8(
      frame.rightTrigger || (Array.isArray(frame.actions) && frame.actions.includes('prosthetic') ? 1 : 0)
    );

    return this.dispatchCommand({
      cmd: 'xinput',
      b: this.state.buttonsMask,
      lt: this.state.leftTrigger,
      rt: this.state.rightTrigger,
      lx: this.state.lx,
      ly: this.state.ly,
      rx: this.state.rx,
      ry: this.state.ry
    });
  }

  applyActionButton(actionName, pressed) {
    const def = SEKIRO_ACTIONS[actionName];
    if (!def) {
      return null;
    }
    if (def.xinputButton) {
      if (pressed) {
        this.state.buttonsMask |= def.xinputButton;
      } else {
        this.state.buttonsMask &= ~def.xinputButton;
      }
    } else if (def.xinputTrigger === 'rightTrigger') {
      this.state.rightTrigger = pressed ? 255 : 0;
    } else if (def.xinputTrigger === 'leftTrigger') {
      this.state.leftTrigger = pressed ? 255 : 0;
    }

    return this.dispatchCommand({
      cmd: 'xinput',
      b: this.state.buttonsMask,
      lt: this.state.leftTrigger,
      rt: this.state.rightTrigger,
      lx: this.state.lx,
      ly: this.state.ly,
      rx: this.state.rx,
      ry: this.state.ry
    });
  }

  applyCameraDelta(dx, dy) {
    const clampedDx = Math.max(-500, Math.min(500, Math.round(dx)));
    const clampedDy = Math.max(-500, Math.min(500, Math.round(dy)));
    return this.dispatchCommand({
      cmd: 'mouse_delta',
      dx: clampedDx,
      dy: clampedDy
    });
  }

  applyMouseButton(button, pressed) {
    const btn = ['left', 'right', 'middle'].includes(button) ? button : 'left';
    this.state.mouseButtons[btn] = pressed;
    return this.dispatchCommand({
      cmd: 'mouse_btn',
      button: btn,
      down: pressed
    });
  }

  applyKeyEvent(code, pressed) {
    if (!code || typeof code !== 'string') {
      return null;
    }
    if (pressed) {
      this.state.pressedKeys.add(code);
    } else {
      this.state.pressedKeys.delete(code);
    }
    return this.dispatchCommand({
      cmd: 'key',
      code,
      down: pressed
    });
  }

  resetAllInputs() {
    this.state.buttonsMask = 0;
    this.state.leftTrigger = 0;
    this.state.rightTrigger = 0;
    this.state.lx = 0;
    this.state.ly = 0;
    this.state.rx = 0;
    this.state.ry = 0;
    this.state.pressedKeys.clear();
    this.state.mouseButtons = { left: false, right: false, middle: false };
    return this.dispatchCommand({ cmd: 'reset' });
  }

  dispatchCommand(payload) {
    this.dispatchedFrames += 1;
    if (this.worker && this.worker.stdin.writable) {
      this.worker.stdin.write(JSON.stringify(payload) + '\n');
    }
    return payload;
  }
}

module.exports = {
  XINPUT_BUTTONS,
  SEKIRO_ACTIONS,
  SekiroInputEngine,
  floatToInt16,
  floatToTriggerUint8
};
