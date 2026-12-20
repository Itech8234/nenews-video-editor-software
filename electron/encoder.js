'use strict';

/**
 * Video encoding backend for NE NEWS VIDEO LAB.
 *
 * The studio records the canvas with MediaRecorder (the way it always has).
 * This module takes that raw capture and turns it into a clean, seekable,
 * widely-compatible file using a bundled FFmpeg binary.
 *
 * It is deliberately independent of Electron so it can also be exercised
 * from a plain Node script (see tools/test-encoder.js).
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

/** Resolve the ffmpeg executable, working both from source and from inside app.asar. */
function ffmpegBinary() {
  let bundled = null;
  try {
    bundled = require('ffmpeg-static');
  } catch {
    bundled = null;
  }

  const candidates = [];
  if (bundled) {
    // Inside a packaged app the module reports a path inside app.asar, but an
    // .exe can only be spawned from app.asar.unpacked. Prefer that path.
    if (/app\.asar([\\/])/.test(bundled)) {
      candidates.push(bundled.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'));
    } else {
      candidates.push(bundled);
    }
  }
  if (process.resourcesPath) {
    candidates.push(
      path.join(
        process.resourcesPath,
        'app.asar.unpacked',
        'node_modules',
        'ffmpeg-static',
        process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
      ),
      path.join(process.resourcesPath, 'ffmpeg.exe'),
      path.join(process.resourcesPath, 'ffmpeg'),
      path.join(process.resourcesPath, 'bin', 'ffmpeg.exe'),
      path.join(process.resourcesPath, 'bin', 'ffmpeg')
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }

  // Last resort: rely on PATH (the app still works if the user has ffmpeg installed).
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

/** Identify the real container by magic bytes instead of trusting the extension. */
async function detectContainer(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(16);
    await handle.read(buf, 0, 16, 0);
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
      return 'webm';
    }
    if (buf.subarray(4, 8).toString('latin1') === 'ftyp') {
      return 'mp4';
    }
    if (buf.subarray(0, 4).toString('latin1') === 'RIFF') {
      return 'avi';
    }
    if (buf[0] === 0x47) {
      return 'mpegts';
    }
    return 'unknown';
  } finally {
    await handle.close();
  }
}

function containerForExtension(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.webm') return 'webm';
  if (ext === '.mov' || ext === '.m4v' || ext === '.mp4') return 'mp4';
  return null;
}

function buildArgs(source, destination, sourceContainer, targetContainer, options) {
  const args = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-i', source,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-map_metadata', '-1',
    '-max_muxing_queue_size', '4096'
  ];

  const copy = sourceContainer === targetContainer && targetContainer !== 'unknown';

  if (copy) {
    args.push('-c', 'copy');
    if (targetContainer === 'mp4') args.push('-movflags', '+faststart');
  } else if (targetContainer === 'mp4') {
    args.push(
      '-c:v', 'libx264',
      '-preset', options.preset || 'veryfast',
      '-crf', String(options.crf == null ? 18 : options.crf),
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', options.audioBitrate || '192k',
      '-movflags', '+faststart'
    );
  } else if (targetContainer === 'webm') {
    args.push(
      '-c:v', 'libvpx-vp9',
      '-crf', String(options.crf == null ? 30 : options.crf),
      '-b:v', '0',
      '-row-mt', '1',
      '-threads', '0',
      '-c:a', 'libopus',
      '-b:a', options.audioBitrate || '160k'
    );
  } else {
    throw new Error(`Unsupported output container: ${targetContainer}`);
  }

  args.push(destination);
  return args;
}

/** Run ffmpeg, forwarding encode progress parsed from its own stderr. */
function run(args, { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const binary = ffmpegBinary();
    let child;
    try {
      child = spawn(binary, args, { windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }

    let stderr = '';
    let duration = 0;

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr = (stderr + text).slice(-12000);

      if (!duration) {
        const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
        if (d) duration = Number(d[1]) * 3600 + Number(d[2]) * 60 + parseFloat(d[3]);
      }

      if (onProgress && duration > 0) {
        const matches = [...text.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
        const last = matches[matches.length - 1];
        if (last) {
          const current = Number(last[1]) * 3600 + Number(last[2]) * 60 + parseFloat(last[3]);
          onProgress(Math.max(0, Math.min(1, current / duration)));
        }
      }
    });

    child.on('error', (err) => {
      err.message = `Could not start FFmpeg (${binary}): ${err.message}`;
      reject(err);
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stderr });
      } else {
        const err = new Error(`FFmpeg exited with code ${code}`);
        err.stderr = stderr;
        reject(err);
      }
    });
  });
}

/**
 * Render one capture into the requested output file.
 *
 * - Same container: remux only (lossless, near-instant).
 * - WebM -> MP4: H.264 + AAC.
 * - MP4 -> WebM: VP9 + Opus.
 *
 * The final file is written to a temp name and renamed into place so a failed
 * encode never leaves the destination truncated.
 */
async function transcode(source, destination, options = {}) {
  const sourceContainer = await detectContainer(source);
  const targetContainer =
    options.container || containerForExtension(destination) || 'mp4';

  if (!fs.existsSync(source)) {
    throw new Error('The recorded video could not be found.');
  }
  if (fs.statSync(source).size < 32) {
    throw new Error('The recorded video is empty. The export may have been stopped too early.');
  }

  const ext = targetContainer === 'webm' ? '.webm' : '.mp4';
  const temporary = destination + `.nelab-tmp${ext}`;
  const args = buildArgs(source, temporary, sourceContainer, targetContainer, options);

  try {
    await run(args, { onProgress: options.onProgress });
    await fsp.rm(destination, { force: true }).catch(() => {});
    await fsp.rename(temporary, destination);
    return { container: targetContainer, remuxed: sourceContainer === targetContainer };
  } catch (err) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw err;
  }
}

module.exports = {
  ffmpegBinary,
  detectContainer,
  containerForExtension,
  transcode
};
