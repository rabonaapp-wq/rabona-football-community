import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { createNotification } from '../notifications.js';
import { db } from '../stories/context.js';

export const notifyNewFollower = onDocumentCreated(
  'followers/{ownerUid}/accounts/{followerUid}',
  async (event) => {
    const { ownerUid, followerUid } = event.params;
    if (ownerUid === followerUid || !event.data) return;
    await createNotification({
      recipientUid: ownerUid,
      type: 'social_follow',
      actorUid: followerUid,
      entityType: 'profile',
      entityId: followerUid,
      title: 'متابع جديد',
      body: 'بدأ حساب جديد بمتابعتك.',
      eventId: event.id,
    });
  },
);

export const notifyPostLike = onDocumentCreated(
  'posts/{postId}/likes/{userUid}',
  async (event) => {
    const { postId, userUid } = event.params;
    const post = await db.doc(`posts/${postId}`).get();
    const authorUid = String(post.data()?.authorUid || '');
    if (!post.exists || !authorUid || authorUid === userUid) return;
    await createNotification({
      recipientUid: authorUid,
      type: 'social_like',
      actorUid: userUid,
      entityType: 'post',
      entityId: postId,
      title: 'تفاعل جديد',
      body: 'أعجب أحدهم بمنشورك.',
      eventId: event.id,
    });
  },
);

export const notifyPostComment = onDocumentCreated(
  'posts/{postId}/comments/{commentId}',
  async (event) => {
    const { postId, commentId } = event.params;
    const [post, comment] = await Promise.all([
      db.doc(`posts/${postId}`).get(),
      db.doc(`posts/${postId}/comments/${commentId}`).get(),
    ]);
    const authorUid = String(post.data()?.authorUid || '');
    const actorUid = String(comment.data()?.authorUid || '');
    if (!post.exists || !comment.exists || !authorUid || !actorUid || authorUid === actorUid) return;
    await createNotification({
      recipientUid: authorUid,
      type: 'social_comment',
      actorUid,
      entityType: 'post',
      entityId: postId,
      title: 'تعليق جديد',
      body: 'أضاف أحدهم تعليقًا على منشورك.',
      eventId: event.id,
    });
  },
);

export const notifyNewBooking = onDocumentCreated(
  'bookings/{bookingId}',
  async (event) => {
    if (!event.data) return;
    const booking = event.data.data();
    const academy = await db.doc(`academies/${String(booking.academyId || '')}`).get();
    const ownerUid = String(academy.data()?.ownerUid || '');
    const playerUid = String(booking.userUid || '');
    if (!academy.exists || !ownerUid || !playerUid || ownerUid === playerUid) return;
    await createNotification({
      recipientUid: ownerUid,
      type: 'booking_request',
      actorUid: playerUid,
      entityType: 'booking',
      entityId: event.params.bookingId,
      title: 'طلب اشتراك جديد',
      body: 'لديك طلب اشتراك جديد بانتظار المراجعة.',
      eventId: event.id,
    });
  },
);

export const notifyBookingStatusChange = onDocumentUpdated(
  'bookings/{bookingId}',
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after || before.status === after.status) return;
    if (after.status !== 'confirmed' && after.status !== 'cancelled') return;
    const playerUid = String(after.userUid || '');
    const academyId = String(after.academyId || '');
    const academy = academyId ? await db.doc(`academies/${academyId}`).get() : undefined;
    const ownerUid = String(academy?.data()?.ownerUid || '');
    if (!playerUid) return;
    await createNotification({
      recipientUid: playerUid,
      type: after.status === 'confirmed' ? 'booking_confirmed' : 'booking_cancelled',
      actorUid: ownerUid || null,
      entityType: 'booking',
      entityId: event.params.bookingId,
      title: after.status === 'confirmed' ? 'تم تأكيد الاشتراك' : 'تم إلغاء الاشتراك',
      body: after.status === 'confirmed'
        ? 'تم تأكيد طلب اشتراكك في الأكاديمية.'
        : 'تم إلغاء طلب اشتراكك.',
      eventId: event.id,
    });
  },
);

export const notifyTrainingAttendance = onDocumentCreated(
  'academies/{academyId}/members/{playerUid}/attendance/{recordId}',
  async (event) => {
    const { academyId, playerUid } = event.params;
    const status = String(event.data?.data().status || '');
    await createNotification({
      recipientUid: playerUid,
      type: 'training_attendance',
      actorUid: String(event.data?.data().createdBy || ''),
      entityType: 'membership',
      entityId: academyId,
      title: 'تحديث الحضور',
      body: status === 'present'
        ? 'تم تسجيل حضورك في التدريب.'
        : status === 'late'
          ? 'تم تسجيل تأخرك عن التدريب.'
          : 'تم تحديث حالة حضورك.',
      eventId: event.id,
    });
  },
);

export const notifyPlayerEvaluation = onDocumentCreated(
  'academies/{academyId}/members/{playerUid}/evaluations/{evaluationId}',
  async (event) => {
    const { academyId, playerUid } = event.params;
    await createNotification({
      recipientUid: playerUid,
      type: 'player_evaluation',
      actorUid: String(event.data?.data().createdBy || ''),
      entityType: 'membership',
      entityId: academyId,
      title: 'تقييم رياضي جديد',
      body: 'أضاف مدربك تقييمًا جديدًا إلى ملفك الرياضي.',
      eventId: event.id,
    });
  },
);

export const notifyMemberSubscription = onDocumentCreated(
  'academies/{academyId}/members/{playerUid}/subscriptions/{subscriptionId}',
  async (event) => {
    const { academyId, playerUid } = event.params;
    await createNotification({
      recipientUid: playerUid,
      type: 'member_subscription',
      actorUid: String(event.data?.data().createdBy || ''),
      entityType: 'membership',
      entityId: academyId,
      title: 'تحديث الاشتراك',
      body: 'تمت إضافة اشتراك جديد إلى عضويتك.',
      eventId: event.id,
    });
  },
);

export const notifyMemberSubscriptionStatus = onDocumentUpdated(
  'academies/{academyId}/members/{playerUid}/subscriptions/{subscriptionId}',
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after || before.status === after.status) return;
    const { academyId, playerUid } = event.params;
    await createNotification({
      recipientUid: playerUid,
      type: 'member_subscription',
      actorUid: String(after.updatedBy || ''),
      entityType: 'membership',
      entityId: academyId,
      title: 'تغيرت حالة الاشتراك',
      body: `حالة اشتراكك الآن: ${String(after.status || 'محدّث')}.`,
      eventId: event.id,
    });
  },
);
