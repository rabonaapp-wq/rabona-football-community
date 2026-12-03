# Rabona Architecture

## 1. System Overview

Rabona is a React + TypeScript single-page football community application. The client runs through Vite and uses Firebase for authentication, database persistence, and media storage.

The signup experience creates three application roles:

- Player
- Coach
- Academy

The platform administrator is not a signup role. Administrative access is
provisioned only through Firebase Admin SDK custom claims.

```mermaid
flowchart LR
    Browser[Web Browser] --> React[React SPA]
    React --> Router[Hash Navigation]
    React --> Auth[AuthContext]
    React --> Pages[Feature Pages]
    Auth --> FirebaseAuth[Firebase Authentication]
    Pages --> Firestore[Cloud Firestore]
    Pages --> Storage[Cloud Storage]
    React --> Local[Local Storage Cache]
```

## 2. Application Layers

### Presentation layer

- `src/App.tsx`: application shell, authentication gate, hash navigation, and page selection.
- `src/components/`: shared navigation, avatar, icon, stars, pitch artwork, and layout helpers.
- `src/pages/`: user-facing screens.
- `src/index.css`: shared design tokens and page-specific styles.

### State and integration layer

- `src/context/AuthContext.tsx`: Firebase auth state, profile loading, registration, profile media updates, and sign out.
- `src/lib/firebase.ts`: Firebase app, Auth, Firestore, Storage, and Google provider initialization.
- `src/lib/firestoreErrors.ts`: Firestore error handling.
- `src/utils/`: image compression and notification helpers.

### Data layer

Cloud Firestore stores structured application data. Firebase Storage stores uploaded media. Local Storage provides fast local caches for the current profile, academy list, and newly published feed items.

`firestore.indexes.json` contains the composite indexes for the audience-aware feed query. Public profile fields are projected into `publicProfiles/{uid}` so private email, address, and birth data are not used for public profile reads.

## 3. Navigation and Authentication

`App.tsx` uses `window.location.hash` as the lightweight router. Supported areas include:

- `login` and `signup`
- `home`
- `academies` and `academy`
- `new-post`
- `bookings`
- `profile`
- `notifications`
- `messages`
- `settings`
- `store`
- `admin`

Unauthenticated users are redirected to `login`, except while completing `signup`. Existing authenticated users with a completed profile are redirected from login to home.

## 4. Registration Model

Registration writes are performed by the authenticated client in one Firestore
batch. Firestore rules validate the caller, role, ownership, and protected
fields for every document.

### Player

`SignupPage` collects identity, date of birth, preferred foot, field position, and location. The result is written to:

- `users/{uid}` with `role: player`
- `players/{uid}` with player-specific details
- `publicProfiles/{uid}` with safe display fields

### Coach

`SignupPage` collects identity, coaching title, experience, specialties, license, location, venues, plans, and supported age range. The result is written to:

- `users/{uid}` with `role: coach`
- `coaches/{uid}` with coach-specific details
- `publicProfiles/{uid}` with safe display fields

### Academy pages

Academies are stored as page-like records in `academies/{academyId}`. An academy record may contain:

- page name and owner
- profile image and cover image
- bio and location
- categories and age range
- plans, price, capacity, and available spots
- ratings and former players

Academy list pages read public academy records and cache them in `rabona_academies`. Academy detail pages present the academy as a public community page with a cover, profile image, bio, actions, tabs, plans, schedule, reviews, and map.

Creating an academy from an existing player or coach account creates the
academy page at `academies/{uid}` with `ownerUid: uid` and does not change the
user's existing role. The owner is granted academy-management navigation by
the ownership check; this is separate from platform administration.

## 5. Firestore Data Domains

| Domain | Collection/document | Owner of writes |
| --- | --- | --- |
| Authentication | Firebase Auth user | Firebase Auth/Admin SDK |
| Identity | `users/{uid}` | Authenticated registration; limited self profile updates |
| Public projection | `publicProfiles/{uid}` | Authenticated registration and controlled profile updates |
| Role data | `players/{uid}`, `coaches/{uid}`, `academies/{uid}` | Authenticated registration; academy owner/admin rules for later edits |
| Player-card rating | `players/{uid}.attributes`, `players/{uid}.rating`, public projection | Player initialization trigger and academy/coach evaluation callable |
| Community | `posts/{postId}`, `stories/{uid}` | Existing owner and moderation rules |
| Academy membership | `academies/{academyId}/joinRequests/{playerUid}`, `members/{playerUid}` | Relationship Cloud Functions |
| Academy coaches | `academies/{academyId}/coachRelationships/{coachUid}` | Relationship Cloud Functions |
| Academy records | `academies/{academyId}/members/{playerUid}/{attendance,evaluations,subscriptions}` | Evaluations are written by the rating callable; attendance and subscriptions are not implemented |
| Academy access | `bookings/{id}`, `subscriptions/{paymentId}` | Existing Firestore rules and verified lifecycle transitions |
| Messaging | `conversations/{conversationId}`, `messages/{messageId}`, `reports/{id}` | Messaging Cloud Functions |
| Notifications | `notifications/{notificationId}` | Cloud Functions and Firestore triggers |
| Payments | `payments/{paymentId}`, `paymentTransactions/{eventHash}` | Existing Firestore rules; no payment backend is enabled |
| Administration | `admins/{uid}`, admin claims | Trusted Admin SDK only |

