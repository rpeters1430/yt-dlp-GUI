// ytdlp.download() end to end against a fake yt-dlp binary (test/fixtures/fake-yt-dlp.js):
// spawning, output parsing, progress scaling, exit-code handling, stop and the idle watchdog.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Read once at module load by ytdlp.js, so set before requiring it. Each test file runs in
// its own process, so this doesn't leak into other tests.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-download-'));
process.env.YTDLP_BIN = path.join(__dirname, '..', 'fixtures', 'fake-yt-dlp.js');
process.env.CONFIG_DIR = path.join(sandbox, 'config');
process.env.DOWNLOAD_DIR = path.join(sandbox, 'downloads');
// The child is a local fake: these tests must never depend on external DNS.
test.mock.method(require('dns').promises, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
process.env.GETINFO_TIMEOUT_MS = "2500";
process.env.DOWNLOAD_IDLE_TIMEOUT_MS = '2500'; // Allow fixture startup while FFmpeg tests run concurrently.
process.env.DOWNLOAD_MAX_QUIET_MS = '1'; // skip the CPU-busy grace period
const ytdlp = require('../../src/services/ytdlp');
const db = require('../../src/db');

test.after(() => {
  db.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const URL = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';
let jobSeq = 0;

test('metadata probe streams bracketed status lines without including them in its JSON', async () => {
  const metadata = { title: 'Video {title}', formats: [{ format_id: '18' }] };
  process.env.FAKE_YTDLP = JSON.stringify({ steps: [
    { out: '[youtube] Extracting URL: https://www.youtube.com/watch?v=aaaaaaaaaaa' },
    { out: '[youtube] aaaaaaaaaaa: Reading response {details}' },
    { raw: JSON.stringify(metadata) },
  ] });
  const progress = [];
  assert.deepEqual(await ytdlp.getInfo(URL, { onProgress: (step) => progress.push(step) }), metadata);
  assert.deepEqual(progress.map((step) => step.message), [
    `Extracting URL: ${URL}`,
    'Reading response {details}',
  ]);
});

function run(scenario, options = {}) {
  process.env.FAKE_YTDLP = JSON.stringify(scenario);
  const progress = [];
  const logs = [];
  const jobId = `t${++jobSeq}`;
  const promise = ytdlp.download(URL, { jobId, ...options }, (p) => progress.push(p), (l) => logs.push(l));
  return { promise, progress, logs, jobId };
}

test('parses progress, scales the video and audio passes, and resolves with the moved file', async () => {
  const { promise, progress, logs } = run({
    steps: [
      { out: 'YTDLP_PROGRESS  10.0%|1.00MiB/s|00:30' },
      { out: 'YTDLP_PROGRESS 100.0%|1.00MiB/s|00:00' },
      { out: 'YTDLP_PROGRESS   5.0%|2.00MiB/s|00:05' },
      { out: 'YTDLP_PROGRESS 100.0%|2.00MiB/s|00:00' },
      { out: '[Merger] Merging formats into "/x/video.mp4"' },
      { out: 'FILEPATH /x/video.mp4' },
    ],
  });
  const result = await promise;

  assert.equal(result.filepath, '/x/video.mp4');
  assert.equal(result.stoppedByUser, false);
  assert.equal(result.completedWithErrors, false);
  assert.deepEqual(progress.map((p) => p.percent), [8.5, 85, 85.7, 98, 99]);
  assert.deepEqual(progress.map((p) => p.stage), [
    'Downloading video…', 'Processing video stream…', 'Downloading audio…', 'Merging streams…', 'Merging formats…',
  ]);
  assert.equal(progress[0].speed, '1.00MiB/s');
  assert.equal(progress[0].eta, '00:30');
  assert.ok(logs.includes('[destination] /x/video.mp4'));
});

test('flags a post-processing failure as stale only when the output existed beforehand', async () => {
  const file = path.join(sandbox, 'leftover.mp4');
  const steps = [
    { out: `DESTFILE ${file}` },
    { err: 'ERROR: Postprocessing: Error opening input files: Invalid data found when processing input' },
  ];
  const fresh = await run({ steps, exit: 1 }).promise.catch((e) => e);
  assert.match(fresh.message, /Invalid data found/);
  assert.equal(fresh.staleOutput, undefined);

  fs.writeFileSync(file, 'x');
  const reused = await run({ steps, exit: 1 }).promise.catch((e) => e);
  assert.equal(reused.staleOutput, file);
});

test('audio-only downloads report a single pass on the raw percentage', async () => {
  const { promise, progress } = run({
    steps: [{ out: 'YTDLP_PROGRESS  40.0%|1MiB/s|00:03' }, { out: '[ExtractAudio] Destination: a.mp3' }, { out: 'FILEPATH /x/a.mp3' }],
  }, { audioOnly: true });
  await promise;
  assert.deepEqual(progress.map((p) => [p.percent, p.stage]), [[40, 'Downloading audio…'], [99, 'Extracting audio…']]);
});

test('handles carriage-return updates, thread prefixes and native [download] lines', async () => {
  const { promise, progress } = run({
    steps: [
      { raw: 'YTDLP_PROGRESS  20.0%|1MiB/s|00:04\rYTDLP_PROGRESS  30.0%|1MiB/s|00:03\r\n' },
      { out: '1: YTDLP_PROGRESS  40.0%|1MiB/s|00:02' },
      { out: '[download]  50.0% of ~ 10.00MiB at 2.00MiB/s ETA 00:02' },
      { out: 'FILEPATH /x/v.mp4' },
    ],
  }, { audioOnly: true });
  await promise;
  assert.deepEqual(progress.map((p) => p.percent), [20, 30, 40, 50]);
  assert.equal(progress[3].speed, '2.00MiB/s');
});

test('standard stage boundaries identify processing without inventing an ETA', async () => {
  const { promise, progress } = run({ steps: [
    { out: 'YTDLP_STAGE Metadata|started' },
    { out: 'YTDLP_STAGE Metadata|finished' },
    { out: 'FILEPATH /x/v.mp4' },
  ] });
  await promise;
  assert.equal(progress.length, 1);
  assert.equal(progress[0].stage, 'Post-processing: Metadata…');
  assert.equal(progress[0].eta, null);
});

test('a non-zero exit rejects with the de-duplicated error output', async () => {
  const { promise, logs } = run({
    steps: [
      { err: 'ERROR: [youtube] aaaaaaaaaaa: Video unavailable' },
      { err: 'ERROR: [youtube] aaaaaaaaaaa: Video unavailable' },
    ],
    exit: 1,
  });
  await assert.rejects(promise, { message: 'ERROR: [youtube] aaaaaaaaaaa: Video unavailable (×2)' });
  assert.ok(logs.some((l) => l.startsWith('[failed] Exit code 1')));
});

test('a non-zero exit with no output still rejects with the exit code', async () => {
  await assert.rejects(run({ exit: 3 }).promise, { message: 'yt-dlp exited with code 3' });
});

test('a non-zero exit after the file was moved into place keeps the file', async () => {
  const file = path.join(sandbox, 'saved.mp4');
  fs.writeFileSync(file, 'x');
  const { promise } = run({
    steps: [{ err: 'ERROR: fragment 12 not found' }, { out: `FILEPATH ${file}` }],
    exit: 1,
  });
  const result = await promise;
  assert.equal(result.completedWithErrors, true);
  assert.equal(result.filepath, file);
});

test('a killed download fails instead of passing for a stopped recording', { skip: process.platform === 'win32' }, async () => {
  const scenario = { steps: [{ out: 'YTDLP_PROGRESS  10.0%|1MiB/s|00:30' }], heartbeat: true };
  let pid;
  const { promise, progress } = run(scenario, { onSpawn: (p) => { pid = p; } });
  while (progress.length === 0) await new Promise((r) => setTimeout(r, 10));
  process.kill(pid, 'SIGKILL');
  await assert.rejects(promise, /yt-dlp was killed \(SIGKILL\)/);
});

test('reports the extras that were left out', async () => {
  const { promise } = run({ steps: [{ out: 'YTDLP_NAS {"event":"skipped","stage":"EmbedThumbnail"}' }, { out: 'FILEPATH /x/é.mp4' }] });
  const result = await promise;
  assert.deepEqual(result.skippedSteps, ['thumbnail']);
  assert.equal(result.filepath, '/x/é.mp4');
});

test('stopDownload sends SIGINT and the job resolves as stopped by the user', async () => {
  const { promise, progress, jobId } = run({
    steps: [{ out: 'YTDLP_PROGRESS  10.0%|1MiB/s|00:30' }],
    heartbeat: true,
    onSigint: { out: 'FILEPATH /x/live.mp4', exit: 1 },
  }, { isLive: true });
  // Wait for the process to start printing before stopping it.
  while (progress.length === 0) await new Promise((r) => setTimeout(r, 10));

  assert.equal(ytdlp.stopDownload(jobId), true);
  const result = await promise;
  assert.equal(result.stoppedByUser, true);
  assert.equal(result.filepath, '/x/live.mp4');
  assert.ok(progress.some((p) => p.stage === 'Finalizing recording…'));
  assert.equal(ytdlp.stopDownload(jobId), false, 'nothing left to stop');
});

test('the idle watchdog kills a download that prints nothing', async () => {
  const { promise, logs } = run({ steps: [{ out: '[youtube] Extracting URL' }], hang: true });
  await assert.rejects(promise, /Download stalled: no output/);
  assert.ok(logs.some((l) => /terminating as hung/.test(l)));
});

test('a private/local URL is refused before anything is spawned', async () => {
  process.env.FAKE_YTDLP = '{}';
  await assert.rejects(ytdlp.download('http://127.0.0.1/x', { jobId: 'local' }), /./);
});

test('a job removed during the pre-spawn DNS check never starts yt-dlp', async (t) => {
  const controller = new AbortController();
  const dns = require('dns').promises;
  // Removal lands while the lookup is in flight, before any process is registered.
  t.mock.method(dns, 'lookup', async () => {
    controller.abort();
    return [{ address: '93.184.216.34', family: 4 }];
  });
  process.env.FAKE_YTDLP = JSON.stringify({ steps: [{ out: 'FILEPATH /x/video.mp4' }] });
  // The fake binary would succeed with this file had it been started.
  await assert.rejects(ytdlp.download(URL, { jobId: 'removed-early', signal: controller.signal }), /aborted/);
  assert.equal(ytdlp.stopDownload('removed-early'), false, 'nothing was registered');
});

test('a missing binary rejects instead of hanging', async () => {
  // Spawn errors arrive asynchronously; point at a path that doesn't exist via a fresh load.
  const { spawnSync } = require('child_process');
  const script = `
    process.env.ALLOW_LOCAL_URLS = '1';
    process.env.YTDLP_BIN = ${JSON.stringify(path.join(sandbox, 'no-such-yt-dlp'))};
    process.env.CONFIG_DIR = ${JSON.stringify(path.join(sandbox, 'config2'))};
    const ytdlp = require(${JSON.stringify(require.resolve('../../src/services/ytdlp'))});
    ytdlp.download(${JSON.stringify(URL)}, { jobId: 'missing' }).then(
      () => { console.log('RESOLVED'); process.exit(0); },
      (e) => { console.log('REJECTED ' + e.code); process.exit(0); });
  `;
  const out = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10000 });
  assert.match(out.stdout, /REJECTED ENOENT/);
});

test('named processing boundaries clear download ETA and log real stage duration', async () => {
  const { promise, progress, logs } = run({ steps: [
    { out: 'YTDLP_NAS {"event":"waiting","stage":"Metadata"}' },
    { out: 'YTDLP_NAS {"event":"started","stage":"Metadata"}' },
    { out: 'YTDLP_NAS {"event":"finished","stage":"Metadata","seconds":12.3}' },
    { out: 'YTDLP_NAS {"event":"combined","stage":"Metadata"}' },
    { out: 'FILEPATH /x/video.mp4' },
  ] });
  await promise;
  assert.equal(progress[0].stage, 'Waiting for processing slot — embedding metadata…');
  assert.equal(progress[1].stage, 'Embedding metadata…');
  assert.ok(progress.every(p => p.eta === null && p.speed === null));
  assert.ok(logs.some(line => line.includes('finished in 12.3s')));
  assert.ok(logs.some(line => line.includes('skipped a separate full-file rewrite')));
});

test('waiting for a shared processing permit does not trigger the idle watchdog', async () => {
  const { promise } = run({ steps: [
    { out: 'YTDLP_NAS {"event":"waiting","stage":"Merger"}' },
    { sleep: 3500 },
    { out: 'YTDLP_NAS {"event":"started","stage":"Merger"}' },
    { out: 'FILEPATH /x/video.mp4' },
  ] });
  assert.equal((await promise).filepath, '/x/video.mp4');
});

test('a gracefully stopped recording can keep waiting for its processing permit', async t => {
  const { promise, progress, jobId } = run({
    steps: [{ out: 'YTDLP_NAS {"event":"waiting","stage":"Merger"}' }], hang: true,
    onSigint: { hold: true },
  }, { isLive: true });
  while (progress.length === 0) await new Promise(resolve => setTimeout(resolve, 10));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const kill = t.mock.method(process, 'kill');
  try {
    ytdlp.stopDownload(jobId);
    t.mock.timers.tick(31 * 60 * 1000);
    t.mock.timers.tick(60 * 1000);
    assert.ok(!kill.mock.calls.some(call => call.arguments[1] === 'SIGTERM'), 'queued merge must survive graceful-stop escalation');
  } finally {
    ytdlp.stopDownload(jobId, { abort: true });
    t.mock.timers.reset();
    await assert.rejects(promise, /aborted/);
  }
});

test('disk-full failures in a work directory preserve existing home files', async t => {
  const previous = process.env.YTDLP_WORK_DIR;
  const work = path.join(sandbox, 'ssd');
  process.env.YTDLP_WORK_DIR = work;
  t.after(() => {
    if (previous === undefined) delete process.env.YTDLP_WORK_DIR;
    else process.env.YTDLP_WORK_DIR = previous;
  });
  const home = path.join(sandbox, 'existing.mp4');
  fs.writeFileSync(home, 'existing completed video');
  const { promise, jobId } = run({ steps: [{ out: `DESTFILE ${home}` }, { err: 'ERROR: No space left on device' }], exit: 1 });
  const directory = path.join(work, jobId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'stream.mp4.part'), 'partial');
  await assert.rejects(promise, /Out of disk space/);
  assert.ok(fs.existsSync(home), 'existing home video must survive scratch failure');
  assert.equal(fs.readFileSync(home, 'utf8'), 'existing completed video');
  assert.equal(fs.existsSync(directory), false, 'only the per-job temporary files are cleared');
});

