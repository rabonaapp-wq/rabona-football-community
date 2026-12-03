import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpsError } from 'firebase-functions/v2/https';
import {
  canAccessConversation,
  conversationDocumentId,
  nextRateLimit,
  validateMessageText,
} from '../dist/messaging/domain.js';

test('conversation reads are limited to the player and authorized recipient accounts', () => {
  const coachConversation = {
    playerUid: 'player',
    recipientType: 'coach',
    recipientId: 'coach',
  };
  assert.equal(canAccessConversation('player', coachConversation), true);
  assert.equal(canAccessConversation('coach', coachConversation, undefined, undefined, 'coach', true), true);
  assert.equal(canAccessConversation('coach', coachConversation, undefined, undefined, 'player', false), false);
  assert.equal(canAccessConversation('stranger', coachConversation), false);

  const academyConversation = {
    playerUid: 'player',
    recipientType: 'academy',
    recipientId: 'academy-id',
  };
  assert.equal(canAccessConversation('owner', academyConversation, 'owner'), true);
  assert.equal(canAccessConversation('coach', academyConversation, 'owner', 'active', 'coach', true), true);
  assert.equal(canAccessConversation('coach', academyConversation, 'owner', 'active', 'player', false), false);
  assert.equal(canAccessConversation('coach', academyConversation, 'owner', 'pending', 'coach', true), false);
  assert.equal(canAccessConversation('stranger', academyConversation, 'owner'), false);
});

test('conversation IDs are deterministic and scope recipients by kind', () => {
  assert.equal(conversationDocumentId('player', 'coach', 'target'), conversationDocumentId('player', 'coach', 'target'));
  assert.notEqual(conversationDocumentId('player', 'coach', 'target'), conversationDocumentId('other', 'coach', 'target'));
  assert.notEqual(conversationDocumentId('player', 'coach', 'target'), conversationDocumentId('player', 'academy', 'target'));
});

test('message text is trimmed and bounded', () => {
  assert.equal(validateMessageText('  hello  '), 'hello');
  assert.throws(() => validateMessageText('  '), HttpsError);
  assert.throws(() => validateMessageText('x'.repeat(2001)), HttpsError);
});

test('rate limits reset on expiry and reject requests at the cap', () => {
  assert.deepEqual(nextRateLimit(undefined, 1000, 60000, 2), { count: 1, resetAt: 61000 });
  assert.deepEqual(
    nextRateLimit({ count: 1, resetAt: { toMillis: () => 5000 } }, 1000, 60000, 2),
    { count: 2, resetAt: 5000 },
  );
  assert.deepEqual(
    nextRateLimit({ count: 2, resetAt: { toMillis: () => 5000 } }, 5000, 60000, 2),
    { count: 1, resetAt: 65000 },
  );
  assert.throws(
    () => nextRateLimit({ count: 2, resetAt: { toMillis: () => 5001 } }, 5000, 60000, 2),
    HttpsError,
  );
});
