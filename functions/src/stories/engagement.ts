import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from './context.js';
import { assertStoryAccess, readAuthorizedStoryInTransaction, requireAuth } from './authorization.js';

export const toggleStoryLike = onCall(async (request) => {
  const uid = requireAuth(request);
  const storyId = String(request.data?.storyId || '');
  if (!storyId) throw new HttpsError('invalid-argument', 'Story ID required.');

  const storyRef = db.collection('stories').doc(storyId);
  const likeRef = storyRef.collection('likes').doc(uid);
  const storySnapshot = await storyRef.get();
  if (!storySnapshot.exists) throw new HttpsError('not-found', 'Story not found.');
  await assertStoryAccess(uid, storySnapshot.data()!);
  await db.runTransaction(async (tx) => {
    const [latest, like] = await Promise.all([
      readAuthorizedStoryInTransaction(tx, uid, storyRef),
      tx.get(likeRef),
    ]);
    if (like.exists) {
      tx.delete(likeRef);
      tx.update(storyRef, {
        likesCount: FieldValue.increment(-1),
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      tx.create(likeRef, { userId: uid, createdAt: FieldValue.serverTimestamp() });
      tx.update(storyRef, {
        likesCount: FieldValue.increment(1),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  });
});
export const recordStoryView = onCall(async (request) => {
  const uid = requireAuth(request);
  const storyId = String(request.data?.storyId || '');
  if (!storyId) throw new HttpsError('invalid-argument', 'Story ID required.');

  const storyRef = db.collection('stories').doc(storyId);
  const viewRef = storyRef.collection('views').doc(uid);
  const storySnapshot = await storyRef.get();
  if (!storySnapshot.exists) throw new HttpsError('not-found', 'Story not found.');
  await assertStoryAccess(uid, storySnapshot.data()!);
  await db.runTransaction(async (tx) => {
    const [story, view] = await Promise.all([
      readAuthorizedStoryInTransaction(tx, uid, storyRef),
      tx.get(viewRef),
    ]);
    if (story.ownerId === uid) return;
    if (view.exists) return;
    tx.create(viewRef, { viewerId: uid, viewedAt: FieldValue.serverTimestamp() });
    tx.update(storyRef, { viewsCount: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() });
  });
});
