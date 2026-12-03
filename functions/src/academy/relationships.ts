import { randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { db } from '../stories/context.js';
import { assertAccountActive, requireAuth } from '../stories/authorization.js';
import { isAccountActive } from '../stories/security.js';
import { writeNotification } from '../notifications.js';
import { canRespondToRelationship, canResubmitRequest } from './domain.js';

function requiredId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new HttpsError('invalid-argument', `${name} is invalid.`);
  }
  return value;
}

async function assertAcademyOwner(academyId: string, uid: string): Promise<void> {
  const academy = await db.doc(`academies/${academyId}`).get();
  if (!academy.exists || academy.data()?.ownerUid !== uid) {
    throw new HttpsError('permission-denied', 'Only the academy owner can do this.');
  }
}

export const requestAcademyJoin = onCall(async (request) => {
  const playerUid = requireAuth(request);
  const academyId = requiredId(request.data?.academyId, 'academyId');
  const player = await assertAccountActive(playerUid);
  if (player.role !== 'player' || !(await db.doc(`players/${playerUid}`).get()).exists) {
    throw new HttpsError('permission-denied', 'Only registered players can request membership.');
  }

  const academyRef = db.doc(`academies/${academyId}`);
  const requestRef = academyRef.collection('joinRequests').doc(playerUid);
  const memberRef = academyRef.collection('members').doc(playerUid);
  const eventRef = requestRef.collection('events').doc(randomUUID());
  const notificationRefId = randomUUID();
  const playerRef = db.doc(`users/${playerUid}`);

  await db.runTransaction(async (transaction) => {
    const [academySnapshot, requestSnapshot, memberSnapshot, playerSnapshot] = await Promise.all([
      transaction.get(academyRef),
      transaction.get(requestRef),
      transaction.get(memberRef),
      transaction.get(playerRef),
    ]);
    if (!academySnapshot.exists) throw new HttpsError('not-found', 'Academy not found.');
    const academy = academySnapshot.data()!;
    if (!isAccountActive(playerSnapshot.data()) || playerSnapshot.data()?.role !== 'player') {
      throw new HttpsError('permission-denied', 'Only active registered players can request membership.');
    }
    if (memberSnapshot.data()?.status === 'active') {
      throw new HttpsError('already-exists', 'You are already an active member.');
    }
    if (!canResubmitRequest(requestSnapshot.data()?.status)) {
      if (requestSnapshot.data()?.status === 'pending') return;
      throw new HttpsError('failed-precondition', 'This request cannot be submitted again.');
    }
    const ownerUid = String(academy.ownerUid || '');
    const [playerBlocksOwner, ownerBlocksPlayer] = await Promise.all([
      transaction.get(db.doc(`blocks/${playerUid}/accounts/${ownerUid}`)),
      transaction.get(db.doc(`blocks/${ownerUid}/accounts/${playerUid}`)),
    ]);
    if (!ownerUid || playerBlocksOwner.exists || ownerBlocksPlayer.exists) {
      throw new HttpsError('permission-denied', 'This relationship is unavailable.');
    }

    transaction.set(requestRef, {
      academyId,
      playerUid,
      status: 'pending',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(eventRef, {
      action: 'submitted',
      actorUid: playerUid,
      createdAt: FieldValue.serverTimestamp(),
    });
    writeNotification(transaction, {
      recipientUid: ownerUid,
      type: 'academy_join_request',
      actorUid: playerUid,
      entityType: 'academy',
      entityId: academyId,
      title: 'طلب انضمام جديد',
      body: 'لديك طلب انضمام جديد للأكاديمية.',
      eventId: notificationRefId,
    });
  });
});

export const respondToAcademyJoinRequest = onCall(async (request) => {
  const ownerUid = requireAuth(request);
  const academyId = requiredId(request.data?.academyId, 'academyId');
  const playerUid = requiredId(request.data?.playerUid, 'playerUid');
  const decision = request.data?.decision;
  if (decision !== 'accept' && decision !== 'reject') {
    throw new HttpsError('invalid-argument', 'decision must be accept or reject.');
  }
  await assertAccountActive(ownerUid);
  await assertAcademyOwner(academyId, ownerUid);

  const academyRef = db.doc(`academies/${academyId}`);
  const requestRef = academyRef.collection('joinRequests').doc(playerUid);
  const memberRef = academyRef.collection('members').doc(playerUid);
  const eventRef = requestRef.collection('events').doc(randomUUID());
  const notificationEventId = randomUUID();
  const ownerRef = db.doc(`users/${ownerUid}`);

  await db.runTransaction(async (transaction) => {
    const [academySnapshot, requestSnapshot, playerSnapshot, playerProfile, ownerSnapshot, memberSnapshot] =
      await Promise.all([
        transaction.get(academyRef),
        transaction.get(requestRef),
        transaction.get(db.doc(`users/${playerUid}`)),
        transaction.get(db.doc(`players/${playerUid}`)),
        transaction.get(ownerRef),
        transaction.get(memberRef),
      ]);
    if (!academySnapshot.exists || !requestSnapshot.exists) {
      throw new HttpsError('not-found', 'Join request not found.');
    }
    if (academySnapshot.data()?.ownerUid !== ownerUid) {
      throw new HttpsError('permission-denied', 'Only the academy owner can respond.');
    }
    if (requestSnapshot.data()?.status !== 'pending') {
      throw new HttpsError('failed-precondition', 'This request has already been handled.');
    }
    if (decision === 'accept' && memberSnapshot.data()?.status === 'active') {
      throw new HttpsError('already-exists', 'The player is already an active member.');
    }
    if (!isAccountActive(playerSnapshot.data()) || playerSnapshot.data()?.role !== 'player' ||
        !playerProfile.exists || !isAccountActive(ownerSnapshot.data())) {
      throw new HttpsError('failed-precondition', 'The player or academy owner account is not active.');
    }
    if (decision === 'accept') {
      const [playerBlocksOwner, ownerBlocksPlayer] = await Promise.all([
        transaction.get(db.doc(`blocks/${playerUid}/accounts/${ownerUid}`)),
        transaction.get(db.doc(`blocks/${ownerUid}/accounts/${playerUid}`)),
      ]);
      if (playerBlocksOwner.exists || ownerBlocksPlayer.exists) {
        throw new HttpsError('permission-denied', 'This relationship is unavailable.');
      }
    }

    const status = decision === 'accept' ? 'accepted' : 'rejected';
    transaction.update(requestRef, {
      status,
      respondedAt: FieldValue.serverTimestamp(),
      respondedBy: ownerUid,
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (decision === 'accept') {
      transaction.set(memberRef, {
        academyId,
        playerUid,
        status: 'active',
        joinedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        createdBy: ownerUid,
      });
    }
    transaction.create(eventRef, {
      action: status,
      actorUid: ownerUid,
      createdAt: FieldValue.serverTimestamp(),
    });
    writeNotification(transaction, {
      recipientUid: playerUid,
      type: 'academy_membership',
      actorUid: ownerUid,
      entityType: 'membership',
      entityId: academyId,
      title: decision === 'accept' ? 'تم قبول طلب الانضمام' : 'تحديث طلب الانضمام',
      body: decision === 'accept'
        ? 'تم قبولك كعضو في الأكاديمية.'
        : 'لم تتم الموافقة على طلب الانضمام هذه المرة.',
      eventId: notificationEventId,
    });
  });
});

export const requestAcademyCoachRelationship = onCall(async (request) => {
  const callerUid = requireAuth(request);
  const academyId = requiredId(request.data?.academyId, 'academyId');
  const requestedCoachUid = request.data?.coachUid === undefined
    ? callerUid
    : requiredId(request.data.coachUid, 'coachUid');
  const academyRef = db.doc(`academies/${academyId}`);
  const relationshipRef = academyRef.collection('coachRelationships').doc(requestedCoachUid);
  const initiator: 'academy' | 'coach' = callerUid === requestedCoachUid ? 'coach' : 'academy';
  const [callerAccount, coachAccount] = await Promise.all([
    assertAccountActive(callerUid),
    callerUid === requestedCoachUid ? Promise.resolve(null) : assertAccountActive(requestedCoachUid),
  ]);
  if (initiator === 'coach' && callerAccount.role !== 'coach') {
    throw new HttpsError('permission-denied', 'Only registered coaches can request a relationship.');
  }
  if (coachAccount && coachAccount.role !== 'coach') {
    throw new HttpsError('invalid-argument', 'The target account is not a registered coach.');
  }
  const eventRef = relationshipRef.collection('events').doc(randomUUID());
  const notificationEventId = randomUUID();
  await db.runTransaction(async (transaction) => {
    const [academySnapshot, current, callerSnapshot, coachUserSnapshot, coachProfile] = await Promise.all([
      transaction.get(academyRef),
      transaction.get(relationshipRef),
      transaction.get(db.doc(`users/${callerUid}`)),
      transaction.get(db.doc(`users/${requestedCoachUid}`)),
      transaction.get(db.doc(`coaches/${requestedCoachUid}`)),
    ]);
    if (!academySnapshot.exists) throw new HttpsError('not-found', 'Academy not found.');
    const currentOwnerUid = String(academySnapshot.data()?.ownerUid || '');
    if ((initiator === 'academy' && currentOwnerUid !== callerUid) ||
        (initiator === 'coach' && currentOwnerUid === requestedCoachUid)) {
      throw new HttpsError('permission-denied', 'The caller is not allowed to start this relationship.');
    }
    if (!isAccountActive(callerSnapshot.data()) || !isAccountActive(coachUserSnapshot.data()) ||
        coachUserSnapshot.data()?.role !== 'coach' || !coachProfile.exists) {
      throw new HttpsError('permission-denied', 'Both an active academy and registered coach are required.');
    }
    const [ownerBlocksCoach, coachBlocksOwner] = await Promise.all([
      transaction.get(db.doc(`blocks/${currentOwnerUid}/accounts/${requestedCoachUid}`)),
      transaction.get(db.doc(`blocks/${requestedCoachUid}/accounts/${currentOwnerUid}`)),
    ]);
    if (ownerBlocksCoach.exists || coachBlocksOwner.exists) {
      throw new HttpsError('permission-denied', 'This relationship is unavailable.');
    }
    if (current.data()?.status === 'active') {
      throw new HttpsError('already-exists', 'This coach is already active in the academy.');
    }
    if (!canResubmitRequest(current.data()?.status)) {
      if (current.data()?.status === 'pending') return;
      throw new HttpsError('failed-precondition', 'This relationship cannot be requested again.');
    }
    transaction.set(relationshipRef, {
      academyId,
      coachUid: requestedCoachUid,
      status: 'pending',
      initiatedBy: initiator,
      initiatedByUid: callerUid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(eventRef, {
      action: 'requested',
      actorUid: callerUid,
      createdAt: FieldValue.serverTimestamp(),
    });
    writeNotification(transaction, {
      recipientUid: initiator === 'academy' ? requestedCoachUid : currentOwnerUid,
      type: 'academy_coach_request',
      actorUid: callerUid,
      entityType: 'coach_relationship',
      entityId: academyId,
      title: initiator === 'academy' ? 'دعوة تدريب جديدة' : 'طلب انضمام مدرب',
      body: initiator === 'academy'
        ? 'أرسلت لك أكاديمية دعوة للانضمام إلى فريقها.'
        : 'يوجد طلب جديد من مدرب للانضمام إلى الأكاديمية.',
      eventId: notificationEventId,
    });
  });
});

export const respondToAcademyCoachRelationship = onCall(async (request) => {
  const actorUid = requireAuth(request);
  const academyId = requiredId(request.data?.academyId, 'academyId');
  const coachUid = requiredId(request.data?.coachUid, 'coachUid');
  const decision = request.data?.decision;
  if (decision !== 'accept' && decision !== 'reject') {
    throw new HttpsError('invalid-argument', 'decision must be accept or reject.');
  }
  const academyRef = db.doc(`academies/${academyId}`);
  const relationshipRef = academyRef.collection('coachRelationships').doc(coachUid);
  await assertAccountActive(actorUid);
  const eventRef = relationshipRef.collection('events').doc(randomUUID());
  const notificationEventId = randomUUID();

  await db.runTransaction(async (transaction) => {
    const [currentAcademy, currentRelationship, coachAccount, coachProfile] = await Promise.all([
      transaction.get(academyRef),
      transaction.get(relationshipRef),
      transaction.get(db.doc(`users/${coachUid}`)),
      transaction.get(db.doc(`coaches/${coachUid}`)),
    ]);
    if (!currentAcademy.exists || !currentRelationship.exists) {
      throw new HttpsError('not-found', 'Coach relationship not found.');
    }
    const current = currentRelationship.data()!;
    const currentOwnerUid = String(currentAcademy.data()?.ownerUid || '');
    const currentActorRole = actorUid === coachUid
      ? 'coach'
      : actorUid === currentOwnerUid ? 'academy' : null;
    const actorSnapshot = await transaction.get(db.doc(`users/${actorUid}`));
    if (!isAccountActive(actorSnapshot.data())) {
      throw new HttpsError('permission-denied', 'An active account is required.');
    }
    if (!currentActorRole ||
        !canRespondToRelationship(current.status, current.initiatedBy, currentActorRole)) {
      throw new HttpsError('failed-precondition', 'This relationship has already been handled.');
    }
    if (!isAccountActive(coachAccount.data()) ||
        coachAccount.data()?.role !== 'coach' || !coachProfile.exists) {
      throw new HttpsError('failed-precondition', 'The coach account is not active.');
    }
    if (currentActorRole === 'coach' &&
        (actorSnapshot.data()?.role !== 'coach' || !coachProfile.exists)) {
      throw new HttpsError('permission-denied', 'An active coach profile is required.');
    }
    if (decision === 'accept') {
      const [ownerBlocksCoach, coachBlocksOwner] = await Promise.all([
        transaction.get(db.doc(`blocks/${currentOwnerUid}/accounts/${coachUid}`)),
        transaction.get(db.doc(`blocks/${coachUid}/accounts/${currentOwnerUid}`)),
      ]);
      if (ownerBlocksCoach.exists || coachBlocksOwner.exists) {
        throw new HttpsError('permission-denied', 'This relationship is unavailable.');
      }
    }
    const status = decision === 'accept' ? 'active' : 'rejected';
    transaction.update(relationshipRef, {
      status,
      respondedBy: actorUid,
      respondedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(eventRef, {
      action: status,
      actorUid,
      createdAt: FieldValue.serverTimestamp(),
    });
    writeNotification(transaction, {
      recipientUid: String(current.initiatedByUid),
      type: 'academy_coach_relationship',
      actorUid,
      entityType: 'coach_relationship',
      entityId: academyId,
      title: decision === 'accept' ? 'تم تفعيل علاقة المدرب' : 'تم رفض طلب المدرب',
      body: decision === 'accept'
        ? 'تمت الموافقة على علاقة المدرب بالأكاديمية.'
        : 'لم تتم الموافقة على علاقة المدرب بالأكاديمية.',
      eventId: notificationEventId,
    });
  });
});
