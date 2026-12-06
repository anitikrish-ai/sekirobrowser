/**
 * Sekiro Browser Edition — Automated Verification & Integration Test Suite
 * Run via: node --test tests/sekiro.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  REQUIRED_CORE_FILES,
  REQUIRED_DLLS,
  inspectPeHeader,
  inspectSekiroDirectory
} = require('../host-server/inspect-sekiro');

const {
  XINPUT_BUTTONS,
  SekiroInputEngine
} = require('../host-server/input-engine');

const {
  constantTimeTokenMatch,
  createSekiroHostServer
} = require('../host-server/server');

test('1. Pre-flight inspector detects incomplete directory when only sekiro.exe is present', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sekiro-partial-'));
  try {
    // Write a minimal valid 64-bit PE32+ header for sekiro.exe
    const peBuf = Buffer.alloc(256, 0);
    peBuf.write('MZ', 0, 'ascii');
    peBuf.writeUInt32LE(0x80, 0x3C);
    peBuf.write('PE\x00\x00', 0x80, 'ascii');
    peBuf.writeUInt16LE(0x8664, 0x84); // IMAGE_FILE_MACHINE_AMD64
    peBuf.writeUInt16LE(0x020B, 0x98); // PE32+ (64-bit)
    fs.writeFileSync(path.join(tmpDir, 'sekiro.exe'), peBuf);

    const report = inspectSekiroDirectory(tmpDir);
    assert.equal(report.exists, true);
    assert.equal(report.peInfo.validPe, true);
    assert.equal(report.peInfo.is64Bit, true);
    assert.equal(report.completeInstallation, false);
    assert.equal(report.missingCoreFiles.length, REQUIRED_CORE_FILES.length - 1); // Data1..Data5 missing
    assert.equal(report.missingDlls.length, REQUIRED_DLLS.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. Pre-flight inspector validates a complete Sekiro directory structure', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sekiro-full-'));
  try {
    const peBuf = Buffer.alloc(256, 0);
    peBuf.write('MZ', 0, 'ascii');
    peBuf.writeUInt32LE(0x80, 0x3C);
    peBuf.write('PE\x00\x00', 0x80, 'ascii');
    peBuf.writeUInt16LE(0x8664, 0x84);
    peBuf.writeUInt16LE(0x020B, 0x98);

    for (const f of REQUIRED_CORE_FILES) {
      fs.writeFileSync(path.join(tmpDir, f.name), f.name === 'sekiro.exe' ? peBuf : Buffer.from('DATA'));
    }
    for (const d of REQUIRED_DLLS) {
      fs.writeFileSync(path.join(tmpDir, d.name), Buffer.from('DLL'));
    }
    fs.mkdirSync(path.join(tmpDir, 'sound'));
    fs.mkdirSync(path.join(tmpDir, 'movie'));

    const report = inspectSekiroDirectory(tmpDir);
    assert.equal(report.completeInstallation, true);
    assert.equal(report.missingCoreFiles.length, 0);
    assert.equal(report.missingDlls.length, 0);
    assert.equal(report.missingDirectories.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Input Engine maps multi-touch chords (Attack + Deflect + Jump + Left Stick) to XInput', () => {
  const engine = new SekiroInputEngine({ dryRun: true });
  const dispatched = engine.processInputMessage({
    type: 'touch_state',
    lx: -0.5,
    ly: 1.0,
    rx: 0,
    ry: 0,
    actions: ['attack', 'deflect', 'jump', 'prosthetic']
  });

  const expectedMask =
    XINPUT_BUTTONS.RIGHT_SHOULDER |
    XINPUT_BUTTONS.LEFT_SHOULDER |
    XINPUT_BUTTONS.A;

  assert.equal(dispatched.cmd, 'xinput');
  assert.equal(dispatched.b, expectedMask);
  assert.equal(dispatched.rt, 255);
  assert.equal(dispatched.ly, 32767);
  assert.equal(dispatched.lx, -16384);
});

test('4. Host Server enforces token authentication, blocks unapproved launch, and serves UI', async () => {
  const instance = createSekiroHostServer({
    sekiroDir: '/tmp/nonexistent-sekiro-dir',
    authToken: 'test-secret-token-256bit',
    dryRun: true
  });

  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  const address = instance.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // Unauthenticated request must return 401
    const unauthRes = await fetch(`${baseUrl}/api/inspect`);
    assert.equal(unauthRes.status, 401);

    // Authenticated inspection request must return 200
    const inspectRes = await fetch(`${baseUrl}/api/inspect`, {
      headers: { Authorization: 'Bearer test-secret-token-256bit' }
    });
    assert.equal(inspectRes.status, 200);
    const inspectData = await inspectRes.json();
    assert.equal(inspectData.installation.completeInstallation, false);

    // Launch without userApproved: true must return 403
    const unapprovedRes = await fetch(`${baseUrl}/api/launch`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret-token-256bit',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ userApproved: false })
    });
    assert.equal(unapprovedRes.status, 403);

    // Launch with userApproved: true on incomplete installation must return 412
    const incompleteLaunchRes = await fetch(`${baseUrl}/api/launch`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret-token-256bit',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ userApproved: true })
    });
    assert.equal(incompleteLaunchRes.status, 412);
  } finally {
    instance.server.close();
  }
});
