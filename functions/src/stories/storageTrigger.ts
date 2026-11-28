import { onObjectFinalized } from 'firebase-functions/v2/storage';

export const processStoryUpload = onObjectFinalized(async (event) => {
  const objectPath = event.data.name || '';
  if (!objectPath.startsWith('stories/')) return;
});
