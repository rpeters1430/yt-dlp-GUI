import test from 'node:test';
import assert from 'node:assert/strict';
import { applyUpdate, byQueueOrder, countStatuses, mergeList, pruneFinished } from './downloadsState.js';

test('mergeList preserves cached log and command_args when new list omits them', () => {
  const prev = [{ id: '1', status: 'downloading', percent: 10, log: 'line 1', command_args: 'yt-dlp x' }];
  const next = [{ id: '1', status: 'downloading', percent: 50 }];
  const merged = mergeList(prev, next);
  assert.equal(merged[0].percent, 50);
  assert.equal(merged[0].log, 'line 1');
  assert.equal(merged[0].command_args, 'yt-dlp x');
});

test('applyUpdate inserts new jobs at the front and merges existing ones', () => {
  const prev = [{ id: '1', status: 'queued', log: 'old' }];
  const inserted = applyUpdate(prev, { id: '2', status: 'downloading', percent: 5 });
  assert.deepEqual(inserted.map((j) => j.id), ['2', '1']);
  const updated = applyUpdate(inserted, { id: '1', status: 'downloading', percent: 25 });
  assert.equal(updated[1].percent, 25);
  assert.equal(updated[1].log, 'old');
});

test('pruneFinished keeps all active jobs and caps finished ones', () => {
  const list = [
    { id: 'a1', status: 'queued' },
    { id: 'f1', status: 'completed' },
    { id: 'f2', status: 'failed' },
    { id: 'a2', status: 'downloading' },
    { id: 'f3', status: 'completed' },
  ];
  const pruned = pruneFinished(list, 2);
  assert.deepEqual(pruned.map((j) => j.id), ['a1', 'f1', 'f2', 'a2']);
});

test('byQueueOrder sorts by priority descending then created_at ascending', () => {
  const jobs = [
    { id: 'low', priority: 0, created_at: '2026-01-01T00:00:00Z' },
    { id: 'hi-late', priority: 10, created_at: '2026-01-02T00:00:00Z' },
    { id: 'hi-early', priority: 10, created_at: '2026-01-01T00:00:00Z' },
  ];
  const sorted = [...jobs].sort(byQueueOrder);
  assert.deepEqual(sorted.map((j) => j.id), ['hi-early', 'hi-late', 'low']);
});

test('countStatuses tallies jobs per status', () => {
  const counts = countStatuses([
    { status: 'queued' },
    { status: 'queued' },
    { status: 'completed' },
    { status: 'failed' },
  ]);
  assert.deepEqual(counts, { queued: 2, downloading: 0, completed: 1, failed: 1 });
});
