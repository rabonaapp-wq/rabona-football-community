import { FieldValue } from 'firebase-admin/firestore';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { db } from '../stories/context.js';
import { assertAccountActive, requireAuth } from '../stories/authorization.js';
import { isAccountActive } from '../stories/security.js';
import {
  calculateOverallRating,
  initialPlayerAttributes,
  parsePlayerAttributes,
  resolveManOfTheMatch,
} from './ratingDomain.js';

const OWNER_CARD_EMAIL = 'aamr222382@gmail.com';
const OWNER_CARD_ATTRIBUTES = {
  pac: 99,
  dri: 99,
  sho: 99,
  def: 99,
  pas: 99,
  phy: 99,
};

function requiredId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new HttpsError('invalid-argument', `${name} is invalid.`);
  }
  return value;
}

export const initializePlayerCard = onDocumentCreated('players/{playerUid}', async (event) => {
  const playerUid = event.params.playerUid;
  const playerRef = db.doc(`players/${playerUid}`);
  const publicProfileRef = db.doc(`publicProfiles/${playerUid}`);
  const attributes = initialPlayerAttributes();

  await db.runTransaction(async (transaction) => {
    const playerSnapshot = await transaction.get(playerRef);
    if (!playerSnapshot.exists || playerSnapshot.data()?.ownerCardOverride === true) return;
    const rating = calculateOverallRating(String(playerSnapshot.data()?.position || ''), attributes);
    transaction.set(playerRef, {
      attributes,
      rating,
      manOfTheMatch: false,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    transaction.set(publicProfileRef, {
      uid: playerUid,
      role: 'player',
      position: String(playerSnapshot.data()?.position || ''),
      foot: String(playerSnapshot.data()?.foot || ''),
      attributes,
      rating,
      manOfTheMatch: false,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });
});

export const ensureOwnerPlayerCard = onCall(async (request) => {
  const playerUid = requireAuth(request);
  const email = String(request.auth?.token.email || '').trim().toLowerCase();
  if (email !== OWNER_CARD_EMAIL || request.auth?.token.email_verified !== true) {
    throw new HttpsError('permission-denied', 'This account is not eligible for the owner player card.');
  }

  const playerRef = db.doc(`players/${playerUid}`);
  const publicProfileRef = db.doc(`publicProfiles/${playerUid}`);
  const result = await db.runTransaction(async (transaction) => {
    const [playerSnapshot, publicProfileSnapshot] = await Promise.all([
      transaction.get(playerRef),
      transaction.get(publicProfileRef),
    ]);
    if (!playerSnapshot.exists) {
      throw new HttpsError('failed-precondition', 'A player profile is required for the owner card.');
    }

    const playerData = playerSnapshot.data()!;
    const publicProfileData = publicProfileSnapshot.data();
    const isPlayerCardCurrent =
      playerData.ownerCardOverride === true &&
      playerData.rating === 99 &&
      Object.entries(OWNER_CARD_ATTRIBUTES).every(([key, value]) =>
        playerData.attributes?.[key] === value
      );
    const isPublicCardCurrent =
      publicProfileData?.ownerCardOverride === true &&
      publicProfileData.rating === 99 &&
      Object.entries(OWNER_CARD_ATTRIBUTES).every(([key, value]) =>
        publicProfileData.attributes?.[key] === value
      );
    if (isPlayerCardCurrent && isPublicCardCurrent) {
      return { attributes: OWNER_CARD_ATTRIBUTES, rating: 99, ownerCardOverride: true };
    }

    const position = String(playerData.position || '');
    transaction.set(playerRef, {
      attributes: OWNER_CARD_ATTRIBUTES,
      rating: 99,
      ownerCardOverride: true,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    transaction.set(publicProfileRef, {
      uid: playerUid,
      position,
      foot: String(playerData.foot || ''),
      attributes: OWNER_CARD_ATTRIBUTES,
      rating: 99,
      ownerCardOverride: true,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { attributes: OWNER_CARD_ATTRIBUTES, rating: 99, ownerCardOverride: true };
  });

  return result;
});

export const submitPlayerCardEvaluation = onCall(async (request) => {
  const actorUid = requireAuth(request);
  const actorAccount = await assertAccountActive(actorUid);
  const academyId = requiredId(request.data?.academyId, 'academyId');
  const playerUid = requiredId(request.data?.playerUid, 'playerUid');
  const source = request.data?.source;
  if (source !== 'training' && source !== 'match') {
    throw new HttpsError('invalid-argument', 'source must be training or match.');
  }
  if (typeof request.data?.manOfTheMatch !== 'boolean') {
    throw new HttpsError('invalid-argument', 'manOfTheMatch must be a boolean.');
  }
  if (source === 'training' && request.data.manOfTheMatch) {
    throw new HttpsError('invalid-argument', 'Man of the Match can only be awarded for a match.');
  }
  const attributes = parsePlayerAttributes(request.data?.attributes);
  if (!attributes) {
    throw new HttpsError('invalid-argument', 'All six player attributes must be integers from 1 to 99.');
  }
  if (!['player', 'coach', 'academy'].includes(String(actorAccount.role))) {
    throw new HttpsError('permission-denied', 'Only academy owners and registered coaches can evaluate players.');
  }

  const academyRef = db.doc(`academies/${academyId}`);
  const memberRef = academyRef.collection('members').doc(playerUid);
  const relationshipRef = academyRef.collection('coachRelationships').doc(actorUid);
  const actorRef = db.doc(`users/${actorUid}`);
  const coachProfileRef = db.doc(`coaches/${actorUid}`);
  const playerAccountRef = db.doc(`users/${playerUid}`);
  const playerRef = db.doc(`players/${playerUid}`);
  const publicProfileRef = db.doc(`publicProfiles/${playerUid}`);
  const evaluationRef = memberRef.collection('evaluations').doc();

  const result = await db.runTransaction(async (transaction) => {
    const [
      academySnapshot,
      memberSnapshot,
      relationshipSnapshot,
      actorSnapshot,
      coachProfileSnapshot,
      playerAccountSnapshot,
      playerSnapshot,
    ] = await Promise.all([
      transaction.get(academyRef),
      transaction.get(memberRef),
      transaction.get(relationshipRef),
      transaction.get(actorRef),
      transaction.get(coachProfileRef),
      transaction.get(playerAccountRef),
      transaction.get(playerRef),
    ]);

    if (!academySnapshot.exists || !playerSnapshot.exists) {
      throw new HttpsError('not-found', 'Academy or player profile not found.');
    }
    if (!isAccountActive(actorSnapshot.data()) || !isAccountActive(playerAccountSnapshot.data()) ||
        playerAccountSnapshot.data()?.role !== 'player') {
      throw new HttpsError('failed-precondition', 'An active player account is required.');
    }
    if (actorSnapshot.data()?.role !== actorAccount.role) {
      throw new HttpsError('failed-precondition', 'The evaluator account changed. Please try again.');
    }
    if (memberSnapshot.data()?.status !== 'active') {
      throw new HttpsError('permission-denied', 'Only active academy members can be evaluated.');
    }
    if (playerSnapshot.data()?.ownerCardOverride === true) {
      throw new HttpsError('failed-precondition', 'The owner player card is not part of player evaluations.');
    }

    const academy = academySnapshot.data()!;
    if (academy.ownerUid === actorUid) {
      if (!['player', 'coach', 'academy'].includes(String(actorSnapshot.data()?.role))) {
        throw new HttpsError('permission-denied', 'The academy owner account is not eligible to evaluate players.');
      }
    } else if (
      actorAccount.role !== 'coach' ||
      actorSnapshot.data()?.role !== 'coach' ||
      !coachProfileSnapshot.exists ||
      relationshipSnapshot.data()?.status !== 'active' ||
      relationshipSnapshot.data()?.coachUid !== actorUid
    ) {
      throw new HttpsError('permission-denied', 'An active coach relationship with this academy is required.');
    }

    const position = String(playerSnapshot.data()?.position || '');
    const rating = calculateOverallRating(position, attributes);
    const manOfTheMatch = resolveManOfTheMatch(
      source,
      playerSnapshot.data()?.manOfTheMatch === true,
      request.data.manOfTheMatch,
    );
    transaction.create(evaluationRef, {
      academyId,
      playerUid,
      createdBy: actorUid,
      source,
      position,
      attributes,
      rating,
      manOfTheMatchAward: source === 'match' && request.data.manOfTheMatch,
      createdAt: FieldValue.serverTimestamp(),
    });
    transaction.set(playerRef, {
      attributes,
      rating,
      manOfTheMatch,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    transaction.set(publicProfileRef, {
      uid: playerUid,
      role: 'player',
      position,
      foot: String(playerSnapshot.data()?.foot || ''),
      attributes,
      rating,
      manOfTheMatch,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    return { attributes, rating, manOfTheMatch };
  });

  return result;
});