The role document ID is the Firebase Auth UID for user-owned roles. Academy
ownership is therefore explicit and cannot be transferred by a browser write.

Player-card attributes initialize to 60. An academy owner or active linked coach
can submit the six 1–99 skill attributes for an active member with a training or
match context. The callable validates that relationship, stores an evaluation
record, calculates OVR using position-specific weights, and updates the public
projection. Players can update their card photo but cannot write their attributes
or OVR directly. General app activity does not raise football attributes. The
FIFA design is reserved for a coach-confirmed Man of the Match award; otherwise
the card is Silver below 75 OVR and Gold from 75. The verified owner account has
a server-applied 99 OVR owner-card override and the blue design, without being
marked as Man of the Match or participating in academy evaluations.

## 6. Main Feature Modules

| Module | Responsibility | Main data |
| --- | --- | --- |
| HomeFeed | Feed, stories, likes, comments, post media | `posts`, `stories` |
| NewPostPage | Compose text, upload up to four images, optional match score, publish | `posts`, Storage |
| AcademiesPage | Search, filtering, location ranking, academy cards | `academies` |
| AcademyDetailPage | Public academy page, plans, reviews, map, subscription entry | `academies`, `bookings` |
| MessagesPage | Conversation requests, messages, block/report actions | `conversations`, `reports` |
| BookingsPage | User academy subscriptions and booking records | `bookings`, `academies` |
| ProfilePage | User profile, role data, media, activity | `publicProfiles`, `users`, `players`, `coaches`, `posts` |
| StorePage | Store products, cart, orders | `orders` |
| AdminDashboard | Administrative management and moderation | multiple collections |

## 7. Media Flow

1. The user selects an image in a page component.
2. The image is compressed or converted to a browser data URL.
3. The client uploads media to Firebase Storage when the feature requires durable media.
4. The resulting download URL is written to Firestore or cached locally.
5. The UI renders the URL in feed, profile, academy, or detail views.

Post images use the path pattern:

`posts/{authorUid}/{postId}/{imageId}.webp`

## 8. Security Boundaries

Firestore rules provide the server-side authorization boundary:

- public reads for public feed, academy, and review data where configured
- owner-only writes for profiles, posts, bookings, and owned academy pages
- admin-only operations for protected management actions
- validation of required fields, roles, IDs, strings, counts, and allowed keys
- admin access through a Firebase `admin` custom claim or an `admins/{uid}` document
- audience-aware post reads and atomic like-counter checks

Client-side validation improves UX but is not the security boundary.

## 9. Current Production Gaps

- Firebase Storage is configured in the client and rules are present, but Storage is not enabled in the `rabona-eg` Firebase project.
- Some existing profile and story flows still use compressed data URLs; migrating them to Storage requires a controlled data migration.
- Admin custom claims or `admins/{uid}` records must be provisioned through trusted Admin SDK or Console operations.
- Store products and online payment are not production-enabled; orders remain a pending/manual-payment concern until a trusted catalog and payment flow exist.
- Trusted write flows for academy attendance and member subscriptions are not implemented. The player-card evaluation callable writes evaluation records, but training/match attendance is not yet independently verified or used to calculate skill attributes.

## 11. Academy Relationships and Communication

Social following does not grant academy access. A player submits a callable-backed
join request at `academies/{academyId}/joinRequests/{playerUid}`. Only the
academy owner can accept or reject it. Acceptance atomically creates
`academies/{academyId}/members/{playerUid}` with `status: active`; request
events are retained in a server-only subcollection.

Coach relationships are separate per academy at
`academies/{academyId}/coachRelationships/{coachUid}`. Either the academy owner
or coach can initiate a pending request, and only the other party can activate
or reject it. This supports coaches joining multiple academies without sharing
permissions between them.

Player-started conversations use a deterministic SHA-256 ID derived from the
player UID, recipient kind, and recipient ID. The first text message is stored
with a `pending` conversation; only the recipient can accept or decline it.
Additional messages require `accepted`. Academy inbox access is limited to its
owner and active coaches; direct coach conversations are limited to that coach
and the initiating player. Callables enforce active accounts, block checks, and
server-side request/message/report limits. Clients cannot write conversations,
messages, reports, relationship documents, or rate-limit records directly.

Notifications are server-created in `notifications/{notificationId}` and
scoped by `recipientUid`. The app currently handles academy relationship,
messaging, social follow/like/comment, booking, attendance, evaluation, and
member-subscription notification events. Notification read state is the only
client-writable notification field.

The current first implementation does not yet provide coach write workflows
for attendance, evaluations, or member subscriptions; their access paths and
notification triggers are prepared, while all client writes remain denied
until those operations are added as validated callables. Existing local order
notifications remain local and are not migrated by this change.

## 10. Runtime and Deployment

- Development server: `npm run dev`
- Backend API: `npm run api` (local port `8787`)
- TypeScript validation: `npm run lint`
- Production build: `npm run build`
- Firebase configuration: `firebase.json`, `firestore.rules`, and `storage.rules`
- Hosting entry point: Vite build output
