'use strict';

/*
 * Build helper.
 *
 * Uses the Electron runtime that is already installed (no second 160 MB
 * download), and mirrors the NSIS/7-Zip helper downloads so builds work on
 * slow GitHub connections.
 *
 * Usage:
 *   node tools/build.js            -> installer + portable
 *   node tools/build.js portable   -> portable only
 *   node tools/build.js nsis       -> installer only
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const target = process.argv[2] || 'all';

const args = ['--win'];
if (target === 'all') args.push('nsis', 'portable');
else args.push(target);

const electronPackage = require(path.join(root, 'node_modules', 'electron', 'package.json'));
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const electronBinary = path.join(
  electronDist,
  process.platform === 'win32' ? 'electron.exe' : 'electron'
);

const env = { ...process.env };
env.ELECTRON_MIRROR = env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/';
env.ELECTRON_CUSTOM_DIR = env.ELECTRON_CUSTOM_DIR || electronPackage.version;
env.ELECTRON_BUILDER_BINARIES_MIRROR =
  env.ELECTRON_BUILDER_BINARIES_MIRROR ||
  'https://npmmirror.com/mirrors/electron-builder-binaries/';

if (fs.existsSync(electronBinary)) {
  args.push(
    `--config.electronDist=${path.relative(root, electronDist).replace(/\\/g, '/')}`
  );
}

const binary = path.join(
  root,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder'
);

console.log(`[build] target=${target} electron=${electronPackage.version}`);
const child = spawn(binary, args, {
  cwd: root,
  stdio: 'inherit',
  env,
  shell: process.platform === 'win32'
});

child.on('exit', (code) => process.exit(code == null ? 1 : code));
