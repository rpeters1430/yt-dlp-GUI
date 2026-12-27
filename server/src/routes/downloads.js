const express = require('express');
const db = require('../db');
const queue = require('../services/queue');
const history = require('../services/history');
const ytdlp = require('../services/ytdlp');
const siteProfiles = require('../services/siteProfiles');
const { requireAuth } = require('../auth');

const router = express.Router();
router.use(requireAuth);
const PLAYLIST_PREVIEW_SIZE = 50;

// Search YouTube with yt-dlp's existing flat search extractor. Keep this bounded: searching
// is a discovery tool, not an unbounded scraper, and results are annotated from local history.
router.get('/youtube/search', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!query) return res.json({ results: [] });
  if (query.length > 200) return res.status(400).json({ error: 'Search query must be 200 characters or fewer' });

  try {
    const results = await ytdlp.searchYouTube(query, 10);
    const ids = results.map((item) => item.id).filter(Boolean);
    const existing = ids.length
      ? db.prepare(`SELECT video_id, status FROM downloads WHERE video_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC`).all(...ids)
      : [];
    const statusById = new Map();
    for (const row of existing) {
      if (!statusById.has(row.video_id) || row.status === 'completed') statusById.set(row.video_id, row.status);
    }
    res.set('Cache-Control', 'no-store');
    res.json({ results: results.map((item) => ({ ...item, downloadStatus: statusById.get(item.id) || null })) });
  } catch (err) {
    console.error('[youtube:search] Error:', err.message);
    res.status(502).json({ error: err.message || 'YouTube search failed' });
  }
});