test('stop escalation treats disk I/O as work even when the process uses little CPU', async t => {
  let pid;
  const { promise, progress, jobId } = run({
    steps: [{ out: 'YTDLP_NAS {"event":"started","stage":"Merger"}' }], hang: true,
    onSigint: { hold: true },
  }, { isLive: true, onSpawn: value => { pid = value; } });
  while (progress.length === 0) await new Promise(resolve => setTimeout(resolve, 10));
  const read = fs.readFileSync;
  let bytes = 0;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (String(file) === `/proc/${pid}/io`) return `rchar: ${bytes}\nwchar: ${bytes}\n`;
    const result = read.call(this, file, ...args);
    if (String(file) !== `/proc/${pid}/stat`) return result;
    const end = result.lastIndexOf(')');
    const fields = result.slice(end + 2).split(' ');
    for (const index of [11, 12, 13, 14]) fields[index] = '0';
    return result.slice(0, end + 2) + fields.join(' ');
  });
  const kill = t.mock.method(process, 'kill');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    ytdlp.stopDownload(jobId);
    t.mock.timers.tick(31 * 60 * 1000);
    bytes = 8192;
    t.mock.timers.tick(60 * 1000);
    assert.ok(!kill.mock.calls.some(call => call.arguments[1] === 'SIGTERM'), 'active file I/O must prevent idle termination');
  } finally {
    ytdlp.stopDownload(jobId, { abort: true });
    t.mock.timers.reset();
    await assert.rejects(promise, /aborted/);
  }
});

