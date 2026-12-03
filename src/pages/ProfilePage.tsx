import React, { useEffect, useState } from 'react';
import { collection, doc, getDoc, limit, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '../lib/firebaseDb';
import { startConversation } from '../lib/conversations';
import { Icon } from '../components/Icons';
import { Avatar } from '../components/Avatar';
import { PlayerCardEvaluationForm } from '../components/PlayerCardEvaluationForm';
import { PageId } from '../components/Navigation';
import { ensureOwnerPlayerCard, PlayerAttributes } from '../lib/playerRatings';
import fifaCardArtwork from '../../images/fifacard.png';
import silverCardArtwork from '../../images/silver.png';
import goldCardArtwork from '../../images/gold.png';
import { useAuth } from '../context/AuthContext';
import { compressImage } from '../utils/imageCompressor';

interface ProfilePageProps {
  onNavigate: (page: PageId, params?: Record<string, any>) => void;
  viewUid?: string;
}

type ProfileRole = 'player' | 'coach' | 'academy' | 'admin';
type DataRecord = Record<string, unknown>;

interface ProfilePost {
  id: string;
  authorUid: string;
  authorName: string;
  authorPhoto: string;
  time: string;
  text: string;
  media: string[];
  mediaType: string;
  likes: number;
  comments: number;
  timestamp: number;
}

const recordOf = (value: unknown): DataRecord =>
  typeof value === 'object' && value !== null ? value as DataRecord : {};

const stringOf = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

const numberOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const stringsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];

const isVideoUrl = (url: string) => /\.(mp4|webm|mov|m4v)(?:$|[?#])/i.test(url);
const OWNER_CARD_EMAIL = 'aamr222382@gmail.com';

function dateFrom(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const toDate = recordOf(value).toDate;
  if (typeof toDate === 'function') {
    const date = (toDate as () => Date)();
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null;
  }
  return null;
}

function relativeTime(date: Date | null): string {
  if (!date) return 'الآن';
  const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60000));
  if (minutes < 1) return 'الآن';
  if (minutes < 60) return `منذ ${minutes} دقيقة`;
  if (minutes < 1440) return `منذ ${Math.floor(minutes / 60)} ساعة`;
  return `منذ ${Math.floor(minutes / 1440)} يوم`;
}

function toProfilePost(id: string, value: unknown): ProfilePost {
  const data = recordOf(value);
  const createdAt = dateFrom(data.createdAt);
  const rawMedia = stringOf(data.media);
  const media = [...new Set([rawMedia, ...stringsOf(data.mediaUrls)].filter(Boolean))];
  return {
    id,
    authorUid: stringOf(data.authorUid),
    authorName: stringOf(data.authorName || data.n) || 'مستخدم رابونا',
    authorPhoto: stringOf(data.authorPhoto),
    time: stringOf(data.time) || relativeTime(createdAt),
    text: stringOf(data.text || data.txt),
    media,
    mediaType: stringOf(data.mediaType || data.type).toLowerCase(),
    likes: numberOf(data.likesCount ?? data.likes) || 0,
    comments: numberOf(data.commentsCount ?? data.com) || 0,
    timestamp: createdAt?.getTime() || 0,
  };
}

function cachedPosts(uid?: string): ProfilePost[] {
  if (!uid) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem('rabona_posts') || '[]');
    if (!Array.isArray(value)) return [];
    return value
      .filter((post) => stringOf(recordOf(post).authorUid) === uid)
      .map((post, index) => {
        const data = recordOf(post);
        return toProfilePost(stringOf(data.id) || `cached-${index}`, post);
      });
  } catch (error) {
    console.error('Unable to read cached profile posts:', error);
    return [];
  }
}

function getLocation(data: DataRecord): string {
  const address = recordOf(data.address);
  const city = stringOf(data.city || address.city);
  const governorate = stringOf(data.governorate || address.governorate);
  return [city, governorate].filter(Boolean).join('، ');
}

function calculateAge(dob: string): number | undefined {
  if (!dob) return undefined;
  const date = new Date(dob);
  if (Number.isNaN(date.getTime())) return undefined;
  const today = new Date();
  let age = today.getFullYear() - date.getFullYear();
  if (
    today.getMonth() < date.getMonth() ||
    (today.getMonth() === date.getMonth() && today.getDate() < date.getDate())
  ) age -= 1;
  return age >= 0 ? age : undefined;
}

async function compressPlayerCardPhoto(file: File): Promise<string> {
  const firstPass = await compressImage(file, 400, 600, 0.74);
  if (firstPass.length <= 350_000) return firstPass;

  const smaller = await compressImage(file, 300, 450, 0.58);
  if (smaller.length > 350_000) {
    throw new Error('The processed card image exceeds the Firestore document size limit.');
  }
  return smaller;
}

