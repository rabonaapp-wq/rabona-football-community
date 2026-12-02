import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import {
  User as FirebaseUser,
  signInWithPopup,
  signOut as fbSignOut,
  onAuthStateChanged,
  deleteUser,
  reauthenticateWithPopup,
} from 'firebase/auth';
import { auth, getFirebaseDb, googleProvider } from '../lib/firebase';
import { handleFirestoreError, OperationType } from '../lib/firestoreErrors';

export type UserRole = 'player' | 'coach' | 'academy' | 'admin';

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  cardPhotoURL?: string;
  coverURL?: string;
  bio?: string;
  role?: UserRole;
  isRegistered?: boolean;
  playerData?: any;
  coachData?: any;
  academyData?: any;
  hasAcademy?: boolean;
}

export type ActiveAccount = 'personal' | 'academy';

interface AuthContextType {
  currentUser: FirebaseUser | null;
  userProfile: UserProfile | null;
  isAdmin: boolean;
  isAcademyOwner: boolean;
  activeAccount: ActiveAccount;
  switchAccount: (account: ActiveAccount) => void;
  loading: boolean;
  isNewUser: boolean;
  signInWithGoogle: () => Promise<UserProfile | null>;
  signOut: () => Promise<void>;
  registerProfile: (role: UserRole, details: any) => Promise<void>;
  updateUserMedia: (photoURL?: string, coverURL?: string, bio?: string) => Promise<void>;
  updatePlayerCardPhoto: (cardPhotoURL: string) => Promise<boolean>;
  deleteAccount: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  currentUser: null,
  userProfile: null,
  isAdmin: false,
  isAcademyOwner: false,
  activeAccount: 'personal',
  switchAccount: () => {},
  loading: true,
  isNewUser: false,
  signInWithGoogle: async () => null,
  signOut: async () => {},
  registerProfile: async () => {},
  updateUserMedia: async () => {},
  updatePlayerCardPhoto: async () => false,
  deleteAccount: async () => {},
  refreshProfile: async () => {},
});

async function loadFirestoreServices() {
  const [firestore, { db }] = await Promise.all([
    import('firebase/firestore'),
    import('../lib/firebaseDb'),
  ]);
  return { firestore, db };
}