test('failed final transfer retains work files for retry and never deletes existing home output', async t => {
  const previous = process.env.YTDLP_WORK_DIR;
  const work = path.join(sandbox, 'transfer-work');
  process.env.YTDLP_WORK_DIR = work;
  t.after(() => {
    if (previous === undefined) delete process.env.YTDLP_WORK_DIR;
    else process.env.YTDLP_WORK_DIR = previous;
  });
  const home = path.join(sandbox, 'transfer-existing.mp4');
  fs.writeFileSync(home, 'previous video');
  const { promise, jobId } = run({ steps: [
    { out: `DESTFILE ${home}` },
    { out: 'YTDLP_NAS {"event":"started","stage":"MoveFiles"}' },
    { err: 'ERROR: No space left on device' },
  ], exit: 1 });
  const source = path.join(work, jobId, 'completed.mp4');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'completed video to retry');
  await assert.rejects(promise, /completed work files retained for retry/);
  assert.equal(fs.readFileSync(home, 'utf8'), 'previous video');
  assert.equal(fs.readFileSync(source, 'utf8'), 'completed video to retry');
});

test('aborting staged work cleans only the job workspace', async t => {
  const previous = process.env.YTDLP_WORK_DIR;
  const work = path.join(sandbox, 'aborted-work');
  process.env.YTDLP_WORK_DIR = work;
  t.after(() => {
    if (previous === undefined) delete process.env.YTDLP_WORK_DIR;
    else process.env.YTDLP_WORK_DIR = previous;
  });
  const home = path.join(sandbox, 'abort-existing.mp4');
  fs.writeFileSync(home, 'previous video');
  const { promise, progress, jobId } = run({ steps: [{ out: `DESTFILE ${home}` }], heartbeat: true });
  const directory = path.join(work, jobId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'partial.part'), 'partial');
  while (progress.length === 0) await new Promise(resolve => setTimeout(resolve, 10));
  ytdlp.stopDownload(jobId, { abort: true });
  await assert.rejects(promise, /aborted/);
  assert.equal(fs.readFileSync(home, 'utf8'), 'previous video');
  assert.equal(fs.existsSync(directory), false);
});

