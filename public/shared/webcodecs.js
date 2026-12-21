/* WebCodecs H.264 -> <canvas> player (no <video> element).
 *
 * Fetches a fragmented-MP4 stream, demuxes it with mp4box.js, decodes with
 * VideoDecoder and paints each VideoFrame on a canvas. Because the picture
 * is canvas (like every other working method), Tesla's Drive-Mode video
 * pause does not apply.
 *
 * Requires a secure context (HTTPS or localhost): VideoDecoder is undefined
 * on plain-HTTP pages. Callers should check supported() and fall back to
 * the JSMpeg player when false.
 */
(function (global) {
  'use strict';

  function rawSupport() {
    return {
      isSecureContext: !!global.isSecureContext,
      hasVideoDecoder: typeof VideoDecoder !== 'undefined',
      hasEncodedVideoChunk: typeof EncodedVideoChunk !== 'undefined',
      hasMP4Box: typeof MP4Box !== 'undefined',
    };
  }

  function supported() {
    var s = rawSupport();
    return s.isSecureContext && s.hasVideoDecoder && s.hasEncodedVideoChunk && s.hasMP4Box;
  }

  // Ask the browser whether it can decode H.264 at the given size.
  function probeConfig(width, height) {
    if (typeof VideoDecoder === 'undefined' || typeof VideoDecoder.isConfigSupported !== 'function') {
      return Promise.resolve(false);
    }
    return VideoDecoder.isConfigSupported({
      codec: 'avc1.640028',
      codedWidth: width || 1280,
      codedHeight: height || 720,
      hardwareAcceleration: 'no-preference',
    }).then(function (r) { return !!(r && r.supported); }).catch(function () { return false; });
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // opts: { onFrame, onError, onReady({width,height,codec}) }
  function play(url, canvas, opts) {
    opts = opts || {};
    var stopped = false;
    var decoder = null;
    var file = null;
    var reader = null;
    var ctx = canvas.getContext('2d');

    function fail(e) {
      if (opts.onError) opts.onError(e instanceof Error ? e : new Error(String(e)));
    }

    (async function () {
      try {
        decoder = new VideoDecoder({
          output: function (frame) {
            try {
              if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
                canvas.width = frame.displayWidth;
                canvas.height = frame.displayHeight;
              }
              ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
            } catch (e) { /* frame may be closed by the browser on stop */ }
            try { frame.close(); } catch (e) {}
            if (opts.onFrame) opts.onFrame();
          },
          error: function (e) { fail(e); },
        });

        file = MP4Box.createFile();
        file.onReady = function (info) {
          var track = info && info.videoTracks && info.videoTracks[0];
          if (!track) { fail(new Error('No video track in fMP4 stream')); return; }
          // mp4box 0.5.x exposes track_width/track_height (newer: video_width).
          var w = track.video_width || track.track_width;
          var h = track.video_height || track.track_height;
          if (w && h) {
            canvas.width = w;
            canvas.height = h;
          }
          try {
            decoder.configure({
              codec: track.codec,
              codedWidth: w,
              codedHeight: h,
              optimizeForLatency: true,
            });
          } catch (e) {
            fail(e);
            return;
          }
          if (opts.onReady) opts.onReady(track);
          // Required in mp4box 0.5.x: mark the track for sample export,
          // then start processing (start() alone delivers nothing).
          file.setExtractionOptions(track.id, null, { nbSamples: 50 });
          file.start();
        };
        file.onError = function (e) { fail(e || 'Demux error'); };
        file.onSamples = function (id, user, samples) {
          for (var i = 0; i < samples.length; i++) {
            if (stopped || !decoder || decoder.state === 'closed') return;
            var s = samples[i];
            // mp4box sample timestamps are in the track timescale, not µs.
            var ts = s.timescale ? Math.round(s.cts * 1000000 / s.timescale) : s.cts;
            var dur = s.timescale && s.duration ? Math.round(s.duration * 1000000 / s.timescale) : undefined;
            try {
              decoder.decode(new EncodedVideoChunk({
                type: s.is_sync ? 'key' : 'delta',
                timestamp: ts,
                duration: dur,
                data: s.data,
              }));
            } catch (e) { fail(e); return; }
          }
        };

        var resp = await fetch(url);
        if (!resp.ok) throw new Error('HTTP ' + resp.status + ' loading fMP4 stream');
        reader = resp.body.getReader();
        var offset = 0;
        while (!stopped) {
          // Back-pressure: don't demux faster than the decoder drains.
          if (decoder && decoder.decodeQueueSize > 12) { await sleep(40); continue; }
          var res = await reader.read();
          if (res.done) break;
          var value = res.value;
          var buf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
          buf.fileStart = offset;
          offset += value.byteLength;
          file.appendBuffer(buf);
        }
        try { file.flush(); } catch (e) {}
      } catch (e) {
        if (!stopped) fail(e);
      }
    })();

    return {
      stop: function () {
        stopped = true;
        try { if (reader) reader.cancel(); } catch (e) {}
        try { if (file && file.stop) file.stop(); } catch (e) {}
        try { if (decoder && decoder.state !== 'closed') decoder.close(); } catch (e) {}
      },
      getDecoder: function () { return decoder; },
    };
  }

  global.TM3WebCodecs = {
    rawSupport: rawSupport,
    supported: supported,
    probeConfig: probeConfig,
    play: play,
  };
})(window);