function readCachedUserProfile(): UserProfile | null {
  try {
    const s = localStorage.getItem('rabona_user');
    return s ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [currentUser, setCurrentUser] = useState<FirebaseUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(readCachedUserProfile);
  const pendingProfileFetches = useRef(new Map<string, Promise<UserProfile | null>>());
  const [loading, setLoading] = useState(true);
  const [isNewUser, setIsNewUser] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isAcademyOwner, setIsAcademyOwner] = useState(false);
  const [activeAccount, setActiveAccountState] = useState<ActiveAccount>(() => (
    localStorage.getItem('rabona_active_account') === 'academy' ? 'academy' : 'personal'
  ));
  const activeAccountRef = useRef<ActiveAccount>(activeAccount);

  const switchAccount = (account: ActiveAccount) => {
    const nextAccount = account === 'academy' && !isAcademyOwner ? 'personal' : account;
    activeAccountRef.current = nextAccount;
    setActiveAccountState(nextAccount);
    localStorage.setItem('rabona_active_account', nextAccount);
  };

  const fetchProfile = (user: FirebaseUser, syncPublicProfile = true): Promise<UserProfile | null> => {
    const requestKey = `${user.uid}:${syncPublicProfile}`;
    const pendingRequest = pendingProfileFetches.current.get(requestKey);
    if (pendingRequest) return pendingRequest;

    const request = (async (): Promise<UserProfile | null> => {
      let phase = 'loading profile services';
      try {
        const { firestore, db } = await loadFirestoreServices();
        const { doc, getDoc, setDoc, serverTimestamp } = firestore;
        phase = 'reading authentication token and profile documents';
        const [token, snap, academySnapshot] = await Promise.all([
          user.getIdTokenResult(),
          getDoc(doc(db, 'users', user.uid)),
          getDoc(doc(db, 'academies', user.uid)),
        ]);

        const ownsAcademy = academySnapshot.exists() && academySnapshot.data().ownerUid === user.uid;
        setIsAcademyOwner(ownsAcademy);
        if (!academySnapshot.exists() && activeAccountRef.current === 'academy') {
          activeAccountRef.current = 'personal';
          setActiveAccountState('personal');
          localStorage.setItem('rabona_active_account', 'personal');
        }

        const role = snap.exists() ? snap.data()?.role : null;
        phase = 'loading role and admin permissions';
        const [adminSnapshot, roleSnapshot] = await Promise.all([
          token.claims.admin === true
            ? Promise.resolve(null)
            : getDoc(doc(db, 'admins', user.uid)).catch((error) => {
                console.warn('Unable to verify the admin document; using token claims only.', error);
                return null;
              }),
          role === 'player'
            ? getDoc(doc(db, 'players', user.uid))
            : role === 'coach'
              ? getDoc(doc(db, 'coaches', user.uid))
              : role === 'academy'
                ? Promise.resolve(academySnapshot)
                : Promise.resolve(null),
        ]);

        const adminDocumentExists = Boolean(adminSnapshot?.exists());
        setIsAdmin(token.claims.admin === true || adminDocumentExists);

        if (snap.exists()) {
          const data = snap.data();
          const roleData = roleSnapshot?.exists() ? roleSnapshot.data() : null;
          const academyData = academySnapshot.exists() ? academySnapshot.data() : undefined;

          const profile: UserProfile = {
            uid: user.uid,
            email: user.email || '',
            displayName: data.displayName || user.displayName || 'لاعب',
            photoURL: data.photoURL || user.photoURL || '',
            cardPhotoURL: data.cardPhotoURL || roleData?.cardPhotoURL || '',
            coverURL: data.coverURL || '',
            bio: data.bio || '',
            role: data.role,
            isRegistered: true,
            playerData: data.role === 'player' ? roleData : undefined,
            coachData: data.role === 'coach' ? roleData : undefined,
            academyData: academyData || (data.role === 'academy' ? roleData : undefined),
            hasAcademy: Boolean(academyData),
          };

          setUserProfile(profile);
          setIsNewUser(false);
          if (syncPublicProfile) {
            void setDoc(doc(db, 'publicProfiles', user.uid), {
              uid: user.uid,
              displayName: profile.displayName,
              photoURL: profile.photoURL || '',
              coverURL: profile.coverURL || '',
              bio: profile.bio || '',
              role: profile.role || 'player',
              updatedAt: serverTimestamp(),
            }, { merge: true }).catch((error: unknown) => {
              console.warn('Unable to sync the public profile projection; the signed-in profile remains available.', error);
            });
          }
          const cachePayload = {
            ...profile,
            firstName: roleData?.firstName || profile.displayName.split(' ')[0] || 'لاعب',
            lastName: roleData?.lastName || profile.displayName.split(' ')[1] || '',
            type: data.role,
            position: roleData?.position || 'لاعب',
            foot: roleData?.foot || '',
            number: roleData?.number || '',
            photo: data.photoURL || user.photoURL || '',
            cardPhotoURL: profile.cardPhotoURL || '',
            cover: data.coverURL || '',
            bio: data.bio || roleData?.bio || '',
            academyName: academyData?.name || roleData?.name || profile.displayName,
            address: {
              governorate: roleData?.governorate || '',
              city: roleData?.city || '',
            },
          };
          try {
            localStorage.setItem('rabona_user', JSON.stringify(cachePayload));
          } catch {
            try {
              localStorage.setItem('rabona_user', JSON.stringify({ ...cachePayload, cover: '', coverURL: '' }));
            } catch {}
          }
          return profile;
        }

        const draftProfile: UserProfile = {
          uid: user.uid,
          email: user.email || '',
          displayName: user.displayName || '',
          photoURL: user.photoURL || '',
          isRegistered: false,
          hasAcademy: academySnapshot.exists(),
        };
        setUserProfile(draftProfile);
        setIsNewUser(true);
        return draftProfile;
      } catch (error) {
        console.error(`Error fetching user profile while ${phase}:`, error);
        return null;
      }
    })();

    pendingProfileFetches.current.set(requestKey, request);
    const clearPendingRequest = () => {
      if (pendingProfileFetches.current.get(requestKey) === request) {
        pendingProfileFetches.current.delete(requestKey);
      }
    };
    void request.then(clearPendingRequest, clearPendingRequest);
    return request;
  };

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      setCurrentUser(user);
      if (user) {
        const cached = readCachedUserProfile();
        if (cached && cached.uid === user.uid && cached.isRegistered) {
          setUserProfile(cached);
          setIsNewUser(false);
          setIsAcademyOwner(Boolean(cached.hasAcademy));
          setLoading(false);
          void fetchProfile(user);
          return;
        }
        setUserProfile(null);
        setIsNewUser(false);
        setIsAdmin(false);
        setIsAcademyOwner(false);
        await fetchProfile(user);
      } else {
        setUserProfile(null);
        setIsNewUser(false);
        setIsAdmin(false);
        setIsAcademyOwner(false);
        switchAccount('personal');
        localStorage.removeItem('rabona_user');
      }
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  const signInWithGoogle = async (): Promise<UserProfile | null> => {
    try {
      const result = await signInWithPopup(auth, googleProvider);
      if (result.user) {
        setCurrentUser(result.user);
        const profile = await fetchProfile(result.user);
        return profile;
      }
      return null;
    } catch (error) {
      console.error('Google Sign-In Error:', error);
      throw error;
    }
  };

  const signOut = async () => {
    try {
      await fbSignOut(auth);
      setCurrentUser(null);
      setUserProfile(null);
      setIsNewUser(false);
      setIsAdmin(false);
      setIsAcademyOwner(false);
      switchAccount('personal');
      localStorage.removeItem('rabona_user');
    } catch (error) {
      console.error('Sign Out Error:', error);
    }
  };

  const registerProfile = async (role: UserRole, details: any) => {
    if (!auth.currentUser) {
      throw new Error('User must be signed in with Google first.');
    }
    if (role !== 'player' && role !== 'coach' && role !== 'academy') {
      throw new Error('Unsupported registration role.');
    }
    const user = auth.currentUser;
    const uid = user.uid;
    const { firestore, db } = await loadFirestoreServices();
    const { doc, getDoc, setDoc, serverTimestamp, writeBatch } = firestore;
    const userRef = doc(db, 'users', uid);
    const existing = await getDoc(userRef);
    const existingData = existing.exists() ? existing.data() : null;
    const existingAcademy = role === 'academy'
      ? await getDoc(doc(db, 'academies', uid))
      : null;
    const existingAcademyData = existingAcademy?.exists() ? existingAcademy.data() : null;
    const profileRole = role === 'academy' && existingData?.role
      ? existingData.role
      : role;
    const displayName = details.name
      || `${details.firstName || ''} ${details.lastName || ''}`.trim()
      || user.displayName
      || 'لاعب';
    const batch = writeBatch(db);

    batch.set(userRef, {
      uid,
      email: user.email || '',
      displayName,
      photoURL: details.photoURL || user.photoURL || '',
      coverURL: details.coverURL || '',
      bio: details.bio || '',
      role: profileRole,
      createdAt: existingData?.createdAt || serverTimestamp(),
      updatedAt: serverTimestamp(),
    }, { merge: true });
    batch.set(doc(db, 'publicProfiles', uid), {
      uid,
      displayName,
      photoURL: details.photoURL || user.photoURL || '',
      coverURL: details.coverURL || '',
      bio: details.bio || '',
      role: profileRole,
      updatedAt: serverTimestamp(),
    });

    if (role === 'player') {
      batch.set(doc(db, 'players', uid), {
        uid,
        firstName: details.firstName || '',
        lastName: details.lastName || '',
        dob: details.dob || '',
        foot: details.foot || '',
        position: details.position || '',
        governorate: details.governorate || '',
        city: details.city || '',
        address: details.address || '',
        number: details.number || '10',
        matches: 0,
        goals: 0,
        assists: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (role === 'coach') {
      batch.set(doc(db, 'coaches', uid), {
        uid,
        firstName: details.firstName || '',
        lastName: details.lastName || '',
        title: details.title || 'مدرب معتمد',
        experienceYears: details.experienceYears || 0,
        specialties: details.specialties || [],
        license: details.license || '',
        governorate: details.governorate || '',
        city: details.city || '',
        venues: details.venues || '',
        plans: details.plans || [],
        ageMin: details.ageMin || 6,
        ageMax: details.ageMax || 18,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.set(doc(db, 'academies', uid), {
        id: uid,
        ownerUid: uid,
        name: details.name || '',
        photoURL: details.photoURL || user.photoURL || '',
        coverURL: details.coverURL || '',
        bio: details.bio || '',
        governorate: details.governorate || '',
        city: details.city || '',
        address: details.address || '',
        mapUrl: details.mapUrl || '',
        price: details.price || 800,
        spots: 20,
        cap: 25,
        minAge: details.ageMin || 6,
        maxAge: details.ageMax || 18,
        rate: existingAcademyData?.rate ?? 5,
        reviewsCount: existingAcademyData?.reviewsCount ?? 0,
        categories: details.features || [],
        plans: details.plans || [],
        formerPlayers: details.formerPlayers || [],
        createdAt: existingAcademyData?.createdAt || serverTimestamp(),
        updatedAt: serverTimestamp(),
      }, { merge: Boolean(existingAcademyData) });
    }

    await batch.commit();
    await fetchProfile(user, false);

    /*
    const user = auth.currentUser;
    const uid = user.uid;
    const token = await user.getIdTokenResult(true);
    const hasAdminClaim = token.claims.admin === true;
    const operations: RegistrationOperation[] = [];

    try {
      // 1. Create User root doc
      const userRef = doc(db, 'users', uid);
      const existingUserSnapshot = await getDoc(userRef);
      const existingUser = existingUserSnapshot.exists() ? existingUserSnapshot.data() : null;
      if (existingUser?.role && existingUser.role !== role && !hasAdminClaim) {
        console.error('Registration blocked: role change requires a trusted admin claim.', {
          uid,
          existingRole: existingUser.role,
          requestedRole: role,
          hasAdminClaim,
        });
        throw new Error(REGISTRATION_SUPER_ADMIN_CLAIM_REQUIRED);
      }
      const batch = writeBatch(db);
      const queueSet = (
        action: RegistrationOperation['action'],
        path: string,
        reference: ReturnType<typeof doc>,
        data: Record<string, unknown>,
        merge = false
      ) => {
        operations.push({ action, path });
        if (merge) {
          batch.set(reference, data, { merge: true });
        } else {
          batch.set(reference, data);
        }
      };
      if (hasAdminClaim && existingUser?.role && existingUser.role !== role) {
        const previousRoleCollection =
          existingUser.role === 'player'
            ? 'players'
            : existingUser.role === 'coach'
              ? 'coaches'
              : existingUser.role === 'academy'
                ? 'academies'
                : null;
        if (previousRoleCollection) {
          operations.unshift({ action: 'delete', path: `${previousRoleCollection}/${uid}` });
          batch.delete(doc(db, previousRoleCollection, uid));
        }
      }
      queueSet(existingUserSnapshot.exists() ? 'update' : 'create', `users/${uid}`, userRef, {
        uid,
        email: user.email || '',
        displayName: details.name || `${details.firstName || ''} ${details.lastName || ''}`.trim() || user.displayName || 'لاعب',
        photoURL: details.photoURL || user.photoURL || '',
        coverURL: details.coverURL || '',
        bio: details.bio || '',
        role,
        createdAt: existingUser?.createdAt || serverTimestamp(),
        updatedAt: serverTimestamp(),
      }, true);
      queueSet('write', `publicProfiles/${uid}`, doc(db, 'publicProfiles', uid), {
        uid,
        displayName: details.name || `${details.firstName || ''} ${details.lastName || ''}`.trim() || user.displayName || 'لاعب',
        photoURL: details.photoURL || user.photoURL || '',
        coverURL: details.coverURL || '',
        bio: details.bio || '',
        role,
        updatedAt: serverTimestamp(),
      });
      let academyCacheItem: Record<string, unknown> | null = null;

      // 2. Create Role specific doc
      if (role === 'player') {
        const playerRef = doc(db, 'players', uid);
        queueSet('write', `players/${uid}`, playerRef, {
          uid,
          firstName: details.firstName || '',
          lastName: details.lastName || '',
          dob: details.dob || '',
          foot: details.foot || '',
          position: details.position || '',
          governorate: details.governorate || '',
          city: details.city || '',
          address: details.address || '',
          number: details.number || '10',
          matches: 0,
          goals: 0,
          assists: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else if (role === 'coach') {
        const coachRef = doc(db, 'coaches', uid);
        queueSet('write', `coaches/${uid}`, coachRef, {
          uid,
          firstName: details.firstName || '',
          lastName: details.lastName || '',
          title: details.title || 'مدرب معتمد',
          experienceYears: details.experienceYears || 0,
          specialties: details.specialties || [],
          license: details.license || '',
          governorate: details.governorate || '',
          city: details.city || '',
          venues: details.venues || '',
          plans: details.plans || [],
          ageMin: details.ageMin || 6,
          ageMax: details.ageMax || 18,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else if (role === 'academy') {
        const academyRef = doc(db, 'academies', uid);
        queueSet('write', `academies/${uid}`, academyRef, {
          id: uid,
          ownerUid: uid,
          name: details.name || '',
          photoURL: details.photoURL || user.photoURL || '',
          coverURL: details.coverURL || '',
          bio: details.bio || '',
          governorate: details.governorate || '',
          city: details.city || '',
          address: details.address || '',
          mapUrl: details.mapUrl || '',
          price: details.price || (details.plans?.[0]?.price ? Number(details.plans[0].price) : 800),
          spots: 20,
          cap: 25,
          minAge: details.ageMin || 6,
          maxAge: details.ageMax || 18,
          rate: 5,
          reviewsCount: 0,
          categories: details.features || [],
          plans: details.plans || [],
          formerPlayers: details.formerPlayers || [],
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        academyCacheItem = {
            id: uid,
            n: details.name || '',
            logo: details.photoURL || user.photoURL || '',
            cover: details.coverURL || '',
            bio: details.bio || '',
            area: [details.governorate, details.city].filter(Boolean).join(' - '),
            address: details.address || '',
            rate: 5,
            reviews: 0,
            min: details.ageMin || 6,
            max: details.ageMax || 18,
            players: 0,
            price: details.price || (details.plans?.[0]?.price ? Number(details.plans[0].price) : 800),
            spots: 20,
            cap: 25,
            categories: details.features || [],
          };
      } else {
        throw new Error('Unsupported registration role.');
      }

      await batch.commit();
      if (academyCacheItem) {
        try {
          const cachedAcademies = JSON.parse(localStorage.getItem('rabona_academies') || '[]');
          const withoutCurrent = Array.isArray(cachedAcademies)
            ? cachedAcademies.filter((academy: any) => academy.id !== uid)
            : [];
          localStorage.setItem('rabona_academies', JSON.stringify([academyCacheItem, ...withoutCurrent]));
        } catch (cacheError) {
          console.warn('Unable to cache academy listing:', cacheError);
        }
      }
      await fetchProfile(user, false);
    } catch (error) {
      if (error instanceof Error && error.message === 'Unsupported registration role.') {
        throw error;
      }
      logRegistrationFailure(error, uid, operations);
    }
    */
  };

  const updateUserMedia = async (photoURL?: string, coverURL?: string, bio?: string) => {
    if (!auth.currentUser) return;
    const uid = auth.currentUser.uid;
    const user = auth.currentUser;
    const { firestore, db } = await loadFirestoreServices();
    const { doc, getDoc, setDoc, serverTimestamp } = firestore;
    const userRef = doc(db, 'users', uid);

    try {
      const snap = await getDoc(userRef);
      const existing = snap.exists() ? snap.data() : null;

      const fullDoc = {
        uid,
        email: user.email || existing?.email || '',
        displayName: userProfile?.displayName || user.displayName || existing?.displayName || 'لاعب',
        role: userProfile?.role || existing?.role || 'player',
        photoURL: photoURL !== undefined ? photoURL : (userProfile?.photoURL || existing?.photoURL || user.photoURL || ''),
        coverURL: coverURL !== undefined ? coverURL : (userProfile?.coverURL || existing?.coverURL || ''),
        bio: bio !== undefined ? bio : (userProfile?.bio || existing?.bio || ''),
        createdAt: existing?.createdAt || serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      await Promise.all([
        setDoc(userRef, fullDoc, { merge: true }),
        setDoc(doc(db, 'publicProfiles', uid), {
          uid,
          displayName: fullDoc.displayName,
          photoURL: fullDoc.photoURL,
          coverURL: fullDoc.coverURL,
          bio: fullDoc.bio,
          role: fullDoc.role,
          updatedAt: serverTimestamp(),
        }, { merge: true }),
      ]);
      setUserProfile((prev) => (prev ? {
        ...prev,
        photoURL: fullDoc.photoURL,
        coverURL: fullDoc.coverURL,
        bio: fullDoc.bio,
      } : {
        uid,
        email: fullDoc.email,
        displayName: fullDoc.displayName,
        role: fullDoc.role as UserRole,
        photoURL: fullDoc.photoURL,
        coverURL: fullDoc.coverURL,
        bio: fullDoc.bio,
        isRegistered: true,
      }));

      try {
        const stored = JSON.parse(localStorage.getItem('rabona_user') || '{}');
        localStorage.setItem('rabona_user', JSON.stringify({
          ...stored,
          photo: fullDoc.photoURL,
          photoURL: fullDoc.photoURL,
          cover: fullDoc.coverURL,
          coverURL: fullDoc.coverURL,
          bio: fullDoc.bio,
        }));
      } catch {}
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
    }
  };

  const updatePlayerCardPhoto = async (cardPhotoURL: string) => {
    const user = auth.currentUser;
    const profile = userProfile;
    if (!user || profile?.role !== 'player') {
      throw new Error('A signed-in player account is required to save a player card photo.');
    }

    const { firestore, db } = await loadFirestoreServices();
    const { doc, setDoc, serverTimestamp } = firestore;
    const playerRef = doc(db, 'players', user.uid);
    const publicProfileRef = doc(db, 'publicProfiles', user.uid);

    try {
      await setDoc(playerRef, { cardPhotoURL, updatedAt: serverTimestamp() }, { merge: true });
      setUserProfile((previous) => previous ? {
        ...previous,
        cardPhotoURL,
        playerData: { ...previous.playerData, cardPhotoURL },
      } : previous);

      try {
        const stored = JSON.parse(localStorage.getItem('rabona_user') || '{}');
        localStorage.setItem('rabona_user', JSON.stringify({ ...stored, cardPhotoURL }));
      } catch (error) {
        console.error('Unable to cache player card photo:', error);
      }

      try {
        await setDoc(publicProfileRef, {
          uid: user.uid,
          displayName: profile.displayName,
          photoURL: profile.photoURL || '',
          cardPhotoURL,
          coverURL: profile.coverURL || '',
          bio: profile.bio || '',
          role: profile.role,
          updatedAt: serverTimestamp(),
        }, { merge: true });
        return true;
      } catch (error) {
        console.warn('Card photo saved to the player record but could not be published to public profiles. Deploy the updated Firestore rules to enable public card photos.', error);
        return false;
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `players/${user.uid}`);
    }
  };

  const deleteAccount = async () => {
    const user = auth.currentUser;
    if (!user) return;

    const uid = user.uid;
    await reauthenticateWithPopup(user, googleProvider);
    const { firestore, db } = await loadFirestoreServices();
    const { collection, deleteDoc, doc, getDocs, query, where, writeBatch } = firestore;
    const postsSnapshot = await getDocs(query(collection(db, 'posts'), where('authorUid', '==', uid)));
    const bookingsSnapshot = await getDocs(query(collection(db, 'bookings'), where('userUid', '==', uid)));
    const refs = [
      doc(db, 'users', uid),
      doc(db, 'publicProfiles', uid),
      doc(db, 'players', uid),
      doc(db, 'coaches', uid),
      doc(db, 'academies', uid),
      ...postsSnapshot.docs.map((post) => post.ref),
      ...bookingsSnapshot.docs.map((booking) => booking.ref),
    ];

    for (let index = 0; index < refs.length; index += 450) {
      const batch = writeBatch(db);
      refs.slice(index, index + 450).forEach((reference) => batch.delete(reference));
      await batch.commit();
    }
    await deleteUser(user);
    setCurrentUser(null);
    setUserProfile(null);
    setIsNewUser(false);
    setIsAcademyOwner(false);
    localStorage.clear();
  };

  const refreshProfile = async () => {
    if (auth.currentUser) {
      await fetchProfile(auth.currentUser);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        userProfile,
        isAdmin,
        isAcademyOwner,
        activeAccount,
        switchAccount,
        loading,
        isNewUser,
        signInWithGoogle,
        signOut,
        registerProfile,
        updateUserMedia,
        updatePlayerCardPhoto,
        deleteAccount,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
