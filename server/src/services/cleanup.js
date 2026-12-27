const fs = require('fs');
const path = require('path');
const db = require('../db');
const jellyfin = require('./jellyfin');
const plex = require('./plex');
const plexSync = require('./plexSync');

let io = null;

function init(socketIo) {
  io = socketIo;
}

function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row && row.value !== null && row.value !== undefined ? row.value : fallback;
}

function isTruthy(value) {
  return value === '1' || value === 1 || value === true;
}

function getCleanupConfig() {
  return {
    ageEnabled: isTruthy(getSetting('cleanup_age_enabled', '0')),
    ageDays: parseInt(getSetting('cleanup_age_days', '30'), 10) || 30,
    jellyfinEnabled: isTruthy(getSetting('cleanup_jellyfin_enabled', '0')),
    jellyfinUrl: getSetting('jellyfin_url', ''),
    jellyfinApiKey: getSetting('jellyfin_api_key', ''),
    jellyfinUserId: getSetting('jellyfin_user_id', ''),
    keepRecentPerWatch: parseInt(getSetting('cleanup_keep_recent', '0'), 10) || 0,
    minFreeDiskGb: Math.max(0, parseFloat(getSetting('cleanup_min_free_gb', '0')) || 0),
    plexEnabled: isTruthy(getSetting('cleanup_plex_enabled', '0')),
  };
}

// Only watch-triggered downloads are eligible — a video someone deliberately queued by hand
// wasn't "subscribed" to and shouldn't disappear on its own. LEFT JOIN (not INNER) so a
// download whose watch was since deleted stays a candidate instead of silently becoming
// permanently un-cleanable — it just reads as "not exempt" with no watch name to show.
// Only the columns the plan uses: d.* would also read every job's yt-dlp log.

// Queries filesystem free/total space on the video/download volume using Node's built-in
// fs.statfsSync (zero external dependencies). Used by the Library header, Settings storage
// indicator, and the low-disk safety guard that pauses scheduled Watch downloads.
function getStorageStats(targetDir = null) {
  const { VIDEO_DIR, DOWNLOAD_DIR } = require('./ytdlpPaths');
  const dir = targetDir || VIDEO_DIR || DOWNLOAD_DIR || process.cwd();
  const minFreeDiskGb = Math.max(0, parseFloat(getSetting('cleanup_min_free_gb', '0')) || 0);
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const target = fs.existsSync(dir) ? dir : path.dirname(dir);
    const st = fs.statfsSync(target);
    const blockSize = Number(st.bsize || st.frsize || 4096);
    const totalBytes = Number(st.blocks || 0) * blockSize;
    const freeBytes = Number(st.bavail ?? st.bfree ?? 0) * blockSize;
    if (totalBytes <= 0) return null;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10);
    const freeGb = freeBytes / (1024 ** 3);
    const lowDiskWarning = freeGb < 10;
    const belowMinFreeDisk = minFreeDiskGb > 0 && freeGb < minFreeDiskGb;
    return {
      path: dir,
      freeBytes,
      totalBytes,
      usedBytes,
      usedPercent,
      freeGb: Math.round(freeGb * 10) / 10,
      lowDiskWarning,
      minFreeDiskGb,
      belowMinFreeDisk,
    };
  } catch (_) {
    return null;
  }
}

function getCleanupCandidates() {
  return db.prepare(`
    SELECT d.id, d.title, d.url, d.filepath, d.created_at, d.watch_id, d.protected, w.cleanup_exempt AS watch_cleanup_exempt, w.name AS watch_name, w.channel_name AS watch_channel_name
    FROM downloads d
    LEFT JOIN watches w ON w.id = d.watch_id
    WHERE d.status = 'completed' AND d.filepath IS NOT NULL AND d.watch_id IS NOT NULL
  `).all();
}

