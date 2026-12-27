// Trailers for the movies in Radarr and the series in Sonarr: reads their libraries over the
// *arr v3 API, finds each title's trailer on YouTube (Radarr knows the trailer's YouTube ID;
// series are searched) and queues a normal download that saves it where Jellyfin and Plex look
// for local trailers:
//   movies: next to the movie file, "<movie file name>-trailer.<ext>"
//   series: in a "Trailers" folder inside the show folder
// Radarr/Sonarr usually run in their own containers, so the folders they report are mapped to
// this app's mounts with user-supplied path mappings.
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const db = require('../db');

const SOURCES = ['radarr', 'sonarr'];
const SOURCE_LABELS = { radarr: 'Radarr', sonarr: 'Sonarr' };
const VIDEO_EXT_RE = /\.(mkv|mp4|m4v|webm|avi|mov|ts)$/i;
const TRAILER_FILE_RE = /(?:^|[-_. ])trailer\.(mkv|mp4|m4v|webm|avi|mov|ts)$/i;
const TRAILER_DIR_RE = /^trailers?$/i;
const QUALITIES = ['2160', '1440', '1080', '720', '480'];
const ACTIVE_STATUSES = ['queued', 'downloading'];
// Titles whose grab is between its status check and its enqueue (the YouTube search awaits in
// between), so two overlapping grabs can't both queue the same trailer.
const inFlight = new Set();

// Swappable for tests: the network, yt-dlp search and the download queue.
const deps = {
  fetch: (...args) => fetch(...args),
  search: (query, limit) => require('./ytdlp').searchYouTube(query, limit),
  enqueue: (url, options) => require('./queue').enqueue(url, options),
};

function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row && row.value !== null && row.value !== undefined ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function normalizeBaseUrl(url) {
  const trimmed = String(url || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed)) throw new Error('URL must start with http:// or https://');
  return trimmed;
}

// "remote => local" per line; "remote=local" and "remote -> local" work too.
function parsePathMappings(text) {
  const mappings = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(.+?)\s*(?:=>|->|=)\s*(.+?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    mappings.push({ from: m[1], to: m[2] });
  }
  return mappings;
}

function pathMappingsError(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/(?:=>|->|=)/.test(line)) return `Path mapping "${line.trim()}" needs the form: /path/in/radarr => /path/here`;
  }
  for (const { to } of parsePathMappings(text)) {
    if (!path.isAbsolute(to)) return `"${to}" must be an absolute path on this server`;
  }
  return null;
}

