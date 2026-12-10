// Clearing History and compacting the database: what goes, what only hides, what stays.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadQueue } = require('../helpers/queueHarness');

const SRC = path.join(__dirname, '..', '..', 'src');

function sqlTime(daysAgo) {
  return new Date(Date.now() - daysAgo * 86400000).toISOString().replace('T', ' ').slice(0, 19);
}

function setup(t, settings = {}) {
  const q = loadQueue(t);
  const history = require(path.join(SRC, 'services', 'history'));
  const cleanup = require(path.join(SRC, 'services', 'cleanup'));
  const setSetting = q.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(settings)) setSetting.run(key, String(value));

  function add(id, status, { daysAgo = 0, log = 'line 1\nline 2', filepath = `/media/${id}.mp4` } = {}) {
    const time = sqlTime(daysAgo);
    q.db.prepare(`
      INSERT INTO downloads (id, url, status, title, filepath, log, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, `https://example.com/${id}`, status, `Video ${id}`, status === 'completed' ? filepath : null, log, time, time);
  }
  const row = (id) => q.db.prepare('SELECT id, status, log, history_hidden, filepath FROM downloads WHERE id = ?').get(id);
  return { q, history, cleanup, add, row };
}

test('clearing removes failed and auto-deleted entries but only hides completed ones', (t) => {
  const s = setup(t);
  s.q.queue.init(s.q.io);
  s.add('done', 'completed');
  s.add('bad', 'failed');
  s.add('gone', 'deleted');
  s.add('waiting', 'queued');

  const result = s.history.clearHistory({ statuses: ['completed', 'failed', 'deleted'] });
  assert.deepEqual(result, { removed: 2, hidden: 1 });
  assert.equal(s.row('bad'), undefined);
  assert.equal(s.row('gone'), undefined);
  // The completed row (and so its Library entry and file) is still there, just out of History.
  assert.deepEqual(s.row('done'), { id: 'done', status: 'completed', log: null, history_hidden: 1, filepath: '/media/done.mp4' });
  assert.equal(s.row('waiting').status, 'queued');

  const search = s.q.queue.searchJobs({ status: 'all' });
  assert.deepEqual(search.jobs.map((j) => j.id), ['waiting']);
  assert.deepEqual(s.q.queue.listJobs().map((j) => j.id), ['waiting']);
  assert.equal(s.q.queue.findCompletedDuplicates([{ url: 'https://example.com/done' }])['https://example.com/done'] !== undefined, true);
  // One list refresh for the whole batch.
  assert.equal(s.q.io.of('jobs:init').length, 1);
});

test('olderThanDays and the chosen statuses limit what is cleared', (t) => {
  const s = setup(t);
  s.add('old-fail', 'failed', { daysAgo: 40 });
  s.add('new-fail', 'failed', { daysAgo: 2 });
  s.add('old-done', 'completed', { daysAgo: 40 });

  assert.deepEqual(s.history.clearHistory({ statuses: ['failed'], olderThanDays: 30 }), { removed: 1, hidden: 0 });
  assert.equal(s.row('old-fail'), undefined);
  assert.ok(s.row('new-fail'));
  assert.equal(s.row('old-done').history_hidden, 0);
  assert.deepEqual(s.history.clearHistory({ statuses: ['bogus'] }), { removed: 0, hidden: 0 });
});

test('nightly maintenance applies the history and log settings, and does nothing while they are off', (t) => {
  const s = setup(t);
  s.add('old-done', 'completed', { daysAgo: 100 });
  s.add('mid-done', 'completed', { daysAgo: 20 });
  s.add('mid-fail', 'failed', { daysAgo: 20 });
  s.add('new-done', 'completed', { daysAgo: 1 });

  assert.deepEqual(s.cleanup.runDbMaintenance().history, { removed: 0, hidden: 0, logsDropped: 0 });
  assert.equal(s.row('old-done').history_hidden, 0);

  s.q.db.prepare("INSERT INTO settings (key, value) VALUES ('history_keep_days', '90'), ('history_log_days', '14')").run();
  assert.deepEqual(s.cleanup.runDbMaintenance().history, { removed: 0, hidden: 1, logsDropped: 1 });
  assert.equal(s.row('old-done').history_hidden, 1);
  assert.equal(s.row('mid-done').log, null);
  assert.equal(s.row('mid-done').history_hidden, 0);
  // A failed job keeps its log: that's what explains the failure.
  assert.equal(s.row('mid-fail').log, 'line 1\nline 2');
  assert.equal(s.row('new-done').log, 'line 1\nline 2');
});

test('database stats and compacting give freed space back', (t) => {
  const s = setup(t);
  const bigLog = 'x'.repeat(200000);
  for (let i = 0; i < 20; i++) s.add(`f${i}`, 'failed', { log: bigLog });
  s.q.db.pragma('wal_checkpoint(TRUNCATE)');

  const before = s.history.getDatabaseStats();
  assert.equal(before.downloads.total, 20);
  assert.equal(before.downloads.byStatus.failed, 20);
  assert.ok(before.logBytes >= 20 * 200000);

  s.history.clearHistory({ statuses: ['failed'] });
  const result = s.history.compactDatabase();
  assert.ok(result.savedBytes > 2 * 1024 * 1024, `saved ${result.savedBytes}`);
  assert.equal(result.stats.downloads.total, 0);
  assert.equal(result.stats.reclaimableBytes, 0);
});

test('compacting is refused while something is downloading', (t) => {
  const s = setup(t);
  s.add('busy', 'downloading');
  assert.throws(() => s.history.compactDatabase(), (err) => err.status === 409);
});

test('routes validate input and save the history settings', async (t) => {
  const s = setup(t);
  s.add('bad', 'failed');
  const express = require('express');
  const userId = s.q.db.prepare("INSERT INTO users (username, password_hash) VALUES ('admin', 'x')").run().lastInsertRowid;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = { userId, sessionVersion: 1, destroy: (cb) => cb && cb() };
    next();
  });
  app.use('/api/cleanup', require(path.join(SRC, 'routes', 'cleanup')));
  app.use('/api/downloads', require(path.join(SRC, 'routes', 'downloads')));
  const server = await new Promise((resolve) => { const srv = app.listen(0, () => resolve(srv)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = (url, method, body) => fetch(base + url, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });

  assert.equal((await call('/downloads/clear-history', 'POST', { statuses: ['queued'] })).status, 400);
  assert.equal((await call('/downloads/clear-history', 'POST', { statuses: ['failed'], olderThanDays: -1 })).status, 400);
  const cleared = await call('/downloads/clear-history', 'POST', { statuses: ['failed'], olderThanDays: '' });
  assert.deepEqual(await cleared.json(), { removed: 1, hidden: 0 });

  assert.equal((await call('/cleanup/settings', 'PUT', { historyDays: 1.5 })).status, 400);
  const saved = await (await call('/cleanup/settings', 'PUT', { historyDays: 90, logDays: 0 })).json();
  assert.equal(saved.historyDays, 90);
  assert.equal(saved.logDays, 0);

  const stats = await (await call('/cleanup/database', 'GET')).json();
  assert.equal(stats.downloads.total, 0);
  const compact = await (await call('/cleanup/compact', 'POST')).json();
  assert.equal(compact.ok, true);
});
