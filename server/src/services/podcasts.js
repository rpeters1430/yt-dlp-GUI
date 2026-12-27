// Podcast Watches: audio episodes saved under {Podcasts}/{Show}/ (see watch/service.js) and
// published as private RSS feeds that podcast apps (AntennaPod, Pocket Casts, Overcast, Apple
// Podcasts) can subscribe to. Podcast apps can't sign in, so feeds and episode files are
// authorized by a random token in the URL instead of the session cookie.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../db');
const ytdlp = require('./ytdlp');

const FEED_EPISODE_LIMIT = 300;
const ARTWORK_NAMES = ['cover.jpg', 'folder.jpg', 'cover.png', 'folder.png'];

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row && row.value ? row.value : '';
}

function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value);
}

// A secret created the first time a feed URL is asked for, so a fresh install has no guessable
// default. Each show's token is derived from it, so a feed link only opens that one show:
// changing the Watch ID in a shared link doesn't reach the others.
function getFeedSecret() {
  let secret = getSetting('podcast_feed_token');
  if (!secret) {
    secret = crypto.randomBytes(24).toString('hex');
    setSetting('podcast_feed_token', secret);
  }
  return secret;
}

function feedToken(watchId) {
  return crypto.createHmac('sha256', getFeedSecret()).update(`podcast-feed:${Number(watchId)}`).digest('hex').slice(0, 48);
}

// Every subscribed app stops updating until it is given the new feed URL.
function rotateFeedToken() {
  setSetting('podcast_feed_token', crypto.randomBytes(24).toString('hex'));
}

