import { HttpsError } from 'firebase-functions/v2/https';
import { getAuth } from 'firebase-admin/auth';
import { db } from './context.js';
import { canAccessStory, isAccountActive, isStoryActive } from './security.js';

export function requireAuth(request: any) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Authentication required.');
  return request.auth.uid as string;
}

export async function assertAccountActive(uid: string): Promise<FirebaseFirestore.DocumentData> {
  const [accountSnapshot, authEnabled] = await Promise.all([
    db.collection('users').doc(uid).get(),
    authAccountIsEnabled(uid),
  ]);
  const account = accountSnapshot.data();
  if (!authEnabled || !isAccountActive(account)) {
    throw new HttpsError('permission-denied', 'An active registered account is required.');
  }
  return account!;
}

export async function accountIsActive(uid: string): Promise<boolean> {
  const accountSnapshot = await db.collection('users').doc(uid).get();
  return isAccountActive(accountSnapshot.data());
}

async function authAccountIsEnabled(uid: string): Promise<boolean> {
  try {
    const user = await getAuth().getUser(uid);
    return !user.disabled;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error &&
        error.code === 'auth/user-not-found') return false;
    throw error;
  }
}

export async function isBlockedBetween(firstUid: string, secondUid: string): Promise<boolean> {
  const [firstBlockedSecond, secondBlockedFirst] = await Promise.all([
    db.doc(`blocks/${firstUid}/accounts/${secondUid}`).get(),
    db.doc(`blocks/${secondUid}/accounts/${firstUid}`).get(),
  ]);
  return firstBlockedSecond.exists || secondBlockedFirst.exists;
}

export async function assertStoryAccess(
  viewerUid: string,
  story: FirebaseFirestore.DocumentData,
): Promise<void> {
  await assertAccountActive(viewerUid);
  if (!isStoryActive(story)) {
    throw new HttpsError('failed-precondition', 'Story is expired or inactive.');
  }
  if (viewerUid === story.ownerId) return;

  await assertAccountActive(story.ownerId);
  const [following, blocked] = await Promise.all([
    db.doc(`following/${viewerUid}/accounts/${story.ownerId}`).get(),
    isBlockedBetween(viewerUid, story.ownerId),
  ]);
  if (!canAccessStory(viewerUid, story.ownerId, following.exists, blocked)) {
    throw new HttpsError('permission-denied', 'Story audience is followers only.');
  }
}

export async function readAuthorizedStoryInTransaction(
  transaction: FirebaseFirestore.Transaction,
  viewerUid: string,
  storyRef: FirebaseFirestore.DocumentReference,
): Promise<FirebaseFirestore.DocumentData> {
  const storySnapshot = await transaction.get(storyRef);
  if (!storySnapshot.exists) throw new HttpsError('not-found', 'Story not found.');
  const story = storySnapshot.data()!;
  const accountRef = db.collection('users').doc(viewerUid);
  const accountSnapshot = await transaction.get(accountRef);
  if (!isAccountActive(accountSnapshot.data())) {
    throw new HttpsError('permission-denied', 'An active registered account is required.');
  }
  if (!isStoryActive(story)) {
    throw new HttpsError('failed-precondition', 'Story is expired or inactive.');
  }
  if (story.ownerId === viewerUid) return story;

  const ownerRef = db.collection('users').doc(story.ownerId);
  const followRef = db.doc(`following/${viewerUid}/accounts/${story.ownerId}`);
  const viewerBlocksOwnerRef = db.doc(`blocks/${viewerUid}/accounts/${story.ownerId}`);
  const ownerBlocksViewerRef = db.doc(`blocks/${story.ownerId}/accounts/${viewerUid}`);
  const [ownerSnapshot, followSnapshot, viewerBlocksOwner, ownerBlocksViewer] = await Promise.all([
    transaction.get(ownerRef),
    transaction.get(followRef),
    transaction.get(viewerBlocksOwnerRef),
    transaction.get(ownerBlocksViewerRef),
  ]);
  if (!isAccountActive(ownerSnapshot.data())) {
    throw new HttpsError('permission-denied', 'Story owner account is inactive.');
  }
  if (!canAccessStory(
    viewerUid,
    story.ownerId,
    followSnapshot.exists,
    viewerBlocksOwner.exists || ownerBlocksViewer.exists,
  )) {
    throw new HttpsError('permission-denied', 'Story audience is followers only.');
  }
  return story;
}
