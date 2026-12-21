'use strict';

// Local video library: serves the phone's video files to the Tesla browser
// over the WiFi hotspot. Uses the same JSMpeg/canvas bypass as the Twitch
// client so playback keeps working in Drive mode (where <video> is paused).

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const VIDEO_DIR = path.resolve(process.env.VIDEO_DIR || path.join(ROOT, 'videos'));
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const FFPROBE = process.env.FFPROBE || 'ffprobe';

const VIDEO_EXTS = new Set([
  '.mp4', '.m4v', '.mov', '.mkv', '.avi', '.webm',
  '.ts', '.mpeg', '.mpg', '.flv', '.wmv',
]);

const QUALITY_MAP = {
  360: '640:360',
  480: '854:480',
  720: '1280:720',
  1080: '1920:1080',
};

const MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.ts': 'video/mp2t',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
};

if (!fs.existsSync(VIDEO_DIR)) {
  try { fs.mkdirSync(VIDEO_DIR, { recursive: true }); } catch (e) {}
}

function bitrateFor(scale) {
  if (scale.endsWith('360')) return '700k';
  if (scale.endsWith('480')) return '1000k';
  if (scale.endsWith('1080')) return '2500k';
  return '1500k';
}

// Only plain filenames inside VIDEO_DIR are accepted — no subpaths, no traversal.
function resolveVideo(name) {
  if (!name || typeof name !== 'string') return null;
  let decoded = name;
  try { decoded = decodeURIComponent(name); } catch (e) {}
  if (!decoded || path.basename(decoded) !== decoded) return null;
  if (!VIDEO_EXTS.has(path.extname(decoded).toLowerCase())) return null;
  const full = path.join(VIDEO_DIR, decoded);
  try {
    const st = fs.statSync(full);
    if (!st.isFile()) return null;
    return full;
  } catch (e) {
    return null;
  }
}

function listVideos() {
  let names = [];
  try { names = fs.readdirSync(VIDEO_DIR); } catch (e) { return []; }
  return names
    .filter(function (n) { return VIDEO_EXTS.has(path.extname(n).toLowerCase()); })
    .map(function (n) {
      const st = fs.statSync(path.join(VIDEO_DIR, n));
      return { name: n, size: st.size, modified: st.mtimeMs };
    })
    .sort(function (a, b) { return a.name.localeCompare(b.name); });
}

// Addresses the car can use to reach the phone over its WiFi hotspot.
function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces() || {};
  Object.keys(ifs).forEach(function (iface) {
    (ifs[iface] || []).forEach(function (a) {
      if (a.family === 'IPv4' && !a.internal) {
        out.push({ iface: iface, address: a.address });
      }
    });
  });
  return out;
}

