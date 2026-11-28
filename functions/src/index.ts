import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onObjectFinalized } from 'firebase-functions/v2/storage';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffprobe from '@ffprobe-installer/ffprobe';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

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
      thumbnailPath = `stories/${uid}/${data.storyId}/poster.jpg`;
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }

  const now = Timestamp.now();
  const profileSnapshot = await db.collection('publicProfiles').doc(uid).get();
  const profile = profileSnapshot.exists ? profileSnapshot.data()! : {};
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
  const storyData = storySnapshot.data()!;
  if (storyData.publicationStatus !== 'ACTIVE' ||
      !storyData.expiresAt ||
      storyData.expiresAt.toMillis() <= Date.now()) {
    throw new HttpsError('failed-precondition', 'Story is expired or inactive.');
  }
  if (storyData.ownerId !== uid) {
    const followSnapshot = await db.doc(`following/${uid}/accounts/${storyData.ownerId}`).get();
    if (!followSnapshot.exists) throw new HttpsError('permission-denied', 'Story audience is followers only.');
  }

  await db.runTransaction(async (tx) => {
    const [story, like] = await Promise.all([tx.get(storyRef), tx.get(likeRef)]);
    if (!story.exists) throw new HttpsError('not-found', 'Story not found.');
    const latest = story.data()!;
    if (latest.publicationStatus !== 'ACTIVE' ||
        !latest.expiresAt ||
        latest.expiresAt.toMillis() <= Date.now()) {
      throw new HttpsError('failed-precondition', 'Story is not active.');
    }
    if (like.exists) {
      tx.delete(likeRef);
      tx.update(storyRef, { likesCount: FieldValue.increment(-1), updatedAt: FieldValue.serverTimestamp() });
    } else {
      tx.create(likeRef, { userId: uid, createdAt: FieldValue.serverTimestamp() });
      tx.update(storyRef, { likesCount: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() });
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
  const storyData = storySnapshot.data()!;
  if (storyData.publicationStatus !== 'ACTIVE' ||
      !storyData.expiresAt ||
      storyData.expiresAt.toMillis() <= Date.now()) {
    throw new HttpsError('failed-precondition', 'Story is expired or inactive.');
  }
  if (storyData.ownerId !== uid) {
    const followSnapshot = await db.doc(`following/${uid}/accounts/${storyData.ownerId}`).get();
    if (!followSnapshot.exists) throw new HttpsError('permission-denied', 'Story audience is followers only.');
  }

  await db.runTransaction(async (tx) => {
    const [story, view] = await Promise.all([tx.get(storyRef), tx.get(viewRef)]);
    if (!story.exists) throw new HttpsError('not-found', 'Story not found.');
    const data = story.data()!;
    if (data.ownerId === uid) return;
    if (data.publicationStatus !== 'ACTIVE' ||
        !data.expiresAt ||
        data.expiresAt.toMillis() <= Date.now()) return;
    if (view.exists) return;
    tx.create(viewRef, { viewerId: uid, viewedAt: FieldValue.serverTimestamp() });
    tx.update(storyRef, { viewsCount: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() });
  });
});

export const getStoryFeed = onCall(async (request) => {
  const uid = requireAuth(request);
  const followingSnapshot = await db.collection(`following/${uid}/accounts`).get();
  const ownerIds = [...new Set([uid, ...followingSnapshot.docs.map((doc) => doc.id)])];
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
  return active.slice(0, 50);
});

export const getStoryMediaUrl = onCall(async (request) => {
  const uid = requireAuth(request);
  const storyId = String(request.data?.storyId || '');
  if (!storyId) throw new HttpsError('invalid-argument', 'Story ID required.');

  const storyRef = db.collection('stories').doc(storyId);
  const storySnapshot = await storyRef.get();
  if (!storySnapshot.exists) throw new HttpsError('not-found', 'Story not found.');
  const story = storySnapshot.data()!;
  if (story.publicationStatus !== 'ACTIVE' ||
      !(story.expiresAt as Timestamp)?.toMillis ||
      story.expiresAt.toMillis() <= Date.now()) {
    throw new HttpsError('failed-precondition', 'Story is expired or inactive.');
  }

  if (story.ownerId !== uid) {
    const followSnapshot = await db.doc(`following/${uid}/accounts/${story.ownerId}`).get();
    if (!followSnapshot.exists) throw new HttpsError('permission-denied', 'Story audience is followers only.');
  }

  const [url] = await bucket.file(story.mediaPath).getSignedUrl({
    version: 'v4',
    action: 'read',
    expires: Date.now() + 15 * 60 * 1000,
  });
  let thumbnailUrl: string | null = null;
  if (story.thumbnailPath) {
    [thumbnailUrl] = await bucket.file(story.thumbnailPath).getSignedUrl({
      version: 'v4',
      action: 'read',
      expires: Date.now() + 15 * 60 * 1000,
    });
  }
  return { url, thumbnailUrl };
});

export const followAccount = onCall(async (request) => {
  const uid = requireAuth(request);
  const targetUid = String(request.data?.targetUid || '');
  if (!targetUid || targetUid === uid) throw new HttpsError('invalid-argument', 'Invalid target account.');
  const batch = db.batch();
  batch.set(db.doc(`following/${uid}/accounts/${targetUid}`), {
    targetUid,
    createdAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.doc(`followers/${targetUid}/accounts/${uid}`), {
    followerUid: uid,
    createdAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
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
        if (story.mediaPath) {
          await bucket.file(story.mediaPath).delete({ ignoreNotFound: true });
        }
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

    for (const storyDoc of expired.docs) {
      const story = storyDoc.data();
      try {
        await storyDoc.ref.update({
          publicationStatus: 'DELETING',
          processingStatus: 'DELETING',
          updatedAt: FieldValue.serverTimestamp(),
        });
        if (story.mediaPath) await bucket.file(story.mediaPath).delete({ ignoreNotFound: true });
        if (story.thumbnailPath) await bucket.file(story.thumbnailPath).delete({ ignoreNotFound: true });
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

export const processStoryUpload = onObjectFinalized(async (event) => {
  const objectPath = event.data.name || '';
  if (!objectPath.startsWith('stories/')) return;
});