function summarize(download, extra) {
  return {
    id: download.id,
    title: download.title || download.url,
    filepath: download.filepath,
    createdAt: download.created_at,
    watchId: download.watch_id,
    watchName: download.watch_name || download.watch_channel_name || null,
    ...extra,
  };
}

// Shared by the nightly run and the Settings-page dry-run preview, so "what would happen" and
// "what actually happened" can never drift apart. Evaluates the age/Jellyfin-watched rules,
// then applies the three protection layers (per-video, per-watch exempt, keep-newest-N) before
// deciding what's actually deletable.
async function computeCleanupPlan() {
  const config = getCleanupConfig();
  const candidates = getCleanupCandidates();

  let playedBasenames = null;
  let jellyfinError = null;
  if (config.jellyfinEnabled && config.jellyfinUrl && config.jellyfinApiKey) {
    try {
      playedBasenames = await jellyfin.getPlayedBasenames(config.jellyfinUrl, config.jellyfinApiKey, config.jellyfinUserId || null);
    } catch (err) {
      jellyfinError = err.message;
      console.error(`[cleanup] Skipping Jellyfin-based deletion this run: ${err.message}`);
    }
  }

  // Plex only reports what the token's own account has played, so this rule is judged by
  // that one account (unlike Jellyfin, which can combine every user).
  let plexPlayed = null;
  let plexError = null;
  if (config.plexEnabled) {
    const plexCfg = plexSync.getPlexConfig();
    if (plexSync.isConfigured(plexCfg)) {
      try {
        plexPlayed = await plex.getPlayedBasenames(plexCfg.url, plexCfg.token, { sectionIds: plexCfg.sectionIds });
        if (!plexCfg.sectionIds) {
          for (const name of await plex.getPlayedBasenames(plexCfg.url, plexCfg.token, { includeAudio: true })) plexPlayed.add(name);
        }
      } catch (err) {
        plexError = err.message;
        console.error(`[cleanup] Skipping Plex-based deletion this run: ${err.message}`);
      }
    }
  }

  // "Keep newest N per watch" only matters among videos that would otherwise be deleted —
  // grouping by watch and ranking by created_at lets that guard apply per-source rather than
  // treating the whole library as one pool.
  const byWatch = new Map();
  for (const d of candidates) {
    if (!byWatch.has(d.watch_id)) byWatch.set(d.watch_id, []);
    byWatch.get(d.watch_id).push(d);
  }
  const keptByRecency = new Set();
  if (config.keepRecentPerWatch > 0) {
    for (const list of byWatch.values()) {
      const sorted = [...list].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      for (const d of sorted.slice(0, config.keepRecentPerWatch)) {
        keptByRecency.add(d.id);
      }
    }
  }

  const now = Date.now();
  const toDelete = [];
  const toKeep = [];

  for (const d of candidates) {
    const reasons = [];

    if (config.ageEnabled) {
      const ts = String(d.created_at || '');
      const normalizedTs = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(ts) ? ts : `${ts}Z`;
      const ageDays = (now - new Date(normalizedTs).getTime()) / (1000 * 60 * 60 * 24);
      if (ageDays >= config.ageDays) reasons.push(`older than ${config.ageDays}d`);
    }
    if (playedBasenames) {
      const basename = path.basename(d.filepath);
      if (playedBasenames.has(basename)) reasons.push('watched in Jellyfin');
    }
    if (plexPlayed && plexPlayed.has(path.basename(d.filepath))) reasons.push('watched in Plex');

    if (reasons.length === 0) continue; // doesn't match any rule — not relevant to the plan

    let protectedReason = null;
    if (isTruthy(d.protected)) protectedReason = 'video marked protected';
    else if (isTruthy(d.watch_cleanup_exempt)) protectedReason = 'watch excluded from auto-delete';
    else if (keptByRecency.has(d.id)) protectedReason = `newest ${config.keepRecentPerWatch} for this watch`;

    if (protectedReason) {
      toKeep.push(summarize(d, { matchedReasons: reasons, protectedReason }));
    } else {
      toDelete.push(summarize(d, { matchedReasons: reasons }));
    }
  }

  return { toDelete, toKeep, checked: candidates.length, config, jellyfinError, plexError };
}

