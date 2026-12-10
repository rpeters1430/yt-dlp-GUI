// Keeps the download history, and the SQLite file it lives in, from growing forever.
//
// Every job keeps its row (and up to 500 lines of yt-dlp log) after it finishes, so a NAS
// that has run for a year carries tens of thousands of them. Three tools trim that back:
//  - clearing History: failed and auto-deleted entries are removed outright. Completed ones
//    are only hidden, because the Library, Jellyfin/Plex sync, podcast feeds and auto-delete
//    all read those rows: the files and everything built on them stay as they are.
//  - dropping logs: the yt-dlp log of a finished download is only useful while something
//    might still be wrong with it, so it can be thrown away after a few days.
//  - compacting: SQLite never hands freed pages back to the disk on its own; VACUUM does.
const fs = require('fs');
const path = require('path');
const db = require('../db');

const CLEARABLE_STATUSES = ['completed', 'failed', 'deleted'];
const MAX_DAYS = 3650;

function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row && row.value !== null && row.value !== undefined ? row.value : fallback;
}

function toDays(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_DAYS) : 0;
}

// 0 means "off" for both: nothing is cleared until the user chooses a number of days.
function getHistoryConfig() {
  return {
    historyDays: toDays(getSetting('history_keep_days', '0')),
    logDays: toDays(getSetting('history_log_days', '0')),
  };
}

// datetime() on both sides: rows carry SQLite's "YYYY-MM-DD HH:MM:SS", but compare them as
// times rather than strings in case any were written in ISO form.
function ageClause(days) {
  return days > 0 ? { sql: ' AND datetime(updated_at) < datetime(\'now\', ?)', params: [`-${days} days`] } : { sql: '', params: [] };
}

// Removes failed/auto-deleted entries and hides completed ones (dropping their logs).
// Queued and downloading jobs are never touched. `olderThanDays` 0 clears regardless of age.
function clearHistory({ statuses = CLEARABLE_STATUSES, olderThanDays = 0 } = {}) {
  const wanted = [...new Set((Array.isArray(statuses) ? statuses : [statuses]).map(String))]
    .filter((s) => CLEARABLE_STATUSES.includes(s));
  const age = ageClause(toDays(olderThanDays));
  const result = { removed: 0, hidden: 0 };
  if (wanted.length === 0) return result;

  db.transaction(() => {
    for (const status of wanted) {
      if (status === 'completed') {
        result.hidden += db.prepare(`
          UPDATE downloads SET history_hidden = 1, log = NULL
          WHERE status = 'completed' AND coalesce(history_hidden, 0) = 0${age.sql}
        `).run(...age.params).changes;
      } else {
        result.removed += db.prepare(`DELETE FROM downloads WHERE status = ?${age.sql}`)
          .run(status, ...age.params).changes;
      }
    }
  })();

  if (result.removed || result.hidden) {
    // Required lazily: queue.js pulls in the whole download pipeline.
    try { require('./queue').announceList(); } catch (_) {}
  }
  return result;
}

// Logs of failed jobs are kept: they're what you read to find out what went wrong, and they
// go when the failed entry itself is cleared.
function dropOldLogs(days) {
  const d = toDays(days);
  if (!d) return 0;
  return db.prepare(`
    UPDATE downloads SET log = NULL
    WHERE log IS NOT NULL AND status IN ('completed', 'deleted') AND datetime(updated_at) < datetime('now', ?)
  `).run(`-${d} days`).changes;
}

// The nightly part, run from cleanup.runDbMaintenance whether or not auto-delete is on.
function runHistoryMaintenance() {
  const config = getHistoryConfig();
  const summary = { removed: 0, hidden: 0, logsDropped: 0 };
  if (config.historyDays) {
    Object.assign(summary, clearHistory({ statuses: CLEARABLE_STATUSES, olderThanDays: config.historyDays }));
  }
  if (config.logDays) summary.logsDropped = dropOldLogs(config.logDays);
  if (summary.removed || summary.hidden || summary.logsDropped) {
    console.log(`[history] Removed ${summary.removed}, hid ${summary.hidden}, dropped ${summary.logsDropped} log(s)`);
  }
  return summary;
}

function fileSize(file) {
  try { return fs.statSync(file).size; } catch (_) { return 0; }
}

// Size of app.db plus its WAL/SHM files, how much of it SQLite would give back on compact,
// and what's taking the room.
function getDatabaseStats() {
  const file = db.name;
  const mainBytes = fileSize(file);
  const walBytes = fileSize(`${file}-wal`) + fileSize(`${file}-shm`);
  const pageSize = db.pragma('page_size', { simple: true });
  const freePages = db.pragma('freelist_count', { simple: true });
  const rows = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN coalesce(history_hidden, 0) = 1 THEN 1 ELSE 0 END) AS hidden,
      SUM(coalesce(length(log), 0) + coalesce(length(command_args), 0)) AS logBytes
    FROM downloads
  `).get();
  const byStatus = {};
  for (const row of db.prepare(`
    SELECT status, COUNT(*) AS c FROM downloads WHERE coalesce(history_hidden, 0) = 0 GROUP BY status
  `).all()) byStatus[row.status] = row.c;

  return {
    path: file,
    totalBytes: mainBytes + walBytes,
    mainBytes,
    walBytes,
    reclaimableBytes: Number(pageSize) * Number(freePages),
    logBytes: rows.logBytes || 0,
    downloads: { total: rows.total || 0, hidden: rows.hidden || 0, byStatus },
  };
}

function activeDownloads() {
  let running = 0;
  try { running = require('./queue').getActiveCount(); } catch (_) {}
  const downloading = db.prepare("SELECT COUNT(*) AS c FROM downloads WHERE status = 'downloading'").get().c;
  return Math.max(running, downloading);
}

// VACUUM rewrites the whole file, so it needs about twice the database's size free while it
// runs, and it holds the database (and with better-sqlite3, the server) until it's done.
// Refused while anything is downloading, so a job never stalls waiting on it.
function compactDatabase() {
  const busy = activeDownloads();
  if (busy > 0) {
    const err = new Error(`Wait until nothing is downloading (${busy} running), then compact.`);
    err.status = 409;
    throw err;
  }
  const before = getDatabaseStats();
  const { getStorageStats } = require('./cleanup');
  const disk = getStorageStats(path.dirname(before.path));
  const needed = before.totalBytes * 2 + 64 * 1024 * 1024;
  if (disk && disk.freeBytes < needed) {
    const err = new Error(`Not enough free space next to the database to compact it (needs about ${Math.ceil(needed / 1024 / 1024)} MB).`);
    err.status = 507;
    throw err;
  }

  const started = Date.now();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM');
  db.pragma('wal_checkpoint(TRUNCATE)');
  const after = getDatabaseStats();
  console.log(`[history] Compacted database: ${before.totalBytes} -> ${after.totalBytes} bytes in ${Date.now() - started}ms`);
  return {
    beforeBytes: before.totalBytes,
    afterBytes: after.totalBytes,
    savedBytes: Math.max(0, before.totalBytes - after.totalBytes),
    durationMs: Date.now() - started,
    stats: after,
  };
}

module.exports = {
  CLEARABLE_STATUSES,
  getHistoryConfig,
  clearHistory,
  dropOldLogs,
  runHistoryMaintenance,
  getDatabaseStats,
  compactDatabase,
};
