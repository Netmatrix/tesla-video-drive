'use strict';

// Fragmented-MP4 (fMP4) streams for the WebCodecs player.
// The server only REMUXES when the source is already H.264 at/below the
// requested height (copy = almost zero CPU); otherwise it transcodes to
// H.264. The browser demuxes with mp4box.js and decodes with VideoDecoder
// onto a <canvas> — no <video> element, so Drive Mode does not pause it.
// Audio is delivered separately as MP3 by the existing endpoints.

const { spawn, execFile } = require('child_process');
const video = require('./video');
const youtube = require('./youtube');

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';

const HEIGHTS = { 360: 360, 480: 480, 720: 720, 1080: 1080 };
const MP4_FLAGS = ['-movflags', 'frag_keyframe+empty_moov+default_base_moof',
  '-frag_duration', '1000000', '-flush_packets', '1', '-f', 'mp4', 'pipe:1'];
const RECONNECT = ['-reconnect', '1', '-reconnect_at_eof', '1',
  '-reconnect_streamed', '1', '-reconnect_delay_max', '30'];

function isH264(codecName) {
  if (!codecName) return false;
  const c = String(codecName).toLowerCase();
  return c === 'h264' || c.indexOf('avc1') === 0 || c.indexOf('avc3') === 0;
}

function probeLocal(file, cb) {
  execFile(FFPROBE, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,width,height',
    '-of', 'json', file,
  ], { timeout: 20000 }, function (err, stdout) {
    if (err) return cb(null, null);
    try {
      const d = JSON.parse(stdout);
      const s = (d.streams || [])[0] || {};
      cb(null, { codec: s.codec_name || '', height: s.height || 0 });
    } catch (e) {
      cb(null, null);
    }
  });
}

function buildArgs(opts) {
  const args = [];
  if (opts.start > 0) args.push('-ss', String(opts.start));
  if (opts.remote) args.push.apply(args, RECONNECT);
  if (opts.headers) args.push('-headers', opts.headers);
  args.push('-i', opts.input, '-an');

  const targetH = HEIGHTS[opts.quality] || 720;
  if (isH264(opts.codec) && (!opts.height || opts.height <= targetH)) {
    args.push('-c:v', 'copy');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency',
      '-pix_fmt', 'yuv420p', '-vf', 'scale=-2:' + targetH,
      '-g', '30', '-keyint_min', '30');
  }
  args.push.apply(args, MP4_FLAGS);
  return args;
}

function serveFmp4(req, res, args, label) {
  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'no-cache, no-store',
    'Access-Control-Allow-Origin': '*',
  });
  const ffmpeg = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  ffmpeg.stdout.pipe(res);
  ffmpeg.stderr.on('data', function () {});
  ffmpeg.on('error', function (e) {
    console.error('[fmp4] ffmpeg error (' + label + '): ' + e.message);
    try { res.destroy(); } catch (err) {}
  });
  ffmpeg.on('exit', function () { try { res.end(); } catch (e) {} });
  req.on('close', function () { try { ffmpeg.kill(); } catch (e) {} });
}

function registerRoutes(app) {
  // Local file -> fMP4
  app.get('/api/video/fmp4', function (req, res) {
    const file = video.resolveVideo(req.query.file);
    if (!file) return res.status(404).end('Not found');
    const quality = parseInt(req.query.quality, 10) || 720;
    const start = Math.max(0, parseFloat(req.query.start) || 0);
    probeLocal(file, function (err, info) {
      serveFmp4(req, res, buildArgs({
        input: file,
        codec: info && info.codec,
        height: info && info.height,
        quality: quality,
        start: start,
        remote: false,
      }), 'local');
    });
  });

  // YouTube -> fMP4
  app.get('/api/youtube/fmp4', function (req, res) {
    const url = youtube.normalizeUrl(req.query.url);
    if (!url) return res.status(400).end('Invalid URL');
    const quality = parseInt(req.query.quality, 10) || 720;
    const start = Math.max(0, parseFloat(req.query.start) || 0);
    youtube.resolveStream(url, quality, function (err, info) {
      if (err) return res.status(502).end(err.error);
      youtube.withResolvedHost(info.video, function (src) {
        serveFmp4(req, res, buildArgs({
          input: src.url,
          headers: src.headers,
          codec: info.video.vcodec,
          height: info.video.height,
          quality: quality,
          start: start,
          remote: true,
        }), 'youtube');
      });
    });
  });
}

module.exports = { registerRoutes: registerRoutes, isH264: isH264 };