function emitJobUpdate(id) {
  if (!io) return;
  // Required lazily: queue.js pulls in the whole download pipeline.
  require('./queue').announceJob(id);
}

const SUBTITLE_EXTS = new Set(['.vtt', '.srt', '.ass', '.ssa', '.lrc']);

// The sidecars this app (or yt-dlp, for subtitles) writes next to a media file: the .nfo and
// poster from nfo.js, plus any subtitle tracks named after the file.
function listSidecars(filepath) {
  const dir = path.dirname(filepath);
  const ext = path.extname(filepath);
  const base = path.basename(filepath, ext);
  const names = [`${base}.nfo`, `${base}.jpg`, `${path.basename(filepath)}.source.json`];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(`${base}.`) || !SUBTITLE_EXTS.has(path.extname(name).toLowerCase())) continue;
      // yt-dlp names subtitles "<base>.<ext>" or "<base>.<lang>.<ext>"; anything with more
      // dots in between belongs to a sibling file with a longer name ("<base>.part2.mp4").
      const middle = name.slice(base.length + 1, name.length - path.extname(name).length);
      if (middle === '' || !middle.includes('.')) names.push(name);
    }
  } catch (_) {}
  return names.map((name) => path.join(dir, name));
}

// Removes a download's media file, its sidecars (.nfo, poster, subtitles), and any split
// part files + their sidecars from disk without modifying the database row.
function removeMediaFiles(id, filepath, splitPartsRaw = null) {
  if (!filepath) return true;
  const sidecars = listSidecars(filepath);
  try {
    if (fs.existsSync(filepath)) {
      fs.unlinkSync(filepath);
    }
  } catch (err) {
    console.error(`[cleanup] Failed to delete file for download ${id} (${filepath}): ${err.message}`);
    return false;
  }
  // A sidecar that couldn't be removed keeps the row as-is, so a later run (or retrying the
  // Library delete) picks the leftovers up instead of orphaning them for good.
  let sidecarFailed = false;
  for (const sidecar of sidecars) {
    try {
      fs.unlinkSync(sidecar);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      sidecarFailed = true;
      console.error(`[cleanup] Failed to delete sidecar for download ${id} (${sidecar}): ${err.message}`);
    }
  }
  if (sidecarFailed) return false;

  // If this download was split into multiple parts, remove all other part files too
  try {
    const raw = splitPartsRaw !== null && splitPartsRaw !== undefined
      ? splitPartsRaw
      : (db.prepare('SELECT split_parts FROM downloads WHERE id = ?').get(id) || {}).split_parts;
    if (raw) {
      const parts = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (p && p !== filepath && fs.existsSync(p)) {
            try { fs.unlinkSync(p); } catch (_) {}
            for (const s of listSidecars(p)) {
              try { fs.unlinkSync(s); } catch (_) {}
            }
          }
        }
      }
    }
  } catch (_) {}

  return true;
}

// Removes the media file plus its sidecars, so neither the nightly job nor a Library delete
// leaves orphaned .nfo/poster/subtitle files behind for Jellyfin to pick up.
function deleteDownloadFile(id, filepath, title, reason) {
  if (!removeMediaFiles(id, filepath)) return false;

  console.log(`[cleanup] Deleted "${title || filepath}" (${reason})`);
  db.prepare("UPDATE downloads SET status = 'deleted', filepath = NULL, filesize = NULL, has_poster = 0 WHERE id = ?").run(id);
  emitJobUpdate(id);
  return true;
}

