import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { getApp } from 'firebase-admin/app';
import { Timestamp } from 'firebase-admin/firestore';
import { db } from './context.js';
import { accountIsActive, assertAccountActive, isBlockedBetween, requireAuth } from './authorization.js';

export const getStoryFeed = onCall(async (request) => {
  const uid = requireAuth(request);
  await assertAccountActive(uid);
  const followingSnapshot = await db.collection(`following/${uid}/accounts`).get();
  const followedIds = [...new Set(followingSnapshot.docs.map((doc) => doc.id))];
  const eligibleFollowedIds = await Promise.all(followedIds.map(async (ownerId) => {
    const [active, blocked] = await Promise.all([
      accountIsActive(ownerId),
      isBlockedBetween(uid, ownerId),
    ]);
    return active && !blocked ? ownerId : null;
  }));
  const ownerIds = [uid, ...eligibleFollowedIds.filter((ownerId): ownerId is string => ownerId !== null)];
  const active: FirebaseFirestore.DocumentData[] = [];
  const now = Timestamp.now();

  for (let index = 0; index < ownerIds.length; index += 30) {
    const batch = ownerIds.slice(index, index + 30);
    const snap = await db.collection('stories')
      .where('ownerId', 'in', batch)
      .where('publicationStatus', '==', 'ACTIVE')
      .orderBy('createdAt', 'desc')
      .limit(20)
      .get();
    active.push(...snap.docs.map((doc) => doc.data()).filter((story) => story.expiresAt?.toMillis() > now.toMillis()));
  }

  active.sort((a, b) => (b.createdAt?.toMillis() || 0) - (a.createdAt?.toMillis() || 0));
  const projectId = getApp().options.projectId;
  if (!projectId) throw new HttpsError('internal', 'Firebase project is not configured.');

  return active.slice(0, 12).map((story) => {
    const mediaUrl = story.contentType === 'text'
      ? undefined
      : `https://us-central1-${projectId}.cloudfunctions.net/streamStoryMedia?storyId=${encodeURIComponent(story.storyId)}`;
    const thumbnailUrl = mediaUrl && story.thumbnailPath
      ? `${mediaUrl}&variant=thumbnail`
      : story.contentType === 'photo' ? mediaUrl : undefined;
    return {
      storyId: story.storyId,
      ownerId: story.ownerId,
      ownerName: story.ownerName || null,
      ownerPhoto: story.ownerPhoto || null,
      contentType: story.contentType,
      textContent: story.textContent || null,
      mediaUrl: mediaUrl || null,
      thumbnailUrl: thumbnailUrl || null,
      createdAtMs: story.createdAt?.toMillis?.() || null,
      expiresAtMs: story.expiresAt?.toMillis?.() || null,
    };
  });
});
