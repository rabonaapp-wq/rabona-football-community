import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { db } from '../stories/context.js';
import { assertAccountActive, requireAuth } from '../stories/authorization.js';
import { isAccountActive } from '../stories/security.js';
import { writeNotification } from '../notifications.js';
import {
  canAccessConversation,
  conversationDocumentId,
  nextRateLimit,
  validateMessageText,
} from './domain.js';

type RecipientType = 'coach' | 'academy';

function requiredId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new HttpsError('invalid-argument', `${name} is invalid.`);
  }
  return value;
}

function limitUpdate(
  current: FirebaseFirestore.DocumentData | undefined,
  now: number,
  windowMs: number,
  maxCount: number,
) {
  const next = nextRateLimit(current, now, windowMs, maxCount);
  return {
    count: next.count,
    resetAt: Timestamp.fromMillis(next.resetAt),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function isConversationRecipient(
  uid: string,
  conversation: FirebaseFirestore.DocumentData,
  academy?: FirebaseFirestore.DocumentData,
  coachRelationship?: FirebaseFirestore.DocumentData,
  account?: FirebaseFirestore.DocumentData,
  coachProfileExists = false,
): boolean {
  const recipientType = conversation.recipientType;
  if (recipientType !== 'coach' && recipientType !== 'academy') return false;
  return canAccessConversation(
    uid,
    {
      playerUid: String(conversation.playerUid || ''),
      recipientType,
      recipientId: String(conversation.recipientId || ''),
    },
    academy?.ownerUid,
    coachRelationship?.status,
    account?.role,
    coachProfileExists,
  );
}

function messageTargetUid(
  conversation: FirebaseFirestore.DocumentData,
  academy?: FirebaseFirestore.DocumentData,
): string {
  return conversation.recipientType === 'academy'
    ? String(academy?.ownerUid || '')
    : String(conversation.recipientId || '');
}

async function assertActiveCaller(uid: string): Promise<void> {
  await assertAccountActive(uid);
}

export const startConversation = onCall(async (request) => {
  const playerUid = requireAuth(request);
  const recipientType = request.data?.recipientType;
  if (recipientType !== 'coach' && recipientType !== 'academy') {
    throw new HttpsError('invalid-argument', 'recipientType must be coach or academy.');
  }
  const recipientId = requiredId(request.data?.recipientId, 'recipientId');
  const text = validateMessageText(request.data?.text);
  await assertActiveCaller(playerUid);

  const conversationId = conversationDocumentId(playerUid, recipientType, recipientId);
  const conversationRef = db.doc(`conversations/${conversationId}`);
  const messageRef = conversationRef.collection('messages').doc(randomUUID());
  const now = Date.now();
  const requestLimitRef = db.doc(`rateLimits/${playerUid}_conversationRequests`);
  const notificationEventId = randomUUID();

  const result = await db.runTransaction(async (transaction) => {
    const [existing, playerSnapshot, playerProfile, requestLimit] = await Promise.all([
      transaction.get(conversationRef),
      transaction.get(db.doc(`users/${playerUid}`)),
      transaction.get(db.doc(`players/${playerUid}`)),
      transaction.get(requestLimitRef),
    ]);
    if (!isAccountActive(playerSnapshot.data()) ||
        playerSnapshot.data()?.role !== 'player' || !playerProfile.exists) {
      throw new HttpsError('permission-denied', 'Only active registered players can start conversations.');
    }
    if (existing.exists) return { conversationId, created: false };

    let recipientUid = recipientId;
    let recipientLabel = recipientId;
    let recipientUser: FirebaseFirestore.DocumentSnapshot | undefined;
    let academySnapshot: FirebaseFirestore.DocumentSnapshot | undefined;
    let coachProfile: FirebaseFirestore.DocumentSnapshot | undefined;
    if (recipientType === 'coach') {
      [recipientUser, coachProfile] = await Promise.all([
        transaction.get(db.doc(`users/${recipientId}`)),
        transaction.get(db.doc(`coaches/${recipientId}`)),
      ]);
      if (!isAccountActive(recipientUser.data()) ||
          recipientUser.data()?.role !== 'coach' || !coachProfile.exists) {
        throw new HttpsError('not-found', 'Coach not found.');
      }
      recipientLabel = [
        coachProfile.data()?.firstName,
        coachProfile.data()?.lastName,
      ].filter((part): part is string => typeof part === 'string').join(' ').trim() ||
        String(recipientUser.data()?.displayName || recipientId);
    } else {
      academySnapshot = await transaction.get(db.doc(`academies/${recipientId}`));
      if (!academySnapshot.exists) throw new HttpsError('not-found', 'Academy not found.');
      recipientLabel = String(academySnapshot.data()?.name || recipientId);
      recipientUid = String(academySnapshot.data()?.ownerUid || '');
      recipientUser = await transaction.get(db.doc(`users/${recipientUid}`));
      if (!recipientUid || !isAccountActive(recipientUser.data())) {
        throw new HttpsError('failed-precondition', 'The academy does not have an active owner account.');
      }
    }
    const [playerBlocksRecipient, recipientBlocksPlayer] = await Promise.all([
      transaction.get(db.doc(`blocks/${playerUid}/accounts/${recipientUid}`)),
      transaction.get(db.doc(`blocks/${recipientUid}/accounts/${playerUid}`)),
    ]);
    if (playerBlocksRecipient.exists || recipientBlocksPlayer.exists) {
      throw new HttpsError('permission-denied', 'Messaging is unavailable between these accounts.');
    }
    const incomingLimitRef = db.doc(`rateLimits/${recipientUid}_incomingConversationRequests`);
    const incomingLimitSnapshot = await transaction.get(incomingLimitRef);
    const limit = limitUpdate(requestLimit.data(), now, 24 * 60 * 60 * 1000, 20);
    const incomingLimit = limitUpdate(incomingLimitSnapshot.data(), now, 24 * 60 * 60 * 1000, 100);
    transaction.set(requestLimitRef, limit);
    transaction.set(incomingLimitRef, incomingLimit);
    transaction.create(conversationRef, {
      playerUid,
      playerLabel: String(playerSnapshot.data()?.displayName || playerUid),
      recipientType,
      recipientId,
      recipientLabel,
      recipientUid,
      status: 'pending',
      createdAt: FieldValue.serverTimestamp(),
      acceptedAt: null,
      lastMessageAt: FieldValue.serverTimestamp(),
      lastMessagePreview: text.slice(0, 120),
    });
    transaction.create(messageRef, {
      senderUid: playerUid,
      type: 'text',
      text,
      createdAt: FieldValue.serverTimestamp(),
    });
    writeNotification(transaction, {
      recipientUid,
      type: 'message_request',
      actorUid: playerUid,
      entityType: 'conversation',
      entityId: conversationId,
      title: 'طلب محادثة جديد',
      body: 'لديك طلب رسالة جديد.',
      eventId: notificationEventId,
    });
    return { conversationId, created: true };
  });
  return result;
});

export const respondToConversation = onCall(async (request) => {
  const actorUid = requireAuth(request);
  const conversationId = requiredId(request.data?.conversationId, 'conversationId');
  const decision = request.data?.decision;
  if (decision !== 'accept' && decision !== 'decline') {
    throw new HttpsError('invalid-argument', 'decision must be accept or decline.');
  }
  await assertActiveCaller(actorUid);
  const conversationRef = db.doc(`conversations/${conversationId}`);
  const eventId = randomUUID();
  const notificationEventId = randomUUID();

  await db.runTransaction(async (transaction) => {
    const conversationSnapshot = await transaction.get(conversationRef);
    if (!conversationSnapshot.exists) throw new HttpsError('not-found', 'Conversation not found.');
    const conversation = conversationSnapshot.data()!;
    const actorSnapshot = await transaction.get(db.doc(`users/${actorUid}`));
    const academySnapshot = conversation.recipientType === 'academy'
      ? await transaction.get(db.doc(`academies/${conversation.recipientId}`))
      : undefined;
    const coachRelationship = conversation.recipientType === 'academy'
      ? await transaction.get(db.doc(`academies/${conversation.recipientId}/coachRelationships/${actorUid}`))
      : undefined;
    const coachProfile = conversation.recipientType === 'coach' || conversation.recipientType === 'academy'
      ? await transaction.get(db.doc(`coaches/${actorUid}`))
      : undefined;
    const recipient = isConversationRecipient(
      actorUid,
      conversation,
      academySnapshot?.data(),
      coachRelationship?.data(),
      actorSnapshot.data(),
      Boolean(coachProfile?.exists),
    );
    if (!recipient || !isAccountActive(actorSnapshot.data())) {
      throw new HttpsError('permission-denied', 'Only the recipient can respond to this request.');
    }
    if (conversation.status !== 'pending') {
      throw new HttpsError('failed-precondition', 'This conversation request has already been handled.');
    }
    const targetUid = messageTargetUid(conversation, academySnapshot?.data());
    const [playerBlocksRecipient, recipientBlocksPlayer] = await Promise.all([
      transaction.get(db.doc(`blocks/${conversation.playerUid}/accounts/${targetUid}`)),
      transaction.get(db.doc(`blocks/${targetUid}/accounts/${conversation.playerUid}`)),
    ]);
    if (playerBlocksRecipient.exists || recipientBlocksPlayer.exists) {
      throw new HttpsError('permission-denied', 'Messaging is unavailable between these accounts.');
    }
    const status = decision === 'accept' ? 'accepted' : 'declined';
    transaction.update(conversationRef, {
      status,
      acceptedAt: decision === 'accept' ? FieldValue.serverTimestamp() : null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    writeNotification(transaction, {
      recipientUid: String(conversation.playerUid),
      type: 'message_request_response',
      actorUid,
      entityType: 'conversation',
      entityId: conversationId,
      title: decision === 'accept' ? 'تم قبول طلب المحادثة' : 'تم رفض طلب المحادثة',
      body: decision === 'accept'
        ? 'يمكنك الآن متابعة المحادثة.'
        : 'لم تتم الموافقة على طلب المحادثة.',
      eventId: notificationEventId,
    });
    transaction.create(db.doc(`conversationEvents/${eventId}`), {
      conversationId,
      actorUid,
      action: status,
      createdAt: FieldValue.serverTimestamp(),
    });
  });
});

export const sendConversationMessage = onCall(async (request) => {
  const senderUid = requireAuth(request);
  const conversationId = requiredId(request.data?.conversationId, 'conversationId');
  const text = validateMessageText(request.data?.text);
  await assertActiveCaller(senderUid);
  const conversationRef = db.doc(`conversations/${conversationId}`);
  const messageRef = conversationRef.collection('messages').doc(randomUUID());
  const rateLimitRef = db.doc(`rateLimits/${senderUid}_conversationMessages`);
  const notificationEventId = randomUUID();
  const now = Date.now();

  await db.runTransaction(async (transaction) => {
    const conversationSnapshot = await transaction.get(conversationRef);
    if (!conversationSnapshot.exists) throw new HttpsError('not-found', 'Conversation not found.');
    const conversation = conversationSnapshot.data()!;
    const senderSnapshot = await transaction.get(db.doc(`users/${senderUid}`));
    const academySnapshot = conversation.recipientType === 'academy'
      ? await transaction.get(db.doc(`academies/${conversation.recipientId}`))
      : undefined;
    const coachRelationship = conversation.recipientType === 'academy'
      ? await transaction.get(db.doc(`academies/${conversation.recipientId}/coachRelationships/${senderUid}`))
      : undefined;
    const senderCoachProfile = conversation.playerUid !== senderUid &&
        (conversation.recipientType === 'coach' || conversation.recipientType === 'academy')
      ? await transaction.get(db.doc(`coaches/${senderUid}`))
      : undefined;
    const isPlayer = conversation.playerUid === senderUid;
    const isRecipient = isConversationRecipient(
      senderUid,
      conversation,
      academySnapshot?.data(),
      coachRelationship?.data(),
      senderSnapshot.data(),
      Boolean(senderCoachProfile?.exists),
    );
    if ((!isPlayer && !isRecipient) || !isAccountActive(senderSnapshot.data()) ||
        (isPlayer && senderSnapshot.data()?.role !== 'player')) {
      throw new HttpsError('permission-denied', 'Only conversation participants can send messages.');
    }
    if (conversation.status !== 'accepted') {
      throw new HttpsError('failed-precondition', 'The conversation must be accepted before sending more messages.');
    }
    const targetUid = messageTargetUid(conversation, academySnapshot?.data());
    const [playerBlocksRecipient, recipientBlocksPlayer, rateLimit] = await Promise.all([
      transaction.get(db.doc(`blocks/${conversation.playerUid}/accounts/${targetUid}`)),
      transaction.get(db.doc(`blocks/${targetUid}/accounts/${conversation.playerUid}`)),
      transaction.get(rateLimitRef),
    ]);
    if (playerBlocksRecipient.exists || recipientBlocksPlayer.exists) {
      throw new HttpsError('permission-denied', 'Messaging is unavailable between these accounts.');
    }
    const limit = limitUpdate(rateLimit.data(), now, 60 * 1000, 30);
    transaction.set(rateLimitRef, limit);
    transaction.create(messageRef, {
      senderUid,
      type: 'text',
      text,
      createdAt: FieldValue.serverTimestamp(),
    });
    transaction.update(conversationRef, {
      lastMessageAt: FieldValue.serverTimestamp(),
      lastMessagePreview: text.slice(0, 120),
    });
    writeNotification(transaction, {
      recipientUid: isPlayer ? targetUid : String(conversation.playerUid),
      type: 'message_received',
      actorUid: senderUid,
      entityType: 'conversation',
      entityId: conversationId,
      title: 'رسالة جديدة',
      body: 'لديك رسالة جديدة.',
      eventId: notificationEventId,
    });
  });
});

export const reportConversation = onCall(async (request) => {
  const reporterUid = requireAuth(request);
  const conversationId = requiredId(request.data?.conversationId, 'conversationId');
  const messageId = request.data?.messageId === undefined
    ? undefined
    : requiredId(request.data.messageId, 'messageId');
  const reason = typeof request.data?.reason === 'string' ? request.data.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500) {
    throw new HttpsError('invalid-argument', 'A report reason between 3 and 500 characters is required.');
  }
  await assertActiveCaller(reporterUid);
  const conversationRef = db.doc(`conversations/${conversationId}`);
  const reportRef = db.collection('reports').doc(randomUUID());
  const rateLimitRef = db.doc(`rateLimits/${reporterUid}_conversationReports`);
  const now = Date.now();

  await db.runTransaction(async (transaction) => {
    const [conversationSnapshot, reporterSnapshot, rateLimit] = await Promise.all([
      transaction.get(conversationRef),
      transaction.get(db.doc(`users/${reporterUid}`)),
      transaction.get(rateLimitRef),
    ]);
    if (!conversationSnapshot.exists) throw new HttpsError('not-found', 'Conversation not found.');
    const conversation = conversationSnapshot.data()!;
    const academySnapshot = conversation.recipientType === 'academy'
      ? await transaction.get(db.doc(`academies/${conversation.recipientId}`))
      : undefined;
    const coachRelationship = conversation.recipientType === 'academy'
      ? await transaction.get(db.doc(`academies/${conversation.recipientId}/coachRelationships/${reporterUid}`))
      : undefined;
    const reporterCoachProfile = conversation.playerUid !== reporterUid &&
        (conversation.recipientType === 'coach' || conversation.recipientType === 'academy')
      ? await transaction.get(db.doc(`coaches/${reporterUid}`))
      : undefined;
    const isParticipant = conversation.playerUid === reporterUid || isConversationRecipient(
      reporterUid,
      conversation,
      academySnapshot?.data(),
      coachRelationship?.data(),
      reporterSnapshot.data(),
      Boolean(reporterCoachProfile?.exists),
    );
    if (!isParticipant || !isAccountActive(reporterSnapshot.data())) {
      throw new HttpsError('permission-denied', 'Only conversation participants can report it.');
    }
    let reportedUid = conversation.playerUid === reporterUid
      ? messageTargetUid(conversation, academySnapshot?.data())
      : String(conversation.playerUid);
    if (messageId) {
      const messageSnapshot = await transaction.get(conversationRef.collection('messages').doc(messageId));
      if (!messageSnapshot.exists) throw new HttpsError('not-found', 'Message not found.');
      reportedUid = String(messageSnapshot.data()?.senderUid || '');
      if (!reportedUid || reportedUid === reporterUid) {
        throw new HttpsError('invalid-argument', 'The selected message cannot be reported by its sender.');
      }
    }
    const limit = limitUpdate(rateLimit.data(), now, 60 * 60 * 1000, 5);
    transaction.set(rateLimitRef, limit);
    transaction.create(reportRef, {
      conversationId,
      messageId: messageId || null,
      reporterUid,
      reportedUid,
      reason,
      status: 'open',
      createdAt: FieldValue.serverTimestamp(),
    });
  });
});
