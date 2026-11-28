import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from './context.js';
import { assertAccountActive, requireAuth } from './authorization.js';
import { isAccountActive } from './security.js';

export const followAccount = onCall(async (request) => {
  const uid = requireAuth(request);
  const targetUid = String(request.data?.targetUid || '');
  if (!targetUid || targetUid === uid) throw new HttpsError('invalid-argument', 'Invalid target account.');
  await Promise.all([assertAccountActive(uid), assertAccountActive(targetUid)]);
  const followRef = db.doc(`following/${uid}/accounts/${targetUid}`);
  const followerRef = db.doc(`followers/${targetUid}/accounts/${uid}`);
  const viewerBlocksTargetRef = db.doc(`blocks/${uid}/accounts/${targetUid}`);
  const targetBlocksViewerRef = db.doc(`blocks/${targetUid}/accounts/${uid}`);
  const viewerAccountRef = db.collection('users').doc(uid);
  const targetAccountRef = db.collection('users').doc(targetUid);
  await db.runTransaction(async (tx) => {
    const [viewerBlocksTarget, targetBlocksViewer, viewerAccount, targetAccount] = await Promise.all([
      tx.get(viewerBlocksTargetRef),
      tx.get(targetBlocksViewerRef),
      tx.get(viewerAccountRef),
      tx.get(targetAccountRef),
    ]);
    if (!isAccountActive(viewerAccount.data()) || !isAccountActive(targetAccount.data())) {
      throw new HttpsError('permission-denied', 'An active registered account is required.');
    }
    if (viewerBlocksTarget.exists || targetBlocksViewer.exists) {
      throw new HttpsError('permission-denied', 'Blocked accounts cannot follow each other.');
    }
    tx.set(followRef, { targetUid, createdAt: FieldValue.serverTimestamp() });
    tx.set(followerRef, { followerUid: uid, createdAt: FieldValue.serverTimestamp() });
  });
});

export const unfollowAccount = onCall(async (request) => {
  const uid = requireAuth(request);
  const targetUid = String(request.data?.targetUid || '');
  if (!targetUid) throw new HttpsError('invalid-argument', 'Target account required.');
  const batch = db.batch();
  batch.delete(db.doc(`following/${uid}/accounts/${targetUid}`));
  batch.delete(db.doc(`followers/${targetUid}/accounts/${uid}`));
  await batch.commit();
});

export const blockAccount = onCall(async (request) => {
  const uid = requireAuth(request);
  const targetUid = String(request.data?.targetUid || '');
  if (!targetUid || targetUid === uid) throw new HttpsError('invalid-argument', 'Invalid target account.');
  await assertAccountActive(uid);
  if (!(await db.collection('users').doc(targetUid).get()).exists) {
    throw new HttpsError('not-found', 'Target account not found.');
  }

  const batch = db.batch();
  batch.set(db.doc(`blocks/${uid}/accounts/${targetUid}`), {
    blockerUid: uid,
    blockedUid: targetUid,
    createdAt: FieldValue.serverTimestamp(),
  });
  batch.delete(db.doc(`following/${uid}/accounts/${targetUid}`));
  batch.delete(db.doc(`followers/${targetUid}/accounts/${uid}`));
  batch.delete(db.doc(`following/${targetUid}/accounts/${uid}`));
  batch.delete(db.doc(`followers/${uid}/accounts/${targetUid}`));
  await batch.commit();
});

export const unblockAccount = onCall(async (request) => {
  const uid = requireAuth(request);
  const targetUid = String(request.data?.targetUid || '');
  if (!targetUid || targetUid === uid) throw new HttpsError('invalid-argument', 'Invalid target account.');
  await assertAccountActive(uid);
  await db.doc(`blocks/${uid}/accounts/${targetUid}`).delete();
});
