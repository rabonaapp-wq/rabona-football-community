import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canAccessStory,
  isAccountActive,
  isStoryActive,
  shouldRetryCleanup,
} from '../dist/stories/security.js';

test('only active registered accounts can use Stories', () => {
  assert.equal(isAccountActive({}), true);
  assert.equal(isAccountActive({ status: 'active' }), true);
  assert.equal(isAccountActive({ status: 'suspended' }), false);
  assert.equal(isAccountActive({ isRegistered: false }), false);
  assert.equal(isAccountActive(undefined), false);
});

test('expired or non-active Stories are not accessible', () => {
  assert.equal(isStoryActive({
    publicationStatus: 'ACTIVE',
    expiresAt: { toMillis: () => 101 },
  }, 100), true);
  assert.equal(isStoryActive({
    publicationStatus: 'ACTIVE',
    expiresAt: { toMillis: () => 100 },
  }, 100), false);
  assert.equal(isStoryActive({
    publicationStatus: 'DELETING',
    expiresAt: { toMillis: () => 101 },
  }, 100), false);
});

test('followers only applies in both block directions while owners retain access', () => {
  assert.equal(canAccessStory('viewer', 'owner', true, false), true);
  assert.equal(canAccessStory('viewer', 'owner', false, false), false);
  assert.equal(canAccessStory('viewer', 'owner', true, true), false);
  assert.equal(canAccessStory('owner', 'owner', false, true), true);
});

test('failed and in-progress cleanup states are selected for retry', () => {
  assert.equal(shouldRetryCleanup({ publicationStatus: 'DELETING' }), true);
  assert.equal(shouldRetryCleanup({ processingStatus: 'CLEANUP_FAILED' }), true);
  assert.equal(shouldRetryCleanup({
    publicationStatus: 'ACTIVE',
    expiresAt: { toMillis: () => 99 },
  }, 100), true);
  assert.equal(shouldRetryCleanup({
    publicationStatus: 'ACTIVE',
    expiresAt: { toMillis: () => 101 },
  }, 100), false);
});