function tokenMatches(candidate, watchId) {
  if (!getSetting('podcast_feed_token') || typeof candidate !== 'string' || !/^\d+$/.test(String(watchId))) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(feedToken(watchId));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The address podcast apps reach this app at (e.g. https://yt.example.com), for links inside
// the feed. Blank means "the address the feed was requested from".
function normalizeBaseUrl(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error('Public URL must be a full address like https://yt.example.com', { cause: err });
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Public URL must start with http:// or https://');
  if (parsed.search || parsed.hash) throw new Error('Public URL must not contain ? or #');
  return trimmed;
}

function getPublicBaseUrl() {
  return getSetting('podcast_public_url');
}

function setPublicBaseUrl(value) {
  const normalized = normalizeBaseUrl(value);
  setSetting('podcast_public_url', normalized);
  return normalized;
}

function feedPath(token, watchId) {
  return `/api/podcasts/feed/${token}/${watchId}.xml`;
}

function episodePath(token, watchId, downloadId, filepath) {
  const ext = path.extname(filepath || '').toLowerCase() || '.mp3';
  return `/api/podcasts/feed/${token}/${watchId}/${downloadId}${ext}`;
}

function getPodcastWatch(watchId) {
  return db.prepare('SELECT * FROM watches WHERE id = ? AND is_podcast = 1').get(watchId) || null;
}

function listPodcastWatches() {
  return db.prepare(`
    SELECT w.id, w.name, w.channel_name, w.thumbnail, w.url, w.enabled,
      (SELECT COUNT(*) FROM downloads d WHERE d.watch_id = w.id AND d.status = 'completed') AS episode_count
    FROM watches w WHERE w.is_podcast = 1 ORDER BY COALESCE(w.name, w.channel_name) COLLATE NOCASE
  `).all();
}

function fileSize(filepath) {
  try {
    const stat = fs.statSync(filepath);
    return stat.isFile() ? stat.size : null;
  } catch (_) {
    return null;
  }
}

// Completed episodes still on disk, newest first.
function listEpisodes(watchId, limit = FEED_EPISODE_LIMIT) {
  const rows = db.prepare(`
    SELECT d.id, d.url, d.title, d.thumbnail, d.filepath, d.filesize, d.created_at, d.updated_at,
      i.published_at, i.duration
    FROM downloads d LEFT JOIN watch_items i ON i.id = d.watch_item_id
    WHERE d.watch_id = ? AND d.status = 'completed' AND d.filepath IS NOT NULL
  `).all(watchId);
  const episodes = [];
  for (const row of rows) {
    const size = fileSize(row.filepath);
    if (size === null) continue;
    episodes.push({ ...row, filesize: size, published: episodeDate(row) });
  }
  // Ordered by the date the feed shows, which for episodes the Watch never dated comes from
  // the file name rather than the download time SQL could sort by.
  // The limit applies last, so deleted files and late-downloaded backfills don't push the newest
  // episodes out.
  return episodes.sort((a, b) => b.published - a.published).slice(0, limit);
}

// The upload date when the Watch saw it, else the "YYYY-MM-DD - " filename prefix, else
// when it was downloaded. SQLite's datetime('now') has no zone marker but is UTC.
function episodeDate(row) {
  if (row.published_at) {
    const d = new Date(row.published_at);
    if (!Number.isNaN(d.getTime())) return d;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2}) - /.exec(path.basename(row.filepath || ''));
  if (m) return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  const created = new Date(`${String(row.created_at || '').replace(' ', 'T')}Z`);
  return Number.isNaN(created.getTime()) ? new Date() : created;
}

// Also drops characters XML 1.0 can't carry at all (control characters in video titles).
function xml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const MIME_TYPES = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.mp4': 'video/mp4' };

function mimeType(filepath) {
  return MIME_TYPES[path.extname(filepath || '').toLowerCase()] || 'application/octet-stream';
}

function formatDuration(seconds) {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return null;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function showTitle(watch) {
  return watch.name || watch.channel_name || `Podcast ${watch.id}`;
}

function buildFeedXml({ watch, episodes, baseUrl, token }) {
  const title = showTitle(watch);
  const selfUrl = `${baseUrl}${feedPath(token, watch.id)}`;
  const items = episodes.map((ep) => {
    const enclosure = `${baseUrl}${episodePath(token, watch.id, ep.id, ep.filepath)}`;
    const duration = formatDuration(ep.duration);
    return [
      '    <item>',
      `      <title>${xml(ep.title || path.basename(ep.filepath, path.extname(ep.filepath)))}</title>`,
      `      <guid isPermaLink="false">${xml(ep.id)}</guid>`,
      ep.url ? `      <link>${xml(ep.url)}</link>` : null,
      `      <pubDate>${ep.published.toUTCString()}</pubDate>`,
      `      <enclosure url="${xml(enclosure)}" length="${ep.filesize}" type="${mimeType(ep.filepath)}"/>`,
      duration ? `      <itunes:duration>${duration}</itunes:duration>` : null,
      ep.thumbnail ? `      <itunes:image href="${xml(ep.thumbnail)}"/>` : null,
      ep.url ? `      <description>${xml(`Source: ${ep.url}`)}</description>` : null,
      '    </item>',
    ].filter(Boolean).join('\n');
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${xml(title)}</title>`,
    `    <link>${xml(watch.url || baseUrl)}</link>`,
    `    <description>${xml(`${title}, downloaded by yt-dlp GUI from ${watch.url || 'a Watch'}`)}</description>`,
    `    <atom:link href="${xml(selfUrl)}" rel="self" type="application/rss+xml"/>`,
    '    <language>en</language>',
    `    <itunes:author>${xml(watch.channel_name || title)}</itunes:author>`,
    '    <itunes:explicit>false</itunes:explicit>',
    '    <itunes:block>Yes</itunes:block>',
    watch.thumbnail ? `    <itunes:image href="${xml(watch.thumbnail)}"/>` : null,
    watch.thumbnail ? `    <image><url>${xml(watch.thumbnail)}</url><title>${xml(title)}</title><link>${xml(watch.url || baseUrl)}</link></image>` : null,
    ...items,
    '  </channel>',
    '</rss>',
    '',
  ].filter((line) => line !== null).join('\n');
}

// Plex and Jellyfin take a show's (album's) artwork from cover.jpg / folder.jpg next to the
// episodes. Written once per folder, from the channel avatar the Watch already has.
const artworkInProgress = new Set();
async function writeShowArtwork(watchId, showDir, { fetchImpl = fetch } = {}) {
  if (!watchId || !showDir || artworkInProgress.has(showDir)) return false;
  if (ARTWORK_NAMES.some((name) => fs.existsSync(path.join(showDir, name)))) return false;
  const watch = db.prepare('SELECT thumbnail FROM watches WHERE id = ?').get(watchId);
  if (!watch || !watch.thumbnail || !/^https?:\/\//i.test(watch.thumbnail)) return false;
  artworkInProgress.add(showDir);
  try {
    const isRealFetch = fetchImpl === fetch;
    let current = watch.thumbnail;
    let res;
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (isRealFetch) await ytdlp.assertPublicUrlResolved(current);
      else ytdlp.assertPublicUrl(current);
      res = await fetchImpl(current, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
      if (![301, 302, 303, 307, 308].includes(res.status)) break;
      const location = res.headers.get('location');
      if (res.body) res.body.cancel().catch(() => {});
      if (!location || redirects === 3) return false;
      current = new URL(location, current).href;
    }
    if (!res || !res.ok) return false;
    const limit = 8 * 1024 * 1024;
    if (Number(res.headers.get('content-length')) > limit) return false;
    const data = Buffer.from(await res.arrayBuffer());
    if (data.length > limit) return false;
    const isPng = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const isJpeg = data.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
    if (isRealFetch && !isPng && !isJpeg) return false;
    const type = String(res.headers.get('content-type') || '');
    const name = isPng || /png/i.test(type) ? 'cover.png' : 'cover.jpg';
    fs.writeFileSync(path.join(showDir, name), data);
    return true;
  } finally {
    artworkInProgress.delete(showDir);
  }
}

module.exports = {
  FEED_EPISODE_LIMIT,
  feedToken,
  rotateFeedToken,
  tokenMatches,
  normalizeBaseUrl,
  getPublicBaseUrl,
  setPublicBaseUrl,
  feedPath,
  episodePath,
  getPodcastWatch,
  listPodcastWatches,
  listEpisodes,
  episodeDate,
  buildFeedXml,
  formatDuration,
  mimeType,
  writeShowArtwork,
};
