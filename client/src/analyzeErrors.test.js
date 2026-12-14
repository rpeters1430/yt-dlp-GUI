import test from 'node:test';
import assert from 'node:assert/strict';
import { explainAnalyzeError } from './analyzeErrors.js';

test('explains a dropped connection', () => {
  const e = explainAnalyzeError('Lost connection to the server', { network: true });
  assert.equal(e.summary, 'Lost the connection to the server');
  assert.match(e.hint, /Download should still work/);
});

test('reports how long a timeout took and the step it was stuck at', () => {
  const e = explainAnalyzeError('Metadata lookup timed out after 120s. Last step: Downloading player abc123');
  assert.equal(e.summary, 'yt-dlp gave up after 120s');
  assert.match(e.hint, /stuck at: Downloading player abc123/);
});

test('recognizes YouTube bot checks in multi-line yt-dlp output', () => {
  const raw = "WARNING: [youtube] something\nERROR: [youtube] hy8IL0fj6Vk: Sign in to confirm you're not a bot. Use --cookies";
  const e = explainAnalyzeError(raw);
  assert.match(e.summary, /bot/);
  assert.match(e.hint, /Settings → Cookies/);
  assert.equal(e.raw, raw);
});

test('recognizes private and removed videos', () => {
  assert.equal(explainAnalyzeError('ERROR: [youtube] x: Private video. Sign in if you have access').summary, 'This video is private');
  assert.equal(explainAnalyzeError('ERROR: [youtube] x: Video unavailable').summary, 'This video is unavailable');
});

test('falls back to the last ERROR line without its prefix', () => {
  const e = explainAnalyzeError('WARNING: first\nERROR: [generic] abc: Something odd happened');
  assert.equal(e.summary, 'Something odd happened');
  assert.equal(e.hint, '');
});

test('keeps the reason given for no formats', () => {
  const e = explainAnalyzeError('No downloadable formats found for this link: Requested format is not available');
  assert.equal(e.summary, 'No downloadable video or audio was found');
  assert.equal(e.hint, 'Requested format is not available');
});
