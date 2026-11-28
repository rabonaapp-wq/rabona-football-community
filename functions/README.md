# Firebase Functions

Cloud Functions source is organized by Stories responsibility under `src/stories/`.

- `uploads.ts` validates and publishes Story content.
- `authorization.ts` contains shared account, follower, and block checks.
- `feed.ts` builds the authorized Story feed.
- `media.ts` issues authenticated media access and streams protected files.
- `engagement.ts` records Views and toggles Likes.
- `relationships.ts` manages follows and blocks used by Stories.
- `cleanup.ts` expires Stories and retries asset cleanup.
- `storageTrigger.ts` contains Storage event handlers.
- `context.ts`, `constants.ts`, and `security.ts` hold shared Firebase clients, limits, and pure policy helpers.
- `src/index.ts` is only the Cloud Functions export map; keep deployed function names exported there.

Run `npm run test` from this directory to compile the Functions and run policy tests.
