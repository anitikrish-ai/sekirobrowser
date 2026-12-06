#!/usr/bin/env node
/**
 * Sekiro Browser Edition — Secure Windows Host Streaming & Control Server
 *
 * Runs directly on the user's Windows PC where the ~15 GB Sekiro installation lives.
 * Supports:
 * - CORS-enabled API & WebSocket signaling so https://sekirobrowser.vercel.app/
 *   (via Cloudflare Tunnel or local LAN) can authenticate and stream live gameplay.
 * - Pre-flight verification of sekiro.exe, Data1..Data5.bdt/.bhd, and DLLs.
 * - Live video streaming via /api/stream.mjpeg (using FFmpeg NVENC/AMF/QSV ddagrab
 *   when FFmpeg is installed, or automatic fallback to the zero-dependency
 *   native Windows .NET screen capture worker `windows-capture-worker.ps1`).
 * - Real-time low-latency Keyboard, Mouse, Gamepad, and Mobile Multi-Touch injection.
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { inspectSekiroDirectory } = require('./inspect-sekiro');
const { SekiroInputEngine, SEKIRO_ACTIONS } = require('./input-engine');

const ALLOWED_RESOLUTIONS = {
  '1280x720':  { width: 1280, height: 720,  defaultBitrateKbps: 8000 },
  '1600x900':  { width: 1600, height: 900,  defaultBitrateKbps: 12000 },
  '1920x1080': { width: 1920, height: 1080, defaultBitrateKbps: 20000 },
  '2560x1440': { width: 2560, height: 1440, defaultBitrateKbps: 35000 }
};

function constantTimeTokenMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function hasFfmpegInstalled() {
  try {
    const res = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return res.status === 0;
  } catch (_) {
    return false;
  }
}

function acceptWebSocketUpgrade(req, socket, onMessage, onClose) {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return null;
  }
  const acceptDigest = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptDigest}\r\n\r\n`
  );
  socket.setNoDelay(true);

  let buffer = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const firstByte = buffer[0];
      const secondByte = buffer[1];
      const opcode = firstByte & 0x0f;
      const isMasked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = isMasked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) {
        return;
      }

      let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (isMasked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      }

      buffer = buffer.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        sendWsFrame(socket, payload, 0xA);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        onMessage(payload.toString('utf8'));
      }
    }
  });

  socket.on('close', () => onClose && onClose());
  socket.on('error', () => onClose && onClose());

  return {
    sendJson(obj) {
      if (!socket.destroyed) {
        sendWsFrame(socket, Buffer.from(JSON.stringify(obj), 'utf8'), 0x1);
      }
    },
    close() {
      if (!socket.destroyed) {
        socket.end();
      }
    }
  };
}

function sendWsFrame(socket, payloadBuf, opcode = 0x1) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([header, payloadBuf]));
}

function createSekiroHostServer(options = {}) {
  const sekiroDir = options.sekiroDir || process.env.SEKIRO_DIR || process.cwd();
  const authToken = options.authToken || process.env.SEKIRO_AUTH_TOKEN || crypto.randomBytes(24).toString('hex');
  const webRoot = options.webRoot || path.join(__dirname, '..');
  const inputEngine = new SekiroInputEngine({ dryRun: options.dryRun });

  let streamConfig = {
    resolution: '1920x1080',
    fps: 60,
    bitrateKbps: 20000,
    encoder: process.env.SEKIRO_ENCODER || 'nvenc',
    adaptiveBitrate: true
  };

  let gameProcess = null;
  const authFailures = new Map();

  function isRateLimited(ip) {
    const record = authFailures.get(ip);
    if (!record) return false;
    if (Date.now() - record.firstAttempt > 60000) {
      authFailures.delete(ip);
      return false;
    }
    return record.count >= 10;
  }

  function recordAuthFailure(ip) {
    const now = Date.now();
    const record = authFailures.get(ip) || { count: 0, firstAttempt: now };
    record.count += 1;
    authFailures.set(ip, record);
  }

  function verifyRequestAuth(req, urlObj) {
    const ip = req.socket.remoteAddress || 'unknown';
    if (isRateLimited(ip)) {
      return { ok: false, status: 429, error: 'Too many failed authentication attempts. Wait 60 seconds.' };
    }
    const authHeader = req.headers['authorization'] || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const queryToken = urlObj.searchParams.get('token') || '';
    const candidate = bearer || queryToken;
    if (!constantTimeTokenMatch(candidate, authToken)) {
      recordAuthFailure(ip);
      return { ok: false, status: 401, error: 'Invalid or missing host authentication token.' };
    }
    return { ok: true };
  }

  function buildFfmpegCaptureArgs(cfg) {
    const res = ALLOWED_RESOLUTIONS[cfg.resolution] || ALLOWED_RESOLUTIONS['1920x1080'];
    const fps = cfg.fps === 30 ? 30 : 60;
    const bitrate = `${cfg.bitrateKbps}k`;

    let encoderArgs;
    if (cfg.encoder === 'amf') {
      encoderArgs = ['-c:v', 'h264_amf', '-usage', 'ultralowlatency', '-quality', 'speed'];
    } else if (cfg.encoder === 'qsv') {
      encoderArgs = ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-low_power', '1'];
    } else {
      encoderArgs = ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1'];
    }

    return [
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-filter_complex', `ddagrab=output_idx=0:framerate=${fps},hwdownload,format=bgra,scale=${res.width}:${res.height}`,
      ...encoderArgs,
      '-b:v', bitrate,
      '-maxrate', bitrate,
      '-bufsize', `${Math.round(cfg.bitrateKbps / 2)}k`,
      '-g', String(fps),
      '-pix_fmt', 'yuv420p',
      '-f', 'mp4',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      'pipe:1'
    ];
  }

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    // Security & CORS headers so https://sekirobrowser.vercel.app can talk to the Windows host tunnel
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Serve static frontend files when opening http://localhost:8443 directly
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/styles.css' || pathname === '/app.js')) {
      const relFile = pathname === '/' ? 'index.html' : pathname.slice(1);
      let safePath = path.join(webRoot, path.basename(relFile));
      if (!fs.existsSync(safePath)) {
        safePath = path.join(webRoot, 'web-client', path.basename(relFile));
      }
      if (!fs.existsSync(safePath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Static asset not found' }));
        return;
      }
      const ext = path.extname(safePath);
      const mime =
        ext === '.html' ? 'text/html; charset=utf-8' :
        ext === '.css'  ? 'text/css; charset=utf-8' :
        ext === '.js'   ? 'application/javascript; charset=utf-8' :
        'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      fs.createReadStream(safePath).pipe(res);
      return;
    }

    // Authenticated API endpoints
    if (pathname.startsWith('/api/')) {
      const auth = verifyRequestAuth(req, urlObj);
      if (!auth.ok) {
        res.writeHead(auth.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: auth.error }));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/inspect') {
        const report = inspectSekiroDirectory(sekiroDir);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          hostPlatform: process.platform,
          gameRunning: Boolean(gameProcess && !gameProcess.killed),
          streamConfig,
          actionsMap: SEKIRO_ACTIONS,
          installation: report
        }));
        return;
      }

      // Live Low-Latency MJPEG Stream Endpoint (/api/stream.mjpeg?token=...)
      if (req.method === 'GET' && pathname === '/api/stream.mjpeg') {
        if (process.platform !== 'win32') {
          res.writeHead(412, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Live screen capture requires a Windows host.' }));
          return;
        }
        const resDims = ALLOWED_RESOLUTIONS[streamConfig.resolution] || ALLOWED_RESOLUTIONS['1280x720'];
        res.writeHead(200, {
          'Content-Type': 'multipart/x-mixed-replace; boundary=sekiroframe',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Connection': 'keep-alive'
        });

        let streamer;
        if (hasFfmpegInstalled()) {
          streamer = spawn('ffmpeg', [
            '-f', 'gdigrab',
            '-framerate', String(streamConfig.fps),
            '-i', 'desktop',
            '-vf', `scale=${resDims.width}:${resDims.height}`,
            '-q:v', '4',
            '-f', 'mpjpeg',
            '-boundary_tag', 'sekiroframe',
            'pipe:1'
          ], { stdio: ['ignore', 'pipe', 'ignore'] });
        } else {
          const psScript = path.join(__dirname, 'windows-capture-worker.ps1');
          streamer = spawn('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy', 'Bypass',
            '-File', psScript,
            '-Width', String(resDims.width),
            '-Height', String(resDims.height),
            '-Fps', String(Math.min(30, streamConfig.fps))
          ], { stdio: ['ignore', 'pipe', 'ignore'] });
        }

        streamer.stdout.pipe(res);
        req.on('close', () => {
          if (streamer && !streamer.killed) streamer.kill();
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > 16384) req.destroy();
        });
        req.on('end', () => {
          try {
            const payload = JSON.parse(body || '{}');
            if (payload.resolution && ALLOWED_RESOLUTIONS[payload.resolution]) {
              streamConfig.resolution = payload.resolution;
            }
            if (payload.fps === 30 || payload.fps === 60) {
              streamConfig.fps = payload.fps;
            }
            if (typeof payload.bitrateKbps === 'number' && payload.bitrateKbps >= 2000 && payload.bitrateKbps <= 60000) {
              streamConfig.bitrateKbps = Math.round(payload.bitrateKbps);
            }
            if (['nvenc', 'amf', 'qsv', 'sunshine-webrtc'].includes(payload.encoder)) {
              streamConfig.encoder = payload.encoder;
            }
            if (typeof payload.adaptiveBitrate === 'boolean') {
              streamConfig.adaptiveBitrate = payload.adaptiveBitrate;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, streamConfig }));
          } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid JSON configuration payload' }));
          }
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/launch') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > 8192) req.destroy();
        });
        req.on('end', () => {
          let payload = {};
          try {
            payload = JSON.parse(body || '{}');
          } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Malformed JSON body' }));
            return;
          }

          if (payload.userApproved !== true) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: 'Explicit user approval (userApproved: true) is required before executing sekiro.exe.'
            }));
            return;
          }

          const report = inspectSekiroDirectory(sekiroDir);
          if (!report.completeInstallation) {
            res.writeHead(412, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: 'Complete Sekiro installation not found in SEKIRO_DIR. Cannot launch incomplete game.',
              installation: report
            }));
            return;
          }

          if (process.platform !== 'win32') {
            res.writeHead(412, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: 'Genuine sekiro.exe execution requires a Windows x86_64 host with DirectX 11.',
              hostPlatform: process.platform
            }));
            return;
          }

          if (!gameProcess || gameProcess.killed) {
            const exePath = path.join(report.directory, 'sekiro.exe');
            gameProcess = spawn(exePath, [], {
              cwd: report.directory,
              detached: false,
              stdio: 'ignore'
            });
            inputEngine.startNativeWorker();
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            status: 'launched',
            pid: gameProcess ? gameProcess.pid : null,
            streamUrl: `/api/stream.mjpeg`,
            streamConfig,
            ffmpegCaptureArgs: buildFfmpegCaptureArgs(streamConfig)
          }));
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/stop') {
        inputEngine.stopNativeWorker();
        if (gameProcess && !gameProcess.killed) {
          gameProcess.kill();
          gameProcess = null;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'stopped' }));
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
  });

  // WebSocket Upgrade for Real-Time Input & Telemetry (/ws/control)
  server.on('upgrade', (req, socket) => {
    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname !== '/ws/control') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const auth = verifyRequestAuth(req, urlObj);
    if (!auth.ok) {
      socket.write(`HTTP/1.1 ${auth.status} Unauthorized\r\n\r\n`);
      socket.destroy();
      return;
    }

    let wsClient = null;
    wsClient = acceptWebSocketUpgrade(
      req,
      socket,
      (rawText) => {
        try {
          const msg = JSON.parse(rawText);
          if (msg.type === 'ping') {
            wsClient.sendJson({
              type: 'pong',
              clientTs: msg.clientTs,
              serverTs: Date.now(),
              dispatchedFrames: inputEngine.dispatchedFrames
            });
            return;
          }
          const dispatched = inputEngine.processInputMessage(msg);
          if (msg.ack && dispatched) {
            wsClient.sendJson({ type: 'input_ack', dispatched });
          }
        } catch (_) {}
      },
      () => {
        inputEngine.resetAllInputs();
      }
    );
  });

  return {
    server,
    authToken,
    inputEngine,
    getStreamConfig: () => ({ ...streamConfig }),
    buildFfmpegCaptureArgs
  };
}

function getLocalLanIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8443);
  const host = process.env.HOST || '0.0.0.0';
  const lanIp = getLocalLanIp();
  const instance = createSekiroHostServer();
  instance.server.listen(port, host, () => {
    console.log('====================================================================');
    console.log(' SEKIRO BROWSER EDITION — WINDOWS HOST STREAMING SERVER');
    console.log('====================================================================');
    console.log(` Local PC Browser URL : http://127.0.0.1:${port}`);
    console.log(` Same-WiFi Phone URL  : http://${lanIp}:${port}`);
    console.log(` Sekiro 15GB Folder   : ${process.env.SEKIRO_DIR || process.cwd()}`);
    console.log(` Session Auth Token   : ${instance.authToken}`);
    console.log('--------------------------------------------------------------------');
    console.log(' To connect from https://sekirobrowser.vercel.app over HTTPS:');
    console.log(` Run: cloudflared tunnel --url http://127.0.0.1:${port}`);
    console.log(' Then paste the https://....trycloudflare.com URL & Auth Token.');
    console.log('====================================================================');
  });
}

module.exports = {
  ALLOWED_RESOLUTIONS,
  constantTimeTokenMatch,
  createSekiroHostServer
};