// Fetch metadata/formats for a URL before download, supporting both single videos and playlists.
router.post('/info', async (req, res) => {
  const { url: rawUrl, analyzeId: rawAnalyzeId } = req.body || {};
  if (!rawUrl) return res.status(400).json({ error: 'url is required' });
  // The client picks an id per Analyze and listens for 'analyze:progress' events carrying it,
  // so it can show what yt-dlp is doing while this request is still open.
  const analyzeId = typeof rawAnalyzeId === 'string' && /^[\w-]{1,64}$/.test(rawAnalyzeId) ? rawAnalyzeId : null;
  const report = analyzeId
    ? (stage) => queue.broadcast('analyze:progress', { id: analyzeId, at: Date.now(), ...stage })
    : null;
  let url = ytdlp.normalizeUrl(rawUrl);
  try {
    if (report) report({ source: 'app', message: 'Resolving link' });
    url = await ytdlp.resolveShareUrl(url);
    // Fetch one extra entry to tell whether a preview without a reported total was capped.
    let playlistEnd = ytdlp.isPlaylistUrl(url) ? PLAYLIST_PREVIEW_SIZE + 1 : null;
    let info = await ytdlp.getInfo(url, { flatPlaylist: true, playlistEnd, resolveShare: false, reuseRecent: true, interactive: true, onProgress: report });

    // A flat probe already extracts ordinary videos fully. Only a bare reference needs
    // another probe, whose result may itself be a playlist.
    if (info._type === 'url' || info._type === 'url_transparent') {
      playlistEnd = null;
      info = await ytdlp.getInfo(info.url || url, { flatPlaylist: false, interactive: true, onProgress: report });
    }
    const isPlaylist = info._type === 'playlist' || Array.isArray(info.entries);

    if (isPlaylist) {
      const rawEntries = info.entries || [];
      const entries = rawEntries.slice(0, PLAYLIST_PREVIEW_SIZE).flatMap((entry, idx) => entry ? [{
        index: idx + 1,
        id: entry.id,
        title: entry.title,
        url: entry.url || entry.webpage_url || (entry.id ? `https://www.youtube.com/watch?v=${entry.id}` : null),
        duration: entry.duration,
        thumbnail: entry.thumbnail || (entry.thumbnails && entry.thumbnails[0] ? entry.thumbnails[0].url : null),
      }] : []);

      return res.json({
        isPlaylist: true,
        title: info.title || 'Playlist',
        uploader: info.uploader || info.channel || null,
        videoCount: info.playlist_count ?? rawEntries.length,
        videoCountIsLowerBound: info.playlist_count == null && playlistEnd !== null && rawEntries.length >= playlistEnd,
        thumbnail: info.thumbnail || (entries[0] ? entries[0].thumbnail : null),
        extractor: info.extractor || 'youtube:playlist',
        capabilities: siteProfiles.getCapabilities(info, url),
        entries,
      });
    }

    if (report) report({ source: 'app', message: 'Reading formats' });

    const heights = [...new Set((info.formats || []).map((f) => f.height).filter(Boolean))].sort((a, b) => b - a);
    const bestVideo = (info.formats || [])
      .filter((f) => f.vcodec && f.vcodec !== 'none')
      .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.fps || 0) - (a.fps || 0))[0];

    let highestQuality = 'Best available';
    if (bestVideo && bestVideo.height) {
      const fps = bestVideo.fps && bestVideo.fps > 30 ? ` ${bestVideo.fps}fps` : '';
      if (bestVideo.height >= 2160) highestQuality = `4K (${bestVideo.height}p${fps})`;
      else if (bestVideo.height >= 1440) highestQuality = `1440p (2K${fps})`;
      else if (bestVideo.height >= 1080) highestQuality = `1080p (Full HD${fps})`;
      else if (bestVideo.height >= 720) highestQuality = `720p (HD${fps})`;
      else highestQuality = `${bestVideo.height}p${fps}`;
    }

    const formats = (info.formats || []).map((f) => ({
      format_id: f.format_id,
      ext: f.ext,
      resolution: f.resolution || (f.height ? `${f.height}p` : null),
      height: f.height,
      fps: f.fps,
      note: f.format_note,
      filesize: f.filesize || f.filesize_approx || null,
      vcodec: f.vcodec,
      acodec: f.acodec,
    }));

    // live_status comes straight from yt-dlp: 'is_live' (broadcasting now), 'is_upcoming'
    // (scheduled but not started — has no formats yet), 'was_live'/'post_live' (a finished
    // broadcast now served as a VOD — downloads like any normal video), or unset/'not_live'.
    const liveStatus = info.live_status || (info.is_live ? 'is_live' : null);
    // getInfo tolerates "no formats" so scheduled broadcasts can be probed; anything else
    // without formats (geo-blocked, removed, …) still can't be downloaded.
    if (heights.length === 0 && !(info.formats || []).length && liveStatus !== 'is_upcoming') {
      const warnings = info.ytdlpWarnings || [];
      console.warn(`[ytdlp:info] No formats for ${url} (extractor=${info.extractor || '?'}, live_status=${liveStatus || 'none'})`
        + (warnings.length ? `:\n  ${warnings.join('\n  ')}` : ''));
      // The last yt-dlp warning is usually the actual reason (JS challenge, PO token, bot check…).
      const reason = warnings.length ? `: ${warnings[warnings.length - 1].replace(/^(WARNING|ERROR):\s*/, '')}` : '';
      return res.status(502).json({ error: `No downloadable formats found for this link${reason}` });
    }

    res.json({
      isPlaylist: false,
      id: info.id || null,
      title: info.title,
      uploader: info.uploader || info.channel || null,
      duration: info.duration,
      thumbnail: info.thumbnail || (info.thumbnails && info.thumbnails.length ? info.thumbnails[info.thumbnails.length - 1].url : null),
      viewCount: info.view_count || null,
      extractor: info.extractor || null,
      // What this link supports (site features + what the probe found); drives which
      // download options the UI offers. The queue re-derives it at download time too.
      capabilities: siteProfiles.getCapabilities(info, url),
      highestQuality,
      resolutions: heights.map((h) => ({
        height: h,
        label: h >= 2160 ? `4K (${h}p)` : h >= 1440 ? `1440p (${h}p)` : h >= 1080 ? `1080p (${h}p)` : `${h}p`,
      })),
      formats,
      chapters: Array.isArray(info.chapters) ? info.chapters.map((c) => ({
        title: c.title || '',
        start_time: c.start_time ?? 0,
        end_time: c.end_time ?? null,
      })) : [],
      isLive: liveStatus === 'is_live',
      liveStatus,
      liveViewers: info.concurrent_view_count || null,
      releaseTimestamp: info.release_timestamp || null,
    });
  } catch (err) {
    // A live page (e.g. tiktok.com/@user/live) whose owner isn't broadcasting right now.
    // Offer it like a scheduled stream so it can be queued to record once they go live.
    if (ytdlp.isNotLiveError(err.message)) {
      const { extractor, channel } = ytdlp.parseNotLiveError(err.message);
      const name = channel ? (/^tiktok/i.test(extractor || '') ? `@${channel}` : channel) : null;
      return res.json({
        isPlaylist: false,
        title: name ? `${name} (offline)` : 'Channel offline',
        uploader: name,
        duration: null,
        thumbnail: null,
        viewCount: null,
        extractor,
        capabilities: { ...siteProfiles.capabilitiesFromUrl(url, extractor), liveStatus: 'is_upcoming' },
        highestQuality: null,
        resolutions: [],
        formats: [],
        isLive: false,
        liveStatus: 'is_upcoming',
        offline: true,
        liveViewers: null,
        releaseTimestamp: null,
      });
    }
    console.warn(`[ytdlp:info] Analyze failed (${url}): ${err.message}`);
    res.status(502).json({ error: err.message });
  }
});

