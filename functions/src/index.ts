import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { onObjectFinalized } from 'firebase-functions/v2/storage';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffprobe from '@ffprobe-installer/ffprobe';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { canAccessStory, isAccountActive, isStoryActive, shouldRetryCleanup } from './security.js';

initializeApp();

const db = getFirestore();
const bucket = getStorage().bucket();
const execFileAsync = promisify(execFile);

const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
const VIDEO_MAX_BYTES = 100 * 1024 * 1024;
const MAX_TEXT_LENGTH = 2000;
const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_VIDEO_SECONDS = 60;

function requireAuth(request: any) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Authentication required.');
  return request.auth.uid as string;
}

async function assertAccountActive(uid: string): Promise<FirebaseFirestore.DocumentData> {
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

async function accountIsActive(uid: string): Promise<boolean> {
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

async function isBlockedBetween(firstUid: string, secondUid: string): Promise<boolean> {
  const [firstBlockedSecond, secondBlockedFirst] = await Promise.all([
    db.doc(`blocks/${firstUid}/accounts/${secondUid}`).get(),
    db.doc(`blocks/${secondUid}/accounts/${firstUid}`).get(),
  ]);
  return firstBlockedSecond.exists || secondBlockedFirst.exists;
}

async function assertStoryAccess(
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

async function readAuthorizedStoryInTransaction(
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

function isValidUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export const createStoryUpload = onCall(async (request) => {
  const uid = requireAuth(request);
  await assertAccountActive(uid);
  const data = request.data as {
    contentType?: string;
    fileSize?: number;
    textContent?: string;
  };

  const contentType = data.contentType;
  const fileSize = data.fileSize;
  const storyId = db.collection('stories').doc().id;
  const now = FieldValue.serverTimestamp();

  if (contentType === 'text/plain') {
    if (typeof data.textContent !== 'string' ||
      data.textContent.trim().length === 0 ||
      data.textContent.length > MAX_TEXT_LENGTH) {
      throw new HttpsError('invalid-argument', 'Invalid Story text.');
    }
  } else if (contentType?.startsWith('image/')) {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
      throw new HttpsError('invalid-argument', 'Unsupported image format.');
    }
    if (!fileSize || fileSize > PHOTO_MAX_BYTES) {
      throw new HttpsError('invalid-argument', 'Image exceeds the 10 MB limit.');
    }
  } else if (contentType?.startsWith('video/')) {
    if (!['video/mp4', 'video/quicktime', 'video/webm'].includes(contentType)) {
      throw new HttpsError('invalid-argument', 'Unsupported video format.');
    }
    if (!fileSize || fileSize > VIDEO_MAX_BYTES) {
      throw new HttpsError('invalid-argument', 'Video exceeds the 100 MB limit.');
    }
  } else {
    throw new HttpsError('invalid-argument', 'Unsupported Story content type.');
  }

  const mediaPath = contentType === 'text/plain'
    ? null
    : `stories/${uid}/${storyId}/${contentType.startsWith('video/') ? 'original.mp4' : 'original-image'}`;

  await db.collection('stories').doc(storyId).set({
    storyId,
    ownerId: uid,
    contentType: contentType === 'text/plain'
      ? 'text'
      : contentType.startsWith('video/') ? 'video' : 'photo',
    textContent: data.textContent?.trim() || null,
    mediaPath,
    thumbnailPath: null,
    processingStatus: 'UPLOADING',
    publicationStatus: 'PENDING',
    createdAt: now,
    updatedAt: now,
    expiresAt: null,
    viewsCount: 0,
    likesCount: 0,
    repliesCount: 0,
    schemaVersion: 1,
  });

  return { storyId, mediaPath };
});

async function probeVideo(filePath: string): Promise<number> {
  const { stdout } = await execFileAsync(ffprobe.path, [
    '-v', 'error',
    '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name',
    '-of', 'json',
    filePath,
  ]);
  const probe = JSON.parse(stdout);
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const videoStream = streams.find((stream: any) =>
    stream.codec_type === 'video' &&
    ['h264', 'vp8', 'vp9', 'hevc'].includes(stream.codec_name),
  );
  if (!videoStream) throw new HttpsError('invalid-argument', 'File is not an accepted video.');
  const formatNames = String(probe.format?.format_name || '');
  if (!formatNames.split(',').some((name) => ['mp4', 'mov', 'matroska', 'webm'].includes(name))) {
    throw new HttpsError('invalid-argument', 'Unsupported video container.');
  }
  return Number.parseFloat(String(probe.format?.duration || ''));
}

export const publishStory = onCall(async (request) => {
  const uid = requireAuth(request);
  await assertAccountActive(uid);
  const data = request.data as {
    storyId?: string;
    musicTrackId?: string;
    musicStartAt?: number;
    mentions?: string[];
    links?: string[];
  };

  if (!data.storyId) throw new HttpsError('invalid-argument', 'Story ID required.');
  const storyRef = db.collection('stories').doc(data.storyId);
  const storySnapshot = await storyRef.get();
  if (!storySnapshot.exists) throw new HttpsError('not-found', 'Story not found.');

  const story = storySnapshot.data()!;
  if (story.ownerId !== uid) throw new HttpsError('permission-denied', 'Not the Story owner.');
  if (story.publicationStatus !== 'PENDING') {
    return { storyId: data.storyId, status: story.publicationStatus };
  }

  const mentions = Array.isArray(data.mentions)
    ? [...new Set(data.mentions)].filter((id) => typeof id === 'string').slice(0, 20)
    : [];
  const links = Array.isArray(data.links)
    ? [...new Set(data.links)].filter(isValidUrl).slice(0, 5)
    : [];
  const musicTrackId = typeof data.musicTrackId === 'string' ? data.musicTrackId.slice(0, 256) : null;
  const musicStartAt = typeof data.musicStartAt === 'number' && data.musicStartAt >= 0
    ? data.musicStartAt
    : null;

  let mediaPath = story.mediaPath as string | null;
  let thumbnailPath: string | null = null;

  if (story.contentType === 'photo' && mediaPath) {
    const [file] = await bucket.file(mediaPath).get();
    if (!file) throw new HttpsError('failed-precondition', 'Uploaded image not found.');
    const [source] = await file.download();
    if (source.byteLength > PHOTO_MAX_BYTES) {
      throw new HttpsError('invalid-argument', 'Image exceeds the 10 MB limit.');
    }

    const metadata = await sharp(source).metadata();
    if (!metadata.width || !metadata.height) {
      throw new HttpsError('invalid-argument', 'Malformed image.');
    }

    const display = await sharp(source)
      .rotate()
      .resize(1080, 1920, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer();
    const thumbnail = await sharp(source)
      .rotate()
      .resize(220, 390, { fit: 'cover' })
      .webp({ quality: 75 })
      .toBuffer();

    mediaPath = `stories/${uid}/${data.storyId}/display.webp`;
    thumbnailPath = `stories/${uid}/${data.storyId}/thumbnail.webp`;
    await bucket.file(mediaPath).save(display, { metadata: { contentType: 'image/webp' } });
    await bucket.file(thumbnailPath).save(thumbnail, { metadata: { contentType: 'image/webp' } });
    await bucket.file(story.mediaPath).delete({ ignoreNotFound: true });
  }

  if (story.contentType === 'video' && mediaPath) {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rabona-story-'));
    const tempFile = path.join(tempDir, 'source');
    try {
      await bucket.file(mediaPath).download({ destination: tempFile });
      const stat = await fs.stat(tempFile);
      if (stat.size > VIDEO_MAX_BYTES) {
        throw new HttpsError('invalid-argument', 'Video exceeds the 100 MB limit.');
      }
      const duration = await probeVideo(tempFile);
      if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_VIDEO_SECONDS) {
        throw new HttpsError('invalid-argument', 'Video must be between 0 and 60 seconds.');
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }

  const now = Timestamp.now();
  const profileSnapshot = await db.collection('publicProfiles').doc(uid).get();
  const profile = profileSnapshot.exists ? profileSnapshot.data()! : {};
  await assertAccountActive(uid);
  await storyRef.set({
    ownerName: profile.displayName || null,
    ownerPhoto: profile.photoURL || null,
    mediaPath,
    thumbnailPath,
    processingStatus: 'ACTIVE',
    publicationStatus: 'ACTIVE',
    musicTrackId,
    musicStartAt,
    mentions,
    links,
    createdAt: now,
    expiresAt: Timestamp.fromMillis(now.toMillis() + STORY_LIFETIME_MS),
    updatedAt: now,
  }, { merge: true });

  return { storyId: data.storyId, status: 'ACTIVE' };
});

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
      .limit(50)
      .get();
    active.push(...snap.docs.map((doc) => doc.data()).filter((story) => story.expiresAt?.toMillis() > now.toMillis()));
  }

  active.sort((a, b) => (b.createdAt?.toMillis() || 0) - (a.createdAt?.toMillis() || 0));
  return active.slice(0, 50).map((story) => ({
    storyId: story.storyId,
    ownerId: story.ownerId,
    ownerName: story.ownerName || null,
    ownerPhoto: story.ownerPhoto || null,
    contentType: story.contentType,
    textContent: story.textContent || null,
    createdAtMs: story.createdAt?.toMillis?.() || null,
    expiresAtMs: story.expiresAt?.toMillis?.() || null,
  }));
});

export const getStoryMediaUrl = onCall(async (request) => {
  const uid = requireAuth(request);
  const storyId = String(request.data?.storyId || '');
  if (!storyId) throw new HttpsError('invalid-argument', 'Story ID required.');

  const storySnapshot = await db.collection('stories').doc(storyId).get();
  if (!storySnapshot.exists) throw new HttpsError('not-found', 'Story not found.');
  const story = storySnapshot.data()!;
  await assertStoryAccess(uid, story);
  if (!story.mediaPath) throw new HttpsError('failed-precondition', 'Story has no media.');
  const projectId = getApp().options.projectId;
  if (!projectId) throw new HttpsError('internal', 'Firebase project is not configured.');
  const mediaUrl = `https://us-central1-${projectId}.cloudfunctions.net/streamStoryMedia?storyId=${encodeURIComponent(storyId)}`;
  return {
    url: mediaUrl,
    thumbnailUrl: story.thumbnailPath ? `${mediaUrl}&variant=thumbnail` : null,
  };
});

export const streamStoryMedia = onRequest({ cors: true }, async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.status(405).set('Allow', 'GET, HEAD').end();
    return;
  }

  const authorization = request.get('authorization') || '';
  const match = authorization.match(/^Bearer (.+)$/i);
  const storyId = String(request.query.storyId || '');
  if (!match || !storyId) {
    response.status(401).end();
    return;
  }

  try {
    const token = await getAuth().verifyIdToken(match[1], true);
    const storySnapshot = await db.collection('stories').doc(storyId).get();
    if (!storySnapshot.exists) {
      response.status(404).end();
      return;
    }

    const story = storySnapshot.data()!;
    await assertStoryAccess(token.uid, story);
    if (typeof story.mediaPath !== 'string') {
      response.status(404).end();
      return;
    }

    const variant = request.query.variant === 'thumbnail' ? 'thumbnail' : 'media';
    const objectPath = variant === 'thumbnail' ? story.thumbnailPath : story.mediaPath;
    if (typeof objectPath !== 'string') {
      response.status(404).end();
      return;
    }

    const file = bucket.file(objectPath);
    const [metadata] = await file.getMetadata();
    const size = Number(metadata.size);
    const range = request.get('range');
    let start = 0;
    let end = size - 1;
    let statusCode = 200;

    if (range) {
      const rangeMatch = range.match(/^bytes=(\d*)-(\d*)$/);
      if (!rangeMatch || (!rangeMatch[1] && !rangeMatch[2])) {
        response.status(416).set('Content-Range', `bytes */${size}`).end();
        return;
      }
      if (!rangeMatch[1]) {
        const suffixLength = Number(rangeMatch[2]);
        start = Math.max(0, size - suffixLength);
      } else {
        start = Number(rangeMatch[1]);
        if (rangeMatch[2]) end = Number(rangeMatch[2]);
      }
      if (start >= size || end < start || end >= size) {
        response.status(416).set('Content-Range', `bytes */${size}`).end();
        return;
      }
      statusCode = 206;
    }

    response
      .status(statusCode)
      .set('Accept-Ranges', 'bytes')
      .set('Content-Type', String(metadata.contentType || 'application/octet-stream'))
      .set('Content-Length', String(end - start + 1))
      .set('Cache-Control', 'private, no-store, max-age=0');
    if (statusCode === 206) response.set('Content-Range', `bytes ${start}-${end}/${size}`);
    if (request.method === 'HEAD') {
      response.end();
      return;
    }

    const stream = file.createReadStream({ start, end });
    stream.on('error', (error) => {
      console.error('Unable to stream Story media:', error);
      if (response.headersSent) response.destroy(error);
      else response.status(500).end();
    });
    stream.pipe(response);
  } catch (error) {
    if (error instanceof HttpsError && error.code === 'permission-denied') {
      response.status(403).end();
      return;
    }
    if (error instanceof HttpsError && error.code === 'failed-precondition') {
      response.status(410).end();
      return;
    }
    if (typeof error === 'object' && error !== null && 'code' in error &&
        typeof error.code === 'string' && error.code.startsWith('auth/')) {
      response.status(401).end();
      return;
    }
    console.error('Story media authorization failed:', error);
    if (!response.headersSent) response.status(500).end();
    else response.destroy(error as Error);
  }
});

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

export const processStoryUpload = onObjectFinalized(async (event) => {
  const objectPath = event.data.name || '';
  if (!objectPath.startsWith('stories/')) return;
});
