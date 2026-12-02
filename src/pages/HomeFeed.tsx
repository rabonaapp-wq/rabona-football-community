import React, { useMemo, useRef, useState, useEffect } from 'react';
import {
  collection,
  query,
  orderBy,
  onSnapshot,
  limit,
  where,
  or,
  deleteDoc,
  doc,
  getDoc,
  runTransaction,
  setDoc,
  updateDoc,
  serverTimestamp,
} from 'firebase/firestore';
import { Icon } from '../components/Icons';
import { Avatar } from '../components/Avatar';
import { PageId } from '../components/Navigation';
import { db } from '../lib/firebaseDb';
import { useAuth } from '../context/AuthContext';
import { handleFirestoreError, OperationType } from '../lib/firestoreErrors';
import { compressImage } from '../utils/imageCompressor';

interface HomeFeedProps {
  onNavigate: (page: PageId, params?: Record<string, any>) => void;
}

interface PostItem {
  id: string | number;
  authorUid?: string;
  authorPhoto?: string;
  n: string;
  t: 'academy' | 'player' | 'coach';
  s: number;
  time: string;
  txt: string;
  media?: string;
  price?: number;
  free?: string;
  badge?: [string, string, string];
  score?: [string, string, string];
  mediaUrls?: string[];
  who?: string;
  likes: number;
  com: number;
  ai?: number;
  isLiked?: boolean;
}

interface CommentItem {
  id: string;
  postId: string | number;
  authorUid?: string;
  authorName: string;
  authorPhoto?: string;
  text: string;
  createdAt: string;
}

interface OwnStory {
  image: string;
  seen: boolean;
  expiresAt?: number;
}

interface StoryItem {
  id: string;
  storyId: string;
  authorUid: string;
  authorName: string;
  authorPhoto: string;
  image: string;
  mediaUrl?: string;
  textContent?: string;
  contentType?: 'photo' | 'video' | 'text';
  createdAt?: number;
  expiresAt?: number;
}

type FeedFilter = 'for-you' | 'following' | 'players' | 'academies' | 'saved';