// Accepts either a single URL or newline-separated multiple URLs.
router.post('/', async (req, res) => {
  const {
    urls,
    url,
    formatSelector,
    audioOnly,
    quality,
    container,
    subtitles,
    subLangs,
    embedThumbnail,
    embedMetadata,
    embedChapters,
    sponsorblockRemove,
    isLive,
    liveFromStart,
    waitForLive,
    waitInterval,
    splitLiveChunks,
    liveChunkDuration,
    downloadSections,
  } = req.body || {};
  // `urls` must be an array; a bare string (or object) would otherwise crash on .map below.
  if (urls !== undefined && urls !== null && !Array.isArray(urls)) {
    return res.status(400).json({ error: 'urls must be an array of links' });
  }
  const list = urls ? urls : url ? [url] : [];
  const trimmed = list.filter((u) => typeof u === 'string').map(ytdlp.normalizeUrl).filter(Boolean);

  if (trimmed.length === 0) return res.status(400).json({ error: 'At least one URL is required' });
  const MAX_URLS_PER_REQUEST = 100;
  if (trimmed.length > MAX_URLS_PER_REQUEST) {
    return res.status(400).json({ error: `Too many URLs in one request (max ${MAX_URLS_PER_REQUEST})` });
  }
  // Expand share/short links (e.g. Reddit /s/ links) up front so the stored job URL is the
  // canonical one yt-dlp's site extractor recognizes. Non-share URLs pass through untouched.
  const cleaned = await Promise.all(trimmed.map((u) => ytdlp.resolveShareUrl(u)));
  // Fails fast here for immediate feedback; getInfo/download would reject the same URLs
  // anyway once the job actually runs, but that's a queued failure minutes later instead.
  for (const u of cleaned) {
    try {
      await ytdlp.assertPublicUrlResolved(u);
    } catch (e) {
      return res.status(400).json({ error: `${e.message}: ${u}` });
    }
  }

  const normalizedSection = ytdlp.normalizeDownloadSection(downloadSections);
  if (normalizedSection === null) {
    return res.status(400).json({ error: 'Invalid trim section format (expected start-end, e.g. 00:01:00-00:03:30)' });
  }

  const chunkMins = splitLiveChunks ? (parseInt(liveChunkDuration, 10) || 0) : 0;
  const optionsJson = {
    embedThumbnail: !!embedThumbnail,
    embedMetadata: !!embedMetadata,
    embedChapters: !!embedChapters,
    sponsorblockRemove: sponsorblockRemove || '',
    liveFromStart: !!liveFromStart,
    waitForLive: !!waitForLive,
    waitInterval: parseInt(waitInterval, 10) || 15,
    splitLiveChunks: !!splitLiveChunks && chunkMins > 0,
    liveChunkDuration: chunkMins,
    ...(normalizedSection ? { downloadSections: normalizedSection } : {}),
  };

  const ids = cleaned.map((u) =>
    queue.enqueue(u, {
      formatSelector, audioOnly, quality, container, subtitles, subLangs,
      isLive: !!isLive || !!waitForLive,
      liveChunkMins: chunkMins,
      optionsJson,
    })
  );
  res.json({ ids });
});

// Stops a running download/recording gracefully — the process is sent SIGINT so yt-dlp/ffmpeg
// finalize the output file, and the job goes on to a normal 'completed' state (see queue.js)
// instead of being removed. This is the "Stop recording" action for an indefinite live
// capture; use DELETE /:id instead to abandon a job and remove it from the list entirely.
router.post('/:id/stop', (req, res) => {
  const stopped = queue.stopJob(req.params.id);
  res.json({ ok: true, stopped });
});

// Active jobs plus the newest `limit` finished ones (default 200); `?active=1` for active only.
router.get('/', (req, res) => {
  const activeOnly = req.query.active === '1' || req.query.active === 'true';
  res.json(queue.listJobs({ limit: req.query.limit, activeOnly }));
});

// Paged search over the whole history: ?status=failed&q=text&limit=50&offset=0 -> { jobs, total }
router.get('/history', (req, res) => {
  const { status, q, limit, offset, category } = req.query;
  res.json(queue.searchJobs({ status, q, limit, offset, category }));
});

router.get('/stats', (req, res) => {
  res.json(queue.getStatusCounts());
});

router.get('/:id/log', (req, res) => {
  const row = queue.getJobLog(req.params.id);
  if (!row) return res.status(404).json({ error: 'Download not found' });
  res.json(row);
});

router.post('/clear-failed', (req, res) => {
  res.json({ removed: queue.clearFailedJobs() });
});

