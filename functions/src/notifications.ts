import { createHash } from 'node:crypto';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { db } from './stories/context.js';

export type NotificationType =
  | 'academy_join_request'
  | 'academy_membership'
  | 'academy_coach_request'
  | 'academy_coach_relationship'
  | 'message_request'
  | 'message_request_response'
  | 'message_received'
  | 'social_follow'
  | 'social_like'
  | 'social_comment'
  | 'booking_request'
  | 'booking_confirmed'
  | 'booking_cancelled'
  | 'training_attendance'
  | 'player_evaluation'
  | 'member_subscription';

const categoryByType: Record<NotificationType, string> = {
  academy_join_request: 'academy',
  academy_membership: 'academy',
  academy_coach_request: 'coach',
  academy_coach_relationship: 'coach',
  message_request: 'message',
  message_request_response: 'message',
  message_received: 'message',
  social_follow: 'social',
  social_like: 'social',
  social_comment: 'social',
  booking_request: 'subscription',
  booking_confirmed: 'subscription',
  booking_cancelled: 'subscription',
  training_attendance: 'training',
  player_evaluation: 'evaluation',
  member_subscription: 'subscription',
};

type NotificationInput = {
  recipientUid: string;
  type: NotificationType;
  actorUid: string | null;
  entityType: 'academy' | 'membership' | 'coach_relationship' | 'conversation' | 'post' | 'profile' | 'booking';
  entityId: string;
  title: string;
  body: string;
  eventId: string;
};

function notificationDocument(input: NotificationInput) {
  return {
    ...input,
    category: categoryByType[input.type],
    readAt: null,
    createdAt: FieldValue.serverTimestamp(),
  };
}

export function writeNotification(
  transaction: Transaction,
  input: NotificationInput,
): void {
  transaction.set(db.doc(`notifications/${notificationId(input)}`), notificationDocument(input));
}

export async function createNotification(input: NotificationInput): Promise<void> {
  const reference = db.doc(`notifications/${notificationId(input)}`);
  await db.runTransaction(async (transaction) => {
    const existing = await transaction.get(reference);
    if (!existing.exists) transaction.create(reference, notificationDocument(input));
  });
}

function notificationId(input: NotificationInput): string {
  return createHash('sha256')
    .update(`${input.recipientUid}:${input.eventId}`)
    .digest('hex');
}
