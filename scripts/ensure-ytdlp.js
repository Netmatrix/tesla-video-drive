'use strict';

// Downloads the bundled yt-dlp binary into bin/ if no system yt-dlp is found.
// Run via: npm run setup

const ytdlp = require('../server/ytdlp');

console.log('yt-dlp path: ' + ytdlp.getPath());
console.log('yt-dlp available: ' + ytdlp.isAvailable());

ytdlp.ensureYtDlp()
  .then(function (p) {
    return new Promise(function (res) {
      ytdlp.version(function (v) { res({ path: p, version: v }); });
    });
  })
  .then(function (r) {
    console.log('yt-dlp ready: ' + r.path + (r.version ? ' (' + r.version + ')' : ''));
    process.exit(0);
  })
  .catch(function (e) {
    console.error('Failed to set up bundled yt-dlp: ' + e.message);
    console.error('Install manually instead: pip install yt-dlp  (or set YT_DLP in .env)');
    process.exit(1);
  });