function playerPositionCode(position: string): string {
  const normalized = position.trim().toLocaleLowerCase();
  const positionCodes: Record<string, string> = {
    'مهاجم': 'ST',
    'جناح': 'W',
    'لاعب وسط': 'CM',
    'وسط': 'CM',
    'وسط مهاجم': 'CAM',
    'صانع ألعاب': 'CAM',
    'ظهير': 'FB',
    'مدافع': 'CB',
    'حارس': 'GK',
    'حارس مرمى': 'GK',
  };
  const legacyCode = positionCodes[normalized];
  if (legacyCode) return legacyCode;

  const validCodes = new Set(['GK', 'CB', 'LB', 'RB', 'FB', 'CDM', 'CM', 'CAM', 'LM', 'RM', 'LW', 'RW', 'W', 'ST', 'CF']);
  const code = normalized.toUpperCase();
  return validCodes.has(code) ? code : position;
}

function Metric({ label, value, suffix }: { label: string; value: string | number; suffix?: string }) {
  return (
    <div className="profile-metric">
      <strong>{value}{suffix ? <small>{suffix}</small> : null}</strong>
      <span>{label}</span>
    </div>
  );
}

function Fact({ icon, label, value }: { icon: string; label: string; value: string }) {
  if (!value) return null;
  return (
    <div className="profile-fact">
      <span className="profile-fact-icon"><Icon name={icon} /></span>
      <span><small>{label}</small><strong>{value}</strong></span>
    </div>
  );
}

function RabonaPlayerCard({
  name,
  photo,
  position,
  foot,
  rating,
  manOfTheMatch,
  ownerCardOverride,
  stats,
}: {
  name: string;
  photo: string;
  position: string;
  foot: string;
  rating?: number;
  manOfTheMatch: boolean;
  ownerCardOverride: boolean;
  stats: { key: string; label: string; value?: number }[];
}) {
  const preferredFoot = foot === 'يمنى' || foot.toLowerCase() === 'right'
    ? 'يمنى'
    : foot === 'يسرى' || foot.toLowerCase() === 'left'
      ? 'يسرى'
      : '';
  const preferredFootCode = preferredFoot === 'يمنى' ? 'R' : preferredFoot === 'يسرى' ? 'L' : '—';
  const cardTier = manOfTheMatch || ownerCardOverride ? 'base' : (rating ?? 60) >= 75 ? 'gold' : 'silver';
  const cardArtwork = cardTier === 'gold'
    ? goldCardArtwork
    : cardTier === 'silver'
      ? silverCardArtwork
      : fifaCardArtwork;

  return (
    <article className={`rb-elite rb-elite--${cardTier}`} aria-label={`بطاقة اللاعب ${name} — ${rating ?? '—'} ${position || '—'} — القدم المفضلة ${preferredFoot || 'غير محددة'}`}>
      <div className="rb-elite__card">
        <img className="rb-elite__art" src={cardArtwork} alt="" aria-hidden="true" />
        {photo ? (
          <img className="rb-elite__photo" src={photo} alt={name} />
        ) : (
          <div className="rb-elite__photo-placeholder"><Icon name="user" /></div>
        )}
        <div className="rb-elite__side">
          <div className="rb-elite__ovr">{rating ?? '—'}</div>
          <div className="rb-elite__pos">{position || '—'}</div>
          <div className="rb-elite__divider" />
          <div className="rb-elite__mark" aria-label={`القدم ${preferredFoot || 'غير محددة'}`}>{preferredFootCode}</div>
        </div>
        <div className="rb-elite__name"><strong>{name}</strong></div>
        <ul className="rb-elite__stats" dir="ltr">
          {stats.map((stat) => (
            <li key={stat.key}>
              <b>{stat.value ?? '—'}</b>
              <span>{stat.label}</span>
            </li>
          ))}
        </ul>
        <div className="rb-elite__foot">RABONA</div>
      </div>
    </article>
  );
}

