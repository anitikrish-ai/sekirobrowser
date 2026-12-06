# Sekiro: Shadows Die Twice — Browser Edition

A dedicated Windows host streaming server and browser client for **Sekiro: Shadows Die Twice**. Runs your genuine local `sekiro.exe` installation on your Windows PC, captures hardware-encoded video and audio, and streams low-latency gameplay to desktop and mobile browsers with Keyboard/Mouse, Physical Gamepad, and customizable Multi-Touch controls.

## Architecture Overview

1. **`host-server/inspect-sekiro.js`** — Static pre-flight audit tool. Verifies the 64-bit `PE32+` header of `sekiro.exe`, checks for all encrypted binder archives (`Data1.bdt`/`bhd` through `Data5.bdt`/`bhd`), required side-by-side DLLs (`oo2core_6_win64.dll`, `bink2w64.dll`, `steam_api64.dll`), and asset folders (`sound/`, `movie/`) before allowing launch.
2. **`host-server/server.js`** — Authenticated HTTP + RFC 6455 WebSocket signaling and control server (`crypto.timingSafeEqual` 256-bit Bearer token auth, rate limiting, zero arbitrary command execution, and hardware NVENC/AMF/QSV capture configuration).
3. **`host-server/input-engine.js` & `host-server/windows-input-worker.ps1`** — Real-time input injection engine translating browser Pointer-Lock mouse deltas, keyboard scan codes, W3C Gamepad frames, and mobile multi-touch chords into native Win32 `SendInput` and XInput states.
4. **`web-client/` (`index.html`, `styles.css`, `app.js`)** — Sengoku-themed responsive web client with live telemetry HUD, W3C Gamepad auto-detection, and customizable multi-touch controls (Virtual Left Thumbstick, Right-Side Camera Look zone, Attack, Deflect, Jump, Dodge/Sprint, Interact/Loot, Crouch, Prosthetic, Grapple, Lock-On, and Healing Gourd).

## Quick Start on Windows Host

1. Extract `sekiro-browser-edition.zip` on your Windows host machine.
2. Run the non-executing pre-flight inspection against your full Sekiro installation folder:
   ```powershell
   node host-server/inspect-sekiro.js "C:\Program Files (x86)\Steam\steamapps\common\Sekiro"
   ```
3. Start the host server pointing to your complete Sekiro directory:
   ```powershell
   $env:SEKIRO_DIR="C:\Program Files (x86)\Steam\steamapps\common\Sekiro"
   $env:HOST="0.0.0.0"
   $env:PORT="8443"
   node host-server/server.js
   ```
4. Copy the 48-character **Session Auth Token** printed in the console, open `http://<windows-host-ip>:8443` in Desktop Chrome/Edge or Android Chrome, paste the token, verify the installation audit passes, and click **Approve & Launch sekiro.exe**.
