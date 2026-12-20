'use strict';

const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  shell,
  session
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { transcode, ffmpegBinary } = require('./encoder');

const APP_DIR = path.join(__dirname, '..', 'app');
const HOST = '127.0.0.1';
// A fixed port keeps the page origin stable, so the studio's saved designs and
// custom keyboard shortcuts (localStorage) survive restarts.
const BASE_PORT = 47613;
const SHIM_PATH = path.join(__dirname, 'mr-shim.js');

const VIDEO_EXT = /\.(mp4|webm|mov|m4v|mkv|avi)$/i;
const E2E = process.env.NELAB_E2E === '1';

let mainWindow = null;
let server = null;
let baseUrl = '';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
};

/* ------------------------------------------------------------------ */
/* Local web server                                                    */
/* ------------------------------------------------------------------ */

function injectShim(raw) {
  const tag = '<script src="/__nelab/mr-shim.js"></script>';
  // Run the compatibility shim before any of the studio's own scripts.
  const headEnd = raw.search(/<\/head>/i);
  if (headEnd === -1) return tag + raw;
  return raw.slice(0, headEnd) + tag + raw.slice(headEnd);
}

function handleRequest(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, `http://${HOST}`).pathname);
  } catch (err) {
    res.writeHead(400).end('Bad request');
    return;
  }

  if (pathname === '/__nelab/mr-shim.js') {
    fs.readFile(SHIM_PATH, (err, data) => {
      if (err) {
        res.writeHead(500).end('Shim unavailable');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(data);
    });
    return;
  }

  const relative = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(APP_DIR, relative));

  if (file !== APP_DIR && !file.startsWith(APP_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }

    const isHtml = file.toLowerCase().endsWith('.html');
    if (isHtml) data = Buffer.from(injectShim(data.toString('utf8')), 'utf8');

    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': isHtml ? 'no-store' : 'max-age=3600'
    });
    res.end(data);
  });
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const listen = (port, remaining) => {
      const candidate = http.createServer(handleRequest);
      candidate.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && remaining > 0) {
          listen(port + 1, remaining - 1);
        } else {
          reject(err);
        }
      });
      candidate.listen(port, HOST, () => {
        server = candidate;
        resolve(`http://${HOST}:${candidate.address().port}/`);
      });
    };
    listen(BASE_PORT, 12);
  });
}

/* ------------------------------------------------------------------ */
/* Downloads -> FFmpeg render                                          */
/* ------------------------------------------------------------------ */

function safeFileName(name) {
  const cleaned = String(name || 'download')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/[. ]+$/g, '')
    .trim();
  return cleaned || 'download';
}

function focusedWindow() {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  return win && !win.isDestroyed() ? win : null;
}

function showMessageBox(win, options) {
  if (win && !win.isDestroyed()) return dialog.showMessageBox(win, options);
  return dialog.showMessageBox(options);
}

/** Read the stream summary FFmpeg prints for a finished file (test helper). */
function probeMedia(file) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegBinary(), ['-hide_banner', '-i', file], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(stderr));
  });
}

async function saveDialog(options) {
  const parent = focusedWindow();
  if (parent && !parent.isDestroyed()) {
    return dialog.showSaveDialog(parent, options);
  }
  return dialog.showSaveDialog(options);
}

