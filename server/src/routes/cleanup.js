const express = require('express');
const db = require('../db');
const { requireAuth } = require('../auth');
const jellyfin = require('../services/jellyfin');
const cleanup = require('../services/cleanup');
const history = require('../services/history');

const router = express.Router();
router.use(requireAuth);

function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function settingsResponse() {
  const config = cleanup.getCleanupConfig();
  return {
    ageEnabled: config.ageEnabled,
    ageDays: config.ageDays,
    jellyfinEnabled: config.jellyfinEnabled,
    jellyfinUrl: config.jellyfinUrl,
    jellyfinUserId: config.jellyfinUserId,
    jellyfinApiKeyConfigured: !!config.jellyfinApiKey,
    keepRecentPerWatch: config.keepRecentPerWatch,
    minFreeDiskGb: config.minFreeDiskGb,
    ...history.getHistoryConfig(),
    storage: cleanup.getStorageStats(),
  };
}

// Never returns the raw API key — only whether one is saved — same pattern as the Twitch
// auth-token setting.
router.get('/settings', (req, res) => {
  res.json(settingsResponse());
});

// jellyfinApiKey is only written when present in the body at all, so leaving it blank on
// subsequent saves doesn't wipe out a previously configured key.
router.put('/settings', (req, res) => {
  const {
    ageEnabled, ageDays, jellyfinEnabled, jellyfinUrl, jellyfinUserId, jellyfinApiKey, keepRecentPerWatch, minFreeDiskGb,
    historyDays, logDays,
  } = req.body || {};

  // Everything is validated before anything is written, so a rejected save never leaves
  // half of the form applied.
  const updates = [];
  if (ageEnabled !== undefined) updates.push(['cleanup_age_enabled', ageEnabled ? '1' : '0']);
  if (ageDays !== undefined) {
    const days = parseInt(ageDays, 10);
    if (!Number.isFinite(days) || days < 1) {
      return res.status(400).json({ error: 'ageDays must be a positive number' });
    }
    updates.push(['cleanup_age_days', days]);
  }
  if (jellyfinEnabled !== undefined) updates.push(['cleanup_jellyfin_enabled', jellyfinEnabled ? '1' : '0']);
  if (jellyfinUrl !== undefined) {
    if (typeof jellyfinUrl !== 'string') return res.status(400).json({ error: 'jellyfinUrl must be a string' });
    updates.push(['jellyfin_url', jellyfinUrl.trim()]);
  }
  if (jellyfinUserId !== undefined) {
    if (typeof jellyfinUserId !== 'string') return res.status(400).json({ error: 'jellyfinUserId must be a string' });
    updates.push(['jellyfin_user_id', jellyfinUserId.trim()]);
  }
  if (jellyfinApiKey !== undefined) {
    if (typeof jellyfinApiKey !== 'string') return res.status(400).json({ error: 'jellyfinApiKey must be a string' });
    updates.push(['jellyfin_api_key', jellyfinApiKey.trim()]);
  }
  if (keepRecentPerWatch !== undefined) {
    const keep = parseInt(keepRecentPerWatch, 10);
    if (!Number.isFinite(keep) || keep < 0) {
      return res.status(400).json({ error: 'keepRecentPerWatch must be zero or a positive number' });
    }
    updates.push(['cleanup_keep_recent', keep]);
  }
  if (minFreeDiskGb !== undefined) {
    const minGb = Number(minFreeDiskGb);
    if (!Number.isFinite(minGb) || minGb < 0) {
      return res.status(400).json({ error: 'minFreeDiskGb must be zero or a positive number' });
    }
    updates.push(['cleanup_min_free_gb', minGb]);
  }
  // 0 turns either History rule off.
  for (const [field, key, value] of [['historyDays', 'history_keep_days', historyDays], ['logDays', 'history_log_days', logDays]]) {
    if (value === undefined) continue;
    const days = Number(value);
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      return res.status(400).json({ error: `${field} must be a whole number of days from 0 to 3650` });
    }
    updates.push([key, days]);
  }
  db.transaction(() => {
    for (const [key, value] of updates) setSetting(key, value);
  })();

  res.json(settingsResponse());
});

// How big the database is, what's using it, and how much compacting would give back.
router.get('/database', (req, res) => {
  res.json(history.getDatabaseStats());
});

// Rewrites the database file to hand freed space back to the disk (SQLite VACUUM).
router.post('/compact', (req, res) => {
  try {
    res.json({ ok: true, ...history.compactDatabase() });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Tests against the saved settings unless url/apiKey are passed in explicitly, so the
// Settings page can test before saving.
router.post('/test-jellyfin', async (req, res) => {
  const config = cleanup.getCleanupConfig();
  const url = (req.body && req.body.url) || config.jellyfinUrl;
  const apiKey = (req.body && req.body.apiKey) || config.jellyfinApiKey;
  try {
    const result = await jellyfin.testConnection(url, apiKey);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Dry-run: shows exactly what the nightly job would delete and what it would protect,
// without touching any file. Always safe to call.
router.post('/preview', async (req, res) => {
  try {
    const plan = await cleanup.computeCleanupPlan();
    res.json(plan);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manually triggers a cleanup pass immediately, instead of waiting for the nightly cron.
router.post('/run', async (req, res) => {
  try {
    const result = await cleanup.runCleanup();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
