/*
 * NE NEWS VIDEO LAB — MediaRecorder compatibility shim (desktop only).
 *
 * Injected by the desktop shell before the studio's own script runs. It does
 * NOT change the studio: if Chromium can already record MP4, this file exits
 * immediately. If it cannot, the studio's existing "MP4 (H.264)" export option
 * is still accepted, the frame capture happens in WebM, and the desktop
 * encoder turns that capture into a real H.264/AAC MP4 on save.
 */
(function () {
  'use strict';

  var Native = window.MediaRecorder;
  if (!Native || typeof Native.isTypeSupported !== 'function') return;

  var supports = Native.isTypeSupported.bind(Native);
  var MP4 = 'video/mp4;codecs=avc1.42E01E,mp4a.40.2';

  var nativeMp4 = false;
  try {
    nativeMp4 = supports(MP4) || supports('video/mp4');
  } catch (err) {
    nativeMp4 = false;
  }

  // Chromium can handle MP4 itself: leave the platform completely untouched.
  if (nativeMp4) {
    window.__NELAB_MR_SHIM__ = null;
    return;
  }

  var claimed = {
    'video/mp4;codecs=avc1.42e01e,mp4a.40.2': true,
    'video/mp4': true
  };

  var fallback;
  try {
    if (supports('video/webm;codecs=vp9,opus')) fallback = 'video/webm;codecs=vp9,opus';
    else if (supports('video/webm;codecs=vp8,opus')) fallback = 'video/webm;codecs=vp8,opus';
    else fallback = 'video/webm';
  } catch (err) {
    fallback = 'video/webm';
  }

  Native.isTypeSupported = function (type) {
    try {
      if (supports(type)) return true;
    } catch (err) {
      /* ignore */
    }
    return Object.prototype.hasOwnProperty.call(claimed, String(type).toLowerCase());
  };

  function Recorder(stream, options) {
    var opts = options || {};
    var wanted = typeof opts.mimeType === 'string' ? opts.mimeType : '';
    var usable = fallback;

    if (wanted) {
      try {
        if (supports(wanted)) usable = wanted;
      } catch (err) {
        usable = fallback;
      }
    }

    var next = Object.assign({}, opts);
    next.mimeType = usable;
    return new Native(stream, next);
  }

  Recorder.prototype = Native.prototype;
  Recorder.isTypeSupported = Native.isTypeSupported;
  if (Native.supportedMimeTypes) Recorder.supportedMimeTypes = Native.supportedMimeTypes;

  try {
    Object.defineProperty(Recorder, 'name', { value: 'MediaRecorder' });
  } catch (err) {
    /* ignore */
  }

  try {
    Object.defineProperty(window, 'MediaRecorder', {
      configurable: true,
      writable: true,
      value: Recorder
    });
  } catch (err) {
    window.MediaRecorder = Recorder;
  }

  window.__NELAB_MR_SHIM__ = fallback;
})();
