'use strict';

/*
 * Diagnostic: verifies inside a real Electron runtime that
 *   1. MediaRecorder can capture a canvas to MP4 (with and without audio)
 *   2. MediaRecorder can capture to WebM
 *   3. The desktop MediaRecorder shim correctly falls back to WebM when a
 *      machine/browser cannot record MP4 natively
 *
 * Run: npx electron tools/media-test.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const PAGE = 'data:text/html,<html><body><canvas id="c"></canvas></body></html>';

const RECORDER_HELPERS = `
  async function record(mime, withAudio) {
    return await new Promise((resolve) => {
      const c = document.createElement('canvas');
      c.width = 320; c.height = 180;
      const x = c.getContext('2d');
      x.fillStyle = '#f00'; x.fillRect(0, 0, 320, 180);
      const stream = c.captureStream(30);
      const audio = [];
      if (withAudio) {
        try {
          const ac = new AudioContext();
          const osc = ac.createOscillator();
          const dest = ac.createMediaStreamDestination();
          osc.connect(dest); osc.start();
          dest.stream.getAudioTracks().forEach((t) => { stream.addTrack(t); audio.push(t); });
        } catch (e) { /* no audio device */ }
      }
      let rec;
      try {
        rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1000000 });
      } catch (e) {
        resolve({ mime, error: 'ctor: ' + e.message });
        return;
      }
      const chunks = [];
      const errors = [];
      let iv;
      rec.onerror = (e) => errors.push(e.error ? e.error.name + ': ' + e.error.message : 'error');
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        clearInterval(iv);
        resolve({
          mime,
          withAudio,
          actual: rec.mimeType,
          chunks: chunks.length,
          bytes: chunks.reduce((a, b) => a + b.size, 0),
          blobType: chunks[0] ? chunks[0].type : '',
          errors
        });
      };
      let i = 0;
      iv = setInterval(() => {
        x.fillStyle = 'hsl(' + ((i++ * 12) % 360) + ',80%,50%)';
        x.fillRect(0, 0, 320, 180);
      }, 33);
      rec.start(100);
      setTimeout(() => { try { rec.stop(); } catch (e) {} }, 2200);
      window.__keep = { c, stream, rec, audio };
    });
  }
`;

(async () => {
  let failures = 0;
  const check = (label, ok, extra) => {
    console.log(`${ok ? 'PASS' : 'FAIL'} — ${label}${extra ? ' — ' + extra : ''}`);
    if (!ok) failures += 1;
  };

  await app.whenReady();

  const win = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false }
  });
  await win.loadURL(PAGE);

  // ---------- native paths ----------
  const native = await win.webContents.executeJavaScript(`(async () => {
    ${RECORDER_HELPERS}
    return [
      await record('video/mp4;codecs=avc1.42E01E,mp4a.40.2', true),
      await record('video/mp4;codecs=avc1.42E01E,mp4a.40.2', false),
      await record('video/webm;codecs=vp9,opus', false)
    ];
  })()`);

  for (const r of native) console.log('native:', JSON.stringify(r));

  check('MP4 + audio capture', native[0].bytes > 1000 && /^video\/mp4/.test(native[0].actual));
  check('MP4 video-only capture', native[1].bytes > 1000 && /^video\/mp4/.test(native[1].actual));
  check('WebM capture', native[2].bytes > 1000 && /^video\/webm/.test(native[2].actual));

  // ---------- shim fallback ----------
  // Pretend this machine cannot record MP4, then load the shipped shim.
  const shim = fs.readFileSync(path.join(__dirname, '..', 'electron', 'mr-shim.js'), 'utf8');
  await win.webContents.executeJavaScript(`
    window.__nativeSupport = MediaRecorder.isTypeSupported.bind(MediaRecorder);
    MediaRecorder.isTypeSupported = (t) => /^video\\/mp4/i.test(String(t)) ? false : window.__nativeSupport(t);
    true;
  `);
  await win.webContents.executeJavaScript(shim, true);

  const shimInfo = await win.webContents.executeJavaScript(`(async () => {
    ${RECORDER_HELPERS}
    const claimed = MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42E01E,mp4a.40.2');
    const result = await record('video/mp4;codecs=avc1.42E01E,mp4a.40.2', false);
    return { claimed, fallback: window.__NELAB_MR_SHIM__, result };
  })()`);

  console.log('shim:', JSON.stringify(shimInfo));
  check('shim advertises MP4 support', shimInfo.claimed === true);
  check('shim records a real fallback stream', shimInfo.result.bytes > 1000);
  check(
    'shim fallback is WebM so FFmpeg can convert it',
    /^video\/webm/.test(shimInfo.result.actual),
    shimInfo.result.actual
  );

  console.log(failures === 0 ? '\nALL MEDIA CHECKS PASSED' : `\n${failures} MEDIA CHECK(S) FAILED`);
  app.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('MEDIA TEST ERROR', err);
  app.exit(1);
});
