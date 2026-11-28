import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { getApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { db, bucket } from './context.js';
import { assertStoryAccess, requireAuth } from './authorization.js';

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
