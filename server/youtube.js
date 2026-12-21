'use strict';

// YouTube playback in the Tesla browser. yt-dlp resolves the watch URL into
// direct DASH streams; ffmpeg then uses the same MPEG1-TS -> JSMpeg canvas
// pipeline as the Twitch client, plus a separate MP3 audio stream.

const { execFile, spawn } = require('child_process');
const ytdlp = require('./ytdlp');

const FFMPEG = process.env.FFMPEG || 'ffmpeg';

// Resolved stream URLs are cached briefly: one Play press normally triggers
// three yt-dlp resolutions (info + video WS + audio), and Google's stream
// URLs stay valid for hours, so a short TTL is safe.
const resolveCache = new Map(); // url|quality -> { info, at }
const QUALITY_MAP = { 360: '640:360', 480: '854:480', 720: '1280:720', 1080: '1920:1080' };

function normalizeUrl(input) {
  if (!input || typeof input !== 'string') return null;
  let u = input.trim();
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  // Only YouTube hosts — avoids turning this into a general SSRF proxy.
  if (!/^https?:\/\/(www\.|m\.|music\.)?(youtube\.com\/(watch(\?|\/|$)|embed\/|shorts\/|live\/)|youtu\.be\/)/i.test(u)) {
    return null;
  }
  return u;
}

const dns = require('dns');

// Some ffmpeg builds (notably static binaries) fail to resolve CDN hostnames
// with "Failed to resolve hostname ... System error" even though the system
// resolver works fine. Work around it by resolving the hostname via Node and
// handing ffmpeg the IPv4 address plus an explicit Host header. On lookup
// failure the original URL is used unchanged. Disable with YT_NO_IP_REWRITE=1.
function withResolvedHost(src, cb) {
  if (process.env.YT_NO_IP_REWRITE || !src || !src.url) return cb(src);
  let u;
  try { u = new URL(src.url); } catch (e) { return cb(src); }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || u.hostname.indexOf(':') >= 0) return cb(src);
  dns.lookup(u.hostname, { family: 4, all: true }, function (err, addrs) {
    if (err || !addrs || !addrs.length) return cb(src);
    const host = u.hostname;
    u.hostname = addrs[0].address;
    let headers = src.headers || '';
    if (!/(^|\r\n)Host:/i.test(headers)) headers = 'Host: ' + host + '\r\n' + headers;
    cb({ url: u.toString(), headers: headers });
  });
}

function headerString(headers) {
  headers = headers || {};
  const s = Object.keys(headers).map(function (k) { return k + ': ' + headers[k]; }).join('\r\n');
  return s ? s + '\r\n' : '';
}

function resolve(url, quality, cb) {
  const h = QUALITY_MAP[quality] ? quality : 720;
  const cacheKey = url + '|' + h;
  const cached = resolveCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cb(null, cached.info);
  // First run on a fresh clone: fetch the bundled yt-dlp before resolving.
  if (!ytdlp.isAvailable()) {
    ytdlp.ensureYtDlp().then(function () {
      resolveNow(url, h, cacheKey, cb);
    }).catch(function (e) {
      cb({ error: 'yt-dlp unavailable and bundled download failed: ' + e.message +
        ' (install it manually or run: npm run setup) ' });
    });
    return;
  }
  resolveNow(url, h, cacheKey, cb);
}

function resolveNow(url, h, cacheKey, cb) {
  const height = { 360: 360, 480: 480, 720: 720, 1080: 1080 }[h];
  const format = 'bv*[vcodec^=avc1][height<=' + height + ']+ba[acodec^=mp4a]/' +
    'bv*[height<=' + height + ']+ba/b[height<=' + height + ']/best';

  execFile(ytdlp.getPath(), ['-J', '--no-warnings', '--no-playlist', '-f', format, url], {
    timeout: 60000,
    maxBuffer: 12 * 1024 * 1024,
  }, function (err, stdout, stderr) {
    if (err) {
      const msg = (stderr || err.message || '').toString().trim().split('\n').slice(-2).join(' ');
      return cb({ error: msg.slice(0, 300) || 'Could not resolve video' });
    }
    try {
      const d = JSON.parse(stdout);
      const fmts = d.requested_formats && d.requested_formats.length ? d.requested_formats : [d];
      const vf = fmts.find(function (f) { return f.vcodec && f.vcodec !== 'none'; }) || fmts[0];
      const af = fmts.find(function (f) { return f.acodec && f.acodec !== 'none'; });
      if (!vf || !vf.url) return cb({ error: 'No playable stream found' });
      const info = {
        title: d.title || 'YouTube',
        duration: d.duration || 0,
        video: {
          url: vf.url,
          headers: headerString(vf.http_headers || d.http_headers),
          vcodec: vf.vcodec || '',
          height: vf.height || 0,
          width: vf.width || 0,
        },
        audio: af ? { url: af.url, headers: headerString(af.http_headers || d.http_headers) } : null,
      };
      resolveCache.set(cacheKey, { info: info, at: Date.now() });
      cb(null, info);
    } catch (e) {
      cb({ error: 'Parse error: ' + e.message.slice(0, 100) });
    }
  });
}

