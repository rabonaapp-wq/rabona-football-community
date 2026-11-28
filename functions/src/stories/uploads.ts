import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffprobe from '@ffprobe-installer/ffprobe';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { bucket, db } from './context.js';
import { MAX_TEXT_LENGTH, MAX_VIDEO_SECONDS, PHOTO_MAX_BYTES, STORY_LIFETIME_MS, VIDEO_MAX_BYTES } from './constants.js';
import { assertAccountActive, requireAuth } from './authorization.js';

const execFileAsync = promisify(execFile);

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
