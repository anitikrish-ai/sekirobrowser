#!/usr/bin/env node
/**
 * Sekiro Browser Edition — Pre-Flight Installation Inspector
 * Inspects a target Sekiro installation directory on the Windows host without
 * executing sekiro.exe or modifying any files.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REQUIRED_CORE_FILES = [
  { name: 'sekiro.exe', category: 'Executable', description: 'Main 64-bit PE32+ game executable (~62-66 MB)' },
  { name: 'Data1.bdt', category: 'Archive', description: 'Encrypted Binder Data Archive 1 (Core assets)' },
  { name: 'Data1.bhd', category: 'Archive', description: 'Encrypted Binder Header 1' },
  { name: 'Data2.bdt', category: 'Archive', description: 'Encrypted Binder Data Archive 2 (Maps & geometry)' },
  { name: 'Data2.bhd', category: 'Archive', description: 'Encrypted Binder Header 2' },
  { name: 'Data3.bdt', category: 'Archive', description: 'Encrypted Binder Data Archive 3 (Characters & animations)' },
  { name: 'Data3.bhd', category: 'Archive', description: 'Encrypted Binder Header 3' },
  { name: 'Data4.bdt', category: 'Archive', description: 'Encrypted Binder Data Archive 4 (Textures & SFX)' },
  { name: 'Data4.bhd', category: 'Archive', description: 'Encrypted Binder Header 4' },
  { name: 'Data5.bdt', category: 'Archive', description: 'Encrypted Binder Data Archive 5 (Patches / Gauntlets of Strength v1.05+)' },
  { name: 'Data5.bhd', category: 'Archive', description: 'Encrypted Binder Header 5' }
];

const REQUIRED_DLLS = [
  { name: 'oo2core_6_win64.dll', category: 'DLL', description: 'RAD Game Tools Oodle 2.6 decompression library' },
  { name: 'bink2w64.dll', category: 'DLL', description: 'RAD Game Tools Bink 2 video codec library' },
  { name: 'steam_api64.dll', category: 'DLL', description: 'Valve Steamworks 64-bit API library' }
];

const REQUIRED_DIRECTORIES = [
  { name: 'sound', description: 'FMOD sound banks (sd.bhd, sd.bdt, *.fsb)' },
  { name: 'movie', description: 'Bink 2 pre-rendered cutscene videos (*.bk2)' }
];

const OPTIONAL_MOD_FILES = [
  { name: 'dinput8.dll', description: 'Sekiro Mod Engine / FPS Unlocker hook DLL' },
  { name: 'modengine.ini', description: 'Sekiro Mod Engine configuration file' }
];

/**
 * Parses basic PE32+ headers from an executable file without executing it.
 */
function inspectPeHeader(exePath) {
  const fd = fs.openSync(exePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size < 64) {
      return { validPe: false, reason: 'File too small to contain DOS header', sizeBytes: stat.size };
    }
    const dosHeader = Buffer.alloc(64);
    fs.readSync(fd, dosHeader, 0, 64, 0);
    const mzMagic = dosHeader.toString('ascii', 0, 2);
    if (mzMagic !== 'MZ') {
      return { validPe: false, reason: 'Missing MZ DOS signature', sizeBytes: stat.size };
    }
    const peOffset = dosHeader.readUInt32LE(0x3C);
    if (peOffset + 26 > stat.size) {
      return { validPe: false, reason: 'Invalid e_lfanew PE header offset', sizeBytes: stat.size };
    }
    const peHeader = Buffer.alloc(26);
    fs.readSync(fd, peHeader, 0, 26, peOffset);
    const peSig = peHeader.toString('ascii', 0, 4);
    if (peSig !== 'PE\x00\x00') {
      return { validPe: false, reason: 'Missing PE\\0\\0 signature', sizeBytes: stat.size };
    }
    const machine = peHeader.readUInt16LE(4);
    const optionalMagic = peHeader.readUInt16LE(24);
    const is64Bit = machine === 0x8664 && optionalMagic === 0x020B;
    return {
      validPe: true,
      architecture: machine === 0x8664 ? 'x86_64 (AMD64)' : `0x${machine.toString(16)}`,
      format: optionalMagic === 0x020B ? 'PE32+ (64-bit)' : `0x${optionalMagic.toString(16)}`,
      is64Bit,
      sizeBytes: stat.size,
      sizeMB: Number((stat.size / (1024 * 1024)).toFixed(2))
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Inspects a given game directory and returns a structured readiness report.
 */
function inspectSekiroDirectory(gameDir) {
  const resolvedDir = path.resolve(gameDir);
  const exists = fs.existsSync(resolvedDir);
  if (!exists) {
    return {
      directory: resolvedDir,
      exists: false,
      completeInstallation: false,
      peInfo: null,
      presentFiles: [],
      missingCoreFiles: REQUIRED_CORE_FILES,
      missingDlls: REQUIRED_DLLS,
      missingDirectories: REQUIRED_DIRECTORIES,
      detectedMods: []
    };
  }

  const presentFiles = [];
  const missingCoreFiles = [];
  const missingDlls = [];
  const missingDirectories = [];
  const detectedMods = [];

  for (const item of REQUIRED_CORE_FILES) {
    const fullPath = path.join(resolvedDir, item.name);
    if (fs.existsSync(fullPath)) {
      const stat = fs.statSync(fullPath);
      presentFiles.push({ ...item, sizeBytes: stat.size });
    } else {
      missingCoreFiles.push(item);
    }
  }

  for (const dll of REQUIRED_DLLS) {
    const fullPath = path.join(resolvedDir, dll.name);
    if (fs.existsSync(fullPath)) {
      const stat = fs.statSync(fullPath);
      presentFiles.push({ ...dll, sizeBytes: stat.size });
    } else {
      missingDlls.push(dll);
    }
  }

  for (const dir of REQUIRED_DIRECTORIES) {
    const fullPath = path.join(resolvedDir, dir.name);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isDirectory()) {
      missingDirectories.push(dir);
    }
  }

  for (const mod of OPTIONAL_MOD_FILES) {
    const fullPath = path.join(resolvedDir, mod.name);
    if (fs.existsSync(fullPath)) {
      detectedMods.push(mod);
    }
  }

  const exePath = path.join(resolvedDir, 'sekiro.exe');
  const peInfo = fs.existsSync(exePath) ? inspectPeHeader(exePath) : null;

  const completeInstallation =
    Boolean(peInfo && peInfo.validPe && peInfo.is64Bit) &&
    missingCoreFiles.length === 0 &&
    missingDlls.length === 0 &&
    missingDirectories.length === 0;

  return {
    directory: resolvedDir,
    exists: true,
    completeInstallation,
    peInfo,
    presentFiles,
    missingCoreFiles,
    missingDlls,
    missingDirectories,
    detectedMods
  };
}

if (require.main === module) {
  const targetDir = process.argv[2] || process.env.SEKIRO_DIR || process.cwd();
  const report = inspectSekiroDirectory(targetDir);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.completeInstallation ? 0 : 2);
}

module.exports = {
  REQUIRED_CORE_FILES,
  REQUIRED_DLLS,
  REQUIRED_DIRECTORIES,
  inspectPeHeader,
  inspectSekiroDirectory
};
