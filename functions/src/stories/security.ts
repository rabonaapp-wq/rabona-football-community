export interface AccountState {
  status?: unknown;
  isRegistered?: unknown;
}

export interface StoryState {
  publicationStatus?: unknown;
  processingStatus?: unknown;
  expiresAt?: { toMillis?: () => number } | null;
}

export function isAccountActive(account: AccountState | undefined): boolean {
  if (!account || account.isRegistered === false) return false;
  if (account.status === undefined) return true;
  return typeof account.status === 'string' &&
    ['active', 'ok'].includes(account.status.toLowerCase());
}

export function isStoryActive(story: StoryState, now = Date.now()): boolean {
  return story.publicationStatus === 'ACTIVE' &&
    typeof story.expiresAt?.toMillis === 'function' &&
    story.expiresAt.toMillis() > now;
}

export function canAccessStory(
  viewerId: string,
  ownerId: string,
  isFollowing: boolean,
  isBlocked: boolean,
): boolean {
  return viewerId === ownerId || (isFollowing && !isBlocked);
}

export function shouldRetryCleanup(story: StoryState, now = Date.now()): boolean {
  if (story.processingStatus === 'CLEANUP_FAILED' ||
      story.publicationStatus === 'EXPIRED' ||
      story.publicationStatus === 'DELETING') return true;
  return story.publicationStatus === 'ACTIVE' &&
    typeof story.expiresAt?.toMillis === 'function' &&
    story.expiresAt.toMillis() <= now;
}
