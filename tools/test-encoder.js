'use strict';

/**
 * Standalone check for the video rendering backend.
 *
 * Generates a short WebM with the bundled FFmpeg, renders it to MP4 through
 * encoder.transcode(), then verifies the result is a real, decodable MP4.
 *
 * Run: npm run test:encoder
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ffmpegBinary, detectContainer, transcode } = require('../electron/encoder');

function run(binary, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(stderr) : reject(new Error(`ffmpeg ${code}: ${stderr.slice(-800)}`))
    );
  });
}

(async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nelab-encoder-'));
  const source = path.join(dir, 'capture.webm');
  const output = path.join(dir, 'render.mp4');
  const remuxed = path.join(dir, 'render-remux.mp4');
  const binary = ffmpegBinary();

  console.log('ffmpeg binary:', binary);

  try {
    console.log('1/4 generating a 3s 640x360 VP9/Opus capture...');
    await run(binary, [
      '-hide_banner', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '3',
      '-c:v', 'libvpx-vp9', '-b:v', '1M',
      '-c:a', 'libopus',
      source
    ]);

    const sourceContainer = await detectContainer(source);
    console.log('2/4 source container:', sourceContainer);

    console.log('3/4 rendering WebM -> H.264/AAC MP4 with progress...');
    const result = await transcode(source, output, {
      onProgress: (p) => process.stdout.write(`\r    progress ${(p * 100).toFixed(0)}%   `)
    });
    process.stdout.write('\n');

    const stat = await fsp.stat(output);
    const outContainer = await detectContainer(output);
    console.log('    result:', result, 'size:', stat.size, 'bytes', 'container:', outContainer);

    if (outContainer !== 'mp4') throw new Error('output is not an MP4');
    if (stat.size < 20 * 1024) throw new Error('output looks too small');
    if (result.remuxed) throw new Error('WebM -> MP4 should be re-encoded, not remuxed');

    console.log('4/4 decoding the rendered file end-to-end...');
    await run(binary, ['-hide_banner', '-v', 'error', '-i', output, '-f', 'null', '-']);
    console.log('    decode OK');

    console.log('    checking same-container remux path...');
    const again = await transcode(output, remuxed, {});
    if (!again.remuxed) throw new Error('same-container copy should remux');
    console.log('    remux OK');

    console.log('\nPASS — FFmpeg rendering backend works.');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
})().catch((err) => {
  console.error('\nFAIL —', err && err.message ? err.message : err);
  process.exitCode = 1;
});
