import { getFirebaseFunctions } from './firebase';

async function callRelationshipFunction<TInput extends Record<string, string>>(
  name: string,
  data: TInput,
): Promise<void> {
  const [functions, { httpsCallable }] = await Promise.all([
    getFirebaseFunctions(),
    import('firebase/functions'),
  ]);
  await httpsCallable<TInput, void>(functions, name)(data);
}

export function requestAcademyJoin(academyId: string): Promise<void> {
  return callRelationshipFunction('requestAcademyJoin', { academyId });
}

export function respondToAcademyJoinRequest(
  academyId: string,
  playerUid: string,
  decision: 'accept' | 'reject',
): Promise<void> {
  return callRelationshipFunction('respondToAcademyJoinRequest', { academyId, playerUid, decision });
}

export function requestAcademyCoachRelationship(
  academyId: string,
  coachUid?: string,
): Promise<void> {
  return callRelationshipFunction(
    'requestAcademyCoachRelationship',
    coachUid ? { academyId, coachUid } : { academyId },
  );
}

export function respondToAcademyCoachRelationship(
  academyId: string,
  coachUid: string,
  decision: 'accept' | 'reject',
): Promise<void> {
  return callRelationshipFunction(
    'respondToAcademyCoachRelationship',
    { academyId, coachUid, decision },
  );
}
