const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openFreshDb } = require('../helpers/queueHarness');
const { signedInApp, SRC } = require('../helpers/appHarness');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcasts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function addPodcastWatch(db, fields = {}) {
  const row = { url: 'https://www.youtube.com/@show', name: 'The Show', channel_name: 'Show Channel', thumbnail: 'https://yt3.example/avatar.jpg', is_podcast: 1, ...fields };
  const cols = Object.keys(row);
  const id = db.prepare(`INSERT INTO watches (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid;
  return Number(id);
}

function addEpisode(db, { id, watchId, filepath, title, publishedAt = null, duration = null, status = 'completed' }) {
  let itemId = null;
  if (publishedAt || duration) {
    itemId = Number(db.prepare(`
      INSERT INTO watch_items (watch_id, video_id, title, duration, published_at, discovery_type)
      VALUES (?, ?, ?, ?, ?, 'new')
    `).run(watchId, id, title, duration, publishedAt).lastInsertRowid);
  }
  db.prepare(`
    INSERT INTO downloads (id, url, title, status, filepath, watch_id, watch_item_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, `https://www.youtube.com/watch?v=${id}`, title, status, filepath, watchId, itemId);
}

test('podcast Watches download tagged audio into a folder per show', (t) => {
  openFreshDb(t);
  const { buildDownloadOptions, podcastName } = require(path.join(SRC, 'services', 'watch', 'service'));
  const opts = buildDownloadOptions({ id: 4, is_podcast: 1, name: 'Tech: Weekly 100%', podcast_folder: '/data/pods', container: 'mp4', sponsorblock: 1 });
  assert.equal(opts.audioOnly, true);
  assert.equal(opts.container, 'mp3', 'a video container falls back to mp3');
  assert.equal(opts.optionsJson.isPodcast, true);
  assert.deepEqual(opts.optionsJson.sponsorblockRemove, ['sponsor']);
  assert.equal(opts.optionsJson.outputTemplate, '/data/pods/Tech Weekly 100%%/%(upload_date>%Y-%m-%d - |)s%(title).150B [%(id)s].%(ext)s');
  assert.deepEqual(opts.optionsJson.metadataFields, { album: 'Tech Weekly 100%', album_artist: 'Tech Weekly 100%', artist: 'Tech Weekly 100%', genre: 'Podcast' });
  assert.equal(buildDownloadOptions({ id: 5, is_podcast: 1, channel_name: 'C', container: 'm4a' }).container, 'm4a');
  assert.equal(podcastName({ id: 9, name: ' ../.. ' }), 'Podcast 9');
  // A music Watch keeps its own layout even if the podcast flag is somehow set.
  assert.equal(buildDownloadOptions({ id: 6, is_music: 1, is_podcast: 1 }).optionsJson.isMusicDownload, true);
});

test('fixed metadata fields become escaped --parse-metadata arguments', (t) => {
  openFreshDb(t);
  const ytdlp = require(path.join(SRC, 'services', 'ytdlp'));
  const args = ytdlp.buildDownloadArgs('https://www.youtube.com/watch?v=abcdefghijk', {
    audioOnly: true, container: 'mp3', embedMetadata: true, outputTemplate: '/x/%(title)s.%(ext)s',
    metadataFields: { album: 'News: Today', genre: 'Podcast', title: 'ignored', artist: '' },
  });
  const pairs = [];
  args.forEach((a, i) => { if (a === '--parse-metadata') pairs.push(args[i + 1]); });
  assert.deepEqual(pairs, ['%(__fixed|)sNews\\: Today:%(album)s', '%(__fixed|)sPodcast:%(genre)s']);
});

test('the feed lists episodes on disk, newest first, with enclosures and durations', (t) => {
  const { db } = openFreshDb(t);
  const podcasts = require(path.join(SRC, 'services', 'podcasts'));
  const dir = tempDir(t);
  const watchId = addPodcastWatch(db);
  const older = path.join(dir, '2026-01-02 - Episode <1> & more [a].mp3');
  const newer = path.join(dir, '2026-03-04 - Episode 2 [b].m4a');
  fs.writeFileSync(older, 'x'.repeat(10));
  fs.writeFileSync(newer, 'y'.repeat(20));
  addEpisode(db, { id: 'a', watchId, filepath: older, title: 'Episode <1> & more\u0007' });
  addEpisode(db, { id: 'b', watchId, filepath: newer, title: 'Episode 2', publishedAt: '2026-03-04T15:00:00.000Z', duration: 3725 });
  addEpisode(db, { id: 'c', watchId, filepath: path.join(dir, 'gone.mp3'), title: 'Deleted' });
  addEpisode(db, { id: 'd', watchId, filepath: older, title: 'Failed', status: 'failed' });

  const episodes = podcasts.listEpisodes(watchId);
  assert.deepEqual(episodes.map((e) => e.id), ['b', 'a']);
  // The limit keeps the newest episodes that are on disk, by the dates the feed shows.
  assert.deepEqual(podcasts.listEpisodes(watchId, 1).map((e) => e.id), ['b']);
  assert.equal(episodes[1].published.toISOString(), '2026-01-02T12:00:00.000Z', 'date taken from the file name');

  const xmlText = podcasts.buildFeedXml({ watch: podcasts.getPodcastWatch(watchId), episodes, baseUrl: 'https://pods.example', token: 'tok' });
  assert.match(xmlText, /<title>The Show<\/title>/);
  assert.match(xmlText, /<enclosure url="https:\/\/pods\.example\/api\/podcasts\/feed\/tok\/\d+\/b\.m4a" length="20" type="audio\/mp4"\/>/);
  assert.match(xmlText, /<itunes:duration>1:02:05<\/itunes:duration>/);
  assert.match(xmlText, /<title>Episode &lt;1&gt; &amp; more<\/title>/, 'escaped, control characters dropped');
  assert.match(xmlText, /<pubDate>Wed, 04 Mar 2026 15:00:00 GMT<\/pubDate>/);
  assert.match(xmlText, /<itunes:image href="https:\/\/yt3\.example\/avatar\.jpg"\/>/);
  assert.equal(podcasts.getPodcastWatch(addPodcastWatch(db, { is_podcast: 0 })), null);
});

test('feeds and episodes need the token; the signed-in UI lists feed paths', async (t) => {
  const { db, call, base } = await signedInApp(t);
  const dir = tempDir(t);
  const watchId = addPodcastWatch(db);
  const videoWatch = addPodcastWatch(db, { is_podcast: 0, name: 'Videos' });
  const file = path.join(dir, '2026-05-06 - Hello [e1].mp3');
  fs.writeFileSync(file, Buffer.from('0123456789'));
  addEpisode(db, { id: 'e1', watchId, filepath: file, title: 'Hello' });
  addEpisode(db, { id: 'v1', watchId: videoWatch, filepath: file, title: 'Video' });

  const list = await call('GET', '/api/podcasts');
  assert.equal(list.status, 200);
  assert.equal(list.body.podcasts.length, 1);
  const { feedPath, episodeCount, name } = list.body.podcasts[0];
  assert.equal(name, 'The Show');
  assert.equal(episodeCount, 1);
  const token = /\/feed\/([0-9a-f]{48})\//.exec(feedPath)[1];

  // Podcast apps have no session: fetch without the login cookie.
  const feed = await fetch(base + feedPath);
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('content-type'), /application\/rss\+xml/);
  const xmlText = await feed.text();
  assert.ok(xmlText.includes(`${base}/api/podcasts/feed/${token}/${watchId}/e1.mp3`), 'enclosure uses the requested host');

  const ranged = await fetch(`${base}/api/podcasts/feed/${token}/${watchId}/e1.mp3`, { headers: { Range: 'bytes=2-5' } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), '2345');

  assert.equal((await call('GET', feedPath.replace(token, 'f'.repeat(48)))).status, 404);
  const podcasts = require(path.join(SRC, 'services', 'podcasts'));
  const videoToken = podcasts.feedToken(videoWatch);
  assert.equal((await call('GET', `/api/podcasts/feed/${videoToken}/${videoWatch}.xml`)).status, 404, 'video Watches have no feed');
  assert.equal((await call('GET', `/api/podcasts/feed/${videoToken}/${videoWatch}/v1.mp3`)).status, 404, 'nor reachable episodes');

  // One show's link doesn't open another show by changing the Watch ID.
  const otherShow = addPodcastWatch(db, { name: 'Other Show' });
  const otherFile = path.join(dir, '2026-05-07 - Other [o1].mp3');
  fs.writeFileSync(otherFile, 'other');
  addEpisode(db, { id: 'o1', watchId: otherShow, filepath: otherFile, title: 'Other' });
  assert.equal((await fetch(`${base}/api/podcasts/feed/${token}/${otherShow}.xml`)).status, 404);
  assert.equal((await fetch(`${base}/api/podcasts/feed/${token}/${otherShow}/o1.mp3`)).status, 404);
  const otherPath = (await call('GET', '/api/podcasts')).body.podcasts.find((p) => p.name === 'Other Show').feedPath;
  assert.notEqual(otherPath.split('/')[4], token, 'each show has its own token');
  assert.equal((await fetch(base + otherPath)).status, 200);
  assert.equal((await call('GET', `/api/podcasts/feed/${token}/${watchId}/v1.mp3`)).status, 404, 'other Watches’ files are out of reach');
  const episode = await call('GET', `/api/podcasts/feed/${token}/${watchId}/e1.mp3`);
  assert.equal(episode.status, 200);
  assert.equal(episode.headers.get('content-type'), 'audio/mpeg');

  assert.equal((await call('PUT', '/api/podcasts/settings', { publicUrl: 'not a url' })).status, 400);
  assert.equal((await call('PUT', '/api/podcasts/settings', { publicUrl: 'https://pods.example/' })).body.publicUrl, 'https://pods.example');
  assert.equal((await call('POST', '/api/podcasts/rotate-token')).status, 200);
  assert.equal((await call('GET', feedPath)).status, 404, 'old feed URLs stop working after a rotation');
});

test('show artwork is saved once per folder from the Watch thumbnail', async (t) => {
  const { db } = openFreshDb(t);
  const podcasts = require(path.join(SRC, 'services', 'podcasts'));
  const dir = tempDir(t);
  const watchId = addPodcastWatch(db);
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return { ok: true, headers: new Map([['content-type', 'image/jpeg']]), arrayBuffer: async () => Buffer.from('jpg') };
  };
  assert.equal(await podcasts.writeShowArtwork(watchId, dir, { fetchImpl }), true);
  assert.equal(fs.readFileSync(path.join(dir, 'cover.jpg'), 'utf8'), 'jpg');
  assert.equal(await podcasts.writeShowArtwork(watchId, dir, { fetchImpl }), false);
  assert.equal(fetches, 1);
});
