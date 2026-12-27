const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.CONFIG_DIR || path.join(__dirname, '..', '..', 'config');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'app.db'));
db.pragma('journal_mode = WAL');
// Progress updates write several times a second per download. In WAL mode NORMAL only skips
// the fsync on each commit (a power cut can lose the last moments, never corrupt the file),
// which matters on NAS hard drives. busy_timeout covers a backup tool briefly locking it.
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS music_tag_reviews (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'ready',
  payload_json TEXT NOT NULL,
  after_sha256 TEXT,
  error TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS music_batches (
  id TEXT PRIMARY KEY,
  expected_count INTEGER NOT NULL,
  enqueue_errors INTEGER NOT NULL DEFAULT 0,
  enqueuing INTEGER NOT NULL DEFAULT 1,
  notified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS downloads (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  extractor TEXT,
  video_id TEXT,
  title TEXT,
  thumbnail TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  percent REAL DEFAULT 0,
  speed TEXT,
  eta TEXT,
  error TEXT,
  filepath TEXT,
  format_selector TEXT,
  audio_only INTEGER DEFAULT 0,
  subtitles INTEGER DEFAULT 0,
  quality TEXT,
  container TEXT DEFAULT 'mp4',
  sub_langs TEXT,
  watch_id INTEGER,
  command_args TEXT,
  log TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  name TEXT,
  format_selector TEXT,
  audio_only INTEGER DEFAULT 0,
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS watch_seen_ids (
  watch_id INTEGER NOT NULL,
  video_id TEXT NOT NULL,
  PRIMARY KEY (watch_id, video_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS lidarr_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hash TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  artist TEXT,
  album TEXT,
  type TEXT DEFAULT 'album',
  external_id TEXT,
  total_tracks INTEGER DEFAULT 1,
  job_ids TEXT,
  status TEXT DEFAULT 'queued',
  save_path TEXT,
  content_path TEXT,
  category TEXT DEFAULT 'music',
  size_bytes INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_lidarr_tasks_hash ON lidarr_tasks (hash);
CREATE INDEX IF NOT EXISTS idx_lidarr_tasks_status ON lidarr_tasks (status);

CREATE TABLE IF NOT EXISTS linkgrabber_history (
  url TEXT PRIMARY KEY,
  thread_title TEXT,
  thread_url TEXT,
  discovered_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_linkgrabber_history_thread ON linkgrabber_history(thread_url);

-- Link grabber crawls run as background jobs; the newest few are kept so a result survives a
-- page reload. status: running | done | failed | cancelled.
CREATE TABLE IF NOT EXISTS linkgrabber_crawls (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  watch_id INTEGER,
  status TEXT NOT NULL,
  thread_title TEXT,
  options_json TEXT,
  progress_json TEXT,
  result_json TEXT,
  error TEXT,
  link_count INTEGER NOT NULL DEFAULT 0,
  new_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_linkgrabber_crawls_created ON linkgrabber_crawls(created_at);

-- Links a report-only thread watch has already reported (canonical URLs).
CREATE TABLE IF NOT EXISTS linkgrabber_watch_seen (
  watch_id INTEGER NOT NULL,
  canonical TEXT NOT NULL,
  PRIMARY KEY (watch_id, canonical)
) WITHOUT ROWID;

-- Forum threads re-crawled on a schedule. target: none (just report) | queue | jdownloader | aria2.
CREATE TABLE IF NOT EXISTS linkgrabber_watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  last_n INTEGER NOT NULL DEFAULT 2,
  interval_mins INTEGER NOT NULL DEFAULT 360,
  target TEXT NOT NULL DEFAULT 'none',
  package_per_page INTEGER NOT NULL DEFAULT 1,
  hosters_only INTEGER NOT NULL DEFAULT 1,
  link_types TEXT NOT NULL DEFAULT '',
  autostart INTEGER NOT NULL DEFAULT 1,
  last_max_page INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_checked_at TEXT,
  last_crawl_id TEXT,
  last_new_count INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
// Lookups compare hashes as stored (lowercase) so they can use the index.
// A mixed-case duplicate of an existing row is the same grab; drop it rather than fail.
db.prepare('UPDATE OR IGNORE lidarr_tasks SET hash = lower(hash) WHERE hash <> lower(hash)').run();
db.prepare('DELETE FROM lidarr_tasks WHERE hash <> lower(hash)').run();

// Migrate crawler/crawled_history.db if it exists. Only once: importing again at every start
// would bring back a history the user has cleared.
function migrateCrawlerHistory() {
  try {
    if (db.prepare("SELECT 1 FROM settings WHERE key = 'linkgrabber_history_imported'").get()) return;
    const crawlerDbPath = path.join(__dirname, '..', '..', 'crawler', 'crawled_history.db');
    if (fs.existsSync(crawlerDbPath)) {
      const crawlerDb = new Database(crawlerDbPath, { readonly: true });
      const rows = crawlerDb.prepare('SELECT url, thread_title, thread_url, discovered_at FROM links').all();
      if (rows && rows.length > 0) {
        const insert = db.prepare(`
          INSERT OR IGNORE INTO linkgrabber_history (url, thread_title, thread_url, discovered_at)
          VALUES (?, ?, ?, ?)
        `);
        db.transaction(() => {
          for (const r of rows) {
            insert.run(r.url, r.thread_title || '', r.thread_url || '', r.discovered_at || new Date().toISOString());
          }
        })();
      }
      crawlerDb.close();
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('linkgrabber_history_imported', '1')").run();
    }
  } catch {
    // Non-fatal if crawler DB format differs
  }
}
migrateCrawlerHistory();

// CREATE TABLE IF NOT EXISTS above only applies to brand-new databases, so upgrades of an
// existing /config/app.db need these columns added by hand.
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// Link grabber history matches on a normalised URL (see linkGrabber.canonicalUrl), which the
// service fills in for older rows.
ensureColumn('linkgrabber_history', 'canonical', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_linkgrabber_history_canonical ON linkgrabber_history(canonical)');
ensureColumn('linkgrabber_watches', 'link_types', "TEXT DEFAULT ''");
ensureColumn('linkgrabber_watches', 'autostart', "INTEGER DEFAULT 1");
ensureColumn('linkgrabber_watches', 'last_max_page', "INTEGER DEFAULT 0");
ensureColumn('linkgrabber_watches', 'include_pattern', "TEXT DEFAULT ''");
ensureColumn('linkgrabber_watches', 'exclude_pattern', "TEXT DEFAULT ''");
ensureColumn('downloads', 'quality', 'TEXT');
ensureColumn('downloads', 'container', "TEXT DEFAULT 'mp4'");
ensureColumn('downloads', 'sub_langs', 'TEXT');
ensureColumn('downloads', 'command_args', 'TEXT');
ensureColumn('downloads', 'log', 'TEXT');
ensureColumn('downloads', 'is_live', 'INTEGER DEFAULT 0');
ensureColumn('downloads', 'options_json', 'TEXT');
ensureColumn('downloads', 'pid', 'INTEGER');
ensureColumn('downloads', 'stage', 'TEXT');
ensureColumn('downloads', 'stage_started_at', 'TEXT');
ensureColumn('downloads', 'live_chunk_mins', 'INTEGER DEFAULT 0');
ensureColumn('downloads', 'split_parts', 'TEXT');
ensureColumn('downloads', 'filesize', 'INTEGER');
ensureColumn('downloads', 'has_poster', 'INTEGER DEFAULT 0');
ensureColumn('downloads', 'priority', 'INTEGER DEFAULT 0');
ensureColumn('users', 'session_version', 'INTEGER DEFAULT 1');
ensureColumn('watches', 'last_status', "TEXT DEFAULT 'ok'");
ensureColumn('watches', 'last_error', 'TEXT');
ensureColumn('watches', 'enabled', 'INTEGER DEFAULT 1');
ensureColumn('watches', 'check_interval_mins', 'INTEGER DEFAULT 30');
ensureColumn('watches', 'quality', 'TEXT');
ensureColumn('watches', 'container', "TEXT DEFAULT 'mp4'");
ensureColumn('watches', 'subtitles', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'sub_langs', "TEXT DEFAULT 'en.*'");
ensureColumn('watches', 'embed_thumbnail', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'embed_metadata', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'embed_chapters', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'sponsorblock', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'sponsorblock_categories', 'TEXT');
ensureColumn('watches', 'match_title', 'TEXT');
ensureColumn('watches', 'reject_title', 'TEXT');
ensureColumn('watches', 'min_duration', 'INTEGER');
ensureColumn('watches', 'max_duration', 'INTEGER');
ensureColumn('watches', 'download_limit', 'INTEGER DEFAULT 5');
ensureColumn('watches', 'max_scan_entries', 'INTEGER DEFAULT 30');
ensureColumn('watches', 'thumbnail', 'TEXT');
ensureColumn('watches', 'channel_name', 'TEXT');
ensureColumn('watches', 'last_new_count', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'cleanup_exempt', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'jellyfin_playlist_id', 'TEXT');
ensureColumn('watches', 'plex_playlist_id', 'TEXT');
ensureColumn('watches', 'is_music', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'music_folder', 'TEXT');
ensureColumn('watches', 'audio_quality', "TEXT DEFAULT '320k'");
ensureColumn('watches', 'output_template', 'TEXT');
ensureColumn('watches', 'split_live_chunks', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'live_chunk_mins', 'INTEGER DEFAULT 0');
ensureColumn('downloads', 'protected', 'INTEGER DEFAULT 0');
// Podcast Watches save audio into a per-show folder and publish an RSS feed (routes/podcasts.js).
ensureColumn('watches', 'is_podcast', 'INTEGER DEFAULT 0');
ensureColumn('watches', 'podcast_folder', 'TEXT');
ensureColumn('watch_seen_ids', 'title', 'TEXT');
ensureColumn('watch_seen_ids', 'created_at', "TEXT DEFAULT (datetime('now'))");

ensureColumn('downloads', 'watch_item_id', 'INTEGER');
// Completed downloads cleared from History stay in the table, hidden, because the Library,
// media-server sync, podcast feeds and auto-delete all still read them (services/history.js).
ensureColumn('downloads', 'history_hidden', 'INTEGER DEFAULT 0');

// Which YouTube channel tabs a watch follows (see services/watch/tabs.js), and which of them
// already have their existing videos recorded as baseline. NULL baselined_tabs on a watch
// that has been checked means it predates tabs, when the bare channel URL covered them all.
ensureColumn('watches', 'content_types', 'TEXT');
ensureColumn('watches', 'baselined_tabs', 'TEXT');

// The watch ledger: one row per video a watch has discovered (watch_items) and one row per
// check (watch_runs). An item being discovered is separate from it being eligible, and being
// eligible is separate from its download succeeding — so a failed or over-the-limit video is
// never silently lost the way it was when discovery alone marked it "seen".
db.exec(`
CREATE TABLE IF NOT EXISTS watch_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER NOT NULL,
  video_id TEXT NOT NULL,
  url TEXT,
  title TEXT,
  duration REAL,
  thumbnail TEXT,
  published_at TEXT,
  discovery_type TEXT NOT NULL CHECK (discovery_type IN ('baseline', 'new', 'backfill')),
  filter_status TEXT NOT NULL DEFAULT 'eligible' CHECK (filter_status IN ('eligible', 'excluded')),
  filter_reason TEXT,
  download_status TEXT NOT NULL DEFAULT 'none'
    CHECK (download_status IN ('none', 'queued', 'downloading', 'completed', 'failed')),
  download_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TEXT,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  UNIQUE (watch_id, video_id)
);

CREATE TABLE IF NOT EXISTS watch_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('initial', 'scheduled', 'manual')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'partial', 'failed')),
  scanned_count INTEGER NOT NULL DEFAULT 0,
  baseline_count INTEGER NOT NULL DEFAULT 0,
  new_count INTEGER NOT NULL DEFAULT 0,
  backfill_count INTEGER NOT NULL DEFAULT 0,
  matched_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  queued_count INTEGER NOT NULL DEFAULT 0,
  pending_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  scan_boundary_reached INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_watch_items_state ON watch_items (watch_id, download_status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_watch_runs_watch ON watch_runs (watch_id, started_at);
CREATE INDEX IF NOT EXISTS idx_downloads_watch_item ON downloads (watch_item_id);
CREATE INDEX IF NOT EXISTS idx_downloads_watch ON downloads (watch_id, status);
CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads (created_at);
CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads (status, created_at);
CREATE INDEX IF NOT EXISTS idx_downloads_library_size ON downloads (status, filesize);
CREATE INDEX IF NOT EXISTS idx_downloads_queue_order ON downloads (status, priority DESC, created_at ASC);
`);

// The channel tab a watch item was found on (NULL for playlists and older items), so a tab
// switched off stops downloading its backlog too.
ensureColumn('watch_items', 'source_tab', 'TEXT');

// One-time move of the old seen-ID list into the ledger. Every seen ID becomes a baseline
// item (so upgrading never triggers a mass download); where a download for that video can be
// found, its state carries over and the two are linked. Unmatched IDs stay plain baseline
// rather than being guessed as completed.
function migrateSeenIds() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'watch_items_migrated'").get();
  if (done && done.value === '1') return;
  db.transaction(() => {
    db.exec(`
      INSERT OR IGNORE INTO watch_items
        (watch_id, video_id, title, discovery_type, filter_status, filter_reason, download_status)
      SELECT s.watch_id, s.video_id, s.title, 'baseline', 'eligible', 'Migrated from seen history', 'none'
      FROM watch_seen_ids s
      JOIN watches w ON w.id = s.watch_id
      ORDER BY s.watch_id, s.created_at
    `);
    const unlinked = db.prepare(
      "SELECT id, watch_id, video_id FROM watch_items WHERE download_id IS NULL AND filter_reason = 'Migrated from seen history'"
    ).all();
    const findDownload = db.prepare(`
      SELECT id, status, error, updated_at FROM downloads
      WHERE watch_id = ? AND watch_item_id IS NULL
        AND (video_id = ? OR (video_id IS NULL AND instr(url, ?) > 0))
      ORDER BY created_at DESC LIMIT 1
    `);
    const linkItem = db.prepare(`
      UPDATE watch_items SET
        download_id = ?, download_status = ?, last_error = ?,
        attempt_count = CASE WHEN ? IN ('completed', 'failed') THEN 1 ELSE 0 END,
        completed_at = CASE WHEN ? = 'completed' THEN ? ELSE NULL END
      WHERE id = ?
    `);
    const linkDownload = db.prepare('UPDATE downloads SET watch_item_id = ? WHERE id = ?');
    for (const item of unlinked) {
      const d = findDownload.get(item.watch_id, item.video_id, item.video_id);
      if (!d || !['queued', 'downloading', 'completed', 'failed'].includes(d.status)) continue;
      linkItem.run(d.id, d.status, d.status === 'failed' ? d.error : null, d.status, d.status, d.updated_at, item.id);
      linkDownload.run(item.id, d.id);
    }
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('watch_items_migrated', '1')").run();
  })();
}
migrateSeenIds();

// Trailers grabbed for Radarr movies / Sonarr series (services/trailers.js): which download
// made the trailer and why the last attempt failed. Whether a trailer exists is read from disk.
db.exec(`
CREATE TABLE IF NOT EXISTS arr_trailers (
  source TEXT NOT NULL CHECK (source IN ('radarr', 'sonarr')),
  arr_id INTEGER NOT NULL,
  title TEXT,
  download_id TEXT,
  video_url TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (source, arr_id)
);
`);

// The session store used to be `better-sqlite3-session-store`, which created a `sessions`
// table with (sid, sess, expire) columns. The current store (connect-sqlite3) expects
// (sid, expired, sess) and only ever runs `CREATE TABLE IF NOT EXISTS`, so a table left
// over from the old store keeps its incompatible schema and every session query then
// fails with "no such column: expired". Drop it so the new store recreates it with the
// columns it expects; sessions are ephemeral, so this just signs everyone out once.
const sessionsTableInfo = db.prepare("PRAGMA table_info(sessions)").all();
if (sessionsTableInfo.length > 0 && !sessionsTableInfo.some((c) => c.name === 'expired')) {
  db.exec('DROP TABLE IF EXISTS sessions');
}

// Persists a random session-signing secret across restarts when SESSION_SECRET isn't set
// via env, so cookies aren't signed with a predictable value and existing sessions survive
// a container restart instead of being invalidated by a freshly-generated one each boot.
function getOrCreateSessionSecret() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('session_secret');
  if (row && row.value) return row.value;
  const secret = require('crypto').randomBytes(32).toString('hex');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('session_secret', secret);
  return secret;
}

module.exports = db;
module.exports.getOrCreateSessionSecret = getOrCreateSessionSecret;
