const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveYtdlpBin, describeMissingYtdlp, hasWorkingInterpreter } = require('./ytdlpPaths');

// A pip shim whose "#!" Python is gone spawns with ENOENT just like a missing binary, so the
// lookup skips it in favour of the next yt-dlp on PATH.
test('resolveYtdlpBin skips a yt-dlp whose interpreter no longer exists', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-bin-'));
  const savedPath = process.env.PATH;
  const savedBin = process.env.YTDLP_BIN;
  t.after(() => {
    process.env.PATH = savedPath;
    if (savedBin === undefined) delete process.env.YTDLP_BIN; else process.env.YTDLP_BIN = savedBin;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const brokenDir = path.join(root, 'broken');
  const goodDir = path.join(root, 'good');
  fs.mkdirSync(brokenDir);
  fs.mkdirSync(goodDir);
  const broken = path.join(brokenDir, 'yt-dlp');
  const good = path.join(goodDir, 'yt-dlp');
  fs.writeFileSync(broken, '#!/no/such/python3.9\nprint(1)\n', { mode: 0o755 });
  fs.writeFileSync(good, '#!/bin/sh\necho ok\n', { mode: 0o755 });
  process.env.YTDLP_BIN = 'yt-dlp';

  assert.equal(hasWorkingInterpreter(broken), false);
  assert.equal(hasWorkingInterpreter(good), true);

  process.env.PATH = [brokenDir, goodDir].join(path.delimiter);
  assert.equal(resolveYtdlpBin(), good);

  process.env.PATH = brokenDir;
  assert.match(describeMissingYtdlp(), /interpreter that no longer exists/);

  process.env.PATH = path.join(root, 'empty');
  assert.equal(resolveYtdlpBin(), 'yt-dlp');
  assert.match(describeMissingYtdlp(), /yt-dlp was not found/);
});

test('resolveYtdlpBin keeps an explicit YTDLP_BIN path as given', (t) => {
  const saved = process.env.YTDLP_BIN;
  t.after(() => { if (saved === undefined) delete process.env.YTDLP_BIN; else process.env.YTDLP_BIN = saved; });
  process.env.YTDLP_BIN = path.join(os.tmpdir(), 'custom', 'yt-dlp');
  assert.equal(resolveYtdlpBin(), process.env.YTDLP_BIN);
});
