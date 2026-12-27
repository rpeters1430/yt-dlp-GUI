const express = require('express');
const fs = require('fs');
const db = require('../db');
const { requireAuth } = require('../auth');
const ytdlp = require('../services/ytdlp');
const queue = require('../services/queue');
const outputTemplate = require('../services/outputTemplate');
const solverrProxy = require('../services/solverrProxy');
const {
  SITE_COOKIES, writeSiteCookies, clearSiteCookies, siteCookiesStatus, removeYoutubeCookies,
} = require('../services/ytdlpCookies');
const cookieCheck = require('../services/cookieCheck');
const poToken = require('../services/poToken');
const { COOKIES_FILE } = ytdlp;

const router = express.Router();
router.use(requireAuth);

const ALLOWED_SETTINGS_KEYS = new Set([
  'ytdlpChannel',
  'nfo_enabled',
  'music_folder',
  'music_format',
  'music_quality',
  'music_save_cover',
  'output_template',
  'video_folder',
  'default_live_chunk_mins',
  'max_concurrent_downloads',
  'download_limit_rate',
  'download_sleep_interval',
  'impersonate_target',
  'solverr_proxy_mode',
  'solverr_proxy_url',
  'pot_provider_mode',
  'pot_provider_url',
  'schedule_enabled',
  'schedule_start',
  'schedule_end',
  'schedule_mode',
  'schedule_limit_rate',
]);

function saveSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

router.get('/cookies', (req, res) => {
  res.json({ configured: fs.existsSync(COOKIES_FILE), fileStatus: cookieCheck.getFileStatus() });
});

// Accepts pasted cookies.txt (Netscape format) content, e.g. exported via a
// "Get cookies.txt" browser extension — for YouTube or any other site, including Twitch.
// Stored with owner-only permissions since it's effectively a live, unauthenticated login
// session for whoever holds it.
router.put('/cookies', (req, res) => {
  const { content } = req.body || {};
  if (!content || typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ error: 'cookies.txt content is required' });
  }
  // Uses the preserving variant so this doesn't silently wipe a Twitch auth-token cookie
  // set separately via the Twitch Settings tab (which merges into this same file).
  ytdlp.writeCookiesFilePreservingTwitchAuth(content);
  cookieCheck.clearLastResult();
  res.json({ ok: true, fileStatus: cookieCheck.getFileStatus() });
});

// Last stored check result (or null), so the page can show it without spending a request.
router.get('/cookies/check', (req, res) => {
  res.json({ result: cookieCheck.getLastResult() });
});