export function ProfilePage({ onNavigate, viewUid }: ProfilePageProps) {
  const {
    currentUser: authUser,
    userProfile,
    updateUserMedia,
    signOut,
    isAdmin,
    isAcademyOwner,
    activeAccount,
    switchAccount,
    updatePlayerCardPhoto,
  } = useAuth();
  const [activeTab, setActiveTab] = useState<'posts' | 'photos' | 'subs'>('posts');
  const [otherUser, setOtherUser] = useState<DataRecord | null>(null);
  const [isLoadingOther, setIsLoadingOther] = useState(false);
  const [isSavingCardPhoto, setIsSavingCardPhoto] = useState(false);
  const [cardPhotoStatus, setCardPhotoStatus] = useState('');
  const [messageDraft, setMessageDraft] = useState('');
  const [messageError, setMessageError] = useState('');
  const [isStartingConversation, setIsStartingConversation] = useState(false);
  const [lightboxPhoto, setLightboxPhoto] = useState<string | null>(null);
  const [publicCardData, setPublicCardData] = useState<DataRecord>({});
  const isOwnProfile = !viewUid || viewUid === authUser?.uid;
  const targetUid = isOwnProfile ? authUser?.uid : viewUid;
  const isOwnerCardAccount = Boolean(
    isOwnProfile &&
    authUser?.emailVerified &&
    authUser.email?.trim().toLowerCase() === OWNER_CARD_EMAIL
  );

  useEffect(() => {
    if (!targetUid) {
      setPublicCardData({});
      return;
    }

    return onSnapshot(
      doc(db, 'publicProfiles', targetUid),
      (snapshot) => setPublicCardData(snapshot.exists() ? snapshot.data() : {}),
      (error) => console.error('Unable to load public player card attributes:', error),
    );
  }, [targetUid]);

  useEffect(() => {
    if (!isOwnerCardAccount) return;
    let active = true;
    void ensureOwnerPlayerCard()
      .then((result) => {
        if (active) setPublicCardData((previous) => ({ ...previous, ...result }));
      })
      .catch((error) => console.error('Unable to apply the owner player card:', error));
    return () => { active = false; };
  }, [isOwnerCardAccount]);

  const handleStartCoachConversation = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!targetUid || !messageDraft.trim() || isStartingConversation) return;
    setIsStartingConversation(true);
    setMessageError('');
    try {
      const result = await startConversation('coach', targetUid, messageDraft.trim());
      onNavigate('messages', { conversationId: result.conversationId });
    } catch (error) {
      console.error('Unable to start coach conversation:', error);
      setMessageError('تعذر إرسال طلب المحادثة. تأكد من تسجيل الدخول وحاول مرة أخرى.');
    } finally {
      setIsStartingConversation(false);
    }
  };

  const [userPosts, setUserPosts] = useState<ProfilePost[]>(() => cachedPosts(targetUid));

  useEffect(() => {
    if (isOwnProfile || !viewUid) {
      setOtherUser(null);
      setIsLoadingOther(false);
      return;
    }

    let active = true;
    setOtherUser(null);
    setIsLoadingOther(true);

    const loadProfile = async () => {
      try {
        const snapshot = await getDoc(doc(db, 'publicProfiles', viewUid));
        if (!snapshot.exists()) {
          if (active) setOtherUser(null);
          return;
        }

        const profile: DataRecord = { ...snapshot.data() };
        if (profile.role === 'academy') {
          const academySnapshot = await getDoc(doc(db, 'academies', viewUid));
          if (academySnapshot.exists()) {
            profile.academyData = academySnapshot.data();
          }
        }
        if (active) setOtherUser(profile);
      } catch (error) {
        console.error('Error fetching public user profile:', error);
        if (active) setOtherUser(null);
      } finally {
        if (active) setIsLoadingOther(false);
      }
    };

    void loadProfile();
    return () => { active = false; };
  }, [viewUid, isOwnProfile]);

  useEffect(() => {
    setUserPosts(cachedPosts(targetUid));
    if (!targetUid) return;

    const postsQuery = query(
      collection(db, 'posts'),
      where('authorUid', '==', targetUid),
      limit(50)
    );
    const unsubscribe = onSnapshot(
      postsQuery,
      (snapshot) => {
        const posts = snapshot.docs
          .map((post) => toProfilePost(post.id, post.data()))
          .sort((a, b) => b.timestamp - a.timestamp);
        if (posts.length > 0) setUserPosts(posts);
      },
      (error) => console.error('Error loading profile posts:', error)
    );
    return () => unsubscribe();
  }, [targetUid]);

  useEffect(() => {
    setActiveTab('posts');
  }, [targetUid, isOwnProfile]);

  useEffect(() => {
    const refreshCachedPosts = () => setUserPosts(cachedPosts(targetUid));
    window.addEventListener('rabona_posts_changed', refreshCachedPosts);
    return () => window.removeEventListener('rabona_posts_changed', refreshCachedPosts);
  }, [targetUid]);

  useEffect(() => {
    if (!lightboxPhoto) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setLightboxPhoto(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [lightboxPhoto]);

  const academyAccount = userProfile?.academyData;
  const roleValue = isOwnProfile
    ? (isAdmin ? 'admin' : activeAccount === 'academy' ? 'academy' : userProfile?.role || 'player')
    : stringOf(otherUser?.role) || 'player';
  const userRole: ProfileRole =
    roleValue === 'coach' || roleValue === 'academy' || roleValue === 'admin' ? roleValue : 'player';
  const evaluatorRole = activeAccount === 'academy' ? 'academy' : userProfile?.role;
  const canEvaluatePlayer = !isOwnProfile && userRole === 'player' && targetUid &&
    (evaluatorRole === 'coach' || evaluatorRole === 'academy');
  const ownRoleData = userRole === 'academy'
    ? academyAccount
    : userRole === 'coach'
      ? userProfile?.coachData
      : userProfile?.playerData;
  const roleData = isOwnProfile
    ? recordOf(ownRoleData)
    : userRole === 'academy'
      ? recordOf(otherUser?.academyData)
      : recordOf(otherUser?.roleData || otherUser);
  const baseProfile = isOwnProfile ? recordOf(userProfile) : recordOf(otherUser);
  const displayName = userRole === 'academy'
    ? stringOf(roleData.name) || stringOf(baseProfile.displayName) || 'حساب الأكاديمية'
    : isOwnProfile
      ? stringOf(userProfile?.displayName) || authUser?.displayName || authUser?.email?.split('@')[0] || 'حسابي'
      : stringOf(baseProfile.displayName) || 'لاعب رابونا';
  const photoURL = userRole === 'academy'
    ? stringOf(roleData.photoURL) || stringOf(baseProfile.photoURL)
    : stringOf(baseProfile.photoURL) || (isOwnProfile ? authUser?.photoURL || '' : '');
  const cardPhotoURL = stringOf(roleData.cardPhotoURL) ||
    stringOf(baseProfile.cardPhotoURL) ||
    stringOf(userProfile?.cardPhotoURL);
  const coverURL = stringOf(roleData.coverURL) || stringOf(baseProfile.coverURL);
  const bio = stringOf(roleData.bio) || stringOf(baseProfile.bio);
  const location = getLocation(roleData) || getLocation(baseProfile);
  const playerPosition = playerPositionCode(stringOf(roleData.position));
  const isAdminProfile = isOwnProfile && (isAdmin || userRole === 'admin');
  const isHiddenAdminProfile = !isOwnProfile && userRole === 'admin';
  const roleLabel = userRole === 'academy'
    ? 'أكاديمية'
    : userRole === 'coach'
      ? 'مدرب'
      : userRole === 'admin'
        ? 'إدارة رابونا'
        : 'لاعب';
  const roleHeadline = userRole === 'player'
    ? playerPosition
    : userRole === 'coach'
      ? stringOf(roleData.title)
      : userRole === 'academy'
        ? stringOf(roleData.tagline)
        : 'مساحة الإدارة';
  const playerAge = isOwnProfile ? calculateAge(stringOf(roleData.dob)) : undefined;
  const playerNumber = numberOf(roleData.number);
  const playerAttributes = recordOf(publicCardData.attributes);
  const hasCoachFacts = Boolean(
    stringOf(roleData.license) ||
    stringOf(roleData.venues) ||
    (numberOf(roleData.experienceYears) ?? 0) > 0 ||
    (numberOf(roleData.ageMin) !== undefined && numberOf(roleData.ageMax) !== undefined)
  );
  const ownerCardOverride = isOwnerCardAccount || publicCardData.ownerCardOverride === true;
  const cardAttribute = (key: keyof PlayerAttributes) =>
    ownerCardOverride ? 99 : numberOf(playerAttributes[key]) ?? 60;
  const playerCardStats = [
    { key: 'pac', label: 'PAC', value: cardAttribute('pac') },
    { key: 'dri', label: 'DRI', value: cardAttribute('dri') },
    { key: 'sho', label: 'SHO', value: cardAttribute('sho') },
    { key: 'def', label: 'DEF', value: cardAttribute('def') },
    { key: 'pas', label: 'PAS', value: cardAttribute('pas') },
    { key: 'phy', label: 'PHY', value: cardAttribute('phy') },
  ];
  const playerCardAttributes: PlayerAttributes = {
    pac: playerCardStats[0].value ?? 60,
    dri: playerCardStats[1].value ?? 60,
    sho: playerCardStats[2].value ?? 60,
    def: playerCardStats[3].value ?? 60,
    pas: playerCardStats[4].value ?? 60,
    phy: playerCardStats[5].value ?? 60,
  };
  const playerCardRating = ownerCardOverride ? 99 : numberOf(publicCardData.rating) ?? 60;
  const showPlayerCard = userRole === 'player' || (isOwnProfile && ownerCardOverride);
  const coachSpecialties = stringsOf(roleData.specialties);
  const academyFeatures = stringsOf(roleData.categories);
  const academyFormerPlayers = stringsOf(roleData.formerPlayers);
  const academyPlans = Array.isArray(roleData.plans)
    ? roleData.plans.map((plan) => recordOf(plan)).filter((plan) => stringOf(plan.name))
    : [];
  const galleryPhotos = [...new Set([
    photoURL,
    coverURL,
    ...userPosts.flatMap((post) => post.media.filter((url) =>
      post.mediaType !== 'video' && !isVideoUrl(url)
    )),
  ].filter(Boolean))];
  const hasSpotlightPhoto = Boolean(photoURL && !coverURL && userRole !== 'admin');

  const handleAvatarUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.currentTarget.value = '';
    if (!file || !isOwnProfile) return;
    try {
      const compressed = await compressImage(file, 400, 400, 0.82);
      await updateUserMedia(compressed, undefined);
    } catch (error) {
      console.error('Failed to update avatar:', error);
    }
  };

  const handleCardPhotoUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.currentTarget.value = '';
    if (!file || !isOwnProfile || userRole !== 'player' || !authUser?.uid) return;
    if (file.type !== 'image/png' && file.type !== 'image/jpeg') {
      setCardPhotoStatus('اختار صورة بصيغة PNG أو JPG.');
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setCardPhotoStatus('حجم الصورة الأصلية أكبر من 20 ميجابايت.');
      return;
    }

    setIsSavingCardPhoto(true);
    setCardPhotoStatus('');
    try {
      const compressed = await compressPlayerCardPhoto(file);
      const published = await updatePlayerCardPhoto(compressed);
      setCardPhotoStatus(published
        ? 'تم تحديث صورة الكارت.'
        : 'تم حفظ صورة الكارت لحسابك؛ نشرها للآخرين يحتاج تحديث قواعد Firebase.');
    } catch (error) {
      console.error('Failed to update player card photo:', error);
      setCardPhotoStatus('تعذر حفظ صورة الكارت. جرّب ملفًا أصغر.');
    } finally {
      setIsSavingCardPhoto(false);
    }
  };

  const handleCoverUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.currentTarget.value = '';
    if (!file || !isOwnProfile) return;
    try {
      const compressed = await compressImage(file, 1000, 450, 0.82);
      await updateUserMedia(undefined, compressed);
    } catch (error) {
      console.error('Failed to update cover:', error);
    }
  };

  const renderFeed = () => {
    if (activeTab === 'photos') {
      return galleryPhotos.length > 0 ? (
        <div className="profile-photo-grid">
          {galleryPhotos.map((src, index) => (
            <button
              key={`${src}-${index}`}
              type="button"
              onClick={() => setLightboxPhoto(src)}
              aria-label={`عرض صورة ${index + 1}`}
            >
              <img src={src} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      ) : (
        <div className="profile-empty">لا توجد صور مضافة حتى الآن.</div>
      );
    }

    if (activeTab === 'subs') {
      return (
        <div className="profile-empty">
          لا توجد اشتراكات نشطة حالياً.
          <button type="button" className="profile-text-button" onClick={() => onNavigate('academies')}>
            اكتشف الأكاديميات
          </button>
        </div>
      );
    }

    return userPosts.length > 0 ? (
      <div className="profile-post-list">
        {userPosts.map((post) => (
          <article className="profile-post" key={post.id}>
            <header className="profile-post-header">
              <Avatar name={post.authorName} img={post.authorPhoto} seed={post.authorUid.length} size={44} />
              <div>
                <strong>{post.authorName || displayName}</strong>
                <span>{roleLabel} · {post.time}</span>
              </div>
            </header>
            {post.text && <p className="profile-post-text">{post.text}</p>}
            {post.media.map((mediaUrl, index) => {
              const isVideo = post.mediaType === 'video' || isVideoUrl(mediaUrl);
              return isVideo ? (
                <video
                  className="profile-post-media"
                  key={`${mediaUrl}-${index}`}
                  src={mediaUrl}
                  controls
                  preload="metadata"
                />
              ) : (
                <button
                  className="profile-post-media-button"
                  key={`${mediaUrl}-${index}`}
                  type="button"
                  onClick={() => setLightboxPhoto(mediaUrl)}
                  aria-label="عرض صورة المنشور"
                >
                  <img className="profile-post-media" src={mediaUrl} alt="" loading="lazy" />
                </button>
              );
            })}
            <footer className="profile-post-footer">
              <span><Icon name="heart" /> {post.likes} إعجاب</span>
              <span><Icon name="chat" /> {post.comments} تعليق</span>
            </footer>
          </article>
        ))}
      </div>
    ) : (
      <div className="profile-empty">
        {isOwnProfile ? 'لسه مفيش منشورات. شارك أول لحظة كروية ليك.' : 'لا توجد منشورات لهذا الحساب بعد.'}
        {isOwnProfile && (
          <button type="button" className="profile-text-button" onClick={() => onNavigate('new-post')}>
            إنشاء منشور
          </button>
        )}
      </div>
    );
  };

  if (isLoadingOther) {
    return (
      <main className="profile-page">
        <div className="profile-loading" aria-label="جارٍ تحميل الملف الشخصي">
          <span />
          <span />
          <span />
        </div>
      </main>
    );
  }

  if (!isOwnProfile && (!otherUser || isHiddenAdminProfile)) {
    return (
      <main className="profile-page">
        <section className="profile-unavailable">
          <span className="profile-role-icon"><Icon name="user" /></span>
          <h1>{isHiddenAdminProfile ? 'هذا ملف إداري خاص' : 'الملف الشخصي غير متاح'}</h1>
          <p>{isHiddenAdminProfile ? 'حسابات إدارة رابونا مخصصة لإدارة المنصة وليست ملفات عامة.' : 'قد يكون الحساب غير موجود أو لم يعد متاحاً.'}</p>
          <button type="button" className="btn" onClick={() => onNavigate('home')}>العودة للرئيسية</button>
        </section>
      </main>
    );
  }

  return (
    <main className="profile-page">
      <section className={`profile-hero profile-hero--${userRole}`}>
        <div
          className="profile-cover"
          role={coverURL ? 'button' : undefined}
          tabIndex={coverURL ? 0 : undefined}
          onClick={() => coverURL && setLightboxPhoto(coverURL)}
          onKeyDown={(event) => {
            if (coverURL && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault();
              setLightboxPhoto(coverURL);
            }
          }}
        >
          {coverURL ? (
            <img className="profile-cover-image" src={coverURL} alt="" />
          ) : (
            <img className="profile-cover-image profile-cover-default" src="/images/football-field.jpg" alt="" />
          )}
          <div className="profile-cover-shade" />
          <span className="profile-cover-watermark" aria-hidden="true">
            {userRole === 'academy' ? 'ACADEMY' : userRole === 'coach' ? 'COACH' : userRole === 'admin' ? 'RABONA' : 'PLAYER'}
          </span>
          {hasSpotlightPhoto && (
            <img className={`profile-cover-spotlight profile-cover-spotlight--${userRole}`} src={photoURL} alt="" aria-hidden="true" />
          )}
          {isOwnProfile && (
            <label
              className="profile-cover-edit"
              onClick={(event) => event.stopPropagation()}
            >
              <Icon name="camera" />
              <span>{coverURL ? 'تغيير الغلاف' : 'إضافة صورة غلاف'}</span>
              <input type="file" accept="image/*" onChange={handleCoverUpload} />
            </label>
          )}
        </div>

        <div className={`profile-identity${hasSpotlightPhoto ? ' profile-identity--spotlight' : ''}`}>
          <div
            className="profile-avatar"
            role={photoURL ? 'button' : undefined}
            tabIndex={photoURL ? 0 : undefined}
            onClick={() => photoURL && setLightboxPhoto(photoURL)}
            onKeyDown={(event) => {
              if (photoURL && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                setLightboxPhoto(photoURL);
              }
            }}
            aria-label={photoURL ? 'عرض الصورة الشخصية' : undefined}
          >
            {photoURL ? <img src={photoURL} alt={displayName} /> : <span>{displayName.charAt(0) || 'ر'}</span>}
            {isOwnProfile && (
              <label className="profile-avatar-edit" onClick={(event) => event.stopPropagation()}>
                <Icon name="camera" />
                <input type="file" accept="image/*" onChange={handleAvatarUpload} />
              </label>
            )}
          </div>

          <div className="profile-identity-copy">
            <h1>{displayName}</h1>
            <div className="profile-identity-meta">
              <span className="profile-role-pill">{roleLabel}</span>
              {roleHeadline && <span>{roleHeadline}</span>}
              {location && <span><Icon name="pin" />{location}</span>}
              {userRole === 'player' && playerAge !== undefined && <span>{playerAge} سنة</span>}
              {userRole === 'player' && playerNumber !== undefined && <span>#{playerNumber}</span>}
            </div>
            {bio && <p>{bio}</p>}
          </div>

          <div className="profile-actions">
            {isAdminProfile ? (
              <button type="button" className="btn profile-primary-action" onClick={() => onNavigate('admin')}>
                <Icon name="whistle" /> لوحة الإدارة
              </button>
            ) : isOwnProfile ? (
              <>
                {isAcademyOwner && (
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => switchAccount(activeAccount === 'academy' ? 'personal' : 'academy')}
                  >
                    {activeAccount === 'academy' ? 'الحساب الشخصي' : 'حساب الأكاديمية'}
                  </button>
                )}
                <button type="button" className="btn profile-primary-action" onClick={() => onNavigate('settings')}>
                  تعديل الملف
                </button>
                <button type="button" className="btn ghost" onClick={() => onNavigate('new-post')}>
                  <Icon name="plus" /> منشور جديد
                </button>
              </>
            ) : userRole === 'academy' && targetUid ? (
              <button
                type="button"
                className="btn profile-primary-action"
                onClick={() => onNavigate('academy', { id: stringOf(roleData.id) || targetUid })}
              >
                استكشف الأكاديمية
              </button>
            ) : userRole === 'coach' && userProfile?.role === 'player' && targetUid ? (
              <form onSubmit={(event) => void handleStartCoachConversation(event)} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                <input
                  value={messageDraft}
                  onChange={(event) => setMessageDraft(event.target.value)}
                  maxLength={2000}
                  placeholder="اكتب رسالتك للمدرب"
                  aria-label="رسالتك للمدرب"
                  style={{ minWidth: 180, flex: '1 1 220px' }}
                />
                <button type="submit" className="btn profile-primary-action" disabled={isStartingConversation || !messageDraft.trim()}>
                  {isStartingConversation ? 'جارٍ الإرسال...' : 'مراسلة المدرب'}
                </button>
                {messageError && <p role="alert" style={{ color: 'var(--err)', width: '100%' }}>{messageError}</p>}
              </form>
            ) : null}
          </div>
        </div>
      </section>

      {isAdminProfile ? (
        <section className="profile-admin-panel">
          <span className="profile-role-icon"><Icon name="whistle" /></span>
          <div>
            <h2>إدارة مجتمع رابونا</h2>
            <p>أدوات الإشراف وإدارة المنصة موجودة في لوحة الإدارة، بعيداً عن ملفات اللاعبين والمدربين والأكاديميات.</p>
          </div>
          <button type="button" className="btn profile-primary-action" onClick={() => onNavigate('admin')}>
            فتح لوحة الإدارة <Icon name="arrow" />
          </button>
        </section>
      ) : (
        <div className={`profile-columns profile-columns--${userRole}`}>
          <div className="profile-main-column">
            {userRole === 'coach' && (
              <section className="profile-panel profile-coach-overview">
                <div className="profile-panel-heading">
                  <div>
                    <h2>{stringOf(roleData.title) || 'الخبرة التدريبية'}</h2>
                  </div>
                  <Icon name="coach" />
                </div>
                {coachSpecialties.length > 0 ? (
                  <div className="profile-chip-list">
                    {coachSpecialties.map((specialty) => <span key={specialty}>{specialty}</span>)}
                  </div>
                ) : (
                  <p className="profile-panel-empty">أضف تخصصاتك التدريبية من إعدادات الملف لتظهر هنا.</p>
                )}
              </section>
            )}

            {userRole === 'academy' && (
              <section className="profile-panel profile-academy-overview">
                <div className="profile-panel-heading">
                  <div>
                    <h2>مجتمع الأكاديمية</h2>
                  </div>
                  <Icon name="cap" />
                </div>
                <div className="profile-metrics">
                  {numberOf(roleData.playersCount) !== undefined && (
                    <Metric label="لاعب مسجل" value={numberOf(roleData.playersCount)!} />
                  )}
                  {numberOf(roleData.reviewsCount) !== undefined && numberOf(roleData.reviewsCount)! > 0 && (
                    <Metric label="تقييم" value={numberOf(roleData.rate) ?? '—'} suffix={` · ${numberOf(roleData.reviewsCount)} مراجعة`} />
                  )}
                  {numberOf(roleData.minAge) !== undefined && numberOf(roleData.maxAge) !== undefined && (
                    <Metric label="الفئة العمرية" value={`${numberOf(roleData.minAge)}–${numberOf(roleData.maxAge)}`} suffix=" سنة" />
                  )}
                </div>
                {academyFeatures.length === 0 && academyPlans.length === 0 && academyFormerPlayers.length === 0 && (
                  <p className="profile-panel-empty">أضف تفاصيل الأكاديمية وخططها لعرضها هنا.</p>
                )}
              </section>
            )}

            <section className="profile-panel profile-activity">
              <div className="profile-panel-heading profile-activity-heading">
                <div>
                  <h2>النشاط الكروي</h2>
                </div>
                {isOwnProfile && (
                  <button type="button" className="profile-new-post" onClick={() => onNavigate('new-post')}>
                    <Icon name="plus" /> إنشاء منشور
                  </button>
                )}
              </div>
              <div className="profile-tabs" role="tablist" aria-label="محتوى الملف الشخصي">
                <button type="button" role="tab" aria-selected={activeTab === 'posts'} className={activeTab === 'posts' ? 'active' : ''} onClick={() => setActiveTab('posts')}>
                  المنشورات <span>{userPosts.length}</span>
                </button>
                <button type="button" role="tab" aria-selected={activeTab === 'photos'} className={activeTab === 'photos' ? 'active' : ''} onClick={() => setActiveTab('photos')}>
                  الصور <span>{galleryPhotos.length}</span>
                </button>
                {isOwnProfile && (
                  <button type="button" role="tab" aria-selected={activeTab === 'subs'} className={activeTab === 'subs' ? 'active' : ''} onClick={() => setActiveTab('subs')}>
                    اشتراكاتي
                  </button>
                )}
              </div>
              <div className="profile-activity-content">{renderFeed()}</div>
            </section>
          </div>

          <aside className="profile-side-column">
            {canEvaluatePlayer && (evaluatorRole === 'coach' || evaluatorRole === 'academy') && (
              <PlayerCardEvaluationForm
                key={targetUid}
                playerUid={targetUid}
                evaluatorRole={evaluatorRole}
                attributes={playerCardAttributes}
                onSaved={(result) => setPublicCardData((previous) => ({
                  ...previous,
                  attributes: result.attributes,
                  rating: result.rating,
                  manOfTheMatch: result.manOfTheMatch,
                }))}
              />
            )}
            {showPlayerCard && (
              <>
                {isOwnProfile && (
                  <div className="profile-card-photo-upload">
                    <label className="btn ghost" aria-disabled={isSavingCardPhoto}>
                      <Icon name="camera" />
                      {isSavingCardPhoto ? 'جاري حفظ الصورة...' : cardPhotoURL ? 'تغيير صورة الكارت' : 'رفع صورة الكارت'}
                      <input
                        type="file"
                        accept="image/png,image/jpeg,.png,.jpg,.jpeg"
                        disabled={isSavingCardPhoto}
                        onChange={handleCardPhotoUpload}
                      />
                    </label>
                    <small>PNG أو JPG؛ تُرفع الصورة كما هي بدون إزالة الخلفية.</small>
                    {cardPhotoStatus && <small role="status">{cardPhotoStatus}</small>}
                  </div>
                )}
                <RabonaPlayerCard
                  name={displayName}
                  photo={cardPhotoURL}
                  position={playerPosition}
                  foot={stringOf(roleData.foot)}
                  rating={playerCardRating}
                  manOfTheMatch={publicCardData.manOfTheMatch === true}
                  ownerCardOverride={ownerCardOverride}
                  stats={playerCardStats}
                />
              </>
            )}

            {userRole === 'coach' && (
              <>
                <section className="profile-panel profile-detail-card">
                  <div className="profile-panel-heading">
                    <div><h2>الخبرات والتدريب</h2></div>
                    <Icon name="coach" />
                  </div>
                  <div className="profile-fact-list">
                    {numberOf(roleData.experienceYears) !== undefined && numberOf(roleData.experienceYears)! > 0 && (
                      <Fact icon="star" label="سنوات الخبرة" value={`${numberOf(roleData.experienceYears)} سنة`} />
                    )}
                    <Fact icon="shield" label="الرخصة التدريبية" value={stringOf(roleData.license)} />
                    <Fact icon="pin" label="مقر التدريب" value={stringOf(roleData.venues)} />
                    {numberOf(roleData.ageMin) !== undefined && numberOf(roleData.ageMax) !== undefined && (
                      <Fact icon="users" label="الفئة العمرية" value={`${numberOf(roleData.ageMin)}–${numberOf(roleData.ageMax)} سنة`} />
                    )}
                  </div>
                  {!hasCoachFacts && <div className="profile-data-note">لم تتم إضافة تفاصيل التدريب بعد.</div>}
                </section>
                {Array.isArray(roleData.plans) && roleData.plans.length > 0 && (
                  <section className="profile-panel profile-extra-card">
                    <div className="profile-panel-heading">
                      <div><h2>البرامج التدريبية</h2></div>
                      <Icon name="cal" />
                    </div>
                    <div className="profile-plan-list">
                      {roleData.plans.map((plan, index) => {
                        const item = recordOf(plan);
                        return stringOf(item.name) ? <span key={`${stringOf(item.name)}-${index}`}>{stringOf(item.name)}</span> : null;
                      })}
                    </div>
                  </section>
                )}
              </>
            )}

            {userRole === 'academy' && (
              <>
                <section className="profile-panel profile-detail-card">
                  <div className="profile-panel-heading">
                    <div><h2>عن الأكاديمية</h2></div>
                    <Icon name="cap" />
                  </div>
                  <div className="profile-fact-list">
                    <Fact icon="pin" label="الموقع" value={location} />
                    {numberOf(roleData.playersCount) !== undefined && (
                      <Fact icon="users" label="اللاعبون" value={String(numberOf(roleData.playersCount))} />
                    )}
                    {numberOf(roleData.reviewsCount) !== undefined && numberOf(roleData.reviewsCount)! > 0 && (
                      <Fact icon="star" label="التقييم" value={`${numberOf(roleData.rate) ?? '—'} (${numberOf(roleData.reviewsCount)} مراجعة)`} />
                    )}
                  </div>
                  {isOwnProfile && (
                    <button type="button" className="profile-side-link" onClick={() => onNavigate('settings')}>
                      إدارة معلومات الأكاديمية <Icon name="arrow" />
                    </button>
                  )}
                </section>
                {academyFeatures.length > 0 && (
                  <section className="profile-panel profile-extra-card">
                    <div className="profile-panel-heading">
                      <div><h2>مميزات الأكاديمية</h2></div>
                      <Icon name="star" />
                    </div>
                    <div className="profile-chip-list">
                      {academyFeatures.map((feature) => <span key={feature}>{feature}</span>)}
                    </div>
                  </section>
                )}
                {academyFormerPlayers.length > 0 && (
                  <section className="profile-panel profile-extra-card">
                    <div className="profile-panel-heading">
                      <div><h2>خريجو الأكاديمية</h2></div>
                      <Icon name="users" />
                    </div>
                    <div className="profile-plan-list">
                      {academyFormerPlayers.map((player) => <span key={player}>{player}</span>)}
                    </div>
                  </section>
                )}
                {academyPlans.length > 0 && (
                  <section className="profile-panel profile-extra-card">
                    <div className="profile-panel-heading">
                      <div><h2>برامج الأكاديمية</h2></div>
                      <Icon name="cal" />
                    </div>
                    <div className="profile-plan-list">
                      {academyPlans.map((plan, index) => (
                        <span key={`${stringOf(plan.name)}-${index}`}>
                          {stringOf(plan.name)}
                          {numberOf(plan.price) !== undefined ? ` · ${numberOf(plan.price)} ج` : ''}
                        </span>
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}

            <section className="profile-brand-card">
              <strong>عيش اللعبة<br />مع رابونا</strong>
              <i><Icon name="ball" /></i>
            </section>
          </aside>
        </div>
      )}

      {isOwnProfile && (
        <div className="profile-account-actions">
          <button type="button" onClick={() => onNavigate('settings')}><Icon name="gear" /> إعدادات الحساب</button>
          {isAdminProfile && <button type="button" onClick={() => onNavigate('admin')}><Icon name="whistle" /> لوحة الإدارة</button>}
          <button
            type="button"
            className="profile-sign-out"
            onClick={async () => {
              await signOut();
              onNavigate('login');
            }}
          >
            تسجيل الخروج
          </button>
        </div>
      )}

      {lightboxPhoto && (
        <div
          className="photo-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="عرض الصورة"
          onClick={() => setLightboxPhoto(null)}
        >
          <button type="button" className="photo-lightbox-close" onClick={() => setLightboxPhoto(null)} aria-label="إغلاق الصورة">
            ×
          </button>
          <img
            src={lightboxPhoto}
            alt={displayName}
            className="photo-lightbox-image"
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      )}
    </main>
  );
}