async function handleDownload(item) {
  const suggested = item.getFilename() || 'download';
  const mime = item.getMimeType() || '';
  const extension = path.extname(suggested).toLowerCase();
  const isVideo = /^video\//i.test(mime) || VIDEO_EXT.test(suggested);

  item.pause();

  let destination;

  if (E2E && isVideo) {
    destination = path.join(app.getPath('temp'), `nelab-e2e-${Date.now()}.mp4`);
  } else {
    const directory = isVideo ? app.getPath('videos') : app.getPath('downloads');
    let filters;
    if (isVideo) {
      filters = [{ name: 'Video', extensions: ['mp4', 'webm'] }];
    } else if (extension === '.json') {
      filters = [{ name: 'NE NEWS project', extensions: ['json'] }];
    } else if (extension === '.png') {
      filters = [{ name: 'PNG image', extensions: ['png'] }];
    }

    const choice = await saveDialog({
      title: isVideo ? 'Render video — choose where to save' : 'Save file',
      defaultPath: path.join(directory, safeFileName(suggested)),
      filters
    });

    if (choice.canceled || !choice.filePath) {
      item.cancel();
      return;
    }

    destination = choice.filePath;

    if (!isVideo) {
      item.setSavePath(destination);
      item.resume();
      return;
    }
  }

  if (!path.extname(destination)) destination += '.mp4';

  // Download the raw capture to a temp file, then encode in place.
  const temp = path.join(
    app.getPath('temp'),
    `nelab-source-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${extension || '.bin'}`
  );

  item.setSavePath(temp);

  item.once('done', async (_event, state) => {
    const win = focusedWindow();

    if (state !== 'completed') {
      await fsp.rm(temp, { force: true }).catch(() => {});
      if (E2E) {
        console.error('E2E_ERROR download state: ' + state);
        app.exit(1);
        return;
      }
      if (state !== 'cancelled') {
        dialog.showErrorBox(
          'Export failed',
          'The video recording could not be written to disk. Please try exporting again.'
        );
      }
      return;
    }

    if (win) win.setProgressBar(2); // 2 = indeterminate

    try {
      const result = await transcode(temp, destination, {
        onProgress: (progress) => {
          if (win && !win.isDestroyed()) {
            win.setProgressBar(Math.max(0.01, Math.min(0.99, progress)));
          }
        }
      });

      if (win && !win.isDestroyed()) win.setProgressBar(-1);

      if (E2E) {
        const bytes = fs.statSync(destination).size;
        const info = await probeMedia(destination);
        const video = /Stream #\d+:\d+.*?Video:\s*([^,\s]+)/.exec(info);
        const audio = /Stream #\d+:\d+.*?Audio:\s*([^,]+)/.exec(info);
        console.log(
          'E2E_RESULT ' +
            JSON.stringify({
              ...result,
              file: destination,
              bytes,
              video: video ? video[1] : null,
              audio: audio ? audio[1].trim() : null
            })
        );
        app.exit(0);
        return;
      }

      const { response } = await showMessageBox(win, {
        type: 'info',
        title: 'Render complete',
        message: result.remuxed ? 'Video saved' : 'Video rendered and saved',
        detail: `${destination}\n\n${result.container.toUpperCase()} • ${
          result.remuxed ? 'copied without re-encoding' : 're-encoded with FFmpeg'
        }`,
        buttons: ['Show in folder', 'OK'],
        defaultId: 1,
        cancelId: 1
      });

      if (response === 0) shell.showItemInFolder(destination);
    } catch (err) {
      if (E2E) {
        console.error('E2E_ERROR ' + String(err.stderr || err.message || err).slice(-2000));
        app.exit(1);
        return;
      }

      if (win && !win.isDestroyed()) win.setProgressBar(-1);

      // Never lose the user's export: keep the raw capture if encoding fails.
      let fallback = '';
      try {
        await fsp.copyFile(temp, destination);
        fallback = '\n\nThe original recording was saved without re-encoding.';
      } catch (copyError) {
        fallback = '\n\nThe recording could not be saved.';
      }

      const detail = String(err.stderr || err.message || err).slice(-1200);
      showMessageBox(win, {
        type: 'error',
        title: 'Render failed',
        message: 'FFmpeg could not encode this video.',
        detail: detail + fallback
      });
    } finally {
      await fsp.rm(temp, { force: true }).catch(() => {});
    }
  });

  item.resume();
}

function registerDownloadHandler() {
  session.defaultSession.on('will-download', (_event, item) => {
    handleDownload(item).catch((err) => {
      try {
        item.cancel();
      } catch (cancelError) {
        /* already finished */
      }
      dialog.showErrorBox('Export failed', String((err && err.message) || err));
    });
  });
}

/* ------------------------------------------------------------------ */
/* Window                                                              */
/* ------------------------------------------------------------------ */

function createWindow() {
  const icon = path.join(__dirname, '..', 'build', 'icon.png');
  const win = new BrowserWindow({
    width: 1500,
    height: 980,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: '#070a11',
    title: 'NE NEWS VIDEO LAB',
    autoHideMenuBar: true,
    icon: fs.existsSync(icon) ? icon : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(baseUrl)) event.preventDefault();
  });

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  win.loadURL(baseUrl);
  return win;
}

/* ------------------------------------------------------------------ */
/* Smoke test (headless sanity check used during packaging)            */
/* ------------------------------------------------------------------ */