// Nightly SQLite maintenance: applies the History clearing/log settings, prunes old watch_runs (keeping the newest 100 per watch),
// removes expired connect-sqlite3 sessions, and runs PRAGMA optimize + WAL checkpoint when idle.
function runDbMaintenance({ maxRunsPerWatch = 100, maxRunAgeDays = 30 } = {}) {
  let prunedRuns = 0;
  let expiredSessions = 0;
  let walCheckpointed = false;
  let history = null;

  // History clearing and old logs (Settings → History & database); off until configured.
  try {
    history = require('./history').runHistoryMaintenance();
  } catch (err) {
    console.error(`[cleanup] history maintenance failed: ${err.message}`);
  }

  try {
    const daysParam = `-${Math.max(1, parseInt(maxRunAgeDays, 10) || 30)} days`;
    const keepCount = Math.max(10, parseInt(maxRunsPerWatch, 10) || 100);
    prunedRuns = db.prepare(`
      DELETE FROM watch_runs
      WHERE finished_at IS NOT NULL
        AND finished_at < datetime('now', ?)
        AND id NOT IN (
          SELECT id FROM (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY watch_id ORDER BY id DESC) AS rn
            FROM watch_runs
          ) WHERE rn <= ?
        )
    `).run(daysParam, keepCount).changes;
  } catch (err) {
    console.error(`[cleanup] watch_runs maintenance failed: ${err.message}`);
  }

  try {
    const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get();
    if (hasSessions) {
      expiredSessions = db.prepare('DELETE FROM sessions WHERE expired < ?').run(Date.now()).changes;
    }
  } catch (err) {
    console.error(`[cleanup] session table cleanup failed: ${err.message}`);
  }

  try {
    if (typeof db.pragma === 'function') {
      db.pragma('optimize');
      let active = 0;
      try {
        const q = require('./queue');
        active = q.getActiveCount ? q.getActiveCount() : 0;
      } catch (_) {}
      const downloadingRow = db.prepare("SELECT COUNT(*) AS count FROM downloads WHERE status = 'downloading'").get();
      if (active === 0 && (!downloadingRow || downloadingRow.count === 0)) {
        db.pragma('wal_checkpoint(TRUNCATE)');
        walCheckpointed = true;
      }
    }
  } catch (err) {
    console.error(`[cleanup] SQLite pragma maintenance failed: ${err.message}`);
  }

  return { prunedRuns, expiredSessions, walCheckpointed, history };
}

let runningCleanup = null;

async function runCleanup() {
  if (runningCleanup) return runningCleanup;
  runningCleanup = (async () => {
    const config = getCleanupConfig();
    if (!config.ageEnabled && !config.jellyfinEnabled && !config.plexEnabled) {
      runDbMaintenance();
      console.log('[cleanup] Auto-delete is disabled, skipping run');
      return { deleted: 0, checked: 0, kept: 0 };
    }

    const plan = await computeCleanupPlan();
    console.log(`[cleanup] Nightly run starting: ${plan.toDelete.length} to delete, ${plan.toKeep.length} protected, ${plan.checked} evaluated`);

    let deleted = 0;
    for (const item of plan.toDelete) {
      if (deleteDownloadFile(item.id, item.filepath, item.title, item.matchedReasons.join(', '))) {
        deleted++;
      }
    }

    runDbMaintenance();
    console.log(`[cleanup] Nightly run finished: ${deleted} file(s) deleted`);
    return { deleted, checked: plan.checked, kept: plan.toKeep.length };
  })().finally(() => {
    runningCleanup = null;
  });
  return runningCleanup;
}

function start() {
  const cron = require('node-cron');
  // Runs once a night; both the age-based and Jellyfin-watched rules are evaluated on every
  // tick, independently of each other, so either or both can delete a given video.
  cron.schedule('0 3 * * *', () => {
    runCleanup().catch((e) => console.error('[cleanup] Run failed:', e.message));
  });
}

module.exports = {
  init,
  start,
  runCleanup,
  runDbMaintenance,
  computeCleanupPlan,
  getCleanupConfig,
  getStorageStats,
  deleteDownloadFile,
  removeMediaFiles,
  listSidecars,
};
