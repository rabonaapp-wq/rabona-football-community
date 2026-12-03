import { createHash } from 'node:crypto';
import { HttpsError } from 'firebase-functions/v2/https';

export interface ConversationAccess {
  playerUid: string;
  recipientType: 'coach' | 'academy';
  recipientId: string;
}

export function canAccessConversation(
  uid: string,
  conversation: ConversationAccess,
  academyOwnerUid?: string,
  coachRelationshipStatus?: string,
  accountRole?: string,
  coachProfileExists = false,
): boolean {
  if (conversation.playerUid === uid) return true;
  if (conversation.recipientType === 'coach') {
    return conversation.recipientId === uid && accountRole === 'coach' && coachProfileExists;
  }
  return conversation.recipientType === 'academy' &&
    (academyOwnerUid === uid ||
      (coachRelationshipStatus === 'active' && accountRole === 'coach' && coachProfileExists));
}

export function conversationDocumentId(
  playerUid: string,
  recipientType: 'coach' | 'academy',
  recipientId: string,
): string {
  return createHash('sha256')
    .update(`${playerUid}:${recipientType}:${recipientId}`)
    .digest('hex');
}

export function validateMessageText(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpsError('invalid-argument', 'Message text is required.');
  }
  const text = value.trim();
  if (text.length === 0 || text.length > 2000) {
    throw new HttpsError('invalid-argument', 'Messages must contain 1 to 2000 characters.');
  }
  return text;
}

export function nextRateLimit(
  current: { count?: unknown; resetAt?: { toMillis?: () => number } } | undefined,
  now: number,
  windowMs: number,
  maxCount: number,
): { count: number; resetAt: number } {
  const resetAt = current?.resetAt?.toMillis?.() || 0;
  const count = resetAt > now ? Number(current?.count) || 0 : 0;
  if (count >= maxCount) {
    throw new HttpsError('resource-exhausted', 'Too many requests. Try again later.');
  }
  return {
    count: count + 1,
    resetAt: resetAt > now ? resetAt : now + windowMs,
  };
}
