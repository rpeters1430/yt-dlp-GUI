const express = require('express');
const path = require('path');
const rateLimit = require('express-rate-limit').rateLimit;
const db = require('../db');
const { requireAuth } = require('../auth');
const podcasts = require('../services/podcasts');

const router = express.Router();

// Feeds are fetched by podcast apps that can't sign in, so the token in the URL is the only
// credential: throttle wrong guesses like the Lidarr API key (successful polls don't count).
const tokenLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode < 400 && !res.locals?.authFailed,
  message: { error: 'Too many failed attempts. Try again later.' },
});

function requestBaseUrl(req) {
  const configured = podcasts.getPublicBaseUrl();
  if (configured) return configured;
  // req.protocol honours X-Forwarded-Proto only with TRUST_PROXY set, as it should.
  return `${req.protocol}://${req.get('host')}`;
}

function authorizeToken(req, res, watchId) {
  if (podcasts.tokenMatches(req.params.token, watchId)) return true;
  res.locals.authFailed = true;
  res.status(404).type('text/plain').send('Not found');
  return false;
}

// GET /api/podcasts/feed/:token/:watchId.xml — the RSS feed of one podcast Watch.
router.get('/feed/:token/:feed', tokenLimiter, (req, res) => {
  const m = /^(\d+)\.xml$/.exec(req.params.feed);
  if (!authorizeToken(req, res, m ? m[1] : null)) return;
  const watch = m ? podcasts.getPodcastWatch(Number(m[1])) : null;
  if (!watch) return res.status(404).type('text/plain').send('Not found');
  const xml = podcasts.buildFeedXml({
    watch,
    episodes: podcasts.listEpisodes(watch.id),
    baseUrl: requestBaseUrl(req),
    token: req.params.token,
  });
  res.set('Cache-Control', 'private, max-age=300');
  res.type('application/rss+xml; charset=utf-8').send(xml);
});

// GET /api/podcasts/feed/:token/:watchId/:downloadId.mp3 — one episode, with Range support so
// apps can stream and seek. Only files of that podcast Watch are reachable this way.
router.get('/feed/:token/:watchId/:episode', tokenLimiter, (req, res) => {
  if (!authorizeToken(req, res, req.params.watchId)) return;
  const watch = /^\d+$/.test(req.params.watchId) ? podcasts.getPodcastWatch(Number(req.params.watchId)) : null;
  const downloadId = String(req.params.episode).replace(/\.[a-z0-9]{1,5}$/i, '');
  const row = watch ? db.prepare(`
    SELECT filepath FROM downloads
    WHERE id = ? AND watch_id = ? AND status = 'completed' AND filepath IS NOT NULL
  `).get(downloadId, watch.id) : null;
  if (!row) return res.status(404).type('text/plain').send('Not found');
  res.sendFile(path.resolve(row.filepath), {
    dotfiles: 'allow',
    headers: { 'Cache-Control': 'private, max-age=86400', 'Content-Type': podcasts.mimeType(row.filepath) },
  }, (err) => {
    if (err && !res.headersSent) res.status(404).type('text/plain').send('Not found');
  });
});

// Everything below is for the signed-in UI.
router.get('/', requireAuth, (req, res) => {
  res.json({
    publicUrl: podcasts.getPublicBaseUrl(),
    podcasts: podcasts.listPodcastWatches().map((w) => ({
      id: w.id,
      name: w.name || w.channel_name || `Podcast ${w.id}`,
      thumbnail: w.thumbnail,
      url: w.url,
      enabled: !!w.enabled,
      episodeCount: w.episode_count,
      feedPath: podcasts.feedPath(podcasts.feedToken(w.id), w.id),
    })),
  });
});

router.put('/settings', requireAuth, (req, res) => {
  const { publicUrl } = req.body || {};
  if (publicUrl !== undefined && typeof publicUrl !== 'string') {
    return res.status(400).json({ error: 'publicUrl must be a string' });
  }
  try {
    if (publicUrl !== undefined) podcasts.setPublicBaseUrl(publicUrl);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  res.json({ publicUrl: podcasts.getPublicBaseUrl() });
});

// Invalidates every feed URL handed out so far.
router.post('/rotate-token', requireAuth, (req, res) => {
  podcasts.rotateFeedToken();
  res.json({ ok: true });
});

module.exports = router;