// Runs one real yt-dlp request against a public video and reports whether YouTube accepted
// the login and whether it bot-checked this server's IP. See services/cookieCheck.js.
router.post('/cookies/check', async (req, res) => {
  try {
    res.json({ result: await cookieCheck.checkYoutubeCookies() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Clears the whole cookies.txt, including any merged-in Twitch auth-token cookie — this is
// an explicit "remove everything" action, unlike the PUT above.
router.delete('/cookies', (req, res) => {
  if (fs.existsSync(COOKIES_FILE)) fs.unlinkSync(COOKIES_FILE);
  cookieCheck.clearLastResult();
  res.json({ ok: true });
});

// Removes only the YouTube/Google login from cookies.txt; other sites' cookies stay.
router.delete('/cookies/youtube', (req, res) => {
  const { removed, remaining } = removeYoutubeCookies();
  cookieCheck.clearLastResult();
  res.json({ ok: true, removed, configured: remaining, fileStatus: cookieCheck.getFileStatus() });
});

// Reddit and Twitter/X cookies live in their own files (see SITE_COOKIES) so uploading one
// never replaces the shared cookies.txt above.
function siteParam(req, res) {
  const { site } = req.params;
  if (!Object.prototype.hasOwnProperty.call(SITE_COOKIES, site)) {
    res.status(404).json({ error: `Unknown cookie site: ${site}` });
    return null;
  }
  return site;
}

router.get('/cookies/sites', (req, res) => {
  res.json(Object.fromEntries(Object.entries(SITE_COOKIES).map(([site, spec]) => [
    site, { label: spec.label, domains: spec.domains, ...siteCookiesStatus(site) },
  ])));
});

router.put('/cookies/sites/:site', (req, res) => {
  const site = siteParam(req, res);
  if (!site) return;
  const { content } = req.body || {};
  if (!content || typeof content !== 'string' || !content.trim()) {
    return res.status(400).json({ error: 'cookies.txt content is required' });
  }
  try {
    res.json({ ok: true, ...writeSiteCookies(site, content) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.delete('/cookies/sites/:site', (req, res) => {
  const site = siteParam(req, res);
  if (!site) return;
  clearSiteCookies(site);
  res.json({ ok: true });
});

router.get('/ytdlp/version', async (req, res) => {
  try {
    res.json(await ytdlp.getVersions());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function hasActiveDownloads() {
  if (queue.getActiveCount && queue.getActiveCount() > 0) return true;
  const row = db.prepare("SELECT COUNT(*) AS count FROM downloads WHERE status = 'downloading'").get();
  return !!(row && row.count > 0);
}

// Upgrades yt-dlp via pip. `channel` picks stable (latest release) or nightly (pre-release
// master builds); see ytdlp.updateYtdlp for how that maps to the pip invocation.
router.post('/ytdlp/update', async (req, res) => {
  const channel = req.body && req.body.channel === 'nightly' ? 'nightly' : 'stable';
  if (hasActiveDownloads()) {
    return res.status(409).json({ error: 'Cannot update yt-dlp while downloads are active. Please wait for them to complete.' });
  }
  try {
    // The update action is authoritative too. This closes the race where the user changes
    // the select and immediately clicks Update before the separate settings PUT completes.
    saveSetting('ytdlpChannel', channel);
    await ytdlp.updateYtdlp(channel);
    res.json({ ok: true, ...(await ytdlp.getVersions()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/ffmpeg/update', async (req, res) => {
  if (hasActiveDownloads()) {
    return res.status(409).json({ error: 'Cannot update FFmpeg while downloads are active. Please wait for them to complete.' });
  }
  try {
    const versions = await ytdlp.updateFfmpeg();
    res.json({ ok: true, ...versions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/quickjs/update', async (req, res) => {
  if (hasActiveDownloads()) {
    return res.status(409).json({ error: 'Cannot update QuickJS while downloads are active. Please wait for them to complete.' });
  }
  try {
    const versions = await ytdlp.updateQuickjs();
    res.json({ ok: true, ...versions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Installs Deno if it's missing, otherwise replaces it with the latest release.
router.post('/deno/update', async (req, res) => {
  if (hasActiveDownloads()) {
    return res.status(409).json({ error: 'Cannot update Deno while downloads are active. Please wait for them to complete.' });
  }
  try {
    const versions = await ytdlp.updateDeno();
    res.json({ ok: true, ...versions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The effective global filename template plus the built-in presets the Settings page offers.
router.get('/output-template', (req, res) => {
  res.json({
    template: outputTemplate.getGlobalTemplate(),
    defaultTemplate: outputTemplate.DEFAULT_TEMPLATE,
    presets: outputTemplate.PRESETS,
    // The folder saved in Settings (blank = use the default) and where videos actually go.
    videoFolder: outputTemplate.getVideoFolderSetting(),
    videoDir: outputTemplate.getVideoDir(),
    defaultVideoDir: ytdlp.VIDEO_DIR,
  });
});

router.get('/', (req, res) => {
  const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${[...ALLOWED_SETTINGS_KEYS].map(() => '?').join(', ')})`)
    .all(...ALLOWED_SETTINGS_KEYS);
  const settings = {};
  for (const r of rows) settings[r.key] = r.value;
  settings.ytdlpChannel = settings.ytdlpChannel === 'nightly' ? 'nightly' : 'stable';
  settings.default_live_chunk_mins = parseInt(settings.default_live_chunk_mins || '0', 10);
  // The effective value, which falls back to the MAX_CONCURRENT_DOWNLOADS env var.
  settings.max_concurrent_downloads = queue.getMaxConcurrent();
  settings.download_limit_rate = settings.download_limit_rate || '';
  settings.download_sleep_interval = parseInt(settings.download_sleep_interval || '0', 10) || 0;
  settings.impersonate_target = settings.impersonate_target || '';
  settings.solverr_proxy_mode = solverrProxy.MODES.has(settings.solverr_proxy_mode) ? settings.solverr_proxy_mode : 'auto';
  // The password never leaves the server; PUT accepts the mask back and keeps the stored one.
  settings.solverr_proxy_url = solverrProxy.maskProxyUrl(settings.solverr_proxy_url || '');
  settings.pot_provider_mode = poToken.MODES.has(settings.pot_provider_mode) ? settings.pot_provider_mode : 'off';
  settings.pot_provider_url = settings.pot_provider_url || '';
  settings.schedule_enabled = settings.schedule_enabled === '1' ? '1' : '0';
  settings.schedule_start = /^\d{2}:\d{2}$/.test(settings.schedule_start || '') ? settings.schedule_start : '23:00';
  settings.schedule_end = /^\d{2}:\d{2}$/.test(settings.schedule_end || '') ? settings.schedule_end : '07:00';
  settings.schedule_mode = settings.schedule_mode === 'limit' ? 'limit' : 'pause';
  settings.schedule_limit_rate = settings.schedule_limit_rate || '2M';
  res.json(settings);
});

router.put('/', (req, res) => {
  const entries = Object.entries(req.body || {});
  const unknown = entries.filter(([key]) => !ALLOWED_SETTINGS_KEYS.has(key)).map(([key]) => key);
  if (unknown.length > 0) {
    return res.status(400).json({ error: `Unknown setting(s): ${unknown.join(', ')}` });
  }
  const invalidChannel = entries.some(([key, value]) => key === 'ytdlpChannel' && value !== 'stable' && value !== 'nightly');
  if (invalidChannel) {
    return res.status(400).json({ error: 'ytdlpChannel must be stable or nightly' });
  }
  const impersonate = entries.find(([key]) => key === 'impersonate_target');
  if (impersonate) {
    const val = String(impersonate[1] || '').trim().toLowerCase();
    const allowed = new Set(['', 'chrome', 'safari', 'firefox', 'edge', 'tor']);
    if (!allowed.has(val)) {
      return res.status(400).json({ error: 'impersonate_target must be chrome, safari, firefox, edge, tor, or empty' });
    }
    impersonate[1] = val;
  }
  // A blank template is stored as-is and means "use the built-in default".
  const template = entries.find(([key]) => key === 'output_template');
  if (template && String(template[1] || '').trim()) {
    const templateError = outputTemplate.validateTemplate(String(template[1]));
    if (templateError) return res.status(400).json({ error: templateError });
  }

  const videoFolder = entries.find(([key]) => key === 'video_folder');
  if (videoFolder) {
    // Blank (or null) is stored as '' and means "use the default video folder".
    videoFolder[1] = videoFolder[1] == null ? '' : String(videoFolder[1]).trim();
    const folderError = outputTemplate.validateVideoFolder(videoFolder[1]);
    if (folderError) return res.status(400).json({ error: folderError });
  }

  const musicFolder = entries.find(([key]) => key === 'music_folder');
  if (musicFolder) {
    musicFolder[1] = musicFolder[1] == null ? '' : String(musicFolder[1]).trim();
    const folderError = outputTemplate.validateVideoFolder(musicFolder[1]);
    if (folderError) return res.status(400).json({ error: folderError.replace('Video folder', 'Music folder') });
  }

  const musicFormat = entries.find(([key]) => key === 'music_format');
  if (musicFormat) {
    const fmt = String(musicFormat[1] || '').trim().toLowerCase();
    const allowedFormats = new Set(['mp3', 'm4a', 'flac', 'opus', 'ogg', 'wav']);
    if (!allowedFormats.has(fmt)) {
      return res.status(400).json({ error: 'music_format must be mp3, m4a, flac, opus, ogg, or wav' });
    }
    musicFormat[1] = fmt;
  }

  const musicQuality = entries.find(([key]) => key === 'music_quality');
  if (musicQuality) {
    const q = String(musicQuality[1] || '').trim();
    if (!/^(?:\d{2,3}k?|\d+)$/i.test(q)) {
      return res.status(400).json({ error: 'music_quality must be a valid bitrate/quality like 320k or 0' });
    }
    musicQuality[1] = q;
  }

  const liveChunkMins = entries.find(([key]) => key === 'default_live_chunk_mins');
  if (liveChunkMins) {
    const mins = Number(liveChunkMins[1]);
    if (!Number.isInteger(mins) || mins < 0 || mins > 1440) {
      return res.status(400).json({ error: 'default_live_chunk_mins must be a whole number from 0 to 1440' });
    }
  }

  const limitRate = entries.find(([key]) => key === 'download_limit_rate');
  if (limitRate) {
    limitRate[1] = String(limitRate[1] || '').trim();
    if (limitRate[1] && !/^\d+(?:\.\d+)?[KMGkmg]?$/.test(limitRate[1])) {
      return res.status(400).json({ error: 'download_limit_rate must be a valid rate like 5M, 10M, or 500K' });
    }
  }

  const sleepInterval = entries.find(([key]) => key === 'download_sleep_interval');
  if (sleepInterval) {
    const s = Number(sleepInterval[1]);
    if (!Number.isInteger(s) || s < 0 || s > 60) {
      return res.status(400).json({ error: 'download_sleep_interval must be a whole number from 0 to 60 seconds' });
    }
  }

  const proxyMode = entries.find(([key]) => key === 'solverr_proxy_mode');
  if (proxyMode && !solverrProxy.MODES.has(proxyMode[1])) {
    return res.status(400).json({ error: 'solverr_proxy_mode must be auto or off' });
  }

  // Blank means "use the SOLVERR_PROXY_URL env var" (or no proxy if that's unset too).
  const proxyUrl = entries.find(([key]) => key === 'solverr_proxy_url');
  if (proxyUrl) {
    proxyUrl[1] = proxyUrl[1] == null ? '' : String(proxyUrl[1]).trim();
    if (proxyUrl[1]) {
      const stored = db.prepare("SELECT value FROM settings WHERE key = 'solverr_proxy_url'").get();
      proxyUrl[1] = solverrProxy.unmaskProxyUrl(proxyUrl[1], stored && stored.value);
      const proxyError = solverrProxy.validateProxyUrl(proxyUrl[1]);
      if (proxyError) return res.status(400).json({ error: proxyError });
    }
  }

  const potMode = entries.find(([key]) => key === 'pot_provider_mode');
  if (potMode && !poToken.MODES.has(potMode[1])) {
    return res.status(400).json({ error: 'pot_provider_mode must be on or off' });
  }

  // Blank means "use BGUTIL_POT_URL, or http://bgutil-provider:4416".
  const potUrl = entries.find(([key]) => key === 'pot_provider_url');
  if (potUrl) {
    potUrl[1] = potUrl[1] == null ? '' : String(potUrl[1]).trim().replace(/\/+$/, '');
    const potError = potUrl[1] ? poToken.validateUrl(potUrl[1]) : null;
    if (potError) return res.status(400).json({ error: potError });
  }

  const concurrency = entries.find(([key]) => key === 'max_concurrent_downloads');
  if (concurrency) {
    const n = Number(concurrency[1]);
    if (!Number.isInteger(n) || n < 1 || n > queue.MAX_CONCURRENT_LIMIT) {
      return res.status(400).json({ error: `max_concurrent_downloads must be a whole number from 1 to ${queue.MAX_CONCURRENT_LIMIT}` });
    }
  }

  const schedEnabled = entries.find(([key]) => key === 'schedule_enabled');
  if (schedEnabled) {
    schedEnabled[1] = schedEnabled[1] === true || schedEnabled[1] === '1' || schedEnabled[1] === 1 ? '1' : '0';
  }
  for (const timeKey of ['schedule_start', 'schedule_end']) {
    const entry = entries.find(([key]) => key === timeKey);
    if (entry) {
      const val = String(entry[1] || '').trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(val)) {
        return res.status(400).json({ error: `${timeKey} must be HH:MM (24-hour)` });
      }
      entry[1] = val;
    }
  }
  const schedMode = entries.find(([key]) => key === 'schedule_mode');
  if (schedMode && schedMode[1] !== 'pause' && schedMode[1] !== 'limit') {
    return res.status(400).json({ error: 'schedule_mode must be pause or limit' });
  }
  const schedRate = entries.find(([key]) => key === 'schedule_limit_rate');
  if (schedRate) {
    schedRate[1] = String(schedRate[1] || '').trim();
    if (schedRate[1] && !/^\d+(?:\.\d+)?[KMGkmg]?$/.test(schedRate[1])) {
      return res.status(400).json({ error: 'schedule_limit_rate must be a valid rate like 2M or 500K' });
    }
  }

  const upsert = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const tx = db.transaction((rows) => {
    for (const [key, value] of rows) upsert.run(key, String(value));
  });
  tx(entries);
  // A higher limit or schedule change can start queued downloads right away.
  if (concurrency || schedEnabled || schedMode || entries.some(([k]) => k === 'schedule_start' || k === 'schedule_end')) {
    queue.processNext();
    queue.emitCounts?.();
  }
  if (proxyMode || proxyUrl) solverrProxy.check();
  // The last cookie test ran with the old PO-token setup, so its IP answer no longer applies.
  if (potMode || potUrl) cookieCheck.clearLastResult();
  res.json({ ok: true });
});

// PO-token provider status; pings the provider when the setting is on.
router.get('/po-token', async (req, res) => {
  res.json(await poToken.getStatus());
});

router.get('/solverr-proxy', (req, res) => {
  res.json(solverrProxy.getStatus());
});

// Re-probes the proxy now instead of waiting for the next periodic check.
router.post('/solverr-proxy/check', async (req, res) => {
  res.json(await solverrProxy.check());
});

router.get('/backup', (req, res) => {
  const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${[...ALLOWED_SETTINGS_KEYS].map(() => '?').join(', ')})`)
    .all(...ALLOWED_SETTINGS_KEYS);
  const settings = {};
  for (const r of rows) {
    if (r.key === 'solverr_proxy_url') continue;
    settings[r.key] = r.value;
  }

  const watches = db.prepare('SELECT * FROM watches ORDER BY id ASC').all().map((w) => {
    const copy = { ...w };
    delete copy.id;
    delete copy.jellyfin_playlist_id;
    delete copy.plex_playlist_id;
    delete copy.last_checked_at;
    delete copy.last_status;
    delete copy.last_error;
    return copy;
  });

  const linkgrabberWatches = db.prepare('SELECT * FROM linkgrabber_watches ORDER BY id ASC').all().map((w) => {
    const copy = { ...w };
    delete copy.id;
    delete copy.last_checked_at;
    delete copy.last_crawl_id;
    delete copy.last_new_count;
    delete copy.last_error;
    delete copy.last_max_page;
    return copy;
  });

  res.json({
    version: 1,
    exportedAt: new Date().toISOString(),
    settings,
    watches,
    linkgrabberWatches,
  });
});

router.post('/restore', (req, res) => {
  const backup = req.body;
  if (!backup || typeof backup !== 'object' || backup.version !== 1) {
    return res.status(400).json({ error: 'Invalid backup file (expected version 1 JSON)' });
  }

  const settingsObj = backup.settings && typeof backup.settings === 'object' ? backup.settings : {};
  const settingEntries = Object.entries(settingsObj)
    .filter(([key]) => ALLOWED_SETTINGS_KEYS.has(key) && key !== 'solverr_proxy_url');
  for (const [key, val] of settingEntries) {
    if (key === 'output_template' && String(val || '').trim()) {
      const err = outputTemplate.validateTemplate(String(val));
      if (err) return res.status(400).json({ error: `Invalid output_template in backup: ${err}` });
    }
    if ((key === 'video_folder' || key === 'music_folder') && val) {
      const err = outputTemplate.validateVideoFolder(String(val));
      if (err) return res.status(400).json({ error: `Invalid ${key} in backup: ${err}` });
    }
  }

  const watchesList = Array.isArray(backup.watches) ? backup.watches : [];
  const lgList = Array.isArray(backup.linkgrabberWatches) ? backup.linkgrabberWatches : [];

  let restoredSettings = 0;
  let restoredWatches = 0;
  let restoredLgWatches = 0;

  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const watchCols = new Set(db.prepare('PRAGMA table_info(watches)').all().map((c) => c.name));
  watchCols.delete('id');
  watchCols.delete('jellyfin_playlist_id');
  watchCols.delete('plex_playlist_id');
  watchCols.delete('last_checked_at');
  watchCols.delete('last_status');
  watchCols.delete('last_error');
  const existingWatch = db.prepare('SELECT id FROM watches WHERE url = ?');
  const lgCols = new Set(db.prepare('PRAGMA table_info(linkgrabber_watches)').all().map((c) => c.name));
  lgCols.delete('id');
  lgCols.delete('last_checked_at');
  lgCols.delete('last_crawl_id');
  lgCols.delete('last_new_count');
  lgCols.delete('last_error');
  lgCols.delete('last_max_page');
  const existingLg = db.prepare('SELECT id FROM linkgrabber_watches WHERE url = ?');

  db.transaction(() => {
    for (const [key, val] of settingEntries) {
      upsertSetting.run(key, String(val ?? ''));
      restoredSettings++;
    }
    for (const w of watchesList) {
      if (!w || typeof w.url !== 'string' || !/^https?:\/\//i.test(w.url.trim())) continue;
      if (existingWatch.get(w.url.trim())) continue;
      const entries = Object.entries(w).filter(([k, v]) => watchCols.has(k) && v !== undefined);
      if (entries.length === 0) continue;
      const colsSql = entries.map(([k]) => `"${k}"`).join(', ');
      const placeholders = entries.map(() => '?').join(', ');
      db.prepare(`INSERT INTO watches (${colsSql}) VALUES (${placeholders})`).run(...entries.map(([, v]) => v));
      restoredWatches++;
    }
    for (const lw of lgList) {
      if (!lw || typeof lw.url !== 'string' || !/^https?:\/\//i.test(lw.url.trim())) continue;
      if (existingLg.get(lw.url.trim())) continue;
      const entries = Object.entries(lw).filter(([k, v]) => lgCols.has(k) && v !== undefined);
      if (entries.length === 0) continue;
      const colsSql = entries.map(([k]) => `"${k}"`).join(', ');
      const placeholders = entries.map(() => '?').join(', ');
      db.prepare(`INSERT INTO linkgrabber_watches (${colsSql}) VALUES (${placeholders})`).run(...entries.map(([, v]) => v));
      restoredLgWatches++;
    }
  })();

  queue.processNext();
  queue.emitCounts?.();
  res.json({
    ok: true,
    restored: { settings: restoredSettings, watches: restoredWatches, linkgrabberWatches: restoredLgWatches },
  });
});

module.exports = router;
