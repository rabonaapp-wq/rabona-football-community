import { FormEvent, useEffect, useRef, useState } from 'react';
import {
  collection,
  collectionGroup,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
  type DocumentData,
  type Query,
} from 'firebase/firestore';
import { Icon } from '../components/Icons';
import { useAuth } from '../context/AuthContext';
import { db } from '../lib/firebaseDb';
import {
  blockAccount,
  reportConversation,
  respondToConversation,
  sendConversationMessage,
} from '../lib/conversations';

interface MessagesPageProps {
  conversationId?: string;
}

interface Conversation {
  id: string;
  playerUid: string;
  recipientType: 'coach' | 'academy';
  recipientId: string;
  recipientLabel?: string;
  playerLabel?: string;
  recipientUid: string;
  status: 'pending' | 'accepted' | 'declined' | 'closed';
  lastMessageAt?: { toMillis?: () => number };
  lastMessagePreview?: string;
}

interface Message {
  id: string;
  senderUid: string;
  text: string;
  createdAt?: { toMillis?: () => number };
}

function mapConversation(id: string, data: DocumentData): Conversation {
  return {
    id,
    playerUid: String(data.playerUid || ''),
    recipientType: data.recipientType === 'academy' ? 'academy' : 'coach',
    recipientId: String(data.recipientId || ''),
    recipientLabel: String(data.recipientLabel || ''),
    playerLabel: String(data.playerLabel || ''),
    recipientUid: String(data.recipientUid || ''),
    status: data.status,
    lastMessageAt: data.lastMessageAt,
    lastMessagePreview: String(data.lastMessagePreview || ''),
  };
}

