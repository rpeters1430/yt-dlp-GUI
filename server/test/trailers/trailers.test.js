const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openFreshDb } = require('../helpers/queueHarness');
const { signedInApp, SRC } = require('../helpers/appHarness');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loadTrailers(t) {
  const { db } = openFreshDb(t);
  const trailers = require(path.join(SRC, 'services', 'trailers'));
  return { db, trailers };
}

// A fake Radarr/Sonarr answering /api/v3/<resource> from `library`.
function fakeArr(trailers, library, { status = 200 } = {}) {
  const requests = [];
  trailers.deps.fetch = async (url, opts) => {
    requests.push({ url, apiKey: opts.headers['X-Api-Key'] });
    const resource = url.split('/api/v3/')[1];
    const body = resource === 'system/status' ? { appName: 'Radarr', version: '5.0' } : library[resource];
    return { ok: status === 200, status, json: async () => body };
  };
  return requests;
}

test('path mappings: longest prefix wins, Windows paths and unmapped paths pass through', (t) => {
  const { trailers } = loadTrailers(t);
  const mappings = trailers.parsePathMappings('/movies => /media/movies\n# comment\n/movies/kids -> /kids\nD:\\Films = /films\n');
  assert.equal(mappings.length, 3);
  assert.equal(trailers.mapPath('/movies/Heat (1995)', mappings), '/media/movies/Heat (1995)');
  assert.equal(trailers.mapPath('/movies/kids/Up (2009)', mappings), '/kids/Up (2009)');
  assert.equal(trailers.mapPath('D:\\Films\\Alien (1979)', mappings), '/films/Alien (1979)');
  assert.equal(trailers.mapPath('/moviesextra/X', mappings), '/moviesextra/X');
  assert.equal(trailers.mapPath(null, mappings), null);
  assert.match(trailers.pathMappingsError('just one path'), /needs the form/);
  assert.match(trailers.pathMappingsError('/movies => relative/dir'), /absolute/);
  assert.equal(trailers.pathMappingsError('/movies => /media/movies'), null);
});

test('finds trailers saved inline or in a Trailers folder', (t) => {
  const { trailers } = loadTrailers(t);
  const dir = tempDir(t);
  assert.equal(trailers.findExistingTrailer(dir), null);
  fs.writeFileSync(path.join(dir, 'Heat (1995).mkv'), '');
  assert.equal(trailers.findExistingTrailer(dir), null);
  fs.mkdirSync(path.join(dir, 'trailers'));
  assert.equal(trailers.findExistingTrailer(dir), null, 'an empty Trailers folder is no trailer');
  fs.writeFileSync(path.join(dir, 'trailers', 'teaser.mp4'), '');
  assert.equal(trailers.findExistingTrailer(dir), path.join('trailers', 'teaser.mp4'));
  fs.writeFileSync(path.join(dir, 'Heat (1995)-trailer.mp4'), '');
  assert.equal(trailers.findExistingTrailer(dir), 'Heat (1995)-trailer.mp4');
  assert.equal(trailers.findExistingTrailer(path.join(dir, 'nope')), null);
});

test('pickTrailer prefers the official trailer and skips reactions and long videos', (t) => {
  const { trailers } = loadTrailers(t);
  const pick = trailers.pickTrailer([
    { url: 'u1', title: 'Dune Part Two Trailer REACTION', duration: 120 },
    { url: 'u2', title: 'Dune: Part Two | Full Movie Breakdown', duration: 1800 },
    { url: 'u3', title: 'Dune: Part Two - Trailer 3', duration: 150 },
    { url: 'u4', title: 'Dune: Part Two | Official Trailer 3 (2024)', duration: 160 },
  ], { title: 'Dune: Part Two', year: 2024 });
  assert.equal(pick.url, 'u4');
  assert.equal(trailers.pickTrailer([{ url: 'u', title: 'Some vlog', duration: 100 }], { title: 'X' }), null);
  assert.equal(trailers.pickTrailer([{ url: 'u', title: 'X trailer reaction', duration: 100 }], { title: 'X' }), null);
  assert.equal(
    trailers.pickTrailer([{ url: 'u', title: 'Dune Official Trailer Reaction', duration: 100 }], { title: 'Dune' }),
    null,
    'a reaction is never picked, even as the only well-matching result',
  );
});

