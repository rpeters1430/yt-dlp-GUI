// Thread watches: forum threads (or any paginated page) re-crawled on a schedule. Each check
// reads the last few pages; links that aren't in the history yet are sent to the watch's
// downloader, or with target 'none' just reported, counting only those the previous check
// didn't already report.
const cron = require('node-cron');
const db = require('../db');
const notify = require('./notify');
const linkGrabber = require('./linkGrabber');
const crawls = require('./linkGrabberCrawls');
const forumBrowser = require('./forumBrowser');
const { TARGETS, sendLinks } = require('./linkGrabberSend');

const WATCH_TARGETS = ['none', ...TARGETS];
const TARGET_NAMES = { queue: 'the download queue', jdownloader: 'JDownloader', aria2: 'aria2' };
const LIMITS = { lastN: [1, 10], intervalMins: [15, 7 * 24 * 60] };

// After a bot check stops one watch, the site's other watches wait this long before it is asked
// again, doubling while it keeps refusing.
const CHALLENGE_WAIT_MS = 60 * 60 * 1000;
const CHALLENGE_WAIT_MAX_MS = 6 * 60 * 60 * 1000;

const checking = new Set();
// watch id -> id of the crawl its check is running, so deleting the watch can stop it.
const activeCrawls = new Map();
// host -> { waitMs, until }
const challenged = new Map();
let io = null;
let ticking = false;

function init(socketIo) {
  io = socketIo;
}

function toApi(row) {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    lastN: row.last_n,
    intervalMins: row.interval_mins,
    target: row.target,
    packagePerPage: !!row.package_per_page,
    hostersOnly: !!row.hosters_only,
    linkTypes: row.link_types || '',
    includePattern: row.include_pattern || '',
    excludePattern: row.exclude_pattern || '',
    autostart: row.autostart !== undefined ? !!row.autostart : true,
    lastMaxPage: row.last_max_page || 0,
    enabled: !!row.enabled,
    lastCheckedAt: row.last_checked_at,
    lastCrawlId: row.last_crawl_id,
    lastNewCount: row.last_new_count,
    lastError: row.last_error,
    checking: checking.has(row.id),
    createdAt: row.created_at,
  };
}

function getRow(id) {
  return db.prepare('SELECT * FROM linkgrabber_watches WHERE id = ?').get(id);
}

function emitWatch(id) {
  const row = getRow(id);
  if (io && row) io.emit('linkgrabber:watch', toApi(row));
}

function listWatches() {
  return db.prepare('SELECT * FROM linkgrabber_watches ORDER BY created_at DESC, id DESC').all().map(toApi);
}

function getWatch(id) {
  const row = getRow(id);
  return row ? toApi(row) : null;
}

class WatchInputError extends Error {}