export function MessagesPage({ conversationId }: MessagesPageProps) {
  const { currentUser, userProfile, isAcademyOwner } = useAuth();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState(conversationId || '');
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [reportReason, setReportReason] = useState('');
  const [showReport, setShowReport] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [authorizedAcademyIds, setAuthorizedAcademyIds] = useState<Set<string>>(() =>
    isAcademyOwner && currentUser ? new Set([currentUser.uid]) : new Set(),
  );
  const sourceResults = useRef(new Map<string, Conversation[]>());

  useEffect(() => {
    setSelectedId(conversationId || '');
  }, [conversationId]);

  useEffect(() => {
    if (!currentUser) {
      setConversations([]);
      return;
    }
    const uid = currentUser.uid;
    const stops: (() => void)[] = [];
    const academyStops = new Map<string, () => void>();
    let active = true;
    sourceResults.current.clear();
    setAuthorizedAcademyIds(isAcademyOwner ? new Set([uid]) : new Set());

    const publish = () => {
      const byId = new Map<string, Conversation>();
      for (const list of sourceResults.current.values()) {
        for (const conversation of list) byId.set(conversation.id, conversation);
      }
      setConversations([...byId.values()].sort((a, b) =>
        (b.lastMessageAt?.toMillis?.() || 0) - (a.lastMessageAt?.toMillis?.() || 0)));
    };
    const listen = (key: string, conversationQuery: Query<DocumentData>) => {
      stops.push(onSnapshot(conversationQuery, (snapshot) => {
        sourceResults.current.set(key, snapshot.docs.map((item) => mapConversation(item.id, item.data())));
        publish();
      }, (snapshotError) => {
        console.error('Unable to load conversations:', snapshotError);
        if (active) setError('تعذر تحميل المحادثات.');
      }));
    };
    const listenToAcademyInbox = (academyId: string) => {
      if (academyStops.has(academyId)) return;
      const academyQuery = query(
        collection(db, 'conversations'),
        where('recipientType', '==', 'academy'),
        where('recipientId', '==', academyId),
        orderBy('lastMessageAt', 'desc'),
        limit(50),
      );
      const stop = onSnapshot(academyQuery, (snapshot) => {
        sourceResults.current.set(`academy:${academyId}`, snapshot.docs.map((item) =>
          mapConversation(item.id, item.data())));
        publish();
      }, (snapshotError) => {
        console.error('Unable to load academy conversations:', snapshotError);
        if (active) setError('تعذر تحميل رسائل الأكاديمية.');
      });
      academyStops.set(academyId, stop);
    };

    if (userProfile?.role === 'player') {
      listen('player', query(
        collection(db, 'conversations'),
        where('playerUid', '==', uid),
        orderBy('lastMessageAt', 'desc'),
        limit(50),
      ));
    }
    if (userProfile?.role === 'coach') {
      listen('coach', query(
        collection(db, 'conversations'),
        where('recipientType', '==', 'coach'),
        where('recipientId', '==', uid),
        orderBy('lastMessageAt', 'desc'),
        limit(50),
      ));
      const activeAcademiesQuery = query(
        collectionGroup(db, 'coachRelationships'),
        where('coachUid', '==', uid),
        where('status', '==', 'active'),
      );
      stops.push(onSnapshot(activeAcademiesQuery, (snapshot) => {
        const academyIds = new Set<string>();
        for (const relationship of snapshot.docs) {
          const academyId = relationship.ref.parent.parent?.id;
          if (academyId) {
            academyIds.add(academyId);
            listenToAcademyInbox(academyId);
          }
        }
        if (isAcademyOwner) {
          academyIds.add(uid);
          listenToAcademyInbox(uid);
        }
        for (const [academyId, stop] of academyStops) {
          if (!academyIds.has(academyId)) {
            stop();
            academyStops.delete(academyId);
            sourceResults.current.delete(`academy:${academyId}`);
          }
        }
        setAuthorizedAcademyIds(academyIds);
        publish();
      }, (snapshotError) => {
        console.error('Unable to load coach academy relationships:', snapshotError);
        if (active) setError('تعذر تحميل محادثات الأكاديميات المرتبطة.');
      }));
    }
    if (isAcademyOwner) listenToAcademyInbox(uid);

    return () => {
      active = false;
      stops.forEach((stop) => stop());
      academyStops.forEach((stop) => stop());
      sourceResults.current.clear();
    };
  }, [currentUser, isAcademyOwner, userProfile?.role]);

  useEffect(() => {
    if (!currentUser || !selectedId) {
      setMessages([]);
      return;
    }
    const conversationRef = doc(db, 'conversations', selectedId);
    let stopMessages: (() => void) | undefined;
    const stopConversation = onSnapshot(conversationRef, (snapshot) => {
      if (!snapshot.exists()) {
        setError('المحادثة غير موجودة أو لم تعد متاحة.');
        return;
      }
      setConversations((current) => {
        const updated = mapConversation(snapshot.id, snapshot.data());
        return [updated, ...current.filter((item) => item.id !== updated.id)];
      });
      stopMessages?.();
      const messagesQuery = query(
        collection(conversationRef, 'messages'),
        orderBy('createdAt', 'asc'),
        limit(100),
      );
      stopMessages = onSnapshot(messagesQuery, (messageSnapshot) => {
        setMessages(messageSnapshot.docs.map((message) => ({
          id: message.id,
          senderUid: String(message.data().senderUid || ''),
          text: String(message.data().text || ''),
          createdAt: message.data().createdAt,
        })));
        setError('');
      }, (snapshotError) => {
        console.error('Unable to load conversation messages:', snapshotError);
        setError('تعذر تحميل الرسائل.');
      });
    }, (snapshotError) => {
      console.error('Unable to load conversation:', snapshotError);
      setError('لا تملك صلاحية الوصول إلى هذه المحادثة.');
    });
    return () => {
      stopConversation();
      stopMessages?.();
    };
  }, [currentUser, selectedId]);

  const selected = conversations.find((item) => item.id === selectedId);
  const isPlayer = selected?.playerUid === currentUser?.uid;
  const isRecipient = Boolean(selected && currentUser && (
    (selected.recipientType === 'coach' && selected.recipientId === currentUser.uid) ||
    (selected.recipientType === 'academy' && authorizedAcademyIds.has(selected.recipientId))
  ));
  const counterpartUid = selected
    ? isPlayer ? selected.recipientUid : selected.playerUid
    : '';
  const conversationLabel = (conversation: Conversation) => conversation.playerUid === currentUser?.uid
    ? `${conversation.recipientType === 'academy' ? 'الأكاديمية' : 'المدرب'} · ${conversation.recipientLabel || conversation.recipientId}`
    : `لاعب · ${conversation.playerLabel || conversation.playerUid}`;

  const handleSend = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !draft.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await sendConversationMessage(selected.id, draft);
      setDraft('');
    } catch (sendError) {
      console.error('Unable to send message:', sendError);
      setError('تعذر إرسال الرسالة. تأكد أن المحادثة مقبولة وحاول مرة أخرى.');
    } finally {
      setBusy(false);
    }
  };

  const handleRespond = async (decision: 'accept' | 'decline') => {
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    try {
      await respondToConversation(selected.id, decision);
    } catch (responseError) {
      console.error('Unable to respond to conversation request:', responseError);
      setError('تعذر تحديث طلب المحادثة.');
    } finally {
      setBusy(false);
    }
  };

  const handleReport = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !reportReason.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await reportConversation(selected.id, reportReason.trim());
      setReportReason('');
      setShowReport(false);
    } catch (reportError) {
      console.error('Unable to report conversation:', reportError);
      setError('تعذر إرسال البلاغ.');
    } finally {
      setBusy(false);
    }
  };

  const handleBlock = async () => {
    if (!counterpartUid || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await blockAccount(counterpartUid);
      setNotice('تم حظر الحساب. لن يمكن إرسال رسائل جديدة بينكما.');
    } catch (blockError) {
      console.error('Unable to block conversation participant:', blockError);
      setError('تعذر حظر الحساب.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="wrap-notif" style={{ maxWidth: 1050 }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 18 }}>
        <div>
          <h1 className="h">الرسائل</h1>
          <p className="sub">طلبات المحادثة تظهر قبل فتح الرسائل.</p>
        </div>
        <Icon name="chat" />
      </header>

      <div className="messages-layout">
        <section aria-label="قائمة المحادثات" style={{ display: 'grid', alignContent: 'start', gap: 8 }}>
          {conversations.length === 0 && <p>لا توجد محادثات حتى الآن.</p>}
          {conversations.map((conversation) => (
            <button
              type="button"
              key={conversation.id}
              onClick={() => setSelectedId(conversation.id)}
              aria-current={selectedId === conversation.id}
              style={{
                textAlign: 'start',
                padding: 14,
                border: `1px solid ${selectedId === conversation.id ? 'var(--green)' : 'var(--line)'}`,
                borderRadius: 12,
                background: 'var(--card)',
                color: 'inherit',
                cursor: 'pointer',
              }}
            >
              <b>{conversationLabel(conversation)}</b>
              <p style={{ margin: '6px 0', color: 'var(--muted)' }}>{conversation.lastMessagePreview}</p>
              <small>{conversation.status === 'pending' ? 'طلب جديد' : conversation.status === 'accepted' ? 'مقبولة' : conversation.status === 'declined' ? 'مرفوضة' : 'مغلقة'}</small>
            </button>
          ))}
        </section>

        <section aria-label="المحادثة" style={{ minHeight: 420, display: 'flex', flexDirection: 'column', border: '1px solid var(--line)', borderRadius: 16, padding: 16 }}>
          {!selected ? (
            <p style={{ margin: 'auto', color: 'var(--muted)' }}>اختار محادثة لعرض الرسائل.</p>
          ) : (
            <>
              <header style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: 8, paddingBottom: 12, borderBottom: '1px solid var(--line)' }}>
                <div>
                  <b>{conversationLabel(selected)}</b>
                  <p style={{ margin: '4px 0', color: 'var(--muted)' }}>{selected.status === 'pending' ? 'بانتظار قبول الطلب' : selected.status === 'accepted' ? 'المحادثة مفتوحة' : selected.status === 'declined' ? 'تم رفض الطلب' : 'المحادثة مغلقة'}</p>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="btn ghost" onClick={() => setShowReport((value) => !value)} disabled={busy}>إبلاغ</button>
                  <button type="button" className="btn ghost" onClick={() => void handleBlock()} disabled={busy}>حظر الطرف الآخر</button>
                </div>
              </header>

              {showReport && (
                <form onSubmit={(event) => void handleReport(event)} style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                  <input
                    value={reportReason}
                    onChange={(event) => setReportReason(event.target.value)}
                    maxLength={500}
                    minLength={3}
                    placeholder="سبب الإبلاغ"
                    aria-label="سبب الإبلاغ"
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <button type="submit" className="btn" disabled={busy || reportReason.trim().length < 3}>إرسال البلاغ</button>
                </form>
              )}

              {selected.status === 'pending' && isRecipient && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
                  <button type="button" className="btn" disabled={busy} onClick={() => void handleRespond('accept')}>قبول المحادثة</button>
                  <button type="button" className="btn ghost" disabled={busy} onClick={() => void handleRespond('decline')}>رفض الطلب</button>
                </div>
              )}

              <div aria-live="polite" style={{ flex: 1, display: 'grid', alignContent: 'start', gap: 10, padding: '16px 0', overflowY: 'auto' }}>
                {messages.map((message) => (
                  <article
                    key={message.id}
                    style={{
                      justifySelf: message.senderUid === currentUser?.uid ? 'end' : 'start',
                      maxWidth: '85%',
                      padding: '10px 14px',
                      borderRadius: 14,
                      background: message.senderUid === currentUser?.uid ? 'var(--green)' : 'var(--card)',
                      color: message.senderUid === currentUser?.uid ? '#07120b' : 'inherit',
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {message.text}
                  </article>
                ))}
              </div>

              {selected.status === 'accepted' && (
                <form onSubmit={(event) => void handleSend(event)} style={{ display: 'flex', gap: 8 }}>
                  <input
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    maxLength={2000}
                    placeholder="اكتب رسالتك..."
                    aria-label="نص الرسالة"
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <button type="submit" className="btn" disabled={busy || !draft.trim()}>إرسال</button>
                </form>
              )}
            </>
          )}
        </section>
      </div>

      {error && <p role="alert" style={{ color: 'var(--err)', marginTop: 12 }}>{error}</p>}
      {notice && <p role="status" style={{ color: 'var(--green)', marginTop: 12 }}>{notice}</p>}
    </main>
  );
}
