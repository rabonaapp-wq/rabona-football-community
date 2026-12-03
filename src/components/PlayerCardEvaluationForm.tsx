import React, { useEffect, useState } from 'react';
import {
  collectionGroup,
  doc,
  getDoc,
  getDocs,
  query,
  where,
} from 'firebase/firestore';
import { db } from '../lib/firebaseDb';
import {
  PlayerAttributes,
  submitPlayerCardEvaluation,
} from '../lib/playerRatings';
import { useAuth } from '../context/AuthContext';

interface PlayerCardEvaluationFormProps {
  playerUid: string;
  evaluatorRole: 'coach' | 'academy';
  attributes: PlayerAttributes;
  onSaved: (result: { attributes: PlayerAttributes; rating: number; manOfTheMatch: boolean }) => void;
}

interface AcademyOption {
  id: string;
  name: string;
}

const ATTRIBUTE_LABELS: { key: keyof PlayerAttributes; label: string }[] = [
  { key: 'pac', label: 'PAC — السرعة' },
  { key: 'dri', label: 'DRI — المراوغة' },
  { key: 'sho', label: 'SHO — التسديد' },
  { key: 'def', label: 'DEF — الدفاع' },
  { key: 'pas', label: 'PAS — التمرير' },
  { key: 'phy', label: 'PHY — البدنية' },
];

export function PlayerCardEvaluationForm({
  playerUid,
  evaluatorRole,
  attributes,
  onSaved,
}: PlayerCardEvaluationFormProps) {
  const { currentUser } = useAuth();
  const [academies, setAcademies] = useState<AcademyOption[]>([]);
  const [academyId, setAcademyId] = useState('');
  const [values, setValues] = useState<PlayerAttributes>(attributes);
  const [source, setSource] = useState<'training' | 'match'>('training');
  const [manOfTheMatch, setManOfTheMatch] = useState(false);
  const [isLoadingAcademies, setIsLoadingAcademies] = useState(evaluatorRole === 'coach');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  useEffect(() => {
    setValues(attributes);
  }, [
    attributes.pac,
    attributes.dri,
    attributes.sho,
    attributes.def,
    attributes.pas,
    attributes.phy,
  ]);

  useEffect(() => {
    let active = true;
    if (!currentUser) return;

    if (evaluatorRole === 'academy') {
      setAcademies([{ id: currentUser.uid, name: 'أكاديميتك' }]);
      setAcademyId(currentUser.uid);
      setIsLoadingAcademies(false);
      return () => { active = false; };
    }

    const loadCoachAcademies = async () => {
      setIsLoadingAcademies(true);
      setError('');
      try {
        const relationships = await getDocs(query(
          collectionGroup(db, 'coachRelationships'),
          where('coachUid', '==', currentUser.uid),
        ));
        const activeRelationships = relationships.docs
          .filter((relationship) => relationship.data().status === 'active')
          .map((relationship) => {
            const data = relationship.data();
            return {
              id: String(data.academyId || relationship.ref.parent.parent?.id || ''),
              name: '',
            };
          })
          .filter((academy) => academy.id);
        const uniqueAcademies = [...new Map(
          activeRelationships.map((academy) => [academy.id, academy]),
        ).values()];
        const options = await Promise.all(uniqueAcademies.map(async (academy) => {
          const snapshot = await getDoc(doc(db, 'academies', academy.id));
          return {
            id: academy.id,
            name: snapshot.data()?.name || 'أكاديمية',
          };
        }));
        if (active) {
          setAcademies(options);
          setAcademyId((previous) => options.some((academy) => academy.id === previous)
            ? previous
            : options[0]?.id || '');
        }
      } catch (loadError) {
        console.error('Unable to load coach academy relationships:', loadError);
        if (active) setError('تعذر تحميل الأكاديميات المرتبط بها حساب المدرب.');
      } finally {
        if (active) setIsLoadingAcademies(false);
      }
    };

    void loadCoachAcademies();
    return () => { active = false; };
  }, [currentUser, evaluatorRole]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!academyId || isSaving) return;
    if (ATTRIBUTE_LABELS.some(({ key }) =>
      !Number.isInteger(values[key]) || values[key] < 1 || values[key] > 99
    )) {
      setError('كل صفة لازم تكون رقمًا صحيحًا من 1 إلى 99.');
      return;
    }

    setIsSaving(true);
    setError('');
    setStatus('');
    try {
      const result = await submitPlayerCardEvaluation({
        academyId,
        playerUid,
        source,
        attributes: values,
        manOfTheMatch: source === 'match' && manOfTheMatch,
      });
      setValues(result.attributes);
      onSaved(result);
      setStatus(`تم حفظ التقييم. التقييم العام الجديد: ${result.rating}`);
    } catch (saveError) {
      console.error('Unable to submit player card evaluation:', saveError);
      setError('تعذر حفظ التقييم. تأكد أن اللاعب عضو نشط في الأكاديمية وحاول مرة أخرى.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section className="profile-panel" aria-label="تقييم بطاقة اللاعب">
      <div className="profile-panel-heading">
        <div>
          <h2>تقييم مهارات اللاعب</h2>
          <small>أدخل درجات المهارات؛ التقييم العام يُحسب تلقائيًا حسب المركز.</small>
        </div>
      </div>
      {isLoadingAcademies ? (
        <p>جارٍ تحميل الأكاديميات المرتبطة...</p>
      ) : academies.length === 0 ? (
        <p>لا توجد أكاديمية نشطة مرتبطة بحساب المدرب.</p>
      ) : (
        <form onSubmit={(event) => void handleSubmit(event)} style={{ display: 'grid', gap: 12 }}>
          {academies.length > 1 && (
            <label>
              الأكاديمية
              <select value={academyId} onChange={(event) => setAcademyId(event.target.value)}>
                {academies.map((academy) => (
                  <option key={academy.id} value={academy.id}>{academy.name}</option>
                ))}
              </select>
            </label>
          )}
          <label>
            التقييم بناءً على
            <select
              value={source}
              onChange={(event) => {
                if (event.target.value === 'training' || event.target.value === 'match') {
                  setSource(event.target.value);
                  if (event.target.value === 'training') setManOfTheMatch(false);
                }
              }}
            >
              <option value="training">تدريب</option>
              <option value="match">مباراة</option>
            </select>
          </label>
          {source === 'match' && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={manOfTheMatch}
                onChange={(event) => setManOfTheMatch(event.target.checked)}
              />
              اختيار اللاعب كرجل المباراة
            </label>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
            {ATTRIBUTE_LABELS.map(({ key, label }) => (
              <label key={key} style={{ display: 'grid', gap: 4 }}>
                {label}
                <input
                  type="number"
                  min={1}
                  max={99}
                  step={1}
                  required
                  value={values[key]}
                  onChange={(event) => setValues((previous) => ({
                    ...previous,
                    [key]: Number(event.target.value),
                  }))}
                />
              </label>
            ))}
          </div>
          {error && <p role="alert" style={{ color: 'var(--err)' }}>{error}</p>}
          {status && <p role="status">{status}</p>}
          <button type="submit" className="btn" disabled={isSaving || !academyId}>
            {isSaving ? 'جارٍ حفظ التقييم...' : 'حفظ التقييم'}
          </button>
        </form>
      )}
      {!isLoadingAcademies && error && academies.length === 0 && (
        <p role="alert" style={{ color: 'var(--err)' }}>{error}</p>
      )}
    </section>
  );
}