export function HomeFeed({ onNavigate }: HomeFeedProps) {
  const { currentUser: authUser, userProfile, isAdmin, isAcademyOwner } = useAuth();
  const storyUploadRef = useRef<HTMLInputElement>(null);
  const [ownStory, setOwnStory] = useState<OwnStory | null>(null);
  const [stories, setStories] = useState<StoryItem[]>([]);
  const [activeStory, setActiveStory] = useState<StoryItem | null>(null);
  const [storyDraft, setStoryDraft] = useState<string | null>(null);
  const [showTextStoryModal, setShowTextStoryModal] = useState(false);
  const [textStoryInput, setTextStoryInput] = useState('');
  const [isPublishingStory, setIsPublishingStory] = useState(false);
  const [storyLikedMap, setStoryLikedMap] = useState<Record<string, boolean>>({});

  const [seenStoryIds, setSeenStoryIds] = useState<Set<string>>(() => new Set());

  const toCacheablePost = (post: PostItem): PostItem => ({
    ...post,
    media: post.media && post.media.startsWith('data:') && post.media.length > 60000 ? '' : post.media,
    mediaUrls: undefined,
  });

  const [posts, setPosts] = useState<PostItem[]>(() => {
    try {
      const s = JSON.parse(localStorage.getItem('rabona_posts') || '[]');
      if (Array.isArray(s)) return s.slice(0, 15);
    } catch {}
    return [];
  });
  const [feedFilter, setFeedFilter] = useState<FeedFilter>('for-you');
  const [followedIds, setFollowedIds] = useState<Set<string>>(() => new Set());
  const [savedPostIds, setSavedPostIds] = useState<Array<string | number>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('rabona_saved_posts') || '[]');
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  });

  const [poppingId, setPoppingId] = useState<string | number | null>(null);

  // Comments state
  const [activeCommentPost, setActiveCommentPost] = useState<PostItem | null>(null);
  const [commentsMap, setCommentsMap] = useState<Record<string, CommentItem[]>>(() => {
    try {
      return JSON.parse(localStorage.getItem('rabona_post_comments') || '{}');
    } catch {
      return {};
    }
  });
  const [newCommentText, setNewCommentText] = useState('');
  const [isSubmittingComment, setIsSubmittingComment] = useState(false);

  useEffect(() => {
    const postId = activeCommentPost?.id;
    if (typeof postId !== 'string') return;

    const commentsQuery = query(
      collection(db, 'posts', postId, 'comments'),
      orderBy('createdAt', 'asc'),
      limit(20)
    );
    return onSnapshot(
      commentsQuery,
      (snapshot) => {
        const comments: CommentItem[] = snapshot.docs.map((commentDoc) => {
          const data = commentDoc.data();
          const createdAt = data.createdAt?.toDate?.();
          return {
            id: commentDoc.id,
            postId,
            authorUid: data.authorUid || '',
            authorName: data.authorName || 'كابتن',
            authorPhoto: data.authorPhoto || '',
            text: data.text || '',
            createdAt: createdAt
              ? createdAt.toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' })
              : 'الآن',
          };
        });
        setCommentsMap((previous) => ({ ...previous, [postId]: comments }));
      },
      (error) => {
        console.error(`Unable to load comments for posts/${postId}:`, error);
      }
    );
  }, [activeCommentPost?.id]);

  // Share state
  const [sharePost, setSharePost] = useState<PostItem | null>(null);
  const [shareFeedback, setShareFeedback] = useState<string | null>(null);
  const [shareToast, setShareToast] = useState<string | null>(null);
  const [openPostMenu, setOpenPostMenu] = useState<string | number | null>(null);
  const [editingPostId, setEditingPostId] = useState<string | number | null>(null);
  const [editingPostText, setEditingPostText] = useState('');
  const [isSavingPost, setIsSavingPost] = useState(false);

  useEffect(() => {
    if (!shareToast) return;
    const timeoutId = window.setTimeout(() => setShareToast(null), 2300);
    return () => window.clearTimeout(timeoutId);
  }, [shareToast]);

  const likeStorageKey = (postId: string | number) =>
    `rabona_likes_${authUser?.uid || 'guest'}_${postId}`;

  // Firestore Real-time listener for posts
  useEffect(() => {
    if (!authUser?.uid) return;
    try {
      const q = query(
        collection(db, 'posts'),
        or(where('audience', '==', 'all'), where('authorUid', '==', authUser.uid)),
        orderBy('createdAt', 'desc'),
        limit(25)
      );
      const unsubscribe = onSnapshot(
        q,
        (snapshot) => {
          if (!snapshot.empty) {
            const firestorePosts: PostItem[] = snapshot.docs.map((d) => {
              const data = d.data();
              let formattedTime = 'الآن';
              if (data.createdAt?.toDate) {
                const diff = Math.floor((Date.now() - data.createdAt.toDate().getTime()) / 60000);
                if (diff < 1) formattedTime = 'الآن';
                else if (diff < 60) formattedTime = `منذ ${diff} دقيقة`;
                else if (diff < 1440) formattedTime = `منذ ${Math.floor(diff / 60)} ساعة`;
                else formattedTime = `منذ ${Math.floor(diff / 1440)} يوم`;
              }
              return {
                id: d.id,
                authorUid: data.authorUid,
                authorPhoto: data.authorPhoto || '',
                n: data.authorName || 'كابتن',
                t: (data.role === 'academy' ? 'academy' : data.role === 'coach' ? 'coach' : 'player') as any,
                s: 0,
                time: formattedTime,
                txt: data.text || '',
                media: data.media || '',
                mediaUrls: Array.isArray(data.mediaUrls) ? data.mediaUrls : data.media ? [data.media] : [],
                score: data.score || undefined,
                likes: data.likesCount || 0,
                com: data.commentsCount || 0,
                isLiked: localStorage.getItem(likeStorageKey(d.id)) === '1',
              };
            });
            setPosts(firestorePosts);
          }
        },
        (error) => {
          handleFirestoreError(error, OperationType.LIST, 'posts');
        }
      );
      return () => unsubscribe();
    } catch (e) {
      console.warn('Firestore subscription not available:', e);
    }
  }, [authUser?.uid]);

  useEffect(() => {
    if (!authUser?.uid) {
      setFollowedIds(new Set());
      return;
    }

    const followingRef = collection(db, 'following', authUser.uid, 'accounts');
    return onSnapshot(
      followingRef,
      (snapshot) => setFollowedIds(new Set(snapshot.docs.map((followingDoc) => followingDoc.id))),
      (error) => handleFirestoreError(error, OperationType.LIST, `following/${authUser.uid}/accounts`)
    );
  }, [authUser?.uid]);

  // Listen to local post changes for instantaneous rendering
  useEffect(() => {
    const handleLocalUpdate = () => {
      try {
        const s = JSON.parse(localStorage.getItem('rabona_posts') || '[]');
        if (Array.isArray(s) && s.length > 0) {
          setPosts((prev) => {
            const ids = new Set(prev.map((p) => p.id));
            const newOnes = s.filter((item: any) => !ids.has(item.id));
            return [...newOnes, ...prev].slice(0, 50);
          });
        }
      } catch {}
    };
    window.addEventListener('rabona_posts_changed', handleLocalUpdate);
    return () => window.removeEventListener('rabona_posts_changed', handleLocalUpdate);
  }, []);

  const toggleLike = async (postId: string | number, forceTrue = false) => {
    const currentPost = posts.find((post) => post.id === postId);
    if (!currentPost) return;
    if (forceTrue && currentPost.isLiked) return;

    const nextLiked = forceTrue ? true : !currentPost.isLiked;
    const diff = nextLiked ? 1 : -1;
    const storageKey = likeStorageKey(postId);

    setPosts((prev) =>
      prev.map((p) => {
        if (p.id === postId) {
          return {
            ...p,
            isLiked: nextLiked,
            likes: Math.max(0, p.likes + diff),
          };
        }
        return p;
      })
    );
    if (nextLiked) localStorage.setItem(storageKey, '1');
    else localStorage.removeItem(storageKey);

    if (typeof postId === 'string') {
      try {
        if (!authUser) {
          throw new Error('يجب تسجيل الدخول للإعجاب بالمنشور.');
        }

        const postRef = doc(db, 'posts', postId);
        const likeRef = doc(db, 'posts', postId, 'likes', authUser.uid);
        await runTransaction(db, async (transaction) => {
          const [postSnapshot, likeSnapshot] = await Promise.all([
            transaction.get(postRef),
            transaction.get(likeRef),
          ]);
          if (!postSnapshot.exists()) throw new Error('المنشور غير موجود.');

          const alreadyLiked = likeSnapshot.exists();
          if (alreadyLiked === nextLiked) return;

          transaction.update(postRef, {
            likesCount: Math.max(0, (postSnapshot.data().likesCount || 0) + diff),
            updatedAt: serverTimestamp(),
          });
          if (nextLiked) {
            transaction.set(likeRef, { uid: authUser.uid, createdAt: serverTimestamp() });
          } else {
            transaction.delete(likeRef);
          }
        });
      } catch (error) {
        if (currentPost.isLiked) localStorage.setItem(storageKey, '1');
        else localStorage.removeItem(storageKey);
        setPosts((prev) =>
          prev.map((p) =>
            p.id === postId
              ? { ...p, isLiked: currentPost.isLiked, likes: currentPost.likes }
              : p
          )
        );
        console.error('Unable to toggle post like:', error);
      }
    }
  };

  const handleDeletePost = async (postId: string | number) => {
    if (typeof postId === 'string') {
      try {
        await deleteDoc(doc(db, 'posts', postId));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `posts/${postId}`);
      }
    }
    setPosts((prev) => prev.filter((p) => p.id !== postId));
    setOpenPostMenu(null);
  };

  const handleStartEditingPost = (post: PostItem) => {
    setEditingPostId(post.id);
    setEditingPostText(post.txt);
    setOpenPostMenu(null);
  };

  const handleSaveEditedPost = async (post: PostItem) => {
    const text = editingPostText.trim();
    if (!text || isSavingPost) return;

    setIsSavingPost(true);
    try {
      if (typeof post.id === 'string') {
        await updateDoc(doc(db, 'posts', post.id), {
          text,
          updatedAt: serverTimestamp(),
        });
      }
      setPosts((prev) => prev.map((item) => (item.id === post.id ? { ...item, txt: text } : item)));
      const localPosts = JSON.parse(localStorage.getItem('rabona_posts') || '[]');
      if (Array.isArray(localPosts)) {
        localStorage.setItem(
          'rabona_posts',
          JSON.stringify(localPosts.map((item: PostItem) => (item.id === post.id ? { ...item, txt: text } : item)))
        );
      }
      setEditingPostId(null);
      setShareToast('تم تعديل المنشور بنجاح.');
    } catch (error) {
      console.error(`Unable to edit posts/${post.id}:`, error);
      setShareToast('تعذر تعديل المنشور. حاول مرة أخرى.');
    } finally {
      setIsSavingPost(false);
    }
  };

  const handleSavePost = (postId: string | number) => {
    const savedPosts = JSON.parse(localStorage.getItem('rabona_saved_posts') || '[]');
    const savedIds = Array.isArray(savedPosts) ? savedPosts : [];
    const isSaved = savedIds.includes(postId);
    const nextSavedIds = isSaved ? savedIds.filter((id) => id !== postId) : [...savedIds, postId];
    localStorage.setItem('rabona_saved_posts', JSON.stringify(nextSavedIds));
    setSavedPostIds(nextSavedIds);
    setOpenPostMenu(null);
    setShareToast(isSaved ? 'تمت إزالة المنشور من المحفوظات.' : 'تم حفظ المنشور.');
  };

  const handleDoubleClick = (postId: string | number) => {
    toggleLike(postId, true);
    setPoppingId(postId);
    setTimeout(() => {
      setPoppingId(null);
    }, 700);
  };

  const handleAddComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCommentText.trim() || !activeCommentPost) return;
    if (!authUser) {
      setShareFeedback('يجب تسجيل الدخول لكتابة تعليق.');
      return;
    }
    setIsSubmittingComment(true);

    const authorName = userProfile?.displayName || authUser?.displayName || authUser?.email?.split('@')[0] || 'كابتن';
    const authorPhoto = userProfile?.photoURL || authUser?.photoURL || '';
    const postId = String(activeCommentPost.id);

    try {
      const postRef = doc(db, 'posts', postId);
      const commentsRef = collection(db, 'posts', postId, 'comments');
      await runTransaction(db, async (transaction) => {
        const postSnapshot = await transaction.get(postRef);
        if (!postSnapshot.exists()) throw new Error('المنشور غير موجود.');

        const commentRef = doc(commentsRef);
        transaction.set(commentRef, {
          authorUid: authUser.uid,
          authorName,
          authorPhoto,
          text: newCommentText.trim(),
          parentCommentId: null,
          likesCount: 0,
          createdAt: serverTimestamp(),
        });
        transaction.update(postRef, {
          commentsCount: (postSnapshot.data().commentsCount || 0) + 1,
        });
      });

      setPosts((prev) =>
        prev.map((p) => (p.id === activeCommentPost.id ? { ...p, com: p.com + 1 } : p))
      );
      setActiveCommentPost((prev) => (prev ? { ...prev, com: prev.com + 1 } : null));
      setNewCommentText('');
    } catch (error) {
      console.error(`Unable to add comment to posts/${postId}:`, error);
      setShareFeedback('تعذر نشر التعليق. حاول مرة أخرى.');
    } finally {
      setIsSubmittingComment(false);
    }
  };

  const handleRepostOnRabona = async (p: PostItem) => {
    if (!authUser) {
      setShareFeedback('يجب تسجيل الدخول أولاً للمشاركة.');
      setTimeout(() => setShareFeedback(null), 2500);
      return;
    }

    const postId = `post_${Date.now()}`;
    const authorName = userProfile?.displayName || authUser?.displayName || authUser?.email?.split('@')[0] || 'كابتن';
    const authorPhoto = userProfile?.photoURL || authUser?.photoURL || '';
    const role = userProfile?.role || 'player';
    const repostText = `مشاركة منشور من ${p.n}:\n"${p.txt}"`;

    const newPostData = {
      id: postId,
      authorUid: authUser.uid,
      authorName,
      authorPhoto,
      role,
      text: repostText,
      media: p.media || '',
      mediaUrls: p.mediaUrls || (p.media ? [p.media] : []),
      audience: 'all',
      allowComments: true,
      likesCount: 0,
      commentsCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'posts', postId), newPostData);
      const localPost: PostItem = {
        id: postId,
        authorUid: authUser.uid,
        authorPhoto,
        n: authorName,
        t: role as any,
        s: 0,
        time: 'الآن',
        txt: repostText,
        media: p.media || '',
        likes: 0,
        com: 0,
        isLiked: false,
      };
      try {
        const existing = JSON.parse(localStorage.getItem('rabona_posts') || '[]');
        localStorage.setItem('rabona_posts', JSON.stringify([
          toCacheablePost(localPost),
          ...(Array.isArray(existing) ? existing : []),
        ].slice(0, 10)));
      } catch {}
      window.dispatchEvent(new Event('rabona_posts_changed'));

      setSharePost(null);
      setShareToast('تمت مشاركة المنشور على صفحتك بنجاح!');
    } catch {
      setShareFeedback('حدث خطأ أثناء المشاركة.');
      setTimeout(() => setShareFeedback(null), 2000);
    }
  };

  const handleShareWhatsApp = (p: PostItem) => {
    const textToShare = `شاهد منشور ${p.n} على منصة رابونا لكرة القدم:\n"${p.txt}"\n${window.location.origin}/#home`;
    const whatsappUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(textToShare)}`;
    window.open(whatsappUrl, '_blank');
    setSharePost(null);
    setShareToast('تم فتح واتساب لمشاركة المنشور.');
  };

  const handleCopyPostLink = () => {
    const postUrl = `${window.location.origin}/#home`;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(postUrl);
      setSharePost(null);
      setShareToast('تم نسخ رابط المنشور بنجاح!');
    }
  };

  const handleNativeShare = async (p: PostItem) => {
    if (navigator.share) {
      try {
        await navigator.share({
          title: `منشور ${p.n} على رابونا`,
          text: p.txt,
          url: `${window.location.origin}/#home`,
        });
        setSharePost(null);
        setShareToast('تمت مشاركة المنشور بنجاح!');
      } catch {}
    } else {
      handleCopyPostLink();
    }
  };

  const activeDisplayName =
    userProfile?.displayName || authUser?.displayName || authUser?.email?.split('@')[0] || 'حسابي';
  const activePhoto = userProfile?.photoURL || authUser?.photoURL || '';
  const storyStorageKey = `rabona_story_${authUser?.uid || userProfile?.uid || 'guest'}`;
  const savedPostSet = useMemo(() => new Set(savedPostIds), [savedPostIds]);
  const visiblePosts = useMemo(() => posts.filter((post) => {
    if (feedFilter === 'following') return Boolean(post.authorUid && followedIds.has(post.authorUid));
    if (feedFilter === 'players') return post.t === 'player' || post.t === 'coach';
    if (feedFilter === 'academies') return post.t === 'academy';
    if (feedFilter === 'saved') return savedPostSet.has(post.id);
    return true;
  }), [posts, feedFilter, followedIds, savedPostSet]);
  const trendingPosts = useMemo(() => [...visiblePosts]
    .filter((post) => post.likes + post.com > 0)
    .sort((a, b) => b.likes + b.com - (a.likes + a.com))
    .slice(0, 3), [visiblePosts]);
  const communityPlayers = useMemo(() => {
    const playerAuthors = new Map<string, PostItem>();
    posts.forEach((post) => {
      if (post.t === 'player' && post.authorUid && post.authorUid !== authUser?.uid && !playerAuthors.has(post.authorUid)) {
        playerAuthors.set(post.authorUid, post);
      }
    });
    return Array.from(playerAuthors.values()).slice(0, 3);
  }, [posts, authUser?.uid]);
  const activeRoleLabel = userProfile?.role === 'academy'
    ? 'أكاديمية'
    : userProfile?.role === 'coach'
      ? 'مدرب'
      : isAdmin || userProfile?.role === 'admin'
        ? 'إدارة رابونا'
        : 'لاعب';
  const activeProfileLabel = userProfile?.role === 'academy'
    ? 'ملف الأكاديمية'
    : userProfile?.role === 'coach'
      ? 'ملفك التدريبي'
      : isAdmin
        ? 'ملف الإدارة'
        : 'ملفك الكروي';

  useEffect(() => {
    try {
      const savedStory = JSON.parse(localStorage.getItem(storyStorageKey) || 'null');
      setOwnStory(
        savedStory?.image && savedStory.expiresAt > Date.now()
          ? savedStory
          : null
      );
    } catch (error) {
      console.error('Unable to load story:', error);
      setOwnStory(null);
    }
  }, [storyStorageKey]);

  useEffect(() => {
    if (!authUser) {
      setStories([]);
      return;
    }

    const storiesQuery = query(
      collection(db, 'stories'),
      where('visibility', '==', 'public'),
      limit(25)
    );
    const unsubscribe = onSnapshot(
      storiesQuery,
      (snapshot) => {
        const now = Date.now();
        const remoteStories: StoryItem[] = snapshot.docs
          .map((storyDoc) => {
            const data = storyDoc.data();
            return {
              id: storyDoc.id,
              storyId: data.storyId || storyDoc.id,
              authorUid: data.authorUid || storyDoc.id,
              authorName: data.authorName || 'لاعب',
              authorPhoto: data.authorPhoto || '',
              image: data.image || '',
              textContent: data.textContent || '',
              contentType: (data.contentType === 'text' ? 'text' : 'photo') as 'photo' | 'text',
              createdAt: data.createdAt?.toDate?.()?.getTime() || 0,
              expiresAt: typeof data.expiresAtMs === 'number' ? data.expiresAtMs : undefined,
            };
          })
          .filter((story) =>
            (story.contentType === 'text' ? Boolean(story.textContent) : Boolean(story.image)) &&
            (!story.expiresAt || story.expiresAt > now)
          )
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

        setStories(remoteStories);
        const prefix = `rabona_story_seen_${authUser.uid}_`;
        const seen = new Set<string>();
        remoteStories.forEach((story) => {
          if (localStorage.getItem(`${prefix}${story.id}`) === '1') {
            seen.add(story.id);
          }
        });
        setSeenStoryIds(seen);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'stories');
      }
    );

    return () => unsubscribe();
  }, [authUser]);

  useEffect(() => {
    const storyId = activeStory?.storyId;
    const uid = authUser?.uid;
    if (!storyId || !uid || activeStory?.authorUid === uid) return;

    let cancelled = false;
    void getDoc(doc(db, 'stories', storyId, 'likes', uid))
      .then((likeSnapshot) => {
        if (!cancelled) {
          setStoryLikedMap((prev) => ({ ...prev, [storyId]: likeSnapshot.exists() }));
        }
      })
      .catch((error) => {
        console.error(`Unable to check Story like ${storyId}:`, error);
      });

    return () => {
      cancelled = true;
    };
  }, [activeStory?.storyId, activeStory?.authorUid, authUser?.uid]);

  const handleStoryUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    try {
      if (!file.type.startsWith('image/')) {
        setShareToast('يرجى اختيار صورة للستوري.');
        return;
      }
      let image = await compressImage(file, 720, 1280, 0.72);
      if (image.length > 700000) {
        image = await compressImage(file, 540, 960, 0.6);
      }
      if (image.length > 850000) {
        setShareToast('حجم الصورة كبير جداً، يرجى اختيار صورة أصغر.');
        return;
      }
      setStoryDraft(image);
    } catch (error) {
      console.error('Unable to upload story:', error);
      setShareToast('تعذر تجهيز الصورة، حاول مرة أخرى.');
    }
  };

  const publishStory = async () => {
    if (!storyDraft || isPublishingStory) return;
    const uid = authUser?.uid || userProfile?.uid;
    if (!uid) {
      setShareToast('يجب تسجيل الدخول لنشر الستوري.');
      return;
    }

    setIsPublishingStory(true);
    try {
      const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
      const safeAuthorPhoto = activePhoto.length <= 200000 ? activePhoto : '';
      const safeAuthorName = activeDisplayName.trim().slice(0, 100) || 'لاعب';
      await setDoc(doc(db, 'stories', uid), {
        id: uid,
        storyId: uid,
        authorUid: uid,
        authorName: safeAuthorName,
        authorPhoto: safeAuthorPhoto,
        contentType: 'photo',
        image: storyDraft,
        visibility: 'public',
        likesCount: 0,
        viewsCount: 0,
        expiresAtMs: expiresAt,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      const nextStory = { image: storyDraft, seen: false, expiresAt };
      localStorage.setItem(storyStorageKey, JSON.stringify(nextStory));
      setOwnStory(nextStory);
      setStoryDraft(null);
      setShareToast('تم نشر قصتك بنجاح!');
    } catch (error) {
      console.error('Unable to publish story:', error);
      setShareToast('تعذر نشر الستوري. حاول مرة أخرى.');
    } finally {
      setIsPublishingStory(false);
    }
  };

  const publishTextStory = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = textStoryInput.trim();
    const uid = authUser?.uid || userProfile?.uid;
    if (!text || !uid || isPublishingStory) return;

    try {
      setIsPublishingStory(true);
      const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
      const safeAuthorPhoto = activePhoto.length <= 200000 ? activePhoto : '';
      const safeAuthorName = activeDisplayName.trim().slice(0, 100) || 'لاعب';
      await setDoc(doc(db, 'stories', uid), {
        id: uid,
        storyId: uid,
        authorUid: uid,
        authorName: safeAuthorName,
        authorPhoto: safeAuthorPhoto,
        contentType: 'text',
        textContent: text.slice(0, 2000),
        visibility: 'public',
        likesCount: 0,
        viewsCount: 0,
        expiresAtMs: expiresAt,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setTextStoryInput('');
      setShowTextStoryModal(false);
      setShareToast('تم نشر القصة النصية بنجاح!');
    } catch (error) {
      console.error('Unable to publish text story:', error);
      setShareToast('تعذر نشر القصة النصية.');
    } finally {
      setIsPublishingStory(false);
    }
  };

  const markStorySeen = (story: StoryItem) => {
    const seenKey = `rabona_story_seen_${authUser?.uid || 'guest'}_${story.id}`;
    if (story.authorUid === authUser?.uid) {
      const seenStory = {
        image: story.image,
        seen: true,
        expiresAt: story.expiresAt || Date.now() + 24 * 60 * 60 * 1000,
      };
      localStorage.setItem(storyStorageKey, JSON.stringify(seenStory));
      setOwnStory(seenStory);
      return;
    }

    const alreadySeen = seenStoryIds.has(story.id) || localStorage.getItem(seenKey) === '1';
    localStorage.setItem(seenKey, '1');
    setSeenStoryIds((prev) => {
      if (prev.has(story.id)) return prev;
      const next = new Set(prev);
      next.add(story.id);
      return next;
    });
    if (alreadySeen || !authUser?.uid) return;

    const storyRef = doc(db, 'stories', story.storyId);
    const viewRef = doc(db, 'stories', story.storyId, 'views', authUser.uid);
    void runTransaction(db, async (transaction) => {
      const [storySnapshot, viewSnapshot] = await Promise.all([
        transaction.get(storyRef),
        transaction.get(viewRef),
      ]);
      if (!storySnapshot.exists() || viewSnapshot.exists()) return;
      transaction.set(viewRef, { uid: authUser.uid, createdAt: serverTimestamp() });
      transaction.update(storyRef, {
        viewsCount: (storySnapshot.data().viewsCount || 0) + 1,
        updatedAt: serverTimestamp(),
      });
    }).catch((error) => {
      console.error(`Unable to record Story view ${story.storyId}:`, error);
    });
  };

  const handleToggleStoryLike = async (story: StoryItem) => {
    if (!authUser?.uid) return;
    const isCurrentlyLiked = Boolean(storyLikedMap[story.storyId]);
    const nextLiked = !isCurrentlyLiked;
    setStoryLikedMap((prev) => ({ ...prev, [story.storyId]: nextLiked }));

    const storyRef = doc(db, 'stories', story.storyId);
    const likeRef = doc(db, 'stories', story.storyId, 'likes', authUser.uid);
    try {
      await runTransaction(db, async (transaction) => {
        const [storySnapshot, likeSnapshot] = await Promise.all([
          transaction.get(storyRef),
          transaction.get(likeRef),
        ]);
        if (!storySnapshot.exists()) return;
        const alreadyLiked = likeSnapshot.exists();
        if (alreadyLiked === nextLiked) return;

        transaction.update(storyRef, {
          likesCount: Math.max(0, (storySnapshot.data().likesCount || 0) + (nextLiked ? 1 : -1)),
          updatedAt: serverTimestamp(),
        });
        if (nextLiked) {
          transaction.set(likeRef, { uid: authUser.uid, createdAt: serverTimestamp() });
        } else {
          transaction.delete(likeRef);
        }
      });
    } catch (error) {
      setStoryLikedMap((prev) => ({ ...prev, [story.storyId]: isCurrentlyLiked }));
      console.error(`Unable to update Story like ${story.storyId}:`, error);
    }
  };

  const handleStoryClick = (story?: StoryItem) => {
    if (story) {
      markStorySeen(story);
      setActiveStory(story);
      return;
    }
    if (!ownStory) {
      onNavigate('profile');
      return;
    }
    const seenStory = { ...ownStory, seen: true };
    localStorage.setItem(storyStorageKey, JSON.stringify(seenStory));
    setOwnStory(seenStory);
  };

  const ownRemoteStory = stories.find(
    (story) => story.authorUid === authUser?.uid || story.authorUid === userProfile?.uid
  );
  const storyCards = [
    ...(ownRemoteStory
      ? [ownRemoteStory]
      : ownStory
        ? [{
            id: authUser?.uid || userProfile?.uid || 'guest',
            storyId: authUser?.uid || userProfile?.uid || 'guest',
            authorUid: authUser?.uid || userProfile?.uid || 'guest',
            authorName: activeDisplayName,
            authorPhoto: activePhoto,
            image: ownStory.image,
          }]
        : []),
    ...stories.filter((story) => story.authorUid !== (authUser?.uid || userProfile?.uid)),
  ];
  const ownStoryCard = storyCards.find(
    (story) => story.authorUid === (authUser?.uid || userProfile?.uid)
  );
  const activeStoryIndex = activeStory
    ? storyCards.findIndex((story) => story.id === activeStory.id)
    : -1;

  const moveStory = (direction: -1 | 1) => {
    const nextIndex = activeStoryIndex + direction;
    if (nextIndex < 0 || nextIndex >= storyCards.length) {
      setActiveStory(null);
      return;
    }
    const nextStory = storyCards[nextIndex];
    markStorySeen(nextStory);
    setActiveStory(nextStory);
  };

  useEffect(() => {
    if (!activeStory) return;
    const timer = window.setTimeout(() => moveStory(1), 10000);
    return () => window.clearTimeout(timer);
  }, [activeStory?.id, activeStoryIndex]);

  return (
    <div className="wrap-feed">
      <aside className="football-center" aria-label="المركز الكروي">
        <section className="football-widget">
          <header className="widget-heading">
            <div>
              <span className="widget-eyebrow">RABONA CENTER</span>
              <h2>المباريات</h2>
            </div>
            <span className="match-status unavailable">
              <i />
              لا توجد بيانات
            </span>
          </header>
          <div className="match-empty">
            <Icon name="ball" />
            <p>لا تتوفر بيانات موثوقة للمباريات المباشرة حالياً.</p>
          </div>
        </section>

        <section className="football-widget">
          <header className="widget-heading">
            <h2>الأكثر تفاعلاً</h2>
            <span className="widget-caption">في رابونا</span>
          </header>
          {trendingPosts.length > 0 ? (
            <div className="trending-list">
              {trendingPosts.map((post, index) => (
                <button
                  type="button"
                  className="trending-item"
                  key={post.id}
                  onClick={() => document.getElementById(`post-${post.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                >
                  <span className="trending-rank">{String(index + 1).padStart(2, '0')}</span>
                  <span className="trending-copy">
                    <strong>{post.n}</strong>
                    <span>{post.txt || 'شارك نتيجة أو صورة من الملعب'}</span>
                    <small>{post.likes + post.com} تفاعل</small>
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <p className="widget-empty">سيظهر المحتوى الرائج مع تفاعل المجتمع.</p>
          )}
        </section>

        <section className="football-widget">
          <header className="widget-heading">
            <h2>مواعيدك القادمة</h2>
          </header>
          <p className="widget-empty">راجع حجوزاتك ومواعيد تدريباتك.</p>
          <button type="button" className="widget-link" onClick={() => onNavigate('bookings')}>
            عرض المواعيد
            <Icon name="back" />
          </button>
        </section>

        {communityPlayers.length > 0 && (
          <section className="football-widget">
            <header className="widget-heading">
              <h2>لاعبون من المجتمع</h2>
            </header>
            <div className="community-player-list">
              {communityPlayers.map((player) => (
                <button
                  type="button"
                  className="community-player"
                  key={player.authorUid}
                  onClick={() => onNavigate('profile', { uid: player.authorUid })}
                >
                  <Avatar name={player.n} seed={player.s} size={38} img={player.authorPhoto} />
                  <span>
                    <strong>{player.n}</strong>
                    <small>لاعب</small>
                  </span>
                  <Icon name="back" />
                </button>
              ))}
            </div>
          </section>
        )}
      </aside>

      <main className="feed">
        <section className="story-panel">
          <header className="story-head">
            <h2>القصص</h2>
          </header>
          <div className="stories">
            <div className="story-tile story-tile-own">
              <button
                type="button"
                className="story-tile-button"
                onClick={() => ownStoryCard ? handleStoryClick(ownStoryCard) : storyUploadRef.current?.click()}
                aria-label={ownStoryCard ? 'مشاهدة قصتك' : 'إنشاء قصة'}
              >
                <div className="story-tile-photo">
                  {(ownStoryCard?.image || activePhoto) && (
                    <img src={ownStoryCard?.image || activePhoto} alt="" loading="lazy" decoding="async" />
                  )}
                  <Avatar name={activeDisplayName} seed={1} size={38} img={activePhoto} />
                </div>
                <span className="story-tile-name">{ownStoryCard ? 'قصتك' : 'إنشاء قصة'}</span>
              </button>
              <button
                type="button"
                className="story-tile-add"
                aria-label="إضافة قصة"
                onClick={() => storyUploadRef.current?.click()}
              >
                <Icon name="plus" />
              </button>
              <button
                type="button"
                className="story-tile-text"
                aria-label="إضافة قصة نصية"
                onClick={() => setShowTextStoryModal(true)}
              >
                Aa
              </button>
            </div>

            {storyCards
              .filter((story) => story.id !== ownStoryCard?.id)
              .map((story) => {
                const seen = seenStoryIds.has(story.id);
                return (
                  <button
                    type="button"
                    key={story.id}
                    onClick={() => handleStoryClick(story)}
                    className={`story-tile ${seen ? 'seen' : ''}`}
                    title={`مشاهدة ستوري ${story.authorName}`}
                  >
                    <div className="story-tile-photo">
                      {(story.image || story.authorPhoto) && (
                        <img src={story.image || story.authorPhoto} alt="" loading="lazy" decoding="async" />
                      )}
                    </div>
                    <span className="story-tile-avatar">
                      <Avatar name={story.authorName} seed={1} size={38} img={story.authorPhoto} />
                    </span>
                    <span className="story-tile-name">{story.authorName}</span>
                  </button>
                );
              })}

            <input ref={storyUploadRef} type="file" accept="image/*" onChange={handleStoryUpload} hidden />
          </div>
        </section>

        <nav className="feed-tabs" aria-label="تصفية المنشورات">
          {([
            ['for-you', 'لك'],
            ['following', 'المتابَعون'],
            ['players', 'اللاعبون'],
            ['academies', 'الأكاديميات'],
          ] as const).map(([filter, label]) => (
            <button
              type="button"
              key={filter}
              className={feedFilter === filter ? 'active' : ''}
              aria-pressed={feedFilter === filter}
              onClick={() => setFeedFilter(filter)}
            >
              {label}
            </button>
          ))}
        </nav>

        {activeStory && (
          <div
            className="story-viewer"
            role="dialog"
            aria-modal="true"
            onClick={(event) => {
              if (event.target === event.currentTarget) setActiveStory(null);
            }}
          >
            <div className="story-viewer-card">
              <div className="story-progress">
                {storyCards.map((story) => (
                  <span key={story.id} className={story.id === activeStory.id ? 'active' : ''} />
                ))}
              </div>
              <button type="button" className="story-close" onClick={() => setActiveStory(null)} aria-label="إغلاق الستوري">
                ×
              </button>
              <button type="button" className="story-nav story-nav-prev" onClick={() => moveStory(-1)} aria-label="الستوري السابقة">
                ‹
              </button>
              <button type="button" className="story-nav story-nav-next" onClick={() => moveStory(1)} aria-label="الستوري التالية">
                ›
              </button>
              <div className="story-viewer-head">
                <Avatar name={activeStory.authorName} seed={1} size={38} img={activeStory.authorPhoto} />
                <b>{activeStory.authorName}</b>
              </div>
              {activeStory.authorUid !== authUser?.uid && (
                <button
                  type="button"
                  className="story-publish"
                  onClick={() => void handleToggleStoryLike(activeStory)}
                  aria-label="تبديل إعجاب الستوري"
                  style={storyLikedMap[activeStory.storyId] ? { background: 'var(--white)', color: '#04170B' } : undefined}
                >
                  {storyLikedMap[activeStory.storyId] ? 'أعجبني' : 'إعجاب'}
                </button>
              )}
              {activeStory.contentType === 'text' ? (
                <div
                  className="story-viewer-image"
                  style={{
                    display: 'grid',
                    placeItems: 'center',
                    padding: '32px',
                    textAlign: 'center',
                    fontSize: '22px',
                    fontWeight: 700,
                    lineHeight: 1.7,
                    background: 'radial-gradient(circle at 50% 25%, #164b32, #050806 70%)',
                  }}
                >
                  {activeStory.textContent}
                </div>
              ) : (
                <img src={activeStory.image} alt={`ستوري ${activeStory.authorName}`} className="story-viewer-image" />
              )}
            </div>
          </div>
        )}

        {showTextStoryModal && (
          <div
            className="modal open"
            role="dialog"
            aria-modal="true"
            onClick={(event) => {
              if (event.target === event.currentTarget) setShowTextStoryModal(false);
            }}
          >
            <div className="sheet">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <h3 className="h">إضافة قصة نصية</h3>
                <button type="button" className="ib" onClick={() => setShowTextStoryModal(false)} aria-label="إغلاق">
                  <Icon name="x" />
                </button>
              </div>
              <form onSubmit={publishTextStory} style={{ display: 'grid', gap: 12 }}>
                <textarea
                  value={textStoryInput}
                  onChange={(event) => setTextStoryInput(event.target.value)}
                  placeholder="اكتب نص الستوري..."
                  maxLength={500}
                  rows={4}
                  autoFocus
                  style={{
                    width: '100%',
                    padding: '12px',
                    borderRadius: '12px',
                    background: 'var(--surface2)',
                    border: '1px solid var(--line)',
                    color: 'var(--white)',
                    resize: 'vertical',
                  }}
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => setShowTextStoryModal(false)}
                    style={{ flex: 1 }}
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    className="btn"
                    disabled={isPublishingStory || !textStoryInput.trim()}
                    style={{ flex: 1 }}
                  >
                    {isPublishingStory ? 'جاري النشر...' : 'نشر القصة'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {storyDraft && (
          <div className="story-editor-backdrop" role="dialog" aria-modal="true">
            <div className="story-editor">
              <div className="story-editor-top">
                <button type="button" onClick={() => setStoryDraft(null)} aria-label="إلغاء">
                  ×
                </button>
                <strong>معاينة الستوري</strong>
                <span>1/1</span>
              </div>
              <div className="story-editor-stage">
                <img src={storyDraft} alt="معاينة الستوري" />
                <div className="story-editor-badge">قصتك على رابونا</div>
              </div>
              <div className="story-editor-actions">
                <button type="button" className="story-change" onClick={() => storyUploadRef.current?.click()}>
                  تغيير الصورة
                </button>
                <button type="button" className="story-publish" onClick={publishStory} disabled={isPublishingStory}>
                  {isPublishingStory ? 'جاري النشر...' : 'نشر الستوري'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Composer box */}
        <div className="card composer">
          <button
            type="button"
            className="composer-avatar"
            onClick={() => onNavigate('profile')}
            style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }}
            title="عرض ملفي الشخصي"
          >
            <Avatar
              name={activeDisplayName}
              seed={1}
              size={44}
              img={activePhoto}
            />
          </button>
          <div className="composer-content">
            <button type="button" onClick={() => onNavigate('new-post')} className="fake">
              إيه أخبار الكورة؟
            </button>
          </div>
          <div className="composer-tools">
            <button type="button" onClick={() => onNavigate('new-post')}>
              <Icon name="camera" />
              <span>صورة / فيديو</span>
            </button>
            <button type="button" onClick={() => onNavigate('new-post')}>
              <Icon name="ball" />
              <span>نتيجة مباراة</span>
            </button>
          </div>
        </div>

        {/* Section title */}
        <div className="feed-section-head">
          <h2>{feedFilter === 'saved' ? 'المنشورات المحفوظة' : 'آخر المنشورات'}</h2>
          <span className="feed-post-count">{visiblePosts.length}</span>
        </div>

        {/* Posts list */}
        <div style={{ display: 'contents' }}>
          {visiblePosts.map((p) => (
            <article key={p.id} id={`post-${p.id}`} className="card post">
              {/* Post Header */}
              <div className="ph">
                <div
                  style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}
                  onClick={() => {
                    if (p.authorUid && p.authorUid !== authUser?.uid) {
                      onNavigate('profile', { uid: p.authorUid });
                    } else {
                      onNavigate('profile');
                    }
                  }}
                  title="عرض الملف الشخصي"
                >
                  <Avatar name={p.n} seed={p.s} size={44} isSquare={p.t === 'academy'} img={p.authorPhoto} />
                  <div>
                    <div className="n">
                      {p.n}
                      <span className={`tag ${p.t === 'player' ? 'pl' : ''}`}>
                        {p.t === 'academy' ? 'أكاديمية' : p.t === 'coach' ? 'مدرب' : 'لاعب'}
                      </span>
                    </div>
                    <div className="m">{p.time}</div>
                  </div>
                </div>
                <div style={{ position: 'relative' }}>
                  <button
                    type="button"
                    className="more ib"
                    aria-label="خيارات المنشور"
                    aria-expanded={openPostMenu === p.id}
                    onClick={() => setOpenPostMenu((current) => (current === p.id ? null : p.id))}
                  >
                    <Icon name="dots" />
                  </button>
                  {openPostMenu === p.id && (
                    <div
                      role="menu"
                      style={{
                        position: 'absolute',
                        top: '44px',
                        insetInlineEnd: 0,
                        zIndex: 5,
                        minWidth: '150px',
                        padding: '6px',
                        border: '1px solid var(--line)',
                        borderRadius: '12px',
                        background: 'var(--surface2)',
                        boxShadow: '0 10px 24px rgba(0,0,0,.35)',
                      }}
                    >
                      {p.authorUid && authUser?.uid === p.authorUid && (
                        <>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => handleStartEditingPost(p)}
                            style={{ display: 'block', width: '100%', padding: '10px', textAlign: 'right', color: 'var(--white)' }}
                          >
                            تعديل
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              handleDeletePost(p.id);
                            }}
                            style={{ display: 'block', width: '100%', padding: '10px', textAlign: 'right', color: 'var(--err)' }}
                          >
                            حذف
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => handleSavePost(p.id)}
                        style={{ display: 'block', width: '100%', padding: '10px', textAlign: 'right', color: 'var(--white)' }}
                      >
                        {savedPostSet.has(p.id) ? 'إزالة من المحفوظات' : 'حفظ'}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Post Text */}
              {editingPostId === p.id ? (
                <div style={{ display: 'grid', gap: '8px', marginBottom: '14px' }}>
                  <textarea
                    value={editingPostText}
                    onChange={(event) => setEditingPostText(event.target.value)}
                    maxLength={500}
                    rows={4}
                    autoFocus
                    style={{ width: '100%', padding: '10px', border: '1px solid var(--line)', borderRadius: '10px', background: 'var(--surface2)', resize: 'vertical' }}
                  />
                  <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-start' }}>
                    <button type="button" className="btn" onClick={() => handleSaveEditedPost(p)} disabled={isSavingPost}>
                      {isSavingPost ? 'جاري الحفظ...' : 'حفظ التعديل'}
                    </button>
                    <button type="button" className="btn ghost" onClick={() => setEditingPostId(null)}>
                      إلغاء
                    </button>
                  </div>
                </div>
              ) : (
                <p className="txt">{p.txt}</p>
              )}

              {/* Media */}
              {(p.media || p.score || p.badge) && (
                <div
                  className={`media pic ${p.media ? '' : 'score-only'}`}
                  onDoubleClick={() => handleDoubleClick(p.id)}
                >
                  {p.media && (
                  <img src={p.media} alt="" loading="lazy" decoding="async" />
                  )}

                  {/* Overlays */}
                  {p.badge && (
                    <span className={`over tl badge ${p.badge[2]}`}>
                      <Icon name={p.badge[0]} />
                      {p.badge[1]}
                    </span>
                  )}

                  {p.score && (
                    <div className="over br">
                      <div className="score">
                        {p.score[0]}
                        <em>–</em>
                        {p.score[1]}
                        <small>{p.score[2]}</small>
                      </div>
                      {p.who && <div className="who">{p.who}</div>}
                    </div>
                  )}

                  {/* Heart Pop on Double Tap */}
                  <div className={`pop ${poppingId === p.id ? 'go' : ''}`}>
                    <svg viewBox="0 0 24 24" style={{ fill: 'var(--green)', stroke: 'var(--green)' }}>
                      <path d="M12 20s-8-5-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 9c0 6-8 11-8 11z" />
                    </svg>
                  </div>
                </div>
              )}

              {/* Academy Offer Banner CTA */}
              {p.t === 'academy' && (
                <div className="cta">
                  <div className="pr">
                    <small>{p.free ? 'عرض خاص' : 'الاشتراك الشهري'}</small>
                    {p.free ? (
                      <span className="free">{p.free}</span>
                    ) : (
                      <span className="num">
                        {p.price}
                        <i>ج / شهر</i>
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('academy', { id: p.ai ?? 0 })}
                    className="btn"
                  >
                    اشترك الآن
                  </button>
                </div>
              )}

              {/* Like & Comments count stats */}
              {(p.likes > 0 || p.com > 0) && (
                <div className="stat">
                  {p.likes > 0 && (
                    <span
                      className="lk"
                      onClick={() => toggleLike(p.id)}
                      style={{ cursor: 'pointer' }}
                    >
                      {p.likes} إعجاب
                    </span>
                  )}
                  {p.com > 0 && (
                    <span
                      onClick={() => setActiveCommentPost(p)}
                      style={{ cursor: 'pointer' }}
                    >
                      {p.com} تعليق
                    </span>
                  )}
                </div>
              )}

              {/* Actions Bar */}
              <div className="act">
                <button
                  type="button"
                  onClick={() => toggleLike(p.id)}
                  className={p.isLiked ? 'on' : ''}
                  style={p.isLiked ? { color: 'var(--green)' } : {}}
                >
                  <Icon
                    name="heart"
                    style={p.isLiked ? { fill: 'var(--green)', stroke: 'var(--green)', color: 'var(--green)' } : {}}
                  />
                  {p.isLiked ? 'أعجبني' : 'إعجاب'}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveCommentPost(p)}
                >
                  <Icon name="chat" />
                  تعليق
                </button>
                <button
                  type="button"
                  onClick={() => setSharePost(p)}
                >
                  <Icon name="share" />
                  مشاركة
                </button>
              </div>
            </article>
          ))}

          {visiblePosts.length === 0 && (
            <section className="empty-feed">
              <div className="empty-feed-copy">
                <span className="empty-feed-icon"><Icon name="ball" /></span>
                <h3>
                  {feedFilter === 'saved'
                    ? 'لا توجد منشورات محفوظة'
                    : feedFilter === 'following'
                      ? 'لا توجد منشورات من الحسابات التي تتابعها'
                      : feedFilter === 'academies'
                        ? 'لا توجد منشورات أكاديميات حالياً'
                        : feedFilter === 'players'
                          ? 'لا توجد منشورات لاعبين حالياً'
                          : 'لسه مفيش منشورات'}
                </h3>
                <p>
                  {feedFilter === 'following'
                    ? 'تابع لاعبين وأكاديميات ليظهر محتواهم هنا.'
                    : feedFilter === 'saved'
                      ? 'احفظ أي منشور يعجبك لتعود إليه لاحقاً.'
                      : 'اكتشف الأكاديميات الرياضية أو شارك أول منشور لك في رابونا.'}
                </p>
                <div className="empty-feed-actions">
                  {feedFilter !== 'saved' && (
                    <button type="button" className="empty-feed-action" onClick={() => onNavigate('academies')}>
                      <Icon name="cap" />
                      <span>اكتشف الأكاديميات</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="empty-feed-action secondary"
                    onClick={() => feedFilter === 'saved' ? setFeedFilter('for-you') : onNavigate('new-post')}
                  >
                    {feedFilter === 'saved' ? 'العودة للخلاصة' : <><Icon name="plus" /><span>اكتب أول منشور</span></>}
                  </button>
                </div>
              </div>
            </section>
          )}
        </div>
      </main>

      <aside className="community-sidebar" aria-label="عالمك الكروي">
        <button type="button" className="community-profile" onClick={() => onNavigate('profile')}>
          <Avatar name={activeDisplayName} seed={1} size={50} img={activePhoto} />
          <span className="community-profile-copy">
            <strong>{activeDisplayName}</strong>
            <small>{activeRoleLabel}</small>
          </span>
          <span className="community-profile-action">ملفي <Icon name="back" /></span>
        </button>

        <section className="community-widget">
          <h2>عالمك الكروي</h2>
          <button type="button" className="community-link" onClick={() => onNavigate('profile')}>
            <Icon name={userProfile?.role === 'academy' ? 'cap' : userProfile?.role === 'coach' ? 'coach' : isAdmin ? 'whistle' : 'playerBall'} />
            <span>{activeProfileLabel}</span>
            <Icon name="back" />
          </button>
          {isAcademyOwner && (
            <button type="button" className="community-link" onClick={() => onNavigate('admin')}>
              <Icon name="cap" />
              <span>إدارة الأكاديمية</span>
              <Icon name="back" />
            </button>
          )}
          {isAdmin && !isAcademyOwner && (
            <button type="button" className="community-link" onClick={() => onNavigate('admin')}>
              <Icon name="whistle" />
              <span>لوحة الإدارة</span>
              <Icon name="back" />
            </button>
          )}
          <button type="button" className="community-link" onClick={() => onNavigate('academies')}>
            <Icon name="cap" />
            <span>اكتشف الأكاديميات</span>
            <Icon name="back" />
          </button>
          <button type="button" className="community-link" onClick={() => onNavigate('bookings')}>
            <Icon name="cal" />
            <span>مواعيدي</span>
            <Icon name="back" />
          </button>
          <button
            type="button"
            className={`community-link ${feedFilter === 'saved' ? 'active' : ''}`}
            aria-pressed={feedFilter === 'saved'}
            onClick={() => setFeedFilter('saved')}
          >
            <Icon name="rec" />
            <span>المنشورات المحفوظة</span>
            {savedPostIds.length > 0 && <small>{savedPostIds.length}</small>}
          </button>
          <button type="button" className="community-link" onClick={() => onNavigate('settings')}>
            <Icon name="gear" />
            <span>الإعدادات</span>
            <Icon name="back" />
          </button>
        </section>

        <p className="community-footnote">RABONA · FEEL THE GAME</p>
      </aside>

      {/* ── Comments Modal ── */}
      {activeCommentPost && (
        <div
          className="modal open"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveCommentPost(null);
          }}
        >
          <div className="sheet" style={{ maxWidth: '520px', maxHeight: '85vh', display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', borderBottom: '1px solid var(--line)', paddingBottom: '10px' }}>
              <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 800 }}>
                تعليقات منشور {activeCommentPost.n}
              </h3>
              <button
                type="button"
                onClick={() => setActiveCommentPost(null)}
                style={{ background: 'none', border: 0, color: 'var(--muted)', fontSize: '24px', cursor: 'pointer', lineHeight: 1 }}
              >
                ×
              </button>
            </div>

            {/* Post Excerpt */}
            <div style={{ background: 'var(--surface2)', padding: '10px 14px', borderRadius: '12px', marginBottom: '14px', fontSize: '13.5px', color: 'var(--white)' }}>
              <b>{activeCommentPost.n}: </b>
              <span style={{ color: 'var(--muted)' }}>
                {activeCommentPost.txt.length > 80
                  ? activeCommentPost.txt.substring(0, 80) + '...'
                  : activeCommentPost.txt}
              </span>
            </div>

            {/* Comments List */}
            <div style={{ flex: 1, overflowY: 'auto', minHeight: '160px', maxHeight: '320px', paddingRight: '4px', marginBottom: '14px' }}>
              {(commentsMap[String(activeCommentPost.id)] || []).length > 0 ? (
                (commentsMap[String(activeCommentPost.id)] || []).map((com) => (
                  <div key={com.id} style={{ display: 'flex', gap: '10px', marginBottom: '12px', alignItems: 'flex-start' }}>
                    <div
                      onClick={() => {
                        setActiveCommentPost(null);
                        if (com.authorUid && com.authorUid !== authUser?.uid) {
                          onNavigate('profile', { uid: com.authorUid });
                        } else {
                          onNavigate('profile');
                        }
                      }}
                      style={{ cursor: 'pointer' }}
                      title="عرض الملف الشخصي"
                    >
                      <Avatar name={com.authorName} seed={1} size={36} img={com.authorPhoto} />
                    </div>
                    <div style={{ flex: 1, background: 'var(--surface2)', borderRadius: '12px', padding: '8px 12px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '3px' }}>
                        <b
                          onClick={() => {
                            setActiveCommentPost(null);
                            if (com.authorUid && com.authorUid !== authUser?.uid) {
                              onNavigate('profile', { uid: com.authorUid });
                            } else {
                              onNavigate('profile');
                            }
                          }}
                          style={{ fontSize: '13px', cursor: 'pointer', color: 'var(--white)' }}
                        >
                          {com.authorName}
                        </b>
                        <small style={{ fontSize: '11px', color: 'var(--muted)' }}>{com.createdAt}</small>
                      </div>
                      <p style={{ margin: 0, fontSize: '13.5px', lineHeight: 1.5 }}>{com.text}</p>
                    </div>
                  </div>
                ))
              ) : (
                <div style={{ textAlign: 'center', padding: '36px 0', color: 'var(--muted)', fontSize: '13.5px' }}>
                  كن أول من يكتب تعليقاً على هذا المنشور!
                </div>
              )}
            </div>

            {/* Add Comment Input Form */}
            <form onSubmit={handleAddComment} style={{ display: 'flex', gap: '8px', alignItems: 'center', borderTop: '1px solid var(--line)', paddingTop: '12px' }}>
              <div
                onClick={() => {
                  setActiveCommentPost(null);
                  onNavigate('profile');
                }}
                style={{ cursor: 'pointer', flexShrink: 0 }}
                title="عرض بروفايلي"
              >
                <Avatar
                  name={activeDisplayName}
                  seed={1}
                  size={36}
                  img={activePhoto}
                />
              </div>
              <input
                type="text"
                placeholder="اكتب تعليقك..."
                value={newCommentText}
                onChange={(e) => setNewCommentText(e.target.value)}
                style={{
                  flex: 1,
                  height: '42px',
                  borderRadius: '12px',
                  background: 'var(--surface2)',
                  border: '1px solid var(--line)',
                  padding: '0 14px',
                  color: 'var(--white)',
                  fontSize: '13.5px',
                  outline: 'none',
                }}
              />
              <button
                type="submit"
                disabled={!newCommentText.trim() || isSubmittingComment}
                style={{
                  height: '42px',
                  padding: '0 16px',
                  borderRadius: '12px',
                  background: 'var(--green)',
                  color: '#04170B',
                  fontWeight: 800,
                  fontSize: '13.5px',
                  border: 0,
                  cursor: newCommentText.trim() ? 'pointer' : 'default',
                  opacity: newCommentText.trim() ? 1 : 0.5,
                }}
              >
                إرسال
              </button>
            </form>
          </div>
        </div>
      )}

      {/* ── Facebook-Style Share Modal ── */}
      {sharePost && (
        <div
          className="modal open"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSharePost(null);
          }}
        >
          <div className="sheet" style={{ maxWidth: '420px', padding: '20px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', borderBottom: '1px solid var(--line)', paddingBottom: '10px' }}>
              <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 800 }}>مشاركة المنشور</h3>
              <button
                type="button"
                onClick={() => setSharePost(null)}
                style={{ background: 'none', border: 0, color: 'var(--muted)', fontSize: '24px', cursor: 'pointer', lineHeight: 1 }}
              >
                ×
              </button>
            </div>

            {/* Post preview pill */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'var(--surface2)', padding: '10px 14px', borderRadius: '12px', marginBottom: '16px' }}>
              <Avatar name={sharePost.n} seed={sharePost.s} size={40} img={sharePost.authorPhoto} />
              <div style={{ overflow: 'hidden' }}>
                <b style={{ fontSize: '13.5px', display: 'block' }}>{sharePost.n}</b>
                <span style={{ fontSize: '12px', color: 'var(--muted)', whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', display: 'block' }}>
                  {sharePost.txt}
                </span>
              </div>
            </div>

            {shareFeedback && (
              <div style={{ background: 'rgba(0, 200, 83, 0.15)', color: 'var(--green)', border: '1px solid var(--green)', borderRadius: '10px', padding: '10px', textAlign: 'center', fontSize: '13.5px', fontWeight: 700, marginBottom: '14px' }}>
                {shareFeedback}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {/* Option 1: Repost on Rabona */}
              <button
                type="button"
                onClick={() => handleRepostOnRabona(sharePost)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                  width: '100%',
                  padding: '12px 14px',
                  borderRadius: '12px',
                  background: 'var(--surface2)',
                  border: '1px solid var(--line)',
                  color: 'var(--white)',
                  fontSize: '14px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  textAlign: 'right',
                }}
              >
                <div style={{ width: 34, height: 34, borderRadius: '50%', background: 'rgba(0, 200, 83, 0.15)', color: 'var(--green)', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
                  <Icon name="share" style={{ width: 18, height: 18 }} />
                </div>
                <div>
                  <div style={{ color: 'var(--white)' }}>مشاركة كمنشور على صفحتي</div>
                  <small style={{ color: 'var(--muted)', fontSize: '12px' }}>إعادة نشر المحتوى في الفيد لمتابعيك</small>
                </div>
              </button>

              {/* Option 2: WhatsApp */}
              <button
                type="button"
                onClick={() => handleShareWhatsApp(sharePost)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                  width: '100%',
                  padding: '12px 14px',
                  borderRadius: '12px',
                  background: 'var(--surface2)',
                  border: '1px solid var(--line)',
                  color: 'var(--white)',
                  fontSize: '14px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  textAlign: 'right',
                }}
              >
                <div style={{ width: 34, height: 34, borderRadius: '50%', background: '#25D36622', color: '#25D366', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946.003-6.556 5.338-11.891 11.893-11.891 3.181.001 6.167 1.24 8.413 3.488 2.245 2.248 3.481 5.236 3.48 8.414-.003 6.557-5.338 11.892-11.893 11.892-1.99-.001-3.951-.5-5.688-1.448l-5.805 1.524zm6.299-3.818c1.558.924 3.328 1.411 5.539 1.412 5.449 0 9.882-4.434 9.885-9.884.002-2.64-1.026-5.122-2.894-6.99-1.868-1.869-4.35-2.895-6.992-2.896-5.45 0-9.883 4.434-9.886 9.884-.001 1.954.57 3.86 1.65 5.5l-.364 1.332 1.442-.378 1.62.92z"/>
                  </svg>
                </div>
                <div>
                  <div style={{ color: 'var(--white)' }}>إرسال عبر واتساب (WhatsApp)</div>
                  <small style={{ color: 'var(--muted)', fontSize: '12px' }}>مشاركة عبر محادثات أو مجموعات واتساب</small>
                </div>
              </button>

              {/* Option 3: Copy Link */}
              <button
                type="button"
                onClick={handleCopyPostLink}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                  width: '100%',
                  padding: '12px 14px',
                  borderRadius: '12px',
                  background: 'var(--surface2)',
                  border: '1px solid var(--line)',
                  color: 'var(--white)',
                  fontSize: '14px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  textAlign: 'right',
                }}
              >
                <div style={{ width: 34, height: 34, borderRadius: '50%', background: 'var(--surface)', color: 'var(--white)', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
                  <Icon name="rec" style={{ width: 18, height: 18 }} />
                </div>
                <div>
                  <div style={{ color: 'var(--white)' }}>نسخ الرابط</div>
                  <small style={{ color: 'var(--muted)', fontSize: '12px' }}>نسخ رابط المنشور للمشاركة في أي مكان</small>
                </div>
              </button>

              {/* Option 4: Native apps share */}
              {'share' in navigator && (
                <button
                  type="button"
                  onClick={() => handleNativeShare(sharePost)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '12px',
                    width: '100%',
                    padding: '12px 14px',
                    borderRadius: '12px',
                    background: 'var(--surface2)',
                    border: '1px solid var(--line)',
                    color: 'var(--white)',
                    fontSize: '14px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    textAlign: 'right',
                  }}
                >
                  <div style={{ width: 34, height: 34, borderRadius: '50%', background: 'var(--surface)', color: 'var(--white)', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
                    <Icon name="dots" style={{ width: 18, height: 18 }} />
                  </div>
                  <div>
                    <div style={{ color: 'var(--white)' }}>تطبيقات أخرى</div>
                    <small style={{ color: 'var(--muted)', fontSize: '12px' }}>مشاركة عبر تليجرام، ماسنجر، وتطبيقات أخرى</small>
                  </div>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className={`toast ${shareToast ? 'show' : ''}`} role="status" aria-live="polite">
        {shareToast}
      </div>
    </div>
  );
}
