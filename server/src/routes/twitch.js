const express = require('express');
const queue = require('../services/queue');
const ytdlp = require('../services/ytdlp');
const db = require('../db');
const { requireAuth } = require('../auth');

const router = express.Router();
router.use(requireAuth);

function cleanChannelName(input) {
  if (!input) return '';
  let str = String(input).trim();
  str = str.replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '');
  str = str.replace(/^\/+|\/+$/g, '');
  str = str.replace(/^@/, '');
  const parts = str.split('/');
  return parts[0] || '';
}

// Shared by /channel/:channel (live stream formats) and /vod-info (VOD formats) — both were
// mapping yt-dlp's raw format list to this shape independently.
function mapFormats(formats) {
  return (formats || []).map((f) => ({
    format_id: f.format_id,
    resolution: f.resolution || (f.height ? `${f.height}p` : null),
    height: f.height,
    fps: f.fps,
    vcodec: f.vcodec,
    tbr: f.tbr,
    note: f.format_note,
  }));
}

// Check channel live status and fetch recent VODs
router.get('/channel/:channel', async (req, res) => {
  const channel = cleanChannelName(req.params.channel);
  if (!channel) return res.status(400).json({ error: 'Channel name is required' });

  const channelUrl = `https://www.twitch.tv/${channel}`;
  let live;
  let streamInfo = null;

  try {
    const info = await ytdlp.getInfo(channelUrl);
    live = true;
    const formats = mapFormats(info.formats);

    const bestVideo = (info.formats || [])
      .filter((f) => f.vcodec && f.vcodec !== 'none')
      .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.fps || 0) - (a.fps || 0))[0];

    streamInfo = {
      id: info.id,
      title: info.title || `${channel} (Live Stream)`,
      uploader: info.uploader || channel,
      thumbnail: info.thumbnail,
      viewCount: info.view_count || null,
      formats,
      highestQuality: bestVideo ? `${bestVideo.height}p${bestVideo.fps > 30 ? bestVideo.fps : ''}` : 'Source',
      url: channelUrl,
    };
  } catch (err) {
    live = false;
  }

  // Fetch recent VODs
  let vods;
  try {
    const vodsPlaylist = await ytdlp.getInfo(`https://www.twitch.tv/${channel}/videos`, { flatPlaylist: true });
    vods = (vodsPlaylist.entries || []).slice(0, 24).map((v) => {
      const rawId = String(v.id || '').replace(/^v/, '');
      return {
        id: v.id,
        rawId,
        title: v.title || 'Untitled Broadcast',
        duration: v.duration || null,
        url: v.url || `https://www.twitch.tv/videos/${rawId}`,
        thumbnail: v.thumbnail || (v.thumbnails && v.thumbnails[0]?.url) || null,
        uploader: v.uploader || channel,
      };
    });
  } catch (_) {
    vods = [];
  }

  res.json({
    channel,
    live,
    channelUrl,
    stream: streamInfo,
    vods,
  });
});