function bitrateFor(scale) {
  if (scale.endsWith('360')) return '700k';
  if (scale.endsWith('480')) return '1000k';
  if (scale.endsWith('1080')) return '2500k';
  return '1500k';
}

function registerRoutes(app) {
  app.get('/api/youtube/info', function (req, res) {
    const url = normalizeUrl(req.query.url);
    if (!url) return res.json({ error: 'Invalid YouTube URL' });
    resolve(url, parseInt(req.query.quality, 10) || 720, function (err, info) {
      if (err) return res.json({ error: err.error });
      res.json({ ok: true, title: info.title, duration: info.duration });
    });
  });

  // MP3 audio stream
  app.get('/api/youtube/audio', function (req, res) {
    const url = normalizeUrl(req.query.url);
    if (!url) return res.status(400).end('Invalid URL');
    resolve(url, 720, function (err, info) {
      if (err) return res.status(502).end(err.error);
      const src = info.audio || info.video; // combined format carries audio too
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-cache, no-store',
        'Access-Control-Allow-Origin': '*',
      });
      withResolvedHost(src, function (src2) {
        const args = ['-re', '-reconnect', '1', '-reconnect_at_eof', '1', '-reconnect_streamed', '1',
          '-reconnect_delay_max', '30'];
        if (src2.headers) args.push('-headers', src2.headers);
        args.push('-i', src2.url, '-vn',
          '-fflags', 'nobuffer', '-flags', 'low_delay',
          '-c:a', 'libmp3lame', '-b:a', '64k', '-ar', '44100', '-ac', '2',
          '-f', 'mp3', '-');
        const ffmpeg = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        ffmpeg.stdout.pipe(res);
        ffmpeg.stderr.on('data', function () {});
        ffmpeg.on('error', function () { try { res.destroy(); } catch (e) {} });
        ffmpeg.on('exit', function () { try { res.end(); } catch (e) {} });
        req.on('close', function () { try { ffmpeg.kill(); } catch (e) {} });
      });
    });
  });
}

// WebSocket: resolved YouTube video stream -> MPEG1-TS -> JSMpeg
function handleWebSocket(ws, req) {
  const url = require('url').parse(req.url, true);
  const target = normalizeUrl(url.query.url);
  if (!target) {
    try { ws.send(JSON.stringify({ type: 'error', message: 'Invalid YouTube URL' })); ws.close(); } catch (e) {}
    return;
  }
  const quality = parseInt(url.query.quality, 10) || 720;
  const scale = QUALITY_MAP[quality] || '1280:720';

  resolve(target, quality, function (err, info) {
    if (err) {
      try { ws.send(JSON.stringify({ type: 'error', message: err.error })); ws.close(); } catch (e) {}
      return;
    }
    try { ws.send(JSON.stringify({ type: 'status', message: info.title })); } catch (e) {}

    withResolvedHost(info.video, function (vsrc) {
      const args = ['-re', '-reconnect', '1', '-reconnect_at_eof', '1', '-reconnect_streamed', '1',
        '-reconnect_delay_max', '30'];
      if (vsrc.headers) args.push('-headers', vsrc.headers);
      args.push('-i', vsrc.url, '-an',
        '-c:v', 'mpeg1video', '-q:v', '5', '-b:v', bitrateFor(scale), '-bf', '0',
        '-vf', 'fps=30,scale=' + scale,
        '-f', 'mpegts', '-muxdelay', '0.1', '-muxpreload', '0', '-');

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
      ws.on('close', function () { try { ffmpeg.kill(); } catch (e) {} });
    });
  });
}

module.exports = {
  registerRoutes: registerRoutes,
  handleWebSocket: handleWebSocket,
  normalizeUrl: normalizeUrl,
  resolveStream: resolve,
  withResolvedHost: withResolvedHost,
};