function slashes(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

// Longest matching prefix wins; with no mapping, the path is used as Radarr/Sonarr report it
// (right when both containers mount the media at the same path).
function mapPath(remotePath, mappings) {
  if (!remotePath) return null;
  const remote = slashes(remotePath);
  let best = null;
  for (const m of mappings) {
    const from = slashes(m.from);
    if (!from) continue;
    if ((remote === from || remote.startsWith(`${from}/`)) && (!best || from.length > slashes(best.from).length)) best = m;
  }
  if (!best) return path.resolve(remote);
  const base = path.resolve(slashes(best.to));
  const resolved = path.resolve(slashes(best.to) + remote.slice(slashes(best.from).length));
  const rel = path.relative(base, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

function getConfig() {
  const quality = getSetting('trailers_quality', '1080');
  return {
    radarr: { url: getSetting('radarr_url'), apiKey: getSetting('radarr_api_key') },
    sonarr: { url: getSetting('sonarr_url'), apiKey: getSetting('sonarr_api_key') },
    pathMappings: getSetting('trailers_path_mappings'),
    quality: QUALITIES.includes(quality) ? quality : '1080',
    autoEnabled: getSetting('trailers_auto_enabled', '0') === '1',
    autoLimit: Math.max(1, Math.min(200, parseInt(getSetting('trailers_auto_limit', '20'), 10) || 20)),
  };
}

// Never returns the API keys themselves.
function publicConfig() {
  const cfg = getConfig();
  return {
    radarr: { url: cfg.radarr.url, apiKeyConfigured: !!cfg.radarr.apiKey },
    sonarr: { url: cfg.sonarr.url, apiKeyConfigured: !!cfg.sonarr.apiKey },
    pathMappings: cfg.pathMappings,
    quality: cfg.quality,
    autoEnabled: cfg.autoEnabled,
    autoLimit: cfg.autoLimit,
  };
}

function updateConfig(updates = {}) {
  for (const source of SOURCES) {
    const u = updates[source];
    if (!u || typeof u !== 'object') continue;
    if (u.url !== undefined) setSetting(`${source}_url`, normalizeBaseUrl(u.url));
    if (typeof u.apiKey === 'string' && u.apiKey.trim()) setSetting(`${source}_api_key`, u.apiKey.trim());
    if (u.clearApiKey) setSetting(`${source}_api_key`, '');
  }
  if (updates.pathMappings !== undefined) {
    const error = pathMappingsError(updates.pathMappings);
    if (error) throw new Error(error);
    setSetting('trailers_path_mappings', String(updates.pathMappings).trim());
  }
  if (updates.quality !== undefined) {
    if (!QUALITIES.includes(String(updates.quality))) throw new Error('Unsupported trailer quality');
    setSetting('trailers_quality', String(updates.quality));
  }
  if (updates.autoEnabled !== undefined) setSetting('trailers_auto_enabled', updates.autoEnabled ? '1' : '0');
  if (updates.autoLimit !== undefined) {
    setSetting('trailers_auto_limit', String(Math.max(1, Math.min(200, parseInt(updates.autoLimit, 10) || 20))));
  }
  return publicConfig();
}

function connectionFor(source, override = {}) {
  if (!SOURCES.includes(source)) throw new Error('Unknown source');
  const saved = getConfig()[source];
  const url = normalizeBaseUrl(override.url !== undefined && override.url !== '' ? override.url : saved.url);
  const apiKey = (override.apiKey && String(override.apiKey).trim()) || saved.apiKey;
  if (!url || !apiKey) throw new Error(`Set the ${SOURCE_LABELS[source]} URL and API key first`);
  return { url, apiKey };
}

async function arrRequest(source, requestPath, { connection, timeoutMs = 30000 } = {}) {
  const conn = connection || connectionFor(source);
  let res;
  try {
    res = await deps.fetch(`${conn.url}/api/v3/${requestPath}`, {
      headers: { 'X-Api-Key': conn.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Could not reach ${SOURCE_LABELS[source]} at ${conn.url}: ${err.cause?.message || err.message}`, { cause: err });
  }
  if (res.status === 401) throw new Error(`${SOURCE_LABELS[source]} rejected the API key`);
  if (!res.ok) throw new Error(`${SOURCE_LABELS[source]} answered HTTP ${res.status}`);
  return res.json();
}

async function testConnection(source, override = {}) {
  const status = await arrRequest(source, 'system/status', { connection: connectionFor(source, override), timeoutMs: 10000 });
  return { appName: status.appName || SOURCE_LABELS[source], version: status.version || '' };
}

function posterOf(entry) {
  const images = Array.isArray(entry.images) ? entry.images : [];
  const poster = images.find((i) => i.coverType === 'poster');
  return poster ? (poster.remoteUrl || null) : null;
}

// Relative path of a trailer already in the folder (a "-trailer" file or a Trailers
// subfolder with a video in it), or null. A missing folder is reported by the caller.
function findExistingTrailer(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && TRAILER_FILE_RE.test(e.name)) return e.name;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !TRAILER_DIR_RE.test(e.name)) continue;
    try {
      const inner = fs.readdirSync(path.join(dir, e.name), { withFileTypes: true });
      const video = inner.find((f) => f.isFile() && VIDEO_EXT_RE.test(f.name));
      if (video) return path.join(e.name, video.name);
    } catch (_) { /* unreadable: treat as none */ }
  }
  return null;
}

function dirExists(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch (_) {
    return false;
  }
}

// Whether this app may create a title's missing folder: only the title folder itself, inside
// a library root that already exists and that this app can write to (so a wrong path mapping
// can't scatter new directory trees around the disk).
function folderCreatable(localPath) {
  if (!localPath) return { canCreate: false, reason: 'Radarr/Sonarr reported no folder for this title' };
  if (dirExists(localPath)) return { canCreate: false, reason: 'Folder already exists' };
  const parent = path.dirname(localPath);
  if (!dirExists(parent)) {
    return { canCreate: false, reason: `Library folder ${parent} not found here (check the path mappings)` };
  }
  try {
    fs.accessSync(parent, fs.constants.W_OK);
  } catch (_) {
    return { canCreate: false, reason: `No write access to ${parent}` };
  }
  return { canCreate: true, reason: null };
}

// Creates the missing folders of `ids` (Sonarr series with no episodes yet, Radarr movies not
// downloaded yet) so their trailers have somewhere to go.
async function createFolders(source, ids, { library = null } = {}) {
  if (!SOURCES.includes(source)) throw new Error('Unknown source');
  const wanted = new Set((ids || []).map(Number).filter(Number.isInteger));
  if (!wanted.size) throw new Error('Pick at least one title');
  const items = (library || await fetchLibrary(source)).filter((i) => wanted.has(i.id));
  const results = [];
  for (const item of items) {
    const check = folderCreatable(item.localPath);
    if (!check.canCreate) {
      results.push({ id: item.id, title: item.title, result: 'skipped', reason: check.reason });
      continue;
    }
    try {
      fs.mkdirSync(item.localPath);
      results.push({ id: item.id, title: item.title, result: 'created', path: item.localPath });
    } catch (err) {
      results.push({ id: item.id, title: item.title, result: 'failed', reason: err.message });
    }
  }
  for (const id of wanted) {
    if (!items.some((i) => i.id === id)) results.push({ id, result: 'skipped', reason: `Not found in ${SOURCE_LABELS[source]}` });
  }
  return { results, created: results.filter((r) => r.result === 'created').length };
}

// The common shape of a Radarr movie and a Sonarr series.
function normalizeEntry(source, entry, mappings) {
  const remotePath = entry.path || null;
  const localPath = mapPath(remotePath, mappings);
  const movieFile = source === 'radarr' && entry.movieFile && entry.movieFile.relativePath
    ? path.basename(String(entry.movieFile.relativePath).replace(/\\/g, '/'))
    : null;
  return {
    id: entry.id,
    title: entry.title || `#${entry.id}`,
    year: entry.year || null,
    remotePath,
    localPath,
    movieFile,
    hasFile: source === 'radarr' ? !!entry.hasFile : (entry.statistics?.episodeFileCount || 0) > 0,
    monitored: !!entry.monitored,
    poster: posterOf(entry),
    youtubeTrailerId: source === 'radarr' && /^[\w-]{11}$/.test(entry.youTubeTrailerId || '') ? entry.youTubeTrailerId : null,
  };
}

async function fetchLibrary(source) {
  const mappings = parsePathMappings(getConfig().pathMappings);
  const list = await arrRequest(source, source === 'radarr' ? 'movie' : 'series', { timeoutMs: 60000 });
  if (!Array.isArray(list)) throw new Error(`${SOURCE_LABELS[source]} returned an unexpected library listing`);
  return list.map((entry) => normalizeEntry(source, entry, mappings));
}

const TRAILER_ROW_SELECT = `
  SELECT t.arr_id, t.download_id, t.video_url, t.last_error, t.updated_at,
    d.status AS download_status, d.error AS download_error, d.percent, d.filepath
  FROM arr_trailers t LEFT JOIN downloads d ON d.id = t.download_id
  WHERE t.source = ?`;

function trailerRow(source, arrId) {
  return db.prepare(`${TRAILER_ROW_SELECT} AND t.arr_id = ?`).get(source, arrId) || null;
}

function trailerRows(source) {
  const rows = db.prepare(TRAILER_ROW_SELECT).all(source);
  return new Map(rows.map((r) => [r.arr_id, r]));
}

// has_trailer | queued | downloading | failed | missing | no_folder
function itemStatus(item, row) {
  if (!item.localPath || !dirExists(item.localPath)) return { status: 'no_folder', trailer: null };
  // Checked before an existing trailer, so a re-grab in progress isn't queued a second time.
  if (row && ACTIVE_STATUSES.includes(row.download_status)) return { status: row.download_status, trailer: null };
  const trailer = findExistingTrailer(item.localPath);
  if (trailer) return { status: 'has_trailer', trailer };
  if (row && (row.download_status === 'failed' || (!row.download_id && row.last_error))) {
    return { status: 'failed', trailer: null, error: row.download_error || row.last_error };
  }
  return { status: 'missing', trailer: null };
}

async function listItems(source) {
  const library = await fetchLibrary(source);
  const rows = trailerRows(source);
  const items = library.map((item) => {
    const row = rows.get(item.id);
    const state = itemStatus(item, row);
    const folder = state.status === 'no_folder' ? folderCreatable(item.localPath) : null;
    return {
      ...item,
      ...state,
      canCreateFolder: !!folder?.canCreate,
      folderNote: folder && !folder.canCreate ? folder.reason : null,
      percent: row && ACTIVE_STATUSES.includes(row.download_status) ? row.percent || 0 : null,
      downloadId: row ? row.download_id : null,
      videoUrl: row ? row.video_url : null,
    };
  });
  items.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
  const summary = { total: items.length };
  for (const item of items) summary[item.status] = (summary[item.status] || 0) + 1;
  return { items, summary };
}

const normalizeWords = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Scores YouTube search results: a real trailer says "trailer", names the title, and runs
// between half a minute and a few minutes. Reactions, breakdowns and fan-made ones lose.
function pickTrailer(results, { title, year } = {}) {
  const wanted = normalizeWords(title);
  let best = null;
  for (const r of results || []) {
    if (!r || !r.url) continue;
    const name = normalizeWords(r.title);
    if (!/\btrailer\b|\bteaser\b/.test(name)) continue;
    if (r.duration && (r.duration < 20 || r.duration > 600)) continue;
    let score = 0;
    if (wanted && name.includes(wanted)) score += 4;
    if (/\bofficial\b/.test(name)) score += 2;
    if (year && name.includes(String(year))) score += 1;
    // Never a trailer, however well the rest of the title matches.
    if (/\b(reaction|reacts?|review|breakdown|explained|fan made|fanmade|concept|parody|recap)\b/.test(name)) continue;
    if (!best || score > best.score) best = { ...r, score };
  }
  return best;
}

async function findTrailerUrl(source, item) {
  if (item.youtubeTrailerId) return `https://www.youtube.com/watch?v=${item.youtubeTrailerId}`;
  const query = `${item.title}${item.year ? ` ${item.year}` : ''} ${source === 'sonarr' ? 'official series trailer' : 'official trailer'}`;
  const pick = pickTrailer(await deps.search(query, 8), item);
  return pick ? pick.url : null;
}

// yt-dlp output templates treat % as the escape character; everything else in a path is literal.
const escapeTemplate = (s) => String(s).replace(/%/g, '%%');

function trailerOutputTemplate(source, item) {
  const dir = item.localPath;
  if (source === 'radarr') {
    const base = item.movieFile ? item.movieFile.replace(/\.[^.]+$/, '') : path.basename(dir);
    return path.join(escapeTemplate(dir), `${escapeTemplate(base)}-trailer.%(ext)s`);
  }
  return path.join(escapeTemplate(dir), 'Trailers', `${escapeTemplate(path.basename(dir))}-trailer.%(ext)s`);
}

function recordAttempt(source, item, { downloadId = null, videoUrl = null, error = null }) {
  db.prepare(`
    INSERT INTO arr_trailers (source, arr_id, title, download_id, video_url, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(source, arr_id) DO UPDATE SET
      title = excluded.title, download_id = excluded.download_id, video_url = excluded.video_url,
      last_error = excluded.last_error, updated_at = excluded.updated_at
  `).run(source, item.id, item.title, downloadId, videoUrl, error);
}

// Queues a trailer for each of `ids` (Radarr movie / Sonarr series IDs), skipping titles that
// already have one, whose folder this app can't see, or whose trailer is already downloading.
// `videoUrl` picks the trailer by hand for a single title.
async function grab(source, ids, { force = false, videoUrl = null, priority = 10, library = null } = {}) {
  if (!SOURCES.includes(source)) throw new Error('Unknown source');
  const wanted = new Set((ids || []).map(Number).filter(Number.isInteger));
  if (!wanted.size) throw new Error('Pick at least one title');
  if (videoUrl && wanted.size !== 1) throw new Error('A trailer link can only be given for one title');
  if (videoUrl && !/^https?:\/\//i.test(videoUrl)) throw new Error('Trailer link must be an http(s) URL');

  const items = (library || await fetchLibrary(source)).filter((i) => wanted.has(i.id));
  const quality = getConfig().quality;
  const results = [];
  for (const item of items) {
    const key = `${source}:${item.id}`;
    if (inFlight.has(key)) {
      results.push({ id: item.id, title: item.title, result: 'skipped', reason: 'Already being grabbed' });
      continue;
    }
    inFlight.add(key);
    try {
      results.push(await grabOne(source, item, { force, videoUrl, priority, quality }));
    } finally {
      inFlight.delete(key);
    }
  }
  for (const id of wanted) {
    if (!items.some((i) => i.id === id)) results.push({ id, result: 'skipped', reason: `Not found in ${SOURCE_LABELS[source]}` });
  }
  return { results, queued: results.filter((r) => r.result === 'queued').length };
}

async function grabOne(source, item, { force, videoUrl, priority, quality }) {
  const skip = (reason) => ({ id: item.id, title: item.title, result: 'skipped', reason });
  const fail = (reason) => ({ id: item.id, title: item.title, result: 'failed', reason });
  // Read now rather than from a list taken before earlier titles' searches ran.
  const state = itemStatus(item, trailerRow(source, item.id));
  if (state.status === 'no_folder') {
    const error = `Folder not found here: ${item.localPath || item.remotePath || 'no path'} (create it, add a path mapping, or wait until ${SOURCE_LABELS[source]} has imported it)`;
    recordAttempt(source, item, { error });
    return skip(error);
  }
  if (ACTIVE_STATUSES.includes(state.status)) return skip('Already downloading');
  if (state.status === 'has_trailer' && !force) return skip(`Already has ${state.trailer}`);

  let url = videoUrl;
  try {
    if (!url) url = await findTrailerUrl(source, item);
  } catch (err) {
    recordAttempt(source, item, { error: `Trailer search failed: ${err.message}` });
    return fail(err.message);
  }
  if (!url) {
    const error = 'No trailer found on YouTube — paste a link to grab one by hand';
    recordAttempt(source, item, { error });
    return fail(error);
  }
  const downloadId = deps.enqueue(url, {
    quality,
    container: 'mp4',
    priority,
    optionsJson: {
      outputTemplate: trailerOutputTemplate(source, item),
      isTrailer: true,
      trailerSource: source,
      trailerArrId: item.id,
      embedMetadata: false,
      embedThumbnail: false,
      ...(force ? { forceOverwrites: true } : {}),
    },
  });
  recordAttempt(source, item, { downloadId, videoUrl: url });
  return { id: item.id, title: item.title, result: 'queued', downloadId, videoUrl: url };
}

// Every title with a file on disk and no trailer yet, up to `limit` per call.
async function grabMissing(source, { limit = 50, priority = 10 } = {}) {
  const library = await fetchLibrary(source);
  const rows = trailerRows(source);
  const candidates = library.filter((item) => item.hasFile && itemStatus(item, rows.get(item.id)).status === 'missing');
  const batch = candidates.slice(0, Math.max(1, limit));
  if (!batch.length) return { results: [], queued: 0, remaining: 0 };
  const result = await grab(source, batch.map((i) => i.id), { priority, library });
  return { ...result, remaining: candidates.length - batch.length };
}

// Plex only refreshes the libraries picked in its settings after a normal download; a trailer
// belongs in the movie/TV library, which may not be one of them, so refresh every video one.
let plexRefreshTimer = null;
function schedulePlexRefresh(delayMs = 15000) {
  const plexSync = require('./plexSync');
  const cfg = plexSync.getPlexConfig();
  if (!cfg.autoScanEnabled || !plexSync.isConfigured(cfg) || !cfg.sectionIds) return;
  clearTimeout(plexRefreshTimer);
  plexRefreshTimer = setTimeout(() => {
    plexRefreshTimer = null;
    require('./plex').refreshSections(cfg.url, cfg.token, {})
      .catch((err) => console.error(`[trailers] Plex refresh failed: ${err.message}`));
  }, delayMs);
  plexRefreshTimer.unref?.();
}

// Called by the queue when a trailer download finishes. Jellyfin's full-library scan already
// runs after every download, so only Plex needs a nudge here.
function trailerCompleted(job) {
  let opts = {};
  try {
    opts = JSON.parse(job.options_json || '{}');
  } catch (_) { /* no options */ }
  if (opts.trailerSource && opts.trailerArrId) {
    db.prepare("UPDATE arr_trailers SET last_error = NULL, updated_at = datetime('now') WHERE source = ? AND arr_id = ?")
      .run(opts.trailerSource, opts.trailerArrId);
  }
  schedulePlexRefresh();
}

// Nightly: queue trailers for newly added titles, a limited number per run so a big library
// is worked through over a few nights instead of hammering YouTube at once.
async function runAutoGrab() {
  const cfg = getConfig();
  if (!cfg.autoEnabled) return [];
  const summary = [];
  for (const source of SOURCES) {
    if (!cfg[source].url || !cfg[source].apiKey) continue;
    try {
      const result = await grabMissing(source, { limit: cfg.autoLimit, priority: 0 });
      summary.push({ source, queued: result.queued, remaining: result.remaining });
      if (result.queued) console.log(`[trailers] Queued ${result.queued} ${SOURCE_LABELS[source]} trailer(s); ${result.remaining} left for later runs`);
    } catch (err) {
      summary.push({ source, error: err.message });
      console.error(`[trailers] Automatic ${SOURCE_LABELS[source]} run failed: ${err.message}`);
    }
  }
  return summary;
}

function start() {
  cron.schedule('17 4 * * *', () => {
    runAutoGrab().catch((err) => console.error('[trailers] Automatic run failed:', err.message));
  });
}

module.exports = {
  SOURCES,
  deps,
  getConfig,
  publicConfig,
  updateConfig,
  parsePathMappings,
  pathMappingsError,
  mapPath,
  testConnection,
  findExistingTrailer,
  folderCreatable,
  createFolders,
  normalizeEntry,
  listItems,
  pickTrailer,
  trailerOutputTemplate,
  grab,
  grabMissing,
  trailerCompleted,
  runAutoGrab,
  start,
};
