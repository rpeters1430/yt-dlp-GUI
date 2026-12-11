const express = require('express');
const { requireAuth } = require('../auth');
const trailers = require('../services/trailers');

const router = express.Router();
router.use(requireAuth);

function sourceParam(value) {
  return trailers.SOURCES.includes(value) ? value : null;
}

router.get('/settings', (req, res) => {
  res.json(trailers.publicConfig());
});

router.put('/settings', (req, res) => {
  const body = req.body || {};
  for (const source of trailers.SOURCES) {
    const s = body[source];
    if (s === undefined) continue;
    if (!s || typeof s !== 'object' || (s.url !== undefined && typeof s.url !== 'string') || (s.apiKey !== undefined && typeof s.apiKey !== 'string')) {
      return res.status(400).json({ error: `${source} settings must have a text url and apiKey` });
    }
  }
  if (body.pathMappings !== undefined && typeof body.pathMappings !== 'string') {
    return res.status(400).json({ error: 'pathMappings must be text' });
  }
  try {
    res.json(trailers.updateConfig(body));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Accepts an unsaved URL/key from the form so the connection can be checked before saving.
router.post('/test', async (req, res) => {
  const { source, url, apiKey } = req.body || {};
  if (!sourceParam(source)) return res.status(400).json({ error: 'source must be radarr or sonarr' });
  try {
    res.json(await trailers.testConnection(source, { url, apiKey }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/items', async (req, res) => {
  const source = sourceParam(req.query.source);
  if (!source) return res.status(400).json({ error: 'source must be radarr or sonarr' });
  try {
    res.json(await trailers.listItems(source));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.post('/grab', async (req, res) => {
  const { source, ids, force, videoUrl } = req.body || {};
  if (!sourceParam(source)) return res.status(400).json({ error: 'source must be radarr or sonarr' });
  if (!Array.isArray(ids) || ids.length > 500) return res.status(400).json({ error: 'ids must be a list of up to 500 IDs' });
  if (videoUrl !== undefined && videoUrl !== null && typeof videoUrl !== 'string') {
    return res.status(400).json({ error: 'videoUrl must be text' });
  }
  try {
    if (videoUrl) await require('../services/ytdlp').assertPublicUrlResolved(videoUrl);
    res.json(await trailers.grab(source, ids, { force: !!force, videoUrl: videoUrl ? videoUrl.trim() : null }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Creates the folders of titles Radarr/Sonarr haven't imported anything for yet.
router.post('/create-folders', async (req, res) => {
  const { source, ids } = req.body || {};
  if (!sourceParam(source)) return res.status(400).json({ error: 'source must be radarr or sonarr' });
  if (!Array.isArray(ids) || ids.length > 500) return res.status(400).json({ error: 'ids must be a list of up to 500 IDs' });
  try {
    res.json(await trailers.createFolders(source, ids));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/grab-missing', async (req, res) => {
  const { source, limit } = req.body || {};
  if (!sourceParam(source)) return res.status(400).json({ error: 'source must be radarr or sonarr' });
  try {
    res.json(await trailers.grabMissing(source, { limit: Math.max(1, Math.min(500, parseInt(limit, 10) || 50)) }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
