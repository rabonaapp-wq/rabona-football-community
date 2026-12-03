import { useEffect, useState } from 'react';
import {
  collection,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore';
import { PageId } from './Navigation';
import { useAuth } from '../context/AuthContext';
import { db } from '../lib/firebaseDb';
import {
  requestAcademyCoachRelationship,
  requestAcademyJoin,
  respondToAcademyCoachRelationship,
  respondToAcademyJoinRequest,
} from '../lib/academyRelationships';
import { startConversation } from '../lib/conversations';

interface AcademyRelationshipPanelProps {
  academyId: string;
  academyOwnerUid?: string;
  onNavigate: (page: PageId, params?: Record<string, any>) => void;
}

interface PendingParty {
  uid: string;
  name: string;
  initiatedBy?: 'academy' | 'coach';
}

export function AcademyRelationshipPanel({
  academyId,
  academyOwnerUid,
  onNavigate,
}: AcademyRelationshipPanelProps) {
  const { currentUser, userProfile } = useAuth();
  const [joinStatus, setJoinStatus] = useState('');
  const [membershipActive, setMembershipActive] = useState(false);
  const [coachStatus, setCoachStatus] = useState('');
  const [coachInvitationInitiator, setCoachInvitationInitiator] = useState('');
  const [joinRequests, setJoinRequests] = useState<PendingParty[]>([]);
  const [coachRequests, setCoachRequests] = useState<PendingParty[]>([]);
  const [coachUid, setCoachUid] = useState('');
  const [messageText, setMessageText] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const isOwner = Boolean(currentUser && academyOwnerUid === currentUser.uid);

  useEffect(() => {
    setJoinStatus('');
    setMembershipActive(false);
    setCoachStatus('');
    setCoachInvitationInitiator('');
    setJoinRequests([]);
    setCoachRequests([]);
    if (!currentUser) return;
    const unsubscribe: (() => void)[] = [];
    let active = true;

    const loadPendingParties = (
      kind: 'joinRequests' | 'coachRelationships',
      setter: (parties: PendingParty[]) => void,
    ) => {
      const pendingQuery = query(
        collection(db, 'academies', academyId, kind),
        where('status', '==', 'pending'),
        limit(50),
      );
      unsubscribe.push(onSnapshot(pendingQuery, async (snapshot) => {
        const parties = await Promise.all(snapshot.docs.map(async (requestDoc) => {
          const uid = kind === 'joinRequests'
            ? requestDoc.id
            : String(requestDoc.data().coachUid || requestDoc.id);
          let name = uid;
          try {
            const profile = await getDoc(doc(db, 'publicProfiles', uid));
            if (profile.exists()) name = profile.data().displayName || uid;
          } catch (loadError) {
            console.warn('Unable to load public profile for an academy request.', loadError);
          }
          return {
            uid,
            name,
            initiatedBy: requestDoc.data().initiatedBy as 'academy' | 'coach' | undefined,
          };
        }));
        if (active) setter(parties);
      }, (snapshotError) => {
        console.error(`Unable to load academy ${kind}:`, snapshotError);
        if (active) setError('تعذر تحميل طلبات الأكاديمية.');
      }));
    };

    if (userProfile?.role === 'player') {
      unsubscribe.push(onSnapshot(
        doc(db, 'academies', academyId, 'joinRequests', currentUser.uid),
        (snapshot) => setJoinStatus(snapshot.data()?.status || ''),
        (snapshotError) => {
          console.error('Unable to load academy membership request:', snapshotError);
          setError('تعذر تحميل حالة طلب الانضمام.');
        },
      ));
      unsubscribe.push(onSnapshot(
        doc(db, 'academies', academyId, 'members', currentUser.uid),
        (snapshot) => {
          setMembershipActive(snapshot.data()?.status === 'active');
        },
        (snapshotError) => {
          console.error('Unable to load academy membership:', snapshotError);
        },
      ));
    }

    if (userProfile?.role === 'coach') {
      unsubscribe.push(onSnapshot(
        doc(db, 'academies', academyId, 'coachRelationships', currentUser.uid),
        (snapshot) => {
          setCoachStatus(snapshot.data()?.status || '');
          setCoachInvitationInitiator(snapshot.data()?.initiatedBy || '');
        },
        (snapshotError) => {
          console.error('Unable to load coach relationship:', snapshotError);
          setError('تعذر تحميل حالة علاقة المدرب بالأكاديمية.');
        },
      ));
    }

    if (isOwner) {
      loadPendingParties('joinRequests', setJoinRequests);
      loadPendingParties('coachRelationships', setCoachRequests);
    }

    return () => {
      active = false;
      unsubscribe.forEach((stop) => stop());
    };
  }, [academyId, currentUser, isOwner, userProfile?.role]);

  const runAction = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError('');
    try {
      await action();
    } catch (actionError) {
      console.error('Unable to update academy relationship:', actionError);
      setError('تعذر تنفيذ الطلب. راجع اتصالك وحاول مرة أخرى.');
    } finally {
      setBusy('');
    }
  };
  const effectiveJoinStatus = membershipActive ? 'accepted' : joinStatus;

  if (!currentUser || (!isOwner && userProfile?.role !== 'player' && userProfile?.role !== 'coach')) {
    return null;
  }

  return (
    <section
      aria-label="طلبات وعضويات الأكاديمية"
      style={{ display: 'grid', gap: 12, margin: '18px 0', padding: 16, border: '1px solid var(--line)', borderRadius: 16 }}
    >
      {userProfile?.role === 'player' && !isOwner && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button
            type="button"
            className="btn"
            disabled={Boolean(busy) || effectiveJoinStatus === 'pending' || effectiveJoinStatus === 'accepted'}
            onClick={() => void runAction('join', () => requestAcademyJoin(academyId))}
          >
            {effectiveJoinStatus === 'pending'
              ? 'طلب الانضمام قيد المراجعة'
              : effectiveJoinStatus === 'accepted'
                ? 'أنت عضو في الأكاديمية'
                : busy === 'join'
                  ? 'جارٍ إرسال الطلب...'
                  : 'طلب الانضمام للأكاديمية'}
          </button>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!messageText.trim()) return;
              void runAction('message', async () => {
                const result = await startConversation('academy', academyId, messageText.trim());
                setMessageText('');
                onNavigate('messages', { conversationId: result.conversationId });
              });
            }}
            style={{ display: 'flex', flex: '1 1 300px', gap: 8, minWidth: 0 }}
          >
            <input
              value={messageText}
              onChange={(event) => setMessageText(event.target.value)}
              placeholder="اكتب رسالة للأكاديمية"
              aria-label="رسالة للأكاديمية"
              maxLength={2000}
              style={{ flex: 1, minWidth: 0 }}
            />
            <button type="submit" className="btn ghost" disabled={Boolean(busy) || !messageText.trim()}>
              {busy === 'message' ? 'جارٍ الإرسال...' : 'مراسلة'}
            </button>
          </form>
        </div>
      )}

      {userProfile?.role === 'coach' && !isOwner && (
        <div>
          {coachStatus === 'pending' && coachInvitationInitiator === 'academy' ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <span>لديك دعوة من الأكاديمية.</span>
              <button
                type="button"
                className="btn"
                disabled={Boolean(busy)}
                onClick={() => void runAction('coach-accept', () =>
                  respondToAcademyCoachRelationship(academyId, currentUser.uid, 'accept'))}
              >
                قبول الدعوة
              </button>
              <button
                type="button"
                className="btn ghost"
                disabled={Boolean(busy)}
                onClick={() => void runAction('coach-reject', () =>
                  respondToAcademyCoachRelationship(academyId, currentUser.uid, 'reject'))}
              >
                رفض
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={Boolean(busy) || coachStatus === 'pending' || coachStatus === 'active'}
              onClick={() => void runAction('coach-request', () =>
                requestAcademyCoachRelationship(academyId))}
            >
              {coachStatus === 'active'
                ? 'أنت مدرب مرتبط بالأكاديمية'
                : coachStatus === 'pending'
                  ? 'طلب المدرب قيد المراجعة'
                  : busy === 'coach-request'
                    ? 'جارٍ إرسال الطلب...'
                    : 'طلب الانضمام كمدرب'}
            </button>
          )}
        </div>
      )}

      {isOwner && (
        <>
          <div>
            <h3 style={{ margin: '0 0 8px' }}>طلبات انضمام اللاعبين</h3>
            {joinRequests.length === 0 ? <p>لا توجد طلبات معلقة.</p> : joinRequests.map((item) => (
              <div key={item.uid} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '8px 0' }}>
                <span style={{ flex: '1 1 160px' }}>{item.name}</span>
                <button
                  type="button"
                  className="btn"
                  disabled={Boolean(busy)}
                  onClick={() => void runAction(`join-${item.uid}`, () =>
                    respondToAcademyJoinRequest(academyId, item.uid, 'accept'))}
                >
                  قبول
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  disabled={Boolean(busy)}
                  onClick={() => void runAction(`reject-${item.uid}`, () =>
                    respondToAcademyJoinRequest(academyId, item.uid, 'reject'))}
                >
                  رفض
                </button>
              </div>
            ))}
          </div>

          <div>
            <h3 style={{ margin: '0 0 8px' }}>طلبات ودعوات المدربين</h3>
            {coachRequests.length === 0 ? <p>لا توجد طلبات معلقة.</p> : coachRequests.map((item) => (
              <div key={item.uid} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '8px 0' }}>
                <span style={{ flex: '1 1 160px' }}>{item.name}</span>
                <span>{item.initiatedBy === 'academy' ? 'دعوة مرسلة' : 'طلب انضمام'}</span>
                {item.initiatedBy === 'coach' && (
                  <>
                    <button
                      type="button"
                      className="btn"
                      disabled={Boolean(busy)}
                      onClick={() => void runAction(`coach-${item.uid}`, () =>
                        respondToAcademyCoachRelationship(academyId, item.uid, 'accept'))}
                    >
                      قبول
                    </button>
                    <button
                      type="button"
                      className="btn ghost"
                      disabled={Boolean(busy)}
                      onClick={() => void runAction(`coach-reject-${item.uid}`, () =>
                        respondToAcademyCoachRelationship(academyId, item.uid, 'reject'))}
                    >
                      رفض
                    </button>
                  </>
                )}
              </div>
            ))}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (!coachUid.trim()) return;
                void runAction('invite-coach', async () => {
                  await requestAcademyCoachRelationship(academyId, coachUid.trim());
                  setCoachUid('');
                });
              }}
              style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}
            >
              <input
                aria-label="معرّف حساب المدرب"
                value={coachUid}
                onChange={(event) => setCoachUid(event.target.value)}
                placeholder="معرّف حساب المدرب"
                maxLength={128}
                style={{ flex: '1 1 220px', minWidth: 0 }}
              />
              <button type="submit" className="btn" disabled={Boolean(busy) || !coachUid.trim()}>
                دعوة مدرب
              </button>
            </form>
          </div>
        </>
      )}

      {error && <p role="alert" style={{ color: 'var(--err)', margin: 0 }}>{error}</p>}
    </section>
  );
}