test('trailer file names follow the movie file (Radarr) or go in Trailers/ (Sonarr)', (t) => {
  const { trailers } = loadTrailers(t);
  assert.equal(
    trailers.trailerOutputTemplate('radarr', { localPath: '/m/Heat (1995)', movieFile: 'Heat (1995) Bluray-1080p.mkv' }),
    '/m/Heat (1995)/Heat (1995) Bluray-1080p-trailer.%(ext)s',
  );
  assert.equal(
    trailers.trailerOutputTemplate('radarr', { localPath: '/m/100% Wolf (2020)', movieFile: null }),
    '/m/100%% Wolf (2020)/100%% Wolf (2020)-trailer.%(ext)s',
  );
  assert.equal(
    trailers.trailerOutputTemplate('sonarr', { localPath: '/tv/Severance' }),
    '/tv/Severance/Trailers/Severance-trailer.%(ext)s',
  );
});

test('grab queues Radarr trailers by their YouTube ID and skips what it cannot or need not do', async (t) => {
  const { db, trailers } = loadTrailers(t);
  const media = tempDir(t);
  fs.mkdirSync(path.join(media, 'Heat (1995)'));
  fs.writeFileSync(path.join(media, 'Heat (1995)', 'Heat (1995).mkv'), '');
  fs.mkdirSync(path.join(media, 'Alien (1979)'));
  fs.writeFileSync(path.join(media, 'Alien (1979)', 'Alien (1979)-trailer.mp4'), '');
  trailers.updateConfig({ radarr: { url: 'http://radarr:7878/', apiKey: 'k1' }, pathMappings: `/movies => ${media}`, quality: '720' });

  const requests = fakeArr(trailers, {
    movie: [
      { id: 1, title: 'Heat', year: 1995, path: '/movies/Heat (1995)', hasFile: true, youTubeTrailerId: 'abcdefghijk', movieFile: { relativePath: 'Heat (1995).mkv' } },
      { id: 2, title: 'Alien', year: 1979, path: '/movies/Alien (1979)', hasFile: true, youTubeTrailerId: 'zzzzzzzzzzz' },
      { id: 3, title: 'Unreleased', year: 2030, path: '/movies/Unreleased (2030)', hasFile: false },
    ],
  });
  const queued = [];
  trailers.deps.enqueue = (url, options) => {
    queued.push({ url, options });
    const id = `job-${queued.length}`;
    db.prepare("INSERT INTO downloads (id, url, status) VALUES (?, ?, 'queued')").run(id, url);
    return id;
  };
  trailers.deps.search = async () => { throw new Error('should not search when Radarr knows the trailer'); };

  const result = await trailers.grab('radarr', [1, 2, 3, 99]);
  assert.equal(requests[0].url, 'http://radarr:7878/api/v3/movie');
  assert.equal(requests[0].apiKey, 'k1');
  assert.equal(result.queued, 1);
  assert.equal(queued[0].url, 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(queued[0].options.quality, '720');
  assert.equal(queued[0].options.optionsJson.isTrailer, true);
  assert.equal(queued[0].options.optionsJson.outputTemplate, path.join(media, 'Heat (1995)', 'Heat (1995)-trailer.%(ext)s'));
  const byId = Object.fromEntries(result.results.map((r) => [r.id, r]));
  assert.match(byId[2].reason, /Already has Alien \(1979\)-trailer\.mp4/);
  assert.match(byId[3].reason, /Folder not found/);
  assert.match(byId[99].reason, /Not found in Radarr/);

  const { items, summary } = await trailers.listItems('radarr');
  const status = Object.fromEntries(items.map((i) => [i.id, i.status]));
  assert.deepEqual(status, { 1: 'queued', 2: 'has_trailer', 3: 'no_folder' });
  assert.equal(summary.total, 3);

  // A second grab doesn't queue the same trailer twice while it downloads.
  const again = await trailers.grab('radarr', [1]);
  assert.equal(again.queued, 0);
  assert.equal(again.results[0].reason, 'Already downloading');

  // Once it fails, the item shows the download's error and can be grabbed again.
  db.prepare("UPDATE downloads SET status = 'failed', error = 'HTTP Error 403' WHERE id = 'job-1'").run();
  const afterFail = (await trailers.listItems('radarr')).items.find((i) => i.id === 1);
  assert.equal(afterFail.status, 'failed');
  assert.equal(afterFail.error, 'HTTP Error 403');
});

test('Sonarr series are searched on YouTube, and grabMissing only takes series with files', async (t) => {
  const { db, trailers } = loadTrailers(t);
  const media = tempDir(t);
  for (const name of ['Severance', 'Andor', 'Upcoming']) fs.mkdirSync(path.join(media, name));
  trailers.updateConfig({ sonarr: { url: 'http://sonarr:8989', apiKey: 'k2' } });
  fakeArr(trailers, {
    series: [
      { id: 10, title: 'Severance', year: 2022, path: path.join(media, 'Severance'), statistics: { episodeFileCount: 9 } },
      { id: 11, title: 'Andor', year: 2022, path: path.join(media, 'Andor'), statistics: { episodeFileCount: 0 } },
      { id: 12, title: 'Upcoming', year: 2027, path: path.join(media, 'Upcoming'), statistics: { episodeFileCount: 2 } },
    ],
  });
  const searches = [];
  trailers.deps.search = async (query) => {
    searches.push(query);
    return query.startsWith('Severance')
      ? [{ url: 'https://www.youtube.com/watch?v=sev', title: 'Severance — Official Trailer | Apple TV+', duration: 140 }]
      : [{ url: 'https://www.youtube.com/watch?v=x', title: 'Unrelated vlog', duration: 600 }];
  };
  const queued = [];
  trailers.deps.enqueue = (url, options) => { queued.push({ url, options }); return `job-${queued.length}`; };

  const result = await trailers.grabMissing('sonarr', { limit: 10 });
  assert.deepEqual(searches, ['Severance 2022 official series trailer', 'Upcoming 2027 official series trailer']);
  assert.equal(result.queued, 1);
  assert.equal(queued[0].url, 'https://www.youtube.com/watch?v=sev');
  assert.equal(queued[0].options.optionsJson.outputTemplate, path.join(media, 'Severance', 'Trailers', 'Severance-trailer.%(ext)s'));
  const upcoming = result.results.find((r) => r.id === 12);
  assert.equal(upcoming.result, 'failed');
  assert.match(upcoming.reason, /No trailer found/);
  const row = db.prepare("SELECT last_error FROM arr_trailers WHERE source = 'sonarr' AND arr_id = 12").get();
  assert.match(row.last_error, /No trailer found/);

  // A link given by hand for that series is used as-is.
  const manual = await trailers.grab('sonarr', [12], { videoUrl: 'https://www.youtube.com/watch?v=hand' });
  assert.equal(manual.queued, 1);
  assert.equal(queued[1].url, 'https://www.youtube.com/watch?v=hand');
});

test('trailer routes validate input, hide API keys and report connection errors', async (t) => {
  const { call } = await signedInApp(t);
  const trailers = require(path.join(SRC, 'services', 'trailers'));

  let res = await call('PUT', '/api/trailers/settings', { radarr: { url: 'ftp://x', apiKey: 'k' } });
  assert.equal(res.status, 400);
  res = await call('PUT', '/api/trailers/settings', { pathMappings: 'no arrow here' });
  assert.equal(res.status, 400);
  res = await call('PUT', '/api/trailers/settings', { radarr: { url: 'http://radarr:7878', apiKey: 'secret-key' }, quality: '1080', autoEnabled: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.radarr, { url: 'http://radarr:7878', apiKeyConfigured: true });
  assert.equal(JSON.stringify(res.body).includes('secret-key'), false);
  assert.equal(res.body.autoEnabled, true);

  assert.equal((await call('GET', '/api/trailers/items')).status, 400);
  assert.equal((await call('POST', '/api/trailers/grab', { source: 'radarr', ids: 'x' })).status, 400);

  trailers.deps.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
  res = await call('GET', '/api/trailers/items?source=radarr');
  assert.equal(res.status, 502);
  assert.match(res.body.error, /rejected the API key/);
  res = await call('POST', '/api/trailers/test', { source: 'sonarr' });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Set the Sonarr URL and API key/);
});

test('re-grabs and overlapping grabs never queue the same trailer twice', async (t) => {
  const { db, trailers } = loadTrailers(t);
  const media = tempDir(t);
  fs.mkdirSync(path.join(media, 'Heat (1995)'));
  fs.writeFileSync(path.join(media, 'Heat (1995)', 'Heat (1995)-trailer.mp4'), '');
  fs.mkdirSync(path.join(media, 'Up (2009)'));
  trailers.updateConfig({ radarr: { url: 'http://radarr:7878', apiKey: 'k' } });
  fakeArr(trailers, {
    movie: [
      { id: 1, title: 'Heat', year: 1995, path: path.join(media, 'Heat (1995)'), hasFile: true, youTubeTrailerId: 'abcdefghijk' },
      { id: 2, title: 'Up', year: 2009, path: path.join(media, 'Up (2009)'), hasFile: true },
    ],
  });
  const queued = [];
  trailers.deps.enqueue = (url, options) => {
    queued.push({ url, options });
    const id = `job-${queued.length}`;
    db.prepare("INSERT INTO downloads (id, url, status) VALUES (?, ?, 'queued')").run(id, url);
    return id;
  };

  // A forced re-grab is queued once; while it waits, the existing file doesn't hide it.
  assert.equal((await trailers.grab('radarr', [1], { force: true })).queued, 1);
  assert.equal(queued[0].options.optionsJson.forceOverwrites, true);
  const second = await trailers.grab('radarr', [1], { force: true });
  assert.equal(second.queued, 0);
  assert.equal(second.results[0].reason, 'Already downloading');
  assert.equal((await trailers.listItems('radarr')).items.find((i) => i.id === 1).status, 'queued');

  // Two grabs overlapping during the YouTube search: only the first queues.
  let release;
  trailers.deps.search = () => new Promise((resolve) => { release = () => resolve([{ url: 'https://www.youtube.com/watch?v=up', title: 'Up Official Trailer', duration: 120 }]); });
  const first = trailers.grab('radarr', [2]);
  await new Promise((r) => setImmediate(r));
  const overlapping = await trailers.grab('radarr', [2]);
  release();
  assert.equal((await first).queued, 1);
  assert.equal(overlapping.queued, 0);
  assert.equal(overlapping.results[0].reason, 'Already being grabbed');
  assert.equal(queued.filter((q) => q.url.endsWith('=up')).length, 1);
});

test('createFolders makes a missing title folder inside an existing library root only', async (t) => {
  const { trailers } = loadTrailers(t);
  const media = tempDir(t);
  trailers.updateConfig({ sonarr: { url: 'http://sonarr:8989', apiKey: 'k2' }, pathMappings: `/tv => ${media}\n/gone => ${path.join(media, 'no-such-root')}` });
  fakeArr(trailers, {
    series: [
      { id: 21, title: 'New Show', path: '/tv/New Show', statistics: { episodeFileCount: 0 } },
      { id: 22, title: 'Lost Root', path: '/gone/Lost Root', statistics: { episodeFileCount: 0 } },
    ],
  });

  const before = (await trailers.listItems('sonarr')).items;
  const newShow = before.find((i) => i.id === 21);
  const lostRoot = before.find((i) => i.id === 22);
  assert.equal(newShow.status, 'no_folder');
  assert.equal(newShow.canCreateFolder, true);
  assert.equal(lostRoot.canCreateFolder, false);
  assert.match(lostRoot.folderNote, /Library folder .* not found here/);

  const result = await trailers.createFolders('sonarr', [21, 22, 99]);
  assert.equal(result.created, 1);
  assert.ok(fs.statSync(path.join(media, 'New Show')).isDirectory());
  assert.equal(fs.existsSync(path.join(media, 'no-such-root')), false, 'a missing library root is never created');
  const byId = Object.fromEntries(result.results.map((r) => [r.id, r]));
  assert.equal(byId[22].result, 'skipped');
  assert.match(byId[99].reason, /Not found in Sonarr/);

  const after = (await trailers.listItems('sonarr')).items.find((i) => i.id === 21);
  assert.equal(after.status, 'missing');
  assert.equal(after.canCreateFolder, false);
  assert.match((await trailers.createFolders('sonarr', [21])).results[0].reason, /already exists/);
});

test('POST /api/trailers/create-folders validates its input', async (t) => {
  const { call } = await signedInApp(t);
  assert.equal((await call('POST', '/api/trailers/create-folders', { source: 'lidarr', ids: [1] })).status, 400);
  assert.equal((await call('POST', '/api/trailers/create-folders', { source: 'sonarr', ids: 'x' })).status, 400);
});
