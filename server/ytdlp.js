'use strict';

// Bundled yt-dlp: the server ships without needing a system-wide install.
// Resolution order:
//   1. $YT_DLP (explicit path/name)
//   2. bin/yt-dlp inside this repo (downloaded by ensureYtDlp)
//   3. `yt-dlp` on PATH
// If none is found, ensureYtDlp() downloads the official single-file
// release binary for the current platform/arch into bin/ (git-ignored).

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const IS_WIN = process.platform === 'win32';
const BIN_NAME = IS_WIN ? 'yt-dlp.exe' : 'yt-dlp';
const BIN_PATH = path.join(BIN_DIR, BIN_NAME);
const RELEASE_BASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download';

let ensurePromise = null;

function getPath() {
  if (process.env.YT_DLP) return process.env.YT_DLP;
  try {
    if (fs.existsSync(BIN_PATH)) return BIN_PATH;
  } catch (e) {}
  return 'yt-dlp';
}

function onPath(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) return true;
    } catch (e) {}
    if (IS_WIN) {
      try {
        if (fs.statSync(full + '.exe').isFile()) return true;
      } catch (e) {}
    }
  }
  return false;
}

function isAvailable() {
  if (process.env.YT_DLP) return true; // explicit: trust the user setting
  try {
    if (fs.existsSync(BIN_PATH)) return true;
  } catch (e) {}
  return onPath('yt-dlp');
}

function assetForPlatform() {
  const plat = process.platform;
  const arch = process.arch;
  const musl = plat === 'linux' && fs.existsSync('/etc/alpine-release');
  if (plat === 'win32') return arch === 'arm64' ? 'yt-dlp_arm64.exe' : (arch === 'ia32' ? 'yt-dlp_x86.exe' : 'yt-dlp.exe');
  if (plat === 'darwin') return 'yt-dlp_macos';
  if (plat === 'linux') {
    if (arch === 'arm64' || arch === 'arm') return musl ? 'yt-dlp_musllinux_aarch64' : 'yt-dlp_linux_aarch64';
    if (arch === 'x64') return musl ? 'yt-dlp_musllinux' : 'yt-dlp_linux';
  }
  return 'yt-dlp'; // universal zipapp (needs python3)
}

function download(url, dest, redirects, cb) {
  redirects = redirects || 0;
  const req = https.get(url, function (res) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 6) {
      res.resume();
      return download(new URL(res.headers.location, url).toString(), dest, redirects + 1, cb);
    }
    if (res.statusCode !== 200) {
      res.resume();
      return cb(new Error('Download failed: HTTP ' + res.statusCode + ' for ' + url));
    }
    const tmp = dest + '.part';
    const out = fs.createWriteStream(tmp);
    res.pipe(out);
    out.on('finish', function () {
      out.close(function () {
        try { fs.renameSync(tmp, dest); } catch (e) {
          try { fs.unlinkSync(tmp); } catch (err) {}
          return cb(e);
        }
        cb(null);
      });
    });
    out.on('error', function (e) {
      try { fs.unlinkSync(tmp); } catch (err) {}
      cb(e);
    });
  });
  req.on('error', cb);
  req.setTimeout(120000, function () { req.destroy(new Error('Download timed out')); });
}

function ensureYtDlp() {
  if (isAvailable()) return Promise.resolve(getPath());
  if (ensurePromise) return ensurePromise;

  const asset = assetForPlatform();
  const url = RELEASE_BASE + '/' + asset;
  ensurePromise = new Promise(function (resolve, reject) {
    fs.mkdir(BIN_DIR, { recursive: true }, function (mkdirErr) {
      if (mkdirErr) return reject(mkdirErr);
      console.log('[yt-dlp] Not found on this system — downloading bundled binary (' + asset + ') to bin/ ...');
      download(url, BIN_PATH, 0, function (err) {
        if (err) {
          ensurePromise = null; // allow a later retry (e.g. once back online)
          return reject(err);
        }
        if (!IS_WIN) { try { fs.chmodSync(BIN_PATH, 0o755); } catch (e) {} }
        execFile(BIN_PATH, ['--version'], { timeout: 30000 }, function (vErr, stdout) {
          if (vErr) {
            ensurePromise = null;
            return reject(new Error('Bundled yt-dlp downloaded but does not run: ' + vErr.message));
          }
          console.log('[yt-dlp] Bundled binary ready: ' + String(stdout).trim() + ' (' + BIN_PATH + ')');
          resolve(BIN_PATH);
        });
      });
    });
  });
  return ensurePromise;
}

function version(cb) {
  execFile(getPath(), ['--version'], { timeout: 15000 }, function (err, stdout) {
    cb(err ? null : String(stdout).trim());
  });
}

module.exports = {
  BIN_DIR: BIN_DIR,
  BIN_PATH: BIN_PATH,
  getPath: getPath,
  isAvailable: isAvailable,
  ensureYtDlp: ensureYtDlp,
  version: version,
  assetForPlatform: assetForPlatform,
};
