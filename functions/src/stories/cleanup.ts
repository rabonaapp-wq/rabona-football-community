import { onSchedule } from 'firebase-functions/v2/scheduler';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db, bucket } from './context.js';
import { shouldRetryCleanup } from './security.js';

export const cleanupExpiredStories = onSchedule(
  { schedule: 'every 15 minutes', timeZone: 'UTC' },
  async () => {
    const now = Timestamp.now();
    const staleCutoff = Timestamp.fromMillis(now.toMillis() - 60 * 60 * 1000);
    const stalePending = await db.collection('stories')
      .where('publicationStatus', '==', 'PENDING')
      .where('createdAt', '<=', staleCutoff)
      .limit(100)
      .get();

    for (const storyDoc of stalePending.docs) {
      const story = storyDoc.data();
      try {
        await deleteStoryAssets(storyDoc.id, story);
        await storyDoc.ref.delete();
      } catch (error) {
        await storyDoc.ref.update({
          processingStatus: 'CLEANUP_FAILED',
          lastError: error instanceof Error ? error.message : 'Unknown cleanup error',
          updatedAt: FieldValue.serverTimestamp(),
        }).catch(() => undefined);
      }
    }

    const expired = await db.collection('stories')
      .where('publicationStatus', '==', 'ACTIVE')
      .where('expiresAt', '<=', now)
      .limit(100)
      .get();
    const [deleting, failedCleanup] = await Promise.all([
      db.collection('stories').where('publicationStatus', 'in', ['EXPIRED', 'DELETING']).limit(100).get(),
      db.collection('stories').where('processingStatus', '==', 'CLEANUP_FAILED').limit(100).get(),
    ]);
    const cleanupDocs = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
    [...expired.docs, ...deleting.docs, ...failedCleanup.docs].forEach((storyDoc) => {
      if (storyDoc.data().publicationStatus !== 'PENDING' &&
          shouldRetryCleanup(storyDoc.data(), now.toMillis())) {
        cleanupDocs.set(storyDoc.id, storyDoc);
      }
    });

    for (const storyDoc of cleanupDocs.values()) {
      const story = storyDoc.data();
      if (story.publicationStatus === 'ACTIVE' &&
          (!story.expiresAt || story.expiresAt.toMillis() > now.toMillis())) continue;
      try {
        await storyDoc.ref.update({
          publicationStatus: 'EXPIRED',
          processingStatus: 'EXPIRED',
          updatedAt: FieldValue.serverTimestamp(),
        });
        await storyDoc.ref.update({
          publicationStatus: 'DELETING',
          processingStatus: 'DELETING',
          updatedAt: FieldValue.serverTimestamp(),
        });
        await deleteStoryAssets(storyDoc.id, story);
        for (const subcollection of ['views', 'likes']) {
          while (true) {
            const records = await storyDoc.ref.collection(subcollection).limit(500).get();
            if (records.empty) break;
            const batch = db.batch();
            records.docs.forEach((record) => batch.delete(record.ref));
            await batch.commit();
          }
        }
        await storyDoc.ref.update({
          publicationStatus: 'DELETED',
          processingStatus: 'DELETED',
          mediaPath: null,
          thumbnailPath: null,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } catch (error) {
        await storyDoc.ref.update({
          processingStatus: 'CLEANUP_FAILED',
          lastError: error instanceof Error ? error.message : 'Unknown cleanup error',
          updatedAt: FieldValue.serverTimestamp(),
        }).catch(() => undefined);
      }
    }
  },
);

async function deleteStoryAssets(
  storyId: string,
  story: FirebaseFirestore.DocumentData,
): Promise<void> {
  if (typeof story.ownerId === 'string') {
    const prefix = `stories/${story.ownerId}/${story.storyId || storyId}/`;
    const [files] = await bucket.getFiles({ prefix });
    await Promise.all(files.map((file) => file.delete({ ignoreNotFound: true })));
    return;
  }
  const paths = [story.mediaPath, story.thumbnailPath].filter(
    (assetPath): assetPath is string => typeof assetPath === 'string',
  );
  await Promise.all(paths.map((assetPath) => bucket.file(assetPath).delete({ ignoreNotFound: true })));
}