test('interactive YouTube timeout reports the last step without launching another extraction', async () => {
  process.env.FAKE_YTDLP = JSON.stringify({
    steps: [{ out: '[youtube] 40aI4dqmIfs: Downloading m3u8 information' }],
    hang: true,
  });
  const progress = [];
  await assert.rejects(ytdlp.getInfo('https://www.youtube.com/live/40aI4dqmIfs', {
    interactive: true, flatPlaylist: true, onProgress: (stage) => progress.push(stage.message),
  }), { code: 'INFO_TIMEOUT', message: /Last step: Downloading m3u8 information/ });
  assert.deepEqual(progress, ['Downloading m3u8 information']);
});

test('interactive analysis preserves upcoming broadcasts across split JSON chunks', async () => {
  process.env.FAKE_YTDLP = JSON.stringify({ steps: [
    { out: '[youtube] aaaaaaaaaaa: Downloading webpage' },
    { raw: '{"live_status":' }, { sleep: 50 }, { raw: '"is_upcoming","formats":[]}' },
  ] });
  const info = await ytdlp.getInfo(URL, { interactive: true });
  assert.equal(info.live_status, 'is_upcoming');
  assert.deepEqual(info.formats, []);
});

test('equivalent YouTube links share one running probe, progress and recent formats', async () => {
  ytdlp.clearRecentCaches();
  const metadata = { id: 'aaaaaaaaaaa', formats: [{ format_id: '18' }] };
  process.env.FAKE_YTDLP = JSON.stringify({ steps: [
    { sleep: 100 }, { out: '[youtube] aaaaaaaaaaa: Downloading webpage' }, { raw: JSON.stringify(metadata) },
  ] });
  const progress = [[], []];
  const options = { interactive: true, reuseRecent: true, flatPlaylist: true };
  const [first, second] = await Promise.all([URL, 'https://youtu.be/aaaaaaaaaaa?si=share'].map((url, i) =>
    ytdlp.getInfo(url, { ...options, onProgress: (stage) => progress[i].push(stage.message) })));
  assert.equal(first, second);
  for (const events of progress) assert.ok(events.includes('Downloading webpage'));

  process.env.FAKE_YTDLP = JSON.stringify({ exit: 1 });
  assert.equal(await ytdlp.getInfo('https://m.youtube.com/watch?v=aaaaaaaaaaa&feature=shared', { reuseRecent: true }), first);
  for (const suffix of ['&list=PLabc', '&t=60', '#t=3', '&v=bbbbbbbbbbb']) {
    await assert.rejects(ytdlp.getInfo(URL + suffix, options));
  }
});

test('failed probes and live formats are never retained for the next analysis', async () => {
  ytdlp.clearRecentCaches();
  const options = { interactive: true, reuseRecent: true };
  process.env.FAKE_YTDLP = JSON.stringify({ exit: 1 });
  await assert.rejects(ytdlp.getInfo(URL, options));
  for (const title of ['first', 'second']) {
    const live = { title, is_live: true, formats: [{ format_id: 'live' }] };
    process.env.FAKE_YTDLP = JSON.stringify({ steps: [{ raw: JSON.stringify(live) }] });
    assert.deepEqual(await ytdlp.getInfo(URL, options), live);
  }
});
