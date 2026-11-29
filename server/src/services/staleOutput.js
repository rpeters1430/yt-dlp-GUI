// yt-dlp treats any file at the output path as "already downloaded" and runs the whole
// post-processing chain on it again. A file left by an interrupted job (or one SponsorBlock
// already cut) can't survive that: it's unreadable, or its length no longer matches the
// video's, so every retry fails the same way. The only way out is a fresh download. The old
// file is moved aside rather than deleted, so a failed re-download never costs the user it.
const fs = require('fs');

const SUFFIX = '.replaced';
const STALE_OUTPUT_ERROR_RE = /Cannot cut video since the real and expected durations mismatch|Error opening input files?: Invalid data found when processing input|moov atom not found/i;

function isStaleOutputError(message) {
  return STALE_OUTPUT_ERROR_RE.test(String(message || ''));
}

function setAside(filepath) {
  if (!fs.existsSync(filepath)) return;
  // Already set aside by a re-download that a restart cut short: that copy is the one worth
  // keeping, and what's at the output path is only that re-download's unfinished output.
  if (fs.existsSync(filepath + SUFFIX)) fs.unlinkSync(filepath);
  else fs.renameSync(filepath, filepath + SUFFIX);
}

// Puts the set-aside file back after a failed re-download, over whatever that run left.
function restore(filepath) {
  if (filepath && fs.existsSync(filepath + SUFFIX)) fs.renameSync(filepath + SUFFIX, filepath);
}

// Drops the set-aside file once its replacement is saved. Also called for ordinary downloads,
// to clean up after a server restart in the middle of a re-download.
function discard(filepath) {
  if (!filepath || !fs.existsSync(filepath)) return;
  fs.rmSync(filepath + SUFFIX, { force: true });
}

module.exports = { SUFFIX, isStaleOutputError, setAside, restore, discard };