function intIn(value, [min, max], name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new WatchInputError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

// Validates a create (all fields) or an update (only the fields given) into column values.
function toColumns(input, { partial }) {
  const cols = {};
  if (!partial || input.url !== undefined) {
    const [url] = linkGrabber.cleanUrls([input.url]);
    if (!url) throw new WatchInputError('url must be an http(s) URL');
    cols.url = url;
  }
  if (input.title !== undefined) cols.title = String(input.title || '').trim().slice(0, 200);
  if (input.lastN !== undefined) cols.last_n = intIn(input.lastN, LIMITS.lastN, 'lastN');
  if (input.intervalMins !== undefined) cols.interval_mins = intIn(input.intervalMins, LIMITS.intervalMins, 'intervalMins');
  if (input.target !== undefined) {
    if (!WATCH_TARGETS.includes(input.target)) throw new WatchInputError(`target must be one of ${WATCH_TARGETS.join(', ')}`);
    cols.target = input.target;
  }
  for (const [field, col] of [['packagePerPage', 'package_per_page'], ['hostersOnly', 'hosters_only'], ['autostart', 'autostart'], ['enabled', 'enabled']]) {
    if (input[field] !== undefined) cols[col] = input[field] ? 1 : 0;
  }
  if (input.linkTypes !== undefined) cols.link_types = String(input.linkTypes || '').trim();
  for (const [field, col] of [['includePattern', 'include_pattern'], ['excludePattern', 'exclude_pattern']]) {
    if (input[field] !== undefined) {
      const pattern = String(input[field] || '').trim();
      if (pattern.length > 500) throw new WatchInputError(`${field} is too long (max 500 characters)`);
      if (pattern) {
        try { new RegExp(pattern, 'i'); } catch { throw new WatchInputError(`${field} must be a valid regular expression`); }
      }
      cols[col] = pattern;
    }
  }
  if (input.lastMaxPage !== undefined) cols.last_max_page = Math.max(0, parseInt(input.lastMaxPage, 10) || 0);
  return cols;
}

function createWatch(input) {
  const cols = toColumns(input || {}, { partial: false });
  const names = Object.keys(cols);
  const info = db.prepare(`INSERT INTO linkgrabber_watches (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...names.map((n) => cols[n]));
  return getWatch(info.lastInsertRowid);
}

function updateWatch(id, input) {
  if (!getRow(id)) return null;
  const cols = toColumns(input || {}, { partial: true });
  // Another thread: nothing known about the old one applies.
  if (cols.url && cols.url !== getRow(id).url) {
    Object.assign(cols, { last_max_page: 0, last_crawl_id: null, last_checked_at: null, last_new_count: null, last_error: null });
    if (input.title === undefined) cols.title = '';
    db.prepare('DELETE FROM linkgrabber_watch_seen WHERE watch_id = ?').run(id);
  }
  const names = Object.keys(cols);
  if (names.length) {
    db.prepare(`UPDATE linkgrabber_watches SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`)
      .run(...names.map((n) => cols[n]), id);
  }
  emitWatch(id);
  return getWatch(id);
}

function deleteWatch(id) {
  if (activeCrawls.has(id)) crawls.cancelCrawl(activeCrawls.get(id));
  db.prepare('DELETE FROM linkgrabber_watch_seen WHERE watch_id = ?').run(id);
  return db.prepare('DELETE FROM linkgrabber_watches WHERE id = ?').run(id).changes > 0;
}

// A chosen link type ("bunkr", "pixeldrain.com") is a whole site name or domain, never part of
// one: "dropbox" must not let x.com through, nor "mega" omega.example.
function matchesType(host, type) {
  const site = linkGrabber.siteName(host);
  return host === type || host.endsWith(`.${type}`) || site === type || site === linkGrabber.siteName(type);
}

function wantedLink(watch, types, link) {
  if (!link.isNew) return false;
  // Naming link types is more specific than "file hosts only", so it decides alone.
  const typeMatch = types.length
    ? types.some((t) => matchesType(String(link.host || '').toLowerCase(), t))
    : (!watch.hosters_only || link.hoster);
  if (!typeMatch) return false;
  if (watch.include_pattern) {
    try { if (!new RegExp(watch.include_pattern, 'i').test(link.url)) return false; } catch { /* ignore invalid */ }
  }
  if (watch.exclude_pattern) {
    try { if (new RegExp(watch.exclude_pattern, 'i').test(link.url)) return false; } catch { /* ignore invalid */ }
  }
  return true;
}

// The links this report-only watch hasn't reported yet; they count as reported from now on.
function takeUnreported(watch, found, all) {
  const isSeen = db.prepare('SELECT 1 FROM linkgrabber_watch_seen WHERE watch_id = ? AND canonical = ?');
  const add = db.prepare('INSERT OR IGNORE INTO linkgrabber_watch_seen (watch_id, canonical) VALUES (?, ?)');
  return db.transaction(() => {
    // Watches from before this table: start from what their last crawl listed.
    if (!db.prepare('SELECT 1 FROM linkgrabber_watch_seen WHERE watch_id = ? LIMIT 1').get(watch.id)) {
      for (const l of crawls.getStoredResult(watch.last_crawl_id)?.links || []) add.run(watch.id, linkGrabber.canonicalUrl(l.url));
    }
    const fresh = found.filter((l) => !isSeen.get(watch.id, linkGrabber.canonicalUrl(l.url)));
    for (const l of all) add.run(watch.id, linkGrabber.canonicalUrl(l.url));
    return fresh;
  })();
}

function noteChallenge(host) {
  const waitMs = Math.min((challenged.get(host)?.waitMs || CHALLENGE_WAIT_MS / 2) * 2, CHALLENGE_WAIT_MAX_MS);
  challenged.set(host, { waitMs, until: Date.now() + waitMs });
}

// One check: crawl, pick the links to act on, send them, record the outcome, notify.
async function checkWatch(id, { crawlOptions = {} } = {}) {
  const watch = getRow(id);
  if (!watch) throw new Error('Watch not found');
  if (checking.has(id)) throw new Error('This watch is already being checked');
  checking.add(id);
  emitWatch(id);

  let crawlId = null;
  let found = [];
  let error = null;
  let result = null;
  // Whether everything read was dealt with; if not, the same pages are read again next time.
  let handled = true;
  const host = linkGrabber.hostOf(watch.url);
  try {
    const isThread = linkGrabber.parseThreadUrl(watch.url).isThread;
    const started = crawls.startCrawl({
      url: watch.url,
      mode: isThread ? 'last' : 'follow',
      lastN: watch.last_n,
      sincePage: watch.last_max_page || 0,
      maxPages: watch.last_n,
      useSavedCookies: true,
      ...crawlOptions,
    }, { watchId: id });
    crawlId = started.id;
    activeCrawls.set(id, crawlId);
    result = await started.promise;
    if (result.challengeHost) noteChallenge(host);
    else if (!result.cancelled) challenged.delete(host);
    // Deleted while the crawl ran: nothing more is wanted from it.
    if (!getRow(id)) return null;

    const watchTypes = (watch.link_types || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    found = result.links.filter((l) => wantedLink(watch, watchTypes, l));

    if (watch.target === 'none') {
      // Nothing is sent, so nothing reaches the history: the watch remembers what it reported.
      found = takeUnreported(watch, found, result.links);
    } else if (found.length) {
      const wanted = found;
      // Only what a downloader accepted may be reported as sent.
      found = [];
      handled = false;
      const sent = await sendLinks({
        target: watch.target,
        urls: wanted.map((l) => l.url),
        crawl: result,
        packagePerPage: !!watch.package_per_page,
        autostart: watch.autostart !== undefined ? !!watch.autostart : true,
      });
      const accepted = new Set(sent.seen);
      found = wanted.filter((l) => accepted.has(l.url));
      handled = sent.failed.length === 0;
      if (sent.failed.length) error = `${sent.failed.length} link${sent.failed.length === 1 ? '' : 's'} failed to send: ${sent.failed[0]}`;
    }
    if (result.error) error = error || `Stopped early: ${result.error}`;
    if (result.warning) error = error || result.warning;
  } catch (err) {
    if (err.challengeHost) noteChallenge(host);
    if (!getRow(id)) return null;
    error = err.message;
  } finally {
    checking.delete(id);
    activeCrawls.delete(id);
  }

  const title = watch.title || result?.threadTitle || '';
  // Only pages actually read (and dealt with) count, so one the crawl didn't get to isn't skipped.
  let newMaxPage = watch.last_max_page || 0;
  if (result && handled) newMaxPage = result.hasMorePages ? Math.max(newMaxPage, result.readThrough || 0) : result.maxPage;
  db.prepare(`
    UPDATE linkgrabber_watches
    SET last_checked_at = ?, last_crawl_id = COALESCE(?, last_crawl_id), last_new_count = ?, last_error = ?,
        title = CASE WHEN title = '' THEN ? ELSE title END, last_max_page = ?
    WHERE id = ? AND url = ?
  `).run(new Date().toISOString(), result ? crawlId : null, found.length, error, title, newMaxPage, id, watch.url);

  const named = { ...watch, title };
  if (found.length) notify.threadWatchNewLinks(named, found, TARGET_NAMES[watch.target] || null);
  // Only when it starts failing, not on every failed check after that.
  if (error && !watch.last_error) notify.watchError({ id: watch.id, name: title, url: watch.url }, error);
  console.log(`[linkgrabber] watch #${id}: ${error ? `error: ${error}` : `${found.length} new link(s)`}`);
  emitWatch(id);
  return { ...getWatch(id), found: found.length };
}

function isDue(watch, now) {
  if (!watch.last_checked_at) return true;
  return now - Date.parse(watch.last_checked_at) >= watch.interval_mins * 60 * 1000;
}

// Checks every enabled watch that's due, one at a time so a forum sees one crawler, not many.
async function checkDueWatches({ now = Date.now(), check = checkWatch } = {}) {
  if (ticking) return;
  ticking = true;
  try {
    const due = db.prepare('SELECT * FROM linkgrabber_watches WHERE enabled = 1').all().filter((w) => isDue(w, now));
    for (const watch of due) {
      // Earlier checks take a while: it may have been removed, paused or checked by hand since.
      const row = getRow(watch.id);
      if (!row || !row.enabled || checking.has(watch.id) || !isDue(row, now)) continue;
      const wait = challenged.get(linkGrabber.hostOf(row.url));
      if (wait && Date.now() < wait.until) continue;
      try {
        await check(watch.id);
      } catch (err) {
        console.error(`[linkgrabber] watch #${watch.id} check failed: ${err.message}`);
      }
    }
  } finally {
    ticking = false;
  }
}

// Someone signed in to a forum: its failing watches are checked now, not at their next turn.
async function recheckHost(host, { check = checkWatch } = {}) {
  const failing = db.prepare('SELECT * FROM linkgrabber_watches WHERE enabled = 1 AND last_error IS NOT NULL').all()
    .filter((w) => linkGrabber.hostOf(w.url) === host);
  for (const watch of failing) {
    const row = getRow(watch.id);
    if (!row || !row.enabled || checking.has(watch.id)) continue;
    await check(watch.id);
  }
}

function start() {
  forumBrowser.events.on('renewed', (host) => challenged.delete(host));
  forumBrowser.events.on('signedIn', (host) => {
    recheckHost(host).catch((err) => console.error(`[linkgrabber] Check after login failed: ${err.message}`));
  });
  cron.schedule('*/5 * * * *', () => {
    checkDueWatches().catch((err) => console.error(`[linkgrabber] Watch run failed: ${err.message}`));
  });
}

module.exports = {
  WATCH_TARGETS,
  LIMITS,
  WatchInputError,
  init,
  start,
  listWatches,
  getWatch,
  createWatch,
  updateWatch,
  deleteWatch,
  checkWatch,
  checkDueWatches,
  recheckHost,
};
