import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure } from './historyHelpers.js';

test('classifyFailure categorizes bot checks, auth, unavailable, and network errors', () => {
  assert.equal(classifyFailure("ERROR: Sign in to confirm you're not a bot"), 'bot_check');
  assert.equal(classifyFailure('ERROR: Sign in to confirm your age'), 'auth_required');
  assert.equal(classifyFailure('ERROR: Private video. Sign in if you have been granted access'), 'auth_required');
  assert.equal(classifyFailure('ERROR: Video unavailable'), 'unavailable');
  assert.equal(classifyFailure('ERROR: This video has been removed by the uploader'), 'unavailable');
  assert.equal(classifyFailure('Connection reset by peer'), 'network_or_stalled');
  assert.equal(classifyFailure(''), 'network_or_stalled');
});
