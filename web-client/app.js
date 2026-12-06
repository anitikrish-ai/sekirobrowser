/**
 * Sekiro Browser Edition — Frontend Streaming, Gamepad & Multi-Touch Controller
 *
 * Implements:
 * - Authenticated pre-flight host inspection & explicit launch approval
 * - WebSocket / WebRTC low-latency control channel + adaptive bitrate feedback
 * - Desktop Pointer-Lock Mouse + Keyboard input capture
 * - W3C Gamepad API 60Hz polling with automatic touch-overlay hiding
 * - True multi-touch tracking by Touch.identifier (simultaneous left joystick +
 *   right camera swipe + Attack/Deflect/Jump/Dodge/Interact/Crouch chords)
 * - Customizable drag-and-drop button layout saved to localStorage
 */

(function () {
  'use strict';

  const STORAGE_KEY_LAYOUT = 'sekiro_touch_layout_v1';
  const STORAGE_KEY_PREFS = 'sekiro_touch_prefs_v1';

  const state = {
    hostUrl: window.location.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'http://127.0.0.1:8443',
    token: '',
    ws: null,
    connected: false,
    streaming: false,
    editingLayout: false,
    activeInputMode: 'KB/M',
    physicalControllerConnected: false,
    touchVisibilityMode: 'auto', // 'auto' | 'always' | 'hidden'
    showCrouchButton: true,
    touchScale: 1.0,
    touchOpacity: 45,
    cameraSensitivity: 1.4,
    joystick: {
      activeTouchId: null,
      lx: 0,
      ly: 0
    },
    cameraTouch: {
      activeTouchId: null,
      lastX: 0,
      lastY: 0
    },
    pressedActions: new Set(),
    buttonTouches: new Map(), // touch.identifier -> actionName
    rttMs: 0
  };

  // DOM Elements
  const elVideo = document.getElementById('sekiro-stream');
  const elConnectModal = document.getElementById('connect-modal');
  const elConnectForm = document.getElementById('connect-form');
  const elHostUrl = document.getElementById('host-url');
  const elHostToken = document.getElementById('host-token');
  const elSelectRes = document.getElementById('select-resolution');
  const elSelectFps = document.getElementById('select-fps');
  const elBtnLaunch = document.getElementById('btn-launch-sekiro');
  const elInspectionReport = document.getElementById('inspection-report');
  const elReportBadge = document.getElementById('report-badge');
  const elReportSummary = document.getElementById('report-summary');
  const elReportMissingList = document.getElementById('report-missing-list');

  const elConnectionPill = document.getElementById('connection-pill');
  const elConnectionStatusText = document.getElementById('connection-status-text');
  const elStatFps = document.getElementById('stat-fps');
  const elStatRtt = document.getElementById('stat-rtt');
  const elStatBitrate = document.getElementById('stat-bitrate');
  const elStatDecode = document.getElementById('stat-decode');
  const elStatInputMode = document.getElementById('stat-input-mode');

  const elTouchOverlay = document.getElementById('touch-overlay');
  const elTouchJoystick = document.getElementById('touch-joystick');
  const elTouchJoystickStick = document.getElementById('touch-joystick-stick');
  const elTouchCameraZone = document.getElementById('touch-camera-zone');
  const elTouchBtnCrouch = document.getElementById('touch-btn-crouch');

  const elSettingsDrawer = document.getElementById('settings-drawer');
  const elBtnToggleSettings = document.getElementById('btn-toggle-settings');
  const elBtnCloseSettings = document.getElementById('btn-close-settings');
  const elBtnToggleLayoutEdit = document.getElementById('btn-toggle-layout-edit');
  const elBtnResetLayout = document.getElementById('btn-reset-touch-layout');
  const elBtnFullscreen = document.getElementById('btn-fullscreen');
  const elBtnStopGame = document.getElementById('btn-stop-host-game');

  elHostUrl.value = state.hostUrl;

  function setConnectionStatus(mode, label) {
    elConnectionPill.setAttribute('data-state', mode);
    elConnectionStatusText.textContent = label;
  }

  function setInputModeLabel(mode) {
    state.activeInputMode = mode;
    elStatInputMode.textContent = mode;
  }

  function sendControlPacket(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  function sendCompositeTouchState() {
    sendControlPacket({
      type: 'touch_state',
      lx: Number(state.joystick.lx.toFixed(3)),
      ly: Number(state.joystick.ly.toFixed(3)),
      rx: 0,
      ry: 0,
      actions: Array.from(state.pressedActions)
    });
  }

  // ---------------------------------------------------------------------------
  // 1. Pre-Flight Inspection & Authenticated Host Connection
  // ---------------------------------------------------------------------------
  async function inspectHostInstallation(e) {
    if (e) e.preventDefault();
    state.hostUrl = elHostUrl.value.trim().replace(/\/+$/, '');
    state.token = elHostToken.value.trim();

    setConnectionStatus('connected', 'Authenticating...');
    try {
      const res = await fetch(`${state.hostUrl}/api/inspect`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${state.token}`
        }
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      renderInspectionReport(data);
      connectControlWebSocket();
    } catch (err) {
      setConnectionStatus('disconnected', 'Auth / Host Error');
      elInspectionReport.hidden = false;
      elReportBadge.setAttribute('data-ready', 'false');
      elReportBadge.textContent = 'Connection Failed';
      elReportSummary.textContent = err.message;
      elReportMissingList.innerHTML = '';
      elBtnLaunch.disabled = true;
    }
  }

  function renderInspectionReport(data) {
    const inst = data.installation;
    elInspectionReport.hidden = false;
    elReportMissingList.innerHTML = '';

    if (inst.completeInstallation) {
      elReportBadge.setAttribute('data-ready', 'true');
      elReportBadge.textContent = 'Complete Installation Ready';
      elReportSummary.textContent =
        `Verified 64-bit sekiro.exe (${inst.peInfo.sizeMB} MB) and all required Data1–Data5 BDT/BHD archives and DLLs in ${inst.directory}.`;
      elBtnLaunch.disabled = false;
      setConnectionStatus('connected', 'Host Ready');
    } else {
      elReportBadge.setAttribute('data-ready', 'false');
      elReportBadge.textContent = 'Incomplete Installation';
      elReportSummary.textContent =
        `Inspected ${inst.directory}. Launch is blocked until all missing game archives and DLLs are present:`;
      elBtnLaunch.disabled = true;

      const allMissing = [
        ...(inst.missingCoreFiles || []),
        ...(inst.missingDlls || []),
        ...(inst.missingDirectories || [])
      ];
      for (const item of allMissing) {
        const li = document.createElement('li');
        li.textContent = `${item.name} — ${item.description}`;
        elReportMissingList.appendChild(li);
      }
      setConnectionStatus('connected', 'Missing Game Files');
    }
  }

  async function approveAndLaunchSekiro() {
    try {
      await fetch(`${state.hostUrl}/api/config`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${state.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          resolution: elSelectRes.value,
          fps: Number(elSelectFps.value),
          encoder: document.getElementById('setting-encoder').value,
          bitrateKbps: Number(document.getElementById('setting-bitrate').value) * 1000,
          adaptiveBitrate: document.getElementById('setting-abr').checked
        })
      });

      const res = await fetch(`${state.hostUrl}/api/launch`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${state.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ userApproved: true })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Launch rejected (${res.status})`);
      }

      state.streaming = true;
      elConnectModal.hidden = true;
      setConnectionStatus('streaming', `Streaming (${elSelectRes.value})`);
      elStatBitrate.textContent = `${document.getElementById('setting-bitrate').value} Mbps`;
    } catch (err) {
      elReportBadge.setAttribute('data-ready', 'false');
      elReportBadge.textContent = 'Launch Blocked';
      elReportSummary.textContent = err.message;
    }
  }

  function connectControlWebSocket() {
    if (state.ws) {
      state.ws.close();
    }
    const wsProtocol = state.hostUrl.startsWith('https') ? 'wss' : 'ws';
    const hostPort = state.hostUrl.replace(/^https?:\/\//, '');
    const wsUrl = `${wsProtocol}://${hostPort}/ws/control?token=${encodeURIComponent(state.token)}`;

    const ws = new WebSocket(wsUrl);
    state.ws = ws;

    ws.onopen = () => {
      state.connected = true;
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'pong' && typeof msg.clientTs === 'number') {
          state.rttMs = Math.max(1, Date.now() - msg.clientTs);
          elStatRtt.textContent = `${state.rttMs} ms`;
        } else if (msg.type === 'abr_updated') {
          elStatBitrate.textContent = `${(msg.bitrateKbps / 1000).toFixed(1)} Mbps`;
        }
      } catch (_) {}
    };

    ws.onclose = () => {
      state.connected = false;
      state.streaming = false;
      setConnectionStatus('disconnected', 'Disconnected');
    };
  }

  setInterval(() => {
    if (state.connected) {
      sendControlPacket({ type: 'ping', clientTs: Date.now() });
    }
  }, 1500);

  // Video Frame Decode Telemetry (requestVideoFrameCallback when supported)
  function monitorVideoFrames() {
    if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
      let lastTime = performance.now();
      let frames = 0;
      const onFrame = (now, metadata) => {
        frames += 1;
        if (now - lastTime >= 1000) {
          elStatFps.textContent = String(frames);
          if (metadata && typeof metadata.processingDuration === 'number') {
            elStatDecode.textContent = `${(metadata.processingDuration * 1000).toFixed(1)} ms`;
          }
          frames = 0;
          lastTime = now;
        }
        elVideo.requestVideoFrameCallback(onFrame);
      };
      elVideo.requestVideoFrameCallback(onFrame);
    }
  }
  monitorVideoFrames();

  // ---------------------------------------------------------------------------
  // 2. Desktop Keyboard & Pointer-Lock Mouse Input
  // ---------------------------------------------------------------------------
  elVideo.addEventListener('click', () => {
    if (state.streaming && !state.editingLayout && elVideo.requestPointerLock) {
      elVideo.requestPointerLock();
    }
  });

  document.addEventListener('mousemove', (e) => {
    if (document.pointerLockElement === elVideo) {
      setInputModeLabel('KB/M');
      sendControlPacket({
        type: 'mouse_move',
        dx: e.movementX,
        dy: e.movementY
      });
    }
  });

  document.addEventListener('mousedown', (e) => {
    if (document.pointerLockElement === elVideo) {
      const btn = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
      sendControlPacket({ type: 'mouse_button', button: btn, pressed: true });
    }
  });

  document.addEventListener('mouseup', (e) => {
    if (document.pointerLockElement === elVideo) {
      const btn = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
      sendControlPacket({ type: 'mouse_button', button: btn, pressed: false });
    }
  });

  window.addEventListener('keydown', (e) => {
    if (!state.streaming || e.repeat) return;
    if (document.activeElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
      return;
    }
    setInputModeLabel('KB/M');
    sendControlPacket({ type: 'key_event', code: e.code, pressed: true });
  });

  window.addEventListener('keyup', (e) => {
    if (!state.streaming) return;
    sendControlPacket({ type: 'key_event', code: e.code, pressed: false });
  });

  // ---------------------------------------------------------------------------
  // 3. Physical Gamepad Support & Auto-Hiding Touch Controls
  // ---------------------------------------------------------------------------
  function updateTouchOverlayVisibility() {
    elTouchBtnCrouch.hidden = !state.showCrouchButton;
    if (state.touchVisibilityMode === 'always') {
      elTouchOverlay.hidden = false;
      return;
    }
    if (state.touchVisibilityMode === 'hidden') {
      elTouchOverlay.hidden = true;
      return;
    }
    // Auto mode: hide touch controls when a physical controller is connected
    elTouchOverlay.hidden = state.physicalControllerConnected;
  }

  window.addEventListener('gamepadconnected', () => {
    state.physicalControllerConnected = true;
    setInputModeLabel('Gamepad');
    updateTouchOverlayVisibility();
  });

  window.addEventListener('gamepaddisconnected', () => {
    const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()).filter(Boolean) : [];
    state.physicalControllerConnected = pads.length > 0;
    updateTouchOverlayVisibility();
  });

  function pollGamepadFrame() {
    if (navigator.getGamepads) {
      const pads = navigator.getGamepads();
      const pad = pads && (pads[0] || pads[1] || pads[2] || pads[3]);
      if (pad && pad.connected) {
        if (!state.physicalControllerConnected) {
          state.physicalControllerConnected = true;
          updateTouchOverlayVisibility();
        }
        const actions = [];
        if (pad.buttons[0]?.pressed) actions.push('jump');
        if (pad.buttons[1]?.pressed) actions.push('dodge');
        if (pad.buttons[2]?.pressed) actions.push('interact');
        if (pad.buttons[3]?.pressed) actions.push('useItem');
        if (pad.buttons[4]?.pressed) actions.push('deflect');
        if (pad.buttons[5]?.pressed) actions.push('attack');
        if (pad.buttons[9]?.pressed) actions.push('pauseMenu');
        if (pad.buttons[10]?.pressed) actions.push('crouch');
        if (pad.buttons[11]?.pressed) actions.push('lockOn');
        if (pad.buttons[12]?.pressed) actions.push('dpadUp');
        if (pad.buttons[13]?.pressed) actions.push('dpadDown');
        if (pad.buttons[14]?.pressed) actions.push('dpadLeft');
        if (pad.buttons[15]?.pressed) actions.push('dpadRight');

        const applyDeadzone = (v) => (Math.abs(v) < 0.12 ? 0 : v);
        const lx = applyDeadzone(pad.axes[0] || 0);
        const ly = applyDeadzone(-(pad.axes[1] || 0));
        const rx = applyDeadzone(pad.axes[2] || 0);
        const ry = applyDeadzone(-(pad.axes[3] || 0));
        const lt = pad.buttons[6]?.value || 0;
        const rt = pad.buttons[7]?.value || 0;

        if (state.connected && (actions.length > 0 || lx || ly || rx || ry || lt > 0.1 || rt > 0.1)) {
          setInputModeLabel('Gamepad');
          sendControlPacket({
            type: 'gamepad_state',
            lx,
            ly,
            rx,
            ry,
            leftTrigger: lt,
            rightTrigger: rt,
            actions
          });
        }
      }
    }
    requestAnimationFrame(pollGamepadFrame);
  }
  requestAnimationFrame(pollGamepadFrame);

  // ---------------------------------------------------------------------------
  // 4. Mobile Multi-Touch Control System & Layout Customization
  // ---------------------------------------------------------------------------
  function setupLeftJoystick() {
    const maxRadius = 46;

    elTouchJoystick.addEventListener('touchstart', (e) => {
      if (state.editingLayout) return;
      e.preventDefault();
      for (const touch of Array.from(e.changedTouches)) {
        if (state.joystick.activeTouchId === null) {
          state.joystick.activeTouchId = touch.identifier;
          updateJoystickFromTouch(touch, maxRadius);
          setInputModeLabel('Touch');
          break;
        }
      }
    }, { passive: false });

    elTouchJoystick.addEventListener('touchmove', (e) => {
      if (state.editingLayout) return;
      e.preventDefault();
      for (const touch of Array.from(e.changedTouches)) {
        if (touch.identifier === state.joystick.activeTouchId) {
          updateJoystickFromTouch(touch, maxRadius);
          break;
        }
      }
    }, { passive: false });

    const releaseJoystick = (e) => {
      if (state.editingLayout) return;
      for (const touch of Array.from(e.changedTouches)) {
        if (touch.identifier === state.joystick.activeTouchId) {
          state.joystick.activeTouchId = null;
          state.joystick.lx = 0;
          state.joystick.ly = 0;
          elTouchJoystickStick.style.transform = 'translate(0px, 0px)';
          sendCompositeTouchState();
          break;
        }
      }
    };

    elTouchJoystick.addEventListener('touchend', releaseJoystick, { passive: false });
    elTouchJoystick.addEventListener('touchcancel', releaseJoystick, { passive: false });
  }

  function updateJoystickFromTouch(touch, maxRadius) {
    const rect = elTouchJoystick.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    let dx = touch.clientX - centerX;
    let dy = touch.clientY - centerY;
    const dist = Math.hypot(dx, dy);
    if (dist > maxRadius) {
      dx = (dx / dist) * maxRadius;
      dy = (dy / dist) * maxRadius;
    }
    elTouchJoystickStick.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
    state.joystick.lx = Math.max(-1, Math.min(1, dx / maxRadius));
    state.joystick.ly = Math.max(-1, Math.min(1, -dy / maxRadius));
    sendCompositeTouchState();
  }

  function setupRightCameraTouchZone() {
    elTouchCameraZone.addEventListener('touchstart', (e) => {
      if (state.editingLayout) return;
      e.preventDefault();
      for (const touch of Array.from(e.changedTouches)) {
        if (state.cameraTouch.activeTouchId === null) {
          state.cameraTouch.activeTouchId = touch.identifier;
          state.cameraTouch.lastX = touch.clientX;
          state.cameraTouch.lastY = touch.clientY;
          setInputModeLabel('Touch');
          break;
        }
      }
    }, { passive: false });

    elTouchCameraZone.addEventListener('touchmove', (e) => {
      if (state.editingLayout) return;
      e.preventDefault();
      for (const touch of Array.from(e.changedTouches)) {
        if (touch.identifier === state.cameraTouch.activeTouchId) {
          const dx = (touch.clientX - state.cameraTouch.lastX) * state.cameraSensitivity * 2.2;
          const dy = (touch.clientY - state.cameraTouch.lastY) * state.cameraSensitivity * 2.2;
          state.cameraTouch.lastX = touch.clientX;
          state.cameraTouch.lastY = touch.clientY;
          sendControlPacket({
            type: 'touch_look',
            dx: Math.round(dx),
            dy: Math.round(dy)
          });
          break;
        }
      }
    }, { passive: false });

    const endCameraTouch = (e) => {
      for (const touch of Array.from(e.changedTouches)) {
        if (touch.identifier === state.cameraTouch.activeTouchId) {
          state.cameraTouch.activeTouchId = null;
          break;
        }
      }
    };
    elTouchCameraZone.addEventListener('touchend', endCameraTouch, { passive: false });
    elTouchCameraZone.addEventListener('touchcancel', endCameraTouch, { passive: false });
  }

  function setupActionButtons() {
    const actionButtons = document.querySelectorAll('.touch-action-btn');
    actionButtons.forEach((btn) => {
      const actionName = btn.getAttribute('data-sekiro-action');

      btn.addEventListener('touchstart', (e) => {
        if (state.editingLayout) return;
        e.preventDefault();
        e.stopPropagation();
        for (const touch of Array.from(e.changedTouches)) {
          state.buttonTouches.set(touch.identifier, actionName);
        }
        state.pressedActions.add(actionName);
        btn.classList.add('is-pressed');
        setInputModeLabel('Touch');
        sendCompositeTouchState();
      }, { passive: false });

      const releaseBtnTouch = (e) => {
        if (state.editingLayout) return;
        e.preventDefault();
        e.stopPropagation();
        for (const touch of Array.from(e.changedTouches)) {
          state.buttonTouches.delete(touch.identifier);
        }
        // Only clear the action if no remaining finger is holding this button
        const stillHeld = Array.from(state.buttonTouches.values()).includes(actionName);
        if (!stillHeld) {
          state.pressedActions.delete(actionName);
          btn.classList.remove('is-pressed');
          sendCompositeTouchState();
        }
      };

      btn.addEventListener('touchend', releaseBtnTouch, { passive: false });
      btn.addEventListener('touchcancel', releaseBtnTouch, { passive: false });
    });
  }

  // Customizable Drag-and-Drop Layout Editor
  function setupDraggableLayoutEditor() {
    const draggables = document.querySelectorAll('.touch-draggable');
    const defaultPositions = {};

    draggables.forEach((el) => {
      const id = el.getAttribute('data-control-id');
      defaultPositions[id] = {
        left: el.style.left,
        top: el.style.top
      };

      let dragging = false;

      const onPointerDown = (e) => {
        if (!state.editingLayout) return;
        e.preventDefault();
        e.stopPropagation();
        dragging = true;
        el.setPointerCapture(e.pointerId);
      };

      const onPointerMove = (e) => {
        if (!dragging || !state.editingLayout) return;
        const overlayRect = elTouchOverlay.getBoundingClientRect();
        const pctX = Math.max(6, Math.min(94, ((e.clientX - overlayRect.left) / overlayRect.width) * 100));
        const pctY = Math.max(8, Math.min(92, ((e.clientY - overlayRect.top) / overlayRect.height) * 100));
        el.style.left = `${pctX.toFixed(1)}%`;
        el.style.top = `${pctY.toFixed(1)}%`;
      };

      const onPointerUp = () => {
        if (!dragging) return;
        dragging = false;
        saveTouchLayout();
      };

      el.addEventListener('pointerdown', onPointerDown);
      el.addEventListener('pointermove', onPointerMove);
      el.addEventListener('pointerup', onPointerUp);
    });

    elBtnResetLayout.addEventListener('click', () => {
      draggables.forEach((el) => {
        const id = el.getAttribute('data-control-id');
        if (defaultPositions[id]) {
          el.style.left = defaultPositions[id].left;
          el.style.top = defaultPositions[id].top;
        }
      });
      localStorage.removeItem(STORAGE_KEY_LAYOUT);
    });
  }

  function saveTouchLayout() {
    const layout = {};
    document.querySelectorAll('.touch-draggable').forEach((el) => {
      const id = el.getAttribute('data-control-id');
      layout[id] = { left: el.style.left, top: el.style.top };
    });
    localStorage.setItem(STORAGE_KEY_LAYOUT, JSON.stringify(layout));
  }

  function loadTouchLayoutAndPrefs() {
    try {
      const rawLayout = localStorage.getItem(STORAGE_KEY_LAYOUT);
      if (rawLayout) {
        const layout = JSON.parse(rawLayout);
        document.querySelectorAll('.touch-draggable').forEach((el) => {
          const id = el.getAttribute('data-control-id');
          if (layout[id]?.left && layout[id]?.top) {
            el.style.left = layout[id].left;
            el.style.top = layout[id].top;
          }
        });
      }
      const rawPrefs = localStorage.getItem(STORAGE_KEY_PREFS);
      if (rawPrefs) {
        const prefs = JSON.parse(rawPrefs);
        if (prefs.touchVisibilityMode) state.touchVisibilityMode = prefs.touchVisibilityMode;
        if (typeof prefs.showCrouchButton === 'boolean') state.showCrouchButton = prefs.showCrouchButton;
        if (typeof prefs.touchScale === 'number') state.touchScale = prefs.touchScale;
        if (typeof prefs.touchOpacity === 'number') state.touchOpacity = prefs.touchOpacity;
        if (typeof prefs.cameraSensitivity === 'number') state.cameraSensitivity = prefs.cameraSensitivity;
      }
    } catch (_) {}
    applyPrefsToDom();
  }

  function applyPrefsToDom() {
    document.documentElement.style.setProperty('--touch-scale', String(state.touchScale));
    document.documentElement.style.setProperty('--touch-opacity', String(state.touchOpacity / 100));
    document.getElementById('setting-touch-visibility').value = state.touchVisibilityMode;
    document.getElementById('setting-show-crouch').checked = state.showCrouchButton;
    document.getElementById('setting-touch-scale').value = String(state.touchScale);
    document.getElementById('label-scale-val').textContent = state.touchScale.toFixed(2);
    document.getElementById('setting-touch-opacity').value = String(state.touchOpacity);
    document.getElementById('label-opacity-val').textContent = String(state.touchOpacity);
    document.getElementById('setting-camera-sens').value = String(state.cameraSensitivity);
    document.getElementById('label-sens-val').textContent = state.cameraSensitivity.toFixed(1);
    updateTouchOverlayVisibility();
  }

  function savePrefs() {
    localStorage.setItem(STORAGE_KEY_PREFS, JSON.stringify({
      touchVisibilityMode: state.touchVisibilityMode,
      showCrouchButton: state.showCrouchButton,
      touchScale: state.touchScale,
      touchOpacity: state.touchOpacity,
      cameraSensitivity: state.cameraSensitivity
    }));
  }

  // UI Event Bindings
  elConnectForm.addEventListener('submit', inspectHostInstallation);
  elBtnLaunch.addEventListener('click', approveAndLaunchSekiro);

  elBtnToggleSettings.addEventListener('click', () => {
    elSettingsDrawer.hidden = !elSettingsDrawer.hidden;
  });

  elBtnCloseSettings.addEventListener('click', () => {
    elSettingsDrawer.hidden = true;
  });

  elBtnToggleLayoutEdit.addEventListener('click', () => {
    state.editingLayout = !state.editingLayout;
    elTouchOverlay.setAttribute('data-editing', String(state.editingLayout));
    elBtnToggleLayoutEdit.textContent = state.editingLayout ? 'Save Touch Layout' : 'Edit Touch Layout';
  });

  elBtnFullscreen.addEventListener('click', async () => {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
      if (screen.orientation && screen.orientation.lock) {
        screen.orientation.lock('landscape').catch(() => {});
      }
    } else {
      await document.exitFullscreen();
    }
  });

  document.getElementById('setting-bitrate').addEventListener('input', (e) => {
    document.getElementById('label-bitrate-val').textContent = e.target.value;
  });

  document.getElementById('setting-touch-visibility').addEventListener('change', (e) => {
    state.touchVisibilityMode = e.target.value;
    applyPrefsToDom();
    savePrefs();
  });

  document.getElementById('setting-show-crouch').addEventListener('change', (e) => {
    state.showCrouchButton = e.target.checked;
    applyPrefsToDom();
    savePrefs();
  });

  document.getElementById('setting-touch-scale').addEventListener('input', (e) => {
    state.touchScale = Number(e.target.value);
    applyPrefsToDom();
    savePrefs();
  });

  document.getElementById('setting-touch-opacity').addEventListener('input', (e) => {
    state.touchOpacity = Number(e.target.value);
    applyPrefsToDom();
    savePrefs();
  });

  document.getElementById('setting-camera-sens').addEventListener('input', (e) => {
    state.cameraSensitivity = Number(e.target.value);
    applyPrefsToDom();
    savePrefs();
  });

  elBtnStopGame.addEventListener('click', async () => {
    if (!state.token) return;
    await fetch(`${state.hostUrl}/api/stop`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    state.streaming = false;
    elConnectModal.hidden = false;
    setConnectionStatus('connected', 'Game Stopped');
  });

  setupLeftJoystick();
  setupRightCameraTouchZone();
  setupActionButtons();
  setupDraggableLayoutEditor();
  loadTouchLayoutAndPrefs();
})();