function runSmokeTest(win) {
  const watchdog = setTimeout(() => {
    console.error('SMOKE_TIMEOUT');
    app.exit(1);
  }, 60000);

  win.webContents.once('did-finish-load', async () => {
    try {
      const info = await win.webContents.executeJavaScript(`(async () => {
        const out = {
          title: document.title,
          templates: typeof TPL !== 'undefined' ? TPL.length : -1,
          clips: typeof S !== 'undefined' && S && Array.isArray(S.clips),
          canvas: !!document.getElementById('cv'),
          libraryButtons: document.querySelectorAll('#lib .tpl').length,
          shim: window.__NELAB_MR_SHIM__,
          mp4: typeof MediaRecorder !== 'undefined' &&
               MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42E01E,mp4a.40.2')
        };
        try {
          localStorage.setItem('__nelab_smoke', '1');
          out.localStorage = localStorage.getItem('__nelab_smoke') === '1';
          localStorage.removeItem('__nelab_smoke');
        } catch (err) {
          out.localStorage = String(err);
        }
        try {
          await new Promise((resolve) => setTimeout(resolve, 1200));
          const captureOne = (mime) => new Promise((resolve) => {
            const c = document.createElement('canvas');
            c.width = 320; c.height = 180;
            const x = c.getContext('2d');
            const stream = c.captureStream(30);
            let rec;
            try {
              rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1000000 });
            } catch (e) {
              resolve({ mime, ctorError: String(e) });
              return;
            }
            const chunks = [];
            const errors = [];
            let i = 0;
            const timer = setInterval(() => {
              x.fillStyle = 'hsl(' + ((i++ * 12) % 360) + ',80%,50%)';
              x.fillRect(0, 0, 320, 180);
            }, 33);
            const stopTimer = setTimeout(() => { try { rec.stop(); } catch (e) {} }, 3000);
            rec.onerror = (e) => errors.push(e.error ? e.error.name + ': ' + e.error.message : 'error');
            rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
            rec.onstop = () => {
              clearInterval(timer);
              clearTimeout(stopTimer);
              const track = stream.getVideoTracks()[0];
              resolve({
                mime,
                actual: rec.mimeType,
                state: rec.state,
                chunkCount: chunks.length,
                bytes: chunks.reduce((a, b) => a + b.size, 0),
                blobType: chunks[0] ? chunks[0].type : '',
                readyState: track ? track.readyState : 'no-track',
                errors
              });
            };
            rec.start(100);
            window.__nelabKeep = { c, stream, rec };
          });
          out.captureMp4 = await captureOne('video/mp4;codecs=avc1.42E01E,mp4a.40.2');
          out.captureWebm = await captureOne('video/webm;codecs=vp9,opus');
        } catch (err) {
          out.captureMp4 = String(err);
        }
        return out;
      })()`);
      console.log('SMOKE_RESULT ' + JSON.stringify(info));
    } catch (err) {
      console.error('SMOKE_ERROR ' + (err && err.stack ? err.stack : err));
    }
    clearTimeout(watchdog);
    app.exit(0);
  });
}

function runE2E(win) {
  const watchdog = setTimeout(() => {
    console.error('E2E_TIMEOUT');
    app.exit(1);
  }, 180000);

  const sample = path.join(app.getPath('temp'), `nelab-e2e-source-${Date.now()}.mp4`);

  win.webContents.once('did-finish-load', async () => {
    try {
      await new Promise((resolve) => setTimeout(resolve, 800));

      // Generate a short clip WITH audio, exactly like a user's footage.
      await new Promise((resolve, reject) => {
        const child = spawn(
          ffmpegBinary(),
          [
            '-hide_banner', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
            '-t', '3',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k',
            sample
          ],
          { windowsHide: true }
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(new Error(stderr.slice(-600)))
        );
      });
      console.log('E2E_SAMPLE_READY ' + fs.statSync(sample).size);

      // Drop the clip into the studio's real video input.
      const base64 = fs.readFileSync(sample).toString('base64');
      const loaded = await win.webContents.executeJavaScript(`(async () => {
        const bin = atob(${JSON.stringify(base64)});
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const file = new File([bytes], 'e2e-sample.mp4', { type: 'video/mp4' });
        const dt = new DataTransfer();
        dt.items.add(file);
        const input = document.getElementById('fv');
        input.files = dt.files;
        input.dispatchEvent(new Event('change'));
        for (let i = 0; i < 150; i++) {
          if (typeof hasVid !== 'undefined' && hasVid) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        return {
          hasVid: typeof hasVid !== 'undefined' && !!hasVid,
          width: document.getElementById('cv').width,
          height: document.getElementById('cv').height,
          duration: typeof dur === 'function' ? dur() : -1
        };
      })()`);
      console.log('E2E_LOADED ' + JSON.stringify(loaded));
      if (!loaded.hasVid) throw new Error('sample video did not load into the studio');

      const formats = await win.webContents.executeJavaScript('MIMES.map((m) => [m[0], m[2]])');
      console.log('E2E_FORMATS ' + JSON.stringify(formats));

      await win.webContents.executeJavaScript(`(() => {
        const fmt = document.getElementById('xfmt');
        document.getElementById('xres').value = '480';
        document.getElementById('xfps').value = '30';
        if (fmt.options.length) fmt.selectedIndex = 0;
        document.getElementById('bExp').click();
        document.getElementById('xgo').click();
        return true;
      })()`);
      console.log('E2E_STARTED');
    } catch (err) {
      console.error('E2E_ERROR ' + (err && err.stack ? err.stack : err));
      app.exit(1);
    }
  });

  win.webContents.once('did-fail-load', (_event, code, description) => {
    console.error('E2E_LOAD_FAIL ' + code + ' ' + description);
    app.exit(1);
  });
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.nenews.videolab');
    Menu.setApplicationMenu(null);

    try {
      baseUrl = await startStaticServer();
    } catch (err) {
      dialog.showErrorBox(
        'NE NEWS VIDEO LAB',
        `Could not start the internal preview server.\n\n${err.message}`
      );
      app.quit();
      return;
    }

    registerDownloadHandler();
    mainWindow = createWindow();

    if (process.env.NELAB_SMOKE) runSmokeTest(mainWindow);
    if (E2E) runE2E(mainWindow);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (server) server.close();
    app.quit();
  });
}