function registerRoutes(app) {
  // Library listing
  app.get('/api/videos', function (req, res) {
    res.json({ dir: VIDEO_DIR, videos: listVideos() });
  });

  // What URL to open in the Tesla browser
  app.get('/api/network', function (req, res) {
    res.json({
      port: process.env.PORT || 8742,
      host: req.hostname,
      addresses: lanAddresses(),
    });
  });

  // Duration/resolution of a file (used for the seek bar)
  app.get('/api/video/meta', function (req, res) {
    const file = resolveVideo(req.query.file);
    if (!file) return res.json({ error: 'Video not found' });
    execFile(FFPROBE, [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=width,height',
      '-of', 'json', file,
    ], { timeout: 20000 }, function (err, stdout) {
      if (err) {
        return res.json({ name: path.basename(file), duration: 0, error: 'ffprobe unavailable' });
      }
      try {
        const data = JSON.parse(stdout);
        const stream = (data.streams || [])[0] || {};
        res.json({
          name: path.basename(file),
          duration: parseFloat((data.format || {}).duration) || 0,
          width: stream.width || 0,
          height: stream.height || 0,
        });
      } catch (e) {
        res.json({ name: path.basename(file), duration: 0 });
      }
    });
  });

  // Raw file with HTTP Range support — native <video> mode (Park mode).
  app.get('/api/video/file', function (req, res) {
    const file = resolveVideo(req.query.file);
    if (!file) return res.status(404).end('Not found');
    let st;
    try { st = fs.statSync(file); } catch (e) { return res.status(404).end(); }

    const mime = MIME_MAP[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range;

    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : st.size - 1;
        if (isNaN(start) || start < 0) start = 0;
        if (isNaN(end) || end >= st.size) end = st.size - 1;
        if (start > end) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
          return res.end();
        }
        res.writeHead(206, {
          'Content-Type': mime,
          'Content-Length': end - start + 1,
          'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-cache',
        });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(file, { start: start, end: end }).pipe(res);
      }
    }

    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': st.size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });

  // Upload a video straight from the phone browser into VIDEO_DIR.
  // The body is streamed to disk (no buffering in memory), and the filename
  // is sent in a header because a raw body carries no multipart metadata.
  app.post('/api/video/upload', function (req, res) {
    var raw = req.headers['x-file-name'];
    var name = '';
    try { name = decodeURIComponent(raw || ''); } catch (e) {}
    if (!name || path.basename(name) !== name ||
        !VIDEO_EXTS.has(path.extname(name).toLowerCase())) {
      return res.status(400).json({ error: 'Invalid filename or extension' });
    }

    var target = path.join(VIDEO_DIR, name);
    if (fs.existsSync(target)) {
      var ext = path.extname(name);
      var base = path.basename(name, ext);
      var n = 1;
      while (fs.existsSync(path.join(VIDEO_DIR, base + '-' + n + ext))) n++;
      name = base + '-' + n + ext;
      target = path.join(VIDEO_DIR, name);
    }

    var ws = fs.createWriteStream(target);
    var size = 0;
    var done = false;
    function fail(err) {
      if (done) return;
      done = true;
      try { ws.destroy(); } catch (e) {}
      try { fs.unlinkSync(target); } catch (e) {}
      res.status(500).json({ error: String(err && err.message || err) });
    }
    req.on('data', function (c) { size += c.length; });
    req.on('error', fail);
    ws.on('error', fail);
    ws.on('finish', function () {
      if (done) return;
      done = true;
      res.json({ ok: true, name: name, size: size });
    });
    req.pipe(ws);
  });

  // MP3 audio companion for the drive-safe canvas player.
  app.get('/api/video/audio', function (req, res) {
    const file = resolveVideo(req.query.file);
    if (!file) return res.status(404).end();
    const start = Math.max(0, parseFloat(req.query.start) || 0);

    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-cache, no-store',
      'Access-Control-Allow-Origin': '*',
    });

    const args = [];
    if (start > 0) args.push('-ss', String(start));
    args.push(
      '-re', '-i', file, '-vn',
      '-fflags', 'nobuffer', '-flags', 'low_delay',
      '-c:a', 'libmp3lame', '-b:a', '64k', '-ar', '44100', '-ac', '2',
      '-f', 'mp3', '-'
    );

    const ffmpeg = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    ffmpeg.stdout.pipe(res);
    ffmpeg.stderr.on('data', function () {});
    ffmpeg.on('exit', function () { try { res.end(); } catch (e) {} });
    req.on('close', function () { try { ffmpeg.kill(); } catch (e) {} });
  });
}

// WebSocket: ffmpeg -> MPEG1-TS chunks -> JSMpeg in the Tesla browser.
function handleWebSocket(ws, req) {
  const url = require('url').parse(req.url, true);
  const file = resolveVideo(url.query.file);
  if (!file) {
    try {
      ws.send(JSON.stringify({ type: 'error', message: 'Video not found or invalid path' }));
      ws.close();
    } catch (e) {}
    return;
  }

  const quality = parseInt(url.query.quality, 10) || 720;
  const scale = QUALITY_MAP[quality] || '1280:720';
  const bitrate = bitrateFor(scale);
  const start = Math.max(0, parseFloat(url.query.start) || 0);

  try {
    ws.send(JSON.stringify({ type: 'status', message: 'Transcoding ' + path.basename(file) + '...' }));
  } catch (e) {}

  const args = [];
  if (start > 0) args.push('-ss', String(start));
  args.push(
    '-re', '-i', file, '-an',
    '-c:v', 'mpeg1video', '-q:v', '5', '-b:v', bitrate, '-bf', '0',
    '-vf', 'fps=30,scale=' + scale,
    '-f', 'mpegts', '-muxdelay', '0.1', '-muxpreload', '0', '-'
  );

  let finished = false;
  const ffmpeg = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  ffmpeg.stdout.on('data', function (chunk) {
    if (ws.readyState === 1) ws.send(chunk);
  });
  ffmpeg.stderr.on('data', function () {});
  ffmpeg.on('close', function (code) {
    if (finished) return;
    finished = true;
    try { ws.send(JSON.stringify({ type: 'end', code: code })); } catch (e) {}
    try { ws.close(); } catch (e) {}
  });
  ffmpeg.on('error', function (e) {
    try { ws.send(JSON.stringify({ type: 'error', message: e.message.slice(0, 120) })); } catch (err) {}
  });

  ws.on('close', function () {
    try { ffmpeg.kill(); } catch (e) {}
  });
}

module.exports = {
  VIDEO_DIR: VIDEO_DIR,
  registerRoutes: registerRoutes,
  handleWebSocket: handleWebSocket,
  listVideos: listVideos,
  lanAddresses: lanAddresses,
  resolveVideo: resolveVideo,
};