// Fetch info for a specific VOD
router.get('/vod-info', async (req, res) => {
  const { url } = req.query || {};
  if (!url) return res.status(400).json({ error: 'url query parameter is required' });

  try {
    const info = await ytdlp.getInfo(url);
    const formats = mapFormats(info.formats);

    res.json({
      id: info.id,
      title: info.title,
      duration: info.duration,
      uploader: info.uploader,
      thumbnail: info.thumbnail,
      formats,
      url,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Enqueue a Twitch live stream or VOD download with specialized options
router.post('/download', async (req, res) => {
  const {
    url,
    channel,
    isLive = false,
    waitForLive = false,
    liveFromStart = false,
    waitInterval = 15,
    quality = '',
    container = 'mp4',
    twitchChat = false,
    hlsUseMpegts = true,
    downloadSections = '',
    audioOnly = false,
    splitLiveChunks = false,
    liveChunkDuration = 0,
  } = req.body || {};

  if ((url !== undefined && url !== null && typeof url !== 'string')
    || (channel !== undefined && channel !== null && typeof channel !== 'string')) {
    return res.status(400).json({ error: 'url and channel must be strings' });
  }
  let targetUrl = ytdlp.normalizeUrl(url || '');
  const channelName = cleanChannelName(channel);
  if (!targetUrl && channelName) {
    targetUrl = `https://www.twitch.tv/${channelName}`;
  }

  if (!targetUrl) {
    return res.status(400).json({ error: 'URL or channel is required' });
  }
  // Same "*start-end" time form as the main download route; anything else would reach
  // yt-dlp as a chapter-title regex and quietly download nothing useful.
  const section = ytdlp.normalizeDownloadSection(downloadSections);
  if (section === null) {
    return res.status(400).json({ error: 'Invalid trim section format (expected start-end, e.g. 00:01:00-00:03:30)' });
  }
  // Fail fast like POST /api/downloads instead of queueing a job that fails minutes later.
  try {
    await ytdlp.assertPublicUrlResolved(targetUrl);
  } catch (e) {
    return res.status(400).json({ error: `${e.message}: ${targetUrl}` });
  }

  const chunkMins = splitLiveChunks ? (parseInt(liveChunkDuration, 10) || 0) : 0;
  // Auth (if configured) rides the shared cookies.txt via setTwitchAuthCookie — see
  // ytdlp.js — so there's no per-request token to thread through here anymore.
  const optionsJson = {
    isLive: !!isLive,
    waitForLive: !!waitForLive,
    // Record the broadcast from its start rather than from now (ignored when not live).
    liveFromStart: !!isLive && !waitForLive && !!liveFromStart,
    waitInterval: parseInt(waitInterval, 10) || 15,
    twitchChat: !!twitchChat,
    hlsUseMpegts: hlsUseMpegts !== false,
    downloadSections: section || null,
    isTwitch: true,
    splitLiveChunks: !!splitLiveChunks && chunkMins > 0,
    liveChunkDuration: chunkMins,
  };

  const id = queue.enqueue(targetUrl, {
    quality,
    container,
    audioOnly: !!audioOnly,
    isLive: !!isLive,
    liveChunkMins: chunkMins,
    optionsJson,
  });

  res.json({ id, ok: true });
});

// Stop a live recording gracefully (saves stream up to this point)
router.post('/stop/:id', (req, res) => {
  const stopped = queue.stopJob(req.params.id);
  res.json({ ok: true, stopped });
});

// Get Twitch Settings (client ID, plus whether an auth token cookie is configured — never
// the token itself; it now lives only as a cookie in cookies.txt, see ytdlp.js).
router.get('/settings', (req, res) => {
  const clientRow = db.prepare("SELECT value FROM settings WHERE key = 'twitch_client_id'").get();
  res.json({
    authTokenConfigured: ytdlp.hasTwitchAuthCookie(),
    authTokenMasked: ytdlp.getTwitchAuthTokenMasked(),
    clientId: clientRow ? clientRow.value : '',
  });
});

// Save Twitch Settings. authToken is only written when the field is present in the body at
// all (the client only includes it when the user actually typed a new value) — omitting it
// leaves the existing cookie untouched; sending '' explicitly clears it.
router.post('/settings', (req, res) => {
  const { authToken, clientId } = req.body || {};
  if (authToken !== undefined) {
    if (typeof authToken !== 'string') return res.status(400).json({ error: 'authToken must be a string' });
    if (/[\r\n\t\0]/.test(authToken)) return res.status(400).json({ error: 'authToken must not contain control characters' });
    ytdlp.setTwitchAuthCookie(authToken.trim());
  }
  if (clientId !== undefined) {
    if (typeof clientId !== 'string') return res.status(400).json({ error: 'clientId must be a string' });
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('twitch_client_id', ?)").run(clientId.trim());
  }
  res.json({ ok: true });
});

// List active Twitch recordings and all Twitch jobs
router.get('/jobs', (req, res) => {
  // Newest 200, without the per-job log and command line (fetched per job via /downloads/:id/log).
  const jobs = db
    .prepare(
      `SELECT ${queue.listColumns()} FROM downloads WHERE is_live = 1 OR url LIKE '%twitch.tv%' ORDER BY created_at DESC LIMIT 200`
    )
    .all();
  res.json(jobs);
});

module.exports = router;