// Clears History by status: failed and auto-deleted entries are removed, completed ones are
// hidden (their files, Library entries and podcast episodes stay). olderThanDays 0 = all.
router.post('/clear-history', (req, res) => {
  const { statuses, olderThanDays } = req.body || {};
  const list = Array.isArray(statuses) ? statuses : [];
  if (list.length === 0 || list.some((s) => !history.CLEARABLE_STATUSES.includes(s))) {
    return res.status(400).json({ error: `statuses must list any of: ${history.CLEARABLE_STATUSES.join(', ')}` });
  }
  const days = olderThanDays === undefined || olderThanDays === null || olderThanDays === '' ? 0 : Number(olderThanDays);
  if (!Number.isInteger(days) || days < 0 || days > 3650) {
    return res.status(400).json({ error: 'olderThanDays must be a whole number of days from 0 to 3650' });
  }
  res.json(history.clearHistory({ statuses: list, olderThanDays: days }));
});

router.post('/retry-failed', (req, res) => {
  const { transientOnly, category } = req.body || {};
  res.json({ retried: queue.retryFailedJobs({ transientOnly: !!transientOnly, category: category || null }) });
});

router.post('/bulk', (req, res) => {
  const { ids, action, deleteFile } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  if (ids.length > 200) {
    return res.status(400).json({ error: 'Too many items (max 200)' });
  }
  if (!['delete', 'retry', 'protect', 'unprotect'].includes(action)) {
    return res.status(400).json({ error: 'action must be delete, retry, protect, or unprotect' });
  }
  const cleanIds = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))];
  let affected = 0;

  if (action === 'delete') {
    for (const id of cleanIds) {
      if (queue.removeJob(id, { deleteFile: !!deleteFile })) affected++;
    }
  } else if (action === 'retry') {
    for (const id of cleanIds) {
      if (queue.retryJob(id)) affected++;
    }
  } else {
    const flag = action === 'protect' ? 1 : 0;
    const stmt = db.prepare('UPDATE downloads SET protected = ? WHERE id = ?');
    for (const id of cleanIds) {
      const info = stmt.run(flag, id);
      if (info.changes > 0) {
        affected++;
        queue.announceJob(id);
      }
    }
  }
  res.json({ ok: true, affected });
});

router.post('/pause', (req, res) => {
  res.json({ ok: true, paused: queue.pauseQueue() });
});

router.post('/resume', (req, res) => {
  res.json({ ok: true, paused: queue.resumeQueue() });
});

router.post('/:id/prioritize', (req, res) => {
  const job = queue.getJobSummary(req.params.id);
  if (!job) return res.status(404).json({ error: 'Download not found' });
  if (!queue.prioritizeJob(job.id)) return res.status(409).json({ error: 'Only a queued download can be prioritized' });
  res.json(queue.getJobSummary(job.id));
});

// Which of these links were already downloaded: body { items: [{ url, id?, extractor? }] }
// -> { duplicates: { [url]: { id, title, completedAt } } }.
router.post('/check-duplicates', (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items)) return res.status(400).json({ error: 'items must be an array' });
  if (items.length > 200) return res.status(400).json({ error: 'Too many links (max 200)' });
  const valid = items.filter((it) => it && typeof it.url === 'string' && it.url.trim());
  const normalized = valid.map((it) => ({ ...it, url: ytdlp.normalizeUrl(it.url) }));
  const found = queue.findCompletedDuplicates(normalized);
  // Answer under the URL the client sent, which may lack the https:// the lookup added.
  const duplicates = {};
  valid.forEach((it, i) => {
    const match = found[normalized[i].url];
    if (match) duplicates[it.url] = match;
  });
  res.json({ duplicates });
});

router.post('/:id/retry', (req, res) => {
  const job = queue.getJobSummary(req.params.id);
  if (!job) return res.status(404).json({ error: 'Download not found' });
  if (!queue.retryJob(job.id)) return res.status(409).json({ error: 'Only a failed download can be retried' });
  res.json(queue.getJobSummary(job.id));
});

router.delete('/:id', (req, res) => {
  // Idempotent: removing a row that's already gone (e.g. from another tab) is still ok.
  const deleteFile = req.query.deleteFile === '1' || req.query.deleteFile === 'true';
  queue.removeJob(req.params.id, { deleteFile });
  res.json({ ok: true });
});

// Protects (or un-protects) a single download from the nightly auto-delete job — see
// services/cleanup.js. Purely a flag; never touches the file itself.
router.patch('/:id/protect', (req, res) => {
  const download = db.prepare('SELECT id, protected FROM downloads WHERE id = ?').get(req.params.id);
  if (!download) return res.status(404).json({ error: 'Download not found' });

  const { protected: protectedFlag } = req.body || {};
  const next = protectedFlag !== undefined ? (protectedFlag ? 1 : 0) : (download.protected ? 0 : 1);
  db.prepare('UPDATE downloads SET protected = ? WHERE id = ?').run(next, download.id);

  queue.announceJob(download.id);
  res.json(queue.getJobSummary(download.id));
});

module.exports = router;
