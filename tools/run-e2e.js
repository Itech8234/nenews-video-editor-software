'use strict';

/*
 * End-to-end test: launches the real studio, clicks its actual
 * "Export video" button at 480p, lets the download hook capture the result,
 * runs it through FFmpeg, and prints the rendered file details.
 *
 * Takes about 40 seconds because the studio exports in real time.
 */

const { spawn } = require('node:child_process');
const electron = require('electron');

const child = spawn(electron, ['.'], {
  cwd: process.cwd(),
  stdio: 'inherit',
  env: { ...process.env, NELAB_E2E: '1' }
});

child.on('exit', (code) => process.exit(code == null ? 1 : code));
