import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canRespondToRelationship,
  canResubmitRequest,
} from '../dist/academy/domain.js';

test('only the party that did not initiate a pending coach relationship may respond', () => {
  assert.equal(canRespondToRelationship('pending', 'academy', 'coach'), true);
  assert.equal(canRespondToRelationship('pending', 'coach', 'academy'), true);
  assert.equal(canRespondToRelationship('pending', 'academy', 'academy'), false);
  assert.equal(canRespondToRelationship('active', 'academy', 'coach'), false);
  assert.equal(canRespondToRelationship('rejected', 'academy', 'coach'), false);
});

test('only new, rejected, or cancelled join requests can be submitted', () => {
  assert.equal(canResubmitRequest(undefined), true);
  assert.equal(canResubmitRequest('rejected'), true);
  assert.equal(canResubmitRequest('cancelled'), true);
  assert.equal(canResubmitRequest('pending'), false);
  assert.equal(canResubmitRequest('accepted'), false);
});
